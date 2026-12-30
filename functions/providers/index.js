// functions/providers/index.js
//
// One entry point for the storyboard factory. Both providers share the same
// prompt and the same strict seven-scene normalizer in ../logic.js, so the
// internal review gate is identical regardless of which API key is configured.

const { createAnimatedStoryboard } = require('./gemini');
const { createGroqStoryboard } = require('./groq');
const { createDeepseekStoryboard } = require('./deepseek');
const { createOpenaiStoryboard } = require('./openai');
const { DEFAULT_MODELS } = require('./models');

const STORYBOARD_CREATORS = {
  gemini: createAnimatedStoryboard,
  groq: createGroqStoryboard,
  deepseek: createDeepseekStoryboard,
  openai: createOpenaiStoryboard,
};

function createStoryboard(input, options = {}) {
  const provider = STORYBOARD_CREATORS[options.provider] ? options.provider : 'gemini';
  const model = options.model || DEFAULT_MODELS[provider];
  return STORYBOARD_CREATORS[provider](input, { ...options, model });
}

module.exports = { createStoryboard };
