// functions/studio.test.js
//
// Runs the Content Studio callables against a counting in-memory Firestore.
//
// The budgets pinned at the bottom are billing facts. The Studio is staff-only,
// but its screens are exactly where an unbounded query hides ("all curricula",
// "all courses"), so a read regression is a test failure like any other.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const SEED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'content', 'btech-cse-model-2024.json'), 'utf8'));

// ── counting Firestore (the subset the Studio uses) ─────────────────────────

function createFirestore(seedDocs = {}) {
  const store = new Map();
  const metrics = { reads: 0, writes: 0, queries: 0, transactions: 0 };
  let autoId = 0;
  for (const [collection, docs] of Object.entries(seedDocs)) {
    for (const [id, data] of Object.entries(docs)) {
      store.set(`${collection}/${id}`, JSON.parse(JSON.stringify(data)));
    }
  }

  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  function applyWrite(path, data, options = {}) {
    metrics.writes += 1;
    const existing = store.get(path);
    store.set(path, options.merge && existing ? { ...existing, ...clone(data) } : clone(data));
  }

  function snapshotOf(path) {
    const data = store.get(path);
    return {
      id: path.split('/').pop(),
      ref: { path, id: path.split('/').pop() },
      exists: Boolean(data),
      data: () => clone(data),
    };
  }

  class Query {
    constructor(name, filters = [], ordering = null, max = null) {
      this.path = name;
      this.filters = filters;
      this.ordering = ordering;
      this.max = max;
    }
    where(field, op, value) {
      assert.equal(op, '==', 'the studio fake only implements equality filters');
      return new Query(this.path, [...this.filters, [field, value]], this.ordering, this.max);
    }
    orderBy(field, direction = 'asc') {
      return new Query(this.path, this.filters, [field, direction], this.max);
    }
    limit(count) {
      return new Query(this.path, this.filters, this.ordering, count);
    }
    async get() {
      metrics.queries += 1;
      let rows = [...store.entries()]
        .filter(([path]) => path.startsWith(`${this.path}/`) && !path.slice(this.path.length + 1).includes('/'))
        .map(([path, data]) => ({ id: path.slice(this.path.length + 1), data }))
        .filter((row) => this.filters.every(([field, value]) => row.data[field] === value));
      if (this.ordering) {
        const [field, direction] = this.ordering;
        rows.sort((left, right) => {
          const a = left.data[field];
          const b = right.data[field];
          const compared = a < b ? -1 : a > b ? 1 : 0;
          return direction === 'desc' ? -compared : compared;
        });
      }
      if (this.max !== null) rows = rows.slice(0, this.max);
      metrics.reads += rows.length;
      const docs = rows.map((row) => ({
        id: row.id,
        exists: true,
        data: () => clone(row.data),
        ref: { path: `${this.path}/${row.id}`, id: row.id },
      }));
      return { docs, size: docs.length, empty: docs.length === 0, forEach: (fn) => docs.forEach(fn) };
    }
    doc(id) {
      // Firestore generates an id when `doc()` is called without one, and the
      // audit log depends on that.
      const documentId = id === undefined ? `auto-${++autoId}` : id;
      return docRef(`${this.path}/${documentId}`);
    }
    async add(data) {
      const id = `auto-${++autoId}`;
      applyWrite(`${this.path}/${id}`, data);
      return docRef(`${this.path}/${id}`);
    }
  }

  function collectionApi(name) {
    return new Query(name);
  }

  function docRef(fullPath) {
    return {
      id: fullPath.split('/').pop(),
      path: fullPath,
      collection: (sub) => collectionApi(`${fullPath}/${sub}`),
      async get() {
        metrics.reads += 1;
        return snapshotOf(fullPath);
      },
      async set(data, options) { applyWrite(fullPath, data, options); return {}; },
      async update(data) {
        assert.ok(store.has(fullPath), `update on a missing document: ${fullPath}`);
        applyWrite(fullPath, data, { merge: true });
        return {};
      },
      async create(data) {
        assert.ok(!store.has(fullPath), `create on an existing document: ${fullPath}`);
        applyWrite(fullPath, data);
        return {};
      },
    };
  }

  const db = {
    collection: (name) => collectionApi(name),
    async runTransaction(fn) {
      metrics.transactions += 1;
      const transaction = {
        async get(ref) {
          metrics.reads += 1;
          return snapshotOf(ref.path);
        },
        set: (ref, data, options) => { applyWrite(ref.path, data, options); },
        update: (ref, data) => {
          assert.ok(store.has(ref.path), `transaction.update on a missing document: ${ref.path}`);
          applyWrite(ref.path, data, { merge: true });
        },
        create: (ref, data) => {
          assert.ok(!store.has(ref.path), `transaction.create on an existing document: ${ref.path}`);
          applyWrite(ref.path, data);
        },
        delete: (ref) => {
          assert.ok(store.has(ref.path), `transaction.delete on a missing document: ${ref.path}`);
          metrics.writes += 1;
          store.delete(ref.path);
        },
      };
      return fn(transaction);
    },
  };

  return { db, store, metrics, reset: () => { metrics.reads = 0; metrics.writes = 0; metrics.queries = 0; metrics.transactions = 0; } };
}

