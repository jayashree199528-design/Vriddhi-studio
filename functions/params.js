// functions/params.js
//
// Secret params are registered by name across the whole codebase, so they are
// declared once here and imported by every entry point (index.js, agent.js).
// The values live in Firebase Secret Manager — never in this repo.

const { defineSecret } = require('firebase-functions/params');

const GEMINI_API_KEY = defineSecret('GEMINI_API_KEY');
const GROQ_API_KEY = defineSecret('GROQ_API_KEY');
const DEEPSEEK_API_KEY = defineSecret('DEEPSEEK_API_KEY');
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');

module.exports = { GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY };
