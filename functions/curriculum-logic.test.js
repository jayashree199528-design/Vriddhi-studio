// functions/curriculum-logic.test.js
//
// Pins the rules the curriculum catalogue exists to enforce:
//   - a term is data, not a regex over a module title;
//   - a verification without a reviewer, a date and a source is not a
//     verification;
//   - a lesson cannot be mapped to a course or outcome that does not exist;
//   - the published snapshot carries the honest coverage claim.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildStructureSnapshot,
  buildTaxonomySnapshot,
  contentHash,
  courseCoverage,
  coverageReport,
  makeCurriculumId,
  mapLesson,
  normalizeCurriculum,
  normalizeTaxonomy,
  resolveProgram,
} = require('./curriculum-logic');

const SEED_PATH = path.join(__dirname, '..', 'content', 'btech-cse-model-2024-sem1.json');

function seed() {
  return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
}

function minimal(overrides = {}) {
  return {
    curriculum: {
      id: 'generic-btech-cse-model-2024-v1',
      institutionId: 'generic',
      programId: 'btech',
      specializationId: 'btech-cse',
      versionLabel: 'MODEL-2024',
      schemeYear: 2024,
      termType: 'semester',
      termCount: 1,
      effectiveFrom: '2024-08-01',
      syllabus: { verified: false },
      ...overrides.curriculum,
    },
    terms: overrides.terms || [{ id: 'sem-1', ordinal: 1, label: 'Semester 1' }],
    courses: overrides.courses || [
      {
        id: 'cse101',
        code: 'CSE101',
        name: 'Problem Solving with C',
        termId: 'sem-1',
        credits: 4,
        kind: 'core',
        courseOutcomes: [{ id: 'co1', code: 'CO1', statement: 'Write a program.' }],
        modules: [
          {
            id: 'm1',
            ordinal: 1,
            name: 'Fundamentals',
            outcomeIds: ['co1'],
            topics: [{ id: 'm1-t1', name: 'Algorithms', subtopics: ['Flowcharts', 'Dry runs'] }],
          },
        ],
      },
    ],
  };
}

test('the repository seed is valid and its size matches the outline it claims', () => {
  const result = normalizeCurriculum(seed());
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.value.courses.length, 5);
  assert.equal(result.value.terms.length, 8);
  assert.equal(result.value.courses[0].termId, 'sem-1');
  const coverage = coverageReport(result.value);
  assert.equal(coverage.courses, 5);
  assert.equal(coverage.verified, 0, 'nothing in the seed has been checked against a syllabus source');
  assert.match(coverage.claim, /not fully checked/i, 'the claim must not imply coverage');
  assert.ok(coverage.totals.subtopics >= 150, 'the seed should carry real topic depth');
});

test('curriculum ids are deterministic and readable', () => {
  const id = makeCurriculumId({
    institutionId: 'Generic',
    programId: 'B.Tech',
    specializationId: 'btech-cse',
    scheme: 'MODEL 2024',
    version: 1,
  });
  // Display names are not ids: passing a display name through a slug is
  // allowed but produces a different (still valid) id. Canonical ids are the
  // lowercase programme/specialisation ids below.
  assert.equal(id, 'generic-b-tech-btech-cse-model-2024-v1');
  // The canonical lowercase ids are what the seed and the deployed data use.
  assert.equal(
    makeCurriculumId({ institutionId: 'generic', programId: 'btech', specializationId: 'btech-cse', scheme: 'MODEL-2024', version: 1 }),
    'generic-btech-cse-model-2024-v1'
  );
  assert.equal(
    makeCurriculumId({ institutionId: 'generic', programId: 'bcom', scheme: 'MODEL-2024', version: 2 }),
    'generic-bcom-model-2024-v2'
  );
});

