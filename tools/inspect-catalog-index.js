#!/usr/bin/env node
// tools/inspect-catalog-index.js
//
// What is actually in the live catalogue index? The Firestore console cannot
// answer that: it renders `courses` as "Map of ~2100 is too large to display",
// which hides whether that is 245 real courses, stale keys left by an older
// build, or a fragmented shelf of two-lesson "courses".
//
// This tool reads, never writes:
//
//   catalogIndex/summary          version, courses, showcase, featured, codes, size
//   catalogIndex/lessons-0…15     the held lesson cards and their byte sizes
//   prepCatalog (count only)      published documents, via an aggregation query
//
// and prints the numbers the console will not: how many courses exist, how many
// lessons each one holds, which courses are too thin to sell, and whether the
// summary is approaching the 1 MiB document limit.
//
//   node tools/inspect-catalog-index.js --serviceAccount=/path/key.json
//
// The key stays on your machine. Never commit it, never paste it into a chat.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const INDEX = 'catalogIndex';
const SUMMARY = 'summary';
const CATALOGUE = 'prepCatalog';
const SUMMARY_MAX_BYTES = 1024 * 1024; // Firestore's per-document limit
// A course needs roughly five lessons before a pass is worth selling; below that
// the runbook calls it "a refund waiting to happen".
const THIN_COURSE = 5;

