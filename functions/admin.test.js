// functions/admin.test.js
//
// The owner console is the one screen that can hand out or revoke staff access.
// These tests run the real callables against a counting in-memory Firestore and
// pin the three things that would be expensive to get wrong:
//
//   1. nobody without an owner role gets past `requireOwner`,
//   2. the last owner cannot be removed from the workspace,
//   3. reads stay bounded — counts use aggregation, lists have limits.

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// ── counting Firestore (the subset `admin.js` uses) ─────────────────────────

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Firestore hands back Timestamps and accepts Dates; the fake only needs millis. */
function toMs(value) {
  if (value === undefined || value === null) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value === 'number') return value;
  return 0;
}

function createFirestore(seedDocs = {}) {
  const store = new Map();
  const metrics = { reads: 0, writes: 0, aggregations: 0 };

  for (const [collection, docs] of Object.entries(seedDocs)) {
    for (const [id, data] of Object.entries(docs)) {
      store.set(`${collection}/${id}`, clone(data));
    }
  }

  function docSnapshot(path) {
    const data = store.get(path);
    return {
      id: path.split('/').pop(),
      exists: data !== undefined,
      data: () => clone(data),
    };
  }

  // Queries are immutable in Firestore, so the fake must be too: chaining used to
  // mutate one shared builder, and a second query inherited the first one's
  // filters. That made a real bug (two sums sharing a query) invisible.
  function collectionRef(name, initial = {}) {
    const filters = initial.filters || [];
    const order = initial.order || null;
    const cap = initial.cap === undefined ? Infinity : initial.cap;

    function matched() {
      return [...store.entries()]
        .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
        .map(([path, data]) => ({ id: path.split('/').pop(), data }))
        .filter(({ data }) => filters.every(([field, op, value]) => {
          if (op === '==') return data[field] === value;
          if (op === '!=') return data[field] !== undefined && data[field] !== null && data[field] !== value;
          // A range filter never matches a document that lacks the field; that is
          // how `paidAt >= epoch` means "was paid" rather than "was created".
          if (op === '>=') return data[field] !== undefined && data[field] !== null && toMs(data[field]) >= toMs(value);
          if (op === '>') return data[field] !== undefined && data[field] !== null && toMs(data[field]) > toMs(value);
          if (op === '<=') return data[field] !== undefined && data[field] !== null && toMs(data[field]) <= toMs(value);
          if (op === '<') return data[field] !== undefined && data[field] !== null && toMs(data[field]) < toMs(value);
          return true;
        }))
        .sort((a, b) => {
          if (!order) return a.id.localeCompare(b.id);
          const left = toMs(a.data[order.field]);
          const right = toMs(b.data[order.field]);
          const cmp = left < right ? -1 : left > right ? 1 : 0;
          return order.direction === 'desc' ? -cmp : cmp;
        })
        .slice(0, cap);
    }

    const next = (patch) => collectionRef(name, { filters, order, cap, ...patch });

    return {
      where(field, op, value) { return next({ filters: [...filters, [field, op, value]] }); },
      orderBy(field, direction = 'asc') { return next({ order: { field, direction } }); },
      limit(value) { return next({ cap: value }); },
      async get() {
        const documents = matched();
        metrics.reads += documents.length;
        return {
          docs: documents.map(({ id, data }) => ({
            id,
            exists: true,
            data: () => clone(data),
          })),
          size: documents.length,
          forEach(fn) { documents.forEach(({ id, data }) => fn({ id, data: () => clone(data) })); },
        };
      },
      aggregate(spec) {
        return {
          async get() {
            metrics.aggregations += 1;
            const documents = matched().map(({ data }) => data || {});
            const result = {};
            for (const [name2, field] of Object.entries(spec)) {
              const values = documents.map((data) => Number(data[field._field]) || 0);
              result[name2] = field.aggregateType === 'sum'
                ? values.reduce((total, value) => total + value, 0)
                : documents.length;
            }
            return { data: () => result };
          },
        };
      },
      count() {
        return {
          async get() {
            // Aggregation bills roughly one read per 1,000 documents, and this
            // fake models the important part: it does not read one per document.
            metrics.aggregations += 1;
            return { data: () => ({ count: matched().length }) };
          },
        };
      },
      doc(id) {
        const path = `${name}/${id}`;
        return {
          id,
          async get() { metrics.reads += 1; return docSnapshot(path); },
          async set(data, options = {}) {
            metrics.writes += 1;
            const existing = store.get(path);
            store.set(path, options.merge && existing ? { ...existing, ...clone(data) } : clone(data));
          },
          async create(data) {
            metrics.writes += 1;
            store.set(path, clone(data));
          },
          async delete() { metrics.writes += 1; store.delete(path); },
        };
      },
      async add(data) {
        metrics.writes += 1;
        const id = `auto-${store.size + 1}`;
        store.set(`${name}/${id}`, clone(data));
        return { id };
      },
    };
  }

  const db = { collection: collectionRef, store, metrics };

  return {
    db,
    store,
    get metrics() { return metrics; },
    reset() { metrics.reads = 0; metrics.writes = 0; metrics.aggregations = 0; },
  };
}

