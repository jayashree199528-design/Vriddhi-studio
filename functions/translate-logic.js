// functions/translate-logic.js
//
// Pure helpers for the student-facing lesson translation callable (translate.js).
// Everything here is deterministic and unit-testable without Firestore or a
// provider: language table, cache identity, prompt building, response
// validation. The callable wraps these with the same guardrails as explain.js.

const crypto = require('node:crypto');

// The five launch languages (owner request). Keys are the wire codes the
// client stores; bcp47 drives browser speechSynthesis voice matching.
const LANGUAGES = {
  kn: { name: 'Kannada', native: 'ಕನ್ನಡ', bcp47: 'kn-IN' },
  hi: { name: 'Hindi', native: 'हिन्दी', bcp47: 'hi-IN' },
  ta: { name: 'Tamil', native: 'தமிழ்', bcp47: 'ta-IN' },
  te: { name: 'Telugu', native: 'తెలుగు', bcp47: 'te-IN' },
  ml: { name: 'Malayalam', native: 'മലയാളം', bcp47: 'ml-IN' },
};

const LANG_CODES = Object.keys(LANGUAGES);

// Translation is the cheapest AI job in the product (a cached lesson-language
// costs ₹0 for every later learner), so the per-learner cap is generous — it
// exists to make scripted abuse boring, not to ration a real student.
const TRANSLATE_DAILY_LIMIT = 40;
const TRANSLATE_ESTIMATE_USD = 0.002;

const TRANSLATE_SYSTEM_PROMPT = [
  'You translate an already-approved Indian college lesson, scene by scene, for learners who study better in their own language.',
  'Translate INTO the exact target language named in the request. Keep the teacher tone: address the learner as "you", keep sentences varied so the narration breathes.',
  'HARD RULES:',
  '- Do NOT add, drop or invent facts. This is a translation of verified material, not a rewrite.',
  '- Keep numbers, units, formulas and code identifiers (printf, scanf, int, for, %d, a[i]) exactly as written, in Latin script.',
  '- Keep each field close to the source length (within about one third). No HTML, markdown, transliteration guides or notes.',
  '- In narration, end sentences the natural way for the target language (Hindi uses ।).',
  'Return ONLY one JSON object: {"scenes": [ ...one object per source scene, in the SAME order... ]} where each object is {"title": string, "body": string, "narration": string, "steps": string[]}. steps translates the source steps; when the source has none, return [].',
].join('\n');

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

/**
 * Fingerprint of the exact English source a translation was made from. A
 * lesson edit changes the hash, which invalidates every cached language at
 * once — stale translations can never resurface after a content fix.
 */
function sourceFingerprint(entry) {
  const scenes = Array.isArray(entry?.scenes) ? entry.scenes : [];
  return sha256(JSON.stringify(scenes.map((scene) => ({
    title: scene.title || '',
    body: scene.body || '',
    narration: scene.narration || '',
    steps: Array.isArray(scene.steps) ? scene.steps : [],
  }))));
}

function translationDocId(lessonId, lang) {
  return `${String(lessonId).slice(0, 128)}_${String(lang).slice(0, 8)}`;
}

/** Validate the model's scene-by-scene translation; throws on junk. */
function normalizeTranslation(parsed, sceneCount) {
  const scenes = Array.isArray(parsed?.scenes) ? parsed.scenes : [];
  if (scenes.length !== sceneCount) {
    throw new Error(`expected ${sceneCount} translated scenes, got ${scenes.length}`);
  }
  const normalized = scenes.map((scene, index) => {
    const body = clip(scene?.body, 700);
    if (!body) throw new Error(`translated scene ${index + 1} came back empty`);
    return {
      title: clip(scene?.title, 90) || '',
      body,
      narration: clip(scene?.narration, 800) || body,
      steps: clipList(scene?.steps, 5, 160),
    };
  });
  return { scenes: normalized };
}

function buildTranslatePrompt({ lang, scenes }) {
  return [
    `Target language: ${LANGUAGES[lang].name} (${LANGUAGES[lang].native}). Translate every scene into it.`,
    'The approved English scenes (source of truth, translate ALL of them in order):',
    JSON.stringify({ scenes: scenes.map((scene) => ({
      title: scene.title || '',
      body: scene.body || '',
      narration: scene.narration || '',
      steps: Array.isArray(scene.steps) ? scene.steps : [],
    })) }),
  ].join('\n');
}

module.exports = {
  LANGUAGES,
  LANG_CODES,
  TRANSLATE_DAILY_LIMIT,
  TRANSLATE_ESTIMATE_USD,
  TRANSLATE_SYSTEM_PROMPT,
  clip,
  clipList,
  sha256,
  sourceFingerprint,
  translationDocId,
  normalizeTranslation,
  buildTranslatePrompt,
};
