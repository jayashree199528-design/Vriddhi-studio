// test_portal.js
//
// Two pages, one test file: the owner console (admin.html + admin.js) and the
// learner account page (account.html + account.js).
//
// The pages are staff/client surfaces, so the tests focus on what a bug there
// would actually cost:
//   - untrusted text (a note, a subject, an email) reaching innerHTML unescaped,
//   - a plan sentence that lies about days remaining,
//   - a page that quietly stops calling the server-side gate,
//   - an admin page that is indexable, or wired with inline handlers.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;

function fakeElement(id) {
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    dataset: {},
    setAttribute() {},
    addEventListener() {},
    closest() { return null; },
  };
}

/** A document small enough to be obvious, large enough for these pages. */
function fakeDocument() {
  const nodes = new Map();
  const document = {
    readyState: 'loading',
    addEventListener() {},
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, fakeElement(id));
      return nodes.get(id);
    },
    querySelector() { return null; },
  };
  return { document, nodes };
}

function loadPage(scriptFile) {
  const { document, nodes } = fakeDocument();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    JSON,
    Math,
    Number,
    String,
    Object,
    Array,
    navigator: { clipboard: { writeText: async () => {} } },
    confirm: () => true,
  };
  sandbox.window = sandbox;
  sandbox.document = document;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, scriptFile), 'utf8'), sandbox, { filename: scriptFile });
  return { sandbox, nodes };
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ── owner console ───────────────────────────────────────────────────────────

test('the owner console formats money the way the storefront does', () => {
  const { sandbox } = loadPage('admin.js');
  const admin = sandbox.VriddhiAdmin;
  assert.equal(admin.formatPaise(19900), '₹199');
  assert.equal(admin.formatPaise(0), 'Free');
  assert.equal(admin.formatPaise(null), 'Free');
  assert.equal(admin.formatWhen(null), '—');
  assert.equal(admin.formatWhen(Date.UTC(2026, 0, 5)), '2026-01-05');
});

test('issued codes are copied one per line, with blanks removed', () => {
  const { sandbox } = loadPage('admin.js');
  assert.equal(sandbox.VriddhiAdmin.codesToText(['VRI-AAAA', '  ', 'VRI-BBBB']), 'VRI-AAAA\nVRI-BBBB');
  assert.equal(sandbox.VriddhiAdmin.codesToText(null), '');
});

test('staff rows escape a hostile note instead of executing it', () => {
  const { sandbox, nodes } = loadPage('admin.js');
  sandbox.VriddhiAdmin.renderStaff({
    staff: [{ uid: 'abc123', role: 'author', note: '<img src=x onerror=alert(1)>' }],
    truncated: false,
  });
  const html = nodes.get('staffRows').innerHTML;
  assert.ok(html.includes('&lt;img'), 'the note must be escaped');
  assert.equal(html.includes('<img'), false, 'no raw tag may reach innerHTML');
  assert.ok(html.includes('abc123'));
});

test('the staff table says when the page was truncated', () => {
  const { sandbox, nodes } = loadPage('admin.js');
  sandbox.VriddhiAdmin.renderStaff({ staff: [], truncated: true });
  assert.equal(nodes.get('staffTruncated').hidden, false);
  assert.match(nodes.get('staffRows').innerHTML, /No staff accounts yet/);
});

test('the tiles render the aggregate counts, not placeholders', () => {
  const { sandbox, nodes } = loadPage('admin.js');
  sandbox.VriddhiAdmin.renderTiles({ staff: 3, codes: 40, redeemedCodes: 12, orders: 7, entitlements: 5 });
  assert.equal(nodes.get('statStaff').textContent, '3');
  assert.equal(nodes.get('statCodes').textContent, '40');
  assert.equal(nodes.get('statRedeemed').textContent, '12');
  assert.equal(nodes.get('statEntitlements').textContent, '5');
});

