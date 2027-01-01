#!/usr/bin/env node
// tools/build-catalog-seeds.js
//
// Turn the imported B.E./B.Tech branch packs (content/external/*-2026-seed.json)
// into one catalog-ready lesson per subtopic, in content/seed/<branch>-2026-lessons.json.
//
// The imported packs are read-only candidate material authored by the owner's
// team. This tool does NOT invent formulas, numbers or citations: every scene
// and practice question is assembled from the module's own brief, overview,
// keyModel, workedExample, examTip and question. Lessons that come from an
// outline-only module say so explicitly in their reviewNote and sourceQuality.
//
// Lessons already in content/seed/cse-sem1-lessons.json (owner-approved) keep
// their ids and are never regenerated.
//
//   node tools/build-catalog-seeds.js          # write the five branch seed files
//   node tools/build-catalog-seeds.js --check  # fail if committed files are stale
//   node tools/build-catalog-seeds.js --branch=CSE

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const EXTERNAL_DIR = path.join(ROOT, 'content', 'external');
const SEED_DIR = path.join(ROOT, 'content', 'seed');
const APPROVED_SEED = path.join(SEED_DIR, 'cse-sem1-lessons.json');

const PACKS = [
  ['cse', 'CSE', 'cse-2026-seed.json'],
  ['ece', 'ECE', 'ece-2026-seed.json'],
  ['eee', 'EEE', 'eee-2026-seed.json'],
  ['me', 'MECH', 'me-2026-seed.json'],
  ['cv', 'CIVIL', 'cv-2026-seed.json'],
  // BCA: a separate programme with no branches and no university course codes.
  // Its packs are curator-authored candidates (see content/external/README.md).
  ['bca', 'BCA', 'bca-2026-seed.json', { program: 'BCA', candidateOnly: true }],
  // B.Com, BBA and B.Sc: curator-authored candidate packs converted from the
  // companion repo (tools/convert-companion-packs.js). One lesson per subtopic.
  ['bcom', 'BCOM', 'bcom-2026-seed.json', { program: 'B.Com', candidateOnly: true }],
  ['bba', 'BBA', 'bba-2026-seed.json', { program: 'BBA', candidateOnly: true }],
  ['bsc', 'BSC', 'bsc-2026-seed.json', { program: 'B.Sc', candidateOnly: true }],
  // BA in Economics: curator-authored from the owner's syllabus text (ECO-DSC-E1/E2).
  ['ba', 'BA', 'ba-econ-2026-seed.json', { program: 'BA', candidateOnly: true }],
  // Placement aptitude: applies to every programme, so it has no semester and
  // no branch. Its program value is shown beside each programme's own shelf.
  ['apt', 'APTITUDE', 'aptitude-2026-seed.json', { program: 'Placement Aptitude', candidateOnly: true }],
];

// Engineering is theory only: labs, workshops, projects, internships and
// seminars are not lessons. Keep in step with NON_THEORY_RX in
// tools/make-syllabus-digest.py.
const NON_THEORY_RX = /\bLab\b|Workshop|Mini Project|Capstone Project|Project Phase|Internship|Technical Seminar/i;

const ROLES = [
  { short: 'Foundations', focus: 'the definition, the core idea and the first rule' },
  { short: 'Analytical modeling', focus: 'how the situation becomes a mathematical or analytical statement' },
  { short: 'Design & implementation', focus: 'how the idea is carried into a working method' },
  { short: 'Industry practice', focus: 'how the concept is checked and used in engineering work' },
  { short: 'Case study', focus: 'how to trace a worked example and check the result' },
];

