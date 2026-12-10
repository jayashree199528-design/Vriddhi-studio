#!/usr/bin/env node
// tools/validate-curriculum.js
//
// Validate one or more curriculum seed files with the same logic the Studio
// callables use. Run it before importing a file by hand, and in CI so a typo in
// `content/` cannot reach a publish button unnoticed.
//
// Usage:
//   node tools/validate-curriculum.js
//   node tools/validate-curriculum.js content/btech-cse-model-2024-sem1.json
//
// Exit code 1 means "do not import this"; warnings alone do not fail.

const fs = require('node:fs');
const path = require('node:path');
const {
  buildStructureSnapshot,
  buildTaxonomySnapshot,
  coverageReport,
  normalizeCurriculum,
  normalizeTaxonomy,
} = require('../functions/curriculum-logic');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIR = path.join(ROOT, 'content');

function seedFiles(argv) {
  if (argv.length) return argv.map((file) => path.resolve(file));
  if (!fs.existsSync(DEFAULT_DIR)) return [];
  return fs.readdirSync(DEFAULT_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(DEFAULT_DIR, name));
}

function describe(file) {
  return path.relative(ROOT, file) || file;
}

let failed = false;

const files = seedFiles(process.argv.slice(2));
if (!files.length) {
  console.error('No curriculum seed files found. Pass a path, or add one to content/.');
  process.exit(1);
}

for (const file of files) {
  const label = describe(file);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    failed = true;
    console.error(`FAIL ${label}`);
    console.error(`  not valid JSON: ${error.message}`);
    continue;
  }

  const normalized = normalizeCurriculum(raw);
  const taxonomy = normalizeTaxonomy(raw.taxonomy || {});
  const problems = [...normalized.errors, ...taxonomy.errors];
  const warnings = [...normalized.warnings, ...taxonomy.warnings];

  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${label}`);
  if (normalized.value?.curriculum?.id) {
    const coverage = coverageReport(normalized.value);
    console.log(`  ${normalized.value.curriculum.id} · ${normalized.value.terms.length} terms · ` +
      `${coverage.courses} courses · ${coverage.totals.modules} modules · ` +
      `${coverage.totals.topics} topics · ${coverage.totals.subtopics} subtopics`);
    console.log(`  coverage: ${coverage.claim}`);
  }
  for (const warning of warnings) console.log(`  warning: ${warning}`);
  for (const problem of problems) console.error(`  error: ${problem}`);

  if (!problems.length) {
    try {
      const structure = buildStructureSnapshot({
        value: normalized.value,
        taxonomy: taxonomy.value,
        version: 1,
        visibility: normalized.value.curriculum.visibility,
      });
      // The taxonomy snapshot only needs summaries; build one from the records
      // so a seed that would break publishing fails here, not in production.
      buildTaxonomySnapshot({
        taxonomy: taxonomy.value,
        curricula: [structure],
        version: 1,
      });
      console.log(`  snapshot: ${Math.round(Buffer.byteLength(JSON.stringify(structure)) / 1024)} KB`);
    } catch (error) {
      failed = true;
      console.error(`  error: ${error.message}`);
    }
  }

  if (problems.length) failed = true;
}

process.exit(failed ? 1 : 0);
