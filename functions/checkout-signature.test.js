// functions/checkout-signature.test.js
//
// The checkout handshake signs `${razorpay_order_id}|${razorpay_payment_id}`.
// That signature proves a payment happened — it does NOT, by itself, prove
// which Vriddhi order the learner is asking to activate. Both the callable and
// the webhook must bind the payment to the exact Razorpay order stored on the
// order document, or one paid Subject Pass could activate any number of unpaid
// same-price orders.

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const Module = require('node:module');

const SECRET = 'test-razorpay-key-secret';
const UID = 'learner-1';

function sign(razorpayOrderId, paymentId) {
  return crypto.createHmac('sha256', SECRET)
    .update(`${razorpayOrderId}|${paymentId}`)
    .digest('hex');
}

function createFake(seed) {
  const store = new Map();
  for (const [collection, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) {
      store.set(`${collection}/${id}`, { ...data });
    }
  }

  function ref(path) {
    return {
      get: async () => {
        const value = store.get(path);
        return { exists: Boolean(value), id: path.split('/').pop(), data: () => (value ? { ...value } : undefined) };
      },
      set: async (data, options = {}) => {
        const existing = store.get(path) || {};
        store.set(path, options.merge ? { ...existing, ...data } : { ...data });
      },
      update: async (data) => {
        const existing = store.get(path);
        if (!existing) throw new Error(`No document at ${path}`);
        store.set(path, { ...existing, ...data });
      },
      create: async (data) => {
        if (store.has(path)) throw new Error(`Already exists: ${path}`);
        store.set(path, { ...data });
      },
    };
  }

  function query(name) {
    const filters = [];
    const api = {
      where: (field, op, value) => {
        filters.push([field, op, value]);
        return api;
      },
      limit: () => api,
      get: async () => {
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${name}/`))
          .filter(([, data]) => filters.every(([field, op, value]) => (
            op === '==' ? data[field] === value : false
          )))
          .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => ({ ...data }) }));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
    return api;
  }

  const db = {
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`), ...query(name) }),
    runTransaction: async (fn) => fn({
      get: (documentRef) => documentRef.get(),
      set: (documentRef, data, options) => documentRef.set(data, options),
      update: (documentRef, data) => documentRef.update(data),
      create: (documentRef, data) => documentRef.create(data),
    }),
  };
  return { db, store };
}

function loadB2c(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);

  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: { serverTimestamp: () => 'ts', increment: (n) => n },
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
        // The webhook takes (req, res), so the test drives it as the runtime does.
        onRequest: (options, handler) => Object.assign(handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      return { onDocumentWritten: (options, handler) => Object.assign(async (event) => handler(event), { __handler: handler }) };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: (name) => ({ name, value: () => SECRET }) };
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

function fixture() {
  return {
    prepOrders: {
      ord_a: {
        uid: UID, planId: 'subject_pass', amountPaise: 19_900, status: 'awaiting_payment',
        razorpayOrderId: 'rzp_a', subject: 'Microeconomics', subjects: ['Microeconomics'],
        programme: 'B.Com', semester: '3', branch: '',
      },
      ord_b: {
        uid: UID, planId: 'subject_pass', amountPaise: 19_900, status: 'awaiting_payment',
        razorpayOrderId: 'rzp_b', subject: 'Financial Management', subjects: ['Financial Management'],
        programme: 'B.Com', semester: '3', branch: '',
      },
    },
    planConfig: { overrides: { overrides: {} } },
  };
}

test('a genuine checkout signature activates only the order it was signed for', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const result = await b2c.confirmCheckoutPayment({
    auth: { uid: UID },
    data: {
      orderId: 'ord_a',
      razorpayOrderId: 'rzp_a',
      razorpayPaymentId: 'pay_1',
      razorpaySignature: sign('rzp_a', 'pay_1'),
    },
  });

  assert.deepEqual(result, { ok: true, planId: 'subject_pass' });
  assert.equal(fake.store.get('prepOrders/ord_a').status, 'paid');
  assert.equal(fake.store.get('prepOrders/ord_a').paymentId, 'pay_1');
  assert.equal(fake.store.get('prepOrders/ord_b').status, 'awaiting_payment');
  assert.equal(fake.store.get(`entitlements/${UID}`).passes.length, 1);
  assert.equal(fake.store.get(`entitlements/${UID}`).passes[0].subject, 'Microeconomics');
});

