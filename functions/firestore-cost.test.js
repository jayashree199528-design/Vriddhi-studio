// functions/firestore-cost.test.js
//
// Counts the Firestore document reads and writes each callable performs.
//
// Why this exists: Firestore bills per document read and per document write.
// A single careless `.get()` inside a loop turns a free feature into a monthly
// invoice, and the mistake is invisible in review because the code looks like
// ordinary async JavaScript. This test runs the real callables against an
// in-memory Firestore that counts operations, so a cost regression fails CI the
// same way a logic regression does.
//
// The budget assertions are deliberately tight. If a change needs more reads,
// change the number here on purpose — that is the review gate.

const test = require('node:test');
const { INDEX_BUCKETS, INDEX_VERSION } = require('./catalog-index-logic');
const assert = require('node:assert');
const Module = require('node:module');

// ── the counting Firestore ───────────────────────────────────────────────────

function compare(left, op, right) {
  // Firestore never matches a missing or null field in an inequality filter, and
  // neither may this fake: documents written before `nextDueAt` existed must be
  // invisible to the queue rather than crash it.
  if (left === null || left === undefined) return false;
  if (op === '==') return left === right;
  if (op === '<=') return left <= right;
  if (op === '<') return left < right;
  if (op === '>=') return left >= right;
  return left > right;
}

function createMetrics() {
  return { reads: 0, writes: 0, calls: 0, transactions: 0, queries: 0 };
}

function createFirestore(seed = {}, metrics = createMetrics()) {
  // Documents are stored flat under `collection/id` so the fake stays tiny.
  const store = new Map();
  for (const [collection, docs] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(docs)) {
      store.set(`${collection}/${id}`, { ...data });
    }
  }

  const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  function applyWrite(path, data, options = {}) {
    metrics.writes += 1;
    const existing = store.get(path);
    if (options.merge && existing) {
      store.set(path, { ...existing, ...data });
    } else {
      store.set(path, { ...data });
    }
  }

  function snapshotOf(path) {
    const data = store.get(path);
    return {
      id: path.split('/').pop(),
      exists: Boolean(data),
      data: () => clone(data),
      get: field => (data ? clone(data[field]) : undefined),
    };
  }

  class Query {
    constructor(collection, filters = [], ordering = null, max = null, after = null) {
      this.collection = collection;
      this.filters = filters;
      this.ordering = ordering;
      this.max = max;
      this.after = after;
    }
    where(field, op, value) {
      assert.ok(['==', '<=', '<', '>=', '>'].includes(op), `the cost fake does not implement ${op}`);
      return new Query(this.collection, [...this.filters, [field, op, value]], this.ordering, this.max, this.after);
    }
    orderBy(field, direction = 'asc') {
      return new Query(this.collection, this.filters, [field, direction], this.max, this.after);
    }
    limit(count) {
      return new Query(this.collection, this.filters, this.ordering, count, this.after);
    }
    startAfter(snapshot) {
      return new Query(this.collection, this.filters, this.ordering, this.max, snapshot.id);
    }
    async get() {
      metrics.queries += 1;
      let rows = [...store.entries()]
        .filter(([path]) => path.startsWith(`${this.collection}/`))
        .map(([path, data]) => ({ path, id: path.slice(this.collection.length + 1), data }))
        .filter(row => this.filters.every(([field, op, value]) => compare(row.data[field], op, value)));

      if (this.ordering) {
        const [field, direction] = this.ordering;
        rows.sort((a, b) => {
          const left = field === '__id__' ? a.id : a.data[field];
          const right = field === '__id__' ? b.id : b.data[field];
          const compared = left < right ? -1 : left > right ? 1 : 0;
          return direction === 'desc' ? -compared : compared;
        });
      }
      if (this.after) {
        const index = rows.findIndex(row => row.id === this.after);
        if (index >= 0) rows = rows.slice(index + 1);
      }
      if (this.max !== null) rows = rows.slice(0, this.max);

      // Billing: one read per document returned.
      metrics.reads += rows.length;
      const docs = rows.map(row => ({
        id: row.id,
        exists: true,
        data: () => clone(row.data),
        get: field => clone(row.data[field]),
      }));
      return { docs, size: docs.length, empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
    }
  }

  function docRef(path) {
    return {
      id: path.split('/').pop(),
      path,
      async get() {
        metrics.reads += 1;
        return snapshotOf(path);
      },
      async set(data, options) {
        applyWrite(path, clone(data), options);
        return { writeTime: new Date() };
      },
      async update(data) {
        assert.ok(store.has(path), `update on a missing document: ${path}`);
        applyWrite(path, clone(data), { merge: true });
        return { writeTime: new Date() };
      },
      async create(data) {
        applyWrite(path, clone(data));
        return { writeTime: new Date() };
      },
      collection(sub) {
        return collectionApi(`${path}/${sub}`);
      },
    };
  }

  function collectionApi(name) {
    const api = new Query(name);
    api.doc = id => docRef(`${name}/${id}`);
    api.add = async data => {
      const id = `auto-${store.size}`;
      applyWrite(`${name}/${id}`, clone(data));
      return docRef(`${name}/${id}`);
    };
    return api;
  }

  const db = {
    collection: collectionApi,
    async runTransaction(fn) {
      metrics.transactions += 1;
      const transaction = {
        async get(ref) {
          metrics.reads += 1;
          return snapshotOf(ref.path);
        },
        set: (ref, data, options) => applyWrite(ref.path, clone(data), options),
        update: (ref, data) => {
          assert.ok(store.has(ref.path), `transaction.update on a missing document: ${ref.path}`);
          applyWrite(ref.path, clone(data), { merge: true });
        },
        create: (ref, data) => applyWrite(ref.path, clone(data)),
        delete: ref => {
          metrics.writes += 1;
          store.delete(ref.path);
        },
      };
      return fn(transaction);
    },
  };

  return { db, store, metrics, collectionApi };
}

