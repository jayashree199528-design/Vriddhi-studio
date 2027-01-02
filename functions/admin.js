// functions/admin.js
//
// The owner console: staff roles, issued codes, orders, and the pricing that is
// actually in force.
//
// This is deliberately small. Content already has a home (the Studio), and the
// storefront has one (prep.html). What had no home was the operational surface:
// who has a staff role, which campus codes exist, what has been bought, and
// whether the prices on the page match what Razorpay will charge.
//
// Three rules hold the cost line:
//   1. Counting and money use Firestore aggregation (`count()`, `sum()`), which
//      bills roughly one read per 1,000 matched documents instead of one per
//      document -- and every such filter ranges over a single field, because a
//      composite index that is missing turns a summary into a 500 for the whole
//      console (it did, once).
//   2. Every list is bounded. An owner console that "shows everything" is an
//      invoice with a login form.
//   3. Writes are audited to `adminAudit`, and a role change can never remove
//      the last owner — a product with no owner has no way back in.

const { AggregateField, FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const { PLANS, PAID_PLAN_IDS, applyPlanOverrides, validatePlanOverrides } = require('./b2c-logic');

const ADMIN_OPTIONS = {
  region: 'asia-south1',
  timeoutSeconds: 60,
  memory: '256MiB',
  maxInstances: 5,
};

const ALLOWED_USERS = 'allowedUsers';
const ACCESS_CODES = 'accessCodes';
const ORDERS = 'prepOrders';
const ENTITLEMENTS = 'entitlements';
const AUDIT = 'adminAudit';

// A page an owner can actually read, and a number of rows that answers
// "what happened lately" without becoming a report engine.
const STAFF_PAGE = 50;
const RECENT_ORDERS = 10;
const RECENT_CODES = 10;
// The window the owner actually asks about: "what came in this month". 30 days
// is the honest answer to that without a calendar library.
const REVENUE_WINDOW_DAYS = 30;

const STAFF_ROLES = ['author', 'reviewer', 'owner'];

function callable(handler, extraOptions = {}) {
  return onCall({ ...ADMIN_OPTIONS, ...extraOptions }, handler);
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function timestampMillis(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value.toMillis === 'function') {
    try { return value.toMillis(); } catch (_) { return null; }
  }
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value._seconds === 'number') return value._seconds * 1000;
  return null;
}

function plainRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };
  for (const field of ['createdAt', 'updatedAt', 'redeemedAt', 'publishedAt']) {
    if (field in copy) copy[field] = timestampMillis(copy[field]);
  }
  return copy;
}

/**
 * The role lookup is a read on every admin call, and that is the cheapest
 * correct thing: caching a role in a token would keep a revoked owner in power
 * until the token expired.
 */
async function requireOwner(request, db) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in with an owner account.');
  }
  const marker = await db.collection(ALLOWED_USERS).doc(request.auth.uid).get();
  const role = marker.exists ? marker.data()?.role : null;
  if (role !== 'owner') {
    throw new HttpsError('permission-denied', 'Only a workspace owner can open the owner console.');
  }
  return request.auth;
}

/** Aggregate count, with a clear failure if the runtime lacks aggregation. */
async function countOf(query) {
  const snapshot = await query.count().get();
  return Number(snapshot.data().count) || 0;
}

function planSummary(overrides = {}) {
  const effective = applyPlanOverrides(PLANS, overrides);
  return [PLANS.free, ...PAID_PLAN_IDS.map((id) => PLANS[id])].map((plan) => ({
    ...effective[plan.id],
    custom: Boolean(overrides[plan.id]),
  })).map((plan) => ({
    id: plan.id,
    name: plan.name,
    pricePaise: plan.pricePaise,
    priceLabel: plan.pricePaise ? `₹${plan.pricePaise / 100}` : 'Free',
    durationDays: plan.durationDays,
    scope: plan.scope,
    monthlyLessonLimit: plan.monthlyLessonLimit,
    custom: plan.custom,
  }));
}

