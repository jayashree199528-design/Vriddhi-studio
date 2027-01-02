// functions/lesson-retraction.test.js
//
// A published lesson can be wrong. Before this, the only way to take it down was
// to publish something else over it — the catalogue had no retraction path at
// all, and no undo. These tests pin the two owner actions:
//
//   unpublishLesson  — status archived, gone from the shelf, slug reserved
//   restoreLesson    — back to published, same URL, same publishedAt
//
// Entitlements are deliberately untouched: retracting one lesson must never
// change a learner's plan.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function createFake(seed = {}) {
  const store = new Map();
  const audits = [];
  for (const [collection, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) store.set(`${collection}/${id}`, { ...data });
  }

  function docRef(path) {
    return {
      id: path.split('/').pop(),
      path,
      get: async () => snapshotOf(path),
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

  function snapshotOf(path) {
    const value = store.get(path);
    return { id: path.split('/').pop(), exists: Boolean(value), data: () => (value ? { ...value } : undefined) };
  }

  function query(name) {
    const filters = [];
    const api = {
      where(field, op, value) {
        filters.push([field, op, value]);
        return api;
      },
      limit() {
        return api;
      },
      async get() {
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${name}/`))
          .filter(([, data]) => filters.every(([field, op, value]) => (op === '==' ? data[field] === value : false)))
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
        onRequest: (options, handler) => Object.assign(handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      return { onDocumentWritten: (options, handler) => Object.assign(async (event) => handler(event), { __handler: handler }) };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: (name) => ({ name, value: () => 'secret' }) };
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

const OWNER = { uid: 'owner-1', token: { email: 'owner@example.com' } };
const LEARNER = { uid: 'learner-1', token: { email: 'learner@example.com' } };

function publishedLesson(overrides = {}) {
  return {
    id: 'les-a',
    slug: 'b-com-microeconomics-price-elasticity',
    program: 'B.Com',
    subject: 'Microeconomics',
    topic: 'Price elasticity',
    module: 'Module 1 · Demand',
    semester: '3',
    status: 'published',
    version: 1,
    publishedAt: 1_700_000_000_000,
    scenes: [{ kind: 'intro', title: 'x', body: 'y' }],
    ...overrides,
  };
}

function fakeWith(lessonOverrides = {}, extra = {}) {
  return createFake({
    prepCatalog: { 'les-a': publishedLesson(lessonOverrides) },
    allowedUsers: { 'owner-1': { role: 'owner' }, 'learner-1': { role: 'none' } },
    ...extra,
  });
}

test('an owner can retract a published lesson, and it leaves the shelf', async () => {
  const fake = fakeWith();
  const b2c = loadB2c(fake);

  const result = await b2c.unpublishLesson({
    auth: OWNER,
    data: { lessonId: 'les-a', reason: 'Wrong worked example in scene 5' },
  });

  assert.deepEqual(
    { ok: result.ok, changed: result.changed, status: result.status },
    { ok: true, changed: true, status: 'archived' }
  );
  const stored = fake.store.get('prepCatalog/les-a');
  assert.equal(stored.status, 'archived');
  assert.equal(stored.slug, 'b-com-microeconomics-price-elasticity', 'the slug stays reserved for the lesson');
  assert.match(String(stored.archived.byUid), /owner-1/);
  assert.match(String(stored.archived.reason), /Wrong worked example/);
  assert.equal(fake.audits.length, 1, 'the retraction is audited');
  assert.equal(fake.audits[0].action, 'unpublish_lesson');
  assert.equal(fake.audits[0].from, 'published');
  assert.equal(fake.audits[0].to, 'archived');
});

test('a retracted lesson cannot be opened, whatever the learner paid', async () => {
  const fake = fakeWith();
  fake.store.set('entitlements/learner-1', {
    planId: 'annual', planName: 'Annual', validUntilMs: Date.now() + 86_400_000, usedThisMonth: 0,
    unlockedLessonIds: [], scopeSubject: '', scopeProgramme: '', scopeSemester: '',
  });
  const b2c = loadB2c(fake);
  await b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'les-a' } });

  const attempt = await b2c.getLesson({ auth: LEARNER, data: { lessonId: 'les-a' } }).then(
    () => 'opened',
    (error) => error.code
  );
  assert.equal(attempt, 'not-found', 'the deck is gone even for a paid learner');

  const entitlement = fake.store.get('entitlements/learner-1');
  assert.equal(entitlement.planId, 'annual', 'and their plan is untouched');
  assert.equal(entitlement.validUntilMs > Date.now(), true);
});

test('restoring puts the lesson back on its old slug and its old published date', async () => {
  const fake = fakeWith();
  const b2c = loadB2c(fake);
  await b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'les-a', reason: 'Typo' } });
  const archived = fake.store.get('prepCatalog/les-a');

  const restored = await b2c.restoreLesson({ auth: OWNER, data: { lessonId: 'les-a' } });
  const stored = fake.store.get('prepCatalog/les-a');

  assert.equal(restored.status, 'published');
  assert.equal(stored.status, 'published');
  assert.equal(stored.slug, archived.slug, 'the URL never moved');
  assert.equal(stored.publishedAt, 1_700_000_000_000, 'the shelf order is preserved');
  assert.equal(stored.archived, null, 'the archive marker is cleared');
  assert.equal(fake.audits.map((row) => row.action).join(','), 'unpublish_lesson,restore_lesson');
});

test('both actions can be repeated without changing anything twice', async () => {
  const fake = fakeWith();
  const b2c = loadB2c(fake);

  const first = await b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'les-a' } });
  const again = await b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(first.changed, true);
  assert.equal(again.changed, false, 'a second retraction is a no-op');
  assert.equal(fake.audits.length, 1, 'and it is not audited twice');

  await b2c.restoreLesson({ auth: OWNER, data: { lessonId: 'les-a' } });
  const restoredAgain = await b2c.restoreLesson({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(restoredAgain.changed, false);
});

test('a lesson can be found by its slug, because that is what the owner has to hand', async () => {
  const fake = fakeWith();
  const b2c = loadB2c(fake);

  const result = await b2c.unpublishLesson({
    auth: OWNER,
    data: { slug: 'b-com-microeconomics-price-elasticity' },
  });
  assert.equal(result.lessonId, 'les-a');
  assert.equal(fake.store.get('prepCatalog/les-a').status, 'archived');
});

test('only an owner can retract or restore', async () => {
  const fake = fakeWith();
  const b2c = loadB2c(fake);

  await assert.rejects(b2c.unpublishLesson({ data: { lessonId: 'les-a' } }), (error) => error.code === 'unauthenticated');
  await assert.rejects(
    b2c.unpublishLesson({ auth: LEARNER, data: { lessonId: 'les-a' } }),
    (error) => error.code === 'permission-denied'
  );
  await assert.rejects(
    b2c.restoreLesson({ auth: LEARNER, data: { lessonId: 'les-a' } }),
    (error) => error.code === 'permission-denied'
  );
  assert.equal(fake.store.get('prepCatalog/les-a').status, 'published');
  assert.equal(fake.audits.length, 0, 'a refused call writes nothing');
});

test('an unknown lesson is refused, and an archive of a non-published lesson is refused', async () => {
  const fake = fakeWith({ status: 'draft' });
  const b2c = loadB2c(fake);

  await assert.rejects(
    b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'nope' } }),
    (error) => error.code === 'not-found'
  );
  await assert.rejects(
    b2c.unpublishLesson({ auth: OWNER, data: { lessonId: 'les-a' } }),
    (error) => error.code === 'failed-precondition'
  );
  await assert.rejects(
    b2c.unpublishLesson({ auth: OWNER, data: {} }),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    b2c.restoreLesson({ auth: OWNER, data: { lessonId: 'les-a' } }),
    (error) => error.code === 'failed-precondition',
    'a draft is not archived, so there is nothing to restore'
  );
});

test('publishing a lesson again clears the archive marker', async () => {
  const fake = createFake({
    allowedUsers: { 'owner-1': { role: 'owner' } },
    prepCatalog: { 'les-a': publishedLesson({ status: 'archived', archived: { byUid: 'owner-1', reason: 'old' } }) },
    internalLessons: {
      'les-a': {
        id: 'les-a',
        program: 'B.Com',
        subject: 'Microeconomics',
        module: 'Module 1 · Demand',
        topic: 'Price elasticity',
        status: 'approved',
        slides: ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap'].map((kind) => ({
          kind, kicker: kind, title: `${kind} title`, body: `${kind} body`, narration: `${kind} narration`,
        })),
      },
    },
  });
  const b2c = loadB2c(fake);

  const published = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });
  const stored = fake.store.get('prepCatalog/les-a');
  assert.equal(stored.status, 'published');
  assert.equal(stored.archived, null);
  assert.equal(stored.slug, 'b-com-microeconomics-price-elasticity', 'republishing keeps the reserved slug');
  assert.equal(published.version, 2, 'and bumps the version');
});

test('the index drops a retracted lesson and takes it back on restore, with no manual rebuild', async () => {
  // The course code lives at the end of the module name, e.g. "Module 1 · Demand (BCSE104)".
  const lesson = publishedLesson({ branch: 'CSE', module: 'Module 1 · Demand (BCSE104)', freePreview: true });
  const fake = fakeWith(lesson);
  const b2c = loadB2c(fake);

  // A live v4 index that already lists the lesson: one course, the free card, the code.
  const bucket = require('./catalog-index-logic.js').bucketOf('les-a');
  fake.store.set('catalogIndex/summary', {
    version: 4,
    courses: {
      B_Com__CSE__Microeconomics: {
        program: 'B.Com', branch: 'CSE', subject: 'Microeconomics', count: 1, bySemester: { 3: 1 },
      },
    },
    showcase: { 'B.Com': { id: 'les-a', slug: lesson.slug, program: 'B.Com' } },
    featured: [{ id: 'les-a', publishedAt: lesson.publishedAt }],
    codes: { CSE: { BCSE104: 1 } },
  });
  fake.store.set(`catalogIndex/lessons-${bucket}`, {
    lessons: { 'les-a': { id: 'les-a', slug: lesson.slug, program: 'B.Com' } },
  });

  const event = (before, after) => ({
    params: { lessonId: 'les-a' },
    data: {
      before: { exists: Boolean(before), data: () => before },
      after: { exists: Boolean(after), data: () => after },
    },
  });

  // The trigger fires on the write unpublishLesson just made.
  const archived = { ...lesson, status: 'archived' };
  await b2c.indexCatalogLesson(event(lesson, archived));

  const afterRetraction = fake.store.get('catalogIndex/summary');
  assert.deepEqual(afterRetraction.courses, {}, 'the retracted lesson stops counting in its course');
  assert.deepEqual(afterRetraction.showcase, {}, 'the free card is withdrawn, not left pointing at a 404');
  assert.deepEqual(afterRetraction.featured, []);
  assert.deepEqual(afterRetraction.codes, {});
  assert.deepEqual(fake.store.get(`catalogIndex/lessons-${bucket}`).lessons, {}, 'and it leaves the lesson buckets');

  // Restoring writes the same fields back: no second rebuild, no lost counts.
  await b2c.indexCatalogLesson(event(archived, lesson));
  const afterRestore = fake.store.get('catalogIndex/summary');
  assert.equal(afterRestore.courses.B_Com__CSE__Microeconomics.count, 1);
  assert.equal(afterRestore.courses.B_Com__CSE__Microeconomics.bySemester[3], 1);
  assert.equal(afterRestore.codes.CSE.BCSE104, 1);
  assert.equal(afterRestore.showcase['B.Com'].id, 'les-a');
  assert.equal(fake.store.get(`catalogIndex/lessons-${bucket}`).lessons['les-a'].slug, lesson.slug);
});