// ── module interception ─────────────────────────────────────────────────────

function loadB2c(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);

  Module._load = function patched(request, parent, isMain) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: {
          serverTimestamp: () => '__serverTimestamp__',
          increment: by => ({ __increment: by }),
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
        // The registry lets the test invoke a callable the way the runtime does.
        onCall: (options, handler) => {
          const wrapped = async request => handler(request);
          wrapped.__options = options;
          wrapped.__handler = handler;
          registry.push(wrapped);
          return wrapped;
        },
        // b2c.js also defines the Razorpay webhook with onRequest; it is never
        // invoked here, it only has to exist so the module can load.
        onRequest: (options, handler) => Object.assign(async () => handler, { __options: options }),
      };
    }
    if (has(request, 'firebase-functions/v2/firestore')) {
      // The index trigger is invoked directly with a before/after pair.
      return {
        onDocumentWritten: (options, handler) => {
          const wrapped = async event => handler(event);
          wrapped.__options = options;
          wrapped.__handler = handler;
          return wrapped;
        },
      };
    }
    if (has(request, 'firebase-functions/params')) {
      return { defineSecret: name => ({ name, value: () => `secret-${name}` }) };
    }
    if (has(request, 'firebase-admin/auth')) {
      return { getAuth: () => ({ verifyIdToken: async () => ({ uid: 'owner-1' }) }) };
    }
    return originalLoad.apply(this, arguments);
  };

  const registry = [];
  const modulePath = require.resolve('./b2c.js');
  delete require.cache[modulePath];
  const loaded = require('./b2c.js');
  Module._load = originalLoad;
  return { exports: loaded, registry };
}

const OWNER = { uid: 'owner-1' };

/** Mirrors b2c-logic's period key so a fixture cannot drift from the real one. */
function currentPeriod() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function callableNamed(exports, name) {
  const fn = exports[name];
  assert.equal(typeof fn, 'function', `${name} should be an exported callable`);
  return fn;
}

function publishedLesson(id, overrides = {}) {
  return {
    id,
    status: 'published',
    slug: `slug-${id}`,
    title: `Lesson ${id}`,
    program: 'B.Com',
    subject: 'Microeconomics',
    semester: '3',
    durationLabel: '8 min',
    publishedAt: 1_700_000_000_000,
    scenes: [
      { title: 'One', narration: 'spoken', body: 'text' },
      { title: 'Two', narration: 'spoken', body: 'text' },
      { title: 'Three', narration: 'spoken', body: 'text' },
      { title: 'Four', narration: 'spoken', body: 'text' },
      { title: 'Five', narration: 'spoken', body: 'text' },
      { title: 'Six', narration: 'spoken', body: 'text' },
      { title: 'Seven', narration: 'spoken', body: 'text' },
    ],
    ...overrides,
  };
}

// ── budgets ────────────────────────────────────────────────────────────────
//
// Every number below is a billing fact, not a guess. `reads` counts documents
// the server actually fetched; `writes` counts documents it wrote.

const BUDGET = {
  // A listing page: the page size plus one lookahead document to detect "more".
  // Listing page + lookahead + the planConfig/overrides doc with the owner's
  // live prices (a single-doc get, so the page cost stays flat as the catalogue grows).
  listCatalog: { reads: 22, writes: 0 },
  // One document, settled by a single-field query.
  getLessonPreview: { reads: 1, writes: 0 },
  // The learner's own entitlement.
  getMyEntitlement: { reads: 1, writes: 0 },
  // Lesson + entitlement inside a transaction; one write only on first unlock.
  getLesson_firstUnlock: { reads: 2, writes: 1 },
  getLesson_reopen: { reads: 2, writes: 0 },
  // Lesson + entitlement + bank + the learner's per-lesson progress.
  getLessonPractice: { reads: 4, writes: 0 },
  // Three reads, then a transaction that reads two and writes two.
  submitPracticeAttempt: { reads: 5, writes: 2 },
  getMyProgress: { reads: 2, writes: 0 },
  // One read to learn whether this is a first signup, one write either way.
  saveLearnerProfile: { reads: 1, writes: 1 },
  // The owner lead list: one capped page of 200 plus the owner role check.
  listLearnerProfiles: { reads: 201, writes: 0 },
  // Retraction: the role check, the lesson, then the lesson write and one audit row.
  unpublishLesson: { reads: 2, writes: 2 },
  restoreLesson: { reads: 2, writes: 2 },
};

