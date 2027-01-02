// functions/b2c-logic.js
//
// Pure decision logic for the Vriddhi Lesson Studio B2C module.
//
// Nothing in this file touches Firestore, network or the clock: every function
// takes the data and the current time as arguments. That keeps the paid-access
// rules — the part a customer can lose money over — fully unit-testable without
// an emulator, which is the same bar the internal review workflow sets.
//
// The rule the whole module exists to enforce: a plan is decided by the SERVER.
// The client may read its own entitlement, never write it.

const crypto = require('node:crypto');

// ── plans ────────────────────────────────────────────────────────────────────

/**
 * Prices are in paise (₹1 = 100 paise) because that is what Razorpay takes.
 * Keeping integers avoids the float rounding that turns ₹199 into ₹198.99.
 */
const PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    pricePaise: 0,
    durationDays: 0,
    // Distinct lessons per calendar month. Re-watching an unlocked lesson is
    // always allowed — a free learner must never be locked out of a lesson
    // they already started.
    monthlyLessonLimit: 3,
    scope: 'none',
  },
  subject_pass: {
    id: 'subject_pass',
    name: 'Subject Pass',
    pricePaise: 19_900,
    durationDays: 45,
    monthlyLessonLimit: null,
    scope: 'subject',
  },
  semester: {
    id: 'semester',
    name: 'Semester',
    pricePaise: 49_900,
    durationDays: 120,
    monthlyLessonLimit: null,
    scope: 'programme',
  },
  annual: {
    id: 'annual',
    name: 'Annual',
    pricePaise: 89_900,
    durationDays: 365,
    monthlyLessonLimit: null,
    scope: 'all',
  },
};

const PAID_PLAN_IDS = ['subject_pass', 'semester', 'annual'];

// Engineering is bought per branch. Each catalogue lesson carries its branch, so
// a semester pass bought with a branch unlocks only that branch's lessons.
const ENGINEERING_PROGRAMME = 'B.E. / B.Tech';
const ENGINEERING_BRANCHES = ['CSE', 'ECE', 'EEE', 'MECH', 'CIVIL'];

/**
 * Branch for a purchase. Only engineering has branches; for engineering a
 * branch is required. Other programmes return '' (no branch scope).
 */
function normalizeBranch(value, programme) {
  const isEngineering = String(programme || '').trim().toLowerCase() === ENGINEERING_PROGRAMME.toLowerCase();
  if (!isEngineering) return '';
  const branch = text(value, 20).toUpperCase();
  if (!ENGINEERING_BRANCHES.includes(branch)) {
    throw new Error('Choose your branch: CSE, ECE, EEE, MECH or CIVIL.');
  }
  return branch;
}

// ── owner-managed price overrides (planConfig/overrides) ────────────────────
//
// Defaults live here in code; the owner may override a paid plan's price and
// duration from the console without a redeploy. Validation is deliberately
// strict: a typo must never turn a ₹199 semester into ₹1.99, and free stays
// free — the free plan is never purchasable so it has nothing to override.
// ── unlimited free accounts (owner request) ──────────────────────────────────
// These accounts skip the 3-free-lessons monthly cap: they can open anything
// in the free tier without ever hitting free_limit_reached. Kept as a tiny,
// explicit list because it is a business promise ("these two emails are
// ours"), matched case-insensitively against the VERIFIED auth token email —
// never against client input or a stored profile, so editing this list takes
// effect on the next request with no data migration.
const UNLIMITED_FREE_EMAILS = [
  'jayashree199528@gmail.com', // owner / admin console account
  'smanoj1813@gmail.com',      // student-side test account
];

// The programmes a learner can belong to (the storefront's chip list). The
// shelf scopes to this at signup (owner request: a CSE student never browses
// B.Com lessons).
const LEARNER_PROGRAMMES = ['B.E. / B.Tech', 'B.Com', 'B.Sc', 'BBA', 'BA', 'BCA'];
const ENGINEERING_DEGREES = ['B.E.', 'B.Tech'];

/** True when an account's verified email is on the unlimited-free list. */
function isUnlimitedFreeEmail(email) {
  return typeof email === 'string' && UNLIMITED_FREE_EMAILS.includes(email.trim().toLowerCase());
}

const PLAN_OVERRIDE_LIMITS = { minPaise: 1, maxPaise: 10_000_000, minDays: 1, maxDays: 3_650 };

// Plan names are sold to a student, so they are copy, not identifiers. The
// owner renames a plan from the console the same way they reprice one -- the
// plan id stays put, so no order, entitlement or activation ever depends on the
// words on the card. Bounds keep a pasted novel (or a stray newline) out.
const PLAN_NAME_MIN = 2;
const PLAN_NAME_MAX = 40;

/**
 * Clean an owner-supplied plan name. Returns '' for "no name given" (the code
 * default stays in force); throws for a name that cannot be shown on a card.
 */
function normalizePlanName(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw !== 'string') throw new Error('Plan name must be text');
  // Collapse whitespace so a name never breaks the card layout or a CSV cell.
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return '';
  if (name.length < PLAN_NAME_MIN) throw new Error(`Plan name must be at least ${PLAN_NAME_MIN} characters`);
  if (name.length > PLAN_NAME_MAX) throw new Error(`Plan name must be ${PLAN_NAME_MAX} characters or fewer`);
  return name;
}

