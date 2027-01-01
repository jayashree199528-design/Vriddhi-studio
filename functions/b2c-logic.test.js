// functions/b2c-logic.test.js
// Run: npm --prefix functions test
//
// These tests guard the paid-access boundary. Every case here is one a learner
// or a refund-seeker could hit in production, so they assert rejections as
// carefully as they assert grants.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  PLANS,
  UNLIMITED_FREE_EMAILS,
  isUnlimitedFreeEmail,
  addDays,
  applyConsumption,
  assertAccessCodeShape,
  assertPublishable,
  assertScopeForPlan,
  decideLessonAccess,
  formatAccessCode,
  formatDuration,
  hashAccessCode,
  lessonSlug,
  normalizeLearnerProfile,
  periodKey,
  planForPricePaise,
  planFromPayment,
  planPricePaise,
  publicCatalogView,
  resolveAccount,
  semesterFrom,
  slugify,
  toCatalogEntry,
  verifyRazorpaySignature,
  normalizeBranch,
  normalizeSubjectList,
  passesForOrder,
  mergePasses,
  MAX_SUBJECTS_PER_ORDER,
} = require('./b2c-logic');

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 0, 15); // 2027-01-15, the month after launch

function lesson(overrides = {}) {
  return {
    id: 'lesson-1',
    subject: 'Microeconomics',
    program: 'B.Com',
    module: 'Module 2 · Demand',
    topic: 'Price elasticity of demand',
    status: 'published',
    ...overrides,
  };
}

function paidAccount(planId, overrides = {}) {
  return resolveAccount(
    {
      plan: planId,
      validFrom: new Date(NOW - DAY),
      validUntil: new Date(NOW + 30 * DAY),
      periodKey: periodKey(NOW),
      usedThisMonth: 0,
      unlockedLessonIds: [],
      ...overrides,
    },
    NOW,
  );
}

// ── plans ───────────────────────────────────────────────────────────────────

test('plan prices are integers in paise and match the published INR prices', () => {
  assert.equal(planPricePaise('subject_pass'), 19_900); // ₹199
  assert.equal(planPricePaise('semester'), 49_900); // ₹499
  assert.equal(planPricePaise('annual'), 89_900); // ₹899
  assert.equal(PLANS.free.pricePaise, 0);
  for (const plan of Object.values(PLANS)) {
    assert.ok(Number.isInteger(plan.pricePaise), `${plan.id} price must be an integer`);
  }
});

test('the free plan cannot be purchased', () => {
  assert.throws(() => planPricePaise('free'), /cannot be purchased/);
});

test('unknown plans are rejected rather than defaulting to free or annual', () => {
  assert.throws(() => planPricePaise('lifetime'), /Unknown plan/);
  assert.equal(planForPricePaise(12_345), null);
});

test('reverse lookup maps a webhook amount back to exactly one plan', () => {
  assert.equal(planForPricePaise(19_900).id, 'subject_pass');
  assert.equal(planForPricePaise(49_900).id, 'semester');
  assert.equal(planForPricePaise(89_900).id, 'annual');
  assert.equal(planForPricePaise(0), null);
  assert.equal(planForPricePaise('19900'), null, 'strings are not silently coerced');
});

// ── account resolution ──────────────────────────────────────────────────────

test('a missing or corrupt entitlement degrades to free, never to paid', () => {
  for (const raw of [null, undefined, {}, 'garbage', [], { plan: 'annual' }]) {
    const account = resolveAccount(raw, NOW);
    assert.equal(account.planId, 'free', `raw=${JSON.stringify(raw)} must resolve to free`);
  }
});

test('a paid plan only counts inside its validity window', () => {
  const future = resolveAccount(
    { plan: 'annual', validFrom: new Date(NOW + 5 * DAY), validUntil: new Date(NOW + 100 * DAY) },
    NOW,
  );
  assert.equal(future.planId, 'free', 'a plan that has not started yet must not grant access');

  const expired = resolveAccount(
    { plan: 'annual', validFrom: new Date(NOW - 400 * DAY), validUntil: new Date(NOW - DAY) },
    NOW,
  );
  assert.equal(expired.planId, 'free');
  assert.equal(expired.expiredPlanId, 'annual', 'the lapsed plan is remembered for renew copy');
  assert.equal(expired.validUntil, null);
});

test('the window is half-open: valid at validFrom, not valid at validUntil', () => {
  const start = NOW;
  const end = NOW + 30 * DAY;
  const raw = { plan: 'annual', validFrom: new Date(start), validUntil: new Date(end) };
  assert.equal(resolveAccount(raw, start).planId, 'annual', 'valid exactly at the start');
  assert.equal(resolveAccount(raw, end).planId, 'free', 'invalid exactly at expiry');
});

test('days remaining is rounded up so the last day still says 1 day', () => {
  const account = resolveAccount(
    { plan: 'annual', validFrom: new Date(NOW - DAY), validUntil: new Date(NOW + 1.2 * DAY) },
    NOW,
  );
  assert.equal(account.daysRemaining, 2);
});

