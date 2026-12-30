#!/usr/bin/env node
// tools/lesson-backlog.js
//
// Turn the curriculum into the list of lessons that do not exist yet.
//
// The Studio models a syllabus; a syllabus is not a lesson. This tool is the
// bridge: it enumerates every topic in the curriculum, gives each one a stable
// id, and marks which topics already have a seven-scene storyboard in
// content/lessons/. It prints a summary by default; use --csv to hand the list
// to a reviewer or a spreadsheet.
//
// Usage:
//   node tools/lesson-backlog.js                 # summary by semester and course
//   node tools/lesson-backlog.js --csv           # one row per topic, to stdout
//   node tools/lesson-backlog.js --csv --out=backlog.csv
//   node tools/lesson-backlog.js --semester=3    # restrict to one semester
//   node tools/lesson-backlog.js --json          # machine-readable rows
//
// Exit code 1 means a storyboard points at a topic that does not exist in the
// curriculum — the two files have drifted apart and one of them is wrong.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'content');
const LESSON_DIR = path.join(ROOT, 'content', 'lessons');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Every curriculum seed in content/ contributes to the backlog. A file is a
 * curriculum document when it has courses and terms arrays; plan notes and
 * snapshots in subfolders are skipped. Storyboards may map into any of them.
 */
function loadCurriculum(dir = CONTENT_DIR) {
  const docs = [];
  if (!fs.existsSync(dir)) return { docs, rows: [] };
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let doc;
    try {
      doc = readJson(file);
    } catch (error) {
      continue; // validate-curriculum.js owns the "is this JSON readable" report
    }
    if (!doc || !Array.isArray(doc.courses) || !Array.isArray(doc.terms)) continue;
    docs.push({ file: path.relative(ROOT, file), doc });
  }
  if (!docs.length) {
    throw new Error('No curriculum documents found in content/ (a curriculum has courses and terms arrays).');
  }
  return { docs, rows: docs };
}

/** Stable, human-readable lesson id: course plus topic, e.g. cs301-m4-t2. */
function lessonIdFor(course, module, topic) {
  return `${String(course.code || course.id).toLowerCase()}-${topic.id}`;
}

/** Every topic in the curriculum, flattened, with the context a lesson needs. */
function backlogRows(doc) {
  const termById = new Map(doc.terms.map(term => [term.id, term]));
  const rows = [];
  for (const course of doc.courses) {
    const term = termById.get(course.termId);
    for (const module of course.modules || []) {
      for (const topic of module.topics || []) {
        rows.push({
          semester: term ? term.ordinal : null,
          termId: course.termId,
          courseId: course.id,
          courseCode: course.code || '',
          courseName: course.name,
          credits: course.credits,
          moduleId: module.id,
          module: module.name,
          topicId: topic.id,
          topic: topic.name,
          subtopics: (topic.subtopics || []).length,
          lessonId: lessonIdFor(course, module, topic),
        });
      }
    }
  }
  rows.sort((a, b) => (a.semester - b.semester)
    || a.courseCode.localeCompare(b.courseCode)
    || a.moduleId.localeCompare(b.moduleId)
    || a.topicId.localeCompare(b.topicId));
  return rows;
}

/** Storyboards present in the repository, keyed by the topic they claim to cover. */
function storyboards(dir = LESSON_DIR) {
  if (!fs.existsSync(dir)) return { byTopic: new Map(), files: [], orphans: [] };
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  const byTopic = new Map();
  const orphans = [];
  const loaded = [];
  for (const name of files.sort()) {
    const file = path.join(dir, name);
    let doc;
    try {
      doc = readJson(file);
    } catch (error) {
      orphans.push({ file: name, reason: `not valid JSON: ${error.message}` });
      continue;
    }
    const source = doc.sourceTopic;
    if (!source || !source.courseId || !source.moduleId || !source.topicId) {
      orphans.push({ file: name, reason: 'no sourceTopic {courseId, moduleId, topicId}' });
      continue;
    }
    byTopic.set(`${source.courseId}/${source.moduleId}/${source.topicId}`, name);
    loaded.push({ file: name, doc });
  }
  return { byTopic, files: loaded.map(item => item.file), orphans };
}

function attachStoryboards(rows, boards) {
  return rows.map(row => {
    const key = `${row.courseId}/${row.moduleId}/${row.topicId}`;
    const storyboard = boards.byTopic.get(key) || null;
    return { ...row, storyboard, authored: Boolean(storyboard) };
  });
}

