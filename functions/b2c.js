// functions/b2c.js
//
// The Vriddhi Lesson Studio B2C module: catalogue reads, plan purchase, lesson access,
// entitlements and launch-day access codes.
//
// Everything here is a callable because the browser never gets to decide what
// it may read. The catalogue *listing* is public data (it is the SEO surface),
// but a lesson deck is served only after `decideLessonAccess` approves it, and
// the entitlement document can only be written by `activatePlan`, which only
// accepts a payment signature or an owner-issued access code.

const crypto = require('node:crypto');
const { FieldPath, FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const {
  applyLessonChange,
  INDEX_VERSION,
  bucketName,
  bucketOf,
  showcaseCards,
  publishedCodesIn,
  buildIndex,
  courseList,
  INDEX_BUCKETS,
  allLessons,
  featuredLessons,
  mergeIndex,
} = require('./catalog-index-logic');
const { defineSecret } = require('firebase-functions/params');
const { getAuth } = require('firebase-admin/auth');

const {
  buildReviewQueue,
  gradeAttempt,
  lessonMastery,
  mergeAttemptIntoState,
  normalizeQuestions,
  toPublicQuestions,
} = require('./practice-logic');

const {
  PLANS,
  PAID_PLAN_IDS,
  applyConsumption,
  assertAccessCodeShape,
  assertScopeForPlan,
  decideLessonAccess,
  formatAccessCode,
  getPlan,
  hashAccessCode,
  lessonSlug,
  allocateCatalogSlug,
  normalizeLearnerProfile,
  planPricePaise,
  publicCatalogView,
  resolveAccount,
  toCatalogEntry,
  verifyRazorpaySignature,
  applyPlanOverrides,
  validatePlanOverrides,
  isUnlimitedFreeEmail,
  validateLessonFeedback,
  normalizeBranch,
  normalizeSubjectList,
  passesForOrder,
  mergePasses,
  assertPassCapacity,
  removePassesForOrder,
  MAX_SUBJECTS_PER_ORDER,
} = require('./b2c-logic');

// App Check: anonymous browse endpoints reject requests without a valid App Check
// token once the shared flag is true. Every learner and owner endpoint is unchanged.
const { ENFORCE_APP_CHECK } = require('./app-check');

const B2C_CALLABLE_OPTIONS = {
  region: 'asia-south1',
  timeoutSeconds: 60,
  memory: '256MiB',
  maxInstances: 10,
};

// Declared before any callable that references them: a callable's `secrets:`
// option is evaluated at module load, so a later `const` would be in its
// temporal dead zone and crash the whole deploy.
const RAZORPAY_WEBHOOK_SECRET = defineSecret('RAZORPAY_WEBHOOK_SECRET');
// When this process (this deployed revision) started. Secrets are read from the
// environment the revision was built with, so a key saved afterwards is
// invisible until the functions are redeployed — this lets the console say so.
const FUNCTION_STARTED_AT = Date.now();
const RAZORPAY_KEY_ID = defineSecret('RAZORPAY_KEY_ID');
const RAZORPAY_KEY_SECRET = defineSecret('RAZORPAY_KEY_SECRET');
// The Apps Script web app that appends feedback rows to the Google Sheet, and its
// shared token. Both stay on the server; the browser never sees them.
const FEEDBACK_SHEET_URL = defineSecret('FEEDBACK_SHEET_URL');
const FEEDBACK_SHEET_TOKEN = defineSecret('FEEDBACK_SHEET_TOKEN');
const LESSON_FEEDBACK = 'lessonFeedback';

const CATALOGUE = 'prepCatalog';
const PLAN_CONFIG = 'planConfig';
const ENTITLEMENTS = 'entitlements';
const ACCESS_CODES = 'accessCodes';
const ORDERS = 'prepOrders';
const PRACTICE = 'practiceQuestions';
const PROGRESS = 'prepProgress';

// Public listing is cheap and cacheable; a learner may scroll a lot of it.
const CATALOGUE_PAGE_SIZE = 20;
const CATALOGUE_MAX_PAGE_SIZE = 50;
// One summary document holds the course list and the free lessons (see
// catalog-index-logic.js). Kept apart from the lesson collection so a visit
// reads one document, not the whole catalogue.
const CATALOG_INDEX = 'catalogIndex';
const INDEX_SUMMARY_DOC = 'summary';
const PROGRAMME_ORDER = ['B.Com', 'B.Sc', 'BBA', 'BA', 'BCA', 'B.E. / B.Tech', 'Placement Aptitude'];
const REBUILD_PAGE = 200;

// Upper bound on the per-learner dashboard scan. Costs one read per lesson, so
// it is bounded rather than unbounded: a learner who practises 500 lessons must
// not make the dashboard cost 500 reads on every open.
const PROGRESS_SCAN_LIMIT = 100;

// How many lessons the revision queue may consider in one call. Each lesson that
// has something due costs one bank read, and the queue only shows ten questions,
// so a much larger number would buy nothing.
const REVISION_LESSON_LIMIT = 20;

function callable(handler, extraOptions = {}) {
  return onCall({ ...B2C_CALLABLE_OPTIONS, ...extraOptions }, handler);
}

function requireLearner(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in to open this lesson.');
  }
  return request.auth;
}

/** Owners can issue access codes and inspect entitlements. Never the browser. */
async function requireOwner(request, db) {
  const auth = requireAuthForOwner(request);
  const snapshot = await db.collection('allowedUsers').doc(auth.uid).get();
  const role = snapshot.exists ? snapshot.data()?.role : null;
  if (role !== 'owner') {
    throw new HttpsError('permission-denied', 'Only a workspace owner can do this.');
  }
  return auth;
}

function requireAuthForOwner(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  return request.auth;
}

/**
 * The earliest due date across a lesson's questions.
 *
 * Stored on the lesson progress document so `getRevisionQueue` can ask Firestore
 * for "lessons with something due" instead of reading every lesson the learner
 * has ever practised and filtering in memory. Without this field the queue cost
 * grew with total lessons practised; with it, the cost grows with what is
 * actually due today, which is what "revision" means.
 *
 * Returns null when the lesson has nothing scheduled, in which case the field is
 * omitted (Firestore cannot order by null and we never want it in the index).
 */
