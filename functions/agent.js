// functions/agent.js
//
// The internal AI agent: a Firestore-backed job queue that turns an internal
// lesson draft into (a) a seven-scene animated storyboard and (b) a reviewed-
// shape practice bank, without ever overloading a provider or spending past a
// daily cap.
//
// Why a queue instead of a direct call:
//   - dedupe keys make double clicks idempotent
//   - provider spacing + exponential backoff mean "Gemini is busy" degrades to
//     "the job takes a minute longer" instead of a visible error
//   - a provider fallback chain (Gemini → Groq) absorbs rate limits
//   - a hard daily budget cap stops a bug from running the key all night
//   - results are cached by input hash, so re-runs are free
//
// Every job output is a DRAFT for a human to review: the agent never writes to
// the public catalogue, never touches slides directly, and never reaches a
// learner. Publishing stays a deliberate owner act.

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { getApps, initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const {
  DAILY_BUDGET_USD,
  DONE,
  FAILED,
  JOB_TYPES,
  LEASE_MS,
  MAX_ATTEMPTS,
  MCQ_SYSTEM_PROMPT,
  MIN_PROVIDER_INTERVAL_MS,
  PROVIDER_CHAINS,
  QUEUED,
  RUNNING,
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
  shouldDefer,
  sourceFromSlides,
} = require('./agent-logic');
const { canAuthor } = require('./logic');
const { createStoryboard } = require('./providers');
const { DEFAULT_MODELS } = require('./providers/models');
const { requestGeminiJson } = require('./providers/gemini');
const { requestGroqJson } = require('./providers/groq');
const { requestDeepseekJson } = require('./providers/deepseek');
const { requestOpenaiJson } = require('./providers/openai');
const { normalizeQuestions } = require('./practice-logic');
const { GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY } = require('./params');

if (!getApps().length) initializeApp();
const db = getFirestore();

const AGENT_JOBS = 'agentJobs';
const AGENT_CACHE = 'agentCache';
const AGENT_BUDGET = 'agentBudget';
const AGENT_RATE = 'agentRate';
const INTERNAL_LESSONS = 'internalLessons';
const CATALOGUE = 'prepCatalog';
const PRACTICE = 'practiceQuestions';

const REGION = 'asia-south1';

function todayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

const PROVIDER_SECRETS = {
  gemini: GEMINI_API_KEY,
  groq: GROQ_API_KEY,
  deepseek: DEEPSEEK_API_KEY,
  openai: OPENAI_API_KEY,
};

function apiKeyFor(provider) {
  const secret = PROVIDER_SECRETS[provider] || GEMINI_API_KEY;
  return secret.value();
}

/** Staff = any internal author, reviewer or owner. */
async function requireStaff(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to use the AI agent.');
  const snapshot = await db.collection('allowedUsers').doc(request.auth.uid).get();
  const role = snapshot.exists ? snapshot.data()?.role : null;
  if (!role) throw new HttpsError('permission-denied', 'This account does not have an internal workspace role.');
  return { auth: request.auth, role };
}

async function requireOwner(request) {
  const { auth, role } = await requireStaff(request);
  if (role !== 'owner') throw new HttpsError('permission-denied', 'Only a workspace owner can do this.');
  return { auth, role };
}

async function readDailySpend(now) {
  const snapshot = await db.collection(AGENT_BUDGET).doc(todayKey(now)).get();
  return {
    usdSpent: Number(snapshot.data()?.usdSpent) || 0,
    jobs: Number(snapshot.data()?.jobs) || 0,
  };
}

/** Build the provider input either from an internal draft or inline details. */
async function resolveJobInput(data) {
  const lessonId = typeof data.lessonId === 'string' ? data.lessonId.trim().slice(0, 128) : '';
  if (lessonId) {
    const snapshot = await db.collection(INTERNAL_LESSONS).doc(lessonId).get();
    if (!snapshot.exists) {
      throw new HttpsError('not-found', 'That internal lesson draft does not exist.');
    }
    const lesson = snapshot.data();
    const details = data.input && typeof data.input === 'object' ? data.input : {};
    try {
      return normalizeJobRequest(
        {
          type: data.type,
          lessonId,
          input: {
            program: lesson.program || details.program,
            branch: lesson.branch || details.branch,
            subject: lesson.subject || details.subject,
            module: lesson.module || details.module,
            topic: lesson.topic || details.topic || lesson.title,
            source: details.source && details.source.length >= 20 ? details.source : sourceFromSlides(lesson.slides),
          },
        },
        { sourceMinLength: 20 }
      );
    } catch (error) {
      throw new HttpsError('failed-precondition', error.message || 'The draft needs more material before an agent job can run.');
    }
  }
  try {
    const { type, input } = normalizeJobRequest(data, { sourceMinLength: 20 });
    return { type, lessonId: '', input };
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message || 'The agent job request is incomplete.');
  }
}

