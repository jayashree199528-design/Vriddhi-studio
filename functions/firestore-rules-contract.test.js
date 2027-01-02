// functions/firestore-rules-contract.test.js
//
// `firestore.rules` is the only thing standing between the public web API key and
// the database, and until this file existed its sole automated check was a string
// search for "adminAudit". That is how `prepCatalog` — which holds the full lesson
// deck — stayed world-readable while 300 tests went green.
//
// This is a contract test, not an emulator: it parses the rules file and asserts
// the access shape each collection is allowed to have. It cannot prove Firestore's
// behaviour, but it fails loudly when a rule is loosened, which is the regression
// that actually happens. An emulator suite (@firebase/rules-unit-testing) is the
// natural next layer; it needs Java in CI and is deliberately not faked here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RULES = fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8');

/** The text of one `match /collection/{doc} { … }` block, brace-matched. */
function blockFor(collection) {
  const marker = `match /${collection}/`;
  const start = RULES.indexOf(marker);
  if (start === -1) return null;
  // The path itself contains braces (`/{lessonId}`), so the block's own opening
  // brace has to come from the next line, not from a plain indexOf.
  const lineEnd = RULES.indexOf('\n', start);
  // The last `{` on the header line is the block's own; earlier ones are the path.
  const open = RULES.lastIndexOf('{', lineEnd);
  let depth = 0;
  for (let index = open; index < RULES.length; index += 1) {
    if (RULES[index] === '{') depth += 1;
    else if (RULES[index] === '}') {
      depth -= 1;
      if (depth === 0) return RULES.slice(start, index + 1);
    }
  }
  return null;
}

/** Every `allow a, b: if CONDITION;` line in a block, split into its operations. */
function rulesOf(block) {
  const rules = [];
  const pattern = /allow\s+([a-z][a-z,\s]*?)\s*:\s*if\s+([^;]+);/g;
  let match;
  while ((match = pattern.exec(block || ''))) {
    rules.push({
      ops: match[1].split(',').map(op => op.trim()).filter(Boolean),
      condition: match[2].replace(/\s+/g, ' ').trim(),
    });
  }
  return rules;
}

function conditionOf(block, operation) {
  const rule = rulesOf(block).find(entry => entry.ops.includes(operation));
  return rule ? rule.condition : null;
}

// Collections that hold money, personal data, answers or the paid product itself.
// None of them may be readable from a browser, with or without an account.
const SERVER_ONLY = [
  'prepCatalog',       // the full lesson deck
  'prepOrders',        // amounts, payment ids, emails
  'accessCodes',       // hashes that make offline guessing possible
  'practiceQuestions', // answers
  'learnerProfiles',   // phone numbers, colleges
  'planConfig',        // prices in force
  'catalogIndex',      // the whole catalogue in 17 documents
  'catalogTaxonomy',
  'curricula',
  'allowedUsers',      // the staff allow-list
  'catalogAudit',
  'adminAudit',
  'internalLessons',
  'lessonRequests',    // which students want what, and how many
  'lessonRequestQuota', // per-learner daily ask counter
];

test('every server-only collection denies browser reads outright', () => {
  for (const collection of SERVER_ONLY) {
    const block = blockFor(collection);
    if (!block) continue; // covered by the catch-all rather than its own rule
    const read = conditionOf(block, 'read');
    const closed = read === 'false';
    const staffOnly = Boolean(read && /isOwner\(\)|isInternalMember\(\)/.test(read));
    assert.ok(closed || staffOnly, `${collection} must not be readable by a browser (found: ${read})`);
  }
});

test('the catalogue holding the paid deck denies reads — the fix that matters most', () => {
  const block = blockFor('prepCatalog');
  assert.ok(block, 'prepCatalog must be matched explicitly, not left to the catch-all');
  assert.equal(conditionOf(block, 'read'), 'false',
    'prepCatalog contains every scene body; a readable prepCatalog is a readable paid product');
  assert.equal(
    /resource\.data\.status\s*==\s*'published'/.test(block), false,
    'the old "public catalogue" rule served whole decks to anonymous clients'
  );
});

test('entitlements and progress are readable only by their own learner', () => {
  const entitlements = blockFor('entitlements');
  assert.match(conditionOf(entitlements, 'read'), /request\.auth\.uid == uid/);
  assert.equal(conditionOf(entitlements, 'write'), 'false', 'a browser can never grant itself a plan');

  const progress = blockFor('prepProgress');
  assert.match(conditionOf(progress, 'read'), /request\.auth\.uid == uid/);
  assert.equal(conditionOf(progress, 'write'), 'false', 'scores are written by the grading callable only');
  assert.match(progress, /match \/lessons\/\{lessonId\}/, 'subcollections must be covered explicitly');
  assert.match(progress, /match \/attempts\/\{attemptId\}/);
});

test('the default is deny, and it is the last rule in the file', () => {
  const denyAll = /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/;
  assert.match(RULES, denyAll, 'a catch-all deny keeps a new collection private by default');

  const tail = RULES.slice(RULES.lastIndexOf('match /{document=**}'));
  assert.equal(/allow (read|write): if (?!false)/.test(tail), false, 'nothing after the catch-all may loosen it');
});

test('the audit trails stay append-only: owners read, nobody writes', () => {
  for (const collection of ['adminAudit', 'catalogAudit']) {
    const block = blockFor(collection);
    assert.match(conditionOf(block, 'read'), /isOwner\(\)/, `${collection} is owner-readable`);
    assert.equal(conditionOf(block, 'write'), 'false', `${collection} is written by callables only`);
  }
});

test('published curriculum snapshots are public only when an owner published them', () => {
  const block = blockFor('catalogSnapshots');
  assert.match(conditionOf(block, 'read'), /resource\.data\.status == 'published'/);
  assert.match(conditionOf(block, 'read'), /visibility == 'public'/);
  assert.equal(conditionOf(block, 'write'), 'false');
});
