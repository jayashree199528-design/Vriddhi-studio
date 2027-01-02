// functions/lesson-requests.test.js
//
// A learner searching for a lesson that does not exist is the most useful signal
// the storefront produces, and the easiest one to ruin: count taps instead of
// students and the list lies, let one account fill it and the list is a bot's
// wishlist. These tests pin the counting rules, the daily limit, and the fact
// that a request costs a document write rather than an AI call.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function toMs(value) {
  if (value === undefined || value === null) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value === 'number') return value;
  return 0;
}

function createFake(seed = {}) {
  const store = new Map();
  const audits = [];
  let writes = 0;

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
      set: async (data, options = {}) => {
        writes += 1;
        const existing = store.get(path) || {};
        store.set(path, options.merge ? { ...existing, ...data } : { ...data });
      },
      create: async (data) => {
        writes += 1;
        if (store.has(path)) throw new Error(`document already exists at ${path}`);
        store.set(path, { ...data });
      },
      update: async (data) => {
        writes += 1;
        const existing = store.get(path);
        if (!existing) throw new Error(`no document at ${path}`);
        store.set(path, { ...existing, ...data });
      },
    };
  }

  function query(name, initial = {}) {
    const filters = initial.filters || [];
    const order = initial.order || null;
    const cap = initial.cap === undefined ? Infinity : initial.cap;
    const matched = () => [...store.entries()]
      .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
      .map(([path, data]) => ({ id: path.split('/').pop(), data }))
      .filter(({ data }) => filters.every(([field, op, value]) => (op === '==' ? data[field] === value : true)))
      .sort((a, b) => {
        if (!order) return a.id.localeCompare(b.id);
        const left = toMs(a.data[order.field]);
        const right = toMs(b.data[order.field]);
        const cmp = left < right ? -1 : left > right ? 1 : 0;
        return order.direction === 'desc' ? -cmp : cmp;
      })
      .slice(0, cap);

    const next = (patch) => query(name, { filters, order, cap, ...patch });
    return {
      where(field, op, value) { return next({ filters: [...filters, [field, op, value]] }); },
      orderBy(field, direction = 'asc') { return next({ order: { field, direction } }); },
      limit(value) { return next({ cap: value }); },
      async get() {
        const docs = matched().map(({ id }) => snapshotOf(`${name}/${id}`));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
  }

  return {
    store,
    audits,
    get writes() { return writes; },
    db: {
      collection: (name) => ({
        doc: (id) => docRef(`${name}/${id}`),
        add: async (data) => {
          if (name === 'adminAudit') audits.push(data);
          writes += 1;
          const id = `auto-${audits.length || store.size + 1}`;
          store.set(`${name}/${id}`, { ...data });
          return { id };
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

function loadB2c(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: { serverTimestamp: () => 'ts', increment: (n) => ({ __increment: n }) },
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
        onCall: (options, handler) => Object.assign(async (request) => handler(request), { __options: options }),
        onRequest: (options, handler) => Object.assign(handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      return { onDocumentWritten: (options, handler) => Object.assign(async (event) => handler(event), { __handler: handler }) };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: (name) => ({ name, value: () => '' }) };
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

function ownerSeed(extra = {}) {
  return { allowedUsers: { 'owner-1': { role: 'owner' } }, ...extra };
}

const OWNER = { uid: 'owner-1', token: { email: 'owner@example.com', email_verified: true } };
const learner = (uid) => ({ uid, token: { email: `${uid}@example.com`, email_verified: true } });

function ask(b2c, uid, data) {
  return b2c.requestLesson({ auth: learner(uid), data });
}

// ── who may ask ─────────────────────────────────────────────────────────────

test('an anonymous visitor cannot ask; the page asks them to sign in first', async () => {
  const b2c = loadB2c(createFake(ownerSeed()));
  await assert.rejects(
    () => b2c.requestLesson({ auth: null, data: { topic: 'Marginal costing' } }),
    (error) => error.code === 'unauthenticated'
  );
});

test('a request needs something to write about', async () => {
  const b2c = loadB2c(createFake(ownerSeed()));
  for (const topic of ['', '  ', 'ab', 'a b']) {
    await assert.rejects(
      () => ask(b2c, 'learner-1', { topic }),
      (error) => error.code === 'invalid-argument',
      `"${topic}" is not a lesson request`
    );
  }
});

// ── counting students, not taps ─────────────────────────────────────────────

test('the first ask records the topic, the programme and one student', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  const result = await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com', subject: 'Cost Accounting' });

  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(result.alreadyAsked, false);
  assert.equal(result.status, 'open');
  assert.equal(result.remainingToday, 4);
  const doc = fake.store.get(`lessonRequests/${result.key}`);
  assert.equal(doc.topic, 'Marginal costing');
  assert.equal(doc.programme, 'B.Com');
  assert.equal(doc.subject, 'Cost Accounting');
  assert.deepEqual(doc.uids, ['learner-1']);
  assert.equal(fake.writes, 2, 'the request and the daily counter, nothing else');
});

test('the same learner asking twice is still one student, at no extra cost', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });
  const second = await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });

  assert.equal(second.count, 1, 'one student, however many times they tap');
  assert.equal(second.alreadyAsked, true);
  assert.equal(second.remainingToday, 4, 'a repeat does not spend the daily allowance');
  const quota = fake.store.get('lessonRequestQuota/learner-1');
  assert.equal(quota.used, 1);
});

test('two learners asking the same thing make it twice as wanted', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });
  const second = await ask(b2c, 'learner-2', { topic: 'Marginal costing', programme: 'B.Com' });

  assert.equal(second.count, 2);
  assert.equal(fake.store.get(`lessonRequests/${second.key}`).uids.length, 2);
});

