// functions/learner-leads.test.js
//
// "The leads are not being collected" was half true and half invisible.
//
// A lead row only existed if the BROWSER called saveLearnerProfile at signup.
// Google sign-in never sends that form, and the call was fired and forgotten, so
// a blocked request or a closed tab lost the student with no trace — while
// Firebase Auth happily held the account. The owner's calling sheet could say
// "no leads yet" with twenty students in the project.
//
// These tests pin the repair: every signed-in account can materialise its own row
// from the verified token, and the owner can pull the accounts that already exist
// in Auth into the list. Neither path invents a phone number, and neither
// overwrites a profile the learner actually completed.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const OWNER = { uid: 'owner-1', token: { email: 'owner@example.com' } };
const LEARNER = { uid: 'learner-1', token: { email: 'ananya@example.com', name: 'Ananya Rao' } };

function createFake(seed = {}) {
  const store = new Map();
  store.set('allowedUsers/owner-1', { role: 'owner' });
  for (const [path, value] of Object.entries(seed)) store.set(path, value);
  const audit = [];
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
      add: async (data) => { audit.push({ collection: name, ...data }); return { id: `audit-${audit.length}` }; },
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
  return { db, store, audit, FieldValue };
}

function loadB2c(fake, { users = [], listUsersError = null } = {}) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  const listCalls = [];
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
      return {
        getAuth: () => ({
          listUsers: async (pageSize) => {
            listCalls.push(pageSize);
            if (listUsersError) throw new Error(listUsersError);
            return { users, pageToken: undefined };
          },
        }),
      };
    }
    return originalLoad.apply(this, arguments);
  };
  const modulePath = require.resolve('./b2c.js');
  delete require.cache[modulePath];
  try {
    const loaded = require('./b2c.js');
    loaded.__listCalls = listCalls;
    return loaded;
  } finally {
    Module._load = originalLoad;
  }
}

test('a signed-in account with no profile still becomes a lead', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake);

  const result = await b2c.ensureMyLead({ auth: LEARNER, data: {} });
  assert.equal(result.created, true);
  assert.equal(result.profileComplete, false, 'a new row is honest about having no phone number yet');

  const row = fake.store.get('learnerProfiles/learner-1');
  assert.equal(row.email, 'ananya@example.com', 'the email comes from the verified token, never the request body');
  assert.equal(row.name, 'Ananya Rao');
  assert.ok(row.createdAt, 'createdAt is set, or the console could never sort it');
});

test('ensureMyLead never overwrites a profile the learner completed', async () => {
  const fake = createFake({
    'learnerProfiles/learner-1': { uid: 'learner-1', email: 'ananya@example.com', phone: '+919876543210', college: 'Mysore College', semester: 3, createdAt: { toMillis: () => 1 } },
  });
  const b2c = loadB2c(fake);

  const result = await b2c.ensureMyLead({ auth: { ...LEARNER, token: { email: 'other@example.com' } }, data: {} });
  assert.equal(result.created, false);
  assert.equal(result.profileComplete, true);
  const row = fake.store.get('learnerProfiles/learner-1');
  assert.equal(row.email, 'ananya@example.com', 'the stored lead is left exactly as it was');
  assert.equal(row.phone, '+919876543210');
});

test('ensureMyLead is idempotent, so a page can call it on every sign-in', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake);
  await b2c.ensureMyLead({ auth: LEARNER, data: {} });
  const first = fake.store.get('learnerProfiles/learner-1');
  await b2c.ensureMyLead({ auth: LEARNER, data: {} });
  assert.deepEqual(fake.store.get('learnerProfiles/learner-1'), first, 'a second call changes nothing');
});

test('only an owner can import the accounts that already exist', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake, { users: [] });
  await assert.rejects(
    () => b2c.importExistingLeads({ auth: LEARNER, data: {} }),
    (error) => error.code === 'permission-denied'
  );
});

test('importing existing accounts writes the missing rows and keeps the completed ones', async () => {
  const fake = createFake({
    'learnerProfiles/known-user': { uid: 'known-user', email: 'known@example.com', phone: '+919876543210', college: 'RV College', semester: 2 },
  });
  const b2c = loadB2c(fake, {
    users: [
      { uid: 'known-user', email: 'known@example.com', displayName: 'Known Student' },
      { uid: 'google-user', email: 'g@example.com', displayName: 'Google Student' },
      { uid: 'no-email-user', email: undefined, displayName: '' },
    ],
  });

  const result = await b2c.importExistingLeads({ auth: OWNER, data: {} });
  assert.equal(result.accounts, 3);
  assert.equal(result.created, 2, 'only the accounts with no profile get a row');
  assert.equal(result.existingKept, 1);

  assert.equal(fake.store.get('learnerProfiles/known-user').phone, '+919876543210', 'a completed profile is untouched');
  const imported = fake.store.get('learnerProfiles/google-user');
  assert.equal(imported.email, 'g@example.com');
  assert.equal(imported.name, 'Google Student');
  assert.equal(imported.phone, undefined, 'no phone number is ever invented');
  assert.equal(imported.source, 'account-import');
  assert.ok(imported.createdAt);

  // Every owner action lands in the audit trail.
  assert.equal(fake.audit.filter((row) => row.action === 'import_existing_leads').length, 1);
});

test('the import is bounded, and says so rather than silently stopping', async () => {
  const fake = createFake();
  const users = Array.from({ length: 260 }, (_, index) => ({ uid: `u${index}`, email: `u${index}@example.com`, displayName: '' }));
  const b2c = loadB2c(fake, { users });

  const result = await b2c.importExistingLeads({ auth: OWNER, data: {} });
  assert.equal(result.created, 200, 'one press creates at most 200 rows');
  assert.equal(result.truncated, true, 'and the console is told to press again');
});

test('an unreadable account list is reported, not swallowed', async () => {
  const fake = createFake();
  const b2c = loadB2c(fake, { listUsersError: 'permission denied on identitytoolkit' });
  await assert.rejects(
    () => b2c.importExistingLeads({ auth: OWNER, data: {} }),
    (error) => error.code === 'internal' && /identitytoolkit/.test(error.message)
  );
});

test('the lead list marks which rows still need a phone number', async () => {
  const fake = createFake({
    'learnerProfiles/complete': { email: 'a@example.com', phone: '+919876543210', createdAt: { toMillis: () => 2 } },
    'learnerProfiles/stub': { email: 'b@example.com', source: 'account', createdAt: { toMillis: () => 1 } },
  });
  const b2c = loadB2c(fake);
  const payload = await b2c.listLearnerProfiles({ auth: OWNER, data: {} });
  assert.equal(payload.profiles.length, 2);
  assert.equal(payload.withProfile, 1, 'the console can say "2 accounts, 1 with a full profile"');
  const stub = payload.profiles.find((lead) => lead.email === 'b@example.com');
  assert.equal(stub.profileComplete, false);
  assert.equal(stub.source, 'account');
});
