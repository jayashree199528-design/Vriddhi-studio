// functions/practice-logic.test.js
// Run: npm --prefix functions test
//
// The cases that matter here are the ones a learner could exploit (answer
// leakage, omitted answers, replaying a graded attempt) and the ones that make
// revision feel broken (a queue that never empties, a wrong answer that is
// scheduled a month away).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  INTERVALS_DAYS,
  MAX_QUESTIONS,
  MIN_QUESTIONS,
  buildReviewQueue,
  gradeAttempt,
  lessonMastery,
  mergeAttemptIntoState,
  nextReview,
  normalizeQuestions,
  toPublicQuestions,
} = require('./practice-logic');

const NOW = Date.UTC(2027, 0, 20);
const DAY = 86_400_000;

function question(overrides = {}) {
  return {
    question: 'What does elasticity measure?',
    options: ['Direction of change', 'Responsiveness to price', 'Total revenue', 'Fixed cost'],
    answerIndex: 1,
    explanation: 'It is a ratio of percentage changes.',
    ...overrides,
  };
}

function bank(size = 3) {
  return Array.from({ length: size }, (_, i) => question({
    question: `Question number ${i + 1}?`,
    answerIndex: 1,
  }));
}

// ── validation ──────────────────────────────────────────────────────────────

test('a well-formed bank is accepted and ids are stable and lesson-scoped', () => {
  const { questions, dropped, errors } = normalizeQuestions(bank(4), { lessonId: 'l1' });
  assert.equal(questions.length, 4);
  assert.equal(dropped, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(questions.map(q => q.id), ['l1-p1', 'l1-p2', 'l1-p3', 'l1-p4']);
});

test('only four-option questions are kept', () => {
  const { questions, dropped, errors } = normalizeQuestions([
    question({ question: 'A?', options: ['one', 'two'] }),
    question({ question: 'B?' }),
    question({ question: 'C?' }),
    question({ question: 'D?' }),
  ]);
  assert.equal(questions.length, 3);
  assert.equal(dropped, 1);
  assert.ok(errors.some(e => /expected 4 options/.test(e)));
});

test('a question with duplicated options is dropped, not served', () => {
  const { questions, dropped } = normalizeQuestions([
    question({ question: 'Dup?', options: ['Same', 'same', 'Other', 'Third'] }),
    question({ question: 'B?' }),
    question({ question: 'C?' }),
    question({ question: 'D?' }),
  ]);
  assert.equal(dropped, 1);
  assert.ok(!questions.some(q => q.question === 'Dup?'), 'an ambiguous question must never reach a learner');
});

test('an out-of-range answer index is dropped rather than guessed', () => {
  const { dropped, errors } = normalizeQuestions([
    question({ question: 'Bad?', answerIndex: 7 }),
    question({ question: 'B?' }),
    question({ question: 'C?' }),
    question({ question: 'D?' }),
  ]);
  assert.equal(dropped, 1);
  assert.ok(errors.some(e => /answer index out of range/.test(e)));
});

test('duplicate stems are collapsed', () => {
  const { questions, dropped } = normalizeQuestions([
    question({ question: 'Same   question?' }),
    question({ question: 'same question?' }),
    question({ question: 'B?' }),
    question({ question: 'C?' }),
  ]);
  assert.equal(questions.length, 3);
  assert.equal(dropped, 1);
});

test('a bank with fewer than the minimum usable questions reports why', () => {
  const { questions, errors } = normalizeQuestions([question({ question: 'Only?' })]);
  assert.equal(questions.length, 1);
  assert.ok(errors.some(e => new RegExp(`at least ${MIN_QUESTIONS}`).test(e)));
});

test('the bank is capped and never exceeds the maximum', () => {
  const many = Array.from({ length: 30 }, (_, i) => question({ question: `Q${i}?` }));
  const { questions } = normalizeQuestions(many);
  assert.equal(questions.length, MAX_QUESTIONS);
});

test('non-array input is refused without throwing', () => {
  for (const value of [null, undefined, 'x', {}, 42]) {
    const result = normalizeQuestions(value);
    assert.deepEqual(result.questions, []);
    assert.ok(result.errors.length > 0);
  }
});

// ── answer leakage ──────────────────────────────────────────────────────────

test('the public projection never contains the answer or the explanation', () => {
  const { questions } = normalizeQuestions(bank(3), { lessonId: 'l1' });
  const publicQuestions = toPublicQuestions(questions);
  const serialized = JSON.stringify(publicQuestions);
  assert.ok(!serialized.includes('answerIndex'), 'answerIndex must not be sent to the client');
  assert.ok(!serialized.includes('explanation'), 'explanations must not be sent before submission');
  assert.ok(!serialized.includes('ratio of percentage'), 'explanation text must not leak');
  // But the options the learner needs are present.
  assert.equal(publicQuestions[0].options.length, 4);
  assert.ok(publicQuestions[0].question.length > 0);
});

test('the public projection keeps ids so grading can be matched later', () => {
  const { questions } = normalizeQuestions(bank(2), { lessonId: 'abc' });
  assert.deepEqual(toPublicQuestions(questions).map(q => q.id), ['abc-p1', 'abc-p2']);
});

// ── grading ─────────────────────────────────────────────────────────────────

test('a fully correct attempt scores 100 and passes', () => {
  const { questions } = normalizeQuestions(bank(3), { lessonId: 'l1' });
  const answers = Object.fromEntries(questions.map(q => [q.id, q.answerIndex]));
  const grade = gradeAttempt(questions, answers);
  assert.equal(grade.correct, 3);
  assert.equal(grade.percent, 100);
  assert.equal(grade.passed, true);
  assert.deepEqual(grade.mistakes, []);
});

test('wrong answers are reported with the correct index for the explanation screen', () => {
  const { questions } = normalizeQuestions(bank(2), { lessonId: 'l1' });
  const grade = gradeAttempt(questions, { 'l1-p1': 0, 'l1-p2': 1 });
  assert.equal(grade.correct, 1);
  assert.deepEqual(grade.mistakes, ['l1-p1']);
  const failed = grade.results.find(r => !r.correct);
  assert.equal(failed.chosen, 0);
  assert.equal(failed.answerIndex, 1);
  assert.ok(failed.explanation.length > 0, 'the explanation is revealed after grading');
});

test('omitted answers count as wrong, so skipping cannot raise a score', () => {
  const { questions } = normalizeQuestions(bank(3), { lessonId: 'l1' });
  const grade = gradeAttempt(questions, { 'l1-p1': 1 }); // only one answered
  assert.equal(grade.correct, 1);
  assert.equal(grade.total, 3);
  assert.equal(grade.mistakes.length, 2);
});

test('malformed answers are wrong, never a crash and never correct', () => {
  const { questions } = normalizeQuestions(bank(3), { lessonId: 'l1' });
  assert.equal(questions.length, 3, 'the fixture must actually contain three distinct questions');
  for (const bad of [{}, null, undefined, 'x', [], { 'l1-p1': -1 }, { 'l1-p1': 4 }, { 'l1-p1': 1.5 }, { 'l1-p1': 'banana' }]) {
    const grade = gradeAttempt(questions, bad);
    assert.equal(grade.correct, 0, `answers=${JSON.stringify(bad)} must score zero`);
    assert.equal(grade.total, 3);
  }
});

test('a numeric string answer is accepted, matching what a form posts', () => {
  const { questions } = normalizeQuestions(bank(1), { lessonId: 'l1' });
  const grade = gradeAttempt(questions, { 'l1-p1': '1' });
  assert.equal(grade.correct, 1);
});

test('the pass mark is configurable and defaults to 60 percent', () => {
  const { questions } = normalizeQuestions(bank(5), { lessonId: 'l1' });
  const answers = { 'l1-p1': 1, 'l1-p2': 1, 'l1-p3': 1, 'l1-p4': 0, 'l1-p5': 0 };
  assert.equal(gradeAttempt(questions, answers).percent, 60);
  assert.equal(gradeAttempt(questions, answers).passed, true, '60% passes at the default mark');
  assert.equal(gradeAttempt(questions, answers, { passMark: 70 }).passed, false);
});

test('an empty bank grades to zero rather than to a false pass', () => {
  const grade = gradeAttempt([], {});
  assert.equal(grade.percent, 0);
  assert.equal(grade.passed, false, 'zero questions must never be a pass');
});

// ── scheduling ──────────────────────────────────────────────────────────────

test('a correct answer lengthens the interval along the fixed ladder', () => {
  let state = null;
  const seen = [];
  for (let i = 0; i < INTERVALS_DAYS.length + 2; i += 1) {
    state = nextReview(state, true, NOW);
    seen.push(state.intervalDays);
  }
  // First correct sighting of a brand-new item still returns tomorrow: a single
  // lucky guess is not evidence of knowing it. The ladder starts at two in a row.
  assert.deepEqual(seen, [1, 3, 7, 16, 35, 35, 35]);
});

test('a brand-new item guessed correctly is still reviewed tomorrow', () => {
  const state = nextReview(null, true, NOW);
  assert.equal(state.intervalDays, 1, 'one lucky answer must not earn a 3-day gap');
  assert.equal(state.dueAt.getTime(), NOW + DAY);
});

test('a wrong answer resets the streak and returns tomorrow', () => {
  let state = nextReview(nextReview(nextReview(null, true, NOW), true, NOW), true, NOW);
  assert.equal(state.streak, 3);
  state = nextReview(state, false, NOW);
  assert.equal(state.streak, 0);
  assert.equal(state.intervalDays, 1);
  assert.equal(state.dueAt.getTime(), NOW + DAY);
});

test('attempt counters accumulate and never go backwards', () => {
  let state = nextReview(null, true, NOW);
  state = nextReview(state, false, NOW);
  state = nextReview(state, true, NOW);
  assert.equal(state.attempts, 3);
  assert.equal(state.correct, 2);
});

test('a corrupt previous state does not produce NaN dates', () => {
  for (const previous of [null, undefined, {}, 'x', { streak: 'abc', attempts: -5 }]) {
    const state = nextReview(previous, true, NOW);
    assert.ok(Number.isFinite(state.dueAt.getTime()), `previous=${JSON.stringify(previous)}`);
    assert.ok(state.streak >= 1);
  }
});

// ── revision queue ──────────────────────────────────────────────────────────

test('the queue returns only items that are due', () => {
  const items = [
    { questionId: 'due-now', state: { dueAt: new Date(NOW - 1000), attempts: 1, correct: 0 } },
    { questionId: 'due-later', state: { dueAt: new Date(NOW + DAY), attempts: 1, correct: 1 } },
    { questionId: 'never', state: {} },
  ];
  const queue = buildReviewQueue(items, { now: NOW });
  assert.deepEqual(queue.map(item => item.questionId), ['due-now']);
});

test('most overdue comes first, then most-missed', () => {
  const items = [
    { questionId: 'a', state: { dueAt: new Date(NOW - DAY), attempts: 4, correct: 3 } },
    { questionId: 'b', state: { dueAt: new Date(NOW - 5 * DAY), attempts: 4, correct: 2 } },
    { questionId: 'c', state: { dueAt: new Date(NOW - DAY), attempts: 4, correct: 0 } },
  ];
  const queue = buildReviewQueue(items, { now: NOW });
  assert.equal(queue[0].questionId, 'b', 'oldest due date wins');
  assert.equal(queue[1].questionId, 'c', 'same due date, higher miss rate first');
  assert.equal(queue[2].questionId, 'a');
});

test('the queue honours its limit and an empty queue is valid', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({
    questionId: `q${i}`, state: { dueAt: new Date(NOW - DAY), attempts: 1, correct: 0 },
  }));
  assert.equal(buildReviewQueue(items, { now: NOW, limit: 10 }).length, 10);
  assert.deepEqual(buildReviewQueue([], { now: NOW }), []);
  assert.deepEqual(buildReviewQueue(null, { now: NOW }), []);
});