// ── module interception ─────────────────────────────────────────────────────

function loadStudio(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: {
          serverTimestamp: () => '__serverTimestamp__',
          increment: (by) => ({ __increment: by }),
        },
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
        onCall: (options, handler) => Object.assign(async (request) => handler(request), { __options: options, __handler: handler }),
      };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: (name) => ({ name, value: () => `secret-${name}` }) };
    }
    return originalLoad.apply(this, arguments);
  };
  const modulePath = require.resolve('./studio.js');
  delete require.cache[modulePath];
  const logicPath = require.resolve('./logic.js');
  delete require.cache[logicPath];
  const loaded = require('./studio.js');
  Module._load = originalLoad;
  return loaded;
}

function seedDb({ role = 'owner', extra = {} } = {}) {
  return {
    allowedUsers: { 'user-1': { role } },
    ...extra,
  };
}

function request(data = {}, uid = 'user-1') {
  return { auth: uid ? { uid, token: { email: `${uid}@vriddhi.studio` } } : null, data };
}

const OWNER = 'user-1';

async function savedStudio({ role = 'owner', seed = SEED, extra = {} } = {}) {
  const fake = createFirestore(seedDb({ role, extra }));
  const studio = loadStudio(fake);
  await studio.saveCurriculum(request({
    curriculum: seed.curriculum,
    terms: seed.terms,
    courses: seed.courses,
    taxonomy: seed.taxonomy,
  }));
  fake.reset();
  return { fake, studio };
}

// ── authorization ──────────────────────────────────────────────────────────

test('an author can read the catalogue but cannot save or publish', async () => {
  const fake = createFirestore(seedDb({ role: 'author' }));
  const studio = loadStudio(fake);
  await assert.rejects(
    () => studio.saveCurriculum(request({ curriculum: SEED.curriculum, terms: SEED.terms, courses: SEED.courses })),
    (error) => error.code === 'permission-denied'
  );
  await assert.rejects(
    () => studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id })),
    (error) => error.code === 'permission-denied'
  );
});

test('an account without a role cannot read the Studio at all', async () => {
  const fake = createFirestore({ allowedUsers: {} });
  const studio = loadStudio(fake);
  await assert.rejects(
    () => studio.getStudioBootstrap(request({}, 'stranger')),
    (error) => error.code === 'permission-denied'
  );
});

test('signed-out requests are rejected before any Firestore read', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  await assert.rejects(
    () => studio.getStudioBootstrap({ auth: null, data: {} }),
    (error) => error.code === 'unauthenticated'
  );
  assert.equal(fake.metrics.reads, 0);
});

// ── save ────────────────────────────────────────────────────────────────────

