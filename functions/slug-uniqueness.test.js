// functions/slug-uniqueness.test.js
//
// A lesson slug is built from programme + subject + the MODULE-level topic, so
// every sibling subtopic of one module produces the same base slug. Published
// as-is, 5,324 seeded lessons produce only 3,772 distinct slugs, and
// `getLessonPreview` resolves a slug to ONE arbitrary document — so the free
// teaser can play a different lesson than the card the learner tapped.
//
// These tests pin the rule that fixes it: one unique slug per lesson, assigned
// deterministically, identically by the seed tool, the publish callable and the
// repair script.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const {
  planCatalogSlugs,
  allocateCatalogSlug,
  suffixedCatalogSlug,
  catalogSlugSuffix,
  toCatalogEntry,
  lessonSlug,
} = require('./b2c-logic');
const { planRepair, collisionSummary } = require('../tools/repair-catalog-slugs.js');

// ── the rule ────────────────────────────────────────────────────────────────

test('siblings that share a base slug get one bare slug and stable suffixed ones', () => {
  const entries = [
    { id: 'apt-m11-t2', slug: 'apt-logical-reasoning' },
    { id: 'apt-m11-t1', slug: 'apt-logical-reasoning' },
    { id: 'apt-m11-t3', slug: 'apt-logical-reasoning' },
  ];
  const plan = planCatalogSlugs(entries);

  assert.equal(plan.get('apt-m11-t1'), 'apt-logical-reasoning', 'the lowest id keeps the bare slug');
  assert.equal(plan.get('apt-m11-t2'), `apt-logical-reasoning-${catalogSlugSuffix('apt-m11-t2')}`);
  assert.equal(new Set(plan.values()).size, 3, 'every lesson has its own slug');
});

test('the plan does not depend on the order the lessons arrive in', () => {
  const entries = [
    { id: 'b', slug: 'same' },
    { id: 'a', slug: 'same' },
    { id: 'c', slug: 'other' },
  ];
  const forward = planCatalogSlugs(entries);
  const backward = planCatalogSlugs([...entries].reverse());

  for (const id of ['a', 'b', 'c']) assert.equal(forward.get(id), backward.get(id));
});

test('the suffix is stable for a lesson id and different across ids', () => {
  assert.equal(catalogSlugSuffix('les-1'), catalogSlugSuffix('les-1'));
  assert.notEqual(catalogSlugSuffix('les-1'), catalogSlugSuffix('les-2'));
  assert.equal(catalogSlugSuffix('les-1').length, 6);
});

test('a suffixed slug always fits the 160-character cap', () => {
  const longBase = 'x'.repeat(159);
  const slug = suffixedCatalogSlug(longBase, 'les-long');
  assert.equal(slug.length, 160);
  assert.ok(slug.endsWith(catalogSlugSuffix('les-long')), 'the suffix survives the trim');
});

test('allocateCatalogSlug keeps a free slug and suffixes a taken one', () => {
  assert.equal(allocateCatalogSlug('pointers', 'les-a', {}), 'pointers');
  assert.equal(allocateCatalogSlug('pointers', 'les-a', { pointers: 'les-a' }), 'pointers', 'my own slug is not a clash');
  const taken = { pointers: 'les-b' };
  const slug = allocateCatalogSlug('pointers', 'les-a', taken);
  assert.equal(slug, `pointers-${catalogSlugSuffix('les-a')}`);
  // A second clash extends the suffix rather than reusing the URL.
  const longer = allocateCatalogSlug('pointers', 'les-a', { ...taken, [slug]: 'les-c' });
  assert.notEqual(longer, slug);
  assert.match(longer, /^pointers-[0-9a-f]{8}$/);
});

// ── the real corpus ─────────────────────────────────────────────────────────

test('every lesson in content/seed gets its own slug', () => {
  const dir = path.join(__dirname, '..', 'content', 'seed');
  const byId = new Map();
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('-lessons.json'))) {
    const seed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const lesson of seed.lessons || []) if (!byId.has(lesson.id)) byId.set(lesson.id, lesson);
  }
  const entries = [...byId.values()].map((lesson) => {
    const entry = toCatalogEntry(lesson);
    return { id: entry.id, slug: entry.slug };
  });

  const before = collisionSummary(entries);
  assert.ok(before.sharedSlugs > 0, 'the corpus really does have shared base slugs — this is the bug being fixed');

  const plan = planCatalogSlugs(entries);
  assert.equal(new Set(plan.values()).size, entries.length, 'one unique slug per lesson after planning');
  assert.equal(plan.size, entries.length, 'every lesson is in the plan');
  for (const [id, slug] of plan) assert.ok(slug && slug.length <= 160, `${id} has a usable slug`);
});

test('re-running the plan over repaired documents changes nothing (the repair is idempotent)', () => {
  const documents = [
    { id: 'm-t1', slug: 'module-topic' },
    { id: 'm-t2', slug: 'module-topic' },
    { id: 'm-t3', slug: 'module-topic' },
  ];
  const first = planRepair(documents, { planCatalogSlugs });
  assert.equal(first.length, 2, 'the bare slug stays, two lessons are re-slugged');

  const repaired = documents.map((doc) => {
    const change = first.find((item) => item.id === doc.id);
    return change ? { ...doc, slug: change.after } : doc;
  });
  assert.equal(planRepair(repaired, { planCatalogSlugs }).length, 0, 'a second run writes nothing');
  assert.equal(new Set(repaired.map((doc) => doc.slug)).size, 3);
});

