// functions/agent-logic.js
//
// Pure decision logic for the internal AI agent's job queue. Nothing here
// touches Firestore or a provider, so every rule is directly testable:
//
//   - dedupe keys so a double click can never double-spend a provider call
//   - claim eligibility + lease expiry so two workers can never run one job
//   - provider spacing so bursts queue up instead of hammering one API
//   - exponential backoff so repeated 429s slow down instead of erroring out
//   - a hard daily budget cap so a bug cannot run the key all night
//   - a provider fallback chain so one overloaded API does not block the team
//
// The learner-facing product never calls any of this: the agent drafts, a
// human reviews the draft, and only then can anything be published.

const crypto = require('node:crypto');
const {
  normalizeQuestions,
} = require('./practice-logic');
const { estimateStoryboardCostUsd } = require('./providers/models');

const JOB_TYPES = ['storyboard', 'mcqs'];
const JOB_STATUSES = ['queued', 'running', 'done', 'failed'];
const DONE = 'done';
const QUEUED = 'queued';
const RUNNING = 'running';
const FAILED = 'failed';

// One attempt of each provider is allowed inside a single worker run, so an
// overloaded primary (Gemini) hands off to the fallback (Groq) immediately.
const PROVIDER_CHAINS = {
  storyboard: ['gemini', 'groq', 'deepseek', 'openai'],
  mcqs: ['gemini', 'groq', 'deepseek', 'openai'],
  // Student-facing explainers (explain.js) share the same fallback chain.
  reexplain: ['gemini', 'groq', 'deepseek', 'openai'],
  doubt: ['gemini', 'groq', 'deepseek', 'openai'],
  // Lesson translation (translate.js) — cheap flash-class job, same chain.
  translate: ['gemini', 'groq', 'deepseek', 'openai'],
};

const MIN_PROVIDER_INTERVAL_MS = {
  gemini: 2_000,
  groq: 1_000,
  deepseek: 2_000,
  openai: 2_000,
};

const LEASE_MS = 4 * 60_000;
const MAX_ATTEMPTS = 4;
// Safety net for a runaway loop: default daily spend cap per environment.
const DAILY_BUDGET_USD = Number(process.env.AGENT_DAILY_BUDGET_USD) || 2;

const RETRY_BASE_MS = 30_000;
const RATE_LIMIT_BASE_MS = 60_000;
const RETRY_CAP_MS = 15 * 60_000;

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** Same job request → same id, so enqueueing twice never pays twice. */
function dedupeKeyFor(type, payload) {
  return sha256Hex(`${JOB_TYPES.includes(type) ? type : 'invalid'}|${stableStringify(payload ?? null)}`);
}

function cacheIdFor(type, dedupeKey) {
  return `cache_${type}_${String(dedupeKey).replace(/[^a-f0-9]/gi, '').slice(0, 40)}`;
}

/** A job may be claimed only once, only when due, and only if not leased. */
function claimEligible(job, now) {
  if (!job || typeof job !== 'object') return false;
  if (job.status !== QUEUED) return false;
  const dueAt = Number(job.nextAttemptAt) || 0;
  if (dueAt > now) return false;
  const leasedUntil = Number(job.leasedUntil) || 0;
  return leasedUntil <= now;
}

/**
 * Backoff before the next attempt. Rate-limit failures wait longer than other
 * failures — backing off is exactly how we avoid "the AI tool is overloaded"
 * turning into user-visible errors. `jitterMs` is injected by tests; real
 * callers add random jitter to avoid thundering-herd retries.
 */
function backoffDelayMs(attempt, kind = 'error', jitterMs = 0) {
  const n = Math.max(1, Math.min(10, Number(attempt) || 1));
  const base = kind === 'rate-limit' ? RATE_LIMIT_BASE_MS : RETRY_BASE_MS;
  const cap = kind === 'rate-limit' ? RETRY_CAP_MS * 2 : RETRY_CAP_MS;
  const raw = Math.min(cap, base * 2 ** (n - 1));
  const jitter = Math.max(0, Number(jitterMs) || 0);
  return raw + (jitter ? Math.floor(Math.random() * jitter) : 0);
}

function nextAttemptAtAfter(now, attempt, kind = 'error', jitterMs = 0) {
  return Number(now) + backoffDelayMs(attempt, kind, jitterMs);
}

/** Fixed minimum spacing between provider starts, checked transactionally. */
function shouldDefer(lastStartedAt, minIntervalMs, now) {
  const last = Number(lastStartedAt) || 0;
  const interval = Math.max(0, Number(minIntervalMs) || 0);
  return now - last < interval;
}

function deferUntil(lastStartedAt, minIntervalMs) {
  const last = Number(lastStartedAt) || 0;
  return last + Math.max(0, Number(minIntervalMs) || 0);
}

/** Daily budget gate: refuse the provider call, never silently exceed it. */
function budgetVerdict(spentUsd, capUsd, estimateUsd) {
  const spent = Number(spentUsd) || 0;
  const cap = Number(capUsd) || 0;
  const estimate = Math.max(0, Number(estimateUsd) || 0);
  if (cap <= 0) return { allowed: false, reason: 'budget-closed' };
  if (spent + estimate > cap) {
    return { allowed: false, reason: 'daily-budget-reached', spentUsd: spent, capUsd: cap };
  }
  return { allowed: true, spentUsd: spent, capUsd: cap, projectedUsd: spent + estimate };
}