test('garbage entries are skipped rather than throwing', () => {
  const queue = buildReviewQueue(
    [null, {}, { questionId: 'ok', state: { dueAt: new Date(NOW - DAY) } }, { questionId: '', state: {} }],
    { now: NOW },
  );
  assert.deepEqual(queue.map(item => item.questionId), ['ok']);
});

// ── state merge & mastery ───────────────────────────────────────────────────

test('merging an attempt updates only the questions that were graded', () => {
  const { questions } = normalizeQuestions(bank(2), { lessonId: 'l1' });
  const grade = gradeAttempt(questions, { 'l1-p1': 1, 'l1-p2': 0 });
  const state = mergeAttemptIntoState({}, questions, grade, NOW, 'l1');
  assert.deepEqual(Object.keys(state).sort(), ['l1-p1', 'l1-p2']);
  assert.equal(state['l1-p1'].streak, 1, 'correct answer advances');
  assert.equal(state['l1-p2'].streak, 0, 'wrong answer resets');
  assert.equal(state['l1-p1'].lessonId, 'l1');
});

test('repeated attempts accumulate in the stored state', () => {
  const { questions } = normalizeQuestions(bank(1), { lessonId: 'l1' });
  const once = mergeAttemptIntoState({}, questions, gradeAttempt(questions, { 'l1-p1': 1 }), NOW, 'l1');
  const twice = mergeAttemptIntoState(once, questions, gradeAttempt(questions, { 'l1-p1': 1 }), NOW, 'l1');
  assert.equal(twice['l1-p1'].attempts, 2);
  assert.equal(twice['l1-p1'].streak, 2);
  assert.equal(twice['l1-p1'].intervalDays, 3);
});

test('merging tolerates a missing grade without corrupting state', () => {
  assert.deepEqual(mergeAttemptIntoState({}, [], null, NOW, 'l1'), {});
  assert.deepEqual(mergeAttemptIntoState(null, [], undefined, NOW, 'l1'), {});
});

test('mastery counts secure items, not raw attempts', () => {
  const empty = lessonMastery(null);
  assert.deepEqual(empty, { mastery: 0, total: 0, secure: 0 });

  const state = {
    a: { streak: 3, attempts: 3 },
    b: { streak: 2, attempts: 5 },
    c: { streak: 0, attempts: 4 },
    d: { streak: 1, attempts: 1 },
  };
  const mastery = lessonMastery(state);
  assert.equal(mastery.total, 4);
  assert.equal(mastery.secure, 2);
  assert.equal(mastery.mastery, 50);
});

test('mastery is 100 only when every item is genuinely secure', () => {
  const state = { a: { streak: 2 }, b: { streak: 5 } };
  assert.equal(lessonMastery(state).mastery, 100);
});
