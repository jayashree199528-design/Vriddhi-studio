// functions/providers/groq.js
//
// Optional low-cost storyboard provider using Groq's OpenAI-compatible chat
// endpoint. Uses the exact same prompt, JSON parsing and seven-scene schema
// validation as the Gemini provider, so a model switch cannot weaken the
// content-safety boundary. Never returns model-generated HTML or SVG to a
// learner: normalizeStoryboard reduces the output to plain fields.

const { buildUserPrompt, normalizeStoryboard, parseJsonObject } = require('../logic');
const { DEFAULT_MODELS } = require('./models');

const DEFAULT_MODEL = DEFAULT_MODELS.groq;
const SYSTEM_PROMPT = 'You are an experienced educational explainer and visual storyboard artist. Make accurate ideas easier to understand, and return only the requested structured JSON.';

/**
 * One structured JSON completion against Groq's OpenAI-compatible endpoint.
 * Shared by the storyboard provider and the internal agent.
 */
async function requestGroqJson({
  apiKey,
  model = DEFAULT_MODEL,
  systemPrompt = SYSTEM_PROMPT,
  prompt,
  maxOutputTokens = 6_000,
  temperature = 0.35,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) throw new Error('Groq API key is not configured.');
  if (typeof fetchImpl !== 'function') throw new Error('This runtime does not support outbound fetch.');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A prompt is required.');

  const safeModel = /^[a-zA-Z0-9._/-]{1,100}$/.test(model) ? model : DEFAULT_MODEL;
  let response;
  try {
    response = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: safeModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_object' },
        temperature,
        max_tokens: maxOutputTokens,
      }),
      signal: AbortSignal.timeout(100_000),
    });
  } catch (error) {
    const wrapped = new Error('Could not reach the Groq explanation service.');
    wrapped.cause = error;
    wrapped.providerCode = 'network';
    throw wrapped;
  }

  if (!response.ok) {
    const error = new Error(`Groq returned HTTP ${response.status}.`);
    error.status = response.status;
    error.providerCode = response.status === 429 ? 'rate-limit' : 'provider';
    throw error;
  }

  const envelope = await response.json();
  const responseText = envelope?.choices?.[0]?.message?.content;
  return parseJsonObject(typeof responseText === 'string' ? responseText.trim() : '');
}

async function createGroqStoryboard(input, {
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const parsed = await requestGroqJson({
    apiKey,
    model,
    fetchImpl,
    prompt: buildUserPrompt(input),
  });
  return normalizeStoryboard(parsed, input);
}

module.exports = { DEFAULT_MODEL, createGroqStoryboard, requestGroqJson };
