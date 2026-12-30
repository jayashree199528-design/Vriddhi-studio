// functions/providers/deepseek.test.js
//
// The DeepSeek fallback must behave exactly like the Gemini and Groq providers
// from the caller's point of view: same seven-scene schema, same OpenAI-
// compatible JSON mode, same safe error categories. No network in tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENE_ORDER } = require('../logic');
const { createDeepseekStoryboard, DEFAULT_MODEL, requestDeepseekJson } = require('./deepseek');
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

test('deepseek posts an OpenAI-compatible request and returns a validated storyboard', async () => {
  let observedUrl = '';
  let observedRequest = {};
  const storyboard = await createDeepseekStoryboard(validInput, {
    apiKey: 'sk-test-secret-never-logged',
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

  assert.equal(observedUrl, 'https://api.deepseek.com/chat/completions');
  assert.equal(observedRequest.headers.authorization, 'Bearer sk-test-secret-never-logged');
  const body = JSON.parse(observedRequest.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.response_format.type, 'json_object');
  assert.match(body.messages[1].content, /Pointers Fundamentals/);
  assert.deepEqual(storyboard.scenes.map((scene) => scene.kind), SCENE_ORDER);
  assert.equal(storyboard.scenes.length, 7);
});

test('deepseek maps provider failures to safe error categories', async () => {
  await assert.rejects(
    () => requestDeepseekJson({
      apiKey: 'sk-test',
      prompt: 'Write a JSON object.',
      fetchImpl: async () => new Response('{"error":"quota"}', { status: 429 }),
    }),
    (error) => error.providerCode === 'rate-limit' && error.status === 429,
  );
  await assert.rejects(
    () => requestDeepseekJson({ apiKey: '', prompt: 'x' }),
    (error) => /not configured/.test(error.message),
  );
});

test('deepseek preset exists, is documented as a ceiling, and joins the default models', () => {
  const preset = TEXT_PRESETS['deepseek-chat'];
  assert.ok(preset, 'deepseek-chat preset must exist');
  assert.equal(preset.provider, 'deepseek');
  assert.ok(preset.inputPerMillionUsd > 0 && preset.outputPerMillionUsd > 0);
  assert.match(preset.note, /[Vv]erify|[Cc]eiling/, 'the preset must say its rates are unverified');
  assert.equal(resolveModel('deepseek-chat', 'deepseek').provider, 'deepseek');
  assert.equal(resolveModel('deepseek-chat', 'groq'), null, 'a DeepSeek model cannot serve a Groq request');
  assert.equal(DEFAULT_MODELS.deepseek, 'deepseek-chat');
});
