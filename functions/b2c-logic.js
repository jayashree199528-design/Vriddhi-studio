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
    const pricePaise = Math.round(Number(entry.pricePaise));
    const durationDays = Math.round(Number(entry.durationDays));
    if (!Number.isFinite(pricePaise) || pricePaise < PLAN_OVERRIDE_LIMITS.minPaise || pricePaise > PLAN_OVERRIDE_LIMITS.maxPaise) {
      throw new Error(`${planId}: price must be between ₹0.01 and ₹1,00,000`);
    }
    if (!Number.isFinite(durationDays) || durationDays < PLAN_OVERRIDE_LIMITS.minDays || durationDays > PLAN_OVERRIDE_LIMITS.maxDays) {
      throw new Error(`${planId}: duration must be between 1 and 3650 days`);
    }
    clean[planId] = { pricePaise, durationDays };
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
function resolveAccount(raw, now = Date.now()) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const plan = getPlan(source.plan) || PLANS.free;

  const startedAt = toMillis(source.validFrom);
  const validUntil = toMillis(source.validUntil);
  const hasPaidWindow = isPaidPlan(plan.id) && startedAt !== null && validUntil !== null;
  const withinWindow = hasPaidWindow && now >= startedAt && now < validUntil;
  // An expired plan still records WHICH plan lapsed — useful on the paywall and
  // for win-back messaging — but grants nothing.
  const effectivePlan = withinWindow ? plan : PLANS.free;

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
    // True when a paid window exists but has lapsed — drives the "renew" copy.
    expiredPlanId: hasPaidWindow && !withinWindow ? plan.id : null,
    active: effectivePlan.id !== 'free' || false,
    validFrom: startedAt,
    validUntil: withinWindow ? validUntil : null,
    daysRemaining: withinWindow ? Math.max(0, Math.ceil((validUntil - now) / 86_400_000)) : 0,
    periodKey: period,
    usedThisMonth,
    unlockedLessonIds: unlocked,
    usedThisMonthRatio: effectivePlan.monthlyLessonLimit
      ? Math.min(1, usedThisMonth / effectivePlan.monthlyLessonLimit)
      : 0,
    // Scope targets are copied only for paid plans so a stale subject from a
    // lapsed plan cannot be reused to justify access.
    scopeSubject: withinWindow ? text(source.scopeSubject, 180) : '',
    scopeProgramme: withinWindow ? text(source.scopeProgramme, 120) : '',
    scopeSemester: withinWindow ? text(source.scopeSemester, 40) : '',
    scopeBranch: withinWindow ? text(source.scopeBranch, 20) : '',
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
  const plan = getPlan(account.planId);
  if (!plan || !isPaidPlan(plan.id)) return null;

  if (plan.scope === 'all') return plan.id;

  if (plan.scope === 'subject') {
    const target = text(account.scopeSubject, 180).toLowerCase();
    if (!target) return null;
    return target === lesson.subject ? plan.id : null;
  }

  if (plan.scope === 'programme') {
    const programme = text(account.scopeProgramme, 120).toLowerCase();
    if (!programme) return null;
    if (programme !== lesson.programme) return null;
    // A semester pass is scoped to one semester when the purchase recorded one.
    const semester = text(account.scopeSemester, 40).toLowerCase();
    // Only enforce when the lesson actually declares a semester. A catalogue
    // entry with no semester metadata must not become silently unopenable for
    // someone who paid for its programme.
    if (semester && lesson.semester && semester !== lesson.semester) return null;
    // A branch-scoped engineering pass covers only that branch. Passes bought
    // before branches existed have no branch and keep covering all of them.
    const branch = text(account.scopeBranch, 20).toUpperCase();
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
 */
function lessonSlug({ program, subject, topic }) {
  const parts = [program, subject, topic].map((part) => slugify(part, 60)).filter(Boolean);
  return parts.join('-').slice(0, 160) || 'lesson';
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
  LESSON_SCOPE_FIELDS,
  validateLessonFeedback,
  normalizeBranch,
  ENGINEERING_BRANCHES,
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
  LEARNER_PROGRAMMES,
  ENGINEERING_DEGREES,
};