const KINDS = [
  { kind: 'intro', kicker: 'TODAY’S IDEA', visualType: 'concept-map' },
  { kind: 'concept', kicker: 'THE CORE IDEA', visualType: 'concept-map' },
  { kind: 'steps', kicker: 'BREAK IT DOWN', visualType: 'flow' },
  { kind: 'formula', kicker: 'FORMULA & KEY TERMS', visualType: 'formula-set' },
  { kind: 'example', kicker: 'APPLY THE IDEA', visualType: 'process' },
  { kind: 'trick', kicker: 'REMEMBER IT', visualType: 'concept-map' },
  { kind: 'recap', kicker: 'QUICK RECAP', visualType: 'concept-map' },
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Single-line whitespace normalisation, matching functions/b2c-logic.js text(). */
function clean(value, max = 100000) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Trim at a word boundary so labels and options never end mid-word. */
// A candidate summary that has to be shortened ends with an ellipsis, so a
// card never shows a sentence that stops at an arbitrary word.
function summaryWithEllipsis(value, max) {
  const text = clean(value);
  if (text.length <= max) return text;
  return `${clip(text, max - 1).replace(/[,;:\s]+$/, '')}…`;
}

function clip(value, max) {
  const text = clean(value);
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(' ', max - 1);
  return (cut > Math.floor(max * 0.55) ? text.slice(0, cut) : text.slice(0, max - 1)).trim();
}

function sentences(value) {
  return clean(value).split(/(?<=[.!?])\s+/).filter(Boolean);
}

function firstSentence(value, max = 180) {
  return clip(sentences(value)[0] || value, max);
}

/** Stable small integer hash for deterministic option rotation. */
function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function rotate(list, shift) {
  const offset = ((shift % list.length) + list.length) % list.length;
  return [...list.slice(offset), ...list.slice(0, offset)];
}

function uniqueBy(list, key = (item) => clean(item).toLowerCase()) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = key(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

/** Remove parentheses from a module title for the parseModuleLabel()-parsed label. */
function labelTitle(title) {
  const balanced = clean(title);
  const open = (balanced.match(/\(/g) || []).length;
  const close = (balanced.match(/\)/g) || []).length;
  const closed = open > close ? `${balanced}${')'.repeat(open - close)}` : balanced;
  return clean(closed.replace(/[()]/g, ' ').replace(/\s+([,.;:])/g, '$1'));
}

function isOutlineOnly(mod) {
  return /candidate outline key relationship|verify against the college handout/i.test(
    `${mod.keyModel || ''} ${mod.overview || ''}`
  );
}

/** Marker set by tools/extract-external-seed.mjs on the detailed VTU 2022 courses. */
const DETAILED_LAYER = 'vtu2022-detailed';

/**
 * Quality of one imported module. CSE keeps its text-based check. For ECE, EEE,
 * ME and CV only the detailed VTU layer counts as detailed: outline packs (sem 1–2,
 * sem 8, electives, projects) are candidate outline material whatever their text
 * says, because the text check missed most of them.
 */
function moduleQuality(branchKey, course, mod) {
  if (branchKey !== 'CSE' && course.detailedSource !== DETAILED_LAYER) return 'outline-only';
  return isOutlineOnly(mod) ? 'outline-only' : 'detailed';
}

function labelsFor(...items) {
  const labels = uniqueBy(items.map((item) => clip(item, 54))).slice(0, 4);
  // The canvas renderer needs at least two labels to draw a usable diagram.
  while (labels.length < 2) labels.push(clip(`Idea ${labels.length + 1}`, 54));
  return labels;
}

function buildScenes({ title, topic, role, brief, explanation, overview, keyModel, workedExample, examTip, prerequisites }) {
  const briefCore = firstSentence(brief, 220);
  const overviewCore = firstSentence(overview, 240);
  const model = clip(keyModel, 200);
  const example = clip(workedExample, 880);
  const tip = clip(examTip, 300);
  const prereq = Array.isArray(prerequisites) ? prerequisites.map((p) => clip(p, 90)).filter(Boolean) : [];
  const prereqLine = prereq.length ? ` Coming in: ${prereq.slice(0, 2).join('; ')}.` : '';

  const shortTitle = clip(title, 85);
  const titles = [
    `${topic}: why it matters`,
    `${shortTitle}: the mechanism`,
    `The ${role.short.toLowerCase()} routine`,
    `The key model for ${shortTitle}`,
    `Worked example: ${shortTitle} in action`,
    `Exam tip: ${role.short.toLowerCase()}`,
    `What to carry from ${shortTitle}`,
  ].map((item) => clip(item, 140));

  const bodies = [
    clip(`${brief} ${overviewCore}`, 880),
    clip(`${overview} Focus here on ${role.focus.toLowerCase()}: ${brief}${prereqLine}`, 880),
    clip(`Use this routine when you meet ${role.short.toLowerCase()} in ${title}. ${brief} ${model}. ${tip}`, 880),
    clip(`The core model for ${title} is: ${model}. Keep it beside the definition: ${briefCore}`, 880),
    clip(`${example} Read the example against this lesson's focus — ${role.focus.toLowerCase()}. ${briefCore}`, 880),
    clip(`${tip} The common mistake in ${role.short.toLowerCase()} is to jump past the definition: ${briefCore}`, 880),
    clip(`Carry away three things from ${role.short.toLowerCase()} in ${title}. ${briefCore} Key model: ${model}. Exam reminder: ${tip}`, 880),
  ];

  const narrations = [
    clip(`Today we look at ${topic}, the ${role.short.toLowerCase()} part of ${title}. ${briefCore} ${overviewCore}`, 1180),
    clip(`Here is the idea behind ${title}. ${overviewCore} For this lesson, concentrate on ${role.focus.toLowerCase()}. ${briefCore}`, 1180),
    clip(`Follow this routine step by step. ${briefCore} Check it against the key model: ${model}. Then apply the exam discipline: ${tip}`, 1180),
    clip(`The relationship to remember for ${title} is ${model}. Read it slowly, then connect it back to the idea: ${briefCore}`, 1180),
    clip(`Let's trace the worked example for ${title}. ${example} Notice how it exercises ${role.focus.toLowerCase()}.`, 1180),
    clip(`One exam hall reminder for ${role.short.toLowerCase()}: ${tip} Start from the definition before you calculate anything: ${briefCore}`, 1180),
    clip(`To recap ${topic}: ${briefCore} Keep the key model ${model} ready, and remember: ${tip}`, 1180),
  ];

  // A full explanation (optional third element of a subtopic) replaces the
  // short mechanism slide and its narration, without clipping.
  if (explanation) {
    bodies[1] = explanation;
    narrations[1] = explanation;
  }

  // Every on-screen body should be substantial enough to teach on its own.
  for (let index = 0; index < bodies.length; index += 1) {
    if (bodies[index].length < 100) {
      bodies[index] = clip(`${bodies[index]} ${model}. ${tip}`, 880);
    }
  }

  const steps = uniqueBy([
    clip(briefCore, 180),
    clip(`State the key model: ${model}`, 180),
    clip(`Apply it: ${firstSentence(overview, 150)}`, 180),
    clip(`Check the boundary case: ${firstSentence(tip, 150)}`, 180),
  ]).slice(0, 4);

  const labelSets = [
    labelsFor(role.short, title, clip(briefCore, 54)),
    labelsFor(title, role.short, clip(model, 54), clip(overviewCore, 54)),
    labelsFor('State the idea', 'Use the model', 'Work an example', 'Check the boundary'),
    labelsFor(model, `Focus: ${role.short}`, clip(briefCore, 54)),
    labelsFor('Given', 'Model', 'Worked result', 'Check'),
    labelsFor(tip, 'Definition first', title),
    labelsFor(role.short, clip(model, 54), 'Exam check'),
  ];

  const animationByKind = {
    flow: 'flow',
    example: 'process',
    formula: 'formula-set',
  };

  return KINDS.map((meta, index) => ({
    kind: meta.kind,
    kicker: meta.kicker,
    title: titles[index],
    body: bodies[index],
    narration: narrations[index],
    steps: meta.kind === 'steps' ? steps : [],
    animation: {
      visualType: animationByKind[meta.kind] || meta.visualType,
      visualLabels: labelSets[index],
      durationSeconds: 6,
    },
  }));
}

function buildPractice({ moduleTitle, subIndex, subName, brief, keyModel, examTip, question, modulePool, courseKeyModelPool, branchKeyModelPool, courseTitlePool, moduleTitlesInCourse, courseSubtopicPool = [], packSubtopicPool = [] }) {
  const optionsFor = (correct, distractors, shift) => {
    const choices = uniqueBy([correct, ...distractors].map((item) => clip(item, 195)));
    const answerText = clip(correct, 195);
    const answerIndex = choices.indexOf(answerText);
    if (answerIndex < 0 || choices.length !== 4) return null;
    const rotated = rotate(choices, shift);
    return {
      options: rotated,
      answerIndex: rotated.indexOf(answerText),
    };
  };

  const banks = [];

  // Q1 — the module's own authored question (with a grounded fallback if its
  // imported distractors contain duplicates).
  const importedOptions = question && Array.isArray(question.distractors)
    ? [question.answer, ...question.distractors]
    : [];
  const imported = question && question.question && importedOptions.length === 4
    ? optionsFor(question.answer, question.distractors, subIndex + 1)
    : null;
  if (imported) {
    banks.push({
      question: clip(question.question, 320),
      options: imported.options,
      answerIndex: imported.answerIndex,
      explanation: clip(question.explanation || `In ${moduleTitle}: ${keyModel}`, 500),
      skill: 'recall',
    });
  } else {
    const others = uniqueBy(moduleTitlesInCourse.filter((item) => item !== moduleTitle)).slice(0, 3);
    const fallback = optionsFor(moduleTitle, others, subIndex + 1);
    if (fallback) {
      banks.push({
        question: clip(`Which module belongs to this course and covers ${moduleTitle}?`, 320),
        options: fallback.options,
        answerIndex: fallback.answerIndex,
        explanation: clip(`The module is ${moduleTitle}. ${firstSentence(brief, 220)}`, 500),
        skill: 'recall',
      });
    }
  }

  // Q2 — match the subtopic brief to its name. Every brief is printed in the
  // lesson's intro/concept scenes, so the question is answerable from the lesson.
  const briefOption = (entry) => clip(`${clip(entry[0], 40)}: ${clip(entry[1], 150)}`, 195);
  const correctBrief = briefOption([subName, brief]);
  const otherBriefs = uniqueBy(modulePool
    .map(briefOption)
    .filter((item) => item !== correctBrief));
  const chosenBriefs = rotate(otherBriefs, subIndex).slice(0, 3);
  const subtopicChoice = optionsFor(correctBrief, chosenBriefs, subIndex + 2);
  if (subtopicChoice && chosenBriefs.length === 3) {
    banks.push({
      question: clip(`Which statement describes "${subName}" in ${moduleTitle}?`, 320),
      options: subtopicChoice.options,
      answerIndex: subtopicChoice.answerIndex,
      explanation: clip(`${subName}: ${brief}`, 500),
      skill: 'concept',
    });
  }

  // Q3 — identify the module's core model, which appears in the formula scene.
  const modelDistractors = uniqueBy([
    ...courseKeyModelPool,
    ...branchKeyModelPool,
  ].filter((item) => item !== keyModel)).slice(0, 3);
  const modelChoice = optionsFor(keyModel, modelDistractors, subIndex + 3);
  if (modelChoice && modelDistractors.length === 3) {
    banks.push({
      question: clip(`Which core model underpins ${moduleTitle}?`, 320),
      options: modelChoice.options,
      answerIndex: modelChoice.answerIndex,
      explanation: clip(`Core model: ${keyModel}. Exam reminder: ${examTip}`, 500),
      skill: 'application',
    });
  }

  // Last-resort grounded question so every bank clears MIN_QUESTIONS = 3.
  if (banks.length < 3) {
    const others = uniqueBy(courseTitlePool.filter((item) => item !== moduleTitle)).slice(0, 3);
    const choice = optionsFor(moduleTitle, others, subIndex + 4);
    if (choice) {
      banks.push({
        question: clip(`Which module's key model is "${clip(keyModel, 140)}"?`, 320),
        options: choice.options,
        answerIndex: choice.answerIndex,
        explanation: clip(`${moduleTitle}: ${firstSentence(brief, 220)}`, 500),
        skill: 'recall',
      });
    }
  }
  // Topic-name question for small courses (a course with only three modules
  // cannot supply three other module titles). Distractors are other topics of
  // the same course, or of the pack when the course is too small.
  if (banks.length < 3) {
    const pool = (courseSubtopicPool.length >= 3 ? courseSubtopicPool : packSubtopicPool);
    const names = uniqueBy(pool.filter((item) => item !== subName)).slice(0, 3);
    const choice = names.length === 3 ? optionsFor(subName, names, subIndex + 5) : null;
    if (choice) {
      banks.push({
        question: clip(`Which topic is covered in ${moduleTitle}?`, 320),
        options: choice.options,
        answerIndex: choice.answerIndex,
        explanation: clip(`${subName}: ${brief}`, 500),
        skill: 'recall',
      });
    }
  }

  return banks.slice(0, 3);
}

function buildBranchLessons(branchKey, pack, approvedIds, packOptions = {}) {
  const lessons = [];
  const programName = packOptions.program || 'B.E. / B.Tech';
  // A curator candidate pack has no outline/detailed split: every lesson is a
  // candidate and says so, and faculty review is required before class use.
  const candidatePack = Boolean(packOptions.candidateOnly);
  const allKeyModels = pack.semesters.flatMap((course) => course.modules.map((mod) => mod.keyModel));
  const allSubtopicNames = pack.semesters.flatMap((course) => course.modules.flatMap((mod) => (mod.subtopics || []).map((entry) => clean(entry[0], 100))));

  for (const course of pack.semesters) {
    // Engineering packs (no programme override) are theory-only; BCA, B.Com, etc. are unaffected.
    if (!packOptions.program && NON_THEORY_RX.test(course.name)) continue;
    const courseTitlePool = course.modules.map((mod) => mod.title);
    const courseSubtopicNames = course.modules.flatMap((mod) => (mod.subtopics || []).map((entry) => clean(entry[0], 100)));
    const courseKeyModelPool = course.modules.map((mod) => mod.keyModel);
    const moduleTitlesInCourse = courseTitlePool;

    for (let modIndex = 0; modIndex < course.modules.length; modIndex += 1) {
      const mod = course.modules[modIndex];
      const outlineOnly = candidatePack ? false : moduleQuality(branchKey, course, mod) === 'outline-only';
      const codeSuffix = course.courseCode ? ` (${course.courseCode})` : '';
      const semesterPart = course.semester == null ? '' : `Semester ${course.semester} · `;
      const moduleLabel = `${semesterPart}Module ${modIndex + 1} · ${labelTitle(mod.title)}${codeSuffix}`;
      const moduleName = clip(mod.title, 140);
      const modulePool = Array.isArray(mod.subtopics) ? mod.subtopics : [];

      for (let subIndex = 0; subIndex < modulePool.length; subIndex += 1) {
        const [subNameRaw, briefRaw, explanationRaw] = modulePool[subIndex];
        const subName = clip(subNameRaw, 100);
        const brief = clean(briefRaw);
        // Optional full explanation: plain text, paragraphs separated by blank lines.
        const explanation = explanationRaw
          ? String(explanationRaw).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*\n\s*/g, ' ').trim()
          : '';
        const idStem = course.courseCode
        ? course.courseCode.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        : course.id;
        const id = `${idStem}-m${modIndex + 1}-t${subIndex + 1}`;
        if (approvedIds.has(id)) continue;

        const role = ROLES[subIndex] || ROLES[0];
        const topic = clip(subIndex === 0 ? `${moduleName} Fundamentals` : `${moduleName} — ${subName}`, 180);
        const slides = buildScenes({
          title: moduleName,
          topic,
          role,
          brief,
          explanation,
          overview: clean(mod.overview),
          keyModel: clean(mod.keyModel),
          workedExample: clean(mod.workedExample),
          examTip: clean(mod.examTip),
          prerequisites: mod.prerequisites,
        });
        const practice = buildPractice({
          moduleTitle: moduleName,
          subIndex,
          subName,
          brief,
          keyModel: clean(mod.keyModel),
          examTip: clean(mod.examTip),
          question: mod.question,
          modulePool,
          courseKeyModelPool,
          branchKeyModelPool: allKeyModels,
          courseTitlePool,
          moduleTitlesInCourse,
          courseSubtopicPool: courseSubtopicNames,
          packSubtopicPool: allSubtopicNames,
        });
        if (practice.length < 3) {
          throw new Error(`${id}: could not build 3 valid practice questions from imported material`);
        }

        lessons.push({
          id,
          program: programName,
          branch: packOptions.program ? null : branchKey,
          subject: clip(course.name, 180),
          module: moduleLabel,
          semester: course.semester == null ? '' : String(course.semester),
          topic,
          summary: candidatePack
            ? summaryWithEllipsis(sentences(slides[1].body)[0] || topic, 220)
            : clip(sentences(slides[1].body)[0] || topic, 220),
          status: 'candidate',
          sourceQuality: candidatePack ? 'curator-candidate' : (outlineOnly ? 'outline-only' : 'detailed'),
          reviewNote: candidatePack
            ? `Curator-authored ${programName} candidate study pack. No university course code is asserted. Faculty review is required before a class uses it.`
            : outlineOnly
              ? 'Generated from an outline-only imported module; the college handout and a subject reviewer must supply verified formulas and worked values before student release.'
              : 'Generated from the imported 2026 branch candidate pack; owner subject review required before student release.',
          sourceTopic: {
            sourcePack: candidatePack ? path.basename(String(packOptions.fileName || `${branchKey}-2026-seed.json`)) : path.basename(pack.provenance?.sourceFile || `${branchKey}-2026-seed.json`),
            courseId: course.id,
            courseCode: course.courseCode,
            courseName: course.name,
            moduleId: mod.id,
            moduleName: mod.title,
            topicId: `m${modIndex + 1}-t${subIndex + 1}`,
            subtopicName: subName,
            semester: course.semester ?? null,
          },
          slides,
          practice,
        });
      }
    }
  }
  return lessons;
}

function seedDocument(branchKey, pack, lessons, packOptions = {}) {
  if (packOptions.program) {
    return {
      note: `Generated candidate catalog lessons for ${packOptions.program} from the curator-authored study pack. One lesson per subtopic. Faculty review is required before a class uses them. Run tools/seed-real-catalog.js --all to validate and seed.`,
      provenance: pack.provenance,
      program: packOptions.program,
      status: 'candidate',
      generatedBy: 'tools/build-catalog-seeds.js',
      lessons,
    };
  }
  return {
    note: `Generated candidate catalog lessons for B.E./B.Tech ${branchKey} from the imported 2026 branch pack. One lesson per subtopic; owner-approved lessons in cse-sem1-lessons.json take precedence. Run tools/seed-real-catalog.js --all to validate and seed.`,
    provenance: pack.provenance,
    branch: branchKey,
    status: 'candidate',
    generatedBy: 'tools/build-catalog-seeds.js',
    lessons,
  };
}

function parseArgs(argv) {
  const options = { check: false, branch: null };
  for (const arg of argv) {
    if (arg === '--check') options.check = true;
    else if (arg.startsWith('--branch=')) options.branch = arg.slice('--branch='.length).toUpperCase();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const approved = readJson(APPROVED_SEED);
  const approvedIds = new Set((approved.lessons || []).map((lesson) => lesson.id));
  const selected = PACKS.filter(([, key]) => !options.branch || key === options.branch);
  if (!selected.length) throw new Error(`Unknown branch: ${options.branch}`);

  let stale = 0;
  for (const [fileStem, branchKey, fileName, packOptions = {}] of selected) {
    const pack = readJson(path.join(EXTERNAL_DIR, fileName));
    const lessons = buildBranchLessons(branchKey, pack, approvedIds, { ...packOptions, fileName });
    const outPath = path.join(SEED_DIR, `${fileStem}-2026-lessons.json`);
    const text = `${JSON.stringify(seedDocument(branchKey, pack, lessons, packOptions))}\n`;
    const detailed = lessons.filter((l) => l.sourceQuality === 'detailed').length;

    if (options.check) {
      const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
      if (current !== text) {
        console.error(`STALE ${path.relative(ROOT, outPath)} (${lessons.length} lessons, ${detailed} detailed)`);
        stale += 1;
      } else {
        console.log(`ok   ${path.relative(ROOT, outPath)} (${lessons.length} lessons, ${detailed} detailed)`);
      }
    } else {
      fs.writeFileSync(outPath, text);
      console.log(`wrote ${path.relative(ROOT, outPath)}: ${lessons.length} lessons (${detailed} detailed, ${lessons.length - detailed} other candidate)`);
    }
  }
  if (options.check && stale) {
    console.error('Run: node tools/build-catalog-seeds.js');
    return 1;
  }
  return 0;
}

module.exports = {
  NON_THEORY_RX,
  PACKS,
  moduleQuality,
  ROLES,
  buildBranchLessons,
  buildPractice,
  buildScenes,
  isOutlineOnly,
  labelTitle,
  parseArgs,
  seedDocument,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
