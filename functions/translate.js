// functions/translate.js
//
// translateLesson — the whole approved lesson deck (all scenes) translated
// into one of the five launch languages (Kannada, Hindi, Tamil, Telugu,
// Malayalam), in ONE callable. The client swaps explanation text and speaks
// the translated narration through the browser's own voices.
//
// Guardrails (mirrors explain.js — the product promise stays intact):
//   - signed-in learners only, and only lessons their pass allows to WATCH
//   - cached per lesson + language by SOURCE HASH: one learner pays the AI
//     cost once, every learner after them gets it free, forever; a content
//     edit changes the hash and every cached language invalidates at once
//   - per-UID daily cap + the shared agentBudget USD ceiling
//   - the same provider fallback chain and junk-detection as the explainers
//   - read-only over the catalogue: never writes lesson content

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getApps, initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const {
  DAILY_BUDGET_USD,
  PROVIDER_CHAINS,
} = require('./agent-logic');
const { decideLessonAccess, resolveAccount } = require('./b2c-logic');
const { DEFAULT_MODELS } = require('./providers/models');
const { requestGeminiJson } = require('./providers/gemini');
const { requestGroqJson } = require('./providers/groq');
const { requestDeepseekJson } = require('./providers/deepseek');
const { requestOpenaiJson } = require('./providers/openai');
const { GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY } = require('./params');
const { ENFORCE_APP_CHECK } = require('./app-check');
const {
  LANGUAGES,
  LANG_CODES,
  TRANSLATE_DAILY_LIMIT,
  TRANSLATE_ESTIMATE_USD,
  TRANSLATE_SYSTEM_PROMPT,
  clip,
  sourceFingerprint,
  translationDocId,
  normalizeTranslation,
  buildTranslatePrompt,
} = require('./translate-logic');

if (!getApps().length) initializeApp();

const REGION = 'asia-south1';
const CATALOGUE = 'prepCatalog';
const ENTITLEMENTS = 'entitlements';
const EXPLAIN_USAGE = 'explainUsage';
const TRANSLATION_CACHE = 'lessonTranslations';
const AGENT_BUDGET = 'agentBudget';

function todayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

/** Count one use against the learner's daily cap (same doc as the explainers). */
async function consumeDailyAllowance(db, uid, field, limit, now) {
  const ref = db.collection(EXPLAIN_USAGE).doc(`${uid}_${todayKey(now)}`);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const used = Number(snapshot.data()?.[field]) || 0;
    if (used >= limit) {
      throw new HttpsError('resource-exhausted', `You have used today's translation allowance (${limit} lessons a day). It resets at midnight.`);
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
    throw new HttpsError('resource-exhausted', 'Translation is resting for today (daily budget reached). Try again tomorrow.');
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
  throw new HttpsError('unavailable', `Translation could not be reached right now. Please try again in a minute. (${errors.join('; ')})`);
}

/** Load a published lesson this learner may watch (whole deck, not one scene). */
async function loadWatchableLesson(db, uid, lessonId) {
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
    throw new HttpsError('permission-denied', 'Open the lesson first — translation works on lessons you can watch.');
  }
  const scenes = Array.isArray(entry.scenes) ? entry.scenes : [];
  if (!scenes.length) throw new HttpsError('failed-precondition', 'This lesson has no scenes to translate yet.');
  return { entry, scenes };
}

exports.translateLesson = onCall({
  region: REGION,
  timeoutSeconds: 120,
  memory: '512MiB',
  maxInstances: 4,
  secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY],
  enforceAppCheck: ENFORCE_APP_CHECK,
}, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to read this lesson in your language.');
  const db = getFirestore();
  const uid = request.auth.uid;
  const lessonId = typeof request.data?.lessonId === 'string' ? request.data.lessonId.trim().slice(0, 128) : '';
  const lang = typeof request.data?.lang === 'string' ? request.data.lang.trim().toLowerCase() : '';
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');
  if (!LANG_CODES.includes(lang)) {
    throw new HttpsError('invalid-argument', `Choose one of: ${LANG_CODES.join(', ')}.`);
  }

  const { entry, scenes } = await loadWatchableLesson(db, uid, lessonId);
  const sourceHash = sourceFingerprint(entry);

  const cacheRef = db.collection(TRANSLATION_CACHE).doc(translationDocId(lessonId, lang));
  const cached = await cacheRef.get();
  if (cached.exists && cached.data()?.sourceHash === sourceHash && Array.isArray(cached.data()?.scenes)) {
    await cacheRef.set({ hits: FieldValue.increment(1) }, { merge: true });
    return {
      lessonId,
      lang,
      sourceHash,
      scenes: cached.data().scenes,
      cached: true,
    };
  }

  await consumeDailyAllowance(db, uid, 'translate', TRANSLATE_DAILY_LIMIT, Date.now());
  await reserveGlobalBudget(db, TRANSLATE_ESTIMATE_USD, Date.now());

  const result = await runChain(PROVIDER_CHAINS.translate, {
    systemPrompt: TRANSLATE_SYSTEM_PROMPT,
    prompt: buildTranslatePrompt({ lang, scenes }),
    maxOutputTokens: 8_000,
    normalize: (parsed) => normalizeTranslation(parsed, scenes.length),
  });

  const payload = {
    lessonId,
    lang,
    sourceHash,
    scenes: result.scenes,
    provider: result.provider,
    hits: 0,
    createdAtMs: Date.now(),
  };
  await cacheRef.set(payload, { merge: true });
  return { lessonId, lang, sourceHash, scenes: result.scenes, cached: false };
});

// test/inspection seams (no behaviour)
exports._internals = {
  LANGUAGES,
  LANG_CODES,
  TRANSLATE_DAILY_LIMIT,
  TRANSLATE_ESTIMATE_USD,
  TRANSLATE_SYSTEM_PROMPT,
  sourceFingerprint,
  translationDocId,
  normalizeTranslation,
  buildTranslatePrompt,
  todayKey,
};
