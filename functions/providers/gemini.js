const { buildUserPrompt, normalizeStoryboard, parseJsonObject } = require('../logic');

const DEFAULT_MODEL = 'gemini-2.5-flash';

/**
 * One structured JSON completion against the Gemini API. Shared by the
 * storyboard provider and the internal agent so every caller gets the same
 * key handling, timeout and safe error categories.
 */
async function requestGeminiJson({
  apiKey,
  model = DEFAULT_MODEL,
  systemPrompt,
  prompt,
  maxOutputTokens = 6_000,
  temperature = 0.35,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) throw new Error('Gemini API key is not configured.');
  if (typeof fetchImpl !== 'function') throw new Error('This runtime does not support outbound fetch.');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A prompt is required.');

  const safeModel = /^[a-zA-Z0-9._-]{1,100}$/.test(model) ? model : DEFAULT_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent`;
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature,
          maxOutputTokens,
        },
      }),
      signal: AbortSignal.timeout(100_000),
    });
  } catch (error) {
    const wrapped = new Error('Could not reach the Gemini explanation service.');
    wrapped.cause = error;
    wrapped.providerCode = 'network';
    throw wrapped;
  }

  if (!response.ok) {
    const error = new Error(`Gemini returned HTTP ${response.status}.`);
    error.status = response.status;
    error.providerCode = response.status === 429 ? 'rate-limit' : 'provider';
    throw error;
  }

  const envelope = await response.json();
  const parts = envelope?.candidates?.[0]?.content?.parts;
  const responseText = Array.isArray(parts)
    ? parts.map(part => typeof part.text === 'string' ? part.text : '').join('').trim()
    : '';
  return parseJsonObject(responseText);
}

async function createAnimatedStoryboard(input, {
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const parsed = await requestGeminiJson({
    apiKey,
    model,
    fetchImpl,
    systemPrompt: 'You are an experienced educational explainer and visual storyboard artist. Make accurate ideas easier to understand, and return only the requested structured JSON.',
    prompt: buildUserPrompt(input),
  });
  return normalizeStoryboard(parsed, input);
}

module.exports = { DEFAULT_MODEL, createAnimatedStoryboard, requestGeminiJson };
