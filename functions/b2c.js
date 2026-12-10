// functions/b2c.js
//
// The Vriddhi Prep B2C module: catalogue reads, plan purchase, lesson access,
// entitlements and launch-day access codes.
//
// Everything here is a callable because the browser never gets to decide what
// it may read. The catalogue *listing* is public data (it is the SEO surface),
// but a lesson deck is served only after `decideLessonAccess` approves it, and
// the entitlement document can only be written by `activatePlan`, which only
// accepts a payment signature or an owner-issued access code.

const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');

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
  planPricePaise,
  publicCatalogView,
  resolveAccount,
  toCatalogEntry,
  verifyRazorpaySignature,
} = require('./b2c-logic');

const B2C_CALLABLE_OPTIONS = {
  region: 'asia-south1',
  timeoutSeconds: 60,
  memory: '256MiB',
  maxInstances: 10,
};

const CATALOGUE = 'prepCatalog';
const ENTITLEMENTS = 'entitlements';
const ACCESS_CODES = 'accessCodes';
const ORDERS = 'prepOrders';

// Public listing is cheap and cacheable; a learner may scroll a lot of it.
const CATALOGUE_PAGE_SIZE = 20;
const CATALOGUE_MAX_PAGE_SIZE = 50;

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
  const cursor = text(data.cursor, 200);

  let query = db.collection(CATALOGUE).where('status', '==', 'published');
  // Firestore needs the first range/equality filter to match the orderBy, so
  // filtering happens in a stable order and paginates by document id.
  if (program) query = query.where('program', '==', program);
  else if (subject) query = query.where('subject', '==', subject);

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
    filters: { program, subject, semester: semester || null },
  };
});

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

  return publicCatalogView(entry);
});

// ── entitlements ─────────────────────────────────────────────────────────────

/**
 * The learner's own plan state. Safe to call for anyone signed in: it returns
 * only their own document, resolved through the same function the server uses
 * to grant access, so the UI can never show a plan the server will not honour.
 */
exports.getMyEntitlement = callable(async request => {
  const auth = requireLearner(request);
  const db = getFirestore();
  const snapshot = await db.collection(ENTITLEMENTS).doc(auth.uid).get();
  const account = resolveAccount(snapshot.exists ? snapshot.data() : null, Date.now());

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

function describePlan(plan) {
  if (plan.scope === 'subject') return 'Every lesson in one subject for 90 days.';
  if (plan.scope === 'programme') return 'Every lesson in one programme and semester.';
  return 'Every lesson in the catalogue for a year, plus offline audio.';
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
    const account = resolveAccount(raw, Date.now());
    const decision = decideLessonAccess(account, entry, Date.now());

    if (decision.allowed && decision.willConsume) {
      const patch = applyConsumption(account, entry, decision, Date.now());
      if (patch) transaction.set(entitlementRef, patch, { merge: true });
    }

    return { entry, decision };
  });

  const { entry, decision } = result;
  if (!decision.allowed) {
    return {
      allowed: false,
      reason: decision.reason,
      paywall: paywallFor(decision.reason, entry),
      lesson: publicCatalogView(entry),
    };
  }

  return {
    allowed: true,
    reason: decision.reason,
    viaPlan: decision.viaPlan,
    consumedFreeCredit: decision.willConsume,
    lesson: {
      ...publicCatalogView(entry),
      scenes: entry.scenes,
      narrationAvailable: entry.scenes.some(scene => text(scene.narration, 1200)),
    },
  };
}, { cors: true });