test('agent job rows escape topics and errors, and offer an apply button only for done work', () => {
  const { sandbox, nodes } = loadPage('admin.js');
  sandbox.VriddhiAdmin.renderAgentJobs({
    jobs: [
      { id: 'job1', type: 'storyboard', status: 'done', topic: '<script>alert(1)</script>Elasticity', lessonId: 'lesson-1', attempts: 1, maxAttempts: 4, queuedAtMs: Date.UTC(2026, 0, 5), provider: 'gemini', questionCount: 0 },
      { id: 'job2', type: 'mcqs', status: 'failed', topic: 'Depreciation', lessonId: 'lesson-2', attempts: 4, maxAttempts: 4, error: 'gemini: The provider is rate-limiting the agent.', questionCount: 5 },
    ],
  });
  const html = nodes.get('agentRows').innerHTML;
  assert.ok(html.includes('&lt;script&gt;'), 'a hostile topic must be escaped');
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /Apply to draft/, 'done storyboard jobs offer one-click apply');
  assert.doesNotMatch(html, /Apply to practice bank/, 'a failed MCQ job must not offer apply');
  assert.match(html, /rate-limiting/, 'the safe provider message explains the failure');
  assert.match(html, /4\/4/, 'exhausted attempts are visible');
});

test('an order table with no orders says so instead of rendering an empty box', () => {
  const { sandbox, nodes } = loadPage('admin.js');
  sandbox.VriddhiAdmin.renderOrders({ recentOrders: [], revenueNote: 'Revenue is not summed here.' });
  assert.match(nodes.get('orderRows').innerHTML, /No orders yet/);
  assert.match(nodes.get('ordersNote').textContent, /not summed/i);
});

test('a permission-denied answer is reported as "not an owner", not as a generic failure', () => {
  const { sandbox } = loadPage('admin.js');
  const message = sandbox.VriddhiAdmin.friendlyError(Object.assign(new Error('nope'), { code: 'permission-denied' }));
  assert.match(message, /not an owner/i);
});

test('the console calls the owner-only callables and never writes Firestore directly', () => {
  const source = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
  for (const name of ['adminOverview', 'adminListStaff', 'adminListCodes', 'adminSetStaffRole', 'createAccessCodes']) {
    assert.ok(source.includes(name), `admin.js must call ${name}`);
  }
  assert.equal(/\.collection\(/.test(source), false, 'the console must not read Firestore from the browser');
});

test('retracting a lesson needs a target before anything is sent to the server', async () => {
  const { sandbox, nodes } = loadPage('admin.js');
  await sandbox.VriddhiAdmin.changeLessonStatus('archived');
  assert.match(nodes.get('retractStatus').textContent, /lesson id or its slug/i);
});

test('the retraction control is wired to the owner-only callables', () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
  for (const id of ['retractForm', 'retractLesson', 'retractReason', 'retractSubmit', 'restoreSubmit', 'retractStatus']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html must have #${id}`);
  }
  assert.match(html, /noindex/, 'the owner console stays out of search');
  assert.equal(/onclick=/.test(html), false, 'the console wires with addEventListener, not inline handlers');
  assert.ok(script.includes('unpublishLesson'), 'the console calls unpublishLesson');
  assert.ok(script.includes('restoreLesson'), 'the console calls restoreLesson');
  // A destructive action must be confirmed, and must say what it does to a plan.
  assert.match(script, /Take this lesson off the shelf\?/);
  assert.match(script, /plans are unchanged/);
});

test('the refund control records a refund but never claims to move money', () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

  for (const id of ['refundForm', 'refundOrderId', 'refundReason', 'refundSubmit', 'refundStatus']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html must have #${id}`);
  }
  assert.ok(script.includes("call('refundOrder'"), 'the console calls the owner-only refundOrder callable');
  // The console cannot refund money; saying otherwise would be the worst kind of lie.
  assert.match(html, /Refund the money itself in the Razorpay dashboard/);
  assert.match(script, /Now refund the money in the Razorpay dashboard\./);
  assert.match(script, /Record this refund and take back the access it paid for\?/);
  assert.match(script, /another order also paid for it/);
  assert.equal(/onclick=/.test(html), false, 'the refund card wires with addEventListener');
});

