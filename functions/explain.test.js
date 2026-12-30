// functions/explain.test.js
//
// Pure-logic tests for the student-facing AI explainers (functions/explain.js):
// normalization gates, cache identity and prompt contracts. The Firestore and
// provider transports are exercised in production; these tests pin the parts
// that would silently let junk reach a learner if they regressed.

const assert = require('node:assert/strict');
const test = require('node:test');
const { _internals } = require('./explain');

const {
  clip,
  reexplainCacheId,
  doubtCacheId,
  normalizeReexplain,
  normalizeDoubt,
  buildReexplainPrompt,
  buildDoubtPrompt,
  REEXPLAIN_MODES,
  DOUBT_KINDS,
  REEXPLAIN_DAILY_LIMIT,
  DOUBT_DAILY_LIMIT,
} = _internals;

test('clip strips markup and collapses whitespace before anything reaches a learner', () => {
  assert.equal(clip('<script>alert(1)</script>  hello   world ', 100), 'scriptalert(1)/script hello world');
  const long = clip('x'.repeat(50), 10);
  assert.ok(long.length <= 10);
  assert.ok(long.endsWith('…'));
});

test('re-explain keeps the three owner-approved angles', () => {
  assert.deepEqual(Object.keys(REEXPLAIN_MODES).sort(), ['deeper', 'exam', 'simpler']);
  assert.equal(REEXPLAIN_DAILY_LIMIT, 10);
  assert.equal(DOUBT_DAILY_LIMIT, 3);
});

test('normalizeReexplain rejects an empty rewrite and caps the pieces', () => {
  assert.throws(() => normalizeReexplain({ body: '' }), /empty/);
  const ok = normalizeReexplain({
    title: 'T'.repeat(200),
    body: 'B'.repeat(2_000),
    steps: ['s'.repeat(500), 'kept', '', 'also kept'],
    narration: 'N'.repeat(2_000),
  });
  assert.ok(ok.title.length <= 90);
  assert.ok(ok.body.length <= 600);
  assert.equal(ok.steps.length, 3);
  assert.ok(ok.narration.length <= 700);
});

test('normalizeDoubt forces the template shape: three scenes, fixed kinds and kickers', () => {
  assert.throws(() => normalizeDoubt({ scenes: [] }), /three scenes/);
  const ok = normalizeDoubt({
    title: 'Why pointers scare people',
    scenes: [
      { title: 'a', body: 'first' },
      { title: 'b', body: 'second' },
      { title: 'c', body: 'third', steps: ['x'] },
    ],
  });
  assert.deepEqual(ok.scenes.map((s) => s.kind), DOUBT_KINDS);
  assert.deepEqual(ok.scenes.map((s) => s.kicker), ["TODAY'S IDEA", 'THE CORE IDEA', 'REMEMBER IT']);
  assert.equal(ok.scenes[2].steps.length, 1);
});

test('cache ids bind to the verified content, so edits invalidate old rewrites', () => {
  const sceneA = { title: 't', body: 'original body', narration: '', steps: [] };
  const sceneB = { title: 't', body: 'edited body', narration: '', steps: [] };
  const a = reexplainCacheId('l1', 2, 'simpler', sceneA);
  const same = reexplainCacheId('l1', 2, 'simpler', sceneA);
  const edited = reexplainCacheId('l1', 2, 'simpler', sceneB);
  const otherMode = reexplainCacheId('l1', 2, 'exam', sceneA);
  const otherScene = reexplainCacheId('l1', 3, 'simpler', sceneA);
  assert.equal(a, same, 'identical inputs hit the same cache doc');
  assert.notEqual(a, edited);
  assert.notEqual(a, otherMode);
  assert.notEqual(a, otherScene);
});

test('doubt cache ids are case-insensitive on the question and scoped by context', () => {
  const base = doubtCacheId('Why is Big-O not about seconds?', {});
  const again = doubtCacheId('WHY IS BIG-O NOT ABOUT SECONDS?  ', {});
  assert.equal(base, again, 'same doubt in any casing shares one cached answer');
  assert.notEqual(base, doubtCacheId('Why is Big-O not about seconds?', { subject: 'Mathematics' }));
});

test('prompts pin the verified-scene contract and forbid markup', () => {
  const prompt = buildReexplainPrompt({
    topic: 'Bubble sort and selection sort',
    subject: 'Problem Solving through C Programming',
    mode: 'exam',
    scene: { kind: 'trick', kicker: 'REMEMBER IT', title: 't', body: 'b', narration: 'n', steps: ['s1'] },
  });
  assert.match(prompt, /Bubble sort and selection sort/);
  assert.match(prompt, /REEXPLAIN|exam view|Exam/i);
  assert.match(prompt, /"kind":"trick"/, 'the scene travels as source of truth');
  const doubt = buildDoubtPrompt({ question: 'why is binary search faster?', context: { subject: 'C Programming' } });
  assert.match(doubt, /why is binary search faster\?/);
  assert.match(doubt, /C Programming/);
});
