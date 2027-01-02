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
//   DRY RUN (default — writes nothing, just validates):
//     node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json
//
//   WRITE the original 26 owner-approved Sem 1 lessons:
//     node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json --write
//
//   WRITE every generated branch lesson after review:
//     node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json --all --write --approve-candidates
//
//   Outline-only imported modules need a second, explicit acknowledgement:
//     ... --all --write --approve-candidates --allow-outline-only
//
// Filters: --seed=<file> (repeatable), --branch=CSE, --semester=1, --limit=500.
// The key file stays on your machine. Never commit it, never put it in chat.
// If it ever leaks, remove that key in Firebase console → Service accounts.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SEED_DIR = path.join(ROOT, 'content', 'seed');
const SEED_PATH = path.join(SEED_DIR, 'cse-sem1-lessons.json');
const CATALOGUE = 'prepCatalog';
const PRACTICE = 'practiceQuestions';

function parseArgs(argv) {
  const options = {
    serviceAccount: null,
    write: false,
    all: false,
    seeds: [],
    branch: null,
    semester: null,
    limit: null,
    approveCandidates: false,
    allowOutlineOnly: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--serviceAccount=')) options.serviceAccount = arg.slice('--serviceAccount='.length);
    else if (arg === '--write') options.write = true;
    else if (arg === '--all') options.all = true;
    else if (arg.startsWith('--seed=')) options.seeds.push(arg.slice('--seed='.length));
    else if (arg.startsWith('--branch=')) options.branch = arg.slice('--branch='.length).toUpperCase();
    else if (arg.startsWith('--semester=')) options.semester = Number(arg.slice('--semester='.length));
    else if (arg.startsWith('--limit=')) options.limit = Number(arg.slice('--limit='.length));
    else if (arg === '--approve-candidates') options.approveCandidates = true;
    else if (arg === '--allow-outline-only') options.allowOutlineOnly = true;
    else if (arg === '--retire-stale') options.retireStale = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/**
 * Lessons a full re-seed replaces. When the detailed layer swaps outline modules
 * for new ids, the old outline lessons stay published unless they are retired.
 * Pure so the rule is tested: only published-or-candidate lessons of the seeded
 * branches that are not in the new id set are returned.
 */
function staleLessons(existingDocs, keepIds, branches) {
  const keep = new Set(keepIds);
  const scope = new Set(branches);
  return existingDocs.filter((doc) =>
    scope.has(doc.data && doc.data.branch) && !keep.has(doc.id) && doc.data.status !== 'retired');
}

function seedFiles(options) {
  if (!options.all && !options.seeds.length) return [SEED_PATH];
  const files = new Set(options.seeds.map((file) => path.resolve(file)));
  if (options.all) {
    for (const name of fs.readdirSync(SEED_DIR).filter((item) => item.endsWith('-lessons.json')).sort()) {
      files.add(path.join(SEED_DIR, name));
    }
  }
  // Approved lessons first so they always win an id collision.
  return [...files].sort((a, b) => {
    if (a === SEED_PATH) return -1;
    if (b === SEED_PATH) return 1;
    return a.localeCompare(b);
  });
}

function collectLessons(options) {
  const byId = new Map();
  const files = seedFiles(options);
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error(`No seed file at ${file}.`);
    const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const lesson of seed.lessons || []) {
      if (options.branch && String(lesson.branch || '').toUpperCase() !== options.branch) continue;
      if (options.semester) {
        const semester = lesson.semester ?? lesson.sourceTopic?.semester
          ?? /^Semester\s+(\d{1,2})/i.exec(String(lesson.module || ''))?.[1];
        if (String(semester) !== String(options.semester)) continue;
      }
      const id = String(lesson.id || '');
      if (!id) throw new Error(`Lesson in ${path.basename(file)} has no id.`);
      if (!byId.has(id)) byId.set(id, lesson);
    }
  }
  const lessons = [...byId.values()];
  return options.limit ? lessons.slice(0, options.limit) : lessons;
}

