const assert = require('node:assert/strict');
const test = require('node:test');
const { paywallFor } = require('./b2c.js');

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
