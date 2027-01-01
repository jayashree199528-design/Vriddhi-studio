// functions/catalog-index-logic.test.js
const test = require('node:test');
const assert = require('node:assert');
const {
  allLessons,
  applyLessonChange,
  bucketOf,
  buildIndex,
  courseKey,
  courseList,
  emptySummary,
  featuredLessons,
  INDEX_BUCKETS,
  INDEX_VERSION,
  mergeIndex,
} = require('./catalog-index-logic');

const lesson = (overrides = {}) => ({
  status: 'published',
  program: 'B.Com',
  subject: 'Financial Accounting',
  topic: 'Journal entries',
  summary: 'Recording a transaction.',
  durationLabel: '4m',
  publishedAt: 1_000,
  freePreview: false,
  ...overrides,
});

test('course keys are safe field names and stable', () => {
  assert.equal(courseKey('B.Com', 'Financial Accounting'), 'B_Com__Financial_Accounting');
  assert.equal(courseKey('B.E. / B.Tech', 'Engineering Physics'), 'B_E_B_Tech__Engineering_Physics');
  assert.ok(!/[./]/.test(courseKey('B.E. / B.Tech', 'Engineering Physics')), 'no dots or slashes in a field name');
});

test('publishing a lesson adds it to its course; drafts change nothing', () => {
  let summary = emptySummary();
  summary = applyLessonChange(summary, 'a', null, lesson());
  summary = applyLessonChange(summary, 'b', null, lesson({ status: 'draft' }));
  assert.equal(summary.courses[courseKey('B.Com', 'Financial Accounting')].count, 1, 'the draft is not counted');
});

test('unpublishing removes the lesson and drops an empty course', () => {
  let summary = applyLessonChange(emptySummary(), 'a', null, lesson());
  summary = applyLessonChange(summary, 'a', lesson(), lesson({ status: 'draft' }));
  assert.deepEqual(summary.courses, {}, 'an empty course disappears');
});

test('moving a lesson to another subject updates both courses', () => {
  let summary = applyLessonChange(emptySummary(), 'a', null, lesson());
  summary = applyLessonChange(summary, 'a', lesson(), lesson({ subject: 'Corporate Accounting' }));
  assert.equal(summary.courses[courseKey('B.Com', 'Financial Accounting')], undefined);
  assert.equal(allLessons(summary)[0].subject, 'Corporate Accounting', 'the lesson entry follows the move');
  assert.equal(summary.courses[courseKey('B.Com', 'Corporate Accounting')].count, 1);
});

test('a lesson is featured only while it is published and free', () => {
  let summary = applyLessonChange(emptySummary(), 'a', null, lesson({ freePreview: true }));
  assert.ok(summary.lessons.a, 'a published lesson is indexed');
  assert.equal(featuredLessons(summary)[0].id, 'a', 'a published free lesson is featured');
  summary = applyLessonChange(summary, 'a', lesson({ freePreview: true }), lesson({ freePreview: false }));
  assert.equal(summary.lessons.a.freePreview, false, 'a lesson that stops being free leaves the free list');
  assert.equal(featuredLessons(summary).length, 0, 'and is no longer featured');
});

test('the input summary is not mutated', () => {
  const base = applyLessonChange(emptySummary(), 'a', null, lesson());
  const snapshot = JSON.stringify(base);
  applyLessonChange(base, 'b', null, lesson({ subject: 'Other' }));
  assert.equal(JSON.stringify(base), snapshot);
});

test('the course list groups by programme in the given order', () => {
  let summary = emptySummary();
  summary = applyLessonChange(summary, 'a', null, lesson({ program: 'BA', subject: 'Economics' }));
  summary = applyLessonChange(summary, 'b', null, lesson({ program: 'B.Com', subject: 'Statistics' }));
  summary = applyLessonChange(summary, 'c', null, lesson({ program: 'B.Com', subject: 'Accounting' }));
  const list = courseList(summary, ['B.Com', 'BA']);
  assert.deepEqual(list.map(group => group.program), ['B.Com', 'BA']);
  assert.deepEqual(list[0].courses.map(course => course.subject), ['Accounting', 'Statistics'], 'subjects sorted');
  assert.equal(list[0].total, 2);
});

test('featured lessons are the newest three', () => {
  let summary = emptySummary();
  for (let index = 0; index < 5; index += 1) {
    summary = applyLessonChange(summary, `f${index}`, null, lesson({ freePreview: true, publishedAt: index }));
  }
  const top = featuredLessons(summary, 3);
  assert.deepEqual(top.map(card => card.id), ['f4', 'f3', 'f2']);
  assert.equal(allLessons(summary).length, 5, 'search sees every published lesson');
});

test('featured cards carry no deck content', () => {
  const summary = applyLessonChange(emptySummary(), 'a', null, lesson({
    freePreview: true,
    scenes: [{ body: 'full deck text' }],
    summary: 'x'.repeat(500),
  }));
  const card = summary.lessons.a;
  assert.equal(card.scenes, undefined, 'no scenes on the index card');
  assert.ok(card.summary.length <= 120, 'summary is trimmed');
});

test('a lesson always maps to the same bucket, and buckets cover every index', () => {
  assert.equal(bucketOf('les-42'), bucketOf('les-42'));
  const docs = [];
  for (let index = 0; index < 200; index += 1) {
    docs.push({ id: `les-${index}`, data: lesson({ subject: `Subject ${index % 4}` }) });
  }
  const { summary, buckets } = buildIndex(docs);
  assert.equal(buckets.length, INDEX_BUCKETS);
  const merged = mergeIndex(summary, buckets);
  assert.equal(Object.keys(merged.lessons).length, 200, 'every lesson lands in some bucket');
  assert.equal(Object.keys(summary.courses).length, 4);
  assert.equal(Object.keys(summary).includes('lessons'), false, 'the summary carries no lesson cards');
});

test('an oversized bucket is refused, so a too-large catalogue never half-writes the index', () => {
  const docs = [];
  for (let index = 0; index < 20000; index += 1) {
    docs.push({ id: `big-${index}`, data: lesson({ summary: 'x'.repeat(120), module: 'm'.repeat(200), topic: 't'.repeat(200) }) });
  }
  assert.throws(() => buildIndex(docs), /raise INDEX_BUCKETS/);
});

test('the same engineering subject in two branches stays as two courses', () => {
  const docs = [
    { id: 'cse-1', data: lesson({ program: 'B.E. / B.Tech', branch: 'CSE', subject: 'Engineering Mathematics - I' }) },
    { id: 'ece-1', data: lesson({ program: 'B.E. / B.Tech', branch: 'ECE', subject: 'Engineering Mathematics - I' }) },
  ];
  const { summary } = buildIndex(docs);
  assert.equal(Object.keys(summary.courses).length, 2, 'one course per branch');
  const list = courseList(summary, ['B.E. / B.Tech']);
  assert.deepEqual(list[0].courses.map(course => course.branch), ['CSE', 'ECE']);
  assert.equal(summary.version, INDEX_VERSION);
});