test('a lapsed plan cannot smuggle its scope into a free session', () => {
  const expired = resolveAccount(
    {
      plan: 'subject_pass',
      validFrom: new Date(NOW - 200 * DAY),
      validUntil: new Date(NOW - 100 * DAY),
      scopeSubject: 'Microeconomics',
    },
    NOW,
  );
  assert.equal(expired.scopeSubject, '', 'stale scope must be dropped when the plan lapses');
});

test('the monthly counter resets in a new calendar month', () => {
  const lastMonth = resolveAccount(
    { plan: 'free', periodKey: '2026-12', usedThisMonth: 3, unlockedLessonIds: ['a'] },
    NOW,
  );
  assert.equal(lastMonth.usedThisMonth, 0, 'a new month restores the free allowance');
  assert.deepEqual(lastMonth.unlockedLessonIds, ['a'], 'previously opened lessons stay open');
});

test('unlocked lesson ids are de-duplicated by shape and capped', () => {
  const many = Array.from({ length: 900 }, (_, i) => `lesson-${i}`);
  const account = resolveAccount({ plan: 'free', unlockedLessonIds: [...many, 42, null, {}] }, NOW);
  assert.equal(account.unlockedLessonIds.length, 500);
  assert.ok(account.unlockedLessonIds.every((id) => typeof id === 'string'));
});

// ── the access decision ─────────────────────────────────────────────────────

test('free learner: first three distinct lessons open, the fourth is paywalled', () => {
  let account = resolveAccount({ plan: 'free' }, NOW);

  for (const id of ['l1', 'l2', 'l3']) {
    const decision = decideLessonAccess(account, lesson({ id }), NOW);
    assert.equal(decision.allowed, true, `${id} should open on the free allowance`);
    assert.equal(decision.reason, 'free_allowance');
    assert.equal(decision.willConsume, true);
    const patch = applyConsumption(account, lesson({ id }), decision, NOW);
    account = resolveAccount({ plan: 'free', ...patch }, NOW);
  }

  assert.equal(account.usedThisMonth, 3);
  const fourth = decideLessonAccess(account, lesson({ id: 'l4' }), NOW);
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.reason, 'free_limit_reached');
  assert.equal(fourth.willConsume, false);
});

test('re-opening an unlocked lesson never consumes a second allowance', () => {
  const account = resolveAccount(
    { plan: 'free', periodKey: periodKey(NOW), usedThisMonth: 3, unlockedLessonIds: ['l1'] },
    NOW,
  );
  const decision = decideLessonAccess(account, lesson({ id: 'l1' }), NOW);
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, 'already_unlocked');
  assert.equal(decision.willConsume, false);
  assert.equal(applyConsumption(account, lesson({ id: 'l1' }), decision, NOW), null);
});

test('consumption is idempotent: applying the same decision twice uses one credit', () => {
  const account = resolveAccount({ plan: 'free' }, NOW);
  const decision = decideLessonAccess(account, lesson({ id: 'l1' }), NOW);
  const first = applyConsumption(account, lesson({ id: 'l1' }), decision, NOW);
  const second = applyConsumption(resolveAccount({ plan: 'free', ...first }, NOW), lesson({ id: 'l1' }), decision, NOW);
  assert.equal(first.usedThisMonth, 1);
  assert.equal(second, null, 'a retried request must not burn a second credit');
});

test('a Subject Pass opens only its subject', () => {
  const account = paidAccount('subject_pass', { scopeSubject: 'Microeconomics' });
  assert.equal(decideLessonAccess(account, lesson(), NOW).allowed, true);
  assert.equal(decideLessonAccess(account, lesson({ id: 'l2', subject: 'Macroeconomics' }), NOW).allowed, false);
  assert.equal(
    decideLessonAccess(account, lesson({ id: 'l2', subject: 'Macroeconomics' }), NOW).reason,
    'out_of_scope',
  );
});

test('subject matching ignores case and surrounding whitespace but not substance', () => {
  const account = paidAccount('subject_pass', { scopeSubject: ' microeconomics ' });
  assert.equal(decideLessonAccess(account, lesson({ subject: 'MicroEconomics' }), NOW).allowed, true);
  assert.equal(decideLessonAccess(account, lesson({ subject: 'Micro economics' }), NOW).allowed, false);
});

test('a Subject Pass with no recorded subject grants nothing', () => {
  const account = paidAccount('subject_pass', { scopeSubject: '' });
  assert.equal(decideLessonAccess(account, lesson(), NOW).allowed, false);
});

test('a Semester pass opens its programme and respects its semester', () => {
  const account = paidAccount('semester', { scopeProgramme: 'B.Com', scopeSemester: '3' });
  assert.equal(decideLessonAccess(account, lesson({ module: 'Semester 3 · Cost accounting' }), NOW).allowed, true);
  assert.equal(
    decideLessonAccess(account, lesson({ module: 'Semester 4 · Auditing' }), NOW).allowed,
    false,
    'a semester-scoped pass must not open another semester',
  );
  assert.equal(
    decideLessonAccess(account, lesson({ module: 'Advanced topics' }), NOW).allowed,
    true,
    'a lesson with no semester metadata stays open for the programme buyer',
  );
  assert.equal(decideLessonAccess(account, lesson({ program: 'BBA' }), NOW).allowed, false);
});

