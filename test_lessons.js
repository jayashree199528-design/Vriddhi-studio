// test_lessons.js
//
// The link between the curriculum and a lesson. A syllabus topic is not a
// lesson: a lesson is a seven-scene storyboard in content/lessons/ whose
// sourceTopic points at a real topic in the curriculum.
//
// These tests hold that link together. Without them a storyboard can silently
// drift to a topic that no longer exists, or quietly stop matching the shape
// the renderer and the AI prompt both expect.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const logic = require('./functions/logic');
const backlog = require('./tools/lesson-backlog');
const visuals = require('./lesson-visuals.js');

const ROOT = __dirname;
const LESSON_DIR = path.join(ROOT, 'content', 'lessons');
const EXEMPLAR = path.join(LESSON_DIR, 'cs301-hashing.storyboard.json');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function curriculum() {
  return backlog.loadCurriculum();
}

/** Find the curriculum document that owns a storyboard's sourceTopic. */
function curriculumDocFor(source, docs) {
  const entry = docs.find((doc) => (doc.doc.curriculum?.id || doc.doc.curriculum?.id === '') === source.curriculumId)
    || docs.find((doc) => (doc.doc.courses || []).some((course) => course.id === source.courseId));
  assert.ok(entry, `no curriculum contains sourceTopic ${source.courseId}/${source.moduleId}/${source.topicId}`);
  return entry.doc;
}

function storyboards() {
  return fs.readdirSync(LESSON_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ name, doc: JSON.parse(fs.readFileSync(path.join(LESSON_DIR, name), 'utf8')) }));
}

test('the exemplar storyboard normalises into the seven scenes the renderer draws', () => {
  const doc = JSON.parse(fs.readFileSync(EXEMPLAR, 'utf8'));
  const lesson = logic.normalizeStoryboard(doc, { topic: doc.title });

  assert.equal(lesson.scenes.length, 7);
  assert.deepEqual(lesson.scenes.map((scene) => scene.kind), logic.SCENE_ORDER);
  assert.deepEqual(lesson.scenes.map((scene) => scene.visualType),
    ['title', 'concept-map', 'flow', 'equation', 'example', 'memory', 'recap']);
  assert.equal(lesson.title, doc.title);
});

test('every scene is speakable: narration, labels and a believable duration', () => {
  const doc = JSON.parse(fs.readFileSync(EXEMPLAR, 'utf8'));
  for (const scene of doc.scenes) {
    assert.ok(scene.explanation.length > 80, `${scene.kind}: on-screen text is too thin to teach anything`);
    assert.ok(scene.narration.length > 120, `${scene.kind}: narration must carry the spoken explanation`);
    assert.ok(scene.visualLabels.length >= 2 && scene.visualLabels.length <= 4,
      `${scene.kind}: the visual takes two to four labels`);
    for (const label of scene.visualLabels) {
      assert.ok(label.length <= 54, `${scene.kind}: label "${label}" is longer than the renderer allows`);
    }
    assert.ok(scene.durationSeconds >= 4 && scene.durationSeconds <= 9,
      `${scene.kind}: duration is clamped to 4–9 seconds by the schema`);
  }
});

test('the exemplar points at a topic that exists, in the right course and module', () => {
  const doc = JSON.parse(fs.readFileSync(EXEMPLAR, 'utf8'));
  const { docs } = curriculum();
  const source = doc.sourceTopic;

  const curriculumDoc = curriculumDocFor(source, docs);
  assert.equal(curriculumDoc.curriculum.id, source.curriculumId);
  const course = curriculumDoc.courses.find((entry) => entry.id === source.courseId);
  assert.ok(course, `course ${source.courseId} is not in the curriculum`);
  assert.equal(course.code, source.courseCode);
  const module = (course.modules || []).find((entry) => entry.id === source.moduleId);
  assert.ok(module, `module ${source.moduleId} is not in ${course.code}`);
  const topic = (module.topics || []).find((entry) => entry.id === source.topicId);
  assert.ok(topic, `topic ${source.topicId} is not in ${course.code} ${module.id}`);
  assert.equal(topic.name, 'Hashing', 'the storyboard must cover the topic it claims');
});