exports.enqueueAgentJob = callableAgent(async request => {
  const { auth } = await requireStaff(request);
  const requested = request.data || {};
  const { type, lessonId, input } = await resolveJobInput(requested);

  const now = Date.now();
  const spend = await readDailySpend(now);
  const model = DEFAULT_MODELS[PROVIDER_CHAINS[type][0]];
  const estimate = estimateJobCostUsd(type, model);
  const verdict = budgetVerdict(spend.usdSpent, DAILY_BUDGET_USD, estimate);
  if (!verdict.allowed) {
    throw new HttpsError(
      'failed-precondition',
      `The agent's daily budget cap ($${DAILY_BUDGET_USD.toFixed(2)}) is reached. Raise AGENT_DAILY_BUDGET_USD or wait for tomorrow.`
    );
  }

  const jobId = dedupeKeyFor(type, { input, lessonId });
  const ref = db.collection(AGENT_JOBS).doc(jobId);
  const existing = await ref.get();

  if (existing.exists) {
    const job = existing.data();
    if (job.status === QUEUED || job.status === RUNNING) {
      return { jobId, status: job.status, deduped: true };
    }
    if (job.status === DONE) {
      return { jobId, status: DONE, deduped: true };
    }
    // A failed job may be re-queued by enqueuing the identical request again.
  }

  const job = {
    id: jobId,
    type,
    lessonId,
    input,
    chain: PROVIDER_CHAINS[type],
    status: QUEUED,
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: now,
    leasedUntil: 0,
    queuedAtMs: now,
    updatedAtMs: now,
    createdByUid: auth.uid,
    createdByEmail: auth.token?.email || '',
  };

  await ref.set(job);
  return { jobId, status: QUEUED, deduped: false };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY] });

exports.getAgentJobs = callableAgent(async request => {
  await requireStaff(request);
  const snapshot = await db.collection(AGENT_JOBS)
    .orderBy('queuedAtMs', 'desc')
    .limit(25)
    .get();
  const jobs = [];
  snapshot.forEach(doc => jobs.push(describeJob({ id: doc.id, ...doc.data() })));
  return { jobs };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY] });