test('a Semester pass with no semester recorded covers the whole programme', () => {
  const account = paidAccount('semester', { scopeProgramme: 'B.Com', scopeSemester: '' });
  assert.equal(decideLessonAccess(account, lesson({ module: 'Semester 7 · Anything' }), NOW).allowed, true);
});

test('Annual opens everything and never consumes the free allowance', () => {
  const account = paidAccount('annual');
  for (const subject of ['Microeconomics', 'Physics', 'Anything at all']) {
    const decision = decideLessonAccess(account, lesson({ id: subject, subject }), NOW);
    assert.equal(decision.allowed, true);
    assert.equal(decision.willConsume, false);
    assert.equal(decision.viaPlan, 'annual');
  }
});

test('an unpublished lesson is refused even for an Annual subscriber', () => {
  const account = paidAccount('annual');
  const decision = decideLessonAccess(account, lesson({ status: 'draft' }), NOW);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'not_published');
});

test('a paid learner is never silently downgraded to the free allowance', () => {
  const account = paidAccount('subject_pass', { scopeSubject: 'Microeconomics' });
  // Out of scope must be a refusal, not a free-tier fallback that would
  // otherwise let a paid learner read 3 foreign lessons for free.
  const outOfScope = decideLessonAccess(account, lesson({ id: 'x', subject: 'Physics' }), NOW);
  assert.equal(outOfScope.allowed, false);
  assert.equal(outOfScope.reason, 'out_of_scope');
});

// ── slugs & publish gate ────────────────────────────────────────────────────

test('slugify is URL-safe and stable', () => {
  assert.equal(slugify('Price Elasticity of Demand'), 'price-elasticity-of-demand');
  assert.equal(slugify('  C++ & OOP in Part 2!  '), 'c-oop-in-part-2');
  assert.equal(slugify('C++'), 'c', 'symbols alone must not produce an empty segment');
  assert.equal(slugify('₹199 — Costing'), '199-costing');
  assert.equal(slugify(''), '');
});

test('lesson slugs are deterministic so re-publishing keeps the same URL', () => {
  const first = lessonSlug({ program: 'B.Com', subject: 'Microeconomics', topic: 'Price elasticity of demand' });
  const second = lessonSlug({ program: 'B.Com ', subject: 'microeconomics', topic: 'Price   Elasticity of Demand' });
  assert.equal(first, second);
  assert.match(first, /^b-com-microeconomics-price-elasticity-of-demand$/);
});

test('semester is parsed out of free-text module names', () => {
  assert.equal(semesterFrom('Module 3 · Trees'), '3');
  assert.equal(semesterFrom('Semester 4 · Auditing'), '4');
  assert.equal(semesterFrom('Unit 2'), '2');
  assert.equal(semesterFrom('Advanced topics'), '');
  assert.equal(semesterFrom('', 'Sem 5'), '5');
});

test('a lesson with an explicitly empty semester stays unsemestered (placement aptitude)', () => {
  // Aptitude module labels read "Module 1 · …". Without the explicit-empty rule
  // the parser would file them under semester 1. Uses a real generated lesson.
  const fs = require('node:fs');
  const path = require('node:path');
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'content', 'seed', 'apt-2026-lessons.json'), 'utf8'));
  const lesson = seed.lessons[0];
  assert.equal(lesson.semester, '');
  assert.match(lesson.module, /^Module 1 ·/);
  const entry = toCatalogEntry(lesson, { requireReview: false });
  assert.equal(entry.semester, '');
  assert.equal(semesterFrom('Module 1 · Number System'), '1', 'the label parser itself is unchanged');
});

test('duration formatting is human, not raw seconds', () => {
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(252), '4m 12s');
  assert.equal(formatDuration(0), '0s');
});

function approvedLesson(overrides = {}) {
  const scenes = ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap'].map((kind) => ({
    kind,
    kicker: kind.toUpperCase(),
    title: `${kind} title`,
    body: `${kind} body`,
    narration: `${kind} narration`,
    steps: kind === 'steps' ? ['one', 'two'] : [],
    animation: { visualType: 'flow', visualLabels: ['a', 'b'], durationSeconds: 6 },
  }));
  return { id: 'lesson-1', program: 'B.Com', subject: 'Microeconomics', module: 'Module 2', topic: 'Elasticity', status: 'approved', slides: scenes, ...overrides };
}

test('an unapproved lesson cannot be published while the strict gate is on', () => {
  assert.throws(
    () => assertPublishable(approvedLesson({ status: 'in_review' }), { requireReview: true }),
    /approved by a different reviewer/,
  );
});

test('the publish gate defaults to off: a complete draft ships on the owner judgment', () => {
  const draft = approvedLesson({ status: 'draft' });
  assert.doesNotThrow(() => assertPublishable(draft), 'the default (B2C) gate must not demand approval');
  assert.doesNotThrow(() => assertPublishable(draft, { requireReview: false }));
  assert.doesNotThrow(() => toCatalogEntry(draft, { now: NOW }), 'toCatalogEntry inherits the default-off gate');
  assert.equal(entryStatusFor(draft), 'published');
});

