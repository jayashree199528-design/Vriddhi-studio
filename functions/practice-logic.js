// functions/practice-logic.js
//
// Pure logic for the practice and revision features.
//
// Two promises this file has to keep, because both appear on the price card:
//   1. Practice questions are answerable offline of the model — they are stored
//      per lesson and re-served, so a learner never waits 3 seconds for an MCQ.
//   2. The answer never leaves the server before the learner submits. Grading
//      therefore happens here, on the server, from the stored bank.
//
// Like b2c-logic.js, nothing here touches Firestore or the clock; every
// function takes its inputs explicitly so the scheduling and grading rules can
// be tested without an emulator.

// ── question bank shape ──────────────────────────────────────────────────────

const MIN_QUESTIONS = 3;
const MAX_QUESTIONS = 10;
const OPTION_COUNT = 4;

/**
 * Validate and normalise a generated question bank.
 *
 * Returns only questions that are unambiguously gradeable: exactly four
 * distinct options and an answer index that points at one of them. A question
 * with two identical options is a broken question, not a hard one, and is
 * dropped rather than served.
 *
 * @returns {{questions: Array, dropped: number, errors: string[]}}
 */
function normalizeQuestions(raw, { lessonId = '' } = {}) {
  const errors = [];
  if (!Array.isArray(raw)) return { questions: [], dropped: 0, errors: ['Questions must be an array.'] };

  const questions = [];
  const seen = new Set();
  let dropped = 0;

  for (const [index, item] of raw.slice(0, MAX_QUESTIONS * 3).entries()) {
    const stem = text(item?.question, 320);
    const options = Array.isArray(item?.options)
      ? item.options.map(option => text(option, 200)).filter(Boolean)
      : [];

    if (!stem) { dropped += 1; errors.push(`question ${index + 1}: no text`); continue; }
    if (options.length !== OPTION_COUNT) {
      dropped += 1;
      errors.push(`question ${index + 1}: expected ${OPTION_COUNT} options, got ${options.length}`);
      continue;
    }
    const uniqueOptions = new Set(options.map(option => option.toLowerCase()));
    if (uniqueOptions.size !== OPTION_COUNT) {
      dropped += 1;
      errors.push(`question ${index + 1}: duplicate options`);
      continue;
    }
    const answerIndex = Number(item?.answerIndex);
    if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= OPTION_COUNT) {
      dropped += 1;
      errors.push(`question ${index + 1}: answer index out of range`);
      continue;
    }
    // The same stem twice in one bank is a generation glitch, not two questions.
    const fingerprint = stem.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(fingerprint)) { dropped += 1; errors.push(`question ${index + 1}: duplicate stem`); continue; }
    seen.add(fingerprint);

    questions.push({
      id: `${lessonId || 'q'}-p${questions.length + 1}`,
      question: stem,
      options,
      answerIndex,
      explanation: text(item?.explanation, 500),
      skill: text(item?.skill, 60) || 'recall',
    });

    if (questions.length >= MAX_QUESTIONS) break;
  }

  if (questions.length < MIN_QUESTIONS) {
    errors.push(`only ${questions.length} usable question(s); at least ${MIN_QUESTIONS} are needed.`);
  }

  return { questions, dropped, errors };
}

