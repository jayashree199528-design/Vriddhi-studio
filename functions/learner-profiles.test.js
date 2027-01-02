// functions/learner-profiles.test.js
//
// The owner console orders leads by `createdAt` and shows their signup date.
// A profile written without `createdAt` would never sort correctly and would
// render "—" in the CSV. The lead list is capped at 200, so its `truncated`
// flag must use the same number or the console lies about its own cap.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const VALID_PROFILE = {
  name: 'Ananya Rao',
  phone: '9876543210',
  programme: 'B.Com',
  college: 'Mysore College',
  branch: 'Commerce',
  semester: 3,
};

function createFake() {
  const store = new Map();
  store.set('allowedUsers/owner', { role: 'owner' });
  let clock = 0;
  const FieldValue = { serverTimestamp: () => ({ __ts: ++clock }), increment: (n) => n };

  function docOf(path) {
    return {
      get: async () => {
        const value = store.get(path);
        return { exists: Boolean(value), id: path.split('/').pop(), data: () => (value ? { ...value } : undefined) };
      },
      set: async (data, options = {}) => {
        const existing = store.get(path) || {};
        store.set(path, options.merge ? { ...existing, ...data } : { ...data });
      },
    };
  }

  const db = {
    collection: (name) => ({
      doc: (id) => docOf(`${name}/${id}`),
      orderBy: () => ({
        limit: (n) => ({
          get: async () => {
            const docs = [...store.entries()]
              .filter(([path]) => path.startsWith(`${name}/`))
              .map(([path, data]) => ({ id: path.split('/').pop(), data: () => ({ ...data }) }));
            return { size: Math.min(docs.length, n), docs: docs.slice(0, n) };
          },
        }),
      }),
    }),
    runTransaction: async (fn) => fn({
      get: (ref) => ref.get(),
      set: (ref, data, options) => ref.set(data, options),
    }),
  };
  return { db, store, FieldValue };
}

function loadB2c(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return { getFirestore: () => fake.db, FieldValue: fake.FieldValue, FieldPath: { documentId: () => '__id__' } };
    }
    if (has(request, 'firebase-functions/v2/https')) {
      return {
        HttpsError: class HttpsError extends Error {
          constructor(code, message) { super(message); this.code = code; }
        },
        onCall: (options, handler) => Object.assign(async (request) => handler(request), { __handler: handler }),
        onRequest: (options, handler) => Object.assign(async () => handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      return { onDocumentWritten: (options, handler) => Object.assign(async (event) => handler(event), { __handler: handler }) };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: (name) => ({ name, value: () => `secret-${name}` }) };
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

test('saveLearnerProfile writes createdAt once and never overwrites it on later edits', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake);
  const auth = { uid: 'learner-1', token: { email: 'ananya@example.com' } };

  await b2c.saveLearnerProfile({ auth, data: VALID_PROFILE });
  const first = fake.store.get('learnerProfiles/learner-1');
  assert.ok(first.createdAt, 'createdAt is present on the first save');
  assert.ok(first.updatedAt);
  assert.equal(first.email, 'ananya@example.com');

  await b2c.saveLearnerProfile({ auth, data: { ...VALID_PROFILE, college: 'New College' } });
  const second = fake.store.get('learnerProfiles/learner-1');
  assert.deepEqual(second.createdAt, first.createdAt, 'createdAt stays the original signup time');
  assert.notDeepEqual(second.updatedAt, first.updatedAt, 'updatedAt advances');
  assert.equal(second.college, 'New College');
});

test('listLearnerProfiles reports truncation at its real 200-row cap', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake);
  for (let i = 0; i < 199; i += 1) {
    fake.store.set(`learnerProfiles/u${i}`, { createdAt: { toMillis: () => i }, email: `u${i}@example.com` });
  }
  const under = await b2c.listLearnerProfiles({ auth: { uid: 'owner', token: {} }, data: {} });
  assert.equal(under.profiles.length, 199);
  assert.equal(under.truncated, false);

  fake.store.set('learnerProfiles/u199', { createdAt: { toMillis: () => 199 }, email: 'u199@example.com' });
  const atCap = await b2c.listLearnerProfiles({ auth: { uid: 'owner', token: {} }, data: {} });
  assert.equal(atCap.profiles.length, 200);
  assert.equal(atCap.truncated, true);
});