test('a term is required data and cannot be inferred from a module name', () => {
  const payload = minimal();
  payload.courses[0].termId = 'sem-9';
  const result = normalizeCurriculum(payload);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /unknown term/i.test(error)), result.errors.join('; '));

  // The old catalogue derived "semester" from the module title, so "Module 3"
  // silently became Semester 3. The mapped display must use the term ordinal.
  const mapped = mapLesson(
    { curriculumId: 'generic-btech-cse-model-2024-v1', termId: 'sem-1', courseId: 'cse101', moduleId: 'm1', outcomeIds: ['co1'] },
    normalizeCurriculum(minimal()).value,
    { programs: [{ id: 'btech', name: 'B.E. / B.Tech', levelId: 'ug' }], specializations: [], institutions: [] }
  );
  assert.equal(mapped.ok, true, mapped.errors.join('; '));
  assert.equal(mapped.display.semester, '1');
  assert.equal(mapped.display.module, 'Module 1 · Fundamentals');
});

test('a verified syllabus needs a reviewer, a date and a source', () => {
  const payload = minimal();
  payload.courses[0].syllabus = { verified: true };
  const result = normalizeCurriculum(payload);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /marked verified but is missing/i.test(error)));

  const complete = minimal();
  complete.courses[0].syllabus = {
    verified: true,
    verifiedBy: 'uid-reviewer',
    verifiedAt: '2026-12-10',
    sourceRef: 'scheme-copy-2024.pdf',
  };
  const verified = normalizeCurriculum(complete);
  assert.equal(verified.ok, true, verified.errors.join('; '));
  assert.equal(courseCoverage(verified.value.courses[0]).state, 'verified');
  assert.match(coverageReport(verified.value).claim, /checked against a syllabus source/i);
});

test('duplicate ids and duplicate module ordinals are rejected', () => {
  const payload = minimal();
  payload.courses.push({ ...payload.courses[0], name: 'Duplicate' });
  const duplicateCourse = normalizeCurriculum(payload);
  assert.equal(duplicateCourse.ok, false);
  assert.ok(duplicateCourse.errors.some((error) => /share the id/i.test(error)));

  const ordinals = minimal();
  ordinals.courses[0].modules.push({ id: 'm2', ordinal: 1, name: 'Second', topics: [{ id: 'm2-t1', name: 'Topic' }] });
  const duplicateOrdinal = normalizeCurriculum(ordinals);
  assert.ok(duplicateOrdinal.errors.some((error) => /same ordinal/i.test(error)));
});

test('an outcome that no module maps to is reported as a warning', () => {
  const payload = minimal();
  payload.courses[0].courseOutcomes.push({ id: 'co2', code: 'CO2', statement: 'Explain pointers.' });
  const result = normalizeCurriculum(payload);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => /CO2 is not mapped to any module/i.test(warning)), result.warnings.join('; '));

  const unmapped = minimal();
  unmapped.courses[0].modules[0].outcomeIds = [];
  const none = normalizeCurriculum(unmapped);
  assert.ok(none.warnings.some((warning) => /no module maps to a course outcome/i.test(warning)));
});

test('a module cannot map to an outcome the course does not define', () => {
  const payload = minimal();
  payload.courses[0].modules[0].outcomeIds = ['co7'];
  const result = normalizeCurriculum(payload);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /unknown course outcome/i.test(error)));
});

test('topics need ids, names and a bounded number of subtopics', () => {
  const payload = minimal();
  payload.courses[0].modules[0].topics = [{ id: 'BAD ID', name: '', subtopics: Array.from({ length: 30 }, (_, i) => `s${i}`) }];
  const result = normalizeCurriculum(payload);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /lowercase hyphenated id/i.test(error)));
  assert.ok(result.errors.some((error) => /without a name/i.test(error)));
  assert.ok(result.errors.some((error) => /more than 25 subtopics/i.test(error)));
});

test('a published structure snapshot carries names, terms, modules and the honest claim', () => {
  const normalized = normalizeCurriculum(seed());
  const taxonomy = normalizeTaxonomy(seed().taxonomy);
  const snapshot = buildStructureSnapshot({
    value: normalized.value,
    taxonomy: taxonomy.value,
    version: 3,
    publishedAt: '2026-12-10T00:00:00.000Z',
    visibility: 'internal',
  });

  assert.equal(snapshot.status, 'published');
  assert.equal(snapshot.visibility, 'internal');
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.program.name, 'B.E. / B.Tech');
  assert.equal(snapshot.program.levelId, 'ug');
  assert.equal(snapshot.specialization.name, 'Computer Science and Engineering');
  assert.equal(snapshot.courses.length, 5);
  assert.equal(snapshot.terms[0].courseIds.length, 5);
  assert.equal(snapshot.courses[0].modules[0].topics[0].subtopics.length >= 3, true);
  assert.equal(snapshot.syllabus.verified, false);
  assert.match(snapshot.coverage.claim, /not fully checked/i);
  assert.equal(snapshot.coverage.verified, 0);
});

