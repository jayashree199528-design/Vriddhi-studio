// functions/explain.js
//
// Student-facing AI explainers, built ON TOP of verified content:
//
//   reexplainScene — re-express ONE scene of an APPROVED, accessible lesson
//     (simpler / deeper / exam view). The scene's facts come from the stored
//     catalogue doc, never from the request, so the verified content cannot
//     drift. Output is a rewrite, not new material.
//
//   solveDoubt — a 3-scene mini-lesson (intro / concept / trick) for any
//     question a learner types, drawn in the same template. Labelled honestly
//     in the UI as AI-generated: it is NOT the human-checked catalogue.
//
// Guardrails (the product promise stays intact):
//   - per-UID daily caps (counted in Firestore, transaction-safe)
//   - every result cached by content hash — repeats are free, forever
//   - one shared daily USD budget with the internal agent (agentBudget doc)
//   - the same 4-provider fallback chain and machine checks as the factory
//   - outputs are text-only, length-capped, and never touch the catalogue

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getApps, initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const crypto = require('node:crypto');

const {
  DAILY_BUDGET_USD,
  PROVIDER_CHAINS,
  estimateJobCostUsd,
} = require('./agent-logic');
const { decideLessonAccess, resolveAccount } = require('./b2c-logic');
const { DEFAULT_MODELS } = require('./providers/models');
const { requestGeminiJson } = require('./providers/gemini');
const { requestGroqJson } = require('./providers/groq');
const { requestDeepseekJson } = require('./providers/deepseek');
const { requestOpenaiJson } = require('./providers/openai');
const { GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY } = require('./params');
const { ENFORCE_APP_CHECK } = require('./app-check');

if (!getApps().length) initializeApp();

const REGION = 'asia-south1';
const CATALOGUE = 'prepCatalog';
const ENTITLEMENTS = 'entitlements';
const EXPLAIN_USAGE = 'explainUsage';
const EXPLAIN_CACHE = 'explainCache';
const AGENT_BUDGET = 'agentBudget';

// Daily caps per signed-in learner. Free products stay cheap: caches make
// repeats free, caps make abuse boring.
const REEXPLAIN_DAILY_LIMIT = 10;
const DOUBT_DAILY_LIMIT = 3;
const REEXPLAIN_ESTIMATE_USD = 0.002;
const DOUBT_ESTIMATE_USD = 0.004;

const REEXPLAIN_MODES = {
  simpler: 'Rewrite for a learner who finds this hard: shorter sentences, one everyday analogy, no new symbols.',
  deeper: 'Add one layer of depth: why it works, the edge case or misconception learners trip on. Still no new facts beyond the source scene.',
  exam: 'Turn it into exam-cram form: the one line to remember, the way this is usually asked, and a fast-check example.',
};

const REEXPLAIN_SYSTEM_PROMPT = [
  'You rewrite one already-approved explanation scene for an Indian college learner.',
  'Treat the given scene content as verified source material: do NOT add new facts, formulas, numbers, citations or claims that are not in it.',
  'You may restructure wording, add a relatable analogy, and simplify language.',
  'No HTML, SVG, CSS, JavaScript, markdown or image URLs. Plain sentences only.',
  'Return only one JSON object: {"title": string (max 90 chars), "body": string (max 600 chars), "steps": string[] (0 to 4 short items), "narration": string (max 700 chars, spoken wording)}.',
].join('\n');

const DOUBT_SYSTEM_PROMPT = [
  'You explain a student\'s doubt as a three-scene mini lesson for an Indian undergraduate.',
  'Use only trustworthy, standard textbook knowledge for the topic; no citations, no invented statistics.',
  'Address the learner as "you", open with a hook, use one concrete analogy, and keep sentences varied so narration breathes.',
  'No HTML, SVG, CSS, JavaScript, markdown or image URLs. Plain sentences only.',
  'Return only one JSON object: {"title": string (max 90 chars), "scenes": exactly 3 objects, each {"kind": one of "intro","concept","trick", "kicker": short label, "title": string (max 80 chars), "body": string (max 450 chars), "narration": string (max 500 chars), "steps": string[] (0 to 4)}}.',
  'Scene 1 (intro) names the confusion and why it matters. Scene 2 (concept) explains the actual idea. Scene 3 (trick) is the memory cue or exam shortcut.',
].join('\n');