test('the repair leaves a lesson that already owns its slug alone', () => {
  const documents = [
    { id: 'solo-a', slug: 'unique-one' },
    { id: 'solo-b', slug: 'unique-two' },
  ];
  assert.deepEqual(planRepair(documents, { planCatalogSlugs }), []);
  assert.equal(collisionSummary(documents).sharedSlugs, 0);
});

// ── the publish callable ────────────────────────────────────────────────────

function createFake(seed = {}) {
  const store = new Map();
  for (const [collection, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) store.set(`${collection}/${id}`, { ...data });
  }

  function docRef(path) {
    return {
      id: path.split('/').pop(),
      path,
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
      limit() {
        return api;
      },
      orderBy() {
        return api;
      },
      async get() {
        const docs = [...store.entries()]
          .filter(([docPath]) => docPath.startsWith(`${name}/`))
          .filter(([, data]) => filters.every(([field, op, value]) => (op === '==' ? data[field] === value : false)))
          .map(([docPath, data]) => ({ id: docPath.slice(name.length + 1), data: () => ({ ...data }) }));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
    return api;
  }

  return {
    store,
    db: {
      collection: (name) => ({ doc: (id) => docRef(`${name}/${id}`), ...query(name) }),
      runTransaction: async (fn) => fn({
        get: (ref) => ref.get(),
        set: (ref, data, options) => ref.set(data, options),
        update: (ref, data) => ref.update(data),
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

function internalLesson(id, topic, overrides = {}) {
  const slides = ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap'].map((kind) => ({
    kind,
    kicker: kind,
    title: `${topic} ${kind}`,
    body: `${topic} explained in the ${kind} scene with a worked step.`,
    narration: `Narration for ${topic} ${kind}.`,
    animation: { visualType: 'concept-map', visualLabels: [topic] },
  }));
  return {
    id,
    program: 'B.E. / B.Tech',
    branch: 'CSE',
    subject: 'Problem Solving through C Programming',
    module: 'Module 4 · Pointers',
    topic,
    slides,
    status: 'approved',
    authorUid: 'author-1',
    ...overrides,
  };
}

const OWNER = { uid: 'owner-1', token: { email: 'owner@example.com' } };

test('publishing two lessons that share a base slug gives them two different slugs', async () => {
  const fake = createFake({ allowedUsers: { 'owner-1': { role: 'owner' } } });
  const b2c = loadB2c(fake);

  // The internal lesson docs are written the way the Studio writes them.
  fake.store.set('internalLessons/les-a', internalLesson('les-a', 'Pointers fundamentals'));
  fake.store.set('internalLessons/les-b', internalLesson('les-b', 'Pointers fundamentals'));

  const a = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });
  const b = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-b' } });

  assert.equal(a.slug, lessonSlug(internalLesson('les-a', 'Pointers fundamentals')), 'the first publish takes the bare slug');
  assert.equal(b.slug, `${a.slug}-${catalogSlugSuffix('les-b')}`, 'the second gets the stable suffix');
  assert.notEqual(a.catalogId, b.catalogId);
  assert.equal(fake.store.get(`prepCatalog/${a.catalogId}`).slug, a.slug);
  assert.equal(fake.store.get(`prepCatalog/${b.catalogId}`).slug, b.slug);
  assert.equal(a.requireReview, false, 'the review gate is a setting, off by default for the B2C owner');
});

test('re-publishing a lesson keeps its document, its slug and bumps the version', async () => {
  const fake = createFake({ allowedUsers: { 'owner-1': { role: 'owner' } } });
  fake.store.set('internalLessons/les-a', internalLesson('les-a', 'Pointers fundamentals'));
  const b2c = loadB2c(fake);

  const first = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });
  const second = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });

  assert.equal(second.catalogId, first.catalogId, 'one catalogue document per lesson');
  assert.equal(second.slug, first.slug, 'the published URL never moves');
  assert.equal(second.version, 2);
  assert.equal(fake.store.get(`prepCatalog/${first.catalogId}`).version, 2);
});

test('a published slug is never stolen by a later lesson with the same base', async () => {
  const fake = createFake({ allowedUsers: { 'owner-1': { role: 'owner' } } });
  fake.store.set('internalLessons/les-a', internalLesson('les-a', 'Pointers fundamentals'));
  fake.store.set('internalLessons/les-b', internalLesson('les-b', 'Pointers fundamentals'));
  const b2c = loadB2c(fake);

  const a = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });
  const b = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-b' } });
  const aAgain = await b2c.publishLessonToCatalog({ auth: OWNER, data: { lessonId: 'les-a' } });

  assert.equal(aAgain.slug, a.slug);
  assert.notEqual(aAgain.slug, b.slug);
  assert.equal(fake.store.get('prepCatalog/les-b').slug, b.slug, 'the document id is the lesson id');
});