/** The author (or an owner) promotes an agent storyboard into their own draft. */
exports.applyAgentStoryboard = callableAgent(async request => {
  const { auth, role } = await requireStaff(request);
  const jobId = typeof request.data?.jobId === 'string' ? request.data.jobId.trim().slice(0, 128) : '';
  if (!jobId) throw new HttpsError('invalid-argument', 'An agent job id is required.');

  const jobSnapshot = await db.collection(AGENT_JOBS).doc(jobId).get();
  if (!jobSnapshot.exists) throw new HttpsError('not-found', 'That agent job does not exist.');
  const job = jobSnapshot.data();
  if (job.type !== 'storyboard' || job.status !== DONE) {
    throw new HttpsError('failed-precondition', 'Only a completed storyboard job can be applied.');
  }
  const lessonId = job.lessonId;
  if (!lessonId) throw new HttpsError('failed-precondition', 'This job was not linked to an internal draft.');

  const lessonRef = db.collection(INTERNAL_LESSONS).doc(lessonId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(lessonRef);
    if (!snapshot.exists) throw new HttpsError('not-found', 'The internal draft no longer exists.');
    const lesson = snapshot.data();
    const mayEdit = role === 'owner' || (canAuthor(role) && lesson.createdByUid === auth.uid);
    if (!mayEdit) {
      throw new HttpsError('permission-denied', 'Only the draft author or an owner can apply an agent draft.');
    }
    if (lesson.status !== 'draft' && lesson.status !== 'changes_requested') {
      throw new HttpsError('failed-precondition', 'Only a draft can receive an agent storyboard.');
    }
    const slides = storyboardToSlides(job.result);
    const provider = job.provider === 'groq' ? 'groq' : 'gemini';
    transaction.update(lessonRef, {
      slides,
      ...(provider === 'gemini' ? { animationProvider: 'gemini' } : { agentStoryboardProvider: provider }),
      animatedStoryboardVersion: 1,
      agentStoryboardJobId: jobId,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return { lessonId, jobId };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY] });

/** An owner promotes an agent's practice draft into a published lesson's bank. */
exports.applyAgentPracticeBank = callableAgent(async request => {
  const { auth } = await requireOwner(request);
  const jobId = typeof request.data?.jobId === 'string' ? request.data.jobId.trim().slice(0, 128) : '';
  if (!jobId) throw new HttpsError('invalid-argument', 'An agent job id is required.');

  const jobSnapshot = await db.collection(AGENT_JOBS).doc(jobId).get();
  if (!jobSnapshot.exists) throw new HttpsError('not-found', 'That agent job does not exist.');
  const job = jobSnapshot.data();
  if (job.type !== 'mcqs' || job.status !== DONE) {
    throw new HttpsError('failed-precondition', 'Only a completed practice job can be applied.');
  }

  const catalogLessonId = typeof request.data?.catalogLessonId === 'string'
    ? request.data.catalogLessonId.trim().slice(0, 128)
    : job.lessonId;
  if (!catalogLessonId) throw new HttpsError('invalid-argument', 'A published lesson id is required.');

  const catalogSnapshot = await db.collection(CATALOGUE).doc(catalogLessonId).get();
  if (!catalogSnapshot.exists) {
    throw new HttpsError('not-found', 'Publish the lesson before adding practice.');
  }
  const entry = catalogSnapshot.data();

  const { questions, dropped, errors } = normalizeQuestions(job.result?.questions, { lessonId: catalogLessonId });
  if (!questions.length) {
    throw new HttpsError('failed-precondition', `No usable questions: ${errors.join('; ')}`);
  }

  await db.collection(PRACTICE).doc(catalogLessonId).set({
    lessonId: catalogLessonId,
    subject: entry.subject || '',
    program: entry.program || '',
    questions,
    passMark: 60,
    generatedBy: auth.uid,
    agentJobId: jobId,
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  return { lessonId: catalogLessonId, stored: questions.length, dropped, errors };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY] });

// ── worker ───────────────────────────────────────────────────────────────────

/** Map an agent storyboard result into validator-shaped internal slides. */
function storyboardToSlides(result) {
  const scenes = Array.isArray(result?.scenes) ? result.scenes : [];
  if (scenes.length !== 7) {
    throw new HttpsError('failed-precondition', 'The agent storyboard is not a complete seven-scene draft.');
  }
  return scenes.map(scene => ({
    kind: scene.kind,
    kicker: scene.kicker,
    title: scene.title,
    body: scene.explanation || '',
    narration: scene.narration || '',
    steps: Array.isArray(scene.steps) ? scene.steps : [],
    animation: {
      visualType: scene.visualType,
      visualLabels: Array.isArray(scene.visualLabels) ? scene.visualLabels : [],
      durationSeconds: scene.durationSeconds,
      reviewNote: scene.reviewNote || '',
      overallReviewNote: result.reviewNote || '',
    },
  }));
}

async function runProvider(type, provider, input) {
  const apiKey = apiKeyFor(provider);
  const model = DEFAULT_MODELS[provider];
  if (!apiKey) {
    const error = new Error(`${provider} API key is not configured.`);
    error.providerCode = 'not-configured';
    throw error;
  }
  if (type === 'storyboard') {
    const result = await createStoryboard(input, { provider, apiKey, model });
    return { result, provider, model };
  }
  const requestJson = { gemini: requestGeminiJson, groq: requestGroqJson, deepseek: requestDeepseekJson, openai: requestOpenaiJson }[provider] || requestGeminiJson;
  const parsed = await requestJson({
    apiKey,
    model,
    systemPrompt: MCQ_SYSTEM_PROMPT,
    prompt: buildMcqPrompt(input),
    maxOutputTokens: 2_000,
  });
  const mcqs = normalizeMcqResult(parsed, { lessonId: '' });
  return { result: mcqs, provider, model };
}

function safeProviderMessage(error) {
  const code = error?.providerCode || (error?.status ? `http-${error.status}` : 'error');
  if (code === 'rate-limit') return 'The provider is rate-limiting the agent.';
  if (code === 'network') return 'The provider could not be reached.';
  if (code === 'not-configured') return 'The provider API key is not configured.';
  return `The provider rejected the request (${code}).`;
}

async function claimJob(jobRef, now) {
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(jobRef);
    if (!snapshot.exists) return null;
    const job = snapshot.data();
    if (!claimEligible(job, now)) return null;
    transaction.update(jobRef, {
      status: RUNNING,
      attempts: (Number(job.attempts) || 0) + 1,
      leasedUntil: now + LEASE_MS,
      updatedAtMs: now,
    });
    return job;
  });
}

/**
 * Reserve the next provider start slot. If the provider needs more spacing
 * than is available right now, the job goes back to queued with a precise
 * due time instead of making a call that would 429.
 */
async function reserveProviderSlot(provider, jobRef, now) {
  const minInterval = MIN_PROVIDER_INTERVAL_MS[provider] || 2_000;
  return db.runTransaction(async transaction => {
    const rateRef = db.collection(AGENT_RATE).doc(provider);
    const snapshot = await transaction.get(rateRef);
    const lastStartedAt = Number(snapshot.data()?.lastStartedAt) || 0;
    if (shouldDefer(lastStartedAt, minInterval, now)) {
      const dueAt = deferUntil(lastStartedAt, minInterval);
      transaction.update(jobRef, {
        status: QUEUED,
        nextAttemptAt: dueAt,
        leasedUntil: 0,
        updatedAtMs: now,
      });
      return { deferred: true, dueAt };
    }
    transaction.set(rateRef, { lastStartedAt: now, updatedAtMs: now }, { merge: true });
    return { deferred: false };
  });
}

async function spendBudget(type, model, now) {
  const estimate = estimateJobCostUsd(type, model);
  await db.runTransaction(async transaction => {
    const ref = db.collection(AGENT_BUDGET).doc(todayKey(now));
    const snapshot = await transaction.get(ref);
    const spent = Number(snapshot.data()?.usdSpent) || 0;
    const jobs = Number(snapshot.data()?.jobs) || 0;
    transaction.set(ref, {
      usdSpent: spent + estimate,
      jobs: jobs + 1,
      updatedAtMs: now,
    }, { merge: true });
  });
  return estimate;
}

async function finishJob(jobRef, job, outcome, now) {
  const { result, provider, model } = outcome;
  const cacheRef = db.collection(AGENT_CACHE).doc(cacheIdFor(job.type, job.id));
  const cacheSnapshot = await cacheRef.get();

  const payload = {
    status: DONE,
    provider,
    model,
    cached: cacheSnapshot.exists,
    result,
    completedAtMs: now,
    leasedUntil: 0,
    nextAttemptAt: 0,
    error: '',
    updatedAtMs: now,
  };
  await jobRef.update(payload);

  if (!cacheSnapshot.exists) {
    await cacheRef.set({
      type: job.type,
      jobId: job.id,
      result,
      provider,
      model,
      createdAtMs: now,
    });
    await spendBudget(job.type, model, now);
  }

  // Stamp the draft with the agent's proposal. Slides are never overwritten:
  // a human applies the draft explicitly with applyAgentStoryboard.
  if (job.lessonId) {
    const lessonRef = db.collection(INTERNAL_LESSONS).doc(job.lessonId);
    if (job.type === 'storyboard') {
      await lessonRef.update({
        agentDraft: { storyboard: result, provider, model, jobId: job.id, atMs: now },
        updatedAtMs: now,
      }).catch(() => {});
    } else {
      await lessonRef.update({
        agentPracticeDraft: { questions: result.questions, provider, model, jobId: job.id, atMs: now },
        updatedAtMs: now,
      }).catch(() => {});
    }
  }
  return payload;
}

async function requeueOrFail(jobRef, job, attempt, kind, message, now) {
  const failed = attempt >= (Number(job.maxAttempts) || MAX_ATTEMPTS);
  if (failed) {
    await jobRef.update({
      status: FAILED,
      error: message,
      leasedUntil: 0,
      nextAttemptAt: 0,
      updatedAtMs: now,
    });
    return { status: FAILED, error: message };
  }
  await jobRef.update({
    status: QUEUED,
    nextAttemptAt: nextAttemptAtAfter(now, attempt, kind, 5_000),
    leasedUntil: 0,
    error: message,
    updatedAtMs: now,
  });
  return { status: QUEUED, nextAttemptInMs: kind === 'rate-limit' ? 60_000 : 30_000 };
}

/** Core worker: claim → space → cache → budget → provider chain → finish. */
async function processJob(jobId, now = Date.now()) {
  const jobRef = db.collection(AGENT_JOBS).doc(jobId);
  let claimed;
  try {
    claimed = await claimJob(jobRef, now);
  } catch (error) {
    console.error('Agent claim failed:', error.name || 'Error');
    return { status: 'claim-failed' };
  }
  if (!claimed) return { status: 'not-claimable' };
  const job = { id: jobId, ...claimed };
  const attempt = (Number(claimed.attempts) || 0) + 1;
  const chain = Array.isArray(job.chain) && job.chain.length ? job.chain : PROVIDER_CHAINS[job.type] || ['gemini'];

  const cacheRef = db.collection(AGENT_CACHE).doc(cacheIdFor(job.type, jobId));
  try {
    const cacheSnapshot = await cacheRef.get();
    if (cacheSnapshot.exists) {
      const cached = cacheSnapshot.data();
      await finishJob(jobRef, job, { result: cached.result, provider: cached.provider || 'cache', model: cached.model || '' }, now);
      return { status: DONE, cached: true };
    }
  } catch (error) {
    console.error('Agent cache lookup failed:', error.name || 'Error');
  }

  const spend = await readDailySpend(now);
  const estimate = estimateJobCostUsd(job.type, DEFAULT_MODELS[chain[0]]);
  const verdict = budgetVerdict(spend.usdSpent, DAILY_BUDGET_USD, estimate);
  if (!verdict.allowed) {
    await requeueOrFail(jobRef, job, Number.MAX_SAFE_INTEGER, 'error',
      `Agent daily budget cap reached ($${DAILY_BUDGET_USD.toFixed(2)}). Raise AGENT_DAILY_BUDGET_USD and re-queue the job.`, now);
    return { status: FAILED, reason: 'budget' };
  }

  const failures = [];
  for (const provider of chain) {
    try {
      const reservation = await reserveProviderSlot(provider, jobRef, now);
      if (reservation.deferred) {
        return { status: QUEUED, deferred: true, dueAt: reservation.dueAt };
      }
      const outcome = await runProvider(job.type, provider, job.input);
      await finishJob(jobRef, job, outcome, now);
      return { status: DONE, provider: outcome.provider };
    } catch (error) {
      const kind = error?.providerCode === 'rate-limit' ? 'rate-limit' : 'error';
      failures.push({ provider, kind, message: safeProviderMessage(error) });
      if (error?.providerCode === 'not-configured') break;
    }
  }

  const worst = failures.some(f => f.kind === 'rate-limit') ? 'rate-limit' : 'error';
  const message = failures.length
    ? failures.map(f => `${f.provider}: ${f.message}`).join(' ')
    : 'The agent could not complete this job.';
  try {
    return await requeueOrFail(jobRef, job, attempt, worst, message, now);
  } catch (error) {
    console.error('Agent requeue failed:', error.name || 'Error');
    return { status: 'requeue-failed' };
  }
}

exports.processAgentJob = onDocumentCreated({
  region: REGION,
  timeoutSeconds: 300,
  memory: '512MiB',
  maxInstances: 2,
  secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY],
}, 'agentJobs/{jobId}', async event => {
  const jobId = event.params?.jobId;
  const data = event.data?.data?.();
  if (!jobId || !data || data.status !== QUEUED) return;
  return processJob(jobId);
});