function entryStatusFor(lesson) {
  return toCatalogEntry(lesson, { now: NOW }).status;
}

test('a lesson without a subject is refused because search and scope depend on it', () => {
  assert.throws(() => assertPublishable(approvedLesson({ subject: '' })), /subject is required/);
});

test('a lesson without exactly seven scenes is refused', () => {
  assert.throws(() => assertPublishable(approvedLesson({ slides: [] })), /seven approved scenes/);
});

test('a scene with no text is refused', () => {
  const lessonWithBlankScene = approvedLesson();
  lessonWithBlankScene.slides[2] = { ...lessonWithBlankScene.slides[2], title: '', body: '', narration: '' };
  assert.throws(() => assertPublishable(lessonWithBlankScene), /has no title/);
});

// ── catalogue snapshot ──────────────────────────────────────────────────────

test('toCatalogEntry whitelists fields and never leaks reviewer identity', () => {
  const entry = toCatalogEntry(
    approvedLesson({ createdByUid: 'author-uid', authorEmail: 'author@college.edu', reviewedByEmail: 'rev@college.edu', reviewSummary: 'internal note' }),
    { now: NOW },
  );
  const serialized = JSON.stringify(entry);
  assert.ok(!serialized.includes('author@college.edu'), 'author email must not be published');
  assert.ok(!serialized.includes('rev@college.edu'), 'reviewer email must not be published');
  assert.ok(!serialized.includes('internal note'), 'internal review notes must not be published');
  assert.equal(entry.status, 'published');
  assert.equal(entry.sceneCount, 7);
  assert.equal(entry.durationSeconds, 42);
});

test('toCatalogEntry keeps chart data so published diagrams draw the lesson numbers', () => {
  const lesson = approvedLesson();
  lesson.slides[0].animation = {
    visualType: 'bars',
    visualLabels: ['Salt', 'Coffee'],
    durationSeconds: 6,
    visualValues: [0.25, 0.75, 1.0, 2.4],
    xLabel: 'Good',
    yLabel: 'Elasticity',
  };
  lesson.slides[1].animation = {
    visualType: 'curve',
    durationSeconds: 6,
    series: [{ label: 'Demand', points: [[0, 80], [50, 50], [100, 20]] }],
    marker: { x: 40, label: '₹30' },
    shift: true,
  };
  const entry = toCatalogEntry(lesson, { now: NOW });
  const intro = entry.scenes[0].animation;
  assert.deepEqual(intro.visualValues, [0.25, 0.75, 1.0, 2.4], 'bar values must survive publishing');
  assert.equal(intro.xLabel, 'Good');
  const concept = entry.scenes[1].animation;
  assert.equal(concept.series.length, 1);
  assert.deepEqual(concept.series[0].points[1], [50, 50]);
  assert.equal(concept.marker.label, '₹30');
  assert.equal(concept.shift, true);
});

test('the public view strips the deck down to teaser scenes', () => {
  const lesson = approvedLesson();
  lesson.slides[0].animation = {
    visualType: 'bars',
    visualLabels: ['Salt', 'Coffee'],
    durationSeconds: 6,
    visualValues: [0.25, 0.75],
  };
  const entry = toCatalogEntry(lesson, { now: NOW });
  const view = publicCatalogView(entry, { includePreviews: true });
  assert.equal(view.previewScenes.length, 3, 'intro, concept and trick are public');
  assert.deepEqual(view.previewScenes.map((s) => s.kind).sort(), ['concept', 'intro', 'trick']);
  const teaserIntro = view.previewScenes.find((scene) => scene.kind === 'intro');
  assert.equal(teaserIntro.animation.visualType, 'bars', 'the teaser keeps the diagram spec so the canvas draws the real visual');
  assert.deepEqual(teaserIntro.animation.visualValues, [0.25, 0.75]);
  assert.ok(!('scenes' in view), 'the full deck must not be in the anonymous view');
  const serialized = JSON.stringify(view);
  // Scene TITLES are public navigation data now: they surface as the drill-down's
  // subtopics. The CONTENT of non-preview scenes (bodies, narration) stays gated.
  assert.deepEqual(view.subtopics,
    ['intro title', 'concept title', 'steps title', 'formula title', 'example title', 'trick title', 'recap title'],
    'every scene title rides along as a subtopic');
  assert.equal(serialized.includes('example body'), false, 'non-preview scene bodies stay gated');
  assert.equal(serialized.includes('example narration'), false, 'non-preview narration stays gated');
});

// ── payments ────────────────────────────────────────────────────────────────

test('a valid Razorpay signature is accepted and a tampered one is not', () => {
  const secret = 'whsec_test_secret';
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { amount: 19_900 } } } });
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyRazorpaySignature(body, signature, secret), true);
  assert.equal(verifyRazorpaySignature(body, signature.toUpperCase(), secret), true, 'case-insensitive hex');
  assert.equal(verifyRazorpaySignature(`${body} `, signature, secret), false, 'body tampering must fail');
  assert.equal(verifyRazorpaySignature(body, `${'0'.repeat(63)}1`, secret), false);
  assert.equal(verifyRazorpaySignature(body, signature, 'wrong-secret'), false);
});