function text(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * The learner-facing projection. `answerIndex` and `explanation` are removed:
 * a curious student can read the network response, so anything that would let
 * them answer without thinking must not be in it.
 */
function toPublicQuestions(questions) {
  return (Array.isArray(questions) ? questions : []).map(question => ({
    id: text(question.id, 128),
    question: text(question.question, 320),
    options: Array.isArray(question.options) ? question.options.map(option => text(option, 200)) : [],
    skill: text(question.skill, 60),
  }));
}

// ── grading ──────────────────────────────────────────────────────────────────

/**
 * Grade a submission server-side.
 *
 * Accepts answers as `{ [questionId]: optionIndex }`. A missing or malformed
 * answer is marked wrong rather than skipped, so a learner cannot raise their
 * score by omitting questions.
 *
 * @returns {{score:number, correct:number, total:number, percent:number, passed:boolean,
 *            results:Array, mistakes:Array}}
 */
function gradeAttempt(questions, answers, { passMark = 60 } = {}) {
  const bank = Array.isArray(questions) ? questions : [];
  const submitted = answers && typeof answers === 'object' ? answers : {};

  const results = bank.map(question => {
    const raw = submitted[question.id];
    const chosen = Number.isInteger(raw) ? raw : (typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null);
    const valid = chosen !== null && chosen >= 0 && chosen < OPTION_COUNT;
    const correct = valid && chosen === question.answerIndex;
    return {
      id: question.id,
      chosen: valid ? chosen : null,
      answerIndex: question.answerIndex,
      correct,
      explanation: text(question.explanation, 500),
    };
  });

  const total = results.length;
  const correct = results.filter(result => result.correct).length;
  const percent = total ? Math.round((correct / total) * 100) : 0;

  return {
    score: correct,
    correct,
    total,
    percent,
    passed: total > 0 && percent >= passMark,
    passMark,
    results,
    // Only the misses go into the revision queue: re-drilling what you already
    // know is the fastest way to make revision feel like a waste of time.
    mistakes: results.filter(result => !result.correct).map(result => result.id),
  };
}

// ── spaced revision ──────────────────────────────────────────────────────────

/** Intervals in days by streak. Chosen so a topic returns before an exam, not after. */
const INTERVALS_DAYS = [1, 3, 7, 16, 35];

/**
 * Schedule the next review for one question.
 *
 * Correct answers lengthen the interval (capped); a wrong answer resets the
 * streak to zero so the item comes back tomorrow. This is deliberately simpler
 * than SM-2: a student needs a queue they can predict, not an ease factor they
 * cannot see.
 */
function nextReview(state, wasCorrect, now = Date.now()) {
  const previous = state && typeof state === 'object' ? state : {};
  const streak = wasCorrect ? Math.min((Number(previous.streak) || 0) + 1, INTERVALS_DAYS.length) : 0;
  // A brand-new item answered correctly is NOT yet evidence of knowing it: one
  // guess should not buy a three-day gap. The ladder only starts at two in a
  // row, so the first correct sighting still returns tomorrow.
  const intervalDays = INTERVALS_DAYS[Math.min(Math.max(0, streak - 1), INTERVALS_DAYS.length - 1)];
  const days = wasCorrect ? intervalDays : 1;
  return {
    streak,
    intervalDays: days,
    dueAt: new Date(now + days * 86_400_000),
    lastReviewedAt: new Date(now),
    attempts: (Number(previous.attempts) || 0) + 1,
    correct: (Number(previous.correct) || 0) + (wasCorrect ? 1 : 0),
  };
}

/**
 * Build the daily revision queue from stored per-question state.
 * Sorted overdue-first, then by how often the learner has got it wrong.
 *
 * @param {Array<{questionId:string,state:object}>} items
 */
function buildReviewQueue(items, { now = Date.now(), limit = 10, lessonId = '' } = {}) {
  const due = (Array.isArray(items) ? items : [])
    .filter(item => item && item.questionId && item.state)
    .map(item => {
      const dueAt = toMillis(item.state.dueAt);
      const attempts = Number(item.state.attempts) || 0;
      const correct = Number(item.state.correct) || 0;
      return {
        questionId: String(item.questionId),
        lessonId: text(item.lessonId || lessonId, 128),
        dueAt,
        overdueMs: dueAt === null ? 0 : Math.max(0, now - dueAt),
        missRate: attempts ? 1 - correct / attempts : 0,
        streak: Number(item.state.streak) || 0,
      };
    })
    .filter(item => item.dueAt !== null && item.dueAt <= now)
    .sort((a, b) => (b.overdueMs - a.overdueMs) || (b.missRate - a.missRate));

  return due.slice(0, Math.max(0, limit)).map(({ overdueMs, missRate, ...rest }) => rest);
}

function toMillis(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object' && typeof value.toMillis === 'function') {
    try { return value.toMillis(); } catch (_) { return null; }
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Merge a graded attempt into the stored per-question state.
 * Pure: returns the map to write, keyed by question id.
 */
function mergeAttemptIntoState(previous, questions, grade, now = Date.now(), lessonId = '') {
  const source = previous && typeof previous === 'object' ? { ...previous } : {};
  const byId = new Map((Array.isArray(questions) ? questions : []).map(question => [question.id, question]));
  for (const result of grade?.results || []) {
    const question = byId.get(result.id);
    if (!question) continue;
    source[result.id] = {
      ...nextReview(source[result.id], result.correct, now),
      // The lesson id is passed explicitly: inferring it from the question
      // object relied on a field normalizeQuestions never sets.
      lessonId: text(question.lessonId || lessonId, 128),
      skill: text(question.skill, 60),
    };
  }
  return source;
}

// ── mastery ──────────────────────────────────────────────────────────────────

/**
 * A single honest number for "how much of this lesson do you actually know".
 * Weighted by streak rather than raw attempts: answering correctly five times
 * in a row should read as mastery, not as five data points.
 */
function lessonMastery(stateMap) {
  const states = Object.values(stateMap && typeof stateMap === 'object' ? stateMap : {});
  if (!states.length) return { mastery: 0, total: 0, secure: 0 };
  const secure = states.filter(state => (Number(state.streak) || 0) >= 2).length;
  return {
    mastery: Math.round((secure / states.length) * 100),
    total: states.length,
    secure,
  };
}

module.exports = {
  INTERVALS_DAYS,
  MAX_QUESTIONS,
  MIN_QUESTIONS,
  OPTION_COUNT,
  buildReviewQueue,
  gradeAttempt,
  lessonMastery,
  mergeAttemptIntoState,
  nextReview,
  normalizeQuestions,
  toMillis,
  toPublicQuestions,
};