test('case, punctuation and spacing do not split one request into three', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  const first = await ask(b2c, 'learner-1', { topic: 'Marginal  Costing', programme: 'B.Com' });
  const second = await ask(b2c, 'learner-2', { topic: 'marginal-costing!', programme: 'b.com' });

  assert.equal(first.key, second.key);
  assert.equal(second.count, 2);
  assert.equal([...fake.store.keys()].filter((path) => path.startsWith('lessonRequests/')).length, 1);
});

test('the same topic on another programme is a different lesson', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  const bcom = await ask(b2c, 'learner-1', { topic: 'Financial statement analysis', programme: 'B.Com' });
  const bba = await ask(b2c, 'learner-2', { topic: 'Financial statement analysis', programme: 'BBA' });

  assert.notEqual(bcom.key, bba.key, 'a syllabus decides what a lesson contains');
  assert.equal(bba.count, 1);
});

// ── the daily limit ─────────────────────────────────────────────────────────

test('one account gets five asks a day, then an explanation instead of silence', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);

  for (const index of [1, 2, 3, 4, 5]) {
    await ask(b2c, 'learner-1', { topic: `Topic number ${index}`, programme: 'B.Com' });
  }
  await assert.rejects(
    () => ask(b2c, 'learner-1', { topic: 'Topic number six', programme: 'B.Com' }),
    (error) => error.code === 'resource-exhausted' && /5 lessons today/.test(error.message)
  );
  // A different learner is unaffected: the limit is per account, not global.
  const other = await ask(b2c, 'learner-2', { topic: 'Topic number six', programme: 'B.Com' });
  assert.equal(other.count, 1);
});

test('yesterday’s counter does not block today', async () => {
  const fake = createFake(ownerSeed({
    lessonRequestQuota: { 'learner-1': { dayKey: '2020-01-01', used: 5, updatedAtMs: 1 } },
  }));
  const b2c = loadB2c(fake);

  const result = await ask(b2c, 'learner-1', { topic: 'A fresh topic', programme: 'B.Com' });
  assert.equal(result.ok, true);
  assert.equal(fake.store.get('lessonRequestQuota/learner-1').used, 1);
});

// ── the owner's list ────────────────────────────────────────────────────────

test('the demand list is owner-only and ranked by how many asked', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);
  await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });
  await ask(b2c, 'learner-2', { topic: 'Marginal costing', programme: 'B.Com' });
  await ask(b2c, 'learner-3', { topic: 'Marginal costing', programme: 'B.Com' });
  await ask(b2c, 'learner-1', { topic: 'Ledger posting', programme: 'B.Com' });

  await assert.rejects(
    () => b2c.listLessonRequests({ auth: learner('learner-1'), data: {} }),
    (error) => error.code === 'permission-denied'
  );

  const result = await b2c.listLessonRequests({ auth: OWNER, data: {} });
  assert.equal(result.requests.length, 2);
  assert.equal(result.requests[0].topic, 'Marginal costing');
  assert.equal(result.requests[0].count, 3);
  assert.equal(result.requests[1].topic, 'Ledger posting');
  assert.equal(result.truncated, false);
  assert.match(result.note, /Ranked by how many different students asked/);
});

test('an empty list says why it is empty', async () => {
  const b2c = loadB2c(createFake(ownerSeed()));
  const result = await b2c.listLessonRequests({ auth: OWNER, data: {} });
  assert.deepEqual(result.requests, []);
  assert.match(result.note, /Nothing asked yet/);
});

// ── marking progress ────────────────────────────────────────────────────────

test('the owner can mark a request planned, added or declined, and it is audited', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);
  const { key } = await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });

  const added = await b2c.setLessonRequestStatus({ auth: OWNER, data: { key, status: 'added' } });
  assert.equal(added.status, 'added');
  assert.equal(fake.store.get(`lessonRequests/${key}`).status, 'added');
  assert.equal(fake.audits.length, 1);
  assert.equal(fake.audits[0].action, 'lesson_request_status');

  // A lesson that now exists stops the learner asking again.
  const again = await ask(b2c, 'learner-2', { topic: 'Marginal costing', programme: 'B.Com' });
  assert.equal(again.status, 'added');
  assert.equal(again.alreadyAsked, true);
});

test('a bad status or an unknown request is refused, not quietly ignored', async () => {
  const fake = createFake(ownerSeed());
  const b2c = loadB2c(fake);
  const { key } = await ask(b2c, 'learner-1', { topic: 'Marginal costing', programme: 'B.Com' });

  await assert.rejects(
    () => b2c.setLessonRequestStatus({ auth: OWNER, data: { key, status: 'published' } }),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => b2c.setLessonRequestStatus({ auth: OWNER, data: { key: 'no--such-thing', status: 'planned' } }),
    (error) => error.code === 'not-found'
  );
  await assert.rejects(
    () => b2c.setLessonRequestStatus({ auth: learner('learner-1'), data: { key, status: 'planned' } }),
    (error) => error.code === 'permission-denied'
  );
});