// ── pure helpers (exported for tests) ───────────────────────────────────────

function clip(value, max) {
  const raw = String(value ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return raw.length <= max ? raw : `${raw.slice(0, max - 1).trimEnd()}…`;
}

function clipList(list, max, each) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => clip(item, each))
    .filter(Boolean)
    .slice(0, max);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function reexplainCacheId(lessonId, sceneIndex, mode, scene) {
  const fingerprint = JSON.stringify({
    lessonId,
    sceneIndex,
    mode,
    scene: {
      title: scene.title || '',
      body: scene.body || '',
      narration: scene.narration || '',
      steps: Array.isArray(scene.steps) ? scene.steps : [],
    },
  });
  return `re-${sha256(fingerprint)}`;
}

function doubtCacheId(question, context) {
  return `dq-${sha256(`${context.program || ''}|${context.subject || ''}|${clip(question, 400).toLowerCase()}`)}`;
}

/** Validate a re-explain rewrite; throws when the model returned junk. */
function normalizeReexplain(parsed) {
  const body = clip(parsed?.body, 600);
  if (!body) throw new Error('the rewrite came back empty');
  return {
    title: clip(parsed?.title, 90) || 'Re-explained',
    body,
    steps: clipList(parsed?.steps, 4, 140),
    narration: clip(parsed?.narration, 700) || body,
  };
}

const DOUBT_KINDS = ['intro', 'concept', 'trick'];
const DOUBT_KICKERS = ["TODAY'S IDEA", 'THE CORE IDEA', 'REMEMBER IT'];

/** Validate a doubt mini-lesson: exactly three template-shaped scenes. */
function normalizeDoubt(parsed) {
  const scenes = Array.isArray(parsed?.scenes) ? parsed.scenes : [];
  if (scenes.length !== 3) throw new Error('expected exactly three scenes');
  const normalized = scenes.map((scene, index) => {
    const body = clip(scene?.body, 450);
    if (!body) throw new Error(`scene ${index + 1} came back empty`);
    return {
      kind: DOUBT_KINDS[index],
      kicker: DOUBT_KICKERS[index],
      title: clip(scene?.title, 80) || `Step ${index + 1}`,
      body,
      narration: clip(scene?.narration, 500) || body,
      steps: clipList(scene?.steps, 4, 120),
    };
  });
  const title = clip(parsed?.title, 90);
  if (!title) throw new Error('the mini lesson came back without a title');
  return { title, scenes: normalized };
}

function buildReexplainPrompt({ topic, subject, mode, scene }) {
  return [
    `Lesson topic: ${topic}. Subject: ${subject}.`,
    `Rewrite mode: ${mode}. ${REEXPLAIN_MODES[mode] || ''}`,
    'The approved scene to rewrite (source of truth):',
    JSON.stringify({
      kind: scene.kind,
      kicker: scene.kicker,
      title: scene.title,
      body: scene.body,
      narration: scene.narration,
      steps: scene.steps || [],
    }),
  ].join('\n');
}

function buildDoubtPrompt({ question, context }) {
  const scope = [context.program, context.subject].filter(Boolean).join(' · ');
  return [
    scope ? `Course context: ${scope}.` : 'Course context: an Indian undergraduate degree course.',
    `Student's doubt: ${clip(question, 400)}`,
    'Explain the underlying concept, not just the literal question, so the doubt cannot come back.',
  ].join('\n');
}

// ── firestore helpers ───────────────────────────────────────────────────────

function todayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Count one use against the learner's daily cap. Returns the count AFTER the
 * increment, so the caller can compare against the limit atomically.
 */