test('signature verification fails closed on missing inputs', () => {
  for (const [body, sig, secret] of [['', 'abc', 's'], ['{}', '', 's'], ['{}', 'abc', ''], [null, 'abc', 's']]) {
    assert.equal(verifyRazorpaySignature(body, sig, secret), false);
  }
});

test('a payment activates the plan that matches its amount, for a window', () => {
  const result = planFromPayment({ amount: 49_900, uid: 'uid-1', paymentId: 'pay_1', orderId: 'order_1' }, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.planId, 'semester');
  assert.equal(result.validFrom.getTime(), NOW);
  assert.equal(result.validUntil.getTime(), addDays(NOW, 120));
});

test('a payment with an unrecognised amount activates nothing', () => {
  const result = planFromPayment({ amount: 1, uid: 'uid-1' }, { now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.error, /No plan matches/);
});

test('a payment with no learner identity activates nothing', () => {
  const result = planFromPayment({ amount: 19_900 }, { now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.error, /does not identify a learner/);
});

test('a scoped plan refuses to activate without its target scope', () => {
  assert.throws(() => assertScopeForPlan('subject', {}), /needs the subject/);
  assert.throws(() => assertScopeForPlan('programme', { subject: 'x' }), /needs the programme/);
  assert.throws(() => assertScopeForPlan('programme', { programme: 'B.Com', semester: 'third' }), /must be a number/);
  assert.equal(assertScopeForPlan('annual', {}), true);
  assert.equal(assertScopeForPlan('programme', { programme: 'B.Com', semester: '3' }), true);
});

// ── access codes ────────────────────────────────────────────────────────────

test('generated access codes avoid ambiguous characters and are unique', () => {
  const codes = new Set();
  for (let i = 0; i < 500; i += 1) {
    const code = formatAccessCode();
    assert.match(code, /^VRIDDHI-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, `unexpected code shape: ${code}`);
    assert.ok(!/[ILO01]/.test(code.slice(8)), 'I, L, O, 0 and 1 must be excluded');
    codes.add(code);
  }
  assert.equal(codes.size, 500, 'codes must not collide');
});

test('access code shape validation rejects typos and lowercases are accepted', () => {
  assert.equal(assertAccessCodeShape('vriddhi-abcd-2345'), 'VRIDDHI-ABCD-2345');
  assert.throws(() => assertAccessCodeShape('ABCD-2345'), /does not look right/);
  assert.throws(() => assertAccessCodeShape(''), /does not look right/);
});

test('codes are stored hashed and the hash is stable across case and spaces', () => {
  const hash = hashAccessCode('VRIDDHI-ABCD-2345');
  assert.equal(hash.length, 64);
  assert.equal(hash, hashAccessCode(' vriddhi-abcd-2345 '));
  assert.notEqual(hash, hashAccessCode('VRIDDHI-ABCD-2346'));
  assert.ok(!hash.includes('ABCD'), 'the plaintext must not survive hashing');
});

test('normalizeLearnerProfile accepts a clean lead and normalises the phone', () => {
  const profile = normalizeLearnerProfile({ phone: '98450 12345', name: 'Asha Rao', programme: 'B.E. / B.Tech', degree: 'B.E.', college: 'RVCE', branch: 'CSE', semester: '3' });
  assert.equal(profile.phone, '+919845012345');
  assert.equal(profile.college, 'RVCE');
  assert.equal(profile.semester, 3);
  assert.equal(profile.name, 'Asha Rao');
  assert.equal(profile.degree, 'B.E.');
});

test('normalizeLearnerProfile strips a +91 country code', () => {
  const profile = normalizeLearnerProfile({ phone: '+91 9845012345', name: 'Ravi K', programme: 'B.E. / B.Tech', college: 'RVCE', branch: 'ECE', semester: 1 });
  assert.equal(profile.phone, '+919845012345');
});

test('normalizeLearnerProfile keeps B.E. and B.Tech as degrees of one engineering programme', () => {
  const base = { phone: '9845012345', name: 'Asha Rao', college: 'RVCE', branch: 'CSE', semester: 1 };
  const be = normalizeLearnerProfile({ ...base, programme: 'B.E. / B.Tech', degree: 'B.E.' });
  const btech = normalizeLearnerProfile({ ...base, programme: 'B.E. / B.Tech', degree: 'B.Tech' });
  assert.equal(be.programme, 'B.E. / B.Tech', 'the catalogue programme stays the same for both degrees');
  assert.equal(btech.programme, 'B.E. / B.Tech');
  assert.equal(be.degree, 'B.E.');
  assert.equal(btech.degree, 'B.Tech');
});

test('normalizeLearnerProfile rejects invalid numbers and empty fields', () => {
  const base = { phone: '9845012345', name: 'Asha Rao', programme: 'B.E. / B.Tech', college: 'RVCE', branch: 'CSE', semester: 1 };
  assert.throws(() => normalizeLearnerProfile({ ...base, name: '' }), /Name/);
  assert.throws(() => normalizeLearnerProfile({ ...base, degree: 'M.Tech' }), /B\.E\. or B\.Tech/);
  assert.throws(() => normalizeLearnerProfile({ ...base, phone: '12345' }), /mobile/);
  assert.throws(() => normalizeLearnerProfile({ ...base, college: '' }), /College/);
  assert.throws(() => normalizeLearnerProfile({ ...base, branch: '' }), /Branch/);
  assert.throws(() => normalizeLearnerProfile({ ...base, semester: 9 }), /Semester/);
  assert.throws(() => normalizeLearnerProfile({ ...base, semester: 'x' }), /Semester/);
  // Programme scoping (owner request): optional but validated when present —
  // an account must never be blocked over scoping metadata (Google sign-ins,
  // pre-scoping accounts), while a typo'd programme cannot slip through.
  assert.equal(
    normalizeLearnerProfile({ phone: '9845012345', name: 'Asha Rao', college: 'RVCE', branch: 'CSE', semester: 1 }).programme,
    '',
    'a missing programme is accepted, not a blocker',
  );
  assert.throws(() => normalizeLearnerProfile({ phone: '9845012345', name: 'Asha Rao', programme: 'PhD Quantum Alchemy', college: 'RVCE', branch: 'CSE', semester: 1 }), /programme from the list/);
  assert.equal(normalizeLearnerProfile({ phone: '9845012345', name: 'Asha Rao', programme: 'BBA', college: 'RVCE', branch: 'CSE', semester: 1 }).programme, 'BBA');
});

// ── unlimited free accounts (owner's admin + student test account) ───────────
// The owner's two accounts must never be blocked by the 3-lesson monthly cap.
// The decision honours `unlimitedFree`, which b2c.js sets from the VERIFIED
// auth-token email — never from client input.

test('unlimited-free accounts open lessons no matter how much they used this month', () => {
  const account = {
    planId: 'free',
    unlimitedFree: true,
    monthlyLessonLimit: null,
    usedThisMonth: 999,
    unlockedLessonIds: [],
  };
  const decision = decideLessonAccess(account, lesson({ id: 'l-new' }), NOW);
  assert.equal(decision.allowed, true, 'the cap never blocks an unlimited account');
  assert.equal(decision.reason, 'free_allowance');
  assert.equal(decision.willConsume, true, 'usage still records, it just never blocks');
});

test('a normal free account at its cap is still blocked (exemption is not contagious)', () => {
  const account = resolveAccount(
    { plan: 'free', periodKey: periodKey(NOW), usedThisMonth: 3, unlockedLessonIds: ['l1'] },
    NOW,
  );
  const decision = decideLessonAccess(account, lesson({ id: 'l2' }), NOW);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'free_limit_reached');
});

test('isUnlimitedFreeEmail matches case and spacing, rejects lookalikes', () => {
  for (const email of UNLIMITED_FREE_EMAILS) {
    assert.equal(isUnlimitedFreeEmail(email), true, email);
    assert.equal(isUnlimitedFreeEmail(email.toUpperCase()), true, 'case-insensitive');
    assert.equal(isUnlimitedFreeEmail(`  ${email} \n`), true, 'whitespace tolerated');
  }
  assert.equal(isUnlimitedFreeEmail('smanoj1813+test@gmail.com'), false, 'plus-addressing is a different account');
  assert.equal(isUnlimitedFreeEmail('jayashree199528@gmail.co'), false);
  assert.equal(isUnlimitedFreeEmail('evil@jayashree199528@gmail.com'), false);
  assert.equal(isUnlimitedFreeEmail(''), false);
  assert.equal(isUnlimitedFreeEmail(null), false);
  assert.equal(isUnlimitedFreeEmail(undefined), false);
  assert.equal(isUnlimitedFreeEmail(42), false);
});

// ── catalogue subtopics (drill-down) ─────────────────────────────────────────

test('publicCatalogView exposes scene titles as subtopics and nothing else', () => {
  const scenes = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'].map((title, i) => ({
    kind: ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap', 'extra'][i],
    kicker: 'K',
    title,
    body: `body of ${title}`,
    narration: `narration of ${title}`,
  }));
  const view = publicCatalogView({ id: 'x', scenes, practiceCount: 5 }, { includePreviews: true });
  assert.deepEqual(view.subtopics, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'],
    'all seven scene titles surface for the drill-down (capped at 7)');
  const serialized = JSON.stringify(view);
  assert.ok(serialized.includes('body of T1'), 'preview-scene bodies are public teaser content');
  assert.ok(!serialized.includes('body of T4'), 'non-preview scene bodies stay behind getLesson');
  assert.ok(!serialized.includes('narration of T4'), 'non-preview narration stays behind getLesson');
  const empty = publicCatalogView({ id: 'y', scenes: [] });
  assert.deepEqual(empty.subtopics, [], 'no scenes means no subtopic claims');
});