function nextDueAtFor(stateMap) {
  let earliest = null;
  for (const state of Object.values(stateMap || {})) {
    const dueAt = state && state.dueAt;
    const millis = typeof dueAt?.toMillis === 'function' ? dueAt.toMillis() : Number(dueAt);
    if (!Number.isFinite(millis)) continue;
    if (earliest === null || millis < earliest) earliest = millis;
  }
  return earliest;
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// ── catalogue (public) ───────────────────────────────────────────────────────

/**
 * Browse the catalogue. Anonymous, no auth: this is the shop window and the
 * page Google indexes.
 *
 * Deliberately returns teaser scenes only (see publicCatalogView), so a
 * scraper cannot harvest full lesson decks from the listing.
 */
exports.listCatalog = callable(async request => {
  const db = getFirestore();
  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const limit = clampInt(data.limit, CATALOGUE_PAGE_SIZE, 1, CATALOGUE_MAX_PAGE_SIZE);
  const program = text(data.program, 120);
  const subject = text(data.subject, 180);
  const semester = text(data.semester, 40);
  // Branch (CSE/ECE/EEE/MECH/CIVIL). Without it the B.E./B.Tech shelf mixed all
  // five branches under one semester, because they share module titles and
  // differ only in the course code — so a CSE student saw MECH modules as CSE.
  const branch = text(data.branch, 20);
  const cursor = text(data.cursor, 200);

  let query = db.collection(CATALOGUE).where('status', '==', 'published');
  // Firestore needs the first range/equality filter to match the orderBy, so
  // filtering happens in a stable order and paginates by document id.
  if (program) query = query.where('program', '==', program);
  else if (subject) query = query.where('subject', '==', subject);

  // The semester filter used to be read, echoed back in `filters`, and then
  // never applied — so the page promised "filed by programme, subject and
  // semester" and silently returned every semester. Each combination has its own
  // composite index, listed in firestore.indexes.json.
  if (semester) query = query.where('semester', '==', semester);
  if (branch) query = query.where('branch', '==', branch);

  query = query.orderBy('publishedAt', 'desc').limit(limit + 1);

  if (cursor) {
    const anchor = await db.collection(CATALOGUE).doc(cursor).get();
    if (anchor.exists) query = query.startAfter(anchor);
  }

  let snapshot;
  try {
    snapshot = await query.get();
  } catch (error) {
    // A composite index may not exist yet on a fresh project. Fail with an
    // actionable message instead of a bare internal error.
    console.error('Catalogue query failed:', error.code || error.name);
    throw new HttpsError('failed-precondition', 'The catalogue index is still building. Please try again shortly.');
  }

  const documents = snapshot.docs;
  const hasMore = documents.length > limit;
  const page = hasMore ? documents.slice(0, limit) : documents;

  return {
    lessons: page.map(doc => publicCatalogView({ id: doc.id, ...doc.data() })),
    nextCursor: hasMore ? page[page.length - 1].id : null,
    filters: { program, subject, semester: semester || null, branch: branch || null },
    // Prices actually in force (owner overrides applied), so the storefront
    // cards can never show a price the charge would not honour.
    plans: publicPlanSummary(await effectivePlans(db)),
  };
}, { enforceAppCheck: ENFORCE_APP_CHECK });

/**
 * Keep `catalogIndex/summary` in step with the catalogue. Runs once per write
 * and only when a published lesson is involved, so drafts cost nothing. If the
 * summary has never been built, the trigger leaves it alone: the owner's
 * rebuild reads everything, and a partial summary would show a wrong course list.
 */
exports.indexCatalogLesson = onDocumentWritten({
  region: 'asia-south1',
  document: `${CATALOGUE}/{lessonId}`,
  timeoutSeconds: 60,
  memory: '256MiB',
}, async event => {
  const lessonId = event.params?.lessonId;
  const beforeSnap = event.data?.before;
  const afterSnap = event.data?.after;
  const before = beforeSnap && beforeSnap.exists ? beforeSnap.data() : null;
  const after = afterSnap && afterSnap.exists ? afterSnap.data() : null;
  const publishedBefore = before && before.status === 'published';
  const publishedAfter = after && after.status === 'published';
  if (!lessonId || (!publishedBefore && !publishedAfter)) return;

  const db = getFirestore();
  const summaryRef = db.collection(CATALOG_INDEX).doc(INDEX_SUMMARY_DOC);
  const bucketRef = db.collection(CATALOG_INDEX).doc(bucketName(bucketOf(lessonId)));
  await db.runTransaction(async transaction => {
    const summarySnap = await transaction.get(summaryRef);
    // Not built, or built by an older version: the next browse rebuilds it.
    if (!summarySnap.exists || summarySnap.data().version !== INDEX_VERSION) return;
    const bucketSnap = await transaction.get(bucketRef);
    const bucket = bucketSnap.exists ? bucketSnap.data() : { lessons: {} };
    const next = applyLessonChange(
      { courses: summarySnap.data().courses || {}, lessons: bucket.lessons || {} },
      lessonId,
      before,
      after,
    );
    // Write every part of the summary, not just the course counts: `set` replaces
    // the document, so listing only `courses` silently deleted the free cards,
    // the featured strip and the per-branch course codes on the first publish or
    // retraction after a rebuild. The storefront then lost its free lesson and the
    // syllabus page lost its ticks until someone rebuilt by hand.
    transaction.set(summaryRef, {
      version: INDEX_VERSION,
      courses: next.courses,
      showcase: next.showcase,
      featured: next.featured,
      codes: next.codes,
    });
    transaction.set(bucketRef, { lessons: next.lessons });
  });
  clearBrowseCache();
});

// Per-instance cache of the browse response. Without it every visitor costs one
// read per index document (summary, every bucket) plus the plan overrides. Five
// minutes bounds how long a new lesson or price can stay hidden on an instance
// that did not make the change; a publish or price change on the same instance
// clears the cache at once.
const BROWSE_CACHE_MS = 5 * 60 * 1000;
let browseCache = null; // { until, body } — the course list (summary only)
let lessonsCache = null; // { until, body } — every lesson card (buckets)

function clearBrowseCache() {
  browseCache = null;
  lessonsCache = null;
}

// One scan of the catalogue, shared by the owner's rebuild and the first browse
// after deploy. Concurrent callers share one scan (per instance), so a burst of
// visitors cannot each pay for a full read of the catalogue.
let indexBuild = null;
let indexRetryAfter = 0;
const INDEX_RETRY_MS = 5 * 60 * 1000;

async function rebuildIndexFromCatalogue(db) {
  const documents = [];
  let last = null;
  for (;;) {
    let query = db.collection(CATALOGUE).orderBy(FieldPath.documentId()).limit(REBUILD_PAGE);
    if (last) query = query.startAfter(last);
    const page = await query.get();
    for (const doc of page.docs) documents.push({ id: doc.id, data: doc.data() });
    if (page.docs.length < REBUILD_PAGE) break;
    last = page.docs[page.docs.length - 1];
  }
  // Build everything in memory first: an oversized bucket throws here and writes nothing.
  const { summary, buckets } = buildIndex(documents);
  const index = db.collection(CATALOG_INDEX);
  await index.doc(INDEX_SUMMARY_DOC).set(summary);
  await Promise.all(buckets.map((bucket, i) => index.doc(bucketName(i)).set(bucket)));
  return { summary: mergeIndex(summary, buckets), scanned: documents.length };
}

/**
 * The catalogue index. `withLessons: false` reads ONLY the summary document:
 * courses, semester counts, the per-programme free lessons and the published
 * course codes — everything the course list draws. The lesson cards live in the
 * bucket documents and are read only when a learner actually searches.
 */
async function loadIndexSummary(db, { withLessons = true } = {}) {
  const index = db.collection(CATALOG_INDEX);
  const snapshot = await index.doc(INDEX_SUMMARY_DOC).get();
  if (snapshot.exists && snapshot.data().version === INDEX_VERSION) {
    if (!withLessons) return { summary: mergeIndex(snapshot.data(), []), built: false };
    // One read per bucket, in parallel: INDEX_BUCKETS reads, cached by the client.
    const buckets = await Promise.all(
      Array.from({ length: INDEX_BUCKETS }, (_, i) => index.doc(bucketName(i)).get()),
    );
    const bucketData = buckets.map(bucket => (bucket.exists ? bucket.data() : null));
    return { summary: mergeIndex(snapshot.data(), bucketData), built: false };
  }
  // A failed build must not be retried by every visitor: each retry scans the whole
  // catalogue. After a failure, this instance refuses to rebuild for five minutes.
  if (Date.now() < indexRetryAfter) throw new HttpsError('unavailable', 'The catalogue index is being rebuilt. Please retry shortly.');
  if (!indexBuild) {
    indexBuild = rebuildIndexFromCatalogue(db)
      .catch(error => {
        indexRetryAfter = Date.now() + INDEX_RETRY_MS;
        throw error;
      })
      .finally(() => { indexBuild = null; });
  }
  const { summary } = await indexBuild;
  return { summary, built: true };
}

/** `{ CSE: ['BCSE104', …] }` — codes with a published lesson, for the syllabus rows. */
function publishedCodesByBranch(summary) {
  const codes = (summary && summary.codes) || {};
  const out = {};
  for (const branch of Object.keys(codes)) {
    const list = publishedCodesIn(summary, branch);
    if (list.length) out[branch] = list;
  }
  return out;
}

/**
 * The storefront's browse page: the course list and three free lessons, from
 * one document read. Lessons are loaded only when a learner opens a course.
 */
// The first build reads every lesson in one invocation, so it gets more time than
// a normal browse. (The setting also makes the deploy treat this function as changed.)
// 1 GiB: the first build (and any rebuild) holds every published lesson in memory.
// At 256 MiB the build ran out of memory on the live catalogue.
exports.getCatalogIndex = callable(async request => {
  const now = Date.now();
  if (browseCache && now < browseCache.until) return browseCache.body;
  const db = getFirestore();
  // Summary only: no lesson cards. At 5,324 published lessons the cards were
  // 3.3 MB on every cold load, for a screen that draws 245 courses.
  const { summary } = await loadIndexSummary(db, { withLessons: false });
  const body = {
    programmes: courseList(summary, PROGRAMME_ORDER),
    // One free lesson per programme; the shelf picks one per group.
    showcase: showcaseCards(summary),
    // The newest free lessons overall, for a chip that is not "All".
    featured: Array.isArray(summary.featured) ? summary.featured : [],
    // Which syllabus course codes already have a published lesson, per branch.
    publishedCodes: publishedCodesByBranch(summary),
    indexed: true,
    plans: publicPlanSummary(await effectivePlans(db)),
  };
  browseCache = { until: now + BROWSE_CACHE_MS, body };
  return body;
}, { timeoutSeconds: 120, memory: '1GiB', enforceAppCheck: ENFORCE_APP_CHECK });

/**
 * Every published lesson's card, for search — the half of the old browse
 * response that was expensive. The storefront asks for it the first time a
 * learner types in the search box, not on page load.
 */
exports.getCatalogLessons = callable(async request => {
  const now = Date.now();
  if (lessonsCache && now < lessonsCache.until) return lessonsCache.body;
  const db = getFirestore();
  const { summary } = await loadIndexSummary(db);
  const body = {
    lessons: allLessons(summary),
    // The cards a search hit shows, so a hit opens without another read.
    indexed: true,
  };
  lessonsCache = { until: now + BROWSE_CACHE_MS, body };
  return body;
}, { timeoutSeconds: 120, memory: '1GiB', enforceAppCheck: ENFORCE_APP_CHECK });

/**
 * Owner-only: force a full rebuild of the index, for example after a bulk import
 * or if the counts ever drift. The index also rebuilds itself once if missing.
 */
exports.rebuildCatalogIndex = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);
  const { summary, scanned } = await rebuildIndexFromCatalogue(db);
  return {
    scanned,
    courses: Object.keys(summary.courses).length,
    featured: featuredLessons(summary, Number.MAX_SAFE_INTEGER).length,
  };
}, { timeoutSeconds: 120, memory: '1GiB' });

/**
 * Append one feedback row to the Google Sheet through its Apps Script web app.
 * Throws when the sheet does not confirm the row, so the learner can try again
 * and nothing is recorded as saved that the sheet did not receive.
 */