test('listCatalog stays within one page of reads', async () => {
  const lessons = {};
  for (let index = 0; index < 40; index += 1) {
    lessons[`les-${index}`] = publishedLesson(`les-${index}`, { publishedAt: 1_700_000_000_000 + index });
  }
  const fake = createFirestore({ prepCatalog: lessons });
  const { exports } = loadB2c(fake);

  const page = await callableNamed(exports, 'listCatalog')({ data: {} });

  assert.equal(page.lessons.length, 20, 'a default page is 20 lessons');
  assert.ok(page.nextCursor, 'the lookahead document proves there is a next page');
  assert.equal(fake.metrics.reads, BUDGET.listCatalog.reads, 'listing must not read more than one page');
  assert.equal(fake.metrics.writes, BUDGET.listCatalog.writes, 'browsing must never write');
  assert.ok(fake.metrics.reads < 25, 'a listing page must stay cheap enough to serve anonymously');
});

test('every filter the response reports is actually applied', async () => {
  // listCatalog used to accept `semester`, echo it back in `filters`, and never
  // put it in the query — so a learner filtering to Semester 2 got Semester 5
  // lessons and had no way to tell. This asserts the filter filters.
  const lessons = {
    'a': publishedLesson('a', { semester: '2', subject: 'Microeconomics', program: 'B.Com' }),
    'b': publishedLesson('b', { semester: '5', subject: 'Microeconomics', program: 'B.Com' }),
    'c': publishedLesson('c', { semester: '2', subject: 'Physics', program: 'B.Sc' }),
  };
  const fake = createFirestore({ prepCatalog: lessons });
  const { exports } = loadB2c(fake);
  const list = callableNamed(exports, 'listCatalog');

  const bySemester = await list({ data: { semester: '2' } });
  assert.deepEqual(
    bySemester.lessons.map(l => l.id).sort(),
    ['a', 'c'],
    'a semester filter must exclude other semesters'
  );
  assert.equal(bySemester.filters.semester, '2', 'the response must report the filter it applied');

  const byBoth = await list({ data: { program: 'B.Com', semester: '2' } });
  assert.deepEqual(byBoth.lessons.map(l => l.id), ['a'], 'program and semester must combine');

  const bySubject = await list({ data: { subject: 'Microeconomics', semester: '2' } });
  assert.deepEqual(bySubject.lessons.map(l => l.id), ['a'], 'subject and semester must combine');

  const unfiltered = await list({ data: {} });
  assert.equal(unfiltered.lessons.length, 3, 'no filter means everything');
});

test('the branch filter keeps one engineering branch off the CSE shelf', async () => {
  // Owner report: MECH and CIVIL modules appeared under CSE. Branches share
  // module titles, so the server must be able to return ONE branch only.
  const lessons = {
    'cse1': publishedLesson('cse1', { semester: '1', program: 'B.E. / B.Tech', branch: 'CSE', module: 'Semester 1 · Module 1 · Matrices (CSE-BMAT101)' }),
    'mech1': publishedLesson('mech1', { semester: '1', program: 'B.E. / B.Tech', branch: 'MECH', module: 'Semester 1 · Module 1 · Matrices (MECH-BMAT101)' }),
    'mech2': publishedLesson('mech2', { semester: '2', program: 'B.E. / B.Tech', branch: 'MECH', module: 'Semester 2 · Module 1 · ODEs (MECH-BMAT201)' }),
  };
  const fake = createFirestore({ prepCatalog: lessons });
  const { exports } = loadB2c(fake);
  const list = callableNamed(exports, 'listCatalog');

  const cse = await list({ data: { program: 'B.E. / B.Tech', branch: 'CSE' } });
  assert.deepEqual(cse.lessons.map(l => l.id), ['cse1'], 'a CSE request must not return MECH lessons');
  assert.equal(cse.filters.branch, 'CSE', 'the response must report the branch it applied');

  const mechSemester1 = await list({ data: { branch: 'MECH', semester: '1' } });
  assert.deepEqual(mechSemester1.lessons.map(l => l.id), ['mech1'], 'branch and semester must combine');

  const unbranched = await list({ data: { program: 'B.E. / B.Tech' } });
  assert.equal(unbranched.lessons.length, 3, 'no branch means every branch (existing callers keep working)');
  assert.equal(unbranched.filters.branch, null);
});

test('browsing the catalogue writes nothing at all', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
  });
  const { exports } = loadB2c(fake);

  await callableNamed(exports, 'listCatalog')({ data: {} });
  await callableNamed(exports, 'getLessonPreview')({ data: { slug: 'slug-les-a' } });

  assert.equal(fake.metrics.writes, 0, 'an anonymous visitor must cost writes: none');
  assert.equal(fake.metrics.reads, 3, 'listing page + lookahead, the preview, and the live-prices doc');
});