function validatePlanOverrides(raw) {
  if (raw === null || raw === undefined) return {}; // nothing sent = reset to defaults
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Overrides must be an object keyed by plan id');
  }
  const source = raw;
  const clean = {};
  for (const planId of Object.keys(source)) {
    if (!PAID_PLAN_IDS.includes(planId)) {
      throw new Error(`Unknown plan: ${planId}`);
    }
    const entry = source[planId] && typeof source[planId] === 'object' ? source[planId] : {};
    const name = normalizePlanName(entry.name);
    const pricePaise = Math.round(Number(entry.pricePaise));
    const durationDays = Math.round(Number(entry.durationDays));
    if (!Number.isFinite(pricePaise) || pricePaise < PLAN_OVERRIDE_LIMITS.minPaise || pricePaise > PLAN_OVERRIDE_LIMITS.maxPaise) {
      throw new Error(`${planId}: price must be between ₹0.01 and ₹1,00,000`);
    }
    if (!Number.isFinite(durationDays) || durationDays < PLAN_OVERRIDE_LIMITS.minDays || durationDays > PLAN_OVERRIDE_LIMITS.maxDays) {
      throw new Error(`${planId}: duration must be between 1 and 3650 days`);
    }
    // `name` is only written when the owner actually changed it: an absent name
    // must leave the code default in force, not blank the card.
    clean[planId] = { pricePaise, durationDays, ...(name ? { name } : {}) };
  }
  return clean;
}

function applyPlanOverrides(plans, overrides) {
  const clean = validatePlanOverrides(overrides);
  const merged = {};
  for (const [planId, plan] of Object.entries(plans)) {
    const override = clean[planId];
    merged[planId] = override ? { ...plan, ...override } : { ...plan };
  }
  return merged;
}

function getPlan(planId) {
  return Object.prototype.hasOwnProperty.call(PLANS, planId) ? PLANS[planId] : null;
}

/** Amount a plan costs, in paise. Throws for unknown or free plans. */
function planPricePaise(planId) {
  const plan = getPlan(planId);
  if (!plan) throw new Error(`Unknown plan: ${planId}`);
  if (plan.pricePaise <= 0) throw new Error(`Plan ${planId} cannot be purchased.`);
  return plan.pricePaise;
}

/**
 * Reverse lookup used by the webhook, which only knows the amount paid.
 * Strictly numeric: a string amount ("19900") is rejected rather than coerced,
 * because the only caller is a webhook and its payload should never be trusted
 * to carry a numeric value in a string.
 */
function planForPricePaise(amountPaise) {
  if (typeof amountPaise !== 'number') return null;
  if (!Number.isFinite(amountPaise) || amountPaise <= 0 || !Number.isInteger(amountPaise)) return null;
  return PAID_PLAN_IDS.map(getPlan).find((plan) => plan.pricePaise === amountPaise) || null;
}

/** Browse-only plans cannot open a full lesson. */
function isPaidPlan(planId) {
  return PAID_PLAN_IDS.includes(planId);
}

// ── dates & periods ──────────────────────────────────────────────────────────