async function appendFeedbackRow(url, token, row) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, row }),
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Sheet returned HTTP ${response.status}`);
  const body = await response.json().catch(() => null);
  if (!body || body.ok !== true) throw new Error('Sheet did not accept the feedback row');
}

/**
 * A learner rates a lesson (1 to 5 stars) and may add a suggestion. One rating is
 * kept per learner per lesson: the document id makes a repeat a no-op, so the
 * sheet never gets a duplicate from a double tap. No name or email is sent.
 */
exports.submitLessonFeedback = callable(async request => {
  const auth = requireLearner(request);
  let feedback;
  try {
    feedback = validateLessonFeedback(request.data);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }
  const url = FEEDBACK_SHEET_URL.value();
  const token = FEEDBACK_SHEET_TOKEN.value();
  if (!url || !token) {
    throw new HttpsError('failed-precondition', 'Feedback is not connected yet. Please try again later.');
  }

  const db = getFirestore();
  const lessonSnap = await db.collection(CATALOGUE).doc(feedback.lessonId).get();
  if (!lessonSnap.exists || lessonSnap.data().status !== 'published') {
    throw new HttpsError('not-found', 'That lesson is not published.');
  }
  const lesson = lessonSnap.data();

  const ref = db.collection(LESSON_FEEDBACK).doc(`${auth.uid}__${feedback.lessonId}`);
  if ((await ref.get()).exists) return { ok: true, duplicate: true };

  try {
    await appendFeedbackRow(url, token, [
      new Date().toISOString(),
      feedback.lessonId,
      lesson.topic || '',
      lesson.subject || '',
      lesson.program || '',
      lesson.semester || '',
      feedback.rating,
      feedback.suggestion,
    ]);
  } catch (error) {
    console.error('Lesson feedback was not saved to the sheet:', error.message);
    throw new HttpsError('unavailable', 'Could not save your feedback. Please try again in a moment.');
  }
  await ref.set({ rating: feedback.rating, createdAt: FieldValue.serverTimestamp() });
  return { ok: true, duplicate: false };
}, { secrets: [FEEDBACK_SHEET_URL, FEEDBACK_SHEET_TOKEN] });

/** One public lesson page: metadata + teaser scenes, still no full deck. */
exports.getLessonPreview = callable(async request => {
  const db = getFirestore();
  const slug = text(request.data?.slug, 160);
  if (!slug) throw new HttpsError('invalid-argument', 'A lesson slug is required.');

  const snapshot = await db.collection(CATALOGUE).where('slug', '==', slug).limit(1).get();
  if (snapshot.empty) throw new HttpsError('not-found', 'That lesson is not published.');

  const doc = snapshot.docs[0];
  const entry = { id: doc.id, ...doc.data() };
  if (entry.status !== 'published') throw new HttpsError('not-found', 'That lesson is not published.');

  return publicCatalogView(entry, { includePreviews: true });
}, { enforceAppCheck: ENFORCE_APP_CHECK });

// ── entitlements ─────────────────────────────────────────────────────────────

/**
 * The learner's own plan state. Safe to call for anyone signed in: it returns
 * only their own document, resolved through the same function the server uses
 * to grant access, so the UI can never show a plan the server will not honour.
 */
/**
 * resolveAccount plus the unlimited-free exemption. The exemption comes from
 * the VERIFIED Firebase auth token email against UNLIMITED_FREE_EMAILS in
 * b2c-logic (owner + student test accounts — owner request), never from
 * client input, and is never stored: editing the list takes effect on the
 * learner's next request with no migration.
 */
function resolveAccountForAuth(raw, auth, now = Date.now()) {
  const account = resolveAccount(raw, now);
  const token = (auth && auth.token) || {};
  // An email the learner has not proved they own is a claim, not an identity:
  // anyone can register `someone@example.com` with any password, and a listed
  // address would then hand them the whole catalogue. Verification, or an owner
  // custom claim (`unlimitedFree`), is the only way in.
  const verified = token.email_verified === true;
  if (verified && (token.unlimitedFree === true || isUnlimitedFreeEmail(token.email))) {
    return { ...account, unlimitedFree: true, monthlyLessonLimit: null, usedThisMonthRatio: 0 };
  }
  return account;
}

exports.getMyEntitlement = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const snapshot = await db.collection(ENTITLEMENTS).doc(auth.uid).get();
  const account = resolveAccountForAuth(snapshot.exists ? snapshot.data() : null, auth, Date.now());

  return {
    ...account,
    plans: PAID_PLAN_IDS.map(id => {
      const plan = getPlan(id);
      return {
        id: plan.id,
        name: plan.name,
        pricePaise: plan.pricePaise,
        priceLabel: `₹${plan.pricePaise / 100}`,
        durationDays: plan.durationDays,
        scope: plan.scope,
        description: describePlan(plan),
      };
    }),
  };
});

/**
 * Plan descriptions are user-visible strings on the price card.
 *
 * Every clause here must be a feature the server actually honours. "Offline
 * audio" was removed because no download exists; selling it would be a refund
 * claim we could not win. `test_prep.js` asserts price-card copy stays truthful.
 */
function describePlan(plan) {
  if (plan.scope === 'subject') return 'Every lesson in one subject for 45 days, with practice and revision.';
  if (plan.scope === 'programme') return 'Every lesson in one programme and semester, with practice and revision.';
  return 'Every lesson in the catalogue for a year, with practice and revision.';
}

/**
 * Open a lesson. This is the only endpoint that returns a full deck, and it
 * enforces the plan on the server before doing so.
 *
 * Consumption is written in a transaction so two open tabs cannot each spend
 * the last free credit, and so re-opening an unlocked lesson is free.
 */
exports.getLesson = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const lessonId = text(request.data?.lessonId, 128);
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');

  const catalogRef = db.collection(CATALOGUE).doc(lessonId);
  const entitlementRef = db.collection(ENTITLEMENTS).doc(auth.uid);

  const result = await db.runTransaction(async transaction => {
    const [catalogSnapshot, entitlementSnapshot] = await Promise.all([
      transaction.get(catalogRef),
      transaction.get(entitlementRef),
    ]);

    if (!catalogSnapshot.exists) throw new HttpsError('not-found', 'That lesson is not published.');
    const entry = { id: catalogSnapshot.id, ...catalogSnapshot.data() };
    if (entry.status !== 'published') throw new HttpsError('not-found', 'That lesson is not published.');

    const raw = entitlementSnapshot.exists ? entitlementSnapshot.data() : null;
    const account = resolveAccountForAuth(raw, auth, Date.now());
    const decision = decideLessonAccess(account, entry, Date.now());

    if (decision.allowed && decision.willConsume) {
      const patch = applyConsumption(account, entry, decision, Date.now());
      if (patch) transaction.set(entitlementRef, patch, { merge: true });
    }

    return { entry, decision, account };
  });

  const { entry, decision, account } = result;
  if (!decision.allowed) {
    return {
      allowed: false,
      reason: decision.reason,
      paywall: paywallFor(decision.reason, entry, account),
      lesson: publicCatalogView(entry, { includePreviews: true }),
    };
  }

  return {
    allowed: true,
    reason: decision.reason,
    viaPlan: decision.viaPlan,
    consumedFreeCredit: decision.willConsume,
    lesson: {
      ...publicCatalogView(entry, { includePreviews: true }),
      scenes: entry.scenes,
      narrationAvailable: entry.scenes.some(scene => text(scene.narration, 1200)),
    },
  };
}, { cors: true });

/**
 * Plans in force: code defaults merged with the owner's console overrides
 * (planConfig/overrides). One read per order/activation/catalogue page — the
 * charge and the displayed price can never drift apart.
 */
async function effectivePlans(db) {
  const snapshot = await db.collection(PLAN_CONFIG).doc('overrides').get();
  const overrides = snapshot.exists ? snapshot.data() : null;
  return applyPlanOverrides(PLANS, overrides && overrides.overrides);
}

/** Public, read-only plan summary for the storefront price cards. */
function publicPlanSummary(plans) {
  return ['free', 'subject_pass', 'semester', 'annual']
    .filter((id) => plans[id])
    .map((id) => ({
      id,
      name: plans[id].name,
      pricePaise: plans[id].pricePaise,
      durationDays: plans[id].durationDays,
      scope: plans[id].scope,
    }));
}

function paywallFor(reason, entry, account = null) {
  if (reason === 'free_limit_reached') {
    return {
      headline: 'You have used your 3 free lessons this month.',
      detail: 'Unlock this subject for 45 days, or take the whole semester.',
      suggestedPlan: 'subject_pass',
      scopeHint: entry.subject || '',
    };
  }
  if (reason === 'out_of_scope') {
    // A semester pass crossing into another semester gets semester-specific
    // copy and the semester plan as the fix — "extend this subject" would be
    // the wrong offer for a learner who bought one semester (owner: buy 1 sem,
    // get 1 sem). Everything else keeps the generic subject copy.
    const scopedSemester = account && account.scopeSemester ? String(account.scopeSemester).trim() : '';
    const lessonSemester = entry.semester ? String(entry.semester).trim() : '';
    if (scopedSemester && lessonSemester && scopedSemester !== lessonSemester) {
      return {
        headline: `Semester ${lessonSemester} isn't in your Semester ${scopedSemester} pass.`,
        detail: `Your pass covers Semester ${scopedSemester}. The Semester ${lessonSemester} pass opens every Semester ${lessonSemester} lesson.`,
        suggestedPlan: 'semester',
        scopeHint: lessonSemester,
      };
    }
    return {
      headline: 'This lesson is outside your current pass.',
      detail: `Your pass covers ${entry.program || entry.subject}. Extend it to include this subject.`,
      suggestedPlan: entry.subject ? 'subject_pass' : 'semester',
      scopeHint: entry.subject || entry.program || '',
    };
  }
  return {
    headline: 'This lesson is not available yet.',
    detail: 'It may still be in review. Try the catalogue for published lessons.',
    suggestedPlan: null,
    scopeHint: '',
  };
}

// ── purchase ─────────────────────────────────────────────────────────────────

/**
 * Create an order record before payment. The browser receives the plan, price
 * and a server-generated order id; the amount is never taken from the client.
 *
 * Activation happens only in `razorpayWebhook`, after the signature is verified,
 * so a learner cannot grant themselves a plan by replaying a callable.
 */
exports.createPlanOrder = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const data = request.data && typeof request.data === 'object' ? request.data : {};

  const planId = text(data.planId, 40);
  const plans = await effectivePlans(db);
  const plan = plans[planId];
  if (!plan || !PAID_PLAN_IDS.includes(plan.id)) {
    throw new HttpsError('invalid-argument', 'Choose a paid plan.');
  }

  let subjects = [];
  try {
    subjects = plan.scope === 'subject'
      ? normalizeSubjectList(data.subjects, data.subject)
      : [];
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }
  const scope = {
    subject: subjects[0] || text(data.subject, 180),
    subjects,
    programme: text(data.programme, 120),
    semester: text(data.semester, 40),
  };
  try {
    assertScopeForPlan(plan.scope, scope);
    scope.branch = normalizeBranch(data.branch, scope.programme);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }

  // One Subject Pass per subject, so the total is the price times the count.
  const quantity = plan.scope === 'subject' ? Math.max(1, subjects.length) : 1;
  if (quantity > MAX_SUBJECTS_PER_ORDER) {
    throw new HttpsError('invalid-argument', `Choose up to ${MAX_SUBJECTS_PER_ORDER} subjects per purchase.`);
  }
  // Refuse the sale rather than truncate the pass later: buying past the cap used
  // to mark the order paid and drop the pass in the same transaction.
  try {
    assertPassCapacity((await db.collection(ENTITLEMENTS).doc(auth.uid).get()).data(), Date.now());
  } catch (error) {
    throw new HttpsError('failed-precondition', error.message);
  }

  const amountPaise = plan.pricePaise * quantity;
  const orderRef = db.collection(ORDERS).doc();

  // Razorpay's own order id comes back from their API. The amount and currency
  // are decided here, never by the browser: the client only ever receives them.
  let razorpayOrderId = '';
  const keyId = RAZORPAY_KEY_ID.value();
  const keySecret = RAZORPAY_KEY_SECRET.value();

  if (keyId && keySecret) {
    try {
      const created = await createRazorpayOrder({
        amountPaise,
        receipt: orderRef.id,
        notes: { uid: auth.uid, planId: plan.id, orderId: orderRef.id },
        keyId,
        keySecret,
      });
      razorpayOrderId = created.id;
    } catch (error) {
      console.error('Razorpay order creation failed:', error.message);
      throw new HttpsError('unavailable', 'Could not start the payment. Please try again in a moment.');
    }
  }

  await orderRef.create({
    uid: auth.uid,
    email: auth.token.email || '',
    planId: plan.id,
    amountPaise,
    currency: 'INR',
    status: razorpayOrderId ? 'awaiting_payment' : 'created',
    razorpayOrderId,
    quantity,
    ...scope,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  if (!razorpayOrderId) {
    // Not an error the learner caused: payments are simply not switched on yet.
    // They get an honest message and a code path that still works.
    throw new HttpsError(
      'failed-precondition',
      'Payments are being switched on. Use an access code from your campus representative, or try again shortly.'
    );
  }

  return {
    orderId: orderRef.id,
    razorpayOrderId,
    keyId,
    planId: plan.id,
    planName: plan.name,
    amountPaise,
    currency: 'INR',
    quantity,
    ...scope,
  };
}, { secrets: [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET] });

/**
 * Create a Razorpay order with the server-held keys.
 * Isolated so the network call is trivially replaceable in a test.
 */
