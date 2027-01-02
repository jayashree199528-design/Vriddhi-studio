// functions/app-check.test.js
// App Check is wired to the anonymous browse endpoints and the student AI
// callables through one shared flag that stays false until the reCAPTCHA key is
// live. Learner, owner and payment endpoints must never be gated by it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ENFORCE_APP_CHECK } = require('./app-check');

// The option block that follows an `exports.<name> = callable(...)` definition,
// which is where `enforceAppCheck` has to appear.
function optionsOf(source, name) {
  const start = source.indexOf(`exports.${name} = callable`);
  assert.ok(start >= 0, `${name} is defined`);
  const next = source.indexOf('\nexports.', start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

test('the shared enforcement flag exists and starts off', () => {
  assert.equal(ENFORCE_APP_CHECK, false);
  assert.match(fs.readFileSync(path.join(__dirname, 'app-check.js'), 'utf8'), /^const ENFORCE_APP_CHECK = false;$/m);
});

test('the three anonymous browse endpoints read the shared flag', () => {
  const source = fs.readFileSync(path.join(__dirname, 'b2c.js'), 'utf8');
  for (const name of ['listCatalog', 'getLessonPreview', 'getCatalogIndex']) {
    assert.match(optionsOf(source, name), /enforceAppCheck: ENFORCE_APP_CHECK/, `${name} is gated`);
  }
});

test('student AI callables read the same flag so flipping it protects the shared AI budget', () => {
  const explain = fs.readFileSync(path.join(__dirname, 'explain.js'), 'utf8');
  const translate = fs.readFileSync(path.join(__dirname, 'translate.js'), 'utf8');
  for (const name of ['reexplainScene', 'solveDoubt']) {
    assert.match(optionsOf(explain, name), /enforceAppCheck: ENFORCE_APP_CHECK/, `${name} is gated`);
  }
  assert.match(translate, /enforceAppCheck: ENFORCE_APP_CHECK/);
});

test('learner, owner and payment endpoints are not gated by App Check here', () => {
  const source = fs.readFileSync(path.join(__dirname, 'b2c.js'), 'utf8');
  for (const name of ['getLesson', 'createPlanOrder', 'confirmCheckoutPayment', 'submitPracticeAttempt']) {
    assert.doesNotMatch(optionsOf(source, name), /enforceAppCheck/, `${name} must not change`);
  }
});