function toMillis(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  // Firestore Timestamp
  if (typeof value === 'object' && typeof value.toMillis === 'function') {
    try {
      return value.toMillis();
    } catch (_) {
      return null;
    }
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/**
 * Calendar month key in UTC, e.g. "2027-01". Used to reset the free allowance.
 * UTC rather than IST keeps the boundary identical for every server instance;
 * a learner is not meaningfully harmed by a reset that happens at 05:30 IST.
 */
function periodKey(now) {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
}

function addDays(now, days) {
  return new Date(now).getTime() + days * 24 * 60 * 60 * 1000;
}

// ── account normalisation ────────────────────────────────────────────────────

const MAX_UNLOCKED = 500;

/**
 * Turn whatever is stored in `entitlements/{uid}` into a safe, predictable
 * account object. Unknown or malformed values degrade to the free plan rather
 * than throwing — a corrupted document must never grant paid access, and must
 * never crash a learner's request either.
 */
// ── passes: several can run at once ──────────────────────────────────────────
// A learner can hold Subject Passes for several subjects, a Semester Pass and an
// Annual Pass together. A purchase adds a pass; it never shortens or replaces one
// that is still running. Documents written before this existed carry a single
// pass in their top-level fields, which allPasses reads as one pass.

const PASS_TIER = { subject_pass: 1, semester: 2, annual: 3 };
// Storage ceiling. Deliberately far above anything a learner can reach: the
// purchase-time guard below refuses at MAX_ACTIVE_PASSES, so this number is only
// here so a corrupted or hand-edited document cannot grow without bound.
const MAX_PASSES = 200;
// How many running passes a learner may hold before we stop selling more. Buying
// past this used to be silent: `mergePasses` sorted by expiry and truncated to
// 40, so a 41st pass — paid for, order marked `paid` — simply disappeared.
const MAX_ACTIVE_PASSES = 40;
const MAX_SUBJECTS_PER_ORDER = 10;

function normalizePass(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const planId = text(source.planId || source.plan, 40);
  const validFrom = toMillis(source.validFrom);
  const validUntil = toMillis(source.validUntil);
  if (!isPaidPlan(planId) || validFrom === null || validUntil === null) return null;
  // Every order that paid for this pass. Kept so a refund can find what to take
  // back: a pass bought once and extended once carries two ids, and removing the
  // pass wholesale would also revoke the part that was not refunded.
  const orderIds = Array.isArray(source.orderIds)
    ? source.orderIds.map(id => text(id, 128)).filter(Boolean).slice(0, 20)
    : [text(source.orderId, 128)].filter(Boolean);
  return {
    planId,
    subject: text(source.subject || source.scopeSubject, 180),
    programme: text(source.programme || source.scopeProgramme, 120),
    semester: text(source.semester || source.scopeSemester, 40),
    branch: text(source.branch || source.scopeBranch, 20),
    orderIds,
    validFrom,
    validUntil,
  };
}

/** Every pass on an entitlement document, running or not. */
function allPasses(source) {
  const src = source && typeof source === 'object' ? source : {};
  if (Array.isArray(src.passes)) {
    return src.passes.map(normalizePass).filter(Boolean);
  }
  const legacy = normalizePass(src);
  return legacy ? [legacy] : [];
}

function passIsActive(pass, now) {
  return now >= pass.validFrom && now < pass.validUntil;
}

/** The strongest running pass: a higher tier wins, then the later expiry. */
function bestPass(passes) {
  return passes.reduce((best, pass) => {
    if (!best) return pass;
    const tier = PASS_TIER[pass.planId] || 0;
    const bestTier = PASS_TIER[best.planId] || 0;
    if (tier !== bestTier) return tier > bestTier ? pass : best;
    return pass.validUntil > best.validUntil ? pass : best;
  }, null);
}

function passKey(pass) {
  return [
    pass.planId,
    String(pass.subject || '').toLowerCase(),
    String(pass.programme || '').toLowerCase(),
    String(pass.semester || ''),
    String(pass.branch || '').toUpperCase(),
  ].join('|');
}

/**
 * The passes a paid order grants. A subject order grants one pass per subject;
 * a semester or annual order grants one pass.
 */
function passesForOrder(order, plan) {
  const source = order && typeof order === 'object' ? order : {};
  const orderId = text(source.orderId || source.id, 128);
  if (plan.scope === 'subject') {
    const subjects = Array.isArray(source.subjects) && source.subjects.length
      ? source.subjects
      : [source.subject];
    return subjects
      .map(subject => ({ planId: plan.id, subject: text(subject, 180), durationDays: plan.durationDays, orderId }))
      .filter(pass => pass.subject);
  }
  if (plan.scope === 'programme') {
    return [{
      planId: plan.id,
      programme: text(source.programme, 120),
      semester: text(source.semester, 40),
      branch: text(source.branch, 20),
      durationDays: plan.durationDays,
      orderId,
    }];
  }
  return [{ planId: plan.id, durationDays: plan.durationDays, orderId }];
}

/** Distinct, trimmed subjects for one purchase (case-insensitive). */
function normalizeSubjectList(value, fallback = '') {
  const items = Array.isArray(value) ? value.slice(0, 50) : [];
  const seen = new Set();
  const list = [];
  for (const raw of [...items, fallback]) {
    const subject = text(raw, 180).trim();
    if (!subject) continue;
    const key = subject.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(subject);
  }
  if (list.length > MAX_SUBJECTS_PER_ORDER) {
    throw new Error(`Choose up to ${MAX_SUBJECTS_PER_ORDER} subjects per purchase.`);
  }
  return list;
}

/**
 * The entitlement fields after purchased passes are added. Expired passes are
 * dropped here. A pass identical to one still running is extended from its end
 * date, so buying the same subject again adds time rather than wasting money.
 */
function mergePasses(raw, purchased, now = Date.now()) {
  const passes = allPasses(raw).filter(pass => pass.validUntil > now);
  const fresh = [];
  for (const item of purchased) {
    const durationMs = Number(item.durationDays) * 86_400_000;
    const match = passes.find(pass => passKey(pass) === passKey(item) && passIsActive(pass, now));
    if (match) {
      match.validUntil += durationMs;
      // The renewal is now part of this pass too, so a refund of either order can
      // see that the pass was paid for more than once.
      const orderId = text(item.orderId, 128);
      if (orderId && !match.orderIds.includes(orderId) && match.orderIds.length < 20) match.orderIds.push(orderId);
      continue;
    }
    const added = {
      planId: item.planId,
      subject: text(item.subject, 180),
      programme: text(item.programme, 120),
      semester: text(item.semester, 40),
      branch: text(item.branch, 20),
      orderIds: [text(item.orderId, 128)].filter(Boolean),
      validFrom: now,
      validUntil: now + durationMs,
    };
    passes.push(added);
    fresh.push(added);
  }

  // Store most-expiring first, but never let the cap eat something just bought:
  // the fresh passes are protected, and only older ones are dropped to make room.
  const ordered = passes.sort((a, b) => b.validUntil - a.validUntil);
  let kept = ordered;
  if (ordered.length > MAX_PASSES) {
    const protectedPasses = new Set(fresh);
    kept = [];
    for (const pass of ordered) {
      if (kept.length >= MAX_PASSES && !protectedPasses.has(pass)) continue;
      kept.push(pass);
    }
  }
  const headline = bestPass(kept.filter(pass => passIsActive(pass, now)));
  return {
    passes: kept.map(pass => ({ ...pass })),
    plan: headline.planId,
    validFrom: new Date(headline.validFrom),
    validUntil: new Date(headline.validUntil),
    scopeSubject: headline.subject,
    scopeProgramme: headline.programme,
    scopeSemester: headline.semester,
    scopeBranch: headline.branch,
    lastPlanId: purchased[purchased.length - 1].planId,
    // A purchase resets the free counter: nothing worse than paying and still
    // seeing "1 of 3 free lessons used".
    usedThisMonth: 0,
    updatedAt: new Date(now),
  };
}

/**
 * How many passes are still running. Used before selling another one: buying past
 * the cap used to truncate silently, so the learner paid for a pass that was
 * dropped inside the same transaction.
 */
function activePassCount(raw, now = Date.now()) {
  return allPasses(raw).filter(pass => passIsActive(pass, now)).length;
}

function assertPassCapacity(raw, now = Date.now()) {
  const active = activePassCount(raw, now);
  if (active >= MAX_ACTIVE_PASSES) {
    throw new Error(
      `Your account already holds ${active} running passes. Contact support before buying another, so nothing is charged for access you cannot use.`
    );
  }
  return active;
}

/**
 * The passes left after one order is refunded. A pass paid for by exactly that
 * order is removed. A pass that several orders paid for (a renewal) is kept, and
 * reported as `kept`, because removing it would also revoke time the learner
 * still owns — the owner decides that case by hand.
 */
function removePassesForOrder(raw, orderId) {
  const target = text(orderId, 128);
  const passes = allPasses(raw);
  const removed = [];
  const shared = [];
  const passes1 = [];
  for (const pass of passes) {
    if (!target || !pass.orderIds.includes(target)) {
      passes1.push(pass);
      continue;
    }
    if (pass.orderIds.length === 1) removed.push(pass);
    else {
      // Another order also paid for this pass: shorten what it owes this order,
      // keep the access, and report it so a human can decide.
      shared.push(pass);
      passes1.push({ ...pass, orderIds: pass.orderIds.filter(id => id !== target) });
    }
  }
  return { passes: passes1, removed, shared };
}

function resolveAccount(raw, now = Date.now()) {
  const source = raw && typeof raw === 'object' ? raw : {};

  // Every pass on the entitlement. The headline (plan, expiry, scope) is the
  // strongest pass still running, so older readers keep working.
  const all = allPasses(source);
  const active = all.filter(pass => passIsActive(pass, now));
  const headline = bestPass(active);
  const lapsedLatest = all
    .filter(pass => !passIsActive(pass, now))
    .sort((a, b) => b.validUntil - a.validUntil)[0] || null;

  const plan = headline ? getPlan(headline.planId) : PLANS.free;
  const effectivePlan = plan;

  const period = periodKey(now);
  const samePeriod = source.periodKey === period;
  const usedThisMonth = samePeriod ? Math.max(0, Number(source.usedThisMonth) || 0) : 0;
  const unlocked = Array.isArray(source.unlockedLessonIds)
    ? source.unlockedLessonIds.filter((id) => typeof id === 'string').slice(0, MAX_UNLOCKED)
    : [];

  return {
    planId: effectivePlan.id,
    planName: effectivePlan.name,
    scope: effectivePlan.scope,
    monthlyLessonLimit: effectivePlan.monthlyLessonLimit,
    // Set only when nothing is running: drives the "renew" copy.
    expiredPlanId: headline ? null : (lapsedLatest ? lapsedLatest.planId : null),
    active: effectivePlan.id !== 'free' || false,
    validFrom: headline ? headline.validFrom : null,
    validUntil: headline ? headline.validUntil : null,
    daysRemaining: headline ? Math.max(0, Math.ceil((headline.validUntil - now) / 86_400_000)) : 0,
    periodKey: period,
    usedThisMonth,
    unlockedLessonIds: unlocked,
    usedThisMonthRatio: effectivePlan.monthlyLessonLimit
      ? Math.min(1, usedThisMonth / effectivePlan.monthlyLessonLimit)
      : 0,
    // Headline scope. Lapsed passes copy nothing, so a stale subject cannot
    // justify access.
    scopeSubject: headline ? headline.subject : '',
    scopeProgramme: headline ? headline.programme : '',
    scopeSemester: headline ? headline.semester : '',
    scopeBranch: headline ? headline.branch : '',
    // Every running pass. Access is granted by any one of them.
    passes: active.map(pass => ({
      planId: pass.planId,
      planName: getPlan(pass.planId).name,
      subject: pass.subject,
      programme: pass.programme,
      semester: pass.semester,
      branch: pass.branch,
      validUntil: pass.validUntil,
      daysRemaining: Math.max(0, Math.ceil((pass.validUntil - now) / 86_400_000)),
    })),
    updatedAt: toMillis(source.updatedAt),
  };
}

function text(value, max) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length <= max) return clean;
  // Cut at a word boundary with an ellipsis; a hard slice left fragments such
  // as "Focus here on how the situ" on the catalogue cards.
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// ── access decisions ─────────────────────────────────────────────────────────

const LESSON_SCOPE_FIELDS = ['subject', 'program', 'module'];

/** Normalise a catalogue entry to the fields an access decision needs. */
function lessonScope(lesson) {
  const source = lesson && typeof lesson === 'object' ? lesson : {};
  return {
    id: text(source.id, 128),
    slug: text(source.slug, 160),
    subject: text(source.subject, 180).toLowerCase(),
    programme: (text(source.program, 120) || text(source.programme, 120)).toLowerCase(),
    branch: text(source.branch, 20).toUpperCase(),
    // Derive the semester from the module name when it is not stored
    // explicitly, using the same parser as toCatalogEntry, so the access
    // decision and the published entry can never disagree about it.
    // An explicit empty semester means "no semester" (placement aptitude). It
    // must not be read back from the module label, where "Module 1" would
    // otherwise file the lesson under semester 1.
    semester: (source.semester === '' ? '' : (text(source.semester, 40) || semesterFrom(source.module, source.moduleName))).toLowerCase(),
    module: text(source.module, 180).toLowerCase(),
    published: source.status === 'published',
    freePreview: Boolean(source.freePreview),
    title: text(source.topic, 180) || text(source.title, 180),
  };
}

/**
 * Does this account cover this lesson's scope?
 * Returns the matching plan id, or null when the scope does not cover it.
 */
/**
 * Does this account cover this lesson's scope?
 * Returns the matching plan id, or null when the scope does not cover it.
 *
 * The decision switches on the plan's `scope`, not on its id: ids
 * (`subject_pass`, `semester`, `annual`) and scopes (`subject`, `programme`,
 * `all`) are deliberately different vocabularies — one is a product name, the
 * other is an access rule — and mixing them up is exactly how a ₹199 pass
 * silently becomes an all-access subscription.
 */
function planCoversLesson(account, lesson) {
  const passes = account && Array.isArray(account.passes) ? account.passes : [];
  for (const pass of passes) {
    const covering = passCovers(pass, lesson);
    if (covering) return covering;
  }
  return null;
}

/**
 * Does one pass cover this lesson? The scope vocabulary is fixed:
 *  - `subject` passes name a subject,
 *  - `programme` passes name a programme (and optionally a semester/branch),
 *  - `all` passes cover everything.
 */
function passCovers(pass, lesson) {
  const plan = getPlan(pass.planId);
  if (!plan || !isPaidPlan(plan.id)) return null;

  if (plan.scope === 'all') return plan.id;

  if (plan.scope === 'subject') {
    const target = text(pass.subject, 180).toLowerCase();
    if (!target) return null;
    return target === lesson.subject ? plan.id : null;
  }

  if (plan.scope === 'programme') {
    const programme = text(pass.programme, 120).toLowerCase();
    if (!programme) return null;
    if (programme !== lesson.programme) return null;
    // A semester pass is scoped to one semester when the purchase recorded one.
    const semester = text(pass.semester, 40).toLowerCase();
    // Only enforce when the lesson actually declares a semester. A catalogue
    // entry with no semester metadata must not become silently unopenable for
    // someone who paid for its programme.
    if (semester && lesson.semester && semester !== lesson.semester) return null;
    // A branch-scoped engineering pass covers only that branch. Passes bought
    // before branches existed have no branch and keep covering all of them.
    const branch = text(pass.branch, 20).toUpperCase();
    if (branch && lesson.branch && branch !== lesson.branch) return null;
    return plan.id;
  }

  return null;
}

/**
 * The single access decision. Callers must use this rather than re-implementing
 * the rules, so the preview, the paywall copy and the enforcement never drift.
 *
 * @returns {{allowed:boolean, reason:string, viaPlan:string|null, willConsume:boolean}}
 */
function decideLessonAccess(account, rawLesson, now = Date.now()) {
  const lesson = lessonScope(rawLesson);
  const resolved = account && typeof account === 'object' && 'planId' in account
    ? account
    : resolveAccount(account, now);

  if (!lesson.published) {
    return { allowed: false, reason: 'not_published', viaPlan: null, willConsume: false };
  }

  // A paid plan in scope always wins.
  const scopePlan = planCoversLesson(resolved, lesson);
  if (scopePlan) {
    return { allowed: true, reason: 'plan_scope', viaPlan: scopePlan, willConsume: false };
  }

  if (isPaidPlan(resolved.planId)) {
    return { allowed: false, reason: 'out_of_scope', viaPlan: null, willConsume: false };
  }

  // Free tier from here down. Re-opening an unlocked lesson is always allowed
  // and never consumes a second allowance.
  if (lesson.id && resolved.unlockedLessonIds.includes(lesson.id)) {
    return { allowed: true, reason: 'already_unlocked', viaPlan: 'free', willConsume: false };
  }

  // Owner/demo accounts on UNLIMITED_FREE_EMAILS bypass the monthly cap
  // entirely (usage keeps being recorded, it just never blocks).
  const limit = resolved.unlimitedFree
    ? Number.POSITIVE_INFINITY
    : (resolved.monthlyLessonLimit ?? PLANS.free.monthlyLessonLimit);
  if (resolved.usedThisMonth >= limit) {
    return { allowed: false, reason: 'free_limit_reached', viaPlan: null, willConsume: false };
  }

  return { allowed: true, reason: 'free_allowance', viaPlan: 'free', willConsume: true };
}

/**
 * Apply the consumption decided above. Pure: returns the entitlement fields to
 * write, or null when nothing should change. Idempotent — calling it twice with
 * the same decision consumes once.
 */
function applyConsumption(account, lesson, decision, now = Date.now()) {
  if (!decision || !decision.willConsume) return null;
  const resolved = account && 'planId' in account ? account : resolveAccount(account, now);
  const lessonId = lessonScope(lesson).id;
  if (!lessonId) return null;
  if (resolved.unlockedLessonIds.includes(lessonId)) return null;

  const period = periodKey(now);
  const samePeriod = resolved.periodKey === period;
  const usedThisMonth = (samePeriod ? resolved.usedThisMonth : 0) + 1;

  return {
    periodKey: period,
    usedThisMonth,
    unlockedLessonIds: [...resolved.unlockedLessonIds, lessonId].slice(-MAX_UNLOCKED),
    updatedAt: new Date(now),
  };
}

// ── catalogue snapshots ──────────────────────────────────────────────────────

function slugify(value, max = 80) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/**
 * URL slug for a lesson. Deterministic so a re-publish updates the same page
 * instead of creating a duplicate at a new URL and losing the search ranking.
 *
 * This is the BASE slug and it is not unique on its own: `topic` is a module
 * level label, so every subtopic of one module produces the same base. Every
 * writer must pass it through `planCatalogSlugs` (bulk) or `allocateCatalogSlug`
 * (one lesson) before storing it.
 */
function lessonSlug({ program, subject, topic }) {
  const parts = [program, subject, topic].map((part) => slugify(part, 60)).filter(Boolean);
  return parts.join('-').slice(0, 160) || 'lesson';
}

const SLUG_MAX_LENGTH = 160;
const SLUG_SUFFIX_LENGTH = 6;

/**
 * Stable 6-character suffix derived from the lesson id. Deterministic, so the
 * same lesson always gets the same slug: repair, re-seed and re-publish cannot
 * disagree, and a URL never moves once published.
 */
function catalogSlugSuffix(lessonId) {
  return crypto.createHash('sha1').update(String(lessonId ?? '')).digest('hex').slice(0, SLUG_SUFFIX_LENGTH);
}

/** `base-<hash>` inside the 160-character cap, trimming the base, never the suffix. */
function suffixedCatalogSlug(baseSlug, lessonId) {
  const suffix = `-${catalogSlugSuffix(lessonId)}`;
  const base = String(baseSlug || 'lesson')
    .slice(0, SLUG_MAX_LENGTH - suffix.length)
    .replace(/-+$/, '');
  return `${base || 'lesson'}${suffix}`;
}

/**
 * One unique slug per lesson, for a whole batch at once.
 *
 * Within a group that shares a base slug, the lesson with the lowest id keeps
 * the bare slug and every other lesson gets the stable hash suffix. The rule is
 * pure and order-independent, so the seed tool, `publishLessonToCatalog` and
 * `tools/repair-catalog-slugs.js` all produce the same answer — and running the
 * repair twice writes nothing the second time.
 */
function planCatalogSlugs(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const base = String(entry?.slug || 'lesson');
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(entry);
  }
  const plan = new Map();
  for (const [base, members] of groups) {
    const ordered = [...members].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    ordered.forEach((entry, index) => {
      plan.set(String(entry.id), index === 0 ? base : suffixedCatalogSlug(base, entry.id));
    });
  }
  return plan;
}

