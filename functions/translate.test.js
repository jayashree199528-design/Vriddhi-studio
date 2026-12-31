const assert = require('node:assert/strict');
const test = require('node:test');
const {
  LANGUAGES,
  LANG_CODES,
  TRANSLATE_DAILY_LIMIT,
  TRANSLATE_SYSTEM_PROMPT,
  sourceFingerprint,
  translationDocId,
  normalizeTranslation,
  buildTranslatePrompt,
} = require('./translate-logic.js');

test('the five launch languages are wired with native labels and voices', () => {
  assert.deepEqual([...LANG_CODES].sort(), ['hi', 'kn', 'ml', 'ta', 'te']);
  for (const code of LANG_CODES) {
    assert.ok(LANGUAGES[code].name, `${code} needs an English name`);
    assert.ok(LANGUAGES[code].native, `${code} needs a native label`);
    assert.match(LANGUAGES[code].bcp47, new RegExp(`^${code}-IN$`), `${code} needs an Indian BCP-47 tag`);
  }
});

test('the source fingerprint changes when any scene text changes', () => {
  const entry = (body) => ({ scenes: [{ title: 'T', body, narration: 'N', steps: ['s1'] }] });
  const a = sourceFingerprint(entry('one'));
  const b = sourceFingerprint(entry('two'));
  const a2 = sourceFingerprint(entry('one'));
  assert.equal(a, a2, 'same content, same hash — cache hits stay hits');
  assert.notEqual(a, b, 'a content edit must invalidate the cached translation');
  const withSteps = sourceFingerprint({ scenes: [{ title: 'T', body: 'one', narration: 'N', steps: ['s1', 's2'] }] });
  assert.notEqual(a, withSteps, 'a steps edit must invalidate too');
});

test('the cache doc id is per lesson and language', () => {
  assert.equal(translationDocId('cse-bcse104-m3-t4', 'kn'), 'cse-bcse104-m3-t4_kn');
  assert.equal(translationDocId('x', 'HI'), 'x_HI', 'the id is literal; the callable lowercases input');
});

test('normalizeTranslation validates shape and clips length', () => {
  const parsed = { scenes: [
    { title: 'ಶೀರ್ಷಿಕೆ', body: 'ದೇಹ', narration: 'ವಿವರಣೆ', steps: ['ಹಂತ'] },
    { title: '', body: 'स्पष्टीकरण', narration: '', steps: [] },
  ] };
  const result = normalizeTranslation(parsed, 2);
  assert.equal(result.scenes.length, 2);
  assert.equal(result.scenes[0].narration, 'ವಿವರಣೆ');
  assert.equal(result.scenes[1].title, '', 'missing title stays empty; client falls back to English');
  assert.equal(result.scenes[1].narration, 'स्पष्टीकरण', 'empty narration falls back to the body');
  assert.throws(() => normalizeTranslation({ scenes: [{ body: 'x' }] }, 2), /expected 2/);
  assert.throws(() => normalizeTranslation({ scenes: [{ body: '' }, { body: 'y' }] }, 2), /empty/);
});

test('normalizeTranslation strips angle brackets that could smuggle markup', () => {
  const result = normalizeTranslation({ scenes: [{ body: 'safe <script>alert(1)</script> text' }] }, 1);
  assert.ok(!result.scenes[0].body.includes('<script>'));
});

test('the prompt names the target language and carries every scene', () => {
  const scenes = [
    { title: 'Loops', body: 'A loop repeats.', narration: 'Let us begin.', steps: ['check', 'run'] },
    { title: 'Arrays', body: 'An array holds many values.', narration: 'Index from zero.', steps: [] },
  ];
  const prompt = buildTranslatePrompt({ lang: 'kn', scenes });
  assert.match(prompt, /Kannada/);
  assert.match(prompt, /ಕನ್ನಡ/);
  assert.match(prompt, /A loop repeats\./);
  assert.match(prompt, /Index from zero\./);
});

test('the system prompt keeps code and formulas in Latin script', () => {
  assert.match(TRANSLATE_SYSTEM_PROMPT, /printf/);
  assert.match(TRANSLATE_SYSTEM_PROMPT, /Do NOT add/);
  assert.match(TRANSLATE_SYSTEM_PROMPT, / SAME order/);
});

test('the daily cap is generous because the cache is shared', () => {
  assert.ok(TRANSLATE_DAILY_LIMIT >= 20, 'a real student translates well under this; the cap only tires abuse');
});