test('a valid signature cannot be replayed against another unpaid order of the same price', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const signature = sign('rzp_a', 'pay_1');

  // First, the learner legitimately pays for Microeconomics.
  await b2c.confirmCheckoutPayment({
    auth: { uid: UID },
    data: { orderId: 'ord_a', razorpayOrderId: 'rzp_a', razorpayPaymentId: 'pay_1', razorpaySignature: signature },
  });

  // Then they try to activate the unpaid Financial Management order with the
  // same signature, even supplying the signed Razorpay order id in the request.
  await assert.rejects(
    b2c.confirmCheckoutPayment({
      auth: { uid: UID },
      data: { orderId: 'ord_b', razorpayOrderId: 'rzp_a', razorpayPaymentId: 'pay_1', razorpaySignature: signature },
    }),
    (error) => error.code === 'permission-denied',
  );

  assert.equal(fake.store.get('prepOrders/ord_b').status, 'awaiting_payment');
  assert.equal(fake.store.get(`entitlements/${UID}`).passes.length, 1, 'no second pass was granted');
});

test('activateOrder rejects a webhook payment whose order_id differs from the stored order', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);

  await assert.rejects(
    b2c.activateOrder(fake.db, 'ord_b', { amount: 19_900, id: 'pay_1', order_id: 'rzp_a' }),
    /different Razorpay order/,
  );
  assert.equal(fake.store.get('prepOrders/ord_b').status, 'awaiting_payment');
});

test('activateOrder stays idempotent when the same payment is confirmed twice', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const payment = { amount: 19_900, id: 'pay_1', order_id: 'rzp_a' };

  await b2c.activateOrder(fake.db, 'ord_a', payment);
  await b2c.activateOrder(fake.db, 'ord_a', payment);
  assert.equal(fake.store.get('prepOrders/ord_a').status, 'paid');
  assert.equal(fake.store.get(`entitlements/${UID}`).passes.length, 1);
});

// ── the signed webhook is the backstop, so it must find the right order ──────

// The params stub in this file returns the same value for every secret, so the
// webhook and the checkout handshake sign with SECRET.
const WEBHOOK_SECRET = SECRET;

function webhookEvent({ razorpayOrderId, paymentId = 'pay_1', notes, amount = 19_900, event = 'payment.captured' }) {
  const body = {
    event,
    payload: {
      payment: {
        entity: { id: paymentId, order_id: razorpayOrderId, amount, notes },
      },
    },
  };
  const raw = JSON.stringify(body);
  const signature = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw, 'utf8').digest('hex');
  const req = {
    method: 'POST',
    rawBody: Buffer.from(raw, 'utf8'),
    get: (name) => (name.toLowerCase() === 'x-razorpay-signature' ? signature : ''),
  };
  const captured = { status: 0, body: '' };
  const res = {
    status(code) { captured.status = code; return this; },
    send(payload) { captured.body = String(payload); return this; },
  };
  return { req, res, captured };
}

test('the webhook activates the order named in the payment notes', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const { req, res, captured } = webhookEvent({ razorpayOrderId: 'rzp_a', notes: { orderId: 'ord_a' } });

  await b2c.razorpayWebhook(req, res);

  assert.equal(captured.status, 200);
  assert.equal(captured.body, 'ok');
  assert.equal(fake.store.get('prepOrders/ord_a').status, 'paid');
  assert.equal(fake.store.get('prepOrders/ord_b').status, 'awaiting_payment');
  assert.equal(fake.store.get(`entitlements/${UID}`).passes.length, 1);
});

test('the webhook falls back to the stored Razorpay id when the notes are absent', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const { req, res, captured } = webhookEvent({ razorpayOrderId: 'rzp_b' });

  await b2c.razorpayWebhook(req, res);

  assert.equal(captured.body, 'ok');
  assert.equal(fake.store.get('prepOrders/ord_b').status, 'paid', 'the lookup found the order by its Razorpay id');
});

test('the webhook acknowledges, without retrying forever, a payment it cannot match', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const { req, res, captured } = webhookEvent({ razorpayOrderId: 'rzp_unknown' });

  await b2c.razorpayWebhook(req, res);

  assert.equal(captured.status, 200, 'a 5xx would make Razorpay retry a payment we will never match');
  assert.equal(captured.body, 'no-order');
  assert.equal(fake.store.get(`entitlements/${UID}`), undefined, 'nothing was granted');
});

test('the webhook rejects a bad signature before touching Firestore', async () => {
  const fake = createFake(fixture());
  const b2c = loadB2c(fake);
  const { req, res, captured } = webhookEvent({ razorpayOrderId: 'rzp_a', notes: { orderId: 'ord_a' } });
  req.get = () => 'deadbeef';

  await b2c.razorpayWebhook(req, res);

  assert.equal(captured.status, 401);
  assert.equal(fake.store.get('prepOrders/ord_a').status, 'awaiting_payment');
});