/**
 * One slug for one lesson, given the base and the slugs already published.
 * Keeps the bare slug when it is free (or already this lesson's) and falls back
 * to the hash suffix otherwise, extending the suffix length on the rare clash.
 */
function allocateCatalogSlug(baseSlug, lessonId, taken = {}) {
  const owner = taken[baseSlug];
  if (!owner || String(owner) === String(lessonId)) return baseSlug;
  for (let length = SLUG_SUFFIX_LENGTH; length <= 16; length += 2) {
    const digest = crypto.createHash('sha1').update(String(lessonId ?? '')).digest('hex').slice(0, length);
    const candidate = `${String(baseSlug).slice(0, SLUG_MAX_LENGTH - digest.length - 1).replace(/-+$/, '')}-${digest}`;
    const holder = taken[candidate];
    if (!holder || String(holder) === String(lessonId)) return candidate;
  }
  throw new Error('Could not allocate a unique lesson slug');
}

/**
 * Validate the internal lesson before it may become a public catalogue entry.
 * Throws with a message a content reviewer can act on.
 */
/**
 * Should publishing demand a recorded second-reviewer approval?
 * The B2C owner runs a small team, so the gate is a setting
 * (`internalSettings/publishGate.requireReview`, default off) rather than a
 * hardcoded rule: B2C lessons ship on the owner's judgment, while B2I can
 * re-enable the strict two-person gate without a redeploy. The content
 * checks below are NOT optional in either mode.
 */
