#!/usr/bin/env node
// tools/seed-real-catalog.js
//
// Put owner-reviewed lessons into the LIVE Firestore catalogue, so the real
// site (prep.html against the real Firebase project) shows real content before
// the Studio/publish workflow is in daily use.
//
// This is an owner tool. It writes with an Admin SDK service-account
// credential, which bypasses Firestore rules by design — the same power the
// publishLessonToCatalog callable exercises from the server, applied locally.
//
//   DRY RUN (default — writes nothing, just shows what would happen):
//     node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json
//
//   WRITE:
//     node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json --write
//
// The key file stays on your machine. Never commit it, never put it in chat.
// If it ever leaks, remove that key in Firebase console → Service accounts.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'content', 'seed', 'cse-sem1-lessons.json');
const CATALOGUE = 'prepCatalog';
const PRACTICE = 'practiceQuestions';

function parseArgs(argv) {
  const options = { serviceAccount: null, write: false };
  for (const arg of argv) {
    if (arg.startsWith('--serviceAccount=')) options.serviceAccount = arg.slice('--serviceAccount='.length);
    else if (arg === '--write') options.write = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help || !options.serviceAccount) {
    console.log('Usage: node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json [--write]');
    console.log('  Default is a dry run: it validates everything and writes nothing.');
    console.log('  Add --write to publish the lessons to your live Firebase project.');
    return options.help ? 0 : 1;
  }

  // 1. Service-account key: validate without ever printing its contents.
  const keyPath = path.resolve(options.serviceAccount);
  if (!fs.existsSync(keyPath)) {
    console.error(`No key file at ${keyPath}.`);
    return 1;
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  } catch (error) {
    console.error('The key file is not valid JSON. Download it again from Firebase console → Project settings → Service accounts.');
    return 1;
  }
  if (serviceAccount.private_key && /BEGIN PRIVATE KEY/.test(String(serviceAccount.private_key))) {
    // Shape looks right; say nothing about its contents.
  } else {
    console.error('That file does not look like a service-account key (expected a private_key field).');
    return 1;
  }
  // Refuse keys for other Firebase projects — a wrong-project key would write
  // the lessons into that project's Firestore without any obvious error.
  if (serviceAccount.project_id && serviceAccount.project_id !== 'vriddhi-studio') {
    console.error(`That key belongs to the "${serviceAccount.project_id}" project, not vriddhi-studio.`);
    console.error('Use a vriddhi-studio-...-firebase-adminsdk-....json key (Firebase console → vriddhi-studio → Project settings → Service accounts).');
    return 1;
  }

  // 2. Seed data, validated by the same server logic that guards publishing.
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  const { toCatalogEntry } = require(path.join(ROOT, 'functions', 'b2c-logic'));
  const { normalizeQuestions } = require(path.join(ROOT, 'functions', 'practice-logic'));

  const entries = [];
  for (const lesson of seed.lessons || []) {
    let entry;
    try {
      entry = toCatalogEntry(lesson);
    } catch (error) {
      console.error(`FAIL ${lesson.id}: ${error.message}`);
      return 1;
    }
    const bank = normalizeQuestions(lesson.practice, { lessonId: entry.id });
    if (!bank.questions.length) {
      console.error(`FAIL ${entry.id}: no usable practice questions: ${bank.errors.join('; ')}`);
      return 1;
    }
    entries.push({ entry, bank });
  }

  console.log(`Validated ${entries.length} lesson(s):`);
  for (const { entry, bank } of entries) {
    console.log(`  ${entry.id} · ${entry.topic} · ${entry.subject} · Sem ${entry.semester || '?'} · ${entry.durationLabel} · slug ${entry.slug} · ${bank.questions.length} questions`);
  }
  if (!options.write) {
    console.log('\nDry run only — nothing was written. Add --write to publish these to the live catalogue.');
    return 0;
  }

  // 3. Write with the Admin SDK from functions/node_modules (already installed).
  //    createRequire pointed at functions/ resolves the package by name through
  //    its exports map — the same instance the deployed functions use — and
  //    works on Windows and Unix alike.
  let admin;
  let getFirestore;
  try {
    const { createRequire } = require('node:module');
    const functionsRequire = createRequire(path.join(ROOT, 'functions', 'package.json'));
    admin = functionsRequire('firebase-admin');
    ({ getFirestore } = functionsRequire('firebase-admin/firestore'));
  } catch (error) {
    console.error('firebase-admin is not installed. Run: cd functions && npm ci');
    return 1;
  }

  let db;
  try {
    admin.initializeApp({ credential: admin.cert(serviceAccount) });
    db = getFirestore();
  } catch (error) {
    console.error(`Could not start the Firebase Admin SDK with that key (${error.code || error.name || 'error'}).`);
    console.error('Is this the service-account JSON for the vriddhi-studio project, downloaded today? If the project uses a different Firebase account, download a fresh key.');
    return 1;
  }
  const now = new Date();

  (async () => {
    try {
      for (const { entry, bank } of entries) {
        const ref = db.collection(CATALOGUE).doc(entry.id);
        const existing = await ref.get();
        const version = existing.exists ? (Number(existing.data()?.version) || 1) + 1 : 1;
        await ref.set({
          ...entry,
          version,
          practiceCount: bank.questions.length,
          publishedByUid: 'seed-real-catalog',
          publishedAt: existing.exists ? existing.data()?.publishedAt || now : now,
          updatedAt: now,
        });
        await db.collection(PRACTICE).doc(entry.id).set({
          lessonId: entry.id,
          subject: entry.subject,
          program: entry.program,
          questions: bank.questions,
          passMark: 60,
          generatedBy: 'seed-real-catalog',
          createdAt: existing.exists ? existing.data()?.publishedAt || now : now,
          updatedAt: now,
        }, { merge: true });
        console.log(`published ${entry.id} (v${version}) → ${CATALOGUE}/${entry.id} + ${PRACTICE}/${entry.id}`);
      }
      console.log('\nDone. Open the site and search for the topics — the lessons are live for real accounts.');
      console.log('Sign out and back in once if the catalogue looks cached.');
      return 0;
    } catch (error) {
      console.error(`Write failed: ${error.code || error.name || 'Error'}.`);
      console.error('Check that the key belongs to the vriddhi-studio project and Firestore is in Native mode.');
      return 1;
    }
  })().then((code) => process.exitCode = code).catch(() => process.exitCode = 1);
  return undefined;
}

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (code !== undefined) process.exitCode = code;
}

module.exports = { parseArgs };
