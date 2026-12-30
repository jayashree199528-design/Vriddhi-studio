// functions/agent-logic.test.js
//
// The agent's promise is operational: a busy provider must degrade into
// "slower", never into an error a human sees, and never into a surprise bill.
// These tests pin the rules that deliver that promise.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DAILY_BUDGET_USD,
  JOB_TYPES,
  LEASE_MS,
  MAX_ATTEMPTS,
  PROVIDER_CHAINS,
  backoffDelayMs,
  budgetVerdict,
  buildMcqPrompt,
  cacheIdFor,
  claimEligible,
  dedupeKeyFor,
  deferUntil,
  describeJob,
  estimateJobCostUsd,
  nextAttemptAtAfter,
  normalizeJobRequest,
  normalizeMcqResult,
  sha256Hex,
  shouldDefer,
  sourceFromSlides,
  stableStringify,
} = require('./agent-logic');

const fullInput = {
  program: 'B.Com',
  branch: '',
  subject: 'Microeconomics',
  module: 'Unit 1',
  topic: 'Price elasticity of demand',
  source: 'Demand falls as price rises. Elasticity measures how strongly quantity responds to a price change.',
};

test('job types, chains and defaults are wired for the two-agent pipeline', () => {
  assert.deepEqual(JOB_TYPES, ['storyboard', 'mcqs']);
  assert.deepEqual(PROVIDER_CHAINS.storyboard, ['gemini', 'groq', 'deepseek', 'openai']);
  assert.deepEqual(PROVIDER_CHAINS.mcqs, ['gemini', 'groq', 'deepseek', 'openai']);
  assert.ok(MAX_ATTEMPTS >= 3, 'the agent retries instead of failing on the first 429');
  assert.ok(LEASE_MS >= 2 * 60_000, 'a lease must outlive a slow provider call');
  assert.ok(DAILY_BUDGET_USD > 0 && DAILY_BUDGET_USD <= 10, 'the default cap stays small on purpose');
});

test('identical requests share one dedupe key; different requests never collide', () => {
  // The callable trims inputs through normalizeJobRequest before hashing, so
  // dedupe operates on the same normalized shape it will store.
  const norm = (topic) => normalizeJobRequest({ type: 'storyboard', input: { ...fullInput, topic } }).input;
  const a = dedupeKeyFor('storyboard', { input: norm('Price elasticity of demand'), lessonId: 'lesson-1' });
  const b = dedupeKeyFor('storyboard', { input: norm('  Price elasticity of demand '), lessonId: 'lesson-1' });
  const c = dedupeKeyFor('storyboard', { input: norm('Market equilibrium'), lessonId: 'lesson-1' });
  const d = dedupeKeyFor('mcqs', { input: norm('Price elasticity of demand'), lessonId: 'lesson-1' });
  assert.equal(a, b, 'whitespace must not create a second billable job');
  assert.notEqual(a, c, 'a different draft is a different job');
  assert.notEqual(a, d, 'storyboard and mcqs jobs for one draft stay separate');
  assert.equal(a, sha256Hex(`storyboard|${stableStringify({ input: norm('Price elasticity of demand'), lessonId: 'lesson-1' })}`));
});

test('only a queued, due, unleased job can be claimed', () => {
  const now = 1_000_000;
  const base = { status: 'queued', nextAttemptAt: now - 1, leasedUntil: 0 };
  assert.equal(claimEligible(base, now), true);
  assert.equal(claimEligible({ ...base, status: 'running' }, now), false, 'a running job cannot be double-claimed');
  assert.equal(claimEligible({ ...base, status: 'done' }, now), false);
  assert.equal(claimEligible({ ...base, status: 'failed' }, now), false);
  assert.equal(claimEligible({ ...base, nextAttemptAt: now + 1 }, now), false, 'a backoff job is not due yet');
  assert.equal(claimEligible({ ...base, leasedUntil: now + 1 }, now), false, 'a live lease blocks a second worker');
  assert.equal(claimEligible({ ...base, leasedUntil: now - 1 }, now), true, 'an expired lease can be reclaimed');
  assert.equal(claimEligible(null, now), false);
});

test('backoff grows exponentially, waits longer on rate limits, and caps out', () => {
  assert.equal(backoffDelayMs(1, 'error'), 30_000);
  assert.equal(backoffDelayMs(2, 'error'), 60_000);
  assert.equal(backoffDelayMs(1, 'rate-limit'), 60_000);
  assert.equal(backoffDelayMs(3, 'rate-limit'), 240_000);
  assert.equal(backoffDelayMs(20, 'error'), 15 * 60_000, 'error backoff caps at 15 minutes');
  assert.equal(backoffDelayMs(20, 'rate-limit'), 30 * 60_000, 'rate-limit backoff caps at 30 minutes');
  const withJitter = nextAttemptAtAfter(1_000_000, 1, 'error', 5_000);
  assert.ok(withJitter >= 1_030_000 && withJitter <= 1_035_000);
});

test('provider spacing defers a job to a precise due time', () => {
  const now = 500_000;
  assert.equal(shouldDefer(500_000 - 1_000, 2_000, now), true, 'a call 1s ago needs more spacing');
  assert.equal(shouldDefer(500_000 - 5_000, 2_000, now), false, 'an old call leaves the slot free');
  assert.equal(shouldDefer(0, 2_000, now), false, 'never-called provider is free');
  assert.equal(deferUntil(498_500, 2_000), 500_500);
});