function publishRequiresReview(gate) {
  return Boolean(gate && typeof gate === 'object' && gate.requireReview === true);
}

function assertPublishable(lesson, { requireReview = false } = {}) {
  const source = lesson && typeof lesson === 'object' ? lesson : {};
  const problems = [];
  if (!text(source.topic, 180)) problems.push('a topic is required');
  if (!text(source.subject, 180)) problems.push('a subject is required (it drives search and Subject Pass scope)');
  if (!text(source.program, 120)) problems.push('a programme is required');
  if (!Array.isArray(source.slides) || source.slides.length !== 7) {
    problems.push('exactly seven approved scenes are required');
  } else {
    for (const scene of source.slides) {
      if (!text(scene?.title, 140)) problems.push(`scene "${scene?.kind}" has no title`);
      if (!text(scene?.narration, 1200) && !text(scene?.body, 850)) {
        problems.push(`scene "${scene?.kind}" has no narration or body`);
      }
    }
  }
  if (requireReview && source.status !== 'approved') {
    problems.push('the draft must be internally approved by a different reviewer first');
  }
  if (problems.length) {
    throw new Error(`This lesson cannot be published yet: ${problems.join('; ')}.`);
  }
  return source;
}

/**
 * Build the immutable public snapshot. Only whitelisted fields cross the
 * boundary: internal review metadata, author email and reviewer identity stay
 * private. The deck itself is NOT stored here — it is served by the callable
 * after an access check, so the public collection is safe to read anonymously.
 */