test('the backlog enumerates every topic once, with a stable lesson id', () => {
  const { docs } = curriculum();
  const allRows = docs.reduce((acc, entry) => acc.concat(backlog.backlogRows(entry.doc)), []);
  const rows = backlog.attachStoryboards(allRows, backlog.storyboards());
  assert.equal(rows.length, 661, 'both curricula: 486 model topics + 175 owner-sheet topics');
  assert.equal(new Set(rows.map((row) => row.lessonId)).size, rows.length, 'lesson ids are unique');

  const semesters = new Set(rows.map((row) => row.semester));
  assert.deepEqual([...semesters].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);

  const hashing = rows.find((row) => row.lessonId === 'cs301-m4-t2');
  assert.ok(hashing, 'the exemplar topic is in the backlog');
  assert.equal(hashing.authored, true, 'an existing storyboard is marked as authored');
  assert.equal(hashing.storyboard, 'cs301-hashing.storyboard.json');

  const pointers = rows.find((row) => row.lessonId === 'cse-bcse104-m4-t1');
  assert.ok(pointers, 'the owner-sheet Pointers topic is in the backlog');
  assert.equal(pointers.authored, true, 'the pointers storyboard is marked as authored');
  assert.equal(pointers.courseCode, 'CSE-BCSE104', 'course codes from the owner sheet survive into the backlog');
});

test('every storyboard in the repository resolves to a real topic', () => {
  const { docs } = curriculum();
  const allRows = docs.reduce((acc, entry) => acc.concat(backlog.backlogRows(entry.doc)), []);
  const rows = backlog.attachStoryboards(allRows, backlog.storyboards());
  const orphans = backlog.findOrphans(rows, backlog.storyboards());
  assert.deepEqual(orphans, [], 'a storyboard that names a missing topic is a broken lesson');

  for (const { name, doc } of storyboards()) {
    assert.ok(Array.isArray(doc.scenes) && doc.scenes.length === 7, `${name} must have seven scenes`);
    assert.equal(typeof doc.reviewed, 'boolean', `${name} must say whether a human reviewed it`);
    assert.ok(doc.reviewNote && doc.reviewNote.length > 20, `${name} needs a review note`);
  }
});

test('every scene of the exemplar actually draws its diagram', () => {
  // The storyboard schema is satisfied by text alone; this renders each scene
  // through the real drawing code, so a lesson cannot pass CI while its
  // diagram silently draws nothing.
  const doc = JSON.parse(fs.readFileSync(EXEMPLAR, 'utf8'));
  const lesson = logic.normalizeStoryboard(doc, { topic: doc.title });
  const box = { x: 0, y: 0, width: 640, height: 360 };
  const theme = { fg: '#123', accent: '#0a7', dim: '#888', font: '16px sans' };

  for (const scene of lesson.scenes) {
    const texts = [];
    const gradient = { addColorStop() {} };
    const base = {
      measureText: (value) => ({ width: String(value).length * 6 }),
      createLinearGradient: () => gradient,
      createRadialGradient: () => gradient,
      fillText: (value) => texts.push(String(value)),
      strokeText: (value) => texts.push(String(value)),
    };
    const ctx = new Proxy(base, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === 'canvas') return { width: 640, height: 360 };
        return () => {};
      },
      set(target, prop, value) { target[prop] = value; return true; },
    });

    const type = visuals.renderSceneDiagram(ctx, box, scene, 0.8, theme);
    assert.ok(type, `${scene.kind}: the renderer returned nothing to draw`);
    assert.ok(texts.length >= 1, `${scene.kind}: the diagram drew no text at all`);
  }
});

test('the CSV export survives a comma in a course name', () => {
  const rows = [{
    semester: 1, courseCode: 'CS101', courseName: 'Problem Solving, with C', module: 'Basics',
    topic: 'Loops', topicId: 'm1-t1', subtopics: 3, lessonId: 'cs101-m1-t1', authored: false, storyboard: null,
  }];
  const csv = backlog.toCsv(rows);
  assert.match(csv, /"Problem Solving, with C"/);
  assert.equal(csv.trim().split('\n').length, 2);
});

function run() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(`     ${error.message}`);
    }
  }
  if (failed) {
    console.error(`\n${failed} lesson test(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\nLesson pipeline tests passed.');
  }
}

run();