// ── loading `admin.js` with the fake in place ───────────────────────────────

function loadAdmin(fake) {
  const originalLoad = Module._load;
  const has = (request, name) => request === name || request.endsWith(`/${name}`);
  Module._load = function patched(request) {
    if (has(request, 'firebase-admin/firestore')) {
      return {
        getFirestore: () => fake.db,
        FieldValue: {
          serverTimestamp: () => '__serverTimestamp__',
        },
        AggregateField: {
          sum: (field) => ({ aggregateType: 'sum', _field: field }),
          count: () => ({ aggregateType: 'count' }),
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
        onCall: (options, handler) => Object.assign(async (request) => handler(request), { __options: options }),
      };
    }
    return originalLoad.apply(this, arguments);
  };
  const modulePath = require.resolve('./admin.js');
  delete require.cache[modulePath];
  const loaded = require('./admin.js');
  Module._load = originalLoad;
  return loaded;
}

function request(uid, data = {}, role = 'owner') {
  return {
    auth: uid ? { uid, token: { email: `${uid}@vriddhi.studio` } } : null,
    data,
    ownerRole: role,
  };
}

function seedDb({ roles = { 'owner-1': 'owner' }, extra = {} } = {}) {
  const allowedUsers = {};
  for (const [uid, role] of Object.entries(roles)) {
    allowedUsers[uid] = { role, updatedAt: 1 };
  }
  return createFirestore({ allowedUsers, ...extra });
}

const ORDERS = {
  prepOrders: {
    o1: { email: 'a@example.com', planId: 'semester', amountPaise: 19900, status: 'paid', createdAt: { seconds: 3 } },
    o2: { email: 'b@example.com', planId: 'subject_pass', amountPaise: 9900, status: 'awaiting_payment', createdAt: { seconds: 2 } },
  },
};

// ── access control ──────────────────────────────────────────────────────────

test('the owner console rejects anonymous callers before reading anything', async () => {
  const fake = seedDb();
  const admin = loadAdmin(fake);
  fake.reset();

  await assert.rejects(
    () => admin.adminOverview(request(null)),
    (error) => error.code === 'unauthenticated'
  );
  assert.equal(fake.metrics.reads, 0, 'an unauthenticated call must not touch Firestore');
});

test('a signed-in author cannot open the owner console', async () => {
  const fake = seedDb({ roles: { 'author-1': 'author' } });
  const admin = loadAdmin(fake);
  fake.reset();

  await assert.rejects(
    () => admin.adminOverview(request('author-1')),
    (error) => error.code === 'permission-denied'
  );
  assert.equal(fake.metrics.reads, 1, 'only the role lookup runs');
});

test('an unknown account has no owner access at all', async () => {
  const fake = seedDb();
  const admin = loadAdmin(fake);
  await assert.rejects(
    () => admin.adminListStaff(request('stranger')),
    (error) => error.code === 'permission-denied'
  );
});

// ── overview ────────────────────────────────────────────────────────────────

test('the overview counts with aggregation and lists only recent orders', async () => {
  const orders = {};
  for (let index = 0; index < 25; index += 1) {
    orders[`o${index}`] = {
      email: `learner${index}@example.com`,
      planId: 'semester',
      amountPaise: 19900,
      status: 'paid',
      createdAt: { seconds: index },
    };
  }
  const fake = seedDb({
    extra: {
      prepOrders: orders,
      accessCodes: {
        c1: { planId: 'semester', batch: 'launch', redeemedAt: null },
        c2: { planId: 'semester', batch: 'launch', redeemedAt: { seconds: 5 }, redeemedByUid: 'u1' },
      },
      entitlements: { u1: { planId: 'semester' } },
    },
  });
  const admin = loadAdmin(fake);
  fake.reset();

  const result = await admin.adminOverview(request('owner-1'));

  assert.equal(result.counts.staff, 1);
  assert.equal(result.counts.codes, 2);
  assert.equal(result.counts.redeemedCodes, 1);
  assert.equal(result.counts.orders, 25);
  assert.equal(result.counts.entitlements, 1);
  assert.equal(result.recentOrders.length, 10, 'the order table is bounded at ten rows');

  assert.equal(fake.metrics.aggregations, 10,
    'six counters plus four revenue sums, ten aggregation reads');
  assert.ok(fake.metrics.reads <= 1 + 20, `a 25-order workspace must not be scanned (saw ${fake.metrics.reads})`);
  // These 25 seeded orders are marked paid but carry no `paidAt`. Money is summed
  // by `paidAt` and `refundedAt` -- the timestamps activation and refunds write --
  // so a row that claims a status but has no timestamp is not counted as revenue.
  // That is deliberate: it means nothing without those fields could ever inflate
  // the number the owner reads.
  assert.equal(result.revenue.allTimeRevenuePaise, 0);
  assert.equal(result.revenue.allTimeOrders, 0);
  assert.match(result.revenue.note, /No paid orders yet/);
});

test('revenue is summed from payment timestamps, with refunds subtracted', async () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const stamp = (daysAgo) => ({ seconds: Math.floor((now - daysAgo * day) / 1000) });
  const paid = (amountPaise, daysAgo) => ({
    email: 'x@example.com',
    amountPaise,
    status: 'paid',
    // Firestore returns a Timestamp; the callable compares against a Date.
    paidAt: stamp(daysAgo),
  });
  const refunded = (amountPaise, paidDaysAgo, refundedDaysAgo) => ({
    ...paid(amountPaise, paidDaysAgo),
    status: 'refunded',
    refundedAt: stamp(refundedDaysAgo),
  });
  const fake = seedDb({
    extra: {
      prepOrders: {
        recent: paid(49900, 2),
        recentTwo: paid(19900, 9),
        old: paid(9900, 200),
        refundedRecently: refunded(49900, 3, 3),
        refundedLongAgo: refunded(19900, 300, 300),
        // Never paid: no paidAt, so it can never be counted as money.
        abandoned: { amountPaise: 49900, status: 'awaiting_payment' },
      },
    },
  });
  const admin = loadAdmin(fake);

  const result = await admin.adminOverview(request('owner-1'));

  // Billed inside the 30-day window: 499 + 199 + 499 (the refund still counts as
  // money that was taken) = 1197 rupees, then 499 given back = 698 net.
  assert.equal(result.revenue.windowRevenuePaise, 119700);
  assert.equal(result.revenue.windowOrders, 3);
  assert.equal(result.revenue.windowRefundedPaise, 49900);
  assert.equal(result.revenue.windowNetPaise, 69800, 'a refund inside the window comes off the window');

  // All time: 499 + 199 + 99 + 499 + 199 = 1495 billed, 698 refunded, 797 net.
  assert.equal(result.revenue.allTimeRevenuePaise, 149500);
  assert.equal(result.revenue.allTimeOrders, 5);
  assert.equal(result.revenue.refundedPaise, 69800);
  assert.equal(result.revenue.refundedOrders, 2);
  assert.equal(result.revenue.allTimeNetPaise, 79700);
  assert.equal(result.revenue.windowDays, 30);
  assert.equal(fake.metrics.reads <= 1 + 20, true,
    `no order rows were fetched to sum them (saw ${fake.metrics.reads})`);
});