test('saving the full seed writes the curriculum, 8 terms, 40 courses, taxonomy and an audit event', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  const result = await studio.saveCurriculum(request({
    curriculum: SEED.curriculum,
    terms: SEED.terms,
    courses: SEED.courses,
    taxonomy: SEED.taxonomy,
  }));

  assert.equal(result.curriculumId, 'generic-btech-cse-model-2024-v1');
  assert.equal(result.revision, 1);
  assert.equal(result.terms, 8);
  assert.equal(result.courses, 40);
  assert.equal(result.coverage.verified, 0);
  assert.match(result.coverage.claim, /not fully checked/i);

  assert.ok(fake.store.has('curricula/generic-btech-cse-model-2024-v1'));
  assert.ok(fake.store.has('curricula/generic-btech-cse-model-2024-v1/terms/sem-1'));
  assert.ok(fake.store.has('curricula/generic-btech-cse-model-2024-v1/courses/cse101'));
  assert.ok(fake.store.has('catalogTaxonomy/current'));
  assert.equal(fake.store.get('curricula/generic-btech-cse-model-2024-v1').status, 'draft');
  assert.equal(fake.store.get('curricula/generic-btech-cse-model-2024-v1').courseCount, 40);

  const audit = [...fake.store.entries()].filter(([key]) => key.startsWith('catalogAudit/'));
  assert.equal(audit.length, 1);
  assert.equal(audit[0][1].action, 'save_curriculum');
  assert.equal(audit[0][1].courses, 40);
});

test('an invalid curriculum is rejected with the validator’s reason and writes nothing', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  const broken = JSON.parse(JSON.stringify(SEED));
  broken.courses[0].termId = 'sem-99';

  await assert.rejects(
    () => studio.saveCurriculum(request({ curriculum: broken.curriculum, terms: broken.terms, courses: broken.courses })),
    (error) => error.code === 'invalid-argument' && /unknown term/i.test(error.message)
  );
  assert.equal(fake.metrics.writes, 0);
});

test('a verified syllabus without evidence is refused on save', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  const claimed = JSON.parse(JSON.stringify(SEED));
  claimed.courses[0].syllabus = { verified: true, verifiedBy: '', verifiedAt: '', sourceRef: '' };

  await assert.rejects(
    () => studio.saveCurriculum(request({ curriculum: claimed.curriculum, terms: claimed.terms, courses: claimed.courses })),
    (error) => error.code === 'invalid-argument' && /missing the reviewer/i.test(error.message)
  );
});

test('a stale expectedRevision is rejected instead of overwriting another tab', async () => {
  const { studio } = await savedStudio();
  const second = JSON.parse(JSON.stringify(SEED));
  second.curriculum.versionLabel = 'MODEL-2025';

  await studio.saveCurriculum(request({
    curriculum: second.curriculum,
    terms: second.terms,
    courses: second.courses,
    expectedRevision: 1,
  }));
  await assert.rejects(
    () => studio.saveCurriculum(request({
      curriculum: second.curriculum,
      terms: second.terms,
      courses: second.courses,
      expectedRevision: 1,
    })),
    (error) => error.code === 'failed-precondition' && /another tab/i.test(error.message)
  );
});

test('removing a course deletes its document rather than leaving an orphan', async () => {
  const { fake, studio } = await savedStudio();
  const trimmed = JSON.parse(JSON.stringify(SEED));
  trimmed.courses = trimmed.courses.filter((course) => course.id !== 'mec101');
  const result = await studio.saveCurriculum(request({
    curriculum: trimmed.curriculum,
    terms: trimmed.terms,
    courses: trimmed.courses,
  }));
  assert.equal(result.staleRemoved, 1);
  assert.equal(fake.store.has('curricula/generic-btech-cse-model-2024-v1/courses/mec101'), false);
});

test('a course with no code yet is not silently excluded from reads or publishes', async () => {
  // Firestore's orderBy omits documents where the ordered field is missing, so
  // ordering courses by `code` would hide a half-written course and then drop it
  // from the published snapshot.
  const { studio, fake } = await savedStudio();
  const draft = JSON.parse(JSON.stringify(SEED));
  draft.courses[0].code = '';
  draft.courses[0].name = 'Untitled Semester 1 course';
  await studio.saveCurriculum(request({ curriculum: draft.curriculum, terms: draft.terms, courses: draft.courses }));

  const detail = await studio.getCurriculum(request({ curriculumId: draft.curriculum.id }));
  assert.equal(detail.courses.length, 40);
  assert.ok(detail.courses.some((course) => course.name === 'Untitled Semester 1 course'));

  await studio.publishCurriculum(request({ curriculumId: draft.curriculum.id }));
  const structure = fake.store.get(`catalogSnapshots/structure__${draft.curriculum.id}`);
  assert.equal(structure.courses.length, 40, 'a course without a code must still be published');
});