async function createRazorpayOrder({ amountPaise, receipt, notes, keyId, keySecret }) {
  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
    },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Razorpay returned HTTP ${response.status}`);
  }
  const order = await response.json();
  if (!order || !order.id) throw new Error('Razorpay returned no order id');
  return order;
}

/**
 * Verify the checkout handshake returned by Razorpay Checkout.
 *
 * Checkout signs `${order_id}|${payment_id}` with the key secret. Verifying it
 * here means a learner sees their plan activate immediately instead of waiting
 * for the webhook, and a forged browser response still activates nothing.
 */
exports.confirmCheckoutPayment = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();

  const orderId = text(request.data?.orderId, 128);
  const paymentId = text(request.data?.razorpayPaymentId, 128);
  const signature = text(request.data?.razorpaySignature, 256);
  if (!orderId || !paymentId || !signature) {
    throw new HttpsError('invalid-argument', 'The payment confirmation is incomplete.');
  }

  const orderRef = db.collection(ORDERS).doc(orderId);
  const orderSnapshot = await orderRef.get();
  if (!orderSnapshot.exists) throw new HttpsError('not-found', 'That order no longer exists.');
  const order = orderSnapshot.data();
  if (order.uid !== auth.uid) throw new HttpsError('permission-denied', 'That order belongs to another account.');

  // Never take the Razorpay order id from the browser. The signature must cover
  // the order id stored on THIS order, otherwise a valid signature from one
  // paid order could be replayed to activate any other unpaid order of the same
  // amount (e.g. a second Subject Pass for a different subject).
  const razorpayOrderId = order.razorpayOrderId;
  if (!razorpayOrderId) {
    throw new HttpsError('failed-precondition', 'Payments are not configured yet.');
  }
  const secret = RAZORPAY_KEY_SECRET.value();
  if (!secret) throw new HttpsError('failed-precondition', 'Payments are not configured yet.');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${paymentId}`)
    .digest('hex');
  const provided = signature.trim().toLowerCase();
  const valid = expected.length === provided.length
    && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));

  if (!valid) {
    console.warn('Checkout confirmation rejected: bad signature');
    throw new HttpsError('permission-denied', 'That payment could not be verified.');
  }

  await activateOrder(db, orderId, {
    amount: order.amountPaise,
    id: paymentId,
    order_id: razorpayOrderId,
  });
  return { ok: true, planId: order.planId };
}, { secrets: [RAZORPAY_KEY_SECRET] });

/**
 * Razorpay webhook. Verified against the raw body, so it must be deployed with
 * invoker access to everyone but authenticated by signature, not by auth token.
 */

exports.razorpayWebhook = require('firebase-functions/v2/https').onRequest(
  {
    region: 'asia-south1',
    secrets: [RAZORPAY_WEBHOOK_SECRET],
    maxInstances: 5,
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method not allowed');
      return;
    }

    // The signature covers the exact bytes Razorpay sent, so the raw body is
    // required. `req.rawBody` is populated by the Functions runtime.
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : '';
    const signature = req.get('x-razorpay-signature') || '';
    const secret = RAZORPAY_WEBHOOK_SECRET.value();

    if (!verifyRazorpaySignature(rawBody, signature, secret)) {
      console.warn('Razorpay webhook rejected: invalid signature');
      res.status(401).send('Invalid signature');
      return;
    }

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch (_) {
      res.status(400).send('Invalid JSON');
      return;
    }

    const payment = event?.payload?.payment?.entity;
    if (!payment) {
      // Other event types are acknowledged so Razorpay stops retrying.
      res.status(200).send('ignored');
      return;
    }

    const accepted = ['payment.captured', 'order.paid'];
    if (!accepted.includes(String(event.event))) {
      res.status(200).send('ignored');
      return;
    }

    const db = getFirestore();
    const razorpayOrderId = text(payment.order_id, 128);
    if (!razorpayOrderId) {
      res.status(200).send('no-order');
      return;
    }

    // The Firestore document id is NOT the Razorpay order id: `createPlanOrder`
    // mints its own id and stores the Razorpay id on the document. The webhook
    // used to look the order up by `payment.order_id`, so it never found the
    // document and the backstop never activated anything. The order id we minted
    // travels back in the payment notes; fall back to a lookup for older orders.
    let orderId = text(payment.notes?.orderId, 128);
    if (!orderId) {
      const found = await db.collection(ORDERS)
        .where('razorpayOrderId', '==', razorpayOrderId)
        .limit(1)
        .get();
      orderId = found.empty ? '' : found.docs[0].id;
    }
    if (!orderId) {
      // Nothing of ours to activate; acknowledge so Razorpay stops retrying.
      console.warn('Razorpay webhook for an unknown order');
      res.status(200).send('no-order');
      return;
    }

    try {
      await activateOrder(db, orderId, payment);
      res.status(200).send('ok');
    } catch (error) {
      console.error('Plan activation failed:', error.code || error.name);
      // A 5xx makes Razorpay retry, which is what we want for a transient fault.
      res.status(500).send('activation-failed');
    }
  }
);

/**
 * Activate a paid order exactly once. Idempotent: Razorpay retries webhooks, so
 * a replayed event must not extend the plan a second time.
 */
async function activateOrder(db, orderId, payment) {
  const orderRef = db.collection(ORDERS).doc(orderId);

  await db.runTransaction(async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists) throw new Error('Unknown order');
    const order = orderSnapshot.data();

    if (order.status === 'paid') return; // already activated
    if (!order.razorpayOrderId) throw new Error('Order has no Razorpay order id');
    if (payment.order_id && payment.order_id !== order.razorpayOrderId) {
      // Both the checkout handshake and the webhook must be tied to the exact
      // Razorpay order that was created for this Firestore order document.
      throw new Error('Payment belongs to a different Razorpay order');
    }
    if (Number(payment.amount) !== Number(order.amountPaise)) {
      throw new Error('Amount mismatch');
    }

    const plans = await effectivePlans(db);
    const plan = plans[order.planId];
    if (!plan) throw new Error('Unknown plan on order');

    const now = Date.now();
    const entitlementRef = db.collection(ENTITLEMENTS).doc(order.uid);
    const entitlementSnapshot = await transaction.get(entitlementRef);
    const merged = mergePasses(
      entitlementSnapshot.exists ? entitlementSnapshot.data() : null,
      passesForOrder({ ...order, orderId }, plan),
      now
    );
    transaction.set(entitlementRef, merged, { merge: true });

    transaction.update(orderRef, {
      status: 'paid',
      paymentId: text(payment.id, 128),
      paidAt: new Date(now),
      updatedAt: new Date(now),
    });
  });
}

/**
 * Owner-only: record a refund and take back what the order granted, in one
 * transaction. Until this existed the only supported way to honour a refund was
 * to hand-edit `entitlements` and `prepOrders` in the Firebase console, with no
 * trail — while `terms.html` promised refunds within 7 days.
 *
 * The money movement itself happens in the Razorpay dashboard, because that is
 * where the refund is authenticated. This callable makes the books agree with the
 * money: order `refunded`, the passes that order paid for removed, an
 * `adminAudit` row, and a clear answer about any pass that was left alone.
 *
 * Idempotent: refunding twice reports `changed: false` and writes nothing.
 */
exports.refundOrder = callable(async request => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);

  const orderId = text(request.data?.orderId, 128);
  const reason = text(request.data?.reason, 200);
  if (!orderId) throw new HttpsError('invalid-argument', 'Give the order id being refunded.');

  const orderRef = db.collection(ORDERS).doc(orderId);

  const result = await db.runTransaction(async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists) throw new HttpsError('not-found', 'No order with that id.');
    const order = orderSnapshot.data();

    if (order.status === 'refunded') {
      return { changed: false, order, removed: [], shared: [] };
    }
    // A refund of an unpaid order is a correction, not a refund: nothing was
    // granted, so nothing is taken back.
    if (order.status !== 'paid') {
      throw new HttpsError('failed-precondition', 'Only a paid order can be refunded.');
    }

    const entitlementRef = db.collection(ENTITLEMENTS).doc(order.uid);
    const entitlementSnapshot = await transaction.get(entitlementRef);
    const raw = entitlementSnapshot.exists ? entitlementSnapshot.data() : null;
    const { passes, removed, shared } = removePassesForOrder(raw, orderId);

    if (entitlementSnapshot.exists) {
      const now = Date.now();
      const active = passes.filter(pass => pass.validUntil > now);
      const headline = active.sort((a, b) => b.validUntil - a.validUntil)[0] || null;
      const plan = headline ? getPlan(headline.planId) : null;
      transaction.set(entitlementRef, {
        passes,
        // The headline fields are what older readers use; keep them in step with
        // whatever is left, or fall back to free.
        plan: plan ? plan.id : 'free',
        validFrom: headline ? new Date(headline.validFrom) : null,
        validUntil: headline ? new Date(headline.validUntil) : null,
        scopeSubject: headline ? headline.subject : '',
        scopeProgramme: headline ? headline.programme : '',
        scopeSemester: headline ? headline.semester : '',
        scopeBranch: headline ? headline.branch : '',
        refundedAt: new Date(now),
        updatedAt: new Date(now),
      }, { merge: true });
    }

    transaction.update(orderRef, {
      status: 'refunded',
      refundedAt: new Date(),
      refundedBy: auth.uid,
      ...(reason ? { refundReason: reason } : {}),
      updatedAt: new Date(),
    });

    return { changed: true, order, removed, shared };
  });

  if (result.changed) {
    await db.collection('adminAudit').add({
      action: 'refund_order',
      orderId,
      uid: result.order.uid,
      planId: result.order.planId,
      amountPaise: result.order.amountPaise,
      removedPasses: result.removed.map(pass => passKeyForAudit(pass)),
      ...(reason ? { reason } : {}),
      actorUid: auth.uid,
      at: FieldValue.serverTimestamp(),
    });
  }

  return {
    ok: true,
    changed: result.changed,
    orderId,
    status: 'refunded',
    planId: result.order.planId,
    amountPaise: result.order.amountPaise,
    removedPasses: result.removed.length,
    // Passes another order also paid for stay in place; the owner decides.
    sharedPasses: result.shared.length,
    next: 'Refund the money in the Razorpay dashboard — this callable only records it and takes back the access.',
  };
});

/** A pass, flattened for the audit trail. */
function passKeyForAudit(pass) {
  return [pass.planId, pass.subject, pass.programme, pass.semester, pass.branch].filter(Boolean).join(' · ');
}

// ── launch-day access codes ──────────────────────────────────────────────────

/**
 * Owner-only: mint a batch of codes for a plan. The plaintext codes are
 * returned once and never stored. Used for college ambassadors, campus sales
 * and manual UPI transfers in the first weeks when a webhook is not wired yet.
 */
exports.createAccessCodes = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);

  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const planId = text(data.planId, 40);
  const plan = getPlan(planId);
  if (!plan || !PAID_PLAN_IDS.includes(plan.id)) {
    throw new HttpsError('invalid-argument', 'Choose a paid plan to issue codes for.');
  }
  const count = clampInt(data.count, 1, 1, 50);
  const batch = text(data.batch, 60) || 'launch';
  const scope = {
    subject: text(data.subject, 180),
    programme: text(data.programme, 120),
    semester: text(data.semester, 40),
  };
  try {
    assertScopeForPlan(plan.scope, scope);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }

  const codes = [];
  const writes = [];
  for (let index = 0; index < count; index += 1) {
    const code = formatAccessCode();
    codes.push(code);
    writes.push(
      db.collection(ACCESS_CODES).doc(hashAccessCode(code)).create({
        planId: plan.id,
        batch,
        ...scope,
        redeemedByUid: null,
        redeemedAt: null,
        createdAt: FieldValue.serverTimestamp(),
      })
    );
  }
  await Promise.all(writes);

  return { codes, planId: plan.id, batch, count: codes.length };
});