test('a failed revenue query cannot lock the owner out of the console', async () => {
  // This is what happened in production: the revenue query needed an index that
  // was not there, the whole adminOverview threw, and the owner lost refunds,
  // codes and the payment check because a summary failed.
  const fake = seedDb();
  const admin = loadAdmin(fake);
  const originalCollection = fake.db.collection;
  fake.db.collection = (name) => {
    if (name === 'prepOrders') {
      return {
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        async get() { return { docs: [], size: 0 }; },
        count() { return { async get() { return { data: () => ({ count: 0 }) }; } }; },
        aggregate() {
          return {
            async get() {
              throw new Error('FAILED_PRECONDITION: The query requires an index.');
            },
          };
        },
      };
    }
    return originalCollection(name);
  };

  const result = await admin.adminOverview(request('owner-1'));

  assert.equal(result.revenue.allTimeNetPaise, 0);
  assert.match(result.revenue.error, /requires an index/);
  assert.match(result.revenue.note, /this is the summary only/);
  // Everything the owner actually operates still works.
  assert.equal(result.counts.staff, 1);
  assert.equal(Array.isArray(result.recentOrders), true);
  assert.ok(Array.isArray(result.plans) && result.plans.length > 0, 'prices still load');
});

test('the overview reports the prices actually in force', async () => {
  const fake = seedDb();
  const admin = loadAdmin(fake);
  const result = await admin.adminOverview(request('owner-1'));

  const semester = result.plans.find((plan) => plan.id === 'semester');
  assert.ok(semester, 'paid plans are listed');
  assert.equal(semester.pricePaise, 49900);
  assert.equal(semester.priceLabel, '₹499');
  assert.equal(semester.durationDays, 120);
  const free = result.plans.find((plan) => plan.id === 'free');
  assert.equal(free.priceLabel, 'Free');
  assert.equal(free.monthlyLessonLimit, 3);
});