/** Storyboards that name a topic the curriculum does not contain. */
function findOrphans(rows, boards) {
  const known = new Set(rows.map(row => `${row.courseId}/${row.moduleId}/${row.topicId}`));
  const orphans = [...boards.orphans];
  for (const [key, file] of boards.byTopic.entries()) {
    if (!known.has(key)) orphans.push({ file, reason: `sourceTopic ${key} is not in the curriculum` });
  }
  return orphans;
}

function summary(rows) {
  const bySemester = new Map();
  for (const row of rows) {
    const entry = bySemester.get(row.semester) || { topics: 0, authored: 0, courses: new Set() };
    entry.topics += 1;
    entry.authored += row.authored ? 1 : 0;
    entry.courses.add(row.courseCode);
    bySemester.set(row.semester, entry);
  }
  return [...bySemester.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([semester, entry]) => ({
      semester,
      courses: entry.courses.size,
      topics: entry.topics,
      authored: entry.authored,
      remaining: entry.topics - entry.authored,
    }));
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows) {
  const columns = ['semester', 'courseCode', 'courseName', 'module', 'topic', 'topicId', 'subtopics', 'lessonId', 'authored', 'storyboard'];
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map(column => {
      if (column === 'authored') return row.authored ? 'yes' : 'no';
      if (column === 'storyboard') return csvCell(row.storyboard || '');
      if (column === 'subtopics') return String(row.subtopics);
      return csvCell(row[column]);
    }).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = { csv: false, json: false, out: null, semester: null };
  for (const arg of argv) {
    if (arg === '--csv') options.csv = true;
    else if (arg === '--json') options.json = true;
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg.startsWith('--semester=')) options.semester = Number(arg.slice('--semester='.length));
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.csv && options.json) throw new Error('Choose --csv or --json, not both.');
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log('Usage: node tools/lesson-backlog.js [--csv|--json] [--out=path] [--semester=N]');
    return 0;
  }
  const { docs } = loadCurriculum();
  const rows = docs.reduce((acc, entry) => acc.concat(backlogRows(entry.doc)), []);
  const boards = storyboards();
  const scoped0 = attachStoryboards(rows, boards);
  const scoped = options.semester
    ? scoped0.filter(row => row.semester === options.semester)
    : scoped0;
  if (!scoped.length) {
    console.error(`No topics for semester ${options.semester}.`);
    return 1;
  }

  if (options.csv) {
    const csv = toCsv(scoped);
    if (options.out) {
      fs.writeFileSync(path.resolve(options.out), csv);
      console.log(`wrote ${scoped.length} rows to ${options.out}`);
    } else {
      process.stdout.write(csv);
    }
  } else if (options.json) {
    const output = JSON.stringify({ curricula: docs.map(entry => entry.doc.curriculum?.id || ''), rows: scoped }, null, 1);
    if (options.out) {
      fs.writeFileSync(path.resolve(options.out), output);
      console.log(`wrote ${scoped.length} rows to ${options.out}`);
    } else {
      process.stdout.write(`${output}\n`);
    }
  } else {
    const lines = summary(scoped).map(entry =>
      `  semester ${entry.semester}: ${entry.courses} courses, ${entry.topics} topics, ${entry.authored} storyboarded, ${entry.remaining} remaining`);
    const totals = scoped.reduce((acc, row) => ({
      topics: acc.topics + 1,
      authored: acc.authored + (row.authored ? 1 : 0),
    }), { topics: 0, authored: 0 });
    console.log(`${docs.map(entry => entry.doc.curriculum?.id || '(no id)').join(' + ')} — lesson backlog`);
    console.log(lines.join('\n'));
    console.log(`  total: ${totals.topics} topics, ${totals.authored} storyboarded, ${totals.topics - totals.authored} remaining`);
    if (!totals.authored) {
      console.log('  A topic becomes a lesson by adding content/lessons/<id>.storyboard.json; see docs/LESSONS.md.');
    }
  }

  const orphans = findOrphans(scoped0, boards);
  if (orphans.length) {
    console.error('\nStoryboards that do not match a curriculum topic:');
    for (const orphan of orphans) console.error(`  ${orphan.file}: ${orphan.reason}`);
    console.error('Fix the storyboard sourceTopic, or add the topic to the curriculum.');
    return 1;
  }
  return 0;
}

module.exports = {
  attachStoryboards,
  backlogRows,
  findOrphans,
  lessonIdFor,
  loadCurriculum,
  parseArgs,
  storyboards,
  summary,
  toCsv,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
