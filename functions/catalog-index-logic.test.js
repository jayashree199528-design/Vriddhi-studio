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
  showcaseCards,
  publishedCodesIn,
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

// ── the aggregates that let the browse page skip the lesson cards ───────────

test('the summary carries a semester histogram per course', () => {
  const docs = [
    { id: 'a', data: lesson({ subject: 'Economics', semester: '3' }) },
    { id: 'b', data: lesson({ subject: 'Economics', semester: '3' }) },
    { id: 'c', data: lesson({ subject: 'Economics', semester: '4' }) },
    { id: 'd', data: lesson({ subject: 'Economics', module: 'Semester 2 · Micro', semester: '' }) },
  ];
  const { summary } = buildIndex(docs);
  const course = Object.values(summary.courses)[0];
  assert.deepEqual(course.bySemester, { 2: 1, 3: 2, 4: 1 }, 'counts come from the field, with a module-label fallback');
  assert.equal(course.count, 4);
});

test('a publish and an unpublish keep the semester histogram exact', () => {
  let summary = emptySummary();
  summary = applyLessonChange(summary, 'x', null, lesson({ id: 'x', semester: '3' }));
  summary = applyLessonChange(summary, 'y', null, lesson({ id: 'y', semester: '3' }));
  summary = applyLessonChange(summary, 'z', null, lesson({ id: 'z', semester: '5' }));
  const key = Object.keys(summary.courses)[0];
  assert.deepEqual(summary.courses[key].bySemester, { 3: 2, 5: 1 });

  summary = applyLessonChange(summary, 'x', lesson({ id: 'x', semester: '3' }), null);
  assert.deepEqual(summary.courses[key].bySemester, { 3: 1, 5: 1 }, 'the count drops when a lesson leaves');
});

test('the shelf gets one free lesson per programme and the three newest overall', () => {
  const docs = [
    { id: 'b1', data: lesson({ program: 'B.Com', subject: 'A', freePreview: true, publishedAt: 10 }) },
    { id: 'b2', data: lesson({ program: 'B.Com', subject: 'A', freePreview: true, publishedAt: 30 }) },
    { id: 'e1', data: lesson({ program: 'B.E. / B.Tech', branch: 'CSE', subject: 'B', freePreview: true, publishedAt: 20 }) },
    { id: 'n1', data: lesson({ program: 'BA', subject: 'C', freePreview: false, publishedAt: 40 }) },
  ];
  const { summary } = buildIndex(docs);
  const showcase = showcaseCards(summary);
  assert.deepEqual(showcase.map(card => card.id), ['b2', 'e1'], 'one card per programme, newest first');
  assert.deepEqual(summary.featured.map(card => card.id), ['b2', 'e1', 'b1'], 'the newest free cards overall');
});

test('an unpublished free lesson leaves the shelf sample, never a dead card', () => {
  const live = lesson({ program: 'B.Com', subject: 'A', freePreview: true, publishedAt: 10 });
  let summary = applyLessonChange(emptySummary(), 'b1', null, live);
  assert.equal(showcaseCards(summary).length, 1);

  summary = applyLessonChange(summary, 'b1', live, { ...live, status: 'archived' });
  assert.equal(showcaseCards(summary).length, 0, 'the card goes with the lesson');
  assert.equal(summary.featured.length, 0);
});

test('published course codes are tracked per branch for the syllabus rows', () => {
  const docs = [
    { id: 'c1', data: lesson({ branch: 'CSE', module: 'Module 1 · Pointers (BCSE104)' }) },
    { id: 'c2', data: lesson({ branch: 'CSE', module: 'Module 2 · Pointers II (BCSE104)' }) },
    { id: 'c3', data: lesson({ branch: 'ECE', module: 'Module 1 · Signals (BECE203)' }) },
  ];
  const { summary } = buildIndex(docs);
  assert.deepEqual(publishedCodesIn(summary, 'CSE').sort(), ['BCSE104']);
  assert.deepEqual(publishedCodesIn(summary, 'ECE'), ['BECE203']);
  assert.deepEqual(publishedCodesIn(summary, 'MECH'), [], 'an empty branch has no codes');
});

test('the code count drops only when the last lesson of that course leaves', () => {
  const one = lesson({ branch: 'CSE', module: 'Module 1 · Pointers (BCSE104)' });
  const two = lesson({ branch: 'CSE', module: 'Module 2 · More pointers (BCSE104)' });
  let summary = applyLessonChange(emptySummary(), 'a', null, one);
  summary = applyLessonChange(summary, 'b', null, two);
  assert.deepEqual(publishedCodesIn(summary, 'CSE'), ['BCSE104']);

  summary = applyLessonChange(summary, 'a', one, null);
  assert.deepEqual(publishedCodesIn(summary, 'CSE'), ['BCSE104'], 'still published through the second lesson');

  summary = applyLessonChange(summary, 'b', two, { ...two, status: 'archived' });
  assert.deepEqual(publishedCodesIn(summary, 'CSE'), [], 'gone when the last one goes');
});