// ── staff ───────────────────────────────────────────────────────────────────

test('the staff list is capped and says when it was truncated', async () => {
  const roles = {};
  for (let index = 0; index < 60; index += 1) roles[`uid-${index}`] = index === 0 ? 'owner' : 'author';
  const fake = seedDb({ roles });
  const admin = loadAdmin(fake);

  const result = await admin.adminListStaff(request('uid-0'));
  assert.equal(result.staff.length, 50);
  assert.equal(result.truncated, true);
});

test('a role change is refused when it would remove the last owner', async () => {
  const fake = seedDb({ roles: { 'owner-1': 'owner' } });
  const admin = loadAdmin(fake);

  await assert.rejects(
    () => admin.adminSetStaffRole(request('owner-1', { uid: 'owner-1', role: 'none' })),
    (error) => error.code === 'failed-precondition' && /last owner/i.test(error.message)
  );
  assert.equal(fake.store.get('allowedUsers/owner-1').role, 'owner', 'the last owner is untouched');
});

test('a second owner can be demoted, and the change is audited', async () => {
  const fake = seedDb({ roles: { 'owner-1': 'owner', 'owner-2': 'owner' } });
  const admin = loadAdmin(fake);
  fake.reset();

  const result = await admin.adminSetStaffRole(request('owner-1', { uid: 'owner-2', role: 'author' }));
  assert.equal(result.previousRole, 'owner');
  assert.equal(result.role, 'author');
  assert.equal(fake.store.get('allowedUsers/owner-2').role, 'author');

  const audit = [...fake.store.entries()].filter(([key]) => key.startsWith('adminAudit/'));
  assert.equal(audit.length, 1);
  assert.equal(audit[0][1].action, 'set_staff_role');
  assert.equal(audit[0][1].from, 'owner');
  assert.equal(audit[0][1].to, 'author');
  assert.equal(audit[0][1].actorUid, 'owner-1');
});

test('granting a role writes only the allow-list entry and the audit row', async () => {
  const fake = seedDb();
  const admin = loadAdmin(fake);
  fake.reset();

  await admin.adminSetStaffRole(request('owner-1', { uid: 'author-9', role: 'author', note: 'CSE content' }));
  assert.equal(fake.metrics.writes, 2, 'one role document plus one audit row');
  assert.deepEqual(
    { role: fake.store.get('allowedUsers/author-9').role, note: fake.store.get('allowedUsers/author-9').note },
    { role: 'author', note: 'CSE content' }
  );
});

test('removing access deletes the allow-list entry rather than leaving a ghost role', async () => {
  const fake = seedDb({ roles: { 'owner-1': 'owner', 'author-1': 'author' } });
  const admin = loadAdmin(fake);

  await admin.adminSetStaffRole(request('owner-1', { uid: 'author-1', role: 'none' }));
  assert.equal(fake.store.has('allowedUsers/author-1'), false);
  const audit = [...fake.store.entries()].filter(([key]) => key.startsWith('adminAudit/'));
  assert.equal(audit[0][1].action, 'remove_staff_role');
});

test('a role that is not one of the three is rejected before any write', async () => {
  const fake = seedDb();
  const admin = loadAdmin(fake);
  fake.reset();

  await assert.rejects(
    () => admin.adminSetStaffRole(request('owner-1', { uid: 'someone-1', role: 'superadmin' })),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => admin.adminSetStaffRole(request('owner-1', { uid: 'not a uid!', role: 'author' })),
    (error) => error.code === 'invalid-argument'
  );
  assert.equal(fake.metrics.writes, 0);
});

// ── codes and orders ────────────────────────────────────────────────────────

test('recent codes show redemption state and admit they cannot be reprinted', async () => {
  const fake = seedDb({
    extra: {
      accessCodes: {
        c1: { planId: 'semester', batch: 'mysuru', redeemedAt: null },
        c2: { planId: 'subject_pass', batch: 'mysuru', subject: 'Data Structures', redeemedAt: { seconds: 9 }, redeemedByUid: 'u9' },
      },
    },
  });
  const admin = loadAdmin(fake);
  const result = await admin.adminListCodes(request('owner-1'));

  assert.equal(result.codes.length, 2);
  assert.match(result.note, /hashed/i);
  const redeemed = result.codes.filter((code) => code.redeemed);
  assert.equal(redeemed.length, 1);
  assert.equal(redeemed[0].subject, 'Data Structures');
});