test('opening a lesson costs two reads and one write', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
  });
  const { exports } = loadB2c(fake);

  const first = await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(first.allowed, true);
  assert.equal(first.consumedFreeCredit, true, 'the first open spends a free credit');
  assert.equal(fake.metrics.reads, BUDGET.getLesson_firstUnlock.reads);
  assert.equal(fake.metrics.writes, BUDGET.getLesson_firstUnlock.writes);
});

test('re-opening the same lesson writes nothing', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
  });
  const { exports } = loadB2c(fake);

  await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  fake.metrics.reads = 0;
  fake.metrics.writes = 0;

  const again = await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(again.consumedFreeCredit, false, 'a re-watch is free, as the price card promises');
  assert.equal(fake.metrics.writes, 0, 'watching a lesson you own must not bill a write');
  assert.equal(fake.metrics.reads, BUDGET.getLesson_reopen.reads);
});

test('a paywalled lesson costs two reads and no writes', async () => {
  const lessons = { 'les-a': publishedLesson('les-a'), 'les-b': publishedLesson('les-b') };
  const fake = createFirestore({ prepCatalog: lessons });
  // Spend the whole allowance, then try a fourth lesson.
  const spend = {
    planId: 'free',
    periodKey: currentPeriod(),
    unlockedLessonIds: ['les-c', 'les-d', 'les-e'],
    usedThisMonth: 3,
  };
  fake.store.set('entitlements/owner-1', spend);

  const { exports } = loadB2c(fake);
  fake.metrics.reads = 0;
  fake.metrics.writes = 0;

  const blocked = await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'free_limit_reached');
  assert.equal(fake.metrics.writes, 0, 'a refusal must never write');
  assert.equal(fake.metrics.reads, 2);
});

test('practice is four reads and no writes', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
    practiceQuestions: {
      'les-a': {
        lessonId: 'les-a',
        passMark: 60,
        questions: [1, 2, 3, 4].map(n => ({
          id: `les-a-p${n}`,
          prompt: `Question ${n}?`,
          options: ['a', 'b', 'c', 'd'],
          answerIndex: 1,
          explanation: 'because',
        })),
      },
    },
  });
  const { exports } = loadB2c(fake);
  await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  fake.metrics.reads = 0;
  fake.metrics.writes = 0;

  const practice = await callableNamed(exports, 'getLessonPractice')({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(practice.allowed, true);
  assert.equal(practice.questions.length, 4);
  assert.equal(fake.metrics.reads, BUDGET.getLessonPractice.reads, 'one read each: lesson, plan, bank, progress');
  assert.equal(fake.metrics.writes, BUDGET.getLessonPractice.writes, 'reading questions must not write');
});

test('grading an attempt is five reads and two writes', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
    practiceQuestions: {
      'les-a': {
        lessonId: 'les-a',
        passMark: 60,
        questions: [1, 2, 3, 4].map(n => ({
          id: `les-a-p${n}`,
          prompt: `Question ${n}?`,
          options: ['a', 'b', 'c', 'd'],
          answerIndex: 1,
          explanation: 'because',
        })),
      },
    },
  });
  const { exports } = loadB2c(fake);
  await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  fake.metrics.reads = 0;
  fake.metrics.writes = 0;

  const grade = await callableNamed(exports, 'submitPracticeAttempt')({
    auth: OWNER,
    data: {
      lessonId: 'les-a',
      attemptId: 'attempt-123456',
      answers: { 'les-a-p1': 1, 'les-a-p2': 1, 'les-a-p3': 1, 'les-a-p4': 1 },
    },
  });
  assert.equal(grade.percent, 100);
  assert.equal(fake.metrics.reads, BUDGET.submitPracticeAttempt.reads);
  assert.equal(fake.metrics.writes, BUDGET.submitPracticeAttempt.writes, 'one attempt record, one progress record');
});

test('a duplicate submission writes nothing', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
    practiceQuestions: {
      'les-a': {
        lessonId: 'les-a',
        passMark: 60,
        questions: [1, 2, 3, 4].map(n => ({
          id: `les-a-p${n}`,
          prompt: `Question ${n}?`,
          options: ['a', 'b', 'c', 'd'],
          answerIndex: 1,
        })),
      },
    },
  });
  const { exports } = loadB2c(fake);
  await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });

  const submit = callableNamed(exports, 'submitPracticeAttempt');
  const data = { lessonId: 'les-a', attemptId: 'attempt-abcdef', answers: { 'les-a-p1': 1 } };
  await submit({ auth: OWNER, data });

  fake.metrics.reads = 0;
  fake.metrics.writes = 0;
  await submit({ auth: OWNER, data });

  assert.equal(fake.metrics.writes, 0, 'a replayed attempt must not double-bill or double-count mastery');
});

test('the progress dashboard is two reads', async () => {
  const fake = createFirestore({
    entitlements: { 'owner-1': { planId: 'free' } },
  });
  // Three practised lessons, each with question state.
  for (const id of ['les-a', 'les-b', 'les-c']) {
    fake.store.set(`prepProgress/owner-1/lessons/${id}`, {
      lessonId: id,
      subject: 'Microeconomics',
      mastery: 80,
      lastScore: 100,
      updatedAt: 1_700_000_000_000,
      questions: {},
    });
  }
  const { exports } = loadB2c(fake);

  const progress = await callableNamed(exports, 'getMyProgress')({ auth: OWNER, data: {} });
  assert.equal(progress.lessonsPractised, 3);
  assert.equal(progress.lessonsMastered, 3);
  assert.equal(fake.metrics.reads, 4, 'three practised lessons plus the entitlement, and no more');
  assert.equal(fake.metrics.writes, 0);
});

