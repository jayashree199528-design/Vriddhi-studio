const assert = require('node:assert/strict');
const test = require('node:test');
const { paywallFor, validatePlanOverrides, applyPlanOverrides } = require('./b2c.js');
const { normalizePlanName } = require('./b2c-logic');
const { PLANS } = require('./b2c-logic');

// paywallFor is the single source of paywall copy. The semester branch matters
// because a learner who bought ONE semester must be told, in words, why a
// Semester 2 lesson will not open — and be offered the semester pass, not a
// ₹99 subject pass that would still not cover Semester 2.

test('a semester pass crossing into another semester gets semester copy', () => {
  const wall = paywallFor(
    'out_of_scope',
    { program: 'B.E. / B.Tech', semester: '2', subject: 'Engineering Mathematics - II' },
    { planId: 'semester', scope: 'programme', scopeProgramme: 'B.E. / B.Tech', scopeSemester: '1' },
  );
  assert.match(wall.headline, /Semester 2/);
  assert.match(wall.headline, /Semester 1/);
  assert.equal(wall.suggestedPlan, 'semester');
  assert.equal(wall.scopeHint, '2');
  assert.ok(!/₹99|subject/i.test(wall.detail), 'the detail must not offer a subject pass');
});

test('a subject-pass refusal keeps the generic subject copy', () => {
  const wall = paywallFor(
    'out_of_scope',
    { program: 'B.Sc', subject: 'Physics' },
    { planId: 'subject_pass', scope: 'subject', scopeSubject: 'Microeconomics' },
  );
  assert.equal(wall.suggestedPlan, 'subject_pass');
  assert.equal(wall.scopeHint, 'Physics');
  assert.ok(!/Semester \d/.test(wall.headline));
});

test('a programme pass with no recorded semester keeps the generic copy', () => {
  const wall = paywallFor(
    'out_of_scope',
    { program: 'B.E. / B.Tech', semester: '2', subject: 'Engineering Mathematics - II' },
    { planId: 'semester', scope: 'programme', scopeProgramme: 'B.E. / B.Tech' },
  );
  assert.equal(wall.suggestedPlan, 'subject_pass');
});

test('free-limit copy is untouched', () => {
  const wall = paywallFor('free_limit_reached', { subject: 'Microeconomics' }, null);
  assert.match(wall.headline, /3 free lessons/);
  assert.equal(wall.suggestedPlan, 'subject_pass');
});

// ── owner pricing overrides ──────────────────────────────────────────────────
// The owner edits prices in the console (setPlanOverrides). Validation is the
// guard rail between a typo and a wrong charge, so it is pinned down here.

test('validatePlanOverrides rejects junk with precise errors', () => {
  assert.throws(() => validatePlanOverrides('nope'), /object keyed by plan id/);
  assert.throws(() => validatePlanOverrides(['semester']), /object keyed by plan id/);
  assert.throws(() => validatePlanOverrides({ nope: { pricePaise: 100, durationDays: 30 } }), /Unknown plan/);
  assert.throws(() => validatePlanOverrides({ free: { pricePaise: 100, durationDays: 30 } }), /Unknown plan: free/, 'free is not purchasable, so it is not overridable');
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 0, durationDays: 30 } }), /price must be between/);
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: -5, durationDays: 30 } }), /price must be between/);
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 10_000_001, durationDays: 30 } }), /price must be between/);
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 100 } }), /duration must be between/, 'both price and duration are required');
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 100, durationDays: 0 } }), /between 1 and 3650 days/);
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 100, durationDays: 4000 } }), /between 1 and 3650 days/);
  assert.throws(() => validatePlanOverrides({ semester: { pricePaise: 100, durationDays: 'per month' } }), /duration must be between/);
});

test('validatePlanOverrides accepts valid partial overrides', () => {
  assert.deepEqual(validatePlanOverrides({}), {});
  assert.deepEqual(validatePlanOverrides(null), {}, 'nothing sent means reset to defaults');
  const applied = validatePlanOverrides({
    semester: { pricePaise: 24_900, durationDays: 120 },
    annual: { pricePaise: 49_900, durationDays: PLANS.annual.durationDays },
  });
  assert.deepEqual(applied, {
    semester: { pricePaise: 24_900, durationDays: 120 },
    annual: { pricePaise: 49_900, durationDays: PLANS.annual.durationDays },
  });
  // Sub-field rounding is deliberate: the console sends integers, this just
  // keeps 1.5 paise style input from crashing a later Firestore write.
  assert.deepEqual(validatePlanOverrides({ annual: { pricePaise: 49_900.4, durationDays: 365.6 } }),
    { annual: { pricePaise: 49_900, durationDays: 366 } });
});

test('the owner can rename a plan, with the id and scope left alone', () => {
  // The plan id is what every order, entitlement and activation is keyed by, so a
  // rename must be copy only -- a student must never see a plan whose id changed.
  const merged = applyPlanOverrides(PLANS, {
    semester: { pricePaise: 49_900, durationDays: 120, name: '  Semester Pass  ' },
  });
  assert.equal(merged.semester.name, 'Semester Pass', 'the name is trimmed');
  assert.equal(merged.semester.id, 'semester', 'the id never moves');
  assert.equal(merged.semester.scope, PLANS.semester.scope, 'nor does the scope');
  assert.equal(merged.semester.pricePaise, 49_900);

  // No name sent = the code default stays in force, never a blank card.
  const unnamed = applyPlanOverrides(PLANS, { semester: { pricePaise: 49_900, durationDays: 120 } });
  assert.equal(unnamed.semester.name, PLANS.semester.name);
  assert.equal(validatePlanOverrides({ semester: { pricePaise: 100, durationDays: 30, name: '   ' } }).semester.name,
    undefined, 'whitespace is not a name');
});

test('a plan name that cannot go on a card is rejected', () => {
  assert.throws(() => normalizePlanName('A'), /at least 2 characters/);
  assert.throws(() => normalizePlanName('x'.repeat(41)), /40 characters or fewer/);
  assert.throws(() => normalizePlanName(42), /must be text/);
  assert.equal(normalizePlanName('Semester   Pass'), 'Semester Pass', 'runs of spaces collapse');
  assert.equal(normalizePlanName(''), '', 'empty means "keep the default"');
  assert.equal(normalizePlanName(null), '');
});

test('applyPlanOverrides merges over defaults without mutating them', () => {
  const before = JSON.stringify(PLANS);
  const merged = applyPlanOverrides(PLANS, {
    semester: { pricePaise: 24_900, durationDays: 120 },
    subject_pass: { pricePaise: 14_900, durationDays: PLANS.subject_pass.durationDays },
  });
  assert.equal(merged.semester.pricePaise, 24_900);
  assert.equal(merged.semester.durationDays, 120);
  assert.equal(merged.semester.name, PLANS.semester.name, 'copy stays from the default plan');
  assert.equal(merged.semester.scope, PLANS.semester.scope);
  assert.equal(merged.subject_pass.pricePaise, 14_900);
  assert.equal(merged.subject_pass.durationDays, PLANS.subject_pass.durationDays, 'the untouched field keeps its default');
  assert.equal(merged.annual.pricePaise, PLANS.annual.pricePaise, 'unlisted plans keep defaults');
  assert.equal(JSON.stringify(PLANS), before, 'the code defaults are never mutated');
  assert.equal(applyPlanOverrides(PLANS, {}).annual.pricePaise, PLANS.annual.pricePaise);
});