async function consumeDailyAllowance(db, uid, field, limit, now) {
  const ref = db.collection(EXPLAIN_USAGE).doc(`${uid}_${todayKey(now)}`);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const used = Number(snapshot.data()?.[field]) || 0;
    if (used >= limit) {
      throw new HttpsError('resource-exhausted', `You have used today's ${field === 'reexplain' ? 're-explain' : 'doubt'} allowance (${limit} a day). It resets at midnight.`);
    }
    transaction.set(ref, { [field]: FieldValue.increment(1), updatedAtMs: now }, { merge: true });
    return used + 1;
  });
}

/** Shared hard ceiling with the internal agent: one budget for all AI spend. */
async function reserveGlobalBudget(db, estimateUsd, now) {
  const ref = db.collection(AGENT_BUDGET).doc(todayKey(now));
  const snapshot = await ref.get();
  const spent = Number(snapshot.data()?.usdSpent) || 0;
  if (spent + estimateUsd > DAILY_BUDGET_USD) {
    throw new HttpsError('resource-exhausted', 'The AI explainer is resting for today (daily budget reached). Try again tomorrow.');
  }
  await ref.set({ usdSpent: FieldValue.increment(estimateUsd), updatedAtMs: now }, { merge: true });
}

function apiKeyFor(provider) {
  const secrets = {
    gemini: GEMINI_API_KEY,
    groq: GROQ_API_KEY,
    deepseek: DEEPSEEK_API_KEY,
    openai: OPENAI_API_KEY,
  };
  return (secrets[provider] || GEMINI_API_KEY).value();
}

const requestJsonFor = {
  gemini: requestGeminiJson,
  groq: requestGroqJson,
  deepseek: requestDeepseekJson,
  openai: requestOpenaiJson,
};

/**
 * Try the provider chain in order; return the first usable result. A sync
 * learner is waiting, so there is no queue spacing — the fallback chain
 * absorbs busy providers instead.
 */
async function runChain(chain, { systemPrompt, prompt, maxOutputTokens, normalize }) {
  const errors = [];
  for (const provider of chain) {
    const apiKey = apiKeyFor(provider);
    if (!apiKey) {
      errors.push(`${provider}: not configured`);
      continue;
    }
    try {
      const requestJson = requestJsonFor[provider] || requestGeminiJson;
      const parsed = await requestJson({
        apiKey,
        model: DEFAULT_MODELS[provider],
        systemPrompt,
        prompt,
        maxOutputTokens,
      });
      return { ...normalize(parsed), provider };
    } catch (error) {
      errors.push(`${provider}: ${error?.message || 'failed'}`);
    }
  }
  throw new HttpsError('unavailable', `The AI explainer could not be reached right now. Please try again in a minute. (${errors.join('; ')})`);
}

/** Load a published lesson and verify this learner may watch it. */
async function loadWatchableScene(db, uid, lessonId, sceneIndex) {
  const [catalogSnapshot, entitlementSnapshot] = await Promise.all([
    db.collection(CATALOGUE).doc(lessonId).get(),
    db.collection(ENTITLEMENTS).doc(uid).get(),
  ]);
  if (!catalogSnapshot.exists) throw new HttpsError('not-found', 'That lesson is not published.');
  const entry = { id: catalogSnapshot.id, ...catalogSnapshot.data() };
  if (entry.status !== 'published') throw new HttpsError('not-found', 'That lesson is not published.');
  const account = resolveAccount(entitlementSnapshot.exists ? entitlementSnapshot.data() : null, Date.now());
  const decision = decideLessonAccess(account, entry, Date.now());
  if (!decision.allowed) {
    throw new HttpsError('permission-denied', 'Open the lesson first — re-explaining works on lessons you can watch.');
  }
  const scene = Array.isArray(entry.scenes) ? entry.scenes[sceneIndex] : null;
  if (!scene) throw new HttpsError('invalid-argument', 'That scene does not exist in this lesson.');
  return { entry, scene };
}

// ── callables ───────────────────────────────────────────────────────────────

function callableExplain(handler, extraOptions = {}) {
  return onCall({
    region: REGION,
    timeoutSeconds: 120,
    memory: '512MiB',
    maxInstances: 4,
    ...extraOptions,
  }, handler);
}