test('a refund needs an order id before anything is sent to the server', () => {
  const { sandbox } = loadPage('admin.js');
  const admin = sandbox.VriddhiAdmin;
  const calls = [];
  sandbox.call = async (name) => { calls.push(name); return {}; };
  sandbox.window.confirm = () => true;
  return admin.refundOrder({ preventDefault() {} }).then(() => {
    assert.deepEqual(calls, [], 'no callable ran without an order id');
  });
});

// ── learner account ─────────────────────────────────────────────────────────

test('the console shows what students asked for, and can close the loop', () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
  for (const id of ['requestsHeading', 'requestRows', 'requestsNote', 'refreshRequests']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html must have #${id}`);
  }
  // The row action flips between added and open, so a finished request stops nagging.
  assert.match(script, /setLessonRequestStatus/);
  assert.match(script, /data-status/);
  assert.match(script, /listLessonRequests/);
  assert.equal(/onclick=/.test(html), false, 'rows are wired by delegation, not inline handlers');
});

test('the console shows money and says whether the shop can take it', () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
  for (const id of ['statRevenueWindow', 'statRevenueAll', 'statRefunded', 'revenueNote', 'checkBilling', 'billingStatus']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html must have #${id}`);
  }
  // The tiles show net, because gross counts orders that were refunded.
  assert.match(script, /windowNetPaise/);
  assert.match(script, /allTimeNetPaise/);
  assert.match(script, /refundedPaise/);
  assert.match(script, /billingStatus/);
  // A test key must never be described as ready to sell.
  assert.match(script, /readyForRealMoney/);
  assert.equal(/onclick=/.test(html), false, 'the check is wired with addEventListener');
});

test('the account page asks an unverified learner to verify, and can resend', () => {
  const html = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'account.js'), 'utf8');
  for (const id of ['verifyBanner', 'verifyDetail', 'verifyResend']) {
    assert.ok(html.includes(`id="${id}"`), `account.html must have #${id}`);
  }
  assert.ok(script.includes('sendEmailVerification'), 'the resend button actually sends');
  assert.equal(/onclick=/.test(html), false, 'the banner wires with addEventListener');
});

test('the plan sentence is honest about free, active and expired plans', () => {
  const { sandbox } = loadPage('account.js');
  const account = sandbox.VriddhiAccount;
  assert.equal(account.planSentence({ planId: 'free', planName: 'Free', daysRemaining: 0 }), 'Free · 3 lessons a month');
  assert.equal(account.planSentence({ planId: 'semester', planName: 'Semester', daysRemaining: 42 }), 'Semester · 42 days left');
  assert.equal(account.planSentence({ planId: 'semester', planName: 'Semester', daysRemaining: 1 }), 'Semester · 1 day left');
  assert.equal(account.planSentence({ planId: 'semester', planName: 'Semester', daysRemaining: 0 }), 'Semester · expired');
});

test('the scope sentence names what the plan unlocks', () => {
  const { sandbox } = loadPage('account.js');
  const account = sandbox.VriddhiAccount;
  assert.match(account.scopeSentence({ planId: 'semester', scope: { programme: 'btech', semester: '3' } }), /btech · semester 3/);
  assert.match(account.scopeSentence({ planId: 'annual', scope: {} }), /whole catalogue/);
  assert.match(account.scopeSentence({ planId: 'free' }), /Free lessons need no plan/);
});

