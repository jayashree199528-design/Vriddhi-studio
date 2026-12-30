// functions/providers/models.js
//
// Model presets for the *internal* storyboard factory. Learners never call a
// model: one reviewed storyboard is generated once and served to every student,
// so these rates are amortised across hundreds of views.
//
// Rates are USD per 1M tokens, checked December 2026 against provider pricing
// pages. They are used for cost estimates and capacity planning, never for
// billing a customer. Re-check quarterly; providers change prices.

const TEXT_PRESETS = {
  'gemini-2.5-flash-lite': {
    provider: 'gemini',
    id: 'gemini-2.5-flash-lite',
    inputPerMillionUsd: 0.10,
    outputPerMillionUsd: 0.40,
    note: 'Cheapest Gemini option; good for structured JSON drafts.',
  },
  'gemini-2.5-flash': {
    provider: 'gemini',
    id: 'gemini-2.5-flash',
    inputPerMillionUsd: 0.30,
    outputPerMillionUsd: 2.50,
    note: 'Quality default for formula- and worked-example-heavy lessons.',
  },
  'openai/gpt-oss-20b': {
    provider: 'groq',
    id: 'openai/gpt-oss-20b',
    inputPerMillionUsd: 0.075,
    outputPerMillionUsd: 0.30,
    note: 'Lowest-cost Groq model; suitable for simple drafting, needs review.',
  },
  'openai/gpt-oss-120b': {
    provider: 'groq',
    id: 'openai/gpt-oss-120b',
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.60,
    note: 'Stronger Groq model with automatic prompt caching.',
  },
  'gpt-4o-mini': {
    provider: 'openai',
    id: 'gpt-4o-mini',
    // Conservative CEILING, not a verified price: this preset feeds the daily
    // budget cap, and a cap must overestimate. Verify at platform.openai.com.
    inputPerMillionUsd: 0.60,
    outputPerMillionUsd: 2.40,
    note: 'Ceiling rates for the fourth fallback; the format OpenAI-compatible providers copy, verify live price.',
  },
  'deepseek-chat': {
    provider: 'deepseek',
    id: 'deepseek-chat',
    // Deliberately a CONSERVATIVE CEILING, not a verified price: this preset
    // feeds the daily budget cap, and a cap must overestimate. Verify against
    // api-docs.deepseek.com before drawing any cost conclusions.
    inputPerMillionUsd: 1.00,
    outputPerMillionUsd: 2.00,
    note: 'Ceiling rates for the third fallback; OpenAI-compatible, verify live price.',
  },
};

const DEFAULT_MODELS = {
  gemini: 'gemini-2.5-flash',
  groq: 'openai/gpt-oss-20b',
  deepseek: 'deepseek-chat',
  openai: 'gpt-4o-mini',
};

// Measured shape of a 24k-character source brief + 7-scene storyboard.
// Both are deliberately conservative ceilings, not observed averages.
const TYPICAL_INPUT_TOKENS = 7_500;
const TYPICAL_OUTPUT_TOKENS = 3_000;

function resolveModel(model, provider) {
  const preset = TEXT_PRESETS[model];
  if (!preset) return null;
  if (provider && preset.provider !== provider) return null;
  return preset;
}

function estimateStoryboardCostUsd(model, {
  inputTokens = TYPICAL_INPUT_TOKENS,
  outputTokens = TYPICAL_OUTPUT_TOKENS,
} = {}) {
  const preset = resolveModel(model);
  if (!preset) return null;
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  return (input * preset.inputPerMillionUsd + output * preset.outputPerMillionUsd) / 1_000_000;
}

module.exports = {
  DEFAULT_MODELS,
  TEXT_PRESETS,
  TYPICAL_INPUT_TOKENS,
  TYPICAL_OUTPUT_TOKENS,
  estimateStoryboardCostUsd,
  resolveModel,
};