test('the snapshot refuses to exceed the document safety limit', () => {
  const taxonomy = normalizeTaxonomy(seed().taxonomy).value;
  const synthetic = {
    curriculum: {
      id: 'generic-btech-cse-huge-v1',
      institutionId: 'generic',
      programId: 'btech',
      specializationId: 'btech-cse',
      versionLabel: 'HUGE',
      schemeYear: 2024,
      termType: 'semester',
      termCount: 1,
      effectiveFrom: '2024-08-01',
      programOutcomes: [],
      syllabus: { verified: false, verifiedBy: '', verifiedAt: '', sourceRef: '', notes: '' },
    },
    terms: [{ id: 'sem-1', ordinal: 1, label: 'Semester 1' }],
    courses: Array.from({ length: 6 }, (_, courseIndex) => ({
      id: `c${courseIndex}`,
      code: `C${courseIndex}`,
      name: `Course ${courseIndex}`,
      termId: 'sem-1',
      credits: 4,
      kind: 'core',
      subjectGroup: 'Test',
      courseOutcomes: [],
      modules: Array.from({ length: 20 }, (_, moduleIndex) => ({
        id: `m${moduleIndex}`,
        ordinal: moduleIndex + 1,
        name: `Module ${moduleIndex}`,
        hours: 4,
        outcomeIds: [],
        topics: Array.from({ length: 20 }, (_, topicIndex) => ({
          id: `t${topicIndex}`,
          name: `Topic ${topicIndex}`,
          subtopics: Array.from({ length: 25 }, () => 'z'.repeat(160)),
        })),
      })),
    })),
  };
  assert.throws(
    () => buildStructureSnapshot({ value: synthetic, taxonomy }),
    /safety limit/i
  );
});

test('the taxonomy snapshot only lists the curricula it was given, with coverage', () => {
  const normalized = normalizeCurriculum(seed());
  const taxonomy = normalizeTaxonomy(seed().taxonomy);
  const structure = buildStructureSnapshot({ value: normalized.value, taxonomy: taxonomy.value, version: 1 });
  const snapshot = buildTaxonomySnapshot({
    taxonomy: taxonomy.value,
    curricula: [structure],
    version: 2,
    publishedAt: '2026-12-10T00:00:00.000Z',
  });

  assert.equal(snapshot.status, 'published');
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.programs.length, 8);
  assert.equal(snapshot.curricula.length, 1);
  assert.equal(snapshot.curricula[0].id, 'generic-btech-cse-model-2024-v1');
  assert.equal(snapshot.curricula[0].levelId, 'ug');
  assert.equal(snapshot.curricula[0].courseCount, 5);
  assert.equal(snapshot.curricula[0].syllabusVerified, false);
  assert.match(snapshot.curricula[0].coverage, /not fully checked/i);
});

