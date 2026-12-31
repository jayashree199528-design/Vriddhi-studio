#!/usr/bin/env node
/*
 * Converts the companion repo's B.Com, BBA, B.Sc and placement-aptitude data
 * into the study-pack format read by tools/build-catalog-seeds.js.
 *
 * The companion sources are TypeScript. Compile them to JS first (any TS 5
 * install works), for example:
 *
 *   tsc --outDir /tmp/tsout2 --module commonjs --target es2019 \
 *     --moduleResolution node --skipLibCheck --esModuleInterop \
 *     src/data/bbaSeedData.ts src/data/bscSeedData.ts \
 *     src/data/bcomSeedData.ts src/data/aptitudeSeedData.ts
 *
 * Then:
 *
 *   node tools/convert-companion-packs.js --source=/tmp/tsout2/data \
 *     --sourceCommit=<companion commit sha>
 *
 * Mapping (see docs/BCA-CONTENT-SCOPE.md for the BCA case):
 *   subject  -> course (semester = subject.semester; no course code)
 *   topic    -> module (overview / keyModel / workedExample / examTip / question)
 *   subtopic -> lesson (brief taken from the topic explanation section that
 *               matches it; see the mapping report printed at the end)
 *
 * Aptitude subjects apply to every programme and have no semester. They are
 * written as courses with semester null.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXTERNAL_DIR = path.join(ROOT, 'content', 'external');
const EXTRACTED_ON = '2026-12-31';
const SOURCE_REPO = 'smanoj1813-collab/Vriddhi-engineering';

function arg(name, fallback = '') {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const sourceDir = arg('source');
const sourceCommit = arg('sourceCommit');
if (!sourceDir || !sourceCommit) {
  console.error('usage: convert-companion-packs.js --source=<compiled data dir> --sourceCommit=<sha>');
  process.exit(2);
}

const req = (name) => require(path.join(path.resolve(sourceDir), name));
const bba = req('bbaSeedData.js');
const bsc = req('bscSeedData.js');
const bcom = req('bcomSeedData.js');
const apt = req('aptitudeSeedData.js');

// Plain text from the companion's markdown explanations. Keeps prose; drops
// headings, tables, code fences, LaTeX delimiters and emphasis markers.
function plain(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*\|/.test(line) && !/^\s*-{3,}\s*$/.test(line) && !/^#{1,6}\s/.test(line))
    .map((line) => line
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/\$([^$]*)\$/g, '$1')
      .replace(/\\text\{([^}]*)\}/g, '$1')
      .replace(/\\(?:times)/g, '×')
      .replace(/[*_`>]/g, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim();
}

function clipAtWord(text, max) {
  const value = String(text || '').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}.`;
}

// Whole sentences only. Splits after ., ! or ? followed by a capital, digit or bracket.
function sentencesOf(text) {
  return String(text || '').trim().split(/(?<=[.!?])\s+(?=[A-Z0-9(“"'])/).filter(Boolean);
}

// Whole sentences that fit in max characters. A sentence is never cut.
function clipSentences(text, max) {
  const out = [];
  let length = 0;
  for (const sentence of sentencesOf(text)) {
    if (length + sentence.length + (out.length ? 1 : 0) > max) break;
    out.push(sentence);
    length += sentence.length + (out.length > 1 ? 1 : 0);
  }
  return out.length ? out.join(' ') : sentencesOf(text)[0] || '';
}

// Splits the sentences into n contiguous groups in source order, so each
// subtopic gets its own grounded text. Returns null when there are too few.
function groupSentences(text, n) {
  const sentences = sentencesOf(text);
  if (sentences.length < n || n === 0) return null;
  const groups = [];
  let start = 0;
  for (let i = 0; i < n; i += 1) {
    const size = Math.ceil((sentences.length - start) / (n - i));
    groups.push(sentences.slice(start, start + size).join(' '));
    start += size;
  }
  return groups;
}

// The "### " sections of a topic explanation, in order, as plain text.
function sections(md) {
  const parts = String(md || '').split(/^###\s+.*$/m).slice(1);
  return parts.map((part) => plain(part)).filter(Boolean);
}

function firstProse(md, max = 420) {
  const lines = String(md || '').split('\n').filter((line) => line.trim() && !/^\s*#/.test(line));
  return clipSentences(plain(lines.join('\n')), max);
}

function questionFor(topic, questions) {
  const ids = [...(topic.featuredQuestionIds || [])];
  for (const id of ids) {
    const q = questions.find((item) => item.id === id);
    if (q && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.correctIndex)) {
      return toImported(q);
    }
  }
  return null;
}

function toImported(q) {
  const answer = q.options[q.correctIndex];
  return {
    question: q.questionText,
    answer,
    distractors: q.options.filter((_, i) => i !== q.correctIndex),
    explanation: plain(q.explanation),
  };
}

const mapping = { subtopics: 0, bySection: 0, fallback: 0, withQuestion: 0, topics: 0 };

function buildModule(topic, subjectQuestions) {
  mapping.topics += 1;
  const subtopics = Array.isArray(topic.subtopics) ? topic.subtopics : [];
  const parts = sections(topic.explanationMd);
  const formula = (topic.formulas || [])[0];
  const step = (topic.howToSolve || [])[0];
  const trick = (topic.tricks || [])[0];
  const question = questionFor(topic, subjectQuestions);
  if (question) mapping.withQuestion += 1;

  // Brief per subtopic: the matching "###" section when the counts agree;
  // otherwise the topic's sentences split into contiguous groups in order.
  const allText = plain(topic.explanationMd);
  const groups = parts.length === subtopics.length
    ? null
    : groupSentences(allText, subtopics.length);
  const pairs = subtopics.map((name, index) => {
    mapping.subtopics += 1;
    let brief;
    if (!groups) {
      brief = parts[index];
      mapping.bySection += 1;
    } else {
      brief = groups[index];
      mapping.fallback += 1;
    }
    return [clipAtWord(name, 120), clipSentences(brief || allText || name, 600)];
  });

  return {
    id: topic.id,
    title: topic.title,
    overview: firstProse(topic.explanationMd, 420) || topic.title,
    subtopics: pairs,
    keyModel: clipAtWord(formula ? (formula.formula || formula.label) : topic.title, 300),
    workedExample: clipAtWord(step ? `${step.step}. ${step.detail}` : '', 500),
    examTip: clipAtWord(trick ? (trick.whenToUse || trick.trick || trick.title) : '', 300),
    ...(question ? { question } : {}),
  };
}

function buildCourse({ subject, topics, questions, idPrefix, semester }) {
  const id = `${idPrefix}-${subject.id.replace(/^(?:ba|bba|bsc)-karnataka-/, '')}`;
  const subjectTopics = (topics[subject.id] || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const subjectQuestions = questions.filter((q) => q.prepTags && q.prepTags.subjectId === subject.id);
  return {
    id,
    name: subject.name,
    semester,
    order: subject.order,
    courseCode: null,
    description: clipAtWord(subject.description || '', 400),
    modules: subjectTopics.map((topic) => buildModule(topic, subjectQuestions)),
  };
}

function topicPack({ label, programTag, subjects, topics, questions, idPrefix, sourceFile, status }) {
  const picked = subjects
    .filter((s) => (s.programs || []).includes(programTag))
    .sort((a, b) => (a.semester || 99) - (b.semester || 99) || (a.order || 0) - (b.order || 0));
  const semesters = picked.map((subject) => buildCourse({
    subject, topics, questions, idPrefix, semester: subject.semester,
  })).map((course, index) => ({ ...course, order: index + 1 }));
  return {
    provenance: {
      sourceRepo: SOURCE_REPO,
      sourceFile,
      sourceCommit,
      extractedOn: EXTRACTED_ON,
      status,
      programme: label,
      omitted: [],
    },
    semesters,
  };
}

const CANDIDATE_NOTE = (programme) => `candidate — curator-authored ${programme} study pack from the companion repo. Not an official university scheme; no course codes asserted. Faculty review required before a class uses it.`;

const packs = {
  'bcom-2026-seed.json': topicPack({
    label: 'B.Com',
    programTag: 'bcom',
    subjects: bcom.BCOM_SUBJECTS,
    topics: bcom.SEEDED_BCOM_TOPICS,
    questions: bcom.SEEDED_BCOM_QUESTIONS,
    idPrefix: 'bcom',
    sourceFile: 'functions/src/data/bcomSeedData.ts (derived from bbaSeedData.ts, baSeedData.ts, bscSeedData.ts)',
    status: CANDIDATE_NOTE('B.Com'),
  }),
  'bba-2026-seed.json': topicPack({
    label: 'BBA',
    programTag: 'bba',
    subjects: bba.BBA_SUBJECTS,
    topics: bba.SEEDED_BBA_TOPICS,
    questions: bba.SEEDED_UNIVERSAL_QUESTIONS || [],
    idPrefix: 'bba',
    sourceFile: 'functions/src/data/bbaSeedData.ts',
    status: CANDIDATE_NOTE('BBA'),
  }),
  'bsc-2026-seed.json': topicPack({
    label: 'B.Sc',
    programTag: 'bsc',
    subjects: bsc.BSC_SUBJECTS,
    topics: bsc.SEEDED_BSC_TOPICS,
    questions: bsc.SEEDED_BSC_QUESTIONS,
    idPrefix: 'bsc',
    sourceFile: 'functions/src/data/bscSeedData.ts',
    status: `${CANDIDATE_NOTE('B.Sc')} Covers semesters 1–4 only; the companion source has no semester 5–6 B.Sc subjects.`,
  }),
};

// Placement aptitude: one course per subject, no semester. Applies to every
// programme; the storefront shows it beside each programme's own shelf.
const aptSubjects = apt.APTITUDE_SUBJECTS || [];
const aptCourses = aptSubjects.map((subject, index) => {
  const course = buildCourse({
    subject: { ...subject, order: index + 1 },
    topics: apt.SEEDED_APTITUDE_TOPICS,
    questions: apt.SEEDED_APTITUDE_QUESTIONS || [],
    idPrefix: 'apt',
    semester: null,
  });
  return { ...course, id: subject.id, order: index + 1 };
});
packs['aptitude-2026-seed.json'] = {
  provenance: {
    sourceRepo: SOURCE_REPO,
    sourceFile: 'functions/src/data/aptitudeSeedData.ts (quant, reasoning, verbal)',
    sourceCommit,
    extractedOn: EXTRACTED_ON,
    status: 'candidate — curator-authored placement aptitude content (quantitative aptitude, logical reasoning, verbal ability). Applies to every programme. Not tied to a company or exam pattern. Faculty review required before a class uses it.',
    programme: 'Placement Aptitude',
    omitted: [],
  },
  semesters: aptCourses,
};

for (const [fileName, pack] of Object.entries(packs)) {
  const file = path.join(EXTERNAL_DIR, fileName);
  fs.writeFileSync(file, `${JSON.stringify(pack, null, 2)}\n`);
  const modules = pack.semesters.reduce((n, c) => n + c.modules.length, 0);
  const subtopics = pack.semesters.reduce((n, c) => n + c.modules.reduce((m, mod) => m + mod.subtopics.length, 0), 0);
  console.log(`wrote ${path.relative(ROOT, file)}: ${pack.semesters.length} courses, ${modules} modules, ${subtopics} subtopics`);
}

console.log(`mapping: topics ${mapping.topics}, subtopics ${mapping.subtopics}, brief from matching section ${mapping.bySection}, brief from topic opening ${mapping.fallback}, module with imported MCQ ${mapping.withQuestion}`);