function sourceFromSlides(slides) {
  if (!Array.isArray(slides)) return '';
  return slides
    .map(scene => {
      if (!scene || typeof scene !== 'object') return '';
      return [scene.title, scene.body, scene.narration]
        .filter(item => typeof item === 'string' && item.trim())
        .join('. ');
    })
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 24_000);
}

function clip(value, maximum) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maximum);
}

/**
 * Validate an enqueue request. A job either references an existing internal
 * draft (lessonId) or supplies full lesson details inline; both are checked
 * here so the worker never runs with half an input.
 */
function normalizeJobRequest(data, { inputText, sourceMinLength = 20 } = {}) {
  const source = data && typeof data === 'object' ? data : {};
  const type = source.type;
  if (!JOB_TYPES.includes(type)) {
    throw new Error('Choose a supported agent job type (storyboard or mcqs).');
  }
  const lessonId = clip(source.lessonId, 128);
  const details = source.input && typeof source.input === 'object' ? source.input : {};
  const input = {
    program: clip(details.program, 100) || 'Degree program',
    branch: clip(details.branch, 140),
    subject: clip(details.subject, 180),
    module: clip(details.module, 180),
    topic: clip(details.topic, 180),
    source: clip(details.source ?? inputText, 24_000),
  };
  if (!input.topic) throw new Error('Add a lesson topic before queueing an agent job.');
  if (input.source.length < sourceMinLength) {
    throw new Error('The draft has too little material yet — add notes or scene text first.');
  }
  return { type, lessonId, input };
}

const MCQ_SYSTEM_PROMPT = 'You are a careful exam coach for Indian undergraduate courses. Write practice questions using only the supplied material, and return only the requested JSON.';

function buildMcqPrompt(input, { count = 5 } = {}) {
  return [
    `Write ${count} multiple-choice practice questions for the lesson described below.`,
    'Rules:',
    '- Use only facts, formulas and examples contained in the supplied material. Do not invent course-specific facts.',
    '- Each question has exactly four answer options and exactly one clearly correct answer.',
    '- Every question includes a one- to three-sentence explanation of why the answer is right, in plain language a first-year college student understands.',
    '- Vary difficulty: two easy recall questions, two application questions, one common-mistake question.',
    '- Plain text only. No HTML, markdown, LaTeX or code.',
    'Return only one JSON object shaped exactly like:',
    '{"questions":[{"question":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}',
    '',
    'LESSON MATERIAL:',
    `Programme: ${input.program}`,
    input.branch ? `Branch: ${input.branch}` : '',
    `Subject: ${input.subject || 'General'}`,
    input.module ? `Module: ${input.module}` : '',
    `Topic: ${input.topic}`,
    'Source notes:',
    input.source,
  ].filter(Boolean).join('\n');
}

/**
 * Validate a model's MCQ JSON with the same normalizer that guards the
 * learner-facing practice bank, so an agent draft can never contain a
 * malformed or unanswerable question.
 */
function normalizeMcqResult(raw, { lessonId = '', maxQuestions = 8 } = {}) {
  const questions = Array.isArray(raw?.questions) ? raw.questions.slice(0, maxQuestions) : (Array.isArray(raw) ? raw.slice(0, maxQuestions) : []);
  if (!questions.length) {
    throw new Error('The provider did not return any practice questions.');
  }
  const result = normalizeQuestions(questions, { lessonId });
  if (!result.questions.length) {
    throw new Error(`No usable practice questions: ${result.errors.join('; ')}`);
  }
  return result;
}

// Conservative token shapes per job type, used for the budget cap and the
// spend ledger — never for billing a customer.
const JOB_TOKEN_SHAPES = {
  storyboard: { inputTokens: 7_500, outputTokens: 3_000 },
  mcqs: { inputTokens: 1_500, outputTokens: 1_200 },
  // Student explainers (explain.js): small rewrites and 3-scene mini lessons.
  reexplain: { inputTokens: 900, outputTokens: 700 },
  doubt: { inputTokens: 1_100, outputTokens: 1_200 },
};

/** Estimated USD cost of one provider call for a job type and model. */
function estimateJobCostUsd(type, model, overrides = {}) {
  const shape = JOB_TOKEN_SHAPES[type] || JOB_TOKEN_SHAPES.storyboard;
  return estimateStoryboardCostUsd(model, { ...shape, ...overrides });
}

/** Job summary for the console: useful fields only, never raw secrets. */function describeJob(job) {
  if (!job || typeof job !== 'object') return null;
  return {
    id: job.id || '',
    type: job.type || '',
    status: job.status || '',
    topic: clip(job.input?.topic, 120),
    subject: clip(job.input?.subject, 120),
    lessonId: clip(job.lessonId, 128),
    attempts: Number(job.attempts) || 0,
    maxAttempts: Number(job.maxAttempts) || MAX_ATTEMPTS,
    provider: job.provider || '',
    model: job.model || '',
    cached: Boolean(job.cached),
    queuedAtMs: Number(job.queuedAtMs) || 0,
    completedAtMs: Number(job.completedAtMs) || 0,
    nextAttemptAt: Number(job.nextAttemptAt) || 0,
    error: clip(job.error, 200),
    hasResult: Boolean(job.result),
    questionCount: Array.isArray(job.result?.questions) ? job.result.questions.length : 0,
  };
}

module.exports = {
  DONE,
  DAILY_BUDGET_USD,
  FAILED,
  JOB_STATUSES,
  JOB_TYPES,
  LEASE_MS,
  MAX_ATTEMPTS,
  MCQ_SYSTEM_PROMPT,
  MIN_PROVIDER_INTERVAL_MS,
  PROVIDER_CHAINS,
  QUEUED,
  RUNNING,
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
};