test('a taxonomy with unknown parents or duplicate ids cannot be published', () => {
  const broken = normalizeTaxonomy({
    levels: [{ id: 'ug', name: 'Undergraduate' }],
    programs: [{ id: 'btech', name: 'B.Tech', levelId: 'pg' }],
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.some((error) => /unknown level/i.test(error)));

  const duplicate = normalizeTaxonomy({
    levels: [{ id: 'ug', name: 'One' }, { id: 'ug', name: 'Two' }],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((error) => /share the id/i.test(error)));
});

test('a legacy programme name resolves through aliases, and unknown ones stay unmapped', () => {
  const { value } = normalizeTaxonomy(seed().taxonomy);
  assert.equal(resolveProgram(value, 'B.E. / B.Tech').id, 'btech');
  assert.equal(resolveProgram(value, 'b.tech').id, 'btech');
  assert.equal(resolveProgram(value, 'Bachelor of Technology').id, 'btech');
  assert.equal(resolveProgram(value, 'B.Sc').id, 'bsc');
  assert.equal(resolveProgram(value, 'Diploma in Basket Weaving'), null);
});

test('lesson mapping refuses to point at a term, course or outcome that does not exist', () => {
  const normalized = normalizeCurriculum(minimal());
  const taxonomy = normalizeTaxonomy(seed().taxonomy).value;
  const base = { curriculumId: 'generic-btech-cse-model-2024-v1', termId: 'sem-1', courseId: 'cse101', moduleId: 'm1' };

  const missingCourse = mapLesson({ ...base, courseId: 'cse999' }, normalized.value, taxonomy);
  assert.equal(missingCourse.ok, false);
  assert.ok(missingCourse.errors.some((error) => /does not exist/i.test(error)));

  const wrongTerm = mapLesson({ ...base, termId: 'sem-2' }, normalized.value, taxonomy);
  assert.equal(wrongTerm.ok, false);

  const unknownOutcome = mapLesson({ ...base, outcomeIds: ['co9'] }, normalized.value, taxonomy);
  assert.equal(unknownOutcome.ok, false);
  assert.ok(unknownOutcome.errors.some((error) => /not a course outcome/i.test(error)));

  const wrongCurriculum = mapLesson({ ...base, curriculumId: 'other-curriculum' }, normalized.value, taxonomy);
  assert.equal(wrongCurriculum.ok, false);
});

test('mapped display fields match the strings the storefront already uses', () => {
  const normalized = normalizeCurriculum(seed());
  const taxonomy = normalizeTaxonomy(seed().taxonomy).value;
  const mapped = mapLesson(
    {
      levelId: 'ug',
      programId: 'btech',
      specializationId: 'btech-cse',
      institutionId: 'generic',
      curriculumId: 'generic-btech-cse-model-2024-v1',
      termId: 'sem-1',
      courseId: 'cse101',
      moduleId: 'm3',
      outcomeIds: ['co3'],
    },
    normalized.value,
    taxonomy
  );

  assert.equal(mapped.ok, true, mapped.errors.join('; '));
  assert.equal(mapped.display.program, 'B.E. / B.Tech');
  assert.equal(mapped.display.branch, undefined, 'the legacy branch field is not invented here');
  assert.equal(mapped.display.specialization, 'Computer Science and Engineering');
  assert.equal(mapped.display.subject, 'Problem Solving with C');
  assert.equal(mapped.display.semester, '1');
  assert.equal(mapped.display.module, 'Module 3 · Arrays and Strings');
  assert.equal(mapped.display.outcomeSummary[0].code, 'CO3');
});

test('content hashing is order-insensitive but content-sensitive', () => {
  const left = { a: 1, b: { c: 2, d: [3, 4] } };
  const right = { b: { d: [3, 4], c: 2 }, a: 1 };
  assert.equal(contentHash(left), contentHash(right));
  assert.notEqual(contentHash(left), contentHash({ ...left, a: 2 }));
});

test('term types other than semester are modelled by the same fields', () => {
  const annual = normalizeCurriculum({
    curriculum: {
      id: 'generic-bcom-model-2024-v1',
      institutionId: 'generic',
      programId: 'bcom',
      versionLabel: 'MODEL-2024',
      schemeYear: 2024,
      termType: 'annual',
      termCount: 3,
      effectiveFrom: '2024-08-01',
    },
    terms: [
      { id: 'year-1', ordinal: 1, label: 'Year 1' },
      { id: 'year-2', ordinal: 2, label: 'Year 2' },
      { id: 'year-3', ordinal: 3, label: 'Year 3' },
    ],
    courses: [{ id: 'com101', code: 'COM101', name: 'Financial Accounting', termId: 'year-1', credits: 4, modules: [] }],
  });
  assert.equal(annual.ok, true, annual.errors.join('; '));
  assert.equal(annual.value.curriculum.termType, 'annual');
  assert.equal(annual.value.terms[2].label, 'Year 3');
});