test('catalogue text cuts at a word boundary with an ellipsis, never mid-word', () => {
  const long = 'Laser experiments cover the stimulated emission principle and the practical checks of a laser so that the learner can trace each step. '.repeat(3).trim();
  const view = publicCatalogView({ id: 'x', summary: long, topic: 'T' });
  assert.ok(view.summary.length <= 240);
  assert.ok(view.summary.endsWith('…'), 'a cut summary ends with an ellipsis');
  assert.ok(long.startsWith(view.summary.slice(0, -1)), 'the kept text is a prefix of the original');
  const kept = view.summary.slice(0, -1);
  assert.equal(long[kept.length], ' ', 'the cut falls on a space, so no word is split');
  const short = publicCatalogView({ id: 'y', summary: 'Short summary.', topic: 'T' });
  assert.equal(short.summary, 'Short summary.', 'text within the limit is unchanged');
});

test('the public catalogue list carries no teaser text unless asked', () => {
  const scenes = [
    { kind: 'intro', title: 'Intro', body: 'intro body text', narration: 'n' },
    { kind: 'concept', title: 'Concept', body: 'concept body text', narration: 'n' },
  ];
  const list = publicCatalogView({ id: 'x', slug: 'x-slug', scenes, topic: 'T' });
  assert.equal(list.previewScenes, undefined, 'no previewScenes in the list');
  assert.ok(!JSON.stringify(list).includes('intro body text'), 'no teaser body in the list');
  assert.equal(list.slug, 'x-slug', 'the slug stays so the teaser can be fetched by lesson');
  assert.equal(list.sceneCount, 2, 'the scene count stays');
});

