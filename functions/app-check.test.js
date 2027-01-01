// functions/app-check.test.js
// App Check is wired on the three anonymous browse endpoints only, behind one
// flag that stays false until the reCAPTCHA key is live. Learner, owner and
// payment endpoints must never be gated by it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'b2c.js'), 'utf8');

// The option block that follows an exports.<name> = callable(...) definition.
function optionsOf(name) {
  const start = source.indexOf(`exports.${name} = callable(`);
  assert.ok(start >= 0, `${name} is defined`);
  const end = source.indexOf('\n});', start);
  const next = source.indexOf('\nexports.', start + 1);
  const bound = end >= 0 && (next < 0 || end < next) ? end : next;
  return source.slice(start, bound + 1);
}

test('the enforcement flag exists and starts off', () => {
  assert.match(source, /^const ENFORCE_APP_CHECK = false;$/m);
});

test('the three anonymous browse endpoints read the App Check flag', () => {
  for (const name of ['listCatalog', 'getLessonPreview', 'getCatalogIndex']) {
    assert.match(optionsOf(name), /enforceAppCheck: ENFORCE_APP_CHECK/, `${name} is gated`);
  }
});

test('learner, owner and payment endpoints are not gated by App Check here', () => {
  for (const name of ['getLesson', 'createPlanOrder', 'confirmCheckoutPayment', 'submitPracticeAttempt']) {
    assert.doesNotMatch(optionsOf(name), /enforceAppCheck/, `${name} must not change`);
  }
});
