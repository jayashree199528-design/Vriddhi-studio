// functions/module-load.test.js
//
// A smoke test that the whole functions bundle can be required.
//
// This exists because a real bug reached the commit: the Razorpay secret
// declarations sat below the callable that referenced them in its `secrets:`
// option. Node evaluates that option while the module loads, so the module
// threw a temporal-dead-zone ReferenceError — and every callable in the bundle
// would have failed to deploy, not just the payment one.
//
// `node --check` cannot catch it (it is a runtime ordering error), so the guard
// has to be an actual require.

const test = require('node:test');
const assert = require('node:assert/strict');

test('the functions entry point loads without a temporal-dead-zone error', () => {
  // index.js wires every callable, so requiring it exercises the same module
  // graph the deployer builds.
  assert.doesNotThrow(() => {
    require('./index.js');
  });
});

test('the B2C module exposes every callable the storefront calls', () => {
  const b2c = require('./b2c.js');
  const expected = [
    'listCatalog',
    'getLessonPreview',
    'getLesson',
    'getMyEntitlement',
    'createPlanOrder',
    'confirmCheckoutPayment',
    'razorpayWebhook',
    'createAccessCodes',
    'redeemAccessCode',
    'refundOrder',
    'billingStatus',
    'requestLesson',
    'listLessonRequests',
    'setLessonRequestStatus',
    'publishLessonToCatalog',
    'unpublishLesson',
    'restoreLesson',
    'getCatalogCoverage',
    'getCatalogIndex',
    'getCatalogLessons',
    'getLessonPractice',
    'submitPracticeAttempt',
    'getRevisionQueue',
    'generatePracticeBank',
    'getMyProgress',
    'setPlanOverrides',
    'listLearnerProfiles',
    'ensureMyLead',
    'importExistingLeads',
    'getMyProfile',
  ];
  for (const name of expected) {
    assert.ok(b2c[name], `${name} must be exported`);
  }
});

test('index.js re-exports the full B2C surface', () => {
  const index = require('./index.js');
  for (const name of ['getLesson', 'getLessonPractice', 'submitPracticeAttempt', 'getRevisionQueue', 'confirmCheckoutPayment']) {
    assert.ok(index[name], `index.js must export ${name}`);
  }
});
