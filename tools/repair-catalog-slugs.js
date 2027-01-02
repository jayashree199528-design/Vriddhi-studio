#!/usr/bin/env node
// tools/repair-catalog-slugs.js
//
// The live `prepCatalog` was seeded before slugs were unique. Because a lesson's
// slug is built from programme + subject + the MODULE-level topic, every sibling
// subtopic of one module produces the same slug: 5,324 seeded lessons share 3,772
// slugs, and `getLessonPreview` resolves a slug to ONE arbitrary document. The
// result is that the signed-out teaser can play a different lesson's scenes.
//
// This tool re-allocates slugs deterministically, using the same rule as the
// publish paths, so it cannot drift from them:
//
//   * inside a group sharing a base slug, the lesson with the lowest id keeps
//     the bare slug; every other lesson gets `base-<6 hex of sha1(lesson id)>`
//   * nothing else on the document changes — no scenes, no status, no version
//   * slugs never shorten, so a published URL never moves
//
// It is idempotent: after one --write run, a second run finds every slug unique
// and writes nothing. Safe to run before a re-seed, after a re-seed, or twice.
//
//   DRY RUN (default — reads only, prints the plan):
//     node tools/repair-catalog-slugs.js --serviceAccount=/path/key.json
//
//   WRITE the new slugs, then rebuild the catalogue index:
//     node tools/repair-catalog-slugs.js --serviceAccount=/path/key.json --write
//
// The key stays on your machine. Never commit it, never paste it into a chat.
// If it leaks, delete it in Firebase console → Project settings → Service accounts.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CATALOGUE = 'prepCatalog';

function parseArgs(argv) {
  const options = { serviceAccount: null, write: false, limit: 20, help: false };
  for (const arg of argv) {
    if (arg.startsWith('--serviceAccount=')) options.serviceAccount = arg.slice('--serviceAccount='.length);
    else if (arg === '--write') options.write = true;
    else if (arg.startsWith('--limit=')) options.limit = Number(arg.slice('--limit='.length));
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/**
 * The repair plan: `[{ id, before, after }]` for every document whose slug has
 * to change. Pure, so the rule is tested against the live shape of the data.
 *
 * `documents` is `[{ id, slug }]` — only the fields the rule needs.
 */
function planRepair(documents, { planCatalogSlugs }) {
  const plan = planCatalogSlugs(documents.map(({ id, slug }) => ({ id, slug: slug || 'lesson' })));
  const changes = [];
  for (const document of documents) {
    const after = plan.get(String(document.id));
    if (after && after !== document.slug) {
      changes.push({ id: document.id, before: document.slug, after });
    }
  }
  return changes;
}

/** Group counts for the summary line: how many slugs were shared, and by how many lessons. */
function collisionSummary(documents) {
  const counts = new Map();
  for (const document of documents) {
    const slug = document.slug || 'lesson';
    counts.set(slug, (counts.get(slug) || 0) + 1);
  }
  const shared = [...counts.entries()].filter(([, count]) => count > 1);
  return {
    total: documents.length,
    uniqueSlugs: counts.size,
    sharedSlugs: shared.length,
    lessonsInSharedSlugs: shared.reduce((sum, [, count]) => sum + count, 0),
  };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help || !options.serviceAccount) {
    console.log('Usage: node tools/repair-catalog-slugs.js --serviceAccount=/path/key.json [--write]');
    console.log('  Default is a dry run: it reads the catalogue, prints the plan and writes nothing.');
    console.log('  --write   change the slugs, then run rebuildCatalogIndex (the owner console or a deploy does it)');
    console.log('  --limit=N how many example changes to print (default 20)');
    return options.help ? 0 : 1;
  }

  const keyPath = path.resolve(options.serviceAccount);
  if (!fs.existsSync(keyPath)) {
    console.error(`No key file at ${keyPath}.`);
    return 1;
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  } catch (_) {
    console.error('The key file is not valid JSON. Download it again from Firebase console → Project settings → Service accounts.');
    return 1;
  }
  if (!(serviceAccount.private_key && /BEGIN PRIVATE KEY/.test(String(serviceAccount.private_key)))) {
    console.error('That file does not look like a service-account key (expected a private_key field).');
    return 1;
  }
  if (serviceAccount.project_id && serviceAccount.project_id !== 'vriddhi-studio') {
    console.error(`That key belongs to the "${serviceAccount.project_id}" project, not vriddhi-studio.`);
    return 1;
  }

  const { planCatalogSlugs } = require(path.join(ROOT, 'functions', 'b2c-logic'));

  let admin;
  let getFirestore;
  try {
    const { createRequire } = require('node:module');
    const functionsRequire = createRequire(path.join(ROOT, 'functions', 'package.json'));
    admin = functionsRequire('firebase-admin');
    ({ getFirestore } = functionsRequire('firebase-admin/firestore'));
  } catch (_) {
    console.error('firebase-admin is not installed. Run: npm ci --prefix functions');
    return 1;
  }

  let db;
  try {
    admin.initializeApp({ credential: admin.cert(serviceAccount) });
    db = getFirestore();
  } catch (error) {
    console.error(`Could not start the Firebase Admin SDK with that key (${error.code || error.name || 'error'}).`);
    return 1;
  }

  const snapshot = await db.collection(CATALOGUE).get();
  const documents = snapshot.docs.map((doc) => ({ id: doc.id, slug: doc.data().slug || '' }));
  const summary = collisionSummary(documents);
  const changes = planRepair(documents, { planCatalogSlugs });

  console.log(`Catalogue: ${summary.total} document(s), ${summary.uniqueSlugs} distinct slug(s).`);
  console.log(`  ${summary.sharedSlugs} slug(s) are shared by ${summary.lessonsInSharedSlugs} lesson(s).`);
  console.log(`  ${changes.length} document(s) need a new slug.`);
  for (const change of changes.slice(0, options.limit)) {
    console.log(`  ${change.id}\n      from ${change.before}\n      to   ${change.after}`);
  }
  if (changes.length > options.limit) console.log(`  … ${changes.length - options.limit} more`);

  if (!changes.length) {
    console.log('\nEvery slug is already unique — nothing to do.');
    return 0;
  }
  if (!options.write) {
    console.log('\nDry run only — nothing was written. Add --write to apply these slugs.');
    return 0;
  }

  const now = new Date();
  let written = 0;
  for (const change of changes) {
    await db.collection(CATALOGUE).doc(change.id).update({ slug: change.after, updatedAt: now });
    written += 1;
    if (written % 250 === 0) console.log(`  repaired ${written}/${changes.length}`);
  }
  console.log(`\nRepaired ${written} document(s).`);
  console.log('Next: rebuild the catalogue index so search and the storefront pick up the new slugs —');
  console.log('call rebuildCatalogIndex once (owner console or the deployed callable), or the next browse rebuilds it.');
  return 0;
}

if (require.main === module) {
  Promise.resolve(main(process.argv.slice(2)))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`Repair failed: ${error.code || error.name || 'Error'}.`);
      process.exitCode = 1;
    });
}

module.exports = { planRepair, collisionSummary, parseArgs };