/**
 * Redeem a code the owner issued. Hash lookup, one redemption only, inside a
 * transaction so the same code cannot be used by two people at once.
 */
exports.redeemAccessCode = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();

  let code;
  try {
    code = assertAccessCodeShape(request.data?.code);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }

  const codeRef = db.collection(ACCESS_CODES).doc(hashAccessCode(code));
  const entitlementRef = db.collection(ENTITLEMENTS).doc(auth.uid);

  const planId = await db.runTransaction(async transaction => {
    const codeSnapshot = await transaction.get(codeRef);
    if (!codeSnapshot.exists) throw new HttpsError('not-found', 'That code was not recognised.');
    const record = codeSnapshot.data();
    if (record.redeemedByUid) {
      throw new HttpsError('failed-precondition', 'That code has already been used.');
    }

    const plan = getPlan(record.planId);
    if (!plan || !PAID_PLAN_IDS.includes(plan.id)) {
      throw new HttpsError('failed-precondition', 'That code is no longer valid.');
    }

    const now = Date.now();
    const entitlementSnapshot = await transaction.get(entitlementRef);
    try {
      assertPassCapacity(entitlementSnapshot.exists ? entitlementSnapshot.data() : null, now);
    } catch (error) {
      throw new HttpsError('failed-precondition', error.message);
    }
    transaction.update(codeRef, {
      redeemedByUid: auth.uid,
      redeemedAt: new Date(now),
    });
    const merged = mergePasses(
      entitlementSnapshot.exists ? entitlementSnapshot.data() : null,
      // A code has no order, so it is stamped with its own provenance: a grant can
      // still be traced to the batch it came from.
      passesForOrder({
        orderId: `accessCode:${codeRef.id}`,
        subject: record.subject,
        programme: record.programme,
        semester: record.semester,
      }, plan),
      now
    );
    transaction.set(entitlementRef, merged, { merge: true });
    return plan.id;
  });

  return { ok: true, planId, planName: getPlan(planId).name };
});

// ── publishing helpers (internal) ────────────────────────────────────────────

/**
 * The publish review gate lives in `internalSettings/publishGate` so the
 * owner can change it without a redeploy. Missing doc = gate off, which is
 * the B2C default: lessons ship on the owner's judgment. B2I deployments can
 * switch `requireReview` back on to restore the two-person gate.
 */
async function readPublishGate(db) {
  const snapshot = await db.collection('internalSettings').doc('publishGate').get();
  const requireReview = snapshot.exists ? snapshot.data()?.requireReview === true : false;
  return { requireReview };
}

/** Publish review gate: any staff role may see it; only an owner may flip it. */
exports.getPublishReviewGate = callable(async request => {
  const db = getFirestore();
  const auth = requireAuthForOwner(request);
  const marker = await db.collection('allowedUsers').doc(auth.uid).get();
  const role = marker.exists ? marker.data()?.role : null;
  if (!role) throw new HttpsError('permission-denied', 'This account does not have an internal workspace role.');
  return readPublishGate(db);
});

exports.setPublishReviewGate = callable(async request => {
  const db = getFirestore();
  const { auth } = await (async () => {
    const staffAuth = requireAuthForOwner(request);
    const marker = await db.collection('allowedUsers').doc(staffAuth.uid).get();
    const staffRole = marker.exists ? marker.data()?.role : null;
    if (staffRole !== 'owner') throw new HttpsError('permission-denied', 'Only a workspace owner can change the publish gate.');
    return { auth: staffAuth };
  })();

  const requireReview = request.data?.requireReview === true;
  const note = text(request.data?.note, 400);
  await db.collection('internalSettings').doc('publishGate').set({
    requireReview,
    note,
    updatedByUid: auth.uid,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { requireReview };
});

/**
 * A slug no other catalogue document holds. Costs at most two reads and only on
 * the first publish of a lesson; every later publish reuses the stored slug.
 */
async function freeCatalogSlug(db, baseSlug, lessonId) {
  const catalogue = db.collection(CATALOGUE);
  const taken = {};
  const baseHit = await catalogue.where('slug', '==', baseSlug).limit(1).get();
  if (!baseHit.empty) taken[baseSlug] = baseHit.docs[0].id;
  let slug = allocateCatalogSlug(baseSlug, lessonId, taken);
  if (slug === baseSlug) return slug;
  // The 6-character suffix is a hash of the lesson id, so a clash means another
  // lesson already claimed it; extend the suffix rather than overwrite a URL.
  const suffixHit = await catalogue.where('slug', '==', slug).limit(1).get();
  if (!suffixHit.empty && suffixHit.docs[0].id !== lessonId) {
    taken[slug] = suffixHit.docs[0].id;
    slug = allocateCatalogSlug(baseSlug, lessonId, taken);
  }
  return slug;
}

/**
 * Turn an internal lesson into the public catalogue entry. Callable by
 * an owner so publishing stays a deliberate, audited act on launch day.
 * The two-person review step is a setting (see readPublishGate), not a
 * hardcoded rule; the content checks always run either way.
 *
 * Not exported as a public route: publishing is a staff action, and the public
 * catalogue write path must never be reachable from a browser.
 */
exports.publishLessonToCatalog = callable(async request => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);

  const lessonId = text(request.data?.lessonId, 128);
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');

  const lessonRef = db.collection('internalLessons').doc(lessonId);
  const lessonSnapshot = await lessonRef.get();
  if (!lessonSnapshot.exists) throw new HttpsError('not-found', 'That internal lesson does not exist.');

  const lesson = { id: lessonSnapshot.id, ...lessonSnapshot.data() };
  const gate = await readPublishGate(db);

  let entry;
  try {
    entry = toCatalogEntry(lesson, { now: Date.now(), requireReview: gate.requireReview });
  } catch (error) {
    throw new HttpsError('failed-precondition', error.message);
  }

  // One catalogue document per lesson, keyed by the lesson id, so re-publishing a
  // corrected lesson updates the same document instead of hunting by slug. The
  // old slug lookup was ambiguous: sibling subtopics share a base slug, so a
  // publish could land on an unrelated lesson and overwrite it.
  const catalogue = db.collection(CATALOGUE);
  let targetRef = lesson.catalogId ? catalogue.doc(String(lesson.catalogId)) : catalogue.doc(lessonId);
  let existing = await targetRef.get();
  if (!existing.exists && lesson.catalogId) {
    // The catalogue doc was deleted (or never written): fall back to the stable id.
    targetRef = catalogue.doc(lessonId);
    existing = await targetRef.get();
  }

  // Keep the published slug forever once it exists; otherwise take the free base
  // slug, or the stable suffixed one when another lesson already owns the base.
  const previous = existing.exists ? existing.data() : null;
  const slug = (previous && previous.slug)
    ? previous.slug
    : await freeCatalogSlug(db, entry.slug, lessonId);
  const version = previous ? (Number(previous.version) || 1) + 1 : 1;

  await targetRef.set(
    {
      ...entry,
      slug,
      version,
      // Publishing again is a restore: the archive marker must not linger.
      archived: null,
      publishedByUid: auth.uid,
      updatedAt: FieldValue.serverTimestamp(),
      ...(previous ? {} : { publishedAt: FieldValue.serverTimestamp() }),
    },
    { merge: Boolean(previous) }
  );

  await lessonRef.update({
    catalogId: targetRef.id,
    catalogVersion: version,
    catalogPublishedAt: FieldValue.serverTimestamp(),
  });

  return { catalogId: targetRef.id, slug, version, topic: entry.topic, requireReview: gate.requireReview };
});

/**
 * Retract a published lesson, or put it back.
 *
 * Archiving is the only honest way to pull bad content: `getLesson` refuses any
 * status but `published`, and the catalogue trigger drops the lesson from the
 * browse index on the same write, so it leaves the shelf, the search results and
 * the free-lesson sample at once. Entitlements are deliberately untouched — a
 * learner's pass is not refunded or reduced by one lesson going away.
 *
 * The slug stays on the document (reserved, never handed to another lesson), so
 * restoring returns the lesson to the URL learners may already have.
 */
async function setLessonStatus(request, status) {
  const db = getFirestore();
  const auth = await requireOwner(request, db);
  const lessonId = text(request.data?.lessonId, 128);
  const slug = text(request.data?.slug, 160);
  const reason = text(request.data?.reason, 200);
  if (!lessonId && !slug) {
    throw new HttpsError('invalid-argument', 'Give the lesson id or its slug.');
  }

  let targetRef = null;
  let snapshot = null;
  if (lessonId) {
    const candidate = db.collection(CATALOGUE).doc(lessonId);
    const candidateSnapshot = await candidate.get();
    if (candidateSnapshot.exists) {
      targetRef = candidate;
      snapshot = candidateSnapshot;
    }
  }
  if (!snapshot && slug) {
    const hit = await db.collection(CATALOGUE).where('slug', '==', slug).limit(1).get();
    if (!hit.empty) {
      targetRef = db.collection(CATALOGUE).doc(hit.docs[0].id);
      snapshot = hit.docs[0];
    }
  }
  if (!snapshot) throw new HttpsError('not-found', 'No published lesson matches that id or slug.');

  const current = snapshot.data() || {};
  const lessonSlugValue = text(current.slug, 160);
  if (current.status === status) {
    return { ok: true, changed: false, lessonId: snapshot.id, slug: lessonSlugValue, status };
  }
  if (status === 'archived' && current.status !== 'published') {
    throw new HttpsError('failed-precondition', 'Only a published lesson can be retracted.');
  }
  if (status === 'published' && current.status !== 'archived') {
    throw new HttpsError('failed-precondition', 'Only an archived lesson can be restored.');
  }

  await targetRef.set(
    status === 'archived'
      ? {
        status,
        archived: { at: FieldValue.serverTimestamp(), byUid: auth.uid, ...(reason ? { reason } : {}) },
        updatedAt: FieldValue.serverTimestamp(),
      }
      : {
        status,
        // The archive record is cleared, not deleted: an owner should be able to
        // see that the lesson was pulled and why, in the audit trail.
        archived: null,
        restoredAt: FieldValue.serverTimestamp(),
        restoredByUid: auth.uid,
        // Never move a published date: the shelf order is by publishedAt.
        publishedAt: current.publishedAt || FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
    { merge: true }
  );

  await db.collection('adminAudit').add({
    action: status === 'archived' ? 'unpublish_lesson' : 'restore_lesson',
    lessonId: snapshot.id,
    slug: lessonSlugValue,
    from: current.status,
    to: status,
    ...(reason ? { reason } : {}),
    actorUid: auth.uid,
    at: FieldValue.serverTimestamp(),
  });

  return { ok: true, changed: true, lessonId: snapshot.id, slug: lessonSlugValue, status };
}

/** Pull a lesson off the shelf (see `setLessonStatus`). Owner only. */
exports.unpublishLesson = callable(async request => setLessonStatus(request, 'archived'));

/** Put an archived lesson back on the shelf. Owner only. */
exports.restoreLesson = callable(async request => setLessonStatus(request, 'published'));

/**
 * Convenience for the dashboard: how many published lessons per subject, so the
 * team can see coverage before launch rather than guessing.
 */
// Owner coverage: counts from the catalogue index (one read), not a scan of every
// lesson. The index is the same data the browse page uses, so the dashboard and
// the storefront cannot disagree about what is published.
exports.getCatalogCoverage = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);
  const { summary } = await loadIndexSummary(db);
  const bySubject = {};
  const byProgramme = {};
  let total = 0;
  for (const course of Object.values(summary.courses || {})) {
    const count = Number(course.count) || 0;
    total += count;
    const subject = course.subject || 'Unfiled';
    const programme = course.program || 'Unfiled';
    bySubject[subject] = (bySubject[subject] || 0) + count;
    byProgramme[programme] = (byProgramme[programme] || 0) + count;
  }
  const seconds = allLessons(summary).reduce((sum, lesson) => sum + (Number(lesson.durationSeconds) || 0), 0);
  return {
    total,
    minutes: Math.round(seconds / 60),
    bySubject,
    byProgramme,
    launchReady: total >= 50,
  };
});