function toCatalogEntry(lesson, { now = Date.now(), version = 1, requireReview = false } = {}) {
  const source = assertPublishable(lesson, { requireReview });
  const scenes = source.slides.map((scene) => ({
    kind: text(scene.kind, 24),
    kicker: text(scene.kicker, 64),
    title: text(scene.title, 140),
    body: text(scene.body, 900),
    narration: text(scene.narration, 1200),
    steps: Array.isArray(scene.steps) ? scene.steps.map((step) => text(step, 180)).filter(Boolean).slice(0, 5) : [],
    ...(scene.animation && typeof scene.animation === 'object'
      ? { animation: normalizeDiagramSpec(scene.animation) }
      : {}),
  }));

  const durationSeconds = scenes.reduce(
    (total, scene) => total + (scene.animation?.durationSeconds || 6),
    0,
  );

  return {
    id: text(source.id, 128),
    slug: lessonSlug({ program: source.program, subject: source.subject, topic: source.topic }),
    program: text(source.program, 120),
    branch: text(source.branch, 140),
    subject: text(source.subject, 180),
    module: text(source.module, 180),
    // Explicitly no semester (placement aptitude): see the note in the lesson view.
    semester: source.semester === '' ? '' : semesterFrom(source.module, source.semester),
    topic: text(source.topic, 180),
    summary: buildSummary(scenes),
    sceneCount: scenes.length,
    durationSeconds,
    durationLabel: formatDuration(durationSeconds),
    freePreview: true,
    // Three scenes are public: the idea, the formula and the memory cue.
    previewSceneKinds: ['intro', 'concept', 'trick'],
    scenes,
    version,
    status: 'published',
    publishedAt: new Date(now),
    updatedAt: new Date(now),
  };
}

/**
 * Validate the lead-capture profile a student submits at sign-up (mobile,
 * college, branch, semester). Pure so tests pin the rules; the callable uses
 * this before writing learnerProfiles.
 */