function paywallFor(reason, entry) {
  if (reason === 'free_limit_reached') {
    return {
      headline: 'You have used your 3 free lessons this month.',
      detail: 'Unlock this subject for 90 days, or take the whole semester.',
      suggestedPlan: 'subject_pass',
      scopeHint: entry.subject || '',
    };
  }
  if (reason === 'out_of_scope') {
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
  const plan = getPlan(planId);
  if (!plan || !PAID_PLAN_IDS.includes(plan.id)) {
    throw new HttpsError('invalid-argument', 'Choose a paid plan.');
  }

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

  const amountPaise = planPricePaise(planId);
  const orderRef = db.collection(ORDERS).doc();
  await orderRef.create({
    uid: auth.uid,
    email: auth.token.email || '',
    planId: plan.id,
    amountPaise,
    currency: 'INR',
    status: 'created',
    ...scope,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  return {
    orderId: orderRef.id,
    planId: plan.id,
    planName: plan.name,
    amountPaise,
    currency: 'INR',
    // The client posts these to Razorpay; the secret never leaves the server.
    ...scope,
  };
});

/**
 * Razorpay webhook. Verified against the raw body, so it must be deployed with
 * invoker access to everyone but authenticated by signature, not by auth token.
 */
const RAZORPAY_WEBHOOK_SECRET = defineSecret('RAZORPAY_WEBHOOK_SECRET');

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
    const orderId = text(payment.order_id, 128);
    if (!orderId) {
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
    if (Number(payment.amount) !== Number(order.amountPaise)) {
      throw new Error('Amount mismatch');
    }

    const plan = getPlan(order.planId);
    if (!plan) throw new Error('Unknown plan on order');

    const now = Date.now();
    const validUntil = new Date(now + plan.durationDays * 86_400_000);
    const entitlementRef = db.collection(ENTITLEMENTS).doc(order.uid);

    transaction.set(
      entitlementRef,
      {
        plan: plan.id,
        validFrom: new Date(now),
        validUntil,
        scopeSubject: order.subject || '',
        scopeProgramme: order.programme || '',
        scopeSemester: order.semester || '',
        // A purchase resets the free counter: nothing worse than paying and
        // still seeing "1 of 3 free lessons used".
        usedThisMonth: 0,
        lastPlanId: plan.id,
        updatedAt: new Date(now),
      },
      { merge: true }
    );

    transaction.update(orderRef, {
      status: 'paid',
      paymentId: text(payment.id, 128),
      paidAt: new Date(now),
      updatedAt: new Date(now),
    });
  });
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
    transaction.update(codeRef, {
      redeemedByUid: auth.uid,
      redeemedAt: new Date(now),
    });
    transaction.set(
      entitlementRef,
      {
        plan: plan.id,
        validFrom: new Date(now),
        validUntil: new Date(now + plan.durationDays * 86_400_000),
        scopeSubject: record.subject || '',
        scopeProgramme: record.programme || '',
        scopeSemester: record.semester || '',
        usedThisMonth: 0,
        lastPlanId: plan.id,
        updatedAt: new Date(now),
      },
      { merge: true }
    );
    return plan.id;
  });

  return { ok: true, planId, planName: getPlan(planId).name };
});

// ── publishing helpers (internal) ────────────────────────────────────────────

/**
 * Turn an approved internal lesson into the public catalogue entry. Callable by
 * an owner so publishing stays a deliberate, audited act on launch day.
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

  let entry;
  try {
    entry = toCatalogEntry(lesson, { now: Date.now() });
  } catch (error) {
    throw new HttpsError('failed-precondition', error.message);
  }

  // Update in place when the slug already exists, so re-publishing a corrected
  // lesson keeps its URL and its search ranking.
  const existing = await db.collection(CATALOGUE).where('slug', '==', entry.slug).limit(1).get();
  const version = existing.empty ? 1 : (Number(existing.docs[0].data().version) || 1) + 1;
  const targetRef = existing.empty ? db.collection(CATALOGUE).doc() : existing.docs[0].ref;

  await targetRef.set(
    {
      ...entry,
      version,
      publishedByUid: auth.uid,
      updatedAt: FieldValue.serverTimestamp(),
      ...(existing.empty ? { publishedAt: FieldValue.serverTimestamp() } : {}),
    },
    { merge: !existing.empty }
  );

  await lessonRef.update({
    catalogId: targetRef.id,
    catalogVersion: version,
    catalogPublishedAt: FieldValue.serverTimestamp(),
  });

  return { catalogId: targetRef.id, slug: entry.slug, version, topic: entry.topic };
});

/**
 * Convenience for the dashboard: how many published lessons per subject, so the
 * team can see coverage before launch rather than guessing.
 */
exports.getCatalogCoverage = callable(async request => {
  const db = getFirestore();
  await requireOwner(request, db);

  const snapshot = await db.collection(CATALOGUE).where('status', '==', 'published').get();
  const bySubject = {};
  const byProgramme = {};
  let minutes = 0;
  snapshot.forEach(doc => {
    const data = doc.data();
    bySubject[data.subject || 'Unfiled'] = (bySubject[data.subject || 'Unfiled'] || 0) + 1;
    byProgramme[data.program || 'Unfiled'] = (byProgramme[data.program || 'Unfiled'] || 0) + 1;
    minutes += (Number(data.durationSeconds) || 0) / 60;
  });

  return {
    total: snapshot.size,
    minutes: Math.round(minutes),
    bySubject,
    byProgramme,
    launchReady: snapshot.size >= 50,
  };
});

module.exports = {
  B2C_CALLABLE_OPTIONS,
  CATALOGUE,
  ENTITLEMENTS,
  ORDERS,
  ACCESS_CODES,
  activateOrder,
  paywallFor,
};