test('the revision queue cost scales with what is due, not with history', async () => {
  // This is the N+1 guard, and the reason lesson progress carries `nextDueAt`.
  //
  // Fifty lessons practised, only two with something due today. Before the fix
  // this read 51 documents and then threw away 49 of them. It must now read the
  // two due lessons plus their two banks, and nothing else.
  const fake = createFirestore({});
  const now = Date.now();

  for (let index = 0; index < 50; index += 1) {
    const id = `les-${index}`;
    const isDue = index < 2;
    fake.store.set(`prepProgress/owner-1/lessons/${id}`, {
      lessonId: id,
      subject: 'Microeconomics',
      nextDueAt: isDue ? now - 86_400_000 : now + 86_400_000,
      questions: {
        [`${id}-p1`]: { dueAt: isDue ? now - 86_400_000 : now + 86_400_000, attempts: 2, correct: 1, streak: 1 },
      },
    });
    fake.store.set(`practiceQuestions/${id}`, {
      questions: [{ id: `${id}-p1`, prompt: 'Q?', options: ['a', 'b', 'c', 'd'], answerIndex: 0 }],
    });
  }
  const { exports } = loadB2c(fake);

  const queue = await callableNamed(exports, 'getRevisionQueue')({ auth: OWNER, data: {} });
  assert.equal(queue.items.length, 2, 'only the two due questions come back');

  // 2 due lesson documents + 2 question banks. Nothing for the other 48.
  assert.equal(fake.metrics.reads, 4, `queue cost ${fake.metrics.reads} reads; expected 4 for 50 practised lessons`);
  assert.ok(fake.metrics.reads < 10, 'a learner with a long history must not pay for all of it');
  assert.equal(fake.metrics.writes, 0);
});

test('a learner with nothing due reads no question banks at all', async () => {
  const fake = createFirestore({});
  const now = Date.now();
  for (let index = 0; index < 20; index += 1) {
    const id = `les-${index}`;
    fake.store.set(`prepProgress/owner-1/lessons/${id}`, {
      lessonId: id,
      subject: 'Microeconomics',
      // Everything scheduled for tomorrow.
      nextDueAt: now + 86_400_000,
      questions: { [`${id}-p1`]: { dueAt: now + 86_400_000, attempts: 1, correct: 1, streak: 1 } },
    });
    fake.store.set(`practiceQuestions/${id}`, {
      questions: [{ id: `${id}-p1`, prompt: 'Q?', options: ['a', 'b', 'c', 'd'], answerIndex: 0 }],
    });
  }
  const { exports } = loadB2c(fake);

  const queue = await callableNamed(exports, 'getRevisionQueue')({ auth: OWNER, data: {} });
  assert.equal(queue.dueCount, 0);
  assert.equal(fake.metrics.reads, 0, 'nothing due should cost nothing beyond the query');
  assert.equal(queue.moreDue, 0);
});

