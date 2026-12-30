// functions/providers/groq.test.js
//
// The Groq provider must behave exactly like the Gemini one from the caller's
// point of view: same seven-scene schema, same prompt contract, same
// sanitisation. Tests use an injected fetch, never the network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENE_ORDER } = require('../logic');
const { createGroqStoryboard, DEFAULT_MODEL } = require('./groq');
const {
  DEFAULT_MODELS,
  TEXT_PRESETS,
  estimateStoryboardCostUsd,
  resolveModel,
} = require('./models');

const validInput = {
  program: 'B.Com',
  branch: '',
  subject: 'Microeconomics',
  module: 'Unit 1',
  topic: 'Price elasticity of demand',
  source: 'Demand falls as price rises. Elasticity measures how strongly quantity responds to a price change.',
};

function makeScene(kind) {
  return {
    kind,
    kicker: `${kind.toUpperCase()} IDEA`,
    title: `A clear ${kind} idea`,
    explanation: `A plain-language explanation of ${kind}.`,
    narration: `Let's make ${kind} easy to understand.`,
    steps: kind === 'steps' ? ['Notice the price', 'Watch quantity', 'Compare the response'] : [],
    visualLabels: ['Price', 'Quantity', 'Demand curve'],
    durationSeconds: 6,
    reviewNote: 'Check this explanation against the course text.',
  };
}

function makeStoryboard() {
  return {
    title: validInput.topic,
    subtitle: 'A short animated explanation',
    scenes: SCENE_ORDER.map(makeScene),
  };
}

test('groq provider posts an OpenAI-compatible request and returns a validated storyboard', async () => {
  const expected = makeStoryboard();
  let observedUrl = '';
  let observedRequest = {};
  const storyboard = await createGroqStoryboard(validInput, {
    apiKey: 'gsk-test-secret-never-logged',
    fetchImpl: async (url, request) => {
      observedUrl = url;
      observedRequest = request;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(expected) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  assert.equal(observedUrl, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(observedRequest.headers.authorization, 'Bearer gsk-test-secret-never-logged');
  const body = JSON.parse(observedRequest.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.response_format.type, 'json_object');
  assert.match(body.messages[1].content, /Price elasticity of demand/);
  // Scenes must come back in the fixed pedagogical order, not the model's order.
  assert.deepEqual(storyboard.scenes.map((scene) => scene.kind), SCENE_ORDER);
  assert.equal(storyboard.scenes.length, 7);
});

test('groq provider returns bounded plain data even from a hostile model response', async () => {
  const hostile = makeStoryboard();
  hostile.scenes[0].explanation = '<script>alert(1)</script>Solid explanation.';
  hostile.scenes[0].visualLabels = ['<img src=x>', 'Price'];
  hostile.scenes[1].steps = ['ok', 'a', 'b', 'c', 'd', 'e', 'f'];
  const storyboard = await createGroqStoryboard(validInput, {
    apiKey: 'gsk-test',
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(hostile) } }],
    }), { status: 200 }),
  });
  // The provider returns plain data only; markup is neutralised at render time
  // (canvas fillText + esc()) per the repo's no-model-HTML rule. What the
  // provider must guarantee is bounds and field types, which the renderer and
  // reviewers rely on.
  assert.equal(storyboard.scenes.length, 7);
  assert.ok(storyboard.scenes[0].explanation.length <= 850, 'explanations are length-bounded');
  assert.ok(Array.isArray(storyboard.scenes[0].visualLabels) && storyboard.scenes[0].visualLabels.length <= 4);
  assert.ok(storyboard.scenes[1].steps.length <= 5, 'steps are capped at five');
  assert.ok(storyboard.scenes.every((scene) => typeof scene.title === 'string' && typeof scene.narration === 'string'));
});

test('groq provider maps provider failures to safe error categories', async () => {
  await assert.rejects(
    () => createGroqStoryboard(validInput, {
      apiKey: 'gsk-test',
      fetchImpl: async () => new Response('{"error":"quota"}', { status: 429 }),
    }),
    (error) => error.providerCode === 'rate-limit' && error.status === 429,
  );
  await assert.rejects(
    () => createGroqStoryboard(validInput, { apiKey: '' }),
    (error) => /not configured/.test(error.message),
  );
});

test('model presets carry explicit checked rates and resolve for cost math', () => {
  for (const [name, preset] of Object.entries(TEXT_PRESETS)) {
    assert.equal(name, preset.id, 'preset key must match the model id');
    assert.ok(preset.inputPerMillionUsd > 0 && preset.outputPerMillionUsd > 0);
    assert.ok(preset.note.length > 10, 'each preset documents its trade-off');
  }
  assert.equal(resolveModel('openai/gpt-oss-120b', 'groq').provider, 'groq');
  assert.equal(resolveModel('openai/gpt-oss-120b', 'gemini'), null, 'a Groq model cannot serve a Gemini request');
  assert.equal(resolveModel('not-a-model'), null);
});

test('cost estimator prices a typical storyboard inside the documented band', () => {
  const flash = estimateStoryboardCostUsd('gemini-2.5-flash');
  const flashLite = estimateStoryboardCostUsd('gemini-2.5-flash-lite');
  const oss120 = estimateStoryboardCostUsd('openai/gpt-oss-120b');
  // Documented band for one storyboard: roughly $0.01–$0.05.
  assert.ok(flash > 0 && flash < 0.05, `gemini-2.5-flash estimate ${flash} must stay under $0.05`);
  assert.ok(flashLite < flash, 'flash-lite must cost less than flash');
  assert.ok(oss120 > 0 && oss120 < flash, 'gpt-oss-120b must undercut gemini-2.5-flash');
  // Doubling output tokens adds exactly the extra output-token share.
  const doubled = estimateStoryboardCostUsd('gemini-2.5-flash-lite', { outputTokens: 6_000 });
  const base = estimateStoryboardCostUsd('gemini-2.5-flash-lite');
  const expected = base + (3_000 * 0.40) / 1_000_000;
  assert.ok(Math.abs(doubled - expected) < 1e-12);
  assert.equal(DEFAULT_MODELS.gemini, 'gemini-2.5-flash');
  assert.equal(DEFAULT_MODELS.groq, 'openai/gpt-oss-20b');
});