// ── practice & revision ──────────────────────────────────────────────────────

/**
 * Serve a lesson's practice set to a learner who can open the lesson.
 *
 * Deliberately reuses `decideLessonAccess` rather than inventing a second rule:
 * if you may not read the lesson, you may not drill it either. Note that a
 * learner who already unlocked a lesson keeps its practice even after the free
 * allowance is spent.
 */
exports.getLessonPractice = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const lessonId = text(request.data?.lessonId, 128);
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');

  const [catalogSnapshot, entitlementSnapshot, bankSnapshot] = await Promise.all([
    db.collection(CATALOGUE).doc(lessonId).get(),
    db.collection(ENTITLEMENTS).doc(auth.uid).get(),
    db.collection(PRACTICE).doc(lessonId).get(),
  ]);

  if (!catalogSnapshot.exists) throw new HttpsError('not-found', 'That lesson is not published.');
  const entry = { id: catalogSnapshot.id, ...catalogSnapshot.data() };

  const account = resolveAccountForAuth(entitlementSnapshot.exists ? entitlementSnapshot.data() : null, auth, Date.now());
  const decision = decideLessonAccess(account, entry, Date.now());
  if (!decision.allowed) {
    return { allowed: false, reason: decision.reason, paywall: paywallFor(decision.reason, entry, account) };
  }

  if (!bankSnapshot.exists) {
    // No bank yet is normal: practice is generated after a lesson is published.
    return { allowed: true, questions: [], unavailable: 'Practice for this lesson is being prepared.' };
  }

  const bank = bankSnapshot.data();
  const progressSnapshot = await db
    .collection(PROGRESS).doc(auth.uid).collection('lessons').doc(lessonId).get();
  const stateMap = progressSnapshot.exists ? (progressSnapshot.data().questions || {}) : {};

  return {
    allowed: true,
    // Answers are stripped here, not on the client.
    questions: toPublicQuestions(bank.questions),
    mastery: lessonMastery(stateMap),
    passMark: Number(bank.passMark) || 60,
  };
}, { cors: true });

/**
 * Grade a submission and fold it into the learner's revision schedule.
 *
 * The attempt is inserted into `practiceAttempts` with a deterministic id, so a
 * retried request cannot be counted twice and therefore cannot inflate mastery.
 */
exports.submitPracticeAttempt = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const lessonId = text(request.data?.lessonId, 128);
  const attemptId = text(request.data?.attemptId, 128);
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');
  if (!attemptId || !/^[A-Za-z0-9_-]{6,128}$/.test(attemptId)) {
    throw new HttpsError('invalid-argument', 'A valid attempt id is required.');
  }

  const [catalogSnapshot, entitlementSnapshot, bankSnapshot] = await Promise.all([
    db.collection(CATALOGUE).doc(lessonId).get(),
    db.collection(ENTITLEMENTS).doc(auth.uid).get(),
    db.collection(PRACTICE).doc(lessonId).get(),
  ]);

  if (!catalogSnapshot.exists) throw new HttpsError('not-found', 'That lesson is not published.');
  const entry = { id: catalogSnapshot.id, ...catalogSnapshot.data() };

  const account = resolveAccountForAuth(entitlementSnapshot.exists ? entitlementSnapshot.data() : null, auth, Date.now());
  const decision = decideLessonAccess(account, entry, Date.now());
  if (!decision.allowed) {
    throw new HttpsError('permission-denied', 'Open this lesson before answering its practice questions.');
  }
  if (!bankSnapshot.exists) throw new HttpsError('failed-precondition', 'This lesson has no practice set yet.');

  const bank = bankSnapshot.data();
  const questions = Array.isArray(bank.questions) ? bank.questions : [];
  const grade = gradeAttempt(questions, request.data?.answers, { passMark: Number(bank.passMark) || 60 });

  const attemptRef = db
    .collection(PROGRESS).doc(auth.uid)
    .collection('attempts').doc(`${lessonId}__${attemptId}`);
  const lessonProgressRef = db.collection(PROGRESS).doc(auth.uid).collection('lessons').doc(lessonId);

  await db.runTransaction(async transaction => {
    const attemptSnapshot = await transaction.get(attemptRef);
    const progressSnapshot = await transaction.get(lessonProgressRef);

    // Idempotent: a duplicate submission returns the original grade untouched.
    if (attemptSnapshot.exists) return;

    const previousState = progressSnapshot.exists ? (progressSnapshot.data().questions || {}) : {};
    const stateMap = mergeAttemptIntoState(previousState, questions, grade, Date.now(), lessonId);
    const mastery = lessonMastery(stateMap);

    transaction.create(attemptRef, {
      lessonId,
      score: grade.score,
      total: grade.total,
      percent: grade.percent,
      passed: grade.passed,
      mistakes: grade.mistakes,
      createdAt: FieldValue.serverTimestamp(),
    });

    transaction.set(
      lessonProgressRef,
      {
        lessonId,
        program: text(entry.program, 120),
        subject: text(entry.subject, 180),
        questions: stateMap,
        mastery: mastery.mastery,
        lastScore: grade.percent,
        // Maintained here so the revision queue can query instead of scan.
        nextDueAt: nextDueAtFor(stateMap),
        attempts: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });

  return {
    score: grade.score,
    total: grade.total,
    percent: grade.percent,
    passed: grade.passed,
    // Explanations are returned only after this call, never with the questions.
    results: grade.results,
    mistakes: grade.mistakes,
    duplicate: false,
  };
}, { cors: true });

/**
 * Today's revision queue across every lesson the learner has practised.
 *
 * Capped at a small number on purpose: a queue of 80 items is a queue nobody
 * opens. Ten is a five-minute habit.
 */
exports.getRevisionQueue = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();

  const now = Date.now();

  // Single-field query on `nextDueAt`, so no composite index is required.
  // A learner who has practised 200 lessons but has 4 questions due reads four
  // documents, not two hundred.
  const lessonsSnapshot = await db
    .collection(PROGRESS).doc(auth.uid).collection('lessons')
    .where('nextDueAt', '<=', now)
    .orderBy('nextDueAt', 'asc')
    .limit(REVISION_LESSON_LIMIT)
    .get();
  // `moreDue` is always present: the client renders "n more later", and a
  // missing field reads as undefined and prints nothing at all.
  if (lessonsSnapshot.empty) return { items: [], dueCount: 0, moreDue: 0 };

  const byLesson = new Map();
  lessonsSnapshot.forEach(doc => byLesson.set(doc.id, doc.data()));

  const due = [];
  for (const [lessonId, data] of byLesson) {
    const stateMap = data.questions && typeof data.questions === 'object' ? data.questions : {};
    const items = Object.entries(stateMap).map(([questionId, state]) => ({ questionId, state, lessonId }));
    for (const item of buildReviewQueue(items, { now, limit: 20, lessonId })) {
      due.push({ ...item, lesson: data });
    }
  }

  due.sort((a, b) => (b.overdueMs - a.overdueMs) || (b.missRate - a.missRate));
  const selected = due.slice(0, 10);

  // Fetch only the banks this queue will actually show.
  //
  // This used to fetch a bank for every lesson the learner had ever practised,
  // then discard all but ten questions. A learner with forty practised lessons
  // paid forty-one reads every time they opened the app, every day, forever.
  // Now the cost is one bank per *distinct lesson among the ten shown*, which is
  // usually two or three.
  const neededLessons = [...new Set(selected.map(item => item.lessonId))];
  const bankSnapshots = await Promise.all(neededLessons.map(id => db.collection(PRACTICE).doc(id).get()));
  const bankById = new Map();
  bankSnapshots.forEach((snapshot, index) => {
    if (snapshot.exists) bankById.set(neededLessons[index], snapshot.data());
  });

  // Hydrate the questions, still without answers.
  const hydrated = selected.map(item => {
    const bank = bankById.get(item.lessonId);
    const question = (bank?.questions || []).find(q => q.id === item.questionId);
    return {
      lessonId: item.lessonId,
      subject: text(item.lesson.subject, 180),
      topic: text(item.lesson.topic, 180),
      question: question ? toPublicQuestions([question])[0] : null,
    };
  }).filter(item => item.question);

  return {
    items: hydrated,
    dueCount: hydrated.length,
    moreDue: Math.max(0, due.length - hydrated.length),
  };
}, { cors: true });

/**
 * Generate a practice bank for a published lesson.
 *
 * Owner-only, and deliberately separate from publishing: a whole shelf can be
 * published on 30 December and have practice generated in batches afterwards
 * without touching the storefront.
 *
 * `answerBank` accepts already-written questions (the preferred path — they can
 * be written or generated offline and reviewed), so this callable never has to
 * call a model to be useful.
 */
exports.generatePracticeBank = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);

  const lessonId = text(request.data?.lessonId, 128);
  if (!lessonId) throw new HttpsError('invalid-argument', 'A lesson id is required.');

  const catalogSnapshot = await db.collection(CATALOGUE).doc(lessonId).get();
  if (!catalogSnapshot.exists) throw new HttpsError('not-found', 'Publish the lesson before adding practice.');
  const entry = catalogSnapshot.data();

  const raw = request.data?.questions;
  const { questions, dropped, errors } = normalizeQuestions(raw, { lessonId });
  if (!questions.length) {
    throw new HttpsError('invalid-argument', `No usable questions: ${errors.join('; ')}`);
  }

  await db.collection(PRACTICE).doc(lessonId).set({
    lessonId,
    subject: text(entry.subject, 180),
    program: text(entry.program, 120),
    questions,
    passMark: 60,
    generatedBy: request.auth.uid,
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  return { lessonId, stored: questions.length, dropped, errors };
});