function normalizeLearnerProfile(input) {
  const digits = String(input?.phone || '').replace(/\D/g, '');
  const phone = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  if (!/^[6-9]\d{9}$/.test(phone)) {
    throw new Error('Enter a valid 10-digit Indian mobile number.');
  }
  // Programme is optional: Google sign-ins and pre-existing accounts have no
  // programme, and an account must never be blocked over scoping metadata.
  // A PRESENT but unknown programme is rejected (typo protection).
  const programme = text(input?.programme, 40);
  if (programme && !LEARNER_PROGRAMMES.includes(programme)) {
    throw new Error('Choose a programme from the list (e.g. B.E. / B.Tech).');
  }
  // Engineering is one programme with two degrees: B.E. and B.Tech. The degree is
  // kept separately; the programme stays the catalogue value 'B.E. / B.Tech'.
  const degree = text(input?.degree, 10);
  if (degree && !ENGINEERING_DEGREES.includes(degree)) throw new Error('Choose B.E. or B.Tech.');
  const name = text(input?.name, 80);
  if (!name || name.length < 2) throw new Error('Name is required.');
  const college = text(input?.college, 140);
  if (!college || college.length < 3) throw new Error('College name is required.');
  const branch = text(input?.branch, 80);
  if (!branch || branch.length < 2) throw new Error('Branch is required.');
  const semester = Number(input?.semester);
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) {
    throw new Error('Semester must be a number from 1 to 8.');
  }
  return { phone: `+91${phone}`, name, programme, degree, college, branch, semester };
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

/** Chart values keep decimals (elasticity 0.75, ₹ lakhs) but stay finite and bounded. */
function clampDecimal(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(-1e9, Math.min(1e9, Math.round(number * 10_000) / 10_000));
}

/**
 * The diagram spec a scene carries: visual type, labels and the lesson's own
 * chart data. Used both when publishing the full deck and when building the
 * public teaser, so the free preview draws the same picture as the paid lesson.
 */
function normalizeDiagramSpec(animation) {
  return {
    visualType: text(animation.visualType, 32),
    visualLabels: Array.isArray(animation.visualLabels)
      ? animation.visualLabels.map((label) => text(label, 54)).filter(Boolean).slice(0, 4)
      : [],
    durationSeconds: clampNumber(animation.durationSeconds, 4, 9, 6),
    ...(Array.isArray(animation.visualValues)
      ? { visualValues: animation.visualValues.slice(0, 8).map((value) => clampDecimal(value)) }
      : {}),
    ...(Array.isArray(animation.series)
      ? {
          series: animation.series.slice(0, 3).map((line) => ({
            label: text(line?.label, 40),
            points: Array.isArray(line?.points)
              ? line.points.slice(0, 24).map((point) => [clampDecimal(point?.[0]), clampDecimal(point?.[1])])
              : [],
          })),
        }
      : {}),
    ...(animation.marker && typeof animation.marker === 'object'
      ? { marker: { x: clampDecimal(animation.marker.x), label: text(animation.marker.label, 40) } }
      : {}),
    ...(animation.shift === true ? { shift: true } : {}),
    ...(typeof animation.xLabel === 'string' && animation.xLabel.trim() ? { xLabel: text(animation.xLabel, 40) } : {}),
    ...(typeof animation.yLabel === 'string' && animation.yLabel.trim() ? { yLabel: text(animation.yLabel, 40) } : {}),
  };
}

/** "Module 3 · Trees and graphs" → "3"; "Sem 4" → "4"; otherwise ''. */
function semesterFrom(...values) {
  for (const value of values) {
    const match = String(value ?? '').match(/(?:sem(?:ester)?|module|unit)\s*[-\u2013:.]?\s*(\d{1,2})/i);
    if (match) return match[1];
  }
  return '';
}

function buildSummary(scenes) {
  const concept = scenes.find((scene) => scene.kind === 'concept') || scenes[0];
  const body = text(concept?.body, 220);
  if (body) return body;
  return text(concept?.title, 220);
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 1) return `${rest}s`;
  return `${minutes}m ${pad(rest)}s`;
}

/**
 * Strip the deck from a catalogue document so it can be served anonymously.
 * The public page gets teaser scenes and metadata only.
 */
/**
 * Public lesson view. The teaser scenes (previewScenes) are NOT included by
 * default: the catalogue list is public and used to hand every visitor the first
 * slides of every lesson. Callers that need one lesson's teaser (getLessonPreview,
 * the paywall response) pass { includePreviews: true }.
 */
function publicCatalogView(entry, options = {}) {
  const view = publicCatalogViewFull(entry);
  if (!options.includePreviews) delete view.previewScenes;
  return view;
}

function publicCatalogViewFull(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const scenes = Array.isArray(source.scenes) ? source.scenes : [];
  const previewKinds = Array.isArray(source.previewSceneKinds) ? source.previewSceneKinds : ['intro', 'concept', 'trick'];
  return {
    id: text(source.id, 128),
    slug: text(source.slug, 160),
    program: text(source.program, 120),
    branch: text(source.branch, 140),
    subject: text(source.subject, 180),
    module: text(source.module, 180),
    semester: text(source.semester, 40),
    topic: text(source.topic, 180),
    summary: text(source.summary, 240),
    durationSeconds: Number(source.durationSeconds) || 0,
    durationLabel: text(source.durationLabel, 24),
    freePreview: source.freePreview !== false,
    sceneCount: scenes.length,
    // The drill-down lists these as subtopics (owner request): the scene titles
    // of the lesson. Titles only — scene bodies stay behind getLesson's access
    // check. Derived from the stored deck, so existing catalogue entries need
    // no backfill. Empty for lessons without scenes.
    subtopics: scenes.map((scene) => text(scene.title, 140)).filter(Boolean).slice(0, 7),
    // Shown on the catalogue card so a learner can tell two lessons apart before
    // opening either. Stored on the catalogue entry at publish time; 0 means the
    // practice set has not been written yet, and the card then says nothing.
    practiceCount: Math.max(0, Number(source.practiceCount) || 0),
    version: Number(source.version) || 1,
    previewScenes: scenes
      .filter((scene) => previewKinds.includes(scene.kind))
      .map((scene) => ({
        kind: text(scene.kind, 24),
        kicker: text(scene.kicker, 64),
        title: text(scene.title, 140),
        body: text(scene.body, 900),
        steps: Array.isArray(scene.steps) ? scene.steps.slice(0, 5) : [],
        // The teaser has to look like the product: carry the diagram spec so
        // the canvas draws this lesson's real visual instead of an empty field.
        ...(scene.animation && typeof scene.animation === 'object'
          ? { animation: normalizeDiagramSpec(scene.animation) }
          : {}),
      })),
  };
}