test('lesson feedback needs a lesson and a whole-number rating from 1 to 5', () => {
  const { validateLessonFeedback } = require('./b2c-logic');
  assert.deepEqual(
    validateLessonFeedback({ lessonId: 'les-1', rating: 4, suggestion: '  More examples  ' }),
    { lessonId: 'les-1', rating: 4, suggestion: 'More examples' },
  );
  assert.deepEqual(validateLessonFeedback({ lessonId: 'les-1', rating: 5 }), { lessonId: 'les-1', rating: 5, suggestion: '' });
  assert.throws(() => validateLessonFeedback({ rating: 4 }), /lesson/);
  assert.throws(() => validateLessonFeedback({ lessonId: 'les-1', rating: 0 }), /1 to 5/);
  assert.throws(() => validateLessonFeedback({ lessonId: 'les-1', rating: 6 }), /1 to 5/);
  assert.throws(() => validateLessonFeedback({ lessonId: 'les-1', rating: 3.5 }), /1 to 5/);
  assert.throws(() => validateLessonFeedback({ lessonId: 'les-1', rating: '5 stars' }), /1 to 5/);
  assert.throws(() => validateLessonFeedback(null), /lesson/);
  assert.ok(validateLessonFeedback({ lessonId: 'les-1', rating: 2, suggestion: 'x'.repeat(900) }).suggestion.length <= 500,
    'a long suggestion is capped before it reaches the sheet');
});

// ── engineering branches ─────────────────────────────────────────────────────

test('only engineering purchases carry a branch, and it must be a real one', () => {
  assert.equal(normalizeBranch('', 'B.Com'), '', 'non-engineering has no branch');
  assert.equal(normalizeBranch('cse', 'B.E. / B.Tech'), 'CSE', 'branch is normalised to upper case');
  assert.throws(() => normalizeBranch('', 'B.E. / B.Tech'), /Choose your branch/);
  assert.throws(() => normalizeBranch('BIOTECH', 'B.E. / B.Tech'), /Choose your branch/);
});

test('a branch-scoped semester pass unlocks only its own branch', () => {
  const account = paidAccount('semester', { scopeProgramme: 'B.E. / B.Tech', scopeSemester: '3', scopeBranch: 'CSE' });
  const cse = lesson({ id: 'cse-1', program: 'B.E. / B.Tech', branch: 'CSE', semester: '3' });
  const ece = lesson({ id: 'ece-1', program: 'B.E. / B.Tech', branch: 'ECE', semester: '3' });
  assert.equal(decideLessonAccess(account, cse, NOW).allowed, true);
  assert.equal(decideLessonAccess(account, ece, NOW).allowed, false, 'another branch is outside the pass');
});

test('a semester pass with no branch (bought before branches existed) still covers every branch', () => {
  const account = paidAccount('semester', { scopeProgramme: 'B.E. / B.Tech', scopeSemester: '3', scopeBranch: '' });
  const ece = lesson({ id: 'ece-1', program: 'B.E. / B.Tech', branch: 'ECE', semester: '3' });
  assert.equal(decideLessonAccess(account, ece, NOW).allowed, true);
});

// ── passes stack: buying one never removes another ───────────────────────────

function passDoc(passes) {
  return { passes: passes.map(pass => ({ planId: 'subject_pass', subject: '', programme: '', semester: '', branch: '', ...pass })) };
}

