// functions/providers/index.js
//
// One entry point for the storyboard factory. Both providers share the same
// prompt and the same strict seven-scene normalizer in ../logic.js, so the
// internal review gate is identical regardless of which API key is configured.

const { createAnimatedStoryboard } = require('./gemini');
const { createGroqStoryboard } = require('./groq');
const { DEFAULT_MODELS } = require('./models');

function createStoryboard(input, options = {}) {
  const provider = options.provider === 'groq' ? 'groq' : 'gemini';
  const model = options.model || DEFAULT_MODELS[provider];
  return provider === 'groq'
    ? createGroqStoryboard(input, { ...options, model })
    : createAnimatedStoryboard(input, { ...options, model });
}

module.exports = { createStoryboard };