/** Everything the console shows above the fold, in one bounded round trip. */
exports.adminOverview = callable(async (request) => {
  const db = getFirestore();
  await requireOwner(request, db);

  const [staff, codes, redeemed, orders, entitlements, profiles, overridesSnapshot] = await Promise.all([
    countOf(db.collection(ALLOWED_USERS)),
    countOf(db.collection(ACCESS_CODES)),
    countOf(db.collection(ACCESS_CODES).where('redeemedAt', '!=', null)),
    countOf(db.collection(ORDERS)),
    countOf(db.collection(ENTITLEMENTS)),
    countOf(db.collection('learnerProfiles')),
    db.collection('planConfig').doc('overrides').get(),
  ]);
  // A stored override that no longer validates must never take the console down
  // with it: the same lesson as the revenue query, where one bad read blanked the
  // page an owner uses to fix things. The console falls back to the code defaults
  // and says so, and pressing Save rewrites the doc cleanly.
  let overrides = {};
  let overridesError = '';
  if (overridesSnapshot.exists && overridesSnapshot.data()) {
    try {
      overrides = validatePlanOverrides(overridesSnapshot.data().overrides);
    } catch (error) {
      overridesError = text(error && error.message, 160) || 'The saved price overrides could not be read.';
    }
  }

  const recentOrdersSnapshot = await db.collection(ORDERS)
    .orderBy('createdAt', 'desc').limit(RECENT_ORDERS).get();
  const recentOrders = recentOrdersSnapshot.docs.map((doc) => {
    const data = doc.data();
    return plainRecord({
      id: doc.id,
      email: text(data.email, 200),
      planId: text(data.planId, 40),
      amountPaise: Number(data.amountPaise) || 0,
      status: text(data.status, 40),
      createdAt: data.createdAt,
    });
  });

  // Money, summed by the database rather than by the page. An aggregation query
  // bills roughly one read per 1,000 matched documents, so this stays cheap even
  // when the orders collection grows; fetching the rows to add them up would not.
  let revenue;
  try {
    revenue = await readRevenue(db, Date.now());
  } catch (error) {
    // Refunds, code issuance and the payment check all live on this page. A
    // summary query failing must not lock the owner out of the operations that
    // handle money, so the overview still answers and says what went wrong.
    console.error('Revenue read failed:', (error && (error.message || error)) || 'unknown');
    revenue = {
      windowDays: REVENUE_WINDOW_DAYS,
      windowRevenuePaise: 0,
      windowOrders: 0,
      windowRefundedPaise: 0,
      windowNetPaise: 0,
      allTimeRevenuePaise: 0,
      allTimeOrders: 0,
      refundedPaise: 0,
      refundedOrders: 0,
      allTimeNetPaise: 0,
      error: text(error && error.message, 200) || 'Revenue could not be read.',
      note: 'Revenue could not be read just now. Orders and refunds still work — this is the summary only.',
    };
  }

  return {
    counts: { staff, codes, redeemedCodes: redeemed, orders, entitlements, profiles },
    recentOrders,
    revenue,
    plans: planSummary(overrides),
    ...(overridesError ? { planOverridesError: overridesError } : {}),
    planOverridesUpdatedAtMs: overridesSnapshot.exists ? Number(overridesSnapshot.data().updatedAtMs) || 0 : 0,
  };
});

/**
 * What the storefront actually took: gross for the window and for all time, and
 * what has since been given back. `net` is the number the owner should trust —
 * a refunded order keeps its amount on the document, so gross alone flatters.
 *
 * Refunds are subtracted, never silently dropped: an order refunded inside the
 * window still counts as refunded here, which is why the three sums are separate.
 */
