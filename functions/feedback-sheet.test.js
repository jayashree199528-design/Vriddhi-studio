// functions/feedback-sheet.test.js
// Lesson feedback reaches the Google Sheet only through the server. The sheet
// address and token are secrets, and the callable is gated to signed-in learners.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'b2c.js'), 'utf8');

test('the sheet address and token are secrets, not client config', () => {
  assert.match(source, /defineSecret\('FEEDBACK_SHEET_URL'\)/);
  assert.match(source, /defineSecret\('FEEDBACK_SHEET_TOKEN'\)/);
  assert.match(source, /secrets: \[FEEDBACK_SHEET_URL, FEEDBACK_SHEET_TOKEN\]/);
});

test('the feedback callable requires a signed-in learner and a published lesson', () => {
  const start = source.indexOf('exports.submitLessonFeedback = callable(');
  assert.ok(start >= 0);
  const body = source.slice(start, source.indexOf('\n}, { secrets', start));
  assert.match(body, /requireLearner\(request\)/);
  assert.match(body, /status !== 'published'/);
  assert.match(body, /\.create\(|\.set\(/);
});

test('a learner can send one rating per lesson', () => {
  const start = source.indexOf('exports.submitLessonFeedback = callable(');
  const body = source.slice(start, source.indexOf('\n}, { secrets', start));
  assert.match(body, /ref\.get\(\)\)\.exists\) return \{ ok: true, duplicate: true \}/);
});

test('the sheet row carries no name or email', () => {
  const start = source.indexOf('async function appendFeedbackRow');
  const row = source.slice(source.indexOf('appendFeedbackRow(url, token, ['), source.indexOf('console.error', start));
  assert.doesNotMatch(row, /auth\.(uid|token)|email/);
});

test('the feedback callable is exported from the deployed entry point', () => {
  // Defined in b2c.js but not exported from index.js means Firebase never deploys it.
  const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.match(index, /exports\.submitLessonFeedback\s*=\s*b2c\.submitLessonFeedback/);
});