function parseArgs(argv) {
  const options = { serviceAccount: null, top: 15, help: false };
  for (const arg of argv) {
    if (arg.startsWith('--serviceAccount=')) options.serviceAccount = arg.slice('--serviceAccount='.length);
    else if (arg.startsWith('--top=')) options.top = Math.max(1, Number(arg.slice('--top='.length)) || 15);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/**
 * Pure summary of an index, so the report can be tested without Firestore.
 *
 * `summary` is the raw `catalogIndex/summary` document (version, courses,
 * showcase, featured, codes) — `courses` may be a map or a serialised value.
 * `buckets` is `[{ index, bytes, lessons }]`, one entry per bucket document.
 */
function summariseIndex(summary, buckets = [], { expectedVersion = null, bucketCount = null } = {}) {
  const doc = summary && typeof summary === 'object' ? summary : {};
  const courses = Object.entries(doc.courses || {}).map(([key, value]) => ({
    key,
    program: String((value && value.program) || 'Unfiled'),
    subject: String((value && value.subject) || 'Unfiled'),
    branch: String((value && value.branch) || ''),
    count: Number(value && value.count) || 0,
    bySemester: Object.keys((value && value.bySemester) || {}).length,
  }));

  const counted = courses.reduce((sum, course) => sum + course.count, 0);
  const sizes = courses.map(course => course.count).sort((a, b) => a - b);
  const sum = sizes.reduce((total, n) => total + n, 0);
  const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;

  const byProgram = {};
  for (const course of courses) {
    byProgram[course.program] = (byProgram[course.program] || 0) + 1;
  }

  const bucketBytes = buckets.reduce((total, bucket) => total + (Number(bucket.bytes) || 0), 0);
  const bucketLessons = buckets.reduce((total, bucket) => total + (Number(bucket.lessons) || 0), 0);
  const biggestBucket = buckets.reduce((worst, bucket) => (
    (Number(bucket.bytes) || 0) > (Number(worst && worst.bytes) || 0) ? bucket : worst
  ), null);

  const summaryBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  const problems = [];

  if (expectedVersion !== null && Number(doc.version) !== Number(expectedVersion)) {
    problems.push(`the summary is version ${doc.version ?? 'missing'}, the code expects ${expectedVersion}`);
  }
  if (!Object.keys(doc.showcase || {}).length) {
    problems.push('showcase is empty — the storefront will not show a free lesson');
  }
  if (!Array.isArray(doc.featured) || !doc.featured.length) {
    problems.push('featured is empty — the storefront will not show its free strip');
  }
  if (!Object.keys(doc.codes || {}).length) {
    problems.push('codes is empty — the syllabus page will show no completed course codes');
  }
  if (summaryBytes > SUMMARY_MAX_BYTES * 0.8) {
    problems.push(`the summary is ${Math.round(summaryBytes / 1024)} KB, within sight of the 1 MiB document limit`);
  }
  if (bucketCount !== null && buckets.length !== bucketCount) {
    problems.push(`${buckets.length} bucket document(s) found, the code expects ${bucketCount}`);
  }
  if (counted && bucketLessons && counted !== bucketLessons) {
    problems.push(`courses count ${counted} lesson(s) but the buckets hold ${bucketLessons} — the summary and buckets disagree`);
  }

  return {
    version: doc.version ?? null,
    courses: courses.length,
    countedLessons: counted,
    bucketLessons,
    medianLessonsPerCourse: median,
    thinCourses: courses.filter(course => course.count < THIN_COURSE).length,
    singletonCourses: courses.filter(course => course.count === 1).length,
    programmes: Object.keys(byProgram).length,
    byProgram,
    showcaseProgrammes: Object.keys(doc.showcase || {}).length,
    featured: Array.isArray(doc.featured) ? doc.featured.length : 0,
    codeBranches: Object.keys(doc.codes || {}).length,
    summaryBytes,
    bucketBytes,
    biggestBucket,
    top: [...courses].sort((a, b) => b.count - a.count).slice(0, 10),
    thinnest: [...courses].sort((a, b) => a.count - b.count).slice(0, 10),
    averageLessonsPerCourse: courses.length ? Math.round((sum / courses.length) * 10) / 10 : 0,
    problems,
  };
}

function report(result, top) {
  const kb = bytes => `${Math.round(bytes / 1024)} KB`;
  console.log(`catalogIndex/${SUMMARY}`);
  console.log(`  version              ${result.version}`);
  console.log(`  courses              ${result.courses} (${result.programmes} programme(s))`);
  console.log(`  lessons counted      ${result.countedLessons} across courses, ${result.bucketLessons} in the buckets`);
  console.log(`  lessons per course   average ${result.averageLessonsPerCourse}, median ${result.medianLessonsPerCourse}`);
  console.log(`  thin courses         ${result.thinCourses} below ${THIN_COURSE} lessons (${result.singletonCourses} with exactly one)`);
  console.log(`  showcase / featured  ${result.showcaseProgrammes} free card(s) / ${result.featured} featured`);
  console.log(`  course codes         ${result.codeBranches} branch(es)`);
  console.log(`  summary size         ${kb(result.summaryBytes)} (limit 1024 KB)`);
  console.log(`  buckets              ${kb(result.bucketBytes)} total${result.biggestBucket ? `, largest ${result.biggestBucket.index}: ${kb(result.biggestBucket.bytes)}` : ''}`);

  if (Object.keys(result.byProgram).length) {
    console.log('\n  courses per programme');
    for (const [program, count] of Object.entries(result.byProgram).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${String(program).padEnd(24)} ${count}`);
    }
  }

  console.log(`\n  largest ${Math.min(top, result.top.length)} course(s)`);
  for (const course of result.top.slice(0, top)) {
    const label = [course.program, course.branch, course.subject].filter(Boolean).join(' · ');
    console.log(`    ${String(course.count).padStart(5)}  ${label}`);
  }

  if (result.thinnest.length) {
    console.log(`\n  thinnest ${Math.min(top, result.thinnest.length)} course(s) — each is a "course" a learner can open`);
    for (const course of result.thinnest.slice(0, top)) {
      const label = [course.program, course.branch, course.subject].filter(Boolean).join(' · ');
      console.log(`    ${String(course.count).padStart(5)}  ${label}`);
    }
  }

  if (result.problems.length) {
    console.log('\n  problems');
    for (const problem of result.problems) console.log(`    ! ${problem}`);
  } else {
    console.log('\n  No structural problems: version, free cards, featured strip, codes and bucket counts are all consistent.');
  }
  console.log('');
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log('Usage: node tools/inspect-catalog-index.js --serviceAccount=/path/key.json [--top=15]');
    console.log('Reads only: prints the live catalogue index. Writes nothing.');
    return 0;
  }
  if (!options.serviceAccount) {
    console.error('Point me at the service-account key: --serviceAccount=C:\\keys\\vriddhi-sa.json');
    console.error('The key stays on your machine. Never commit it.');
    return 1;
  }

  // Distinguish "wrong path" from "wrong contents": both used to print the same
  // message, which sent the reader looking for a corrupt key that was not there.
  if (!fs.existsSync(options.serviceAccount)) {
    console.error(`No file at ${options.serviceAccount}`);
    console.error('Point --serviceAccount= at the service-account JSON: Firebase console → Project settings → Service accounts → Generate new private key.');
    return 1;
  }
  let rawKey;
  try {
    rawKey = fs.readFileSync(options.serviceAccount, 'utf8');
  } catch (error) {
    console.error(`Could not read ${options.serviceAccount} (${error.code || error.name || 'error'}).`);
    return 1;
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawKey);
  } catch (_) {
    console.error(`${options.serviceAccount} is not JSON. A service-account key is a .json download, not the console page — generate a new private key and save it as a file.`);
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

  const { INDEX_BUCKETS, INDEX_VERSION, bucketName } = require(path.join(ROOT, 'functions', 'catalog-index-logic'));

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

  const index = db.collection(INDEX);
  const summarySnap = await index.doc(SUMMARY).get();
  if (!summarySnap.exists) {
    console.error('catalogIndex/summary does not exist. The next browse will rebuild it; call rebuildCatalogIndex to do it now.');
    return 1;
  }
  const summary = summarySnap.data();

  const buckets = [];
  for (let i = 0; i < INDEX_BUCKETS; i += 1) {
    const snap = await index.doc(bucketName(i)).get();
    const lessons = snap.exists ? Object.keys(snap.data().lessons || {}).length : 0;
    buckets.push({ index: bucketName(i), bytes: Buffer.byteLength(JSON.stringify(snap.exists ? snap.data() : {}), 'utf8'), lessons });
  }

  const result = summariseIndex(summary, buckets, { expectedVersion: INDEX_VERSION, bucketCount: INDEX_BUCKETS });

  // Aggregation query: billed as one read per 1,000 documents, not one per document.
  const published = await db.collection(CATALOGUE).where('status', '==', 'published').count().get();
  result.publishedDocuments = published.data().count;

  report(result, options.top);
  console.log(`  prepCatalog         ${result.publishedDocuments} published document(s)`);
  if (result.publishedDocuments !== result.countedLessons) {
    console.log(`    ! the index counts ${result.countedLessons} — run rebuildCatalogIndex if that is not temporary`);
  }
  console.log('');
  return 0;
}

if (require.main === module) {
  Promise.resolve(main(process.argv.slice(2)))
    .then(code => { process.exitCode = code; })
    .catch(error => {
      console.error(`Inspection failed: ${error.code || error.name || 'Error'}.`);
      process.exitCode = 1;
    });
}

module.exports = { summariseIndex, parseArgs };