test('a published curriculum cannot be edited, only versioned', async () => {
  const { studio } = await savedStudio();
  await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));
  await assert.rejects(
    () => studio.saveCurriculum(request({ curriculum: SEED.curriculum, terms: SEED.terms, courses: SEED.courses })),
    (error) => error.code === 'failed-precondition' && /published and cannot be edited/i.test(error.message)
  );
});

// ── publish ────────────────────────────────────────────────────────────────

test('publishing compiles the structure and taxonomy snapshots and records the audit event', async () => {
  const { fake, studio } = await savedStudio();
  const result = await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));

  assert.equal(result.unchanged, false);
  assert.equal(result.version, 1);
  assert.equal(result.visibility, 'internal');

  const structure = fake.store.get(`catalogSnapshots/structure__${SEED.curriculum.id}`);
  assert.equal(structure.status, 'published');
  assert.equal(structure.visibility, 'internal', 'an internal outline is not public by accident');
  assert.equal(structure.courses.length, 40);
  assert.equal(structure.coverage.verified, 0);
  assert.equal(structure.contentHash.length, 64);

  const taxonomy = fake.store.get('catalogSnapshots/taxonomy');
  assert.equal(taxonomy.status, 'published');
  assert.equal(taxonomy.visibility, 'internal');
  assert.equal(taxonomy.curricula.length, 1);
  assert.equal(taxonomy.curricula[0].courseCount, 40);
  assert.match(taxonomy.curricula[0].coverage, /not fully checked/i);

  const audit = [...fake.store.entries()].filter(([key]) => key.startsWith('catalogAudit/'));
  assert.equal(audit.filter(([, value]) => value.action === 'publish_curriculum').length, 1);
  assert.equal(fake.store.get(`curricula/${SEED.curriculum.id}`).status, 'published');
});

test('re-publishing unchanged content is a no-op, so a retry cannot invent a version', async () => {
  const { fake, studio } = await savedStudio();
  const first = await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(first.unchanged, false);
  fake.reset();

  const second = await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(second.unchanged, true);
  assert.equal(fake.metrics.writes, 0, 'an unchanged publish must not write');
});

test('publishing a changed curriculum increments both snapshot versions', async () => {
  const { fake, studio } = await savedStudio();
  await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));

  // A published version is immutable, so a correction is a NEW version id.
  const next = JSON.parse(JSON.stringify(SEED));
  next.curriculum.id = 'generic-btech-cse-model-2024-v2';
  next.curriculum.versionLabel = 'MODEL-2024-v2';
  await studio.saveCurriculum(request({ curriculum: next.curriculum, terms: next.terms, courses: next.courses }));
  const result = await studio.publishCurriculum(request({ curriculumId: next.curriculum.id }));

  assert.equal(result.version, 1, 'the new curriculum starts its own structure history');
  const taxonomy = fake.store.get('catalogSnapshots/taxonomy');
  assert.equal(taxonomy.version, 2);
  assert.deepEqual(taxonomy.curricula.map((entry) => entry.id).sort(), [
    'generic-btech-cse-model-2024-v1',
    'generic-btech-cse-model-2024-v2',
  ]);
});

test('publishing without a saved taxonomy is refused with an actionable message', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  await studio.saveCurriculum(request({ curriculum: SEED.curriculum, terms: SEED.terms, courses: SEED.courses }));
  await assert.rejects(
    () => studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id })),
    (error) => error.code === 'failed-precondition' && /taxonomy/i.test(error.message)
  );
});

test('an explicit public visibility is carried into the published snapshot', async () => {
  const { fake, studio } = await savedStudio();
  const publicSeed = JSON.parse(JSON.stringify(SEED));
  publicSeed.curriculum.visibility = 'public';
  await studio.saveCurriculum(request({ curriculum: publicSeed.curriculum, terms: publicSeed.terms, courses: publicSeed.courses }));
  await studio.publishCurriculum(request({ curriculumId: publicSeed.curriculum.id }));

  assert.equal(fake.store.get(`catalogSnapshots/structure__${publicSeed.curriculum.id}`).visibility, 'public');
  assert.equal(fake.store.get('catalogSnapshots/taxonomy').visibility, 'public');
});