test('a second subject pass keeps the first one running', () => {
  const first = mergePasses(null, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45 }], NOW);
  const second = mergePasses(first, [{ planId: 'subject_pass', subject: 'Accounting', durationDays: 45 }], NOW + DAY);
  const account = resolveAccount(second, NOW + DAY);
  assert.equal(decideLessonAccess(account, lesson({ id: 'm1', subject: 'microeconomics' }), NOW + DAY).allowed, true, 'Microeconomics still open');
  assert.equal(decideLessonAccess(account, lesson({ id: 'a1', subject: 'accounting' }), NOW + DAY).allowed, true, 'Accounting open too');
  assert.equal(decideLessonAccess(account, lesson({ id: 'x1', subject: 'Physics' }), NOW + DAY).allowed, false, 'other subjects stay locked');
});

test('a subject order grants one pass per subject, and the total is priced per subject', () => {
  const plan = PLANS.subject_pass;
  const passes = passesForOrder({ subjects: ['Microeconomics', 'Accounting', 'Statistics'] }, plan);
  assert.equal(passes.length, 3);
  assert.deepEqual(passes.map(pass => pass.subject), ['Microeconomics', 'Accounting', 'Statistics']);
  assert.ok(passes.every(pass => pass.durationDays === plan.durationDays));
});

test('buying a subject you already hold adds time rather than a second clock', () => {
  const first = mergePasses(null, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45 }], NOW);
  const renewed = mergePasses(first, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45 }], NOW + 10 * DAY);
  assert.equal(renewed.passes.length, 1);
  assert.equal(renewed.validUntil.getTime(), NOW + 90 * DAY, 'the pass runs 90 days from the original start');
});

test('an annual pass is not shortened by a later subject pass', () => {
  const annual = mergePasses(null, [{ planId: 'annual', durationDays: 365 }], NOW);
  const withSubject = mergePasses(annual, [{ planId: 'subject_pass', subject: 'Accounting', durationDays: 45 }], NOW + DAY);
  const account = resolveAccount(withSubject, NOW + DAY);
  assert.equal(account.planId, 'annual', 'the headline stays the strongest pass');
  assert.equal(account.validUntil, NOW + 365 * DAY, 'the annual expiry is unchanged');
  assert.equal(decideLessonAccess(account, lesson({ id: 'p1', subject: 'Physics' }), NOW + DAY).allowed, true, 'annual still covers other subjects');
});

test('a document written before passes existed keeps its single pass when a new one is bought', () => {
  const legacy = { plan: 'subject_pass', validFrom: new Date(NOW), validUntil: new Date(NOW + 30 * DAY), scopeSubject: 'Microeconomics' };
  const merged = mergePasses(legacy, [{ planId: 'subject_pass', subject: 'Accounting', durationDays: 45 }], NOW + DAY);
  const account = resolveAccount(merged, NOW + DAY);
  assert.equal(decideLessonAccess(account, lesson({ id: 'm1', subject: 'Microeconomics' }), NOW + DAY).allowed, true, 'the old subject is still open');
  assert.equal(decideLessonAccess(account, lesson({ id: 'a1', subject: 'Accounting' }), NOW + DAY).allowed, true);
});

test('lapsed passes are dropped when a purchase is written, and the renew copy still knows the last plan', () => {
  const old = mergePasses(null, [{ planId: 'subject_pass', subject: 'Microeconomics', durationDays: 45 }], NOW);
  const later = NOW + 60 * DAY;
  const lapsedAccount = resolveAccount(old, later);
  assert.equal(lapsedAccount.planId, 'free');
  assert.equal(lapsedAccount.expiredPlanId, 'subject_pass', 'the renew prompt still applies');
  const fresh = mergePasses(old, [{ planId: 'subject_pass', subject: 'Accounting', durationDays: 45 }], later);
  assert.equal(fresh.passes.length, 1, 'the expired pass is not carried forward');
});

test('subject lists are trimmed, de-duplicated case-insensitively, and capped', () => {
  assert.deepEqual(normalizeSubjectList([' Accounting ', 'accounting', '', 'Statistics'], ''), ['Accounting', 'Statistics']);
  assert.deepEqual(normalizeSubjectList([], 'Microeconomics'), ['Microeconomics'], 'a single subject still works');
  const many = Array.from({ length: MAX_SUBJECTS_PER_ORDER + 1 }, (_, i) => `Subject ${i}`);
  assert.throws(() => normalizeSubjectList(many, ''), /Choose up to/);
});

test('branch-scoped semester passes still filter by branch when several run together', () => {
  const cse = mergePasses(null, [{ planId: 'semester', programme: 'B.E. / B.Tech', semester: '3', branch: 'CSE', durationDays: 120 }], NOW);
  const ece = mergePasses(cse, [{ planId: 'semester', programme: 'B.E. / B.Tech', semester: '3', branch: 'ECE', durationDays: 120 }], NOW + DAY);
  const account = resolveAccount(ece, NOW + DAY);
  assert.equal(decideLessonAccess(account, lesson({ id: 'c', program: 'B.E. / B.Tech', branch: 'CSE', semester: '3' }), NOW + DAY).allowed, true);
  assert.equal(decideLessonAccess(account, lesson({ id: 'e', program: 'B.E. / B.Tech', branch: 'EEE', semester: '3' }), NOW + DAY).allowed, false);
});
