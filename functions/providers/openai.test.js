// functions/providers/openai.test.js
//
// The OpenAI fallback must behave exactly like the Gemini, Groq and DeepSeek
// providers from the caller's point of view. No network in tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENE_ORDER } = require('../logic');
const { createOpenaiStoryboard, DEFAULT_MODEL, requestOpenaiJson } = require('./openai');
const { DEFAULT_MODELS, TEXT_PRESETS, resolveModel } = require('./models');

const validInput = {
  program: 'B.E. / B.Tech',
  branch: 'CSE',
  subject: 'Problem Solving through C Programming',
  module: 'Module 4',
  topic: 'Pointers Fundamentals',
  source: 'A pointer stores the address of a variable. & takes an address; * follows one.',
};

function makeScene(kind) {
  return {
    kind,
    kicker: `${kind.toUpperCase()} IDEA`,
    title: `A clear ${kind} idea`,
    explanation: `A plain-language explanation of ${kind}.`,
    narration: `Let's make ${kind} easy to understand.`,
    steps: kind === 'steps' ? ['Declare the pointer', 'Point it', 'Read through it'] : [],
    visualLabels: ['Address', 'Value', 'Pointer'],
    durationSeconds: 6,
    reviewNote: 'Check against the course text.',
  };
}

test('openai posts a chat-completions request and returns a validated storyboard', async () => {
  let observedUrl = '';
  let observedRequest = {};
  const storyboard = await createOpenaiStoryboard(validInput, {
    apiKey: 'sk-openai-test-never-logged',
    fetchImpl: async (url, request) => {
      observedUrl = url;
      observedRequest = request;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          title: validInput.topic,
          subtitle: 'A short animated explanation',
          scenes: SCENE_ORDER.map(makeScene),
        }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  assert.equal(observedUrl, 'https://api.openai.com/v1/chat/completions');
  assert.equal(observedRequest.headers.authorization, 'Bearer sk-openai-test-never-logged');
  const body = JSON.parse(observedRequest.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.response_format.type, 'json_object');
  assert.match(body.messages[1].content, /Pointers Fundamentals/);
  assert.deepEqual(storyboard.scenes.map((scene) => scene.kind), SCENE_ORDER);
  assert.equal(storyboard.scenes.length, 7);
});

test('openai maps provider failures to safe error categories', async () => {
  await assert.rejects(
    () => requestOpenaiJson({
      apiKey: 'sk-test',
      prompt: 'Write a JSON object.',
      fetchImpl: async () => new Response('{"error":"quota"}', { status: 429 }),
    }),
    (error) => error.providerCode === 'rate-limit' && error.status === 429,
  );
  await assert.rejects(
    () => requestOpenaiJson({ apiKey: '', prompt: 'x' }),
    (error) => /not configured/.test(error.message),
  );
});

test('openai preset exists, is documented as a ceiling, and joins the default models', () => {
  const preset = TEXT_PRESETS['gpt-4o-mini'];
  assert.ok(preset, 'gpt-4o-mini preset must exist');
  assert.equal(preset.provider, 'openai');
  assert.ok(preset.inputPerMillionUsd > 0 && preset.outputPerMillionUsd > 0);
  assert.match(preset.note, /[Vv]erify|[Cc]eiling/, 'the preset must say its rates are unverified');
  assert.equal(resolveModel('gpt-4o-mini', 'openai').provider, 'openai');
  assert.equal(resolveModel('gpt-4o-mini', 'deepseek'), null, 'an OpenAI model cannot serve a DeepSeek request');
  assert.equal(DEFAULT_MODELS.openai, 'gpt-4o-mini');
});