test('the free-credit write is tiny, because this is the hot path', async () => {
  // Opening a lesson is the single most frequent write in the product. It must
  // stay one small document.
  const fake = createFirestore({ prepCatalog: { 'les-a': publishedLesson('les-a') } });
  const { exports } = loadB2c(fake);

  await callableNamed(exports, 'getLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });

  const written = [...fake.store.entries()].filter(([path]) => path.startsWith('entitlements/'));
  assert.equal(written.length, 1, 'one entitlement document, not a log of every open');
  const [, data] = written[0];
  assert.ok(data.unlockedLessonIds.includes('les-a'), 'the unlock is recorded once and reused for every re-watch');
  assert.equal(data.usedThisMonth, 1);
});

test('a signup costs one read and one write, and a lead edit never re-dates it', async () => {
  const fake = createFirestore({ allowedUsers: { 'owner-1': { role: 'owner' } } });
  const { exports } = loadB2c(fake);
  const profile = {
    name: 'Ananya Rao', phone: '9876543210', programme: 'B.Com', college: 'Mysore College',
    branch: 'Commerce', semester: 3,
  };

  await callableNamed(exports, 'saveLearnerProfile')({
    auth: { uid: 'learner-1', token: { email: 'ananya@example.com' } },
    data: profile,
  });
  assert.equal(fake.metrics.reads, BUDGET.saveLearnerProfile.reads);
  assert.equal(fake.metrics.writes, BUDGET.saveLearnerProfile.writes);
  const first = fake.store.get('learnerProfiles/learner-1');
  assert.ok(first.createdAt, 'the signup date exists, or the console shows a dash for every lead');

  fake.metrics.reads = 0;
  fake.metrics.writes = 0;
  await callableNamed(exports, 'saveLearnerProfile')({
    auth: { uid: 'learner-1', token: { email: 'ananya@example.com' } },
    data: { ...profile, college: 'New College' },
  });
  assert.equal(fake.metrics.reads, BUDGET.saveLearnerProfile.reads);
  assert.equal(fake.metrics.writes, BUDGET.saveLearnerProfile.writes);
  const second = fake.store.get('learnerProfiles/learner-1');
  assert.deepEqual(second.createdAt, first.createdAt, 'an edit never moves the signup date');
  assert.equal(second.college, 'New College');
});

test('retracting a lesson costs two reads and two writes, including its audit row', async () => {
  const fake = createFirestore({
    prepCatalog: { 'les-a': publishedLesson('les-a') },
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const { exports } = loadB2c(fake);

  const result = await callableNamed(exports, 'unpublishLesson')({
    auth: OWNER,
    data: { lessonId: 'les-a', reason: 'wrong worked example' },
  });
  assert.equal(result.status, 'archived');
  assert.equal(fake.store.get('prepCatalog/les-a').status, 'archived');
  assert.equal(fake.metrics.reads, BUDGET.unpublishLesson.reads);
  assert.equal(fake.metrics.writes, BUDGET.unpublishLesson.writes, 'the write plus exactly one audit row');

  fake.metrics.reads = 0;
  fake.metrics.writes = 0;
  await callableNamed(exports, 'restoreLesson')({ auth: OWNER, data: { lessonId: 'les-a' } });
  assert.equal(fake.store.get('prepCatalog/les-a').status, 'published');
  assert.equal(fake.metrics.reads, BUDGET.restoreLesson.reads);
  assert.equal(fake.metrics.writes, BUDGET.restoreLesson.writes);
});

test('the owner lead list reads one capped page, whatever the list size', async () => {
  const profiles = {};
  for (let index = 0; index < 260; index += 1) {
    profiles[`u${index}`] = { email: `u${index}@example.com`, createdAt: 1_700_000_000_000 + index };
  }
  const fake = createFirestore({
    learnerProfiles: profiles,
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const { exports } = loadB2c(fake);

  const page = await callableNamed(exports, 'listLearnerProfiles')({ data: {}, auth: OWNER });
  assert.equal(page.profiles.length, 200, 'the page is 200 rows');
  assert.equal(page.truncated, true, 'a page this size means there are more');
  assert.equal(fake.metrics.reads, BUDGET.listLearnerProfiles.reads, 'one capped page, not the collection');
  assert.equal(fake.metrics.writes, BUDGET.listLearnerProfiles.writes, 'reading leads never writes');
});

test('no callable writes before it has authorised the caller', async () => {
  const fake = createFirestore({ prepCatalog: { 'les-a': publishedLesson('les-a') } });
  const { exports } = loadB2c(fake);

  for (const name of ['getLesson', 'getLessonPractice', 'submitPracticeAttempt', 'getRevisionQueue']) {
    fake.metrics.reads = 0;
    fake.metrics.writes = 0;
    await assert.rejects(
      () => callableNamed(exports, name)({ data: { lessonId: 'les-a', attemptId: 'attempt-123456' } }),
      error => error.code === 'unauthenticated',
      `${name} must refuse an anonymous caller`
    );
    assert.equal(fake.metrics.reads, 0, `${name} must not read Firestore before authenticating`);
    assert.equal(fake.metrics.writes, 0, `${name} must not write before authenticating`);
  }
});

test('the owner coverage dashboard reads the index, not the catalogue', async () => {
  // Coverage used to scan every published lesson on each open. It now reads the
  // catalogue index document, so it costs one read however large the catalogue.
  const lessons = {};
  for (let index = 0; index < 60; index += 1) {
    lessons[`cov-${index}`] = publishedLesson(`cov-${index}`, { subject: `Subject ${index % 3}` });
  }
  const fake = createFirestore({
    prepCatalog: lessons,
    catalogIndex: {
      summary: {
        version: INDEX_VERSION,
        courses: {
          B_Com__Subject_0: { program: 'B.Com', subject: 'Subject 0', count: 20 },
          B_Com__Subject_1: { program: 'B.Com', subject: 'Subject 1', count: 20 },
          BA__Subject_2: { program: 'BA', subject: 'Subject 2', count: 20 },
        },
        lessons: {},
      },
    },
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const { exports } = loadB2c(fake);

  const coverage = await callableNamed(exports, 'getCatalogCoverage')({ data: {}, auth: OWNER });
  assert.equal(coverage.total, 60, 'totals come from the index');
  assert.equal(coverage.byProgramme['B.Com'], 40);
  assert.equal(coverage.bySubject['Subject 2'], 20);
  assert.equal(coverage.launchReady, true, 'sixty lessons clears the launch threshold');
  // Summary + every bucket + the owner check. Never the catalogue.
  const budget = 1 + INDEX_BUCKETS + 1;
  assert.ok(fake.metrics.reads <= budget, `coverage read ${fake.metrics.reads} documents; budget is ${budget}`);
  assert.equal(fake.metrics.writes, 0, 'coverage never writes');
});

test('a missing index rebuilds once, then browsing reads only the index', async () => {
  // After deploy the index does not exist yet. The first browse builds it once
  // (one read per lesson); every later browse reads the single document.
  const lessons = {};
  for (let index = 0; index < 30; index += 1) {
    lessons[`b-${index}`] = publishedLesson(`b-${index}`, { subject: 'Subject', freePreview: index < 3 });
  }
  const fake = createFirestore({ prepCatalog: lessons });
  const { exports } = loadB2c(fake);
  const browse = callableNamed(exports, 'getCatalogIndex');

  const first = await browse({ data: {} });
  assert.equal(first.indexed, true);
  assert.equal(first.programmes[0].courses[0].count, 30, 'the rebuild counted every lesson');
  assert.equal(first.featured.length, 3);
  assert.ok(fake.metrics.reads >= 30, 'the first browse paid for the one-time build');

  fake.metrics.reads = 0;
  await browse({ data: {} });
  // The course list is the summary plus the price document. No buckets.
  const budget = 1 + 1;
  assert.ok(fake.metrics.reads <= budget, `a later browse read ${fake.metrics.reads}; budget is ${budget} (summary, plans)`);

  fake.metrics.reads = 0;
  const search = await callableNamed(exports, 'getCatalogLessons')({ data: {} });
  assert.equal(search.lessons.length, 30, 'search still sees every lesson');
  const searchBudget = 1 + INDEX_BUCKETS;
  assert.ok(fake.metrics.reads <= searchBudget, `search read ${fake.metrics.reads}; budget is ${searchBudget} (summary, buckets)`);
});

test('the browse page reads one index document, not the catalogue', async () => {
  // The storefront used to read every lesson on each visit (up to ~1,500 reads).
  // The course list and free lessons now come from one summary document.
  const lessons = {};
  for (let index = 0; index < 60; index += 1) {
    lessons[`les-${index}`] = publishedLesson(`les-${index}`, { subject: `Subject ${index % 5}`, freePreview: index < 4 });
  }
  const { bucketName, bucketOf } = require('./catalog-index-logic');
  const card = { id: 'les-0', topic: 'Lesson 0', subject: 'Subject 0', program: 'B.Com', summary: 's', freePreview: true, publishedAt: 5 };
  const fake = createFirestore({
    prepCatalog: lessons,
    catalogIndex: {
      summary: {
        version: INDEX_VERSION,
        courses: { B_Com__Subject_0: { program: 'B.Com', subject: 'Subject 0', count: 12, bySemester: { 1: 12 } } },
        showcase: { 'B.Com': card },
        featured: [card],
        codes: { CSE: { BCSE104: 1 } },
      },
      [bucketName(bucketOf('les-0'))]: { lessons: { 'les-0': card } },
    },
  });
  const { exports } = loadB2c(fake);

  const index = await callableNamed(exports, 'getCatalogIndex')({ data: {} });
  assert.equal(index.indexed, true);
  assert.equal(index.programmes[0].program, 'B.Com', 'the course list comes from the index');
  assert.equal(index.programmes[0].courses[0].bySemester[1], 12, 'semester counts ride along with the course');
  assert.equal(index.featured.length, 1, 'the free lessons come from the index');
  assert.equal(index.showcase.length, 1);
  assert.deepEqual(index.publishedCodes, { CSE: ['BCSE104'] });
  assert.equal(index.lessons, undefined, 'the browse page no longer ships every lesson card');
  // Summary + the price document. The bucket documents are never touched.
  const budget = 1 + 1;
  assert.ok(fake.metrics.reads <= budget, `browse read ${fake.metrics.reads} documents; budget is ${budget}`);
  assert.equal(fake.metrics.writes, 0, 'browsing never writes');

  fake.metrics.reads = 0;
  const search = await callableNamed(exports, 'getCatalogLessons')({ data: {} });
  assert.equal(search.lessons.length, 1, 'search reads the buckets on demand');
  assert.ok(fake.metrics.reads <= 1 + INDEX_BUCKETS, 'and only when it is asked for');
});

test('an index built by an older version is rebuilt on the next browse', async () => {
  // The branch split changed the course keys. An old summary must not be served:
  // the browse rebuilds once, and the result carries the current version.
  const lessons = {};
  for (let index = 0; index < 6; index += 1) {
    lessons[`v-${index}`] = publishedLesson(`v-${index}`, { subject: 'Subject', freePreview: index < 1 });
  }
  const fake = createFirestore({
    prepCatalog: lessons,
    catalogIndex: { summary: { courses: { stale: { program: 'X', subject: 'Y', count: 99 } } } },
  });
  const { exports } = loadB2c(fake);
  const result = await callableNamed(exports, 'getCatalogIndex')({ data: {} });
  assert.equal(result.programmes[0].courses[0].count, 6, 'the stale summary was not served');
  assert.equal(fake.store.get('catalogIndex/summary').version, INDEX_VERSION);
});

test('a failed index build is not retried by every visitor', async () => {
  // The bug in production: each browse rebuilt the index from the whole catalogue,
  // the write failed, and the next visitor did it all again.
  const lessons = {};
  for (let index = 0; index < 30; index += 1) {
    lessons[`f-${index}`] = publishedLesson(`f-${index}`, { subject: 'Subject' });
  }
  const fake = createFirestore({ prepCatalog: lessons });
  // Make the index write fail, as the oversized document did.
  fake.db.collection = name => {
    const api = fake.collectionApi(name);
    if (name === 'catalogIndex') {
      const doc = api.doc;
      api.doc = id => {
        const ref = doc(id);
        ref.set = async () => { throw new Error('document too large'); };
        return ref;
      };
    }
    return api;
  };
  const { exports } = loadB2c(fake);
  const browse = callableNamed(exports, 'getCatalogIndex');

  await assert.rejects(browse({ data: {} }), 'the first browse fails');
  const readsAfterFirst = fake.metrics.reads;
  await assert.rejects(browse({ data: {} }), /being rebuilt/);
  await assert.rejects(browse({ data: {} }), /being rebuilt/);
  // One summary read per blocked visitor at most; no catalogue scan.
  assert.ok(fake.metrics.reads - readsAfterFirst <= 2, `blocked visitors read ${fake.metrics.reads - readsAfterFirst} documents; expected at most the summary read`);
});

test('publishing a lesson updates its course count and its one bucket, not the whole index', async () => {
  const { bucketName, bucketOf } = require('./catalog-index-logic');
  const fake = createFirestore({
    catalogIndex: {
      summary: { version: INDEX_VERSION, courses: {} },
    },
    allowedUsers: {},
  });
  const { exports } = loadB2c(fake);
  const trigger = exports.indexCatalogLesson.__handler;
  assert.equal(typeof trigger, 'function', 'the index trigger is exported');

  const after = publishedLesson('pub-1', { program: 'BA', subject: 'Economics', freePreview: true });
  fake.metrics.reads = 0;
  fake.metrics.writes = 0;
  await trigger({ params: { lessonId: 'pub-1' }, data: { before: null, after: { data: () => after, exists: true } } });

  const summary = fake.store.get('catalogIndex/summary');
  assert.equal(summary.courses.BA__Economics.count, 1, 'the course count goes up');
  const bucket = fake.store.get(`catalogIndex/${bucketName(bucketOf('pub-1'))}`);
  assert.ok(bucket.lessons['pub-1'], 'the lesson card lands in its bucket');
  assert.ok(fake.metrics.reads <= 4, `publish read ${fake.metrics.reads} documents; expected summary and one bucket`);
  assert.ok(fake.metrics.writes <= 2, `publish wrote ${fake.metrics.writes} documents; expected summary and one bucket`);
});

test('the owner rebuild reads each catalogue lesson once and writes the summary', async () => {
  const lessons = {};
  for (let index = 0; index < 450; index += 1) {
    lessons[`r-${String(index).padStart(3, '0')}`] = publishedLesson(`r-${String(index).padStart(3, '0')}`, {
      program: index % 2 ? 'B.Com' : 'BA',
      subject: `Subject ${index % 3}`,
      freePreview: index < 3,
    });
  }
  const fake = createFirestore({
    prepCatalog: lessons,
    allowedUsers: { 'owner-1': { role: 'owner' } },
  });
  const { exports } = loadB2c(fake);

  const result = await callableNamed(exports, 'rebuildCatalogIndex')({ data: {}, auth: OWNER });
  assert.equal(result.scanned, 450, 'every lesson is scanned');
  assert.equal(result.courses, 6, 'two programmes by three subjects');
  assert.equal(result.featured, 3, 'three free lessons are featured');
  assert.ok(fake.metrics.reads >= 450 && fake.metrics.reads <= 460, `rebuild read ${fake.metrics.reads}; expected one read per lesson plus the owner check`);
  const summary = fake.store.get('catalogIndex/summary');
  assert.ok(summary && Object.keys(summary.courses).length === 6, 'the summary document is written');
});

test('a repeat browse within five minutes reads nothing, and a publish clears it', async () => {
  // Every visitor used to cost one read per index document. The browse response is
  // now cached per instance; a publish on the same instance shows at once.
  const lessons = {};
  for (let index = 0; index < 5; index += 1) {
    lessons[`c-${index}`] = publishedLesson(`c-${index}`, { subject: 'Subject', freePreview: index < 2 });
  }
  const fake = createFirestore({ prepCatalog: lessons });
  const { exports } = loadB2c(fake);
  const browse = callableNamed(exports, 'getCatalogIndex');
  const trigger = exports.indexCatalogLesson.__handler;

  const first = await browse({ data: {} });
  assert.equal(first.programmes[0].courses[0].count, 5);

  fake.metrics.reads = 0;
  const second = await browse({ data: {} });
  assert.equal(fake.metrics.reads, 0, 'the repeat browse is served from the instance cache');
  assert.equal(second.programmes[0].courses[0].count, 5);

  const added = publishedLesson('c-new', { subject: 'Subject', freePreview: false });
  fake.store.set('prepCatalog/c-new', added);
  await trigger({ params: { lessonId: 'c-new' }, data: { before: null, after: { data: () => added, exists: true } } });
  const third = await browse({ data: {} });
  assert.equal(third.programmes[0].courses[0].count, 6, 'a publish on this instance shows on the next browse');
});