async function readRevenue(db, nowMs) {
  const since = new Date(nowMs - REVENUE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  // Every filter below ranges over ONE field, which Firestore indexes
  // automatically. Filtering on `status` as well would have needed a composite
  // index -- and a missing one returned a 500 that took the whole owner console
  // down in production, refunds included. A report must never be able to do that.
  //
  // `paidAt >= epoch` means "this order was paid at some point": activation always
  // stamps paidAt, and an order nobody paid has no paidAt to match. A refunded
  // order keeps its paidAt and gains refundedAt, so money in and money back are
  // two separate single-field sums instead of one status-dependent query.
  const EPOCH = new Date(0);
  const orders = db.collection(ORDERS);
  const sums = { revenuePaise: AggregateField.sum('amountPaise'), count: AggregateField.count() };

  const [billedAllTime, refundedAllTime, billedWindow, refundedWindow] = await Promise.all([
    orders.where('paidAt', '>=', EPOCH).aggregate(sums).get(),
    orders.where('refundedAt', '>=', EPOCH).aggregate(sums).get(),
    orders.where('paidAt', '>=', since).aggregate(sums).get(),
    orders.where('refundedAt', '>=', since).aggregate(sums).get(),
  ]);

  const read = (snapshot) => {
    const data = (snapshot && typeof snapshot.data === 'function' ? snapshot.data() : null) || {};
    return {
      revenuePaise: Math.max(0, Math.round(Number(data.revenuePaise) || 0)),
      count: Math.max(0, Math.round(Number(data.count) || 0)),
    };
  };

  const all = read(billedAllTime);
  const refunded = read(refundedAllTime);
  const windowBilled = read(billedWindow);
  const windowRefunded = read(refundedWindow);

  return {
    windowDays: REVENUE_WINDOW_DAYS,
    windowRevenuePaise: windowBilled.revenuePaise,
    windowOrders: windowBilled.count,
    windowRefundedPaise: windowRefunded.revenuePaise,
    windowNetPaise: windowBilled.revenuePaise - windowRefunded.revenuePaise,
    allTimeRevenuePaise: all.revenuePaise,
    allTimeOrders: all.count,
    refundedPaise: refunded.revenuePaise,
    refundedOrders: refunded.count,
    allTimeNetPaise: all.revenuePaise - refunded.revenuePaise,
    // An owner reading a zero needs to know whether it is zero because nobody
    // bought, or because the query never ran against real data.
    note: all.count === 0
      ? 'No paid orders yet. A purchase appears here the moment Razorpay confirms it.'
      : 'Billed by Firestore aggregation over every paid order, with refunds subtracted.',
  };
}

/** Staff allow-list, bounded. Roles are the only thing this console manages. */
exports.adminListStaff = callable(async (request) => {
  const db = getFirestore();
  await requireOwner(request, db);

  const snapshot = await db.collection(ALLOWED_USERS)
    .orderBy('role').limit(STAFF_PAGE).get();

  const staff = snapshot.docs.map((doc) => {
    const data = doc.data() || {};
    return plainRecord({
      uid: doc.id,
      role: text(data.role, 20),
      note: text(data.note, 200),
      updatedAt: data.updatedAt || null,
    });
  });

  return { staff, truncated: snapshot.size >= STAFF_PAGE, pageSize: STAFF_PAGE };
});

/**
 * Create, change or remove a staff role. `role: 'none'` removes the account from
 * the allow-list, which is how access is revoked.
 */
exports.adminSetStaffRole = callable(async (request) => {
  const db = getFirestore();
  const actor = await requireOwner(request, db);

  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const uid = text(data.uid, 200);
  const role = text(data.role, 20).toLowerCase();
  const note = text(data.note, 200);

  if (!/^[A-Za-z0-9_-]{6,128}$/.test(uid)) {
    throw new HttpsError('invalid-argument', 'Paste the account UID from Firebase Authentication.');
  }
  if (role !== 'none' && !STAFF_ROLES.includes(role)) {
    throw new HttpsError('invalid-argument', 'Choose owner, author, reviewer, or none to remove access.');
  }

  const targetRef = db.collection(ALLOWED_USERS).doc(uid);
  const target = await targetRef.get();
  const previousRole = target.exists ? text(target.data()?.role, 20) : null;

  if (previousRole === 'owner' && role !== 'owner') {
    // Read at most two owners: enough to know whether this is the last one.
    const owners = await db.collection(ALLOWED_USERS).where('role', '==', 'owner').limit(2).get();
    if (owners.size <= 1) {
      throw new HttpsError(
        'failed-precondition',
        'This is the last owner. Promote another owner before removing this one, or the workspace cannot be managed again.'
      );
    }
  }

  if (role === 'none') {
    if (target.exists) await targetRef.delete();
  } else {
    await targetRef.set({
      role,
      ...(note ? { note } : {}),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: actor.uid,
    }, { merge: true });
  }

  await db.collection(AUDIT).add({
    action: role === 'none' ? 'remove_staff_role' : 'set_staff_role',
    uid,
    from: previousRole,
    to: role,
    actorUid: actor.uid,
    at: FieldValue.serverTimestamp(),
  });

  return { uid, role, previousRole };
});

/** Recently issued campus codes. The plaintext code is not stored, so it cannot be shown. */
exports.adminListCodes = callable(async (request) => {
  const db = getFirestore();
  await requireOwner(request, db);

  const snapshot = await db.collection(ACCESS_CODES)
    .orderBy('createdAt', 'desc').limit(RECENT_CODES).get();

  const codes = snapshot.docs.map((doc) => {
    const data = doc.data() || {};
    return plainRecord({
      batch: text(data.batch, 60),
      planId: text(data.planId, 40),
      subject: text(data.subject, 180),
      programme: text(data.programme, 120),
      semester: text(data.semester, 40),
      redeemed: Boolean(data.redeemedByUid),
      createdAt: data.createdAt,
    });
  });

  return {
    codes,
    // Codes are stored as hashes on purpose, so the list is a history, not a
    // reprint. The plaintext exists only in the response that created it.
    note: 'Codes are stored hashed. A batch can be audited here but not reprinted.',
  };
});