/**
 * Learner dashboard: what to revise, and how far along each subject is.
 * One read per screen instead of N.
 */
/**
 * Lead capture at sign-up (owner request): mobile, college, branch and
 * semester land in learnerProfiles/<uid> so a real person can help the
 * student choose a plan. The browser never writes this collection directly —
 * only this callable, which re-validates everything.
 */
exports.saveLearnerProfile = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  let profile;
  try {
    profile = normalizeLearnerProfile(request.data || {});
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message || 'Check the profile fields.');
  }
  // `createdAt` drives "newest first" in listLearnerProfiles and the CSV date.
  // Set it once, on the first profile save, so later edits never move a lead.
  const ref = db.collection('learnerProfiles').doc(auth.uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const now = FieldValue.serverTimestamp();
    transaction.set(ref, {
      uid: auth.uid,
      email: auth.token?.email || '',
      ...(snapshot.exists ? {} : { createdAt: now }),
      ...profile,
      updatedAt: now,
    }, { merge: true });
  });
  return { ok: true };
});

/**
 * The signed-in learner's own lead profile. Restores the shelf scoping (programme,
 * branch, semester) on every sign-in, not only at signup. Returns no phone number.
 */
exports.getMyProfile = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const snapshot = await db.collection('learnerProfiles').doc(auth.uid).get();
  if (!snapshot.exists) return { profile: null };
  const data = snapshot.data() || {};
  return {
    profile: {
      name: text(data.name, 80),
      programme: text(data.programme, 40),
      degree: text(data.degree, 10),
      college: text(data.college, 180),
      branch: text(data.branch, 120),
      semester: Number(data.semester) || 0,
    },
  };
});

exports.getMyProgress = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();

  // Capped on purpose. Firestore bills one read per document in a subcollection
  // scan, and the dashboard is opened far more often than it changes. A learner
  // who has practised more than this many lessons gets the aggregate fields
  // maintained by `submitPracticeAttempt` instead of a full scan.
  const lessonsSnapshot = await db
    .collection(PROGRESS).doc(auth.uid).collection('lessons')
    .orderBy('updatedAt', 'desc').limit(PROGRESS_SCAN_LIMIT)
    .get();

  const entitlementSnapshot = await db.collection(ENTITLEMENTS).doc(auth.uid).get();

  const subjects = {};
  let mastered = 0;
  let practised = 0;

  lessonsSnapshot.forEach(doc => {
    const data = doc.data();
    const subject = text(data.subject, 180) || 'Unfiled';
    if (!subjects[subject]) subjects[subject] = { lessons: 0, masterySum: 0, lastScore: 0 };
    subjects[subject].lessons += 1;
    subjects[subject].masterySum += Number(data.mastery) || 0;
    subjects[subject].lastScore = Math.max(subjects[subject].lastScore, Number(data.lastScore) || 0);
    practised += 1;
    if ((Number(data.mastery) || 0) >= 70) mastered += 1;
  });

  const account = resolveAccountForAuth(entitlementSnapshot.exists ? entitlementSnapshot.data() : null, auth, Date.now());

  return {
    plan: { planId: account.planId, planName: account.planName, daysRemaining: account.daysRemaining },
    lessonsPractised: practised,
    lessonsMastered: mastered,
    subjects: Object.entries(subjects).map(([subject, value]) => ({
      subject,
      lessons: value.lessons,
      mastery: Math.round(value.masterySum / Math.max(1, value.lessons)),
      bestScore: value.lastScore,
    })).sort((a, b) => b.lessons - a.lessons),
    // True when the learner has practised more lessons than this screen reads.
    // The UI says "showing your 100 most recent" instead of silently lying.
    truncated: lessonsSnapshot.size >= PROGRESS_SCAN_LIMIT,
  };
}, { cors: true });

// ── owner console: pricing + leads ──────────────────────────────────────────

/**
 * Owner sets paid-plan prices/durations. Strictly validated in b2c-logic;
 * the storefront reads the applied values through listCatalog, so a price
 * change is live everywhere on the next page load — no redeploy.
 */
exports.setPlanOverrides = callable(async request => {
  const auth = await requireOwner(request, getFirestore());
  const db = getFirestore();
  const raw = request.data && typeof request.data === 'object' ? request.data.overrides : null;
  let applied;
  try {
    applied = validatePlanOverrides(raw);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }
  await db.collection(PLAN_CONFIG).doc('overrides').set({
    overrides: applied,
    updatedAtMs: Date.now(),
    updatedBy: auth.uid,
    updatedByEmail: auth.token?.email || '',
  });
  clearBrowseCache();
  const plans = applyPlanOverrides(PLANS, applied);
  return { ok: true, applied, plans: publicPlanSummary(plans) };
}, { memory: '256MiB' });

// ── what students asked for ─────────────────────────────────────────────────
//
// A learner searches, finds nothing, and that dead end used to be the end of the
// visit: the page said "no lesson matches" and there was nowhere to go. Now the
// dead end is a demand signal. Nothing is generated here — writing a lesson needs
// a reviewed draft and a human decision — but the ask is recorded, deduped and
// counted, so the owner builds what students actually wanted in the order they
// wanted it.
//
// Rules this section keeps:
//   1. A request costs one document write, not an AI call.
//   2. The same learner asking twice is still one ask.
//   3. A learner gets five asks a day, so a bot cannot fill the collection.

const LESSON_REQUESTS = 'lessonRequests';
// The per-learner daily counter lives in its own document so the request itself
// stays a pure count of *students*, not of taps.
const LESSON_REQUEST_QUOTA = 'lessonRequestQuota';
const REQUESTS_PER_DAY = 5;
const REQUEST_ASKER_LIMIT = 200;
const REQUEST_EXAMPLE_LIMIT = 5;
const REQUESTS_PAGE = 50;
const REQUEST_STATUSES = ['open', 'planned', 'added', 'declined'];

/**
 * "Marginal  costing" and "marginal costing" from two B.Com students are one
 * request. Programme is part of the key because the same topic is a different
 * lesson on a different syllabus.
 */