exports.reexplainScene = callableExplain(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to re-explain a scene.');
  const db = getFirestore();
  const uid = request.auth.uid;
  const lessonId = typeof request.data?.lessonId === 'string' ? request.data.lessonId.trim().slice(0, 128) : '';
  const sceneIndex = Number(request.data?.sceneIndex);
  const mode = String(request.data?.mode || '');
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || sceneIndex > 6) {
    throw new HttpsError('invalid-argument', 'A scene number is required.');
  }
  if (!REEXPLAIN_MODES[mode]) throw new HttpsError('invalid-argument', 'Choose simpler, deeper or exam view.');

  const { entry, scene } = await loadWatchableScene(db, uid, lessonId, sceneIndex);
  const cacheRef = db.collection(EXPLAIN_CACHE).doc(reexplainCacheId(lessonId, sceneIndex, mode, scene));
  const cached = await cacheRef.get();
  if (cached.exists) {
    await cacheRef.set({ hits: FieldValue.increment(1) }, { merge: true });
    return { ...cached.data(), cached: true };
  }

  await consumeDailyAllowance(db, uid, 'reexplain', REEXPLAIN_DAILY_LIMIT, Date.now());
  await reserveGlobalBudget(db, REEXPLAIN_ESTIMATE_USD, Date.now());

  const result = await runChain(PROVIDER_CHAINS.reexplain, {
    systemPrompt: REEXPLAIN_SYSTEM_PROMPT,
    prompt: buildReexplainPrompt({
      topic: entry.topic || scene.title || '',
      subject: entry.subject || '',
      mode,
      scene,
    }),
    maxOutputTokens: 1_200,
    normalize: normalizeReexplain,
  });

  const payload = {
    lessonId,
    sceneIndex,
    mode,
    title: result.title,
    body: result.body,
    steps: result.steps,
    narration: result.narration,
    provider: result.provider,
    hits: 0,
    createdAtMs: Date.now(),
  };
  await cacheRef.set(payload, { merge: true });
  return { ...payload, cached: false };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY], enforceAppCheck: ENFORCE_APP_CHECK });

exports.solveDoubt = callableExplain(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to get your doubt explained.');
  const db = getFirestore();
  const uid = request.auth.uid;
  const question = clip(request.data?.question, 400);
  if (question.length < 8) throw new HttpsError('invalid-argument', 'Type the doubt in a few words — a topic, a formula, or "why does X happen?".');
  const context = {
    program: clip(request.data?.program, 120),
    subject: clip(request.data?.subject, 180),
  };

  const cacheRef = db.collection(EXPLAIN_CACHE).doc(doubtCacheId(question, context));
  const cached = await cacheRef.get();
  if (cached.exists) {
    await cacheRef.set({ hits: FieldValue.increment(1) }, { merge: true });
    return { ...cached.data(), cached: true };
  }

  await consumeDailyAllowance(db, uid, 'doubt', DOUBT_DAILY_LIMIT, Date.now());
  await reserveGlobalBudget(db, DOUBT_ESTIMATE_USD, Date.now());

  const result = await runChain(PROVIDER_CHAINS.doubt, {
    systemPrompt: DOUBT_SYSTEM_PROMPT,
    prompt: buildDoubtPrompt({ question, context }),
    maxOutputTokens: 1_800,
    normalize: normalizeDoubt,
  });

  const payload = {
    question,
    title: result.title,
    scenes: result.scenes,
    provider: result.provider,
    hits: 0,
    createdAtMs: Date.now(),
  };
  await cacheRef.set(payload, { merge: true });
  return { ...payload, cached: false };
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY], enforceAppCheck: ENFORCE_APP_CHECK });

// test/inspection seams (no behaviour)
exports._internals = {
  clip,
  clipList,
  sha256,
  reexplainCacheId,
  doubtCacheId,
  normalizeReexplain,
  normalizeDoubt,
  buildReexplainPrompt,
  buildDoubtPrompt,
  REEXPLAIN_MODES,
  REEXPLAIN_DAILY_LIMIT,
  DOUBT_DAILY_LIMIT,
  DOUBT_KINDS,
};
