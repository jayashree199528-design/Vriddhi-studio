// functions/catalog-index-inspection.test.js
//
// `tools/inspect-catalog-index.js` is the only way to see the live index: the
// Firestore console renders `courses` as "Map of ~2100 is too large to display",
// so nobody can tell from the console whether the shelf is 245 real courses or a
// pile of stale keys. These tests pin the numbers it reports, because a
// diagnostic that quietly reads the wrong field is worse than none.

const assert = require('node:assert/strict');
const test = require('node:test');

const { summariseIndex, parseArgs } = require('../tools/inspect-catalog-index.js');

function course(program, subject, count, branch = '') {
  return { program, subject, branch, count, bySemester: { 1: count } };
}

function healthySummary() {
  return {
    version: 4,
    courses: {
      'B_E___B_Tech__CSE__Data_Structures': course('B.E. / B.Tech', 'Data Structures', 133, 'CSE'),
      'B_E___B_Tech__CSE__Operating_Systems': course('B.E. / B.Tech', 'Operating Systems', 78, 'CSE'),
      'B_Com__Microeconomics': course('B.Com', 'Microeconomics', 99),
    },
    showcase: { 'B.Com': { id: 'les-a', slug: 'b-com-microeconomics-price-elasticity' } },
    featured: [{ id: 'les-a', publishedAt: 1 }],
    codes: { CSE: { BCSE104: 25 } },
  };
}

test('the inspector reports courses, lessons and the per-course median', () => {
  const result = summariseIndex(healthySummary(), [], { expectedVersion: 4 });

  assert.equal(result.courses, 3);
  assert.equal(result.countedLessons, 310);
  assert.equal(result.medianLessonsPerCourse, 99, 'sorted 78, 99, 133 → median 99');
  assert.equal(result.averageLessonsPerCourse, 103.3);
  assert.deepEqual(result.byProgram, { 'B.E. / B.Tech': 2, 'B.Com': 1 });
  assert.deepEqual(result.problems, [], 'a healthy index reports no problems');
});

test('a shelf of two-lesson courses is called out, not averaged away', () => {
  const courses = {};
  for (let i = 0; i < 40; i += 1) {
    courses[`B_Com__Topic_${i}`] = course('B.Com', `Topic ${i}`, i === 0 ? 6 : 2);
  }
  const result = summariseIndex({ ...healthySummary(), courses }, [], { expectedVersion: 4 });

  assert.equal(result.courses, 40);
  assert.equal(result.thinCourses, 39, 'only the six-lesson course reaches the five-lesson bar');
  assert.equal(result.singletonCourses, 0);
  assert.equal(result.thinnest[0].count, 2);
});

test('courses count one lesson each is counted separately from thin courses', () => {
  const courses = {};
  for (let i = 0; i < 12; i += 1) courses[`k${i}`] = course('BCA', `Subject ${i}`, 1);
  const result = summariseIndex({ ...healthySummary(), courses }, [], { expectedVersion: 4 });

  assert.equal(result.singletonCourses, 12);
  assert.equal(result.thinCourses, 12);
});

test('a summary missing showcase, featured or codes is flagged — the exact fields the old trigger wiped', () => {
  const summary = { ...healthySummary(), showcase: {}, featured: [], codes: {} };
  const result = summariseIndex(summary, [], { expectedVersion: 4 });

  assert.equal(result.problems.length, 3);
  assert.match(result.problems.join(' '), /showcase is empty/);
  assert.match(result.problems.join(' '), /featured is empty/);
  assert.match(result.problems.join(' '), /codes is empty/);
});

test('a version mismatch is reported before anything else is believed', () => {
  const result = summariseIndex({ ...healthySummary(), version: 3 }, [], { expectedVersion: 4 });
  assert.match(result.problems[0], /version 3, the code expects 4/);
});

test('buckets are measured, and a course/bucket disagreement is caught', () => {
  const buckets = [
    { index: 'lessons-0', bytes: 200_000, lessons: 300 },
    { index: 'lessons-1', bytes: 250_000, lessons: 10 },
  ];
  const result = summariseIndex(healthySummary(), buckets, { expectedVersion: 4, bucketCount: 2 });

  assert.equal(result.bucketBytes, 450_000);
  assert.equal(result.bucketLessons, 310);
  assert.equal(result.biggestBucket.index, 'lessons-1');
  assert.deepEqual(result.problems, [], '310 in courses and 310 in buckets agree');

  const mismatched = summariseIndex(healthySummary(), [{ index: 'lessons-0', bytes: 1, lessons: 309 }], {
    expectedVersion: 4,
    bucketCount: 16,
  });
  assert.match(mismatched.problems.join(' '), /courses count 310 lesson\(s\) but the buckets hold 309/);
  assert.match(mismatched.problems.join(' '), /1 bucket document\(s\) found, the code expects 16/);
});

test('a summary near the 1 MiB document limit is warned about before it fails a write', () => {
  const summary = healthySummary();
  // ~900 KB of padding: enough to be within sight of the limit, and Firestore
  // would still accept it — the warning is the point.
  summary.courses['B_Com__Padding'] = { ...course('B.Com', 'Padding', 1), filler: 'x'.repeat(900_000) };
  const result = summariseIndex(summary, [], { expectedVersion: 4 });

  assert.ok(result.summaryBytes > 800 * 1024);
  assert.match(result.problems.join(' '), /within sight of the 1 MiB document limit/);
});

test('the inspector refuses an unknown flag instead of silently ignoring it', () => {
  assert.throws(() => parseArgs(['--servicAccount=typo.json']), /Unknown argument: --servicAccount=typo\.json/);
  assert.equal(parseArgs(['--serviceAccount=C:\\keys\\k.json']).serviceAccount, 'C:\\keys\\k.json');
  assert.equal(parseArgs(['--top=0']).top, 15, 'a nonsense --top falls back to the default rather than printing nothing');
  assert.equal(parseArgs(['--top=25']).top, 25);
});