function requestKeyFor({ programme, topic }) {
  const normalise = (value) => String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${normalise(programme) || 'any'}--${normalise(topic) || 'topic'}`;
}

/**
 * A learner asks for a lesson that is not on the shelf.
 *
 * Idempotent per learner: asking twice counts once, and does not spend the daily
 * allowance the second time. Refusals are explicit rather than silent, because a
 * request the learner believes was made and was not is worse than a message.
 */
exports.requestLesson = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const data = request.data && typeof request.data === 'object' ? request.data : {};

  const topic = text(data.topic, 120).replace(/\s+/g, ' ').trim();
  if (topic.replace(/[^A-Za-z0-9]/g, '').length < 3) {
    throw new HttpsError('invalid-argument', 'Type at least three characters so we know what to write.');
  }
  const programme = text(data.programme, 60);
  const subject = text(data.subject, 120);
  const semester = text(data.semester, 10);
  const key = requestKeyFor({ programme, topic });

  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const requestRef = db.collection(LESSON_REQUESTS).doc(key);
  const quotaRef = db.collection(LESSON_REQUEST_QUOTA).doc(auth.uid);

  return db.runTransaction(async transaction => {
    const quotaSnapshot = await transaction.get(quotaRef);
    const quota = quotaSnapshot.exists ? quotaSnapshot.data() || {} : {};
    const usedToday = quota.dayKey === dayKey ? Math.max(0, Number(quota.used) || 0) : 0;

    const requestSnapshot = await transaction.get(requestRef);
    const existing = requestSnapshot.exists ? requestSnapshot.data() || {} : null;
    const askers = Array.isArray(existing?.uids) ? existing.uids.map(String) : [];
    const alreadyAsked = askers.includes(auth.uid);

    if (existing && existing.status === 'added') {
      return { ok: true, key, topic: existing.topic || topic, count: Number(existing.count) || 0, alreadyAsked: true, status: 'added', remainingToday: Math.max(0, REQUESTS_PER_DAY - usedToday) };
    }
    if (!alreadyAsked && usedToday >= REQUESTS_PER_DAY) {
      throw new HttpsError(
        'resource-exhausted',
        `You have asked for ${REQUESTS_PER_DAY} lessons today. They are written in the order students ask for them — try again tomorrow.`
      );
    }

    const examples = Array.isArray(existing?.examples) ? existing.examples.map(String) : [];
    const topicExamples = examples.includes(topic) || examples.length >= REQUEST_EXAMPLE_LIMIT
      ? examples
      : [...examples, topic];
    // The asker list is capped so one popular request cannot grow without bound.
    // Past the cap the count still rises; only the exact identity window closes.
    const nextAskers = alreadyAsked || askers.length >= REQUEST_ASKER_LIMIT ? askers : [...askers, auth.uid];
    const count = existing
      ? (alreadyAsked ? Number(existing.count) || 1 : (Number(existing.count) || 0) + 1)
      : 1;

    const record = {
      key,
      topic: existing?.topic || topic,
      subject: existing?.subject || subject,
      programme: existing?.programme || programme,
      semester: existing?.semester || semester,
      examples: topicExamples,
      count,
      uids: nextAskers,
      status: existing?.status && existing.status !== 'declined' ? existing.status : 'open',
      firstAskedAtMs: existing?.firstAskedAtMs || now,
      lastAskedAtMs: now,
    };
    transaction.set(requestRef, record, { merge: true });
    // A repeat of the same ask does not spend the daily allowance.
    if (!alreadyAsked) {
      transaction.set(quotaRef, { dayKey, used: usedToday + 1, updatedAtMs: now }, { merge: true });
    }
    return {
      ok: true,
      key,
      topic: record.topic,
      count,
      alreadyAsked,
      status: record.status,
      remainingToday: Math.max(0, REQUESTS_PER_DAY - usedToday - (alreadyAsked ? 0 : 1)),
    };
  });
}, { memory: '256MiB' });

/** Owner-only: the demand list, most-asked first. One bounded read. */
exports.listLessonRequests = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);
  const snapshot = await db.collection(LESSON_REQUESTS)
    .orderBy('count', 'desc')
    .limit(REQUESTS_PAGE)
    .get();
  const requests = snapshot.docs.map(doc => {
    const data = doc.data() || {};
    return {
      key: doc.id,
      topic: text(data.topic, 120),
      subject: text(data.subject, 120),
      programme: text(data.programme, 60),
      semester: text(data.semester, 10),
      count: Number(data.count) || 0,
      status: text(data.status, 20) || 'open',
      lastAskedAtMs: Number(data.lastAskedAtMs) || 0,
      examples: Array.isArray(data.examples) ? data.examples.slice(0, REQUEST_EXAMPLE_LIMIT).map(item => text(item, 120)) : [],
    };
  });
  return {
    requests,
    truncated: snapshot.size >= REQUESTS_PAGE,
    note: requests.length
      ? 'Ranked by how many different students asked. Build down the list.'
      : 'Nothing asked yet. A request appears the moment a learner searches for a lesson that does not exist.',
  };
}, { memory: '256MiB' });

/** Owner-only: mark progress so the list stops nagging about a lesson that exists. */
exports.setLessonRequestStatus = callable(async request => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);
  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const key = text(data.key, 160);
  const status = text(data.status, 20);
  if (!key) throw new HttpsError('invalid-argument', 'Which request?');
  if (!REQUEST_STATUSES.includes(status)) {
    throw new HttpsError('invalid-argument', `Status must be one of ${REQUEST_STATUSES.join(', ')}.`);
  }
  const ref = db.collection(LESSON_REQUESTS).doc(key);
  const snapshot = await ref.get();
  if (!snapshot.exists) throw new HttpsError('not-found', 'No request with that key.');
  const now = Date.now();
  await ref.set({ status, statusUpdatedAtMs: now, statusUpdatedByUid: auth.uid }, { merge: true });
  await db.collection('adminAudit').add({
    action: 'lesson_request_status',
    key,
    status,
    uid: auth.uid,
    email: auth.token?.email || '',
    at: now,
  });
  return { ok: true, key, status };
}, { memory: '256MiB' });

/**
 * Owner-only: is this storefront able to take real money right now?
 *
 * The failure this prevents is silent and expensive: test keys in the production
 * project, or a missing webhook secret, look exactly like a working shop until the
 * first learner taps Pay. Nothing here ever returns key material — only the mode
 * (live or test), the last four characters of the key id, and whether Razorpay
 * answered at all.
 */
exports.billingStatus = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);

  const read = (param) => {
    try {
      return String(param.value() || '');
    } catch {
      // A secret that was never set throws here rather than returning ''.
      return '';
    }
  };

  const keyId = read(RAZORPAY_KEY_ID);
  const keySecret = read(RAZORPAY_KEY_SECRET);
  const webhookSecret = read(RAZORPAY_WEBHOOK_SECRET);
  const mode = !keyId ? 'unset' : keyId.startsWith('rzp_live') ? 'live' : keyId.startsWith('rzp_test') ? 'test' : 'unknown';

  // Ask Razorpay, with the keys, whether the account answers. This is the one
  // check that separates "a key is configured" from "a payment can be created".
  let reachable = false;
  let razorpayError = '';
  if (keyId && keySecret) {
    try {
      const response = await fetch('https://api.razorpay.com/v1/orders?count=1', {
        headers: { authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
      });
      reachable = response.ok;
      if (!response.ok) razorpayError = `Razorpay answered ${response.status}`;
    } catch (error) {
      razorpayError = text(error && error.message, 120) || 'Razorpay was not reachable';
    }
  }

  // Exactly what is missing, in the order it blocks a sale. The owner is told
  // what to do next, not just that something is wrong.
  const missing = [];
  if (!keyId) missing.push('RAZORPAY_KEY_ID is not set at all');
  else if (mode === 'test') missing.push('the key id is a test key (rzp_test_…), so no real money can move');
  else if (mode === 'unknown') missing.push('the key id is neither rzp_live_… nor rzp_test_…');
  if (!keySecret) missing.push('RAZORPAY_KEY_SECRET is not set');
  else if (keyId && !reachable) missing.push(`Razorpay did not accept this key pair${razorpayError ? ` (${razorpayError})` : ''}`);
  if (!webhookSecret) missing.push('RAZORPAY_WEBHOOK_SECRET is not set, so a payment cannot be confirmed if the buyer closes the tab');

  // Secrets are mounted when the function is BUILT, not when they are saved: a
  // key set in the console after this revision started is not in this process.
  // Reporting how long this code has been running is what turns "I set them
  // already" into "redeploy the functions".
  const runningSinceMs = FUNCTION_STARTED_AT;
  const ready = missing.length === 0;

  return {
    mode,
    keyIdTail: keyId ? keyId.slice(-4) : '',
    keySecretSet: Boolean(keySecret),
    webhookSecretSet: Boolean(webhookSecret),
    reachable,
    razorpayError,
    readyForRealMoney: ready,
    missing,
    runningSinceMs,
    checkedAtMs: Date.now(),
    note: ready
      ? 'Live keys, a secret, and a webhook secret: this shop can take real money.'
      : `Cannot take real money yet: ${missing.join('; ')}.`,
  };
  // The secrets MUST be declared here, not merely read: a function that reads a
  // param it never mounts gets whatever version the deploy pinned (or nothing),
  // so the panel could report a stale key and send the owner chasing the wrong
  // answer. `firebase functions:secrets:set` warns about stale versions for
  // exactly this reason.
}, { memory: '256MiB', timeoutSeconds: 30, secrets: [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET] });

/**
 * Owner downloads the signup lead list (the calling sheet): email, +91 phone,
 * college, branch, semester — captured at signup by saveLearnerProfile.
 * Owner-only, capped, newest first; the CSV is built client-side.
 */
exports.listLearnerProfiles = callable(async request => {
  await requireOwner(request, getFirestore());
  const db = getFirestore();
  // The latest 200 leads. Each row is a read, so the dashboard shows recent
  // sign-ups rather than the whole list on every open.
  const LEADS_PAGE = 200;
  const snapshot = await db.collection('learnerProfiles')
    .orderBy('createdAt', 'desc')
    .limit(LEADS_PAGE)
    .get();
  const profiles = snapshot.docs.map((doc) => {
    const data = doc.data() || {};
    const created = data.createdAt && typeof data.createdAt.toMillis === 'function'
      ? data.createdAt.toMillis()
      : Number(data.createdAtMs) || 0;
    return {
      uid: doc.id,
      email: text(data.email, 200),
      name: text(data.name, 80),
      phone: text(data.phone, 20),
      programme: text(data.programme, 40),
      degree: text(data.degree, 10),
      college: text(data.college, 180),
      branch: text(data.branch, 120),
      semester: Number(data.semester) || 0,
      createdAtMs: created,
      // A lead is a real person the owner can ring. An account that was created
      // (Google sign-in, or a signup that never completed the form) still
      // deserves a row — it is a student who arrived — but it must be visible
      // that the phone number is missing rather than looking like a broken row.
      profileComplete: Boolean(text(data.phone, 20)),
      source: text(data.source, 40) || (data.phone ? 'signup' : 'account'),
    };
  });
  return {
    profiles,
    truncated: snapshot.size >= LEADS_PAGE,
    withProfile: profiles.filter((lead) => lead.profileComplete).length,
  };
}, { memory: '256MiB' });

/**
 * Every signed-in account gets a lead row, even before it fills in the form.
 *
 * The lead list used to exist only if the browser successfully called
 * saveLearnerProfile at signup: Google sign-in never sends that form at all, and
 * the call was fired-and-forgotten, so a blocked network or a closed tab lost the
 * student silently. The owner's calling sheet could say "no leads" while the
 * project held real accounts.
 *
 * This writes the row from the VERIFIED token (uid, email, display name) and
 * merges over it later, so it never invents a phone number and never overwrites a
 * profile the learner did complete. Idempotent: one read, one write at most.
 */
exports.ensureMyLead = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const ref = db.collection('learnerProfiles').doc(auth.uid);
  const snapshot = await ref.get();
  if (snapshot.exists) {
    return { ok: true, created: false, profileComplete: Boolean(snapshot.data()?.phone) };
  }
  const now = FieldValue.serverTimestamp();
  await ref.set({
    uid: auth.uid,
    email: text(auth.token?.email, 200),
    name: text(auth.token?.name, 80),
    source: 'account',
    createdAt: now,
    updatedAt: now,
  }, { merge: true });
  return { ok: true, created: true, profileComplete: false };
}, { memory: '256MiB' });

/**
 * Owner-only repair: pull the accounts that already exist in Firebase Auth into
 * the lead list.
 *
 * Accounts created before ensureMyLead existed — including every Google sign-in
 * and every test signup — are invisible to a collection nobody wrote to. This
 * reads them from Auth itself and writes the missing rows, keeping any profile
 * already on file. Bounded on purpose: one page of 1000 accounts, 200 new rows
 * per press, so it cannot turn into an unbounded bill and can simply be pressed
 * again.
 */
const LEAD_IMPORT_PAGE = 1000;
const LEAD_IMPORT_MAX_CREATES = 200;

exports.importExistingLeads = callable(async request => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);
  const authClient = getAuth();
  if (!authClient || typeof authClient.listUsers !== 'function') {
    throw new HttpsError('failed-precondition', 'The account list is not reachable from this deployment.');
  }
  let page;
  try {
    page = await authClient.listUsers(LEAD_IMPORT_PAGE);
  } catch (error) {
    throw new HttpsError('internal', text(error && error.message, 160) || 'Could not read the account list.');
  }
  const users = (page && page.users) || [];
  let created = 0;
  let existingKept = 0;
  let truncated = false;
  for (const user of users) {
    if (created >= LEAD_IMPORT_MAX_CREATES) {
      truncated = true;
      break;
    }
    const ref = db.collection('learnerProfiles').doc(user.uid);
    const snapshot = await ref.get();
    if (snapshot.exists) {
      existingKept += 1;
      continue;
    }
    const now = FieldValue.serverTimestamp();
    await ref.set({
      uid: user.uid,
      email: text(user.email, 200),
      name: text(user.displayName, 80),
      source: 'account-import',
      createdAt: now,
      updatedAt: now,
    }, { merge: true });
    created += 1;
  }
  await db.collection('adminAudit').add({
    action: 'import_existing_leads',
    accounts: users.length,
    created,
    existingKept,
    uid: auth.uid,
    email: auth.token?.email || '',
    at: Date.now(),
  });
  return {
    ok: true,
    accounts: users.length,
    created,
    existingKept,
    truncated,
    moreAccounts: Boolean(page && page.pageToken),
  };
}, { memory: '256MiB', timeoutSeconds: 120 });

// Note: the callables are attached with `exports.<name>` above, so this object
// must be MERGED into exports, not assigned over it. Replacing `module.exports`
// here would silently drop every callable from the deployed bundle while the
// file still parsed cleanly.
module.exports = Object.assign(module.exports, {
  B2C_CALLABLE_OPTIONS,
  PRACTICE,
  PROGRESS,
  PROGRESS_SCAN_LIMIT,
  REVISION_LESSON_LIMIT,
  nextDueAtFor,
  createRazorpayOrder,
  CATALOGUE,
  ENTITLEMENTS,
  ORDERS,
  ACCESS_CODES,
  activateOrder,
  paywallFor,
  LESSON_REQUESTS,
  REQUESTS_PER_DAY,
  requestKeyFor,
  applyPlanOverrides,
  validatePlanOverrides,
});