/**
 * Safety net every five minutes: release leases whose worker died and run any job
 * whose retry delay has come due (the create-trigger only fires on creation).
 */
exports.agentSweeper = onSchedule({
  schedule: 'every 5 minutes',
  region: REGION,
  timeoutSeconds: 120,
  memory: '256MiB',
  secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY],
}, async () => {
  const now = Date.now();

  const stale = await db.collection(AGENT_JOBS)
    .where('status', '==', RUNNING)
    .where('leasedUntil', '<=', now)
    .limit(10)
    .get();
  for (const doc of stale.docs) {
    await doc.ref.update({
      status: QUEUED,
      nextAttemptAt: now,
      leasedUntil: 0,
      updatedAtMs: now,
      error: 'The previous worker run timed out; the job was returned to the queue.',
    }).catch(() => {});
  }

  const due = await db.collection(AGENT_JOBS)
    .where('status', '==', QUEUED)
    .where('nextAttemptAt', '<=', now)
    .orderBy('nextAttemptAt')
    .limit(5)
    .get();
  for (const doc of due.docs) {
    await processJob(doc.id, Date.now());
  }
});

function callableAgent(handler, extraOptions = {}) {
  return onCall({
    region: REGION,
    timeoutSeconds: 120,
    memory: '512MiB',
    maxInstances: 2,
    ...extraOptions,
  }, handler);
}

// Exposed for tests and future tooling; not a callable.
exports._internal = { processJob, storyboardToSlides, resolveJobInput: null };