test('the budget gate refuses the provider call instead of exceeding the cap', () => {
  const cap = 2;
  assert.equal(budgetVerdict(0, cap, 0.5).allowed, true);
  assert.equal(budgetVerdict(1.6, cap, 0.5).allowed, false, 'a projected overshoot is refused before the call');
  assert.equal(budgetVerdict(2, cap, 0).allowed, true, 'a free (cached) call may run at the cap');
  assert.equal(budgetVerdict(2, cap, 0.1).allowed, false, 'a spent cap refuses any new spend');
  assert.equal(budgetVerdict(0, 0, 0.1).allowed, false, 'a closed budget refuses everything');
  const refused = budgetVerdict(1.9, cap, 0.5);
  assert.equal(refused.reason, 'daily-budget-reached');
});

test('cost estimates stay tiny and use the checked provider presets', () => {
  const storyboard = estimateJobCostUsd('storyboard', 'gemini-2.5-flash');
  const mcqs = estimateJobCostUsd('mcqs', 'gemini-2.5-flash');
  assert.ok(storyboard > 0 && storyboard < 0.05, 'a storyboard stays under $0.05');
  assert.ok(mcqs > 0 && mcqs < storyboard, 'an MCQ batch costs less than a storyboard');
  assert.ok(estimateJobCostUsd('storyboard', 'openai/gpt-oss-20b') < storyboard, 'the fallback model is cheaper');
});

test('job requests are validated before any provider is contacted', () => {
  assert.throws(() => normalizeJobRequest({ type: 'video' }), /supported agent job type/);
  assert.throws(() => normalizeJobRequest({ type: 'storyboard', input: { ...fullInput, topic: '' } }), /topic/);
  assert.throws(() => normalizeJobRequest({ type: 'storyboard', input: { ...fullInput, source: 'too short' } }), /too little material/);
  const ok = normalizeJobRequest({ type: 'mcqs', lessonId: 'lesson-9', input: fullInput });
  assert.equal(ok.type, 'mcqs');
  assert.equal(ok.lessonId, 'lesson-9');
  assert.equal(ok.input.source.length, fullInput.source.length, 'source text passes through unclipped below the limit');
});

test('the MCQ prompt forbids invented facts and markup, and demands four options', () => {
  const prompt = buildMcqPrompt(fullInput);
  assert.match(prompt, /exactly four answer options/);
  assert.match(prompt, /No HTML, markdown/);
  assert.match(prompt, /only facts, formulas and examples contained in the supplied material/);
  assert.match(prompt, /Price elasticity of demand/);
  assert.match(prompt, /Elasticity measures/);
});

test('model MCQ output is validated by the same guard that protects learners', () => {
  const good = {
    questions: [
      { question: 'What happens to quantity demanded when price rises?', options: ['Falls', 'Rises', 'Stays same', 'Doubles'], answerIndex: 0, explanation: 'Demand curves slope downward.' },
      { question: 'Elastic demand means quantity responds how?', options: ['Strongly', 'Never', 'Randomly', 'Negatively'], answerIndex: 0, explanation: 'Elastic means a big response.' },
      { question: 'Which factor makes demand MORE elastic?', options: ['Few substitutes', 'Many substitutes', 'A very short time horizon', 'A tiny share of income'], answerIndex: 1, explanation: 'Close substitutes let buyers switch away easily.' },
    ],
  };
  const result = normalizeMcqResult(good, { lessonId: 'lesson-1' });
  assert.equal(result.questions.length, 3);
  assert.equal(result.dropped, 0);
  assert.equal(result.questions[0].question, 'What happens to quantity demanded when price rises?');

  assert.throws(() => normalizeMcqResult({ questions: [] }), /did not return any practice questions/);
  assert.throws(() => normalizeMcqResult({ questions: [{ question: 'x', options: ['a', 'b'], answerIndex: 0, explanation: 'y' }] }), /No usable practice questions/);
});

test('job descriptions for the console carry status, never secrets or payloads', () => {
  const summary = describeJob({
    id: 'abc',
    type: 'storyboard',
    status: 'failed',
    input: { ...fullInput, source: 'SECRET-SOURCE-TEXT' },
    attempts: 3,
    error: 'gemini: The provider is rate-limiting the agent. groq: The provider is rate-limiting the agent.',
  });
  assert.equal(summary.status, 'failed');
  assert.equal(summary.attempts, 3);
  assert.equal(summary.topic, 'Price elasticity of demand');
  assert.ok(!JSON.stringify(summary).includes('SECRET-SOURCE-TEXT'), 'lesson source must not be echoed to the console list');
  assert.equal(describeJob(null), null);
});

test('scene text from a draft becomes the agent source without exceeding limits', () => {
  const slides = [
    { title: 'Elasticity', body: 'Responsiveness of quantity to price.', narration: 'Let us begin.' },
    { title: 'Formula', body: 'Ed equals percentage change in quantity over price.', narration: '' },
  ];
  const source = sourceFromSlides(slides);
  assert.match(source, /Responsiveness of quantity/);
  assert.match(source, /Formula/);
  assert.ok(source.length <= 24_000);
  assert.equal(sourceFromSlides([]), '');
  assert.equal(sourceFromSlides('not an array'), '');
});

test('cache ids are stable, typed and hex-safe', () => {
  const key = dedupeKeyFor('mcqs', { input: fullInput, lessonId: '' });
  const id = cacheIdFor('mcqs', key);
  assert.match(id, /^cache_mcqs_[a-f0-9]{1,40}$/);
  assert.equal(id, cacheIdFor('mcqs', key));
});
