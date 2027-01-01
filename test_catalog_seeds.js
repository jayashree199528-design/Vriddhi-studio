// test_catalog_seeds.js
//
// The imported branch packs (content/external/*-2026-seed.json) are the source
// of truth for all five B.E./B.Tech programmes. These tests hold the bridge
// from those packs to the catalog seeds (content/seed/*-lessons.json):
// every subtopic gets exactly one lesson, approved lessons are never replaced,
// every lesson passes the real server publish/practice validators, and the
// generated files are reproducible.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const generator = require('./tools/build-catalog-seeds');
const seedTool = require('./tools/seed-real-catalog');
const { toCatalogEntry } = require('./functions/b2c-logic');
const { normalizeQuestions } = require('./functions/practice-logic');

const ROOT = __dirname;
const EXTERNAL_DIR = path.join(ROOT, 'content', 'external');
const SEED_DIR = path.join(ROOT, 'content', 'seed');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function allSeedLessons() {
  return fs.readdirSync(SEED_DIR)
    .filter((name) => name.endsWith('-lessons.json'))
    .sort()
    .map((name) => ({ file: name, doc: readJson(path.join(SEED_DIR, name)) }));
}

// A pack belongs to the programme it names: engineering packs by branch,
// the BCA candidate pack by its programme (it has no branch).
const packMatches = (lesson, branch, packOptions = {}) => (packOptions.program
  ? lesson.program === packOptions.program
  : lesson.branch === branch);

test('every imported subtopic across all packs has exactly one catalog lesson', () => {
  let subtopicCount = 0;
  for (const [, branch, fileName, packOptions = {}] of generator.PACKS) {
    const pack = readJson(path.join(EXTERNAL_DIR, fileName));
    for (const course of pack.semesters) {
      // Engineering packs are theory-only: labs, workshops, projects and internships are not lessons.
      if (!packOptions.program && generator.NON_THEORY_RX.test(course.name)) continue;
      for (const mod of course.modules) subtopicCount += (mod.subtopics || []).length;
    }
  }
  const seedDocs = allSeedLessons();
  const lessons = seedDocs.flatMap(({ doc }) => doc.lessons || []);
  // Theory-only engineering (labs, workshops, projects, internships and seminars removed)
  // + BCA 440 + B.Com 290 + BBA 155 + B.Sc 200 + BA 250 + aptitude 310.
  assert.equal(subtopicCount, 5235, 'the imported packs contain 5,235 theory subtopics');
  assert.equal(lessons.length, subtopicCount, 'one lesson per subtopic, no gaps or duplicates');
  assert.equal(new Set(lessons.map((lesson) => lesson.id)).size, lessons.length, 'lesson ids are unique');
  assert.deepEqual(
    [...new Set(lessons.filter((lesson) => lesson.branch).map((lesson) => lesson.branch))].sort(),
    ['CIVIL', 'CSE', 'ECE', 'EEE', 'MECH'],
    'every engineering branch contributes lessons'
  );
  for (const [, branch, , packOptions] of generator.PACKS) {
    assert.ok(lessons.some((lesson) => packMatches(lesson, branch, packOptions)), `${packOptions?.program || branch} is present`);
  }
});

test('the 26 owner-approved Semester 1 lessons survive generation untouched', () => {
  const approved = readJson(path.join(SEED_DIR, 'cse-sem1-lessons.json')).lessons;
  const byId = new Map(allSeedLessons().flatMap(({ doc }) => (doc.lessons || []).map((l) => [l.id, l])));
  assert.equal(approved.length, 26);
  for (const lesson of approved) {
    assert.deepEqual(byId.get(lesson.id), lesson, `${lesson.id} must not be regenerated`);
  }
});

test('every generated lesson passes the real publish and practice validators', () => {
  const lessons = allSeedLessons()
    .flatMap(({ doc }) => doc.lessons || [])
    .filter((lesson) => lesson.status !== 'approved');
  for (const lesson of lessons) {
    let entry;
    try {
      entry = toCatalogEntry(lesson);
    } catch (error) {
      assert.fail(`${lesson.id}: ${error.message}`);
    }
    assert.equal(entry.scenes.length, 7, `${lesson.id} has seven scenes`);
    assert.equal(entry.status, 'published', `${lesson.id} is catalog-shaped`);
    const bank = normalizeQuestions(lesson.practice, { lessonId: entry.id });
    assert.equal(bank.errors.length, 0, `${lesson.id}: ${bank.errors.join('; ')}`);
    assert.ok(bank.questions.length >= 3, `${lesson.id} has at least 3 practice questions`);
    assert.equal(new Set(entry.scenes.map((scene) => scene.title)).size, 7,
      `${lesson.id}: the seven scene titles are distinct drill-down links`);
    for (const scene of entry.scenes) {
      assert.ok(scene.title && (scene.body || scene.narration), `${lesson.id}: ${scene.kind} has content`);
      assert.ok(scene.body.length >= 80, `${lesson.id}: ${scene.kind} on-screen text is substantial`);
      assert.ok(scene.narration.length >= 120, `${lesson.id}: ${scene.kind} narration is speakable`);
      assert.ok(scene.animation.visualLabels.length >= 2, `${lesson.id}: ${scene.kind} has diagram labels`);
    }
    if (entry.semester) {
      assert.equal(String(entry.semester), String(lesson.semester), `${lesson.id}: semester matches module label`);
    }
    // Courses with a semester are labelled "Semester N · Module M · title".
    // Placement aptitude has no semester: its label is "Module M · title" and
    // its lesson semester is empty, so the storefront shows it on every shelf.
    const parsed = /^(?:Semester\s+(\d{1,2})\s*·\s*)?Module\s+(\d{1,2})\s*·\s*(.+?)(?:\s*\(([^)]+)\))?$/.exec(lesson.module);
    assert.ok(parsed, `${lesson.id}: module label must parse for the storefront drill-down`);
    if (lesson.semester) {
      assert.equal(parsed[1], String(lesson.semester), `${lesson.id}: label semester`);
    } else {
      assert.equal(parsed[1], undefined, `${lesson.id}: a lesson without a semester has no semester in its label`);
    }
    assert.equal(parsed[4] || null, lesson.sourceTopic.courseCode || null, `${lesson.id}: label course code`);
  }
});