// ── reads ──────────────────────────────────────────────────────────────────

test('bootstrap and getCurriculum return the saved structure without unbounded scans', async () => {
  const { fake, studio } = await savedStudio();
  const bootstrap = await studio.getStudioBootstrap(request());
  assert.equal(bootstrap.role, 'owner');
  assert.equal(bootstrap.curricula.length, 1);
  assert.equal(bootstrap.curricula[0].courseCount, 40);
  assert.equal(bootstrap.taxonomy.programs.length, 8);

  const detail = await studio.getCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(detail.courses.length, 40);
  assert.equal(detail.terms.length, 8);
  assert.equal(detail.courses.find((course) => course.id === 'cse101').modules.length, 5);
  assert.equal(detail.coverage.totals.subtopics, 1458);
  assert.deepEqual(detail.validation.errors, []);

  // bootstrap (role, one page, taxonomy, snapshot) plus detail (role, the
  // curriculum document, one read per term, one per course). The bound scales
  // with the outline: 8 terms and 40 courses is 54 reads, not a scan.
  const expected = 4 + 2 + SEED.terms.length + SEED.courses.length;
  assert.equal(fake.metrics.reads, expected, `bootstrap plus detail reads ${fake.metrics.reads}, expected ${expected}`);
});

test('staff reads return millisecond timestamps, not SDK objects', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  await studio.saveCurriculum(request({
    curriculum: SEED.curriculum,
    terms: SEED.terms,
    courses: SEED.courses,
    taxonomy: SEED.taxonomy,
  }));
  // Simulate a document written by the real SDK, then read it back through the
  // callable: the response must be JSON-safe.
  const path = `curricula/${SEED.curriculum.id}`;
  const stored = fake.store.get(path);
  fake.store.set(path, {
    ...stored,
    updatedAt: { seconds: 1_700_000_000, nanoseconds: 0 },
    publishedAt: { _seconds: 1_700_000_100, _nanoseconds: 0 },
  });
  const detail = await studio.getCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(detail.curriculum.updatedAt, 1_700_000_000_000);
  assert.equal(detail.curriculum.publishedAt, 1_700_000_100_000);
});

test('a published internal outline is not readable without a role, a public one is', async () => {
  const { fake, studio } = await savedStudio();
  await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));

  await assert.rejects(
    () => studio.getPublishedCurriculum({ auth: null, data: { curriculumId: SEED.curriculum.id } }),
    (error) => ['unauthenticated', 'permission-denied'].includes(error.code)
  );
  const internal = await studio.getPublishedCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(internal.snapshot.visibility, 'internal');

  const publicSeed = JSON.parse(JSON.stringify(SEED));
  publicSeed.curriculum.id = 'generic-btech-cse-model-2024-public';
  publicSeed.curriculum.visibility = 'public';
  await studio.saveCurriculum(request({ curriculum: publicSeed.curriculum, terms: publicSeed.terms, courses: publicSeed.courses }));
  await studio.publishCurriculum(request({ curriculumId: publicSeed.curriculum.id }));
  const published = await studio.getPublishedCurriculum({ auth: null, data: { curriculumId: publicSeed.curriculum.id } });
  assert.equal(published.snapshot.visibility, 'public');
});

test('getCurriculum rejects a malformed id before touching Firestore', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);
  await assert.rejects(
    () => studio.getCurriculum(request({ curriculumId: '../secrets' })),
    (error) => error.code === 'invalid-argument'
  );
  assert.equal(fake.metrics.reads, 1, 'only the role lookup runs');
});

// ── budgets ────────────────────────────────────────────────────────────────