test('progress rows escape the subject name', () => {
  const { sandbox, nodes } = loadPage('account.js');
  sandbox.VriddhiAccount.renderProgress({
    lessonsPractised: 12,
    lessonsMastered: 4,
    subjects: [{ subject: '<script>alert(1)</script>', lessons: 3, mastery: 55, bestScore: 90 }],
    truncated: false,
  });
  const html = nodes.get('subjectRows').innerHTML;
  assert.equal(html.includes('<script>'), false);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal(nodes.get('statPractised').textContent, '12');
  assert.equal(nodes.get('statMastered').textContent, '4');
});

test('a truncated progress read says so above the table', () => {
  const { sandbox, nodes } = loadPage('account.js');
  sandbox.VriddhiAccount.renderProgress({ lessonsPractised: 1, lessonsMastered: 1, subjects: [], truncated: true });
  assert.equal(nodes.get('progressNote').hidden, false);
  assert.match(nodes.get('progressNote').textContent, /most recent practice/i);
});

test('the account page redeems through the callable, never by writing an entitlement', () => {
  const source = fs.readFileSync(path.join(ROOT, 'account.js'), 'utf8');
  for (const name of ['getMyEntitlement', 'getMyProgress', 'redeemAccessCode']) {
    assert.ok(source.includes(name), `account.js must call ${name}`);
  }
  assert.equal(/\.collection\(/.test(source), false, 'the account page must not read Firestore directly');
});

test('a bad code is explained in the learner’s words', () => {
  const { sandbox } = loadPage('account.js');
  const account = sandbox.VriddhiAccount;
  assert.match(account.friendlyError(Object.assign(new Error('x'), { code: 'not-found' })), /not valid/i);
  assert.match(account.friendlyError(Object.assign(new Error('x'), { code: 'already-exists' })), /already been redeemed/i);
});

// ── page wiring ─────────────────────────────────────────────────────────────

test('both pages hide [hidden] elements and keep themselves out of search', () => {
  for (const page of ['admin.html', 'account.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/, `${page} needs the [hidden] guard`);
    assert.match(html, /name="robots" content="noindex/, `${page} is a private page`);
    assert.equal(/\son(click|submit|change)=/.test(html), false, `${page} must wire events in JS, not inline`);
    assert.match(html, /<script src="\.\/firebase-config\.js">/);
  }
});

test('the owner console has the controls its script binds to', () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  for (const id of ['authGate', 'signInForm', 'staffForm', 'staffRows', 'codeForm', 'codeRows', 'orderRows', 'planRows', 'statStaff']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html is missing #${id}`);
  }
  assert.match(html, /href="\.\/studio\.html"/, 'the owner can reach the Studio');
  assert.match(html, /href="\.\/account\.html"/);
});

test('the account page has the controls its script binds to', () => {
  const html = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8');
  for (const id of ['authGate', 'signInForm', 'planName', 'planMeta', 'subjectRows', 'redeemForm', 'codeInput', 'redeemStatus']) {
    assert.ok(html.includes(`id="${id}"`), `account.html is missing #${id}`);
  }
  assert.match(html, /href="\.\/prep\.html/);
});

// ── backend wiring ──────────────────────────────────────────────────────────

test('the admin callables are exported and syntax-checked', () => {
  const index = fs.readFileSync(path.join(ROOT, 'functions', 'index.js'), 'utf8');
  for (const name of ['adminOverview', 'adminListStaff', 'adminSetStaffRole', 'adminListCodes']) {
    assert.ok(index.includes(`exports.${name}`), `index.js must export ${name}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'functions', 'package.json'), 'utf8'));
  assert.match(pkg.scripts.check, /node --check admin\.js/);
});

test('only owners can read the admin audit trail, and no browser can write it', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  const block = rules.match(/match \/adminAudit\/\{eventId\} \{[\s\S]*?\n    \}/);
  assert.ok(block, 'firestore.rules must define adminAudit');
  assert.match(block[0], /allow read: if isOwner\(\);/);
  assert.match(block[0], /allow write: if false;/);
});

function run() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(`     ${error.message}`);
    }
  }
  if (failed) {
    console.error(`\n${failed} portal test(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\nPortal tests passed.');
  }
}

run();