test('outline-only imported modules are honestly flagged and detailed ones are not', () => {
  for (const [, branchKey, fileName, packOptions] of generator.PACKS) {
    const pack = readJson(path.join(EXTERNAL_DIR, fileName));
    const expected = new Map();
    for (const course of pack.semesters) {
      for (let mi = 0; mi < course.modules.length; mi += 1) {
        const mod = course.modules[mi];
        // Candidate packs are never outline-only: each lesson is flagged as a candidate.
        const quality = packOptions?.candidateOnly ? 'curator-candidate' : generator.moduleQuality(branchKey, course, mod);
        for (let ti = 0; ti < (mod.subtopics || []).length; ti += 1) {
          const idStem = course.courseCode ? course.courseCode.toLowerCase() : course.id;
          expected.set(`${idStem}-m${mi + 1}-t${ti + 1}`, quality);
        }
      }
    }
    for (const lesson of allSeedLessons().flatMap(({ doc }) => doc.lessons || [])) {
      const want = expected.get(lesson.id);
      if (!want || lesson.status === 'approved') continue;
      assert.equal(lesson.sourceQuality, want, `${lesson.id}: sourceQuality matches the imported module`);
      assert.ok(lesson.reviewNote.length > 20, `${lesson.id}: review note explains the review gate`);
    }
  }
});

test('the committed branch files are reproducible from the generator', () => {
  const approvedIds = new Set(readJson(path.join(SEED_DIR, 'cse-sem1-lessons.json')).lessons.map((l) => l.id));
  for (const [fileStem, branch, fileName, packOptions = {}] of generator.PACKS) {
    const pack = readJson(path.join(EXTERNAL_DIR, fileName));
    const lessons = generator.buildBranchLessons(branch, pack, approvedIds, { ...packOptions, fileName });
    const expected = `${JSON.stringify(generator.seedDocument(branch, pack, lessons, packOptions))}\n`;
    const actual = fs.readFileSync(path.join(SEED_DIR, `${fileStem}-2026-lessons.json`), 'utf8');
    assert.equal(actual, expected, `${fileStem}-2026-lessons.json is up to date`);
  }
});

test('the seed tool selection and approval gates honour filters and precedence', () => {
  const cseSem1 = seedTool.collectLessons(seedTool.parseArgs(['--all', '--branch=CSE', '--semester=1']));
  assert.equal(cseSem1.length, 125, 'CSE Sem 1 = 99 generated + 26 approved (labs removed)');
  assert.equal(cseSem1.filter((l) => l.status === 'approved').length, 26, 'approved lessons kept on filter');
  const first = seedTool.collectLessons(seedTool.parseArgs(['--all', '--limit=3']));
  assert.equal(first.length, 3);
  assert.equal(seedTool.seedFiles(seedTool.parseArgs([])).length, 1);
  assert.ok(seedTool.seedFiles(seedTool.parseArgs(['--all'])).length >= 6);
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
    console.error(`\n${failed} catalog seed test(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\nCatalog seed tests passed.');
  }
}

test('a re-seed retires the outline lessons the new packs replaced, and nothing else', () => {
  // The detailed VTU layer gives ME/CV/ECE/EEE semesters 3–7 new course codes and
  // module counts, so old outline lessons (ids such as bmec302-m1-t1) would stay
  // published beside the new ones unless a re-seed retires them.
  const docs = [
    { id: 'bme301-m1-t1', data: { branch: 'MECH', status: 'published' } },
    { id: 'bmec302-m1-t1', data: { branch: 'MECH', status: 'published' } },
    { id: 'bmec302-m5-t5', data: { branch: 'MECH', status: 'retired' } },
    { id: 'cse-x', data: { branch: 'CSE', status: 'published' } },
    { id: 'bec302-m1-t1', data: { branch: 'ECE', status: 'published' } },
  ];
  const retire = seedTool.staleLessons(docs, ['bme301-m1-t1'], ['MECH']).map((doc) => doc.id);
  assert.deepEqual(retire, ['bmec302-m1-t1'],
    'only the MECH lesson absent from the new packs is retired; already-retired and other branches are left alone');
  assert.deepEqual(seedTool.staleLessons(docs, [], []), [], 'with no branches in scope nothing is retired');

  const { options } = { options: seedTool.parseArgs(['--retire-stale', '--all', '--write']) };
  assert.equal(options.retireStale, true, 'the flag is parsed');
});

run();