const BUDGET = {
  // role + the 20-document page + taxonomy draft + taxonomy snapshot
  bootstrap: { reads: 23, writes: 0 },
  // role + curriculum + 8 terms + 40 courses
  getCurriculum: { reads: 50, writes: 0 },
  // role + existing curriculum + terms/courses lookups + transaction reads
  // Writes: 1 curriculum + 8 term documents + 40 course documents + taxonomy + audit.
  saveSeed: { reads: 4, writes: 51 },
  // payload (1 curriculum + 8 terms + 40 courses) + taxonomy + published query
  // (0 documents on a fresh project) + 2 snapshots + transaction reads.
  publishSeed: { reads: 54, writes: 4 },
};

test('bootstrap caps its curriculum page instead of scanning the collection', async () => {
  const many = {};
  for (let index = 0; index < 28; index += 1) {
    many[`c-${index}`] = {
      institutionId: 'generic',
      programId: 'btech',
      versionLabel: `V${index}`,
      status: 'draft',
      updatedAt: index,
    };
  }
  const fake = createFirestore(seedDb({ extra: { curricula: many } }));
  const studio = loadStudio(fake);
  const result = await studio.getStudioBootstrap(request());
  assert.equal(result.curricula.length, 20, 'the page is bounded at 20 curricula');
  assert.equal(fake.metrics.reads, BUDGET.bootstrap.reads, 'bootstrap reads: role, one page, taxonomy, snapshot');
  assert.equal(fake.metrics.writes, 0);
});

test('the taxonomy rebuild caps how many published curricula it reads', async () => {
  const published = {};
  for (let index = 0; index < 60; index += 1) {
    published[`published-${index}`] = {
      status: 'published',
      publicSummary: {
        curriculumId: `published-${index}`,
        program: { id: 'btech', name: 'B.E. / B.Tech', levelId: 'ug' },
        institution: { id: 'generic', name: 'Generic' },
        termType: 'semester',
        termCount: 8,
        courseCount: 5,
        coverage: '0 of 40 courses verified.',
      },
    };
  }
  const fake = createFirestore(seedDb({ extra: { curricula: published } }));
  const studio = loadStudio(fake);
  const { PUBLISHED_LIMIT } = studio;
  await studio.saveCurriculum(request({
    curriculum: SEED.curriculum,
    terms: SEED.terms,
    courses: SEED.courses,
    taxonomy: SEED.taxonomy,
  }));
  fake.reset();
  await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));

  // The taxonomy rebuild reads the published page (capped at 40) on top of the
  // outline payload (curriculum + terms + courses) and the two snapshots it
  // writes. Expressed as a delta so a larger outline does not fail the cap.
  const payload = 1 + SEED.terms.length + SEED.courses.length;
  const budget = payload + 1 + PUBLISHED_LIMIT + 4;
  assert.ok(fake.metrics.reads <= budget,
    `published summaries are capped at ${PUBLISHED_LIMIT} (saw ${fake.metrics.reads}, budget ${budget})`);
  const taxonomy = fake.store.get('catalogSnapshots/taxonomy');
  assert.ok(taxonomy.curricula.length <= 41, 'the taxonomy lists at most this curriculum plus the 40 read summaries');
});

test('the Studio stays inside its Firestore read and write budgets', async () => {
  const fake = createFirestore(seedDb());
  const studio = loadStudio(fake);

  fake.reset();
  await studio.saveCurriculum(request({
    curriculum: SEED.curriculum,
    terms: SEED.terms,
    courses: SEED.courses,
    taxonomy: SEED.taxonomy,
  }));
  assert.equal(fake.metrics.reads, BUDGET.saveSeed.reads, 'save reads: role, curriculum, transaction reads');
  assert.equal(fake.metrics.writes, BUDGET.saveSeed.writes, 'save writes: curriculum, 8 terms, 40 courses, taxonomy, audit');

  fake.reset();
  await studio.getCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(fake.metrics.reads, BUDGET.getCurriculum.reads, 'detail reads: role, curriculum, terms, courses');
  assert.equal(fake.metrics.writes, 0);

  fake.reset();
  await studio.publishCurriculum(request({ curriculumId: SEED.curriculum.id }));
  assert.equal(fake.metrics.reads, BUDGET.publishSeed.reads, 'publish reads: payload, taxonomy, published list, snapshots, transaction');
  assert.equal(fake.metrics.writes, BUDGET.publishSeed.writes, 'publish writes: structure, taxonomy, curriculum, audit');
});