// ── payments ─────────────────────────────────────────────────────────────────

/**
 * Razorpay signs the raw webhook body with HMAC-SHA256 using the webhook secret.
 * The comparison is timing-safe so a valid signature cannot be discovered byte
 * by byte from response timing.
 */
function verifyRazorpaySignature(rawBody, signature, secret) {
  if (typeof rawBody !== 'string' || !rawBody) return false;
  if (typeof signature !== 'string' || !signature) return false;
  if (typeof secret !== 'string' || !secret) return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

/**
 * The plan a webhook should activate, derived from the order notes we created.
 * Never from anything the payer can set after the fact.
 */
function planFromPayment(payment, { now = Date.now() } = {}) {
  const source = payment && typeof payment === 'object' ? payment : {};
  const amount = Number(source.amount);
  const plan = planForPricePaise(amount);
  if (!plan) {
    return { ok: false, error: `No plan matches the paid amount ${amount}.` };
  }
  const uid = text(source.uid, 128);
  if (!uid) return { ok: false, error: 'The payment does not identify a learner.' };

  return {
    ok: true,
    planId: plan.id,
    uid,
    subject: text(source.subject, 180),
    programme: text(source.programme, 120),
    semester: text(source.semester, 40),
    branch: text(source.branch, 20),
    validFrom: new Date(now),
    validUntil: new Date(addDays(now, plan.durationDays)),
    amountPaise: amount,
    paymentId: text(source.paymentId, 128),
    orderId: text(source.orderId, 128),
  };
}

/**
 * A paid scope must name its target, otherwise a Subject Pass would silently
 * behave like an Annual plan.
 */
function assertScopeForPlan(planId, { subject, programme, semester } = {}) {
  if (planId === 'subject' && !text(subject, 180)) {
    throw new Error('A Subject Pass needs the subject it unlocks.');
  }
  if (planId === 'programme' && !text(programme, 120)) {
    throw new Error('A Semester pass needs the programme it unlocks.');
  }
  if (planId === 'programme' && semester !== undefined && text(semester, 40) && !/^\d{1,2}$/.test(text(semester, 40))) {
    throw new Error('Semester must be a number like 3.');
  }
  return true;
}

// ── access codes (launch-day manual sales, college ambassadors) ──────────────

/**
 * Codes are stored hashed. The plaintext is shown once to whoever generates it
 * and is never recoverable from the database.
 */
function hashAccessCode(code) {
  return crypto.createHash('sha256').update(String(code ?? '').trim().toUpperCase(), 'utf8').digest('hex');
}

function formatAccessCode(prefix = 'VRIDDHI') {
  // Crockford-ish alphabet: no I, L, O, 0, 1 so a code read off a WhatsApp
  // message cannot be mistyped.
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  const body = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
  return `${prefix}-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

function assertAccessCodeShape(code) {
  const value = text(code, 40).toUpperCase();
  if (!/^[A-Z0-9]{2,12}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value)) {
    throw new Error('That access code does not look right. Check the format: VRIDDHI-XXXX-XXXX.');
  }
  return value;
}

/**
 * A learner's rating and suggestion after a lesson. The rating must be a whole
 * number from 1 to 5; the suggestion is optional and capped, so nothing long or
 * malformed reaches the sheet.
 */
function validateLessonFeedback(data) {
  const source = data && typeof data === 'object' ? data : {};
  const lessonId = text(source.lessonId, 160);
  if (!lessonId) throw new Error('Choose the lesson you are rating.');
  const rating = Number(source.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new Error('Choose a rating from 1 to 5 stars.');
  }
  const suggestion = text(source.suggestion, 500);
  return { lessonId, rating, suggestion };
}

module.exports = {
  normalizePlanName,
  LESSON_SCOPE_FIELDS,
  validateLessonFeedback,
  normalizeBranch,
  ENGINEERING_BRANCHES,
  normalizeSubjectList,
  passesForOrder,
  mergePasses,
  allPasses,
  MAX_SUBJECTS_PER_ORDER,
  MAX_UNLOCKED,
  PAID_PLAN_IDS,
  PLANS,
  addDays,
  applyConsumption,
  assertAccessCodeShape,
  assertPublishable,
  assertScopeForPlan,
  buildSummary,
  decideLessonAccess,
  formatAccessCode,
  formatDuration,
  getPlan,
  hashAccessCode,
  isPaidPlan,
  lessonScope,
  lessonSlug,
  planCatalogSlugs,
  allocateCatalogSlug,
  suffixedCatalogSlug,
  catalogSlugSuffix,
  normalizeLearnerProfile,
  periodKey,
  planCoversLesson,
  planForPricePaise,
  planFromPayment,
  planPricePaise,
  publishRequiresReview,
  publicCatalogView,
  resolveAccount,
  semesterFrom,
  slugify,
  toCatalogEntry,
  toMillis,
  verifyRazorpaySignature,
  validatePlanOverrides,
  applyPlanOverrides,
  PLAN_OVERRIDE_LIMITS,
  isUnlimitedFreeEmail,
  UNLIMITED_FREE_EMAILS,
  MAX_PASSES,
  MAX_ACTIVE_PASSES,
  activePassCount,
  assertPassCapacity,
  removePassesForOrder,
  LEARNER_PROGRAMMES,
  ENGINEERING_DEGREES,
};