function checkApproval(lessons, options) {
  const detailed = lessons.filter((lesson) =>
    lesson.status !== 'approved' && lesson.sourceQuality !== 'outline-only');
  const outlineOnly = lessons.filter((lesson) =>
    lesson.status !== 'approved' && lesson.sourceQuality === 'outline-only');
  if (lessons.some((lesson) => lesson.status === 'approved')) {
    // Already-approved lessons are always publishable.
  }
  if (!options.write) return { detailed, outlineOnly };
  if (detailed.length && !options.approveCandidates) {
    console.error(`\n${detailed.length} generated candidate lesson(s) are in this selection.`);
    console.error('Candidates are unreviewed imported material. To publish them, add --approve-candidates');
    console.error('after your subject review, or narrow the selection with --branch / --semester / --limit.');
    return null;
  }
  if (outlineOnly.length && !options.allowOutlineOnly) {
    console.error(`\n${outlineOnly.length} outline-only lesson(s) are in this selection.`);
    console.error('Their imported source has no verified formulas or worked values (the college handout must');
    console.error('supply them). To publish these structural outlines anyway, add --allow-outline-only.');
    return null;
  }
  return { detailed, outlineOnly };
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help || !options.serviceAccount) {
    console.log('Usage: node tools/seed-real-catalog.js --serviceAccount=/path/to/key.json [options]');
    console.log('  Default is a dry run: it validates everything and writes nothing. Add --write to publish.');
    console.log('  --all                 load all content/seed/*-lessons.json (approved + 5 branch packs)');
    console.log('  --seed=<file>         add a specific seed file (repeatable)');
    console.log('  --branch=CSE          filter by branch (CSE, ECE, EEE, MECH, CIVIL)');
    console.log('  --semester=1          filter by semester (1..8)');
    console.log('  --limit=N             publish only the first N lessons');
    console.log('  --approve-candidates  allow generated detailed candidate lessons on --write');
    console.log('  --allow-outline-only  allow outline-only candidate lessons on --write');
    console.log('  --retire-stale        with --all --write: mark published lessons of these branches that the new packs no longer contain as retired');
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
  const { toCatalogEntry, planCatalogSlugs } = require(path.join(ROOT, 'functions', 'b2c-logic'));
  const { normalizeQuestions } = require(path.join(ROOT, 'functions', 'practice-logic'));

  let lessons;
  try {
    lessons = collectLessons(options);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const approval = checkApproval(lessons, options);
  if (!approval) return 1;

  const entries = [];
  for (const lesson of lessons) {
    let entry;
    try {
      entry = toCatalogEntry(lesson);
    } catch (error) {
      console.error(`FAIL ${lesson.id}: ${error.message}`);
      return 1;
    }
    if (entry.semester && lesson.semester && String(entry.semester) !== String(lesson.semester)) {
      console.error(`FAIL ${lesson.id}: module label says semester ${entry.semester}, lesson says ${lesson.semester}`);
      return 1;
    }
    const bank = normalizeQuestions(lesson.practice, { lessonId: entry.id });
    if (!bank.questions.length) {
      console.error(`FAIL ${entry.id}: no usable practice questions: ${bank.errors.join('; ')}`);
      return 1;
    }
    entries.push({ entry, bank, lesson });
  }

  // One unique slug per lesson: sibling subtopics of a module share the base slug
  // (the slug is built from the module-level topic), and two lessons with one
  // slug means the signed-out teaser can play the wrong deck.
  const slugPlan = planCatalogSlugs(entries.map(({ entry }) => ({ id: entry.id, slug: entry.slug })));
  let suffixed = 0;
  for (const { entry } of entries) {
    const planned = slugPlan.get(entry.id) || entry.slug;
    if (planned !== entry.slug) suffixed += 1;
    entry.slug = planned;
  }

  const quality = { approved: 0, 'detailed-candidate': 0, 'outline-only': 0 };
  for (const { lesson } of entries) {
    const key = lesson.status === 'approved' ? 'approved'
      : lesson.sourceQuality === 'outline-only' ? 'outline-only' : 'detailed-candidate';
    quality[key] += 1;
  }
  const branches = new Map();
  for (const { entry } of entries) branches.set(entry.branch || '(none)', (branches.get(entry.branch || '(none)') || 0) + 1);
  console.log(`Validated ${entries.length} lesson(s):`);
  console.log(`  approved: ${quality.approved} · detailed candidate: ${quality['detailed-candidate']} · outline-only candidate: ${quality['outline-only']}`);
  console.log(`  branches: ${[...branches.entries()].map(([key, count]) => `${key} ${count}`).join(', ')}`);
  console.log(`  unique slugs: ${new Set(entries.map(({ entry }) => entry.slug)).size} (${suffixed} lesson(s) needed a stable suffix)`);
  if (entries.length <= 30) {
    for (const { entry, bank } of entries) {
      console.log(`  ${entry.id} · ${entry.topic} · ${entry.subject} · Sem ${entry.semester || '?'} · ${entry.durationLabel} · slug ${entry.slug} · ${bank.questions.length} questions`);
    }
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
      if (options.retireStale) {
        if (!options.all || options.semester || options.limit) {
          console.error('--retire-stale needs the full scope: use --all without --semester or --limit.');
          return 1;
        }
      }
      for (const [index, { entry, bank, lesson }] of entries.entries()) {
        const ref = db.collection(CATALOGUE).doc(entry.id);
        const existing = await ref.get();
        const version = existing.exists ? (Number(existing.data()?.version) || 1) + 1 : 1;
        await ref.set({
          ...entry,
          version,
          practiceCount: bank.questions.length,
          sourceQuality: lesson.sourceQuality || 'detailed',
          reviewNote: lesson.reviewNote || 'Owner-approved lesson.',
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
        if ((index + 1) % 250 === 0 || index + 1 === entries.length) {
          console.log(`published ${index + 1}/${entries.length} → ${CATALOGUE} + ${PRACTICE}`);
        }
      }
      if (options.retireStale) {
        const keepIds = entries.map(({ entry }) => entry.id);
        const seededBranches = [...new Set(entries.map(({ entry }) => entry.branch).filter(Boolean))];
        let retired = 0;
        for (const branch of seededBranches) {
          const snapshot = await db.collection(CATALOGUE).where('branch', '==', branch).get();
          const docs = snapshot.docs.map((doc) => ({ id: doc.id, ref: doc.ref, data: doc.data() }));
          for (const doc of staleLessons(docs, keepIds, [branch])) {
            await doc.ref.update({ status: 'retired', retiredAt: now, updatedAt: now,
              retiredReason: 'Replaced by a re-seed of the branch packs.' });
            retired += 1;
          }
        }
        console.log(`retired ${retired} stale lesson(s) not in the new packs (branches: ${seededBranches.join(', ')})`);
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

module.exports = { collectLessons, parseArgs, seedFiles, staleLessons };
