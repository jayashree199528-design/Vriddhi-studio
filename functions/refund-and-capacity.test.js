// functions/refund-and-capacity.test.js
//
// Three things a paying learner can lose money over, pinned here:
//
//   1. a refund that cannot be recorded, so the books and the money disagree
//   2. a pass dropped silently because the account already held too many
//   3. the unlimited-free exemption handed out on an email nobody verified
//
// The first two are new behaviour; the third is a hole that existed in production
// until this release.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function createFake(seed = {}) {
  const store = new Map();
  const audits = [];
  for (const [collection, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) store.set(`${collection}/${id}`, { ...data });
  }

  function snapshotOf(path) {
    const value = store.get(path);
    return { id: path.split('/').pop(), exists: Boolean(value), data: () => (value ? { ...value } : undefined) };
  }

  function docRef(path) {
    return {
      id: path.split('/').pop(),
      path,
      get: async () => snapshotOf(path),
      create: async (data) => {
        if (store.has(path)) throw new Error(`document already exists at ${path}`);
        store.set(path, { ...data });
        return { id: path.split('/').pop() };
      },
      set: async (data, options = {}) => {
        const existing = store.get(path) || {};
        store.set(path, options.merge ? { ...existing, ...data } : { ...data });
      },
      update: async (data) => {
        const existing = store.get(path);
        if (!existing) throw new Error(`no document at ${path}`);
        store.set(path, { ...existing, ...data });
      },
    };
  }

  function query(name) {
    const filters = [];
    const api = {
      where(field, op, value) {
        filters.push([field, op, value]);
        return api;
      },
      limit() { return api; },
      async get() {
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${name}/`))
          .filter(([, data]) => filters.every(([field, op, value]) => (op === '==' ? data[field] === value : true)))
          .map(([path]) => snapshotOf(path));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
    return api;
  }

  return {
    store,
    audits,
    db: {
      collection: (name) => ({
        doc: (id) => docRef(`${name}/${id}`),
        add: async (data) => {
          if (name === 'adminAudit') audits.push(data);
          store.set(`${name}/auto-${audits.length}`, data);
          return { id: `auto-${audits.length}` };
        },
        ...query(name),
      }),
      runTransaction: async (fn) => fn({
        get: (ref) => ref.get(),
        set: (ref, data, options) => ref.set(data, options),
        update: (ref, data) => ref.update(data),
        create: (ref, data) => ref.create(data),
      }),
    },
  };
}

function loadB2c(fake, secrets = {}) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: {
          serverTimestamp: () => 'ts',
          increment: (n) => ({ __increment: n }),
        },
        FieldPath: { documentId: () => '__id__' },
      };
    }
    if (has(request, 'firebase-functions/v2/https')) {
      return {
        HttpsError: class HttpsError extends Error {
          constructor(code, message) {
            super(message);
            this.code = code;
          }
        },
        onCall: (options, handler) => Object.assign(async (request) => handler(request), { __handler: handler }),
        onRequest: (options, handler) => Object.assign(handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      return { onDocumentWritten: (options, handler) => Object.assign(async (event) => handler(event), { __handler: handler }) };
    }
    if (has(request, 'firebase-functions/params')) {
      // Secrets are read through .value(); an unset secret throws in production,
      // so the fake returns '' for missing names and lets each test choose.
      return { defineSecret: (name) => ({ name, value: () => secrets[name] ?? '' }), secrets };
    }
    if (has(request, 'firebase-admin/auth')) {
      return { getAuth: () => ({}) };
    }
    return originalLoad.apply(this, arguments);
  };
  const modulePath = require.resolve('./b2c.js');
  delete require.cache[modulePath];
  try {
    return require('./b2c.js');
  } finally {
    Module._load = originalLoad;
  }
}

const OWNER = { uid: 'owner-1', token: { email: 'owner@example.com', email_verified: true } };
const LEARNER = { uid: 'learner-1', token: { email: 'learner@example.com', email_verified: true } };

function lesson(overrides = {}) {
  return {
    id: 'les-a',
    slug: 'b-com-microeconomics-price-elasticity',
    program: 'B.Com',
    subject: 'Microeconomics',
    module: 'Module 1 · Demand',
    semester: '3',
    topic: 'Price elasticity',
    status: 'published',
    freePreview: true,
    version: 1,
    scenes: [{ kind: 'intro', title: 'x', body: 'y', narration: 'z' }],
    ...overrides,
  };
}

function paidOrder(overrides = {}) {
  return {
    uid: 'learner-1',
    planId: 'subject_pass',
    amountPaise: 19_900,
    currency: 'INR',
    status: 'paid',
    razorpayOrderId: 'order_RZP1',
    subject: 'Microeconomics',
    programme: 'B.Com',
    createdAt: 1,
    ...overrides,
  };
}

function pass(overrides = {}) {
  const now = Date.now();
  return {
    planId: 'subject_pass',
    subject: 'Microeconomics',
    programme: 'B.Com',
    semester: '',
    branch: '',
    orderIds: ['ord-1'],
    validFrom: new Date(now - 86_400_000),
    validUntil: new Date(now + 30 * 86_400_000),
    ...overrides,
  };
}

// ── refunds ──────────────────────────────────────────────────────────────────

test('refunding a paid order marks it refunded, takes the pass back and audits both', async () => {
  const fake = createFake({
    prepOrders: { 'ord-1': paidOrder() },
    entitlements: { 'learner-1': { passes: [pass()], plan: 'subject_pass' } },
    allowedUsers: { 'owner-1': { role: 'owner' } },
    prepCatalog: { 'les-a': lesson() },
  });
  const b2c = loadB2c(fake);

  const result = await b2c.refundOrder({ auth: OWNER, data: { orderId: 'ord-1', reason: 'asked within 7 days' } });

  assert.equal(result.changed, true);
  assert.equal(result.status, 'refunded');
  assert.equal(result.removedPasses, 1);
  assert.equal(fake.store.get('prepOrders/ord-1').status, 'refunded');
  assert.match(String(fake.store.get('prepOrders/ord-1').refundReason), /within 7 days/);

  const entitlement = fake.store.get('entitlements/learner-1');
  assert.deepEqual(entitlement.passes, [], 'the pass that order paid for is gone');
  assert.equal(entitlement.plan, 'free', 'the headline falls back to free');
  assert.equal(fake.audits.length, 1);
  assert.equal(fake.audits[0].action, 'refund_order');
  assert.equal(fake.audits[0].amountPaise, 19_900);

  // And the paid access is gone: the next open falls back to the free allowance,
  // which is what a learner without a pass is entitled to.
  const access = await b2c.getLesson({ auth: LEARNER, data: { lessonId: 'les-a' } });
  assert.equal(access.reason, 'free_allowance', 'no longer plan_scope');
  assert.equal(access.viaPlan, 'free');
});

test('refunding twice reports no change and writes nothing new', async () => {
  const fake = createFake({
    prepOrders: { 'ord-1': paidOrder() },
    entitlements: { 'learner-1': { passes: [pass()], plan: 'subject_pass' } },
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const b2c = loadB2c(fake);

  await b2c.refundOrder({ auth: OWNER, data: { orderId: 'ord-1' } });
  const again = await b2c.refundOrder({ auth: OWNER, data: { orderId: 'ord-1' } });

  assert.equal(again.changed, false);
  assert.equal(fake.audits.length, 1, 'one refund, one audit row');
  assert.equal(fake.store.get('entitlements/learner-1').passes.length, 0);
});

test('an unpaid order is not refundable, and only an owner can try', async () => {
  const fake = createFake({
    prepOrders: { 'ord-1': paidOrder({ status: 'created' }) },
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const b2c = loadB2c(fake);

  await assert.rejects(
    () => b2c.refundOrder({ auth: OWNER, data: { orderId: 'ord-1' } }),
    /Only a paid order can be refunded/
  );
  await assert.rejects(
    () => b2c.refundOrder({ auth: LEARNER, data: { orderId: 'ord-1' } }),
    /Only a workspace owner can do this/
  );
  await assert.rejects(
    () => b2c.refundOrder({ auth: OWNER, data: { orderId: 'nope' } }),
    /No order with that id/
  );
});

test('a pass two orders paid for is kept and reported, not silently revoked', async () => {
  const fake = createFake({
    prepOrders: { 'ord-1': paidOrder() },
    entitlements: {
      'learner-1': { passes: [pass({ orderIds: ['ord-1', 'ord-2'] })], plan: 'subject_pass' },
    },
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const b2c = loadB2c(fake);

  const result = await b2c.refundOrder({ auth: OWNER, data: { orderId: 'ord-1' } });

  assert.equal(result.removedPasses, 0);
  assert.equal(result.sharedPasses, 1, 'the owner is told this pass also came from another order');
  assert.deepEqual(fake.store.get('entitlements/learner-1').passes[0].orderIds, ['ord-2']);
});

// ── the silent 41st pass ─────────────────────────────────────────────────────

test('a purchase is refused at the pass cap instead of being dropped after payment', async () => {
  const { MAX_ACTIVE_PASSES } = require('./b2c-logic');
  const passes = Array.from({ length: MAX_ACTIVE_PASSES }, (_, i) => pass({
    subject: `Subject ${i}`,
    orderIds: [`ord-${i}`],
  }));
  const fake = createFake({
    entitlements: { 'learner-1': { passes } },
    prepCatalog: { 'les-a': lesson() },
  });
  const b2c = loadB2c(fake);

  await assert.rejects(
    () => b2c.createPlanOrder({ auth: LEARNER, data: { planId: 'subject_pass', subject: 'One More' } }),
    (error) => error.code === 'failed-precondition' && /already holds/.test(error.message)
  );
  assert.equal([...fake.store.keys()].filter(key => key.startsWith('prepOrders/')).length, 0, 'no order row, no Razorpay call');
});

test('a code cannot be redeemed past the pass cap either', async () => {
  const { MAX_ACTIVE_PASSES, hashAccessCode } = require('./b2c-logic');
  const passes = Array.from({ length: MAX_ACTIVE_PASSES }, (_, i) => pass({ subject: `Subject ${i}`, orderIds: [`ord-${i}`] }));
  const code = 'VRIDDHI-ABCD-2345';
  const fake = createFake({
    entitlements: { 'learner-1': { passes } },
    accessCodes: {
      [hashAccessCode(code)]: {
        planId: 'subject_pass',
        subject: 'Microeconomics',
        programme: 'B.Com',
        redeemedByUid: null,
      },
    },
  });
  const b2c = loadB2c(fake);

  await assert.rejects(
    () => b2c.redeemAccessCode({ auth: LEARNER, data: { code } }),
    (error) => error.code === 'failed-precondition' && /already holds/.test(error.message)
  );
  assert.equal(fake.store.get(`accessCodes/${hashAccessCode(code)}`).redeemedByUid, null, 'the code stays usable');
});

test('mergePasses never lets the storage cap eat a pass that was just bought', async () => {
  const { mergePasses, MAX_PASSES } = require('./b2c-logic');
  const now = Date.now();
  // A hand-edited document already at the storage ceiling, every pass expiring
  // far in the future.
  const existing = {
    passes: Array.from({ length: MAX_PASSES }, (_, i) => ({
      planId: 'annual',
      orderIds: [`old-${i}`],
      validFrom: new Date(now),
      validUntil: new Date(now + 300 * 86_400_000),
    })),
  };

  const merged = mergePasses(existing, [{
    planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45, orderId: 'ord-new',
  }], now);

  assert.ok(
    merged.passes.some(item => item.orderIds.includes('ord-new')),
    'the pass the learner just paid for survives'
  );
  assert.ok(merged.passes.length <= MAX_PASSES + 1, 'and the document stays near the ceiling');
});

test('buying the same subject twice stacks the durations and records both orders', async () => {
  const { mergePasses } = require('./b2c-logic');
  const now = Date.now();
  const first = mergePasses(null, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45, orderId: 'ord-1' }], now);
  const second = mergePasses(first, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45, orderId: 'ord-2' }], now);

  assert.equal(second.passes.length, 1, 'one pass, extended');
  assert.deepEqual(second.passes[0].orderIds.sort(), ['ord-1', 'ord-2']);
  const days = Math.round((second.passes[0].validUntil - second.passes[0].validFrom) / 86_400_000);
  assert.equal(days, 90);
});

// ── the unlimited-free email hole ────────────────────────────────────────────

const LISTED_EMAIL = 'smanoj1813@gmail.com';

test('an unverified account on the unlimited-free list gets the ordinary free tier', async () => {
  const fake = createFake({ prepCatalog: { 'les-a': lesson() } });
  const b2c = loadB2c(fake);

  const unverified = { uid: 'imposter-1', token: { email: LISTED_EMAIL, email_verified: false } };
  const account = await b2c.getMyEntitlement({ auth: unverified, data: {} });

  assert.notEqual(account.unlimitedFree, true, 'claiming the address is not proving it');
  assert.equal(account.monthlyLessonLimit, 3);
});

test('a verified account on the list keeps unlimited free access', async () => {
  const fake = createFake({ prepCatalog: { 'les-a': lesson() } });
  const b2c = loadB2c(fake);

  const verified = { uid: 'owner-2', token: { email: LISTED_EMAIL, email_verified: true } };
  const account = await b2c.getMyEntitlement({ auth: verified, data: {} });

  assert.equal(account.unlimitedFree, true);
  assert.equal(account.monthlyLessonLimit, null);
});

test('an owner custom claim grants unlimited free without an email list, still verified-only', async () => {
  const fake = createFake({ prepCatalog: { 'les-a': lesson() } });
  const b2c = loadB2c(fake);

  const claim = await b2c.getMyEntitlement({
    auth: { uid: 'comp-1', token: { email: 'rep@college.edu', email_verified: true, unlimitedFree: true } },
    data: {},
  });
  assert.equal(claim.unlimitedFree, true);

  const unverifiedClaim = await b2c.getMyEntitlement({
    auth: { uid: 'comp-2', token: { email: 'rep2@college.edu', email_verified: false, unlimitedFree: true } },
    data: {},
  });
  assert.notEqual(unverifiedClaim.unlimitedFree, true, 'the claim does not substitute for verification either');
});

// ── billing readiness ────────────────────────────────────────────────────────
//
// The expensive failure is silent: test keys deployed to production look exactly
// like a working shop until the first learner taps Pay, and by then the traffic
// that found the page is gone. `billingStatus` answers the question out loud.

async function withFetch(stub, run) {
  const original = global.fetch;
  global.fetch = stub;
  try {
    return await run();
  } finally {
    global.fetch = original;
  }
}

function ownerSeed(extra = {}) {
  return { allowedUsers: { 'owner-1': { role: 'owner' } }, ...extra };
}

test('only an owner can read the billing status', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, { RAZORPAY_KEY_ID: 'rzp_live_abc123', RAZORPAY_KEY_SECRET: 'shh' });
  await assert.rejects(
    () => b2c.billingStatus({ auth: LEARNER, data: {} }),
    (error) => error.code === 'permission-denied'
  );
});

test('unset keys are reported as unset, not as a working shop', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, {});
  const result = await withFetch(
    async () => { throw new Error('fetch must not run without keys'); },
    () => b2c.billingStatus({ auth: OWNER, data: {} })
  );
  assert.equal(result.mode, 'unset');
  assert.equal(result.readyForRealMoney, false);
  assert.equal(result.reachable, false);
  assert.match(result.note, /Cannot take real money yet/);
  assert.equal(result.readyForRealMoney, false);
  // The panel says what to fix, not just that something is wrong.
  assert.ok(result.missing.some((row) => /RAZORPAY_KEY_ID/.test(row)), 'names the missing key id');
  assert.ok(result.missing.some((row) => /RAZORPAY_WEBHOOK_SECRET/.test(row)), 'names the missing webhook secret');
  assert.equal(typeof result.runningSinceMs, 'number', 'the console can compare a key change against this');
});

test('test keys are called out, because they cannot take real money', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, {
    RAZORPAY_KEY_ID: 'rzp_test_9f8e7d',
    RAZORPAY_KEY_SECRET: 'test-secret',
    RAZORPAY_WEBHOOK_SECRET: 'hook',
  });
  const calls = [];
  const result = await withFetch(
    async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200 }; },
    () => b2c.billingStatus({ auth: OWNER, data: {} })
  );
  assert.equal(result.mode, 'test');
  assert.equal(result.readyForRealMoney, false, 'a test key must never be described as sellable');
  assert.match(result.note, /Cannot take real money yet/);
  assert.ok(result.missing.some((row) => /test key/.test(row)), 'says the key is a test key');
  assert.equal(result.keyIdTail, '9f8e7d'.slice(-4));
  // The key id travels in a Basic header, and the secret never comes back.
  assert.ok(calls[0].options.headers.authorization.startsWith('Basic '));
  assert.equal(JSON.stringify(result).includes('test-secret'), false, 'the secret is never returned');
});

test('live keys, a webhook secret and a reachable account is the only green state', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, {
    RAZORPAY_KEY_ID: 'rzp_live_abcd12',
    RAZORPAY_KEY_SECRET: 'live-secret',
    RAZORPAY_WEBHOOK_SECRET: 'hook-secret',
  });
  const result = await withFetch(
    async () => ({ ok: true, status: 200 }),
    () => b2c.billingStatus({ auth: OWNER, data: {} })
  );
  assert.equal(result.mode, 'live');
  assert.equal(result.webhookSecretSet, true);
  assert.equal(result.reachable, true);
  assert.equal(result.readyForRealMoney, true);
  assert.match(result.note, /can take real money/);
  assert.deepEqual(result.missing, [], 'nothing is missing in the green state');
});

test('live keys without a webhook secret are live but not safe to sell on', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, {
    RAZORPAY_KEY_ID: 'rzp_live_abcd12',
    RAZORPAY_KEY_SECRET: 'live-secret',
  });
  const result = await withFetch(
    async () => ({ ok: true, status: 200 }),
    () => b2c.billingStatus({ auth: OWNER, data: {} })
  );
  assert.equal(result.mode, 'live');
  assert.equal(result.webhookSecretSet, false);
  assert.match(result.note, /Cannot take real money yet/);
  // A shop that takes the money but cannot confirm the payment is not ready:
  // the learner who closes the tab pays and gets nothing.
  assert.equal(result.readyForRealMoney, false, 'live keys alone are not "ready"');
  assert.ok(result.missing.some((row) => /RAZORPAY_WEBHOOK_SECRET/.test(row)));
});

test('a rejected key is reported, not swallowed', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake, {
    RAZORPAY_KEY_ID: 'rzp_live_abcd12',
    RAZORPAY_KEY_SECRET: 'wrong',
    RAZORPAY_WEBHOOK_SECRET: 'hook',
  });
  const result = await withFetch(
    async () => ({ ok: false, status: 401 }),
    () => b2c.billingStatus({ auth: OWNER, data: {} })
  );
  assert.equal(result.reachable, false);
  assert.equal(result.readyForRealMoney, false);
  assert.match(result.razorpayError, /401/);
});
