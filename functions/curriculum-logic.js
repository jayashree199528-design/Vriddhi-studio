// functions/curriculum-logic.js
//
// Pure decision logic for the curriculum catalogue.
//
// The curriculum is the spine of the product: level → programme → specialisation
// → institution → curriculum version → term → course → module → topic. A lesson,
// a question and a purchase scope all hang off those ids. Nothing here touches
// Firestore, the clock or the network, exactly like b2c-logic.js, so the rules
// that decide "which semester is this?" and "may this syllabus be called
// verified?" are unit-testable without an emulator.
//
// The rule this file exists to enforce: a curriculum may only CLAIM coverage
// that a human recorded as checked. Drafts can hold whatever an author typed;
// a published snapshot carries `syllabusVerified` only when the audit fields are
// present, and the UI must read that flag rather than infer quality from counts.

const crypto = require('node:crypto');

// ── vocabulary ───────────────────────────────────────────────────────────────

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TERM_TYPES = ['semester', 'trimester', 'annual'];
const COURSE_KINDS = ['core', 'elective', 'lab', 'ability', 'project'];
const INSTITUTION_TYPES = ['generic', 'university', 'autonomous', 'college', 'board'];
const COVERAGE_STATES = ['none', 'partial', 'verified'];
const VISIBILITY = ['internal', 'public'];
const BLOOM_LEVELS = ['remember', 'understand', 'apply', 'analyse', 'evaluate', 'create'];

// Caps are validation, not UI suggestions: they bound the published snapshot to
// a single Firestore document (1 MiB) and keep every Studio read predictable.
const LIMITS = {
  terms: 20,
  courses: 160,
  modules: 40,
  topics: 40,
  subtopics: 25,
  outcomes: 40,
  aliases: 20,
  snapshotBytes: 800_000,
};

const MAX_NAME = 180;
const MAX_CODE = 24;
const MAX_STATEMENT = 400;
const MAX_NOTES = 1_200;

// ── small helpers ────────────────────────────────────────────────────────────

function text(value, max = MAX_NAME) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function slugify(value, max = 80) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

function isId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function assertId(value, label) {
  if (!isId(value)) {
    throw new Error(`${label} must be a lowercase id such as "btech-cse" (letters, digits and hyphens).`);
  }
  return value;
}

function unique(values) {
  return [...new Set(values)];
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

function hasDuplicateIds(items) {
  const seen = new Set();
  const duplicates = [];
  for (const item of items) {
    const id = item?.id;
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  return unique(duplicates);
}

/**
 * Deterministic curriculum id. Keeping it human-readable means an owner can
 * point at a log line and know which syllabus it refers to, while publishing a
 * new revision creates a NEW id instead of silently changing the meaning of an
 * id that lessons and purchases already reference.
 */
function makeCurriculumId({ institutionId, programId, specializationId, scheme, version = 1 }) {
  const program = slugify(programId, 40);
  const specialization = slugify(specializationId, 40);
  // "btech" + "btech-cse" would read "btech-btech-cse"; the specialised id
  // already names its programme, so only add what is not already there.
  const specializationPart = specialization.startsWith(`${program}-`)
    ? specialization.slice(program.length + 1)
    : specialization;
  const parts = [slugify(institutionId, 40), program, specializationPart, slugify(scheme, 40), `v${clampInt(version, 1, 1, 99)}`]
    .filter(Boolean);
  return parts.join('-').slice(0, 96);
}

// ── taxonomy ─────────────────────────────────────────────────────────────────

function normalizeAliases(value) {
  return unique(list(value).map((alias) => text(alias, 80)).filter(Boolean)).slice(0, LIMITS.aliases);
}

function normalizeTaxonomy(raw) {
  const errors = [];
  const warnings = [];
  const source = raw && typeof raw === 'object' ? raw : {};

  const levels = list(source.levels).map((level, index) => ({
    id: text(level?.id, 64),
    name: text(level?.name, 80),
    order: clampInt(level?.order, index + 1, 1, 99),
    description: text(level?.description, 240),
    status: level?.status === 'hidden' ? 'hidden' : 'published',
  }));

  const programs = list(source.programs).map((program, index) => ({
    id: text(program?.id, 64),
    levelId: text(program?.levelId, 64),
    name: text(program?.name, 120),
    degreeType: text(program?.degreeType, 40),
    durationTerms: clampInt(program?.durationTerms, 8, 1, 20),
    order: clampInt(program?.order, index + 1, 1, 999),
    aliases: normalizeAliases(program?.aliases),
    status: program?.status === 'hidden' ? 'hidden' : 'published',
  }));

  const specializations = list(source.specializations).map((specialization, index) => ({
    id: text(specialization?.id, 64),
    programId: text(specialization?.programId, 64),
    name: text(specialization?.name, 120),
    order: clampInt(specialization?.order, index + 1, 1, 999),
    aliases: normalizeAliases(specialization?.aliases),
    status: specialization?.status === 'hidden' ? 'hidden' : 'published',
  }));

  const institutions = list(source.institutions).map((institution) => ({
    id: text(institution?.id, 64),
    name: text(institution?.name, 140),
    type: INSTITUTION_TYPES.includes(institution?.type) ? institution.type : 'generic',
    aliases: normalizeAliases(institution?.aliases),
    status: institution?.status === 'hidden' ? 'hidden' : 'published',
  }));

  const levelIds = new Set(levels.map((level) => level.id));
  const programIds = new Set(programs.map((program) => program.id));

  for (const [label, items] of [['level', levels], ['programme', programs], ['specialisation', specializations], ['institution', institutions]]) {
    if (!items.length) warnings.push(`No ${label} is defined yet.`);
    for (const item of items) {
      if (!isId(item.id)) errors.push(`${label} "${item.name || item.id || '(unnamed)'}" needs a valid id.`);
      if (!item.name) errors.push(`${label} "${item.id || '(unnamed)'}" needs a name.`);
    }
    for (const duplicate of hasDuplicateIds(items)) errors.push(`Two ${label}s share the id "${duplicate}".`);
  }

  for (const program of programs) {
    if (program.levelId && !levelIds.has(program.levelId)) {
      errors.push(`Programme "${program.id}" names an unknown level "${program.levelId}".`);
    }
    if (!program.levelId) errors.push(`Programme "${program.id}" needs a level.`);
  }
  for (const specialization of specializations) {
    if (!programIds.has(specialization.programId)) {
      errors.push(`Specialisation "${specialization.id}" names an unknown programme "${specialization.programId}".`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    value: { levels, programs, specializations, institutions },
  };
}

/**
 * Find the programme a legacy free-text value belongs to.
 * Exact id, exact name, then any alias — case and punctuation insensitive, so
 * "b.e. / b.tech" keeps resolving to B.Tech after a rename. Returns null rather
 * than guessing: an unknown programme must stay visibly unmapped.
 */
function resolveProgram(taxonomy, value) {
  const needle = slugify(value, 80);
  if (!needle) return null;
  const programs = list(taxonomy?.programs);
  for (const program of programs) {
    if (slugify(program.id, 80) === needle || slugify(program.name, 80) === needle) return program;
  }
  for (const program of programs) {
    if (normalizeAliases(program.aliases).some((alias) => slugify(alias, 80) === needle)) return program;
  }
  return null;
}

function resolveSpecialization(taxonomy, value, programId = '') {
  const needle = slugify(value, 80);
  if (!needle) return null;
  const matches = list(taxonomy?.specializations).filter(
    (specialization) => !programId || specialization.programId === programId
  );
  for (const specialization of matches) {
    if (slugify(specialization.id, 80) === needle || slugify(specialization.name, 80) === needle) return specialization;
  }
  for (const specialization of matches) {
    if (normalizeAliases(specialization.aliases).some((alias) => slugify(alias, 80) === needle)) return specialization;
  }
  return null;
}

// ── curriculum payload ───────────────────────────────────────────────────────

function normalizeOutcome(raw, index, type = 'co') {
  return {
    id: text(raw?.id, 40) || `co${index + 1}`,
    code: text(raw?.code, 24) || `CO${index + 1}`,
    statement: text(raw?.statement, MAX_STATEMENT),
    ...(type === 'po' ? { type: 'po' } : {}),
    ...(BLOOM_LEVELS.includes(raw?.bloom) ? { bloom: raw.bloom } : {}),
  };
}

function normalizeSyllabus(raw, label) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const verified = source.verified === true;
  const syllabus = {
    verified,
    verifiedBy: text(source.verifiedBy, 128),
    verifiedAt: verified ? text(source.verifiedAt, 40) : '',
    sourceRef: text(source.sourceRef, 240),
    notes: text(source.notes, MAX_NOTES),
  };
  if (verified && (!syllabus.verifiedBy || !syllabus.verifiedAt || !syllabus.sourceRef)) {
    return {
      syllabus,
      error: `${label} is marked verified but is missing the reviewer, the date or the syllabus source. ` +
        'A verification without evidence is not a verification.',
    };
  }
  return { syllabus, error: null };
}

function normalizeTopic(raw, index, moduleLabel, errors = []) {
  const rawSubtopics = unique(list(raw?.subtopics).map((subtopic) => text(subtopic, 160)).filter(Boolean));
  if (rawSubtopics.length > LIMITS.subtopics) {
    errors.push(`${moduleLabel} · topic "${text(raw?.name, 80) || '(unnamed)'}" has more than ${LIMITS.subtopics} subtopics.`);
  }
  const subtopics = rawSubtopics.slice(0, LIMITS.subtopics);
  return {
    id: text(raw?.id, 64) || `${slugify(raw?.name, 40)}`.slice(0, 64),
    name: text(raw?.name, MAX_NAME),
    subtopics,
    order: clampInt(raw?.order, index + 1, 1, 999),
  };
}

function normalizeModule(raw, index, courseId, outcomeIds, errors = []) {
  const label = `Module ${index + 1} of ${courseId || 'the course'}`;
  if (list(raw?.topics).length > LIMITS.topics) {
    errors.push(`${label} has more than ${LIMITS.topics} topics.`);
  }
  const topics = list(raw?.topics)
    .slice(0, LIMITS.topics)
    .map((topic, topicIndex) => normalizeTopic(topic, topicIndex, label, errors));
  const referenced = unique(list(raw?.outcomeIds).map((id) => text(id, 40)).filter(Boolean));
  return {
    id: text(raw?.id, 64) || `m${index + 1}`,
    ordinal: clampInt(raw?.ordinal, index + 1, 1, LIMITS.modules),
    name: text(raw?.name, MAX_NAME),
    hours: clampInt(raw?.hours, 0, 0, 200),
    outcomeIds: referenced,
    topics,
    ...(referenced.some((id) => !outcomeIds.has(id))
      ? { unknownOutcomeIds: referenced.filter((id) => !outcomeIds.has(id)) }
      : {}),
  };
}

function normalizeCourse(raw, index, errors = []) {
  const id = text(raw?.id, 64);
  const label = `Course "${id || raw?.name || `#${index + 1}`}"`;
  const { syllabus, error: syllabusError } = normalizeSyllabus(raw?.syllabus, label);
  const courseOutcomes = list(raw?.courseOutcomes)
    .slice(0, LIMITS.outcomes)
    .map((outcome, outcomeIndex) => normalizeOutcome(outcome, outcomeIndex, 'co'));
  const outcomeIds = new Set(courseOutcomes.map((outcome) => outcome.id));
  if (list(raw?.modules).length > LIMITS.modules) {
    errors.push(`${label} has more than ${LIMITS.modules} modules.`);
  }
  const modules = list(raw?.modules)
    .slice(0, LIMITS.modules)
    .map((module, moduleIndex) => normalizeModule(module, moduleIndex, id, outcomeIds, errors));

  return {
    course: {
      id,
      code: text(raw?.code, MAX_CODE),
      name: text(raw?.name, 200),
      termId: text(raw?.termId, 64),
      credits: clampInt(raw?.credits, 0, 0, 20),
      kind: COURSE_KINDS.includes(raw?.kind) ? raw.kind : 'core',
      subjectGroup: text(raw?.subjectGroup, 120) || text(raw?.name, 120),
      courseOutcomes,
      moduleCount: modules.length,
      syllabus,
      modules,
    },
    syllabusError,
  };
}

/**
 * Validate and normalise one editable curriculum: the version record plus its
 * terms and courses. Modules and their topics/subtopics are embedded in the
 * course document because they are always read together — a separate
 * subcollection would turn one Studio screen into an N+1 query.
 *
 * Returns a best-effort value alongside the errors so the Studio can show what
 * it understood while refusing to save an invalid structure.
 */
function normalizeCurriculum(raw) {
  const errors = [];
  const warnings = [];
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawCurriculum = source.curriculum && typeof source.curriculum === 'object' ? source.curriculum : source;

  const schemeYear = clampInt(rawCurriculum.schemeYear, 0, 1900, 2100);
  const termType = TERM_TYPES.includes(rawCurriculum.termType) ? rawCurriculum.termType : 'semester';
  const derivedId = makeCurriculumId({
    institutionId: rawCurriculum.institutionId,
    programId: rawCurriculum.programId,
    specializationId: rawCurriculum.specializationId,
    scheme: rawCurriculum.versionLabel || schemeYear,
    version: rawCurriculum.idVersion || 1,
  });
  const { syllabus, error: syllabusError } = normalizeSyllabus(rawCurriculum.syllabus, 'The curriculum');

  const curriculum = {
    id: text(rawCurriculum.id, 96) || derivedId,
    institutionId: text(rawCurriculum.institutionId, 64),
    programId: text(rawCurriculum.programId, 64),
    specializationId: text(rawCurriculum.specializationId, 64) || '',
    versionLabel: text(rawCurriculum.versionLabel, 40),
    schemeYear,
    termType,
    termCount: clampInt(rawCurriculum.termCount, 0, 1, LIMITS.terms),
    effectiveFrom: text(rawCurriculum.effectiveFrom, 40),
    effectiveTo: text(rawCurriculum.effectiveTo, 40),
    programOutcomes: list(rawCurriculum.programOutcomes)
      .slice(0, LIMITS.outcomes)
      .map((outcome, index) => normalizeOutcome(outcome, index, 'po')),
    syllabus,
    visibility: VISIBILITY.includes(rawCurriculum.visibility) ? rawCurriculum.visibility : 'internal',
  };

  for (const field of ['id', 'institutionId', 'programId', 'versionLabel']) {
    if (!curriculum[field]) errors.push(`The curriculum needs ${field === 'id' ? 'an id' : `a ${field}`}.`);
  }
  if (!isId(curriculum.id)) errors.push(`Curriculum id "${curriculum.id}" must be a lowercase hyphenated id.`);
  if (curriculum.specializationId && !isId(curriculum.specializationId)) {
    errors.push('The specialisation id must be lowercase and hyphenated.');
  }
  if (curriculum.schemeYear < 1900) errors.push('Add the scheme year (for example 2024).');
  if (!curriculum.effectiveFrom) warnings.push('No effective-from date: buyers cannot tell which batch this scheme belongs to.');
  if (syllabusError) errors.push(syllabusError);
  if (!curriculum.versionLabel) errors.push('Add a version label such as "R2024" or "MODEL-2024".');

  if (list(source.terms).length > LIMITS.terms) errors.push(`A curriculum may hold at most ${LIMITS.terms} terms.`);
  const terms = list(source.terms).slice(0, LIMITS.terms).map((term, index) => ({
    id: text(term?.id, 64) || `term-${index + 1}`,
    ordinal: clampInt(term?.ordinal, index + 1, 1, LIMITS.terms),
    label: text(term?.label, 60) || `Term ${index + 1}`,
    name: text(term?.name, 120),
  }));

  if (terms.length && terms.length !== curriculum.termCount) {
    warnings.push(`termCount is ${curriculum.termCount} but ${terms.length} term(s) are defined.`);
  }
  for (const term of terms) {
    if (!isId(term.id)) errors.push(`Term "${term.label}" needs a lowercase hyphenated id.`);
  }
  for (const duplicate of hasDuplicateIds(terms)) errors.push(`Two terms share the id "${duplicate}".`);
  const ordinals = terms.map((term) => term.ordinal);
  if (new Set(ordinals).size !== ordinals.length) errors.push('Two terms share the same ordinal.');
  const termIds = new Set(terms.map((term) => term.id));

  const normalizedCourses = list(source.courses)
    .slice(0, LIMITS.courses)
    .map((course, index) => normalizeCourse(course, index, errors));
  const courses = normalizedCourses.map((entry) => entry.course);
  for (const entry of normalizedCourses) {
    if (entry.syllabusError) errors.push(entry.syllabusError);
  }

  if (!courses.length) errors.push('A curriculum needs at least one course.');
  if (list(source.courses).length > LIMITS.courses) errors.push(`A curriculum may hold at most ${LIMITS.courses} courses.`);
  for (const duplicate of hasDuplicateIds(courses)) errors.push(`Two courses share the id "${duplicate}".`);

  for (const course of courses) {
    const label = `Course "${course.code || course.name || course.id}"`;
    if (!isId(course.id)) errors.push(`${label} needs a lowercase hyphenated id.`);
    if (!course.name) errors.push(`${label} needs a name.`);
    if (!course.code) warnings.push(`${label} has no course code; the outline will show its name only.`);
    if (!termIds.has(course.termId)) errors.push(`${label} is filed under an unknown term "${course.termId}".`);
    if (!course.modules.length) warnings.push(`${label} has no modules yet, so it cannot be browsed as a syllabus.`);

    for (const duplicate of hasDuplicateIds(course.modules)) errors.push(`${label} has two modules with the id "${duplicate}".`);
    const ordinalsForCourse = course.modules.map((module) => module.ordinal);
    if (new Set(ordinalsForCourse).size !== ordinalsForCourse.length) errors.push(`${label} has two modules with the same ordinal.`);

    const mappedOutcomes = new Set(course.modules.flatMap((module) => module.outcomeIds));
    for (const outcome of course.courseOutcomes) {
      if (!mappedOutcomes.has(outcome.id)) {
        warnings.push(`${label}: outcome ${outcome.code || outcome.id} is not mapped to any module.`);
      }
    }
    if (course.courseOutcomes.length && course.modules.length && !course.modules.some((module) => module.outcomeIds.length)) {
      warnings.push(`${label}: no module maps to a course outcome, so the outcome coverage is unrecorded.`);
    }

    for (const module of course.modules) {
      const moduleLabel = `${label} · ${module.name || module.id}`;
      if (!module.name) errors.push(`${moduleLabel} needs a name.`);
      if (module.unknownOutcomeIds?.length) {
        errors.push(`${moduleLabel} maps to unknown course outcome(s): ${module.unknownOutcomeIds.join(', ')}.`);
      }
      if (module.topics.length < 1) warnings.push(`${moduleLabel} has no topics yet.`);
      for (const duplicate of hasDuplicateIds(module.topics)) errors.push(`${moduleLabel} has two topics with the id "${duplicate}".`);
      for (const topic of module.topics) {
        if (!topic.name) errors.push(`${moduleLabel} has a topic without a name.`);
        if (!isId(topic.id)) errors.push(`Topic "${topic.name || '(unnamed)'}" needs a lowercase hyphenated id.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    value: { curriculum, terms, courses },
  };
}

/** Throw a single actionable error when a curriculum cannot be published. */
function assertPublishableCurriculum(normalized) {
  if (!normalized || !normalized.ok) {
    const problems = (normalized?.errors || ['The curriculum is not valid.']).slice(0, 8);
    throw new Error(`This curriculum cannot be published yet: ${problems.join('; ')}.`);
  }
  const { curriculum, terms, courses } = normalized.value;
  if (!terms.length) throw new Error('This curriculum has no terms, so there is nothing to publish.');
  if (!courses.length) throw new Error('This curriculum has no courses, so there is nothing to publish.');
  return normalized.value;
}

// ── coverage ─────────────────────────────────────────────────────────────────

/**
 * Coverage is a claim about checked work, not about volume.
 *
 *   none     — no modules recorded
 *   partial  — modules exist, but no one recorded a syllabus check
 *   verified — modules exist AND the audit fields are present
 *
 * A published curriculum with unverified courses is allowed and is labelled
 * exactly that; the storefront must never upgrade "partial" to "covered".
 */
function courseCoverage(course) {
  const modules = list(course?.modules);
  const verified = course?.syllabus?.verified === true &&
    Boolean(course.syllabus.verifiedBy) && Boolean(course.syllabus.verifiedAt) && Boolean(course.syllabus.sourceRef);
  if (!modules.length) {
    return { state: 'none', label: 'No modules yet', modules: 0, topics: 0, subtopics: 0 };
  }
  const topics = modules.reduce((total, module) => total + list(module.topics).length, 0);
  const subtopics = modules.reduce(
    (total, module) => total + list(module.topics).reduce((count, topic) => count + list(topic.subtopics).length, 0),
    0
  );
  return {
    state: verified ? 'verified' : 'partial',
    label: verified ? 'Syllabus checked' : 'Not checked',
    modules: modules.length,
    topics,
    subtopics,
  };
}

function coverageReport(normalized) {
  const { curriculum, courses } = normalized?.value || normalized || {};
  const perCourse = list(courses).map((course) => ({
    courseId: course.id,
    code: course.code,
    name: course.name,
    ...courseCoverage(course),
  }));
  const totals = perCourse.reduce(
    (sum, course) => ({
      modules: sum.modules + course.modules,
      topics: sum.topics + course.topics,
      subtopics: sum.subtopics + course.subtopics,
    }),
    { modules: 0, topics: 0, subtopics: 0 }
  );
  const verified = perCourse.filter((course) => course.state === 'verified').length;
  const partial = perCourse.filter((course) => course.state === 'partial').length;
  return {
    curriculumId: curriculum?.id || '',
    courses: perCourse.length,
    verified,
    partial,
    none: perCourse.length - verified - partial,
    totals,
    // The only sentence the product may show about coverage.
    claim: verified === perCourse.length && perCourse.length > 0
      ? `All ${perCourse.length} courses checked against a syllabus source.`
      : `This syllabus is modelled but not fully checked: ${verified} of ${perCourse.length} courses verified.`,
    byCourse: perCourse,
  };
}

// ── lesson mapping ───────────────────────────────────────────────────────────

function normalizeMapping(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    levelId: text(source.levelId, 64),
    programId: text(source.programId, 64),
    specializationId: text(source.specializationId, 64),
    institutionId: text(source.institutionId, 64),
    curriculumId: text(source.curriculumId, 96),
    termId: text(source.termId, 64),
    courseId: text(source.courseId, 64),
    moduleId: text(source.moduleId, 64),
    outcomeIds: unique(list(source.outcomeIds).map((id) => text(id, 40)).filter(Boolean)),
  };
}

/**
 * Validate a lesson's place in the curriculum and derive the display fields the
 * student storefront already uses.
 *
 * Mapping is optional: an unmapped legacy lesson keeps its hand-entered strings.
 * But a mapping that HAS ids must resolve, otherwise a lesson can be published
 * pointing at a semester that no longer exists.
 */
function mapLesson(mappingInput, normalized, taxonomy) {
  const mapping = normalizeMapping(mappingInput);
  const errors = [];
  const { curriculum, terms, courses } = normalized?.value || normalized || { courses: [], terms: [], curriculum: {} };
  const term = list(terms).find((item) => item.id === mapping.termId) || null;
  const course = list(courses).find((item) => item.id === mapping.courseId) || null;
  const module = course ? list(course.modules).find((item) => item.id === mapping.moduleId) || null : null;

  if (!mapping.curriculumId) errors.push('Choose a curriculum before mapping this lesson.');
  if (!mapping.termId) errors.push('Choose a term.');
  if (!mapping.courseId) errors.push('Choose a course.');
  if (mapping.curriculumId && curriculum?.id && mapping.curriculumId !== curriculum.id) {
    errors.push(`This lesson points at curriculum "${mapping.curriculumId}" but the loaded curriculum is "${curriculum.id}".`);
  }
  if (mapping.institutionId && curriculum?.institutionId && mapping.institutionId !== curriculum.institutionId) {
    errors.push('The institution does not match the curriculum.');
  }
  if (mapping.programId && curriculum?.programId && mapping.programId !== curriculum.programId) {
    errors.push('The programme does not match the curriculum.');
  }
  if (mapping.termId && !term) errors.push(`Term "${mapping.termId}" does not exist in this curriculum.`);
  if (mapping.courseId && !course) errors.push(`Course "${mapping.courseId}" does not exist in this curriculum.`);
  if (course && term && course.termId !== term.id) {
    errors.push(`Course "${course.name}" belongs to a different term than the one selected.`);
  }
  if (mapping.moduleId && !module) errors.push(`Module "${mapping.moduleId}" does not exist in this course.`);

  const courseOutcomeIds = new Set(list(course?.courseOutcomes).map((outcome) => outcome.id));
  for (const outcomeId of mapping.outcomeIds) {
    if (!courseOutcomeIds.has(outcomeId)) errors.push(`Outcome "${outcomeId}" is not a course outcome of this course.`);
  }

  const program = list(taxonomy?.programs).find((item) => item.id === curriculum?.programId) || null;
  const specialization = list(taxonomy?.specializations).find((item) => item.id === curriculum?.specializationId) || null;
  const institution = list(taxonomy?.institutions).find((item) => item.id === curriculum?.institutionId) || null;

  return {
    ok: errors.length === 0,
    errors,
    mapping,
    term,
    course,
    module,
    display: {
      levelId: program?.levelId || mapping.levelId,
      programId: curriculum?.programId || mapping.programId,
      program: program?.name || '',
      specializationId: curriculum?.specializationId || '',
      specialization: specialization?.name || '',
      institutionId: curriculum?.institutionId || mapping.institutionId,
      institution: institution?.name || '',
      curriculumId: curriculum?.id || mapping.curriculumId,
      curriculumVersion: curriculum?.versionLabel || '',
      termId: term?.id || mapping.termId,
      termNumber: term?.ordinal ?? null,
      termLabel: term?.label || '',
      semester: term ? String(term.ordinal) : '',
      courseId: course?.id || mapping.courseId,
      courseCode: course?.code || '',
      subject: course?.name || '',
      moduleId: module?.id || mapping.moduleId,
      moduleOrdinal: module?.ordinal ?? null,
      moduleName: module?.name || '',
      module: module ? `Module ${module.ordinal} · ${module.name}` : '',
      outcomeSummary: list(course?.courseOutcomes)
        .filter((outcome) => mapping.outcomeIds.includes(outcome.id))
        .map((outcome) => ({ id: outcome.id, code: outcome.code, statement: outcome.statement })),
    },
  };
}

// ── published snapshots ──────────────────────────────────────────────────────

/**
 * Compile the published structure for one curriculum. This is what the Studio
 * preview and (later) the public outline page read: one document, one read,
 * no joins. It carries no authoring fields and no draft-only prose.
 */
function buildStructureSnapshot({ value, taxonomy, version = 1, publishedAt = null, visibility = 'internal' }) {
  const { curriculum, terms, courses } = value;
  const program = list(taxonomy?.programs).find((item) => item.id === curriculum.programId) || null;
  const specialization = list(taxonomy?.specializations).find((item) => item.id === curriculum.specializationId) || null;
  const institution = list(taxonomy?.institutions).find((item) => item.id === curriculum.institutionId) || null;
  const coverage = coverageReport(value);

  const snapshot = {
    status: 'published',
    visibility: VISIBILITY.includes(visibility) ? visibility : 'internal',
    version,
    curriculumId: curriculum.id,
    versionLabel: curriculum.versionLabel,
    schemeYear: curriculum.schemeYear,
    termType: curriculum.termType,
    termCount: curriculum.termCount,
    effectiveFrom: curriculum.effectiveFrom,
    institution: { id: curriculum.institutionId, name: institution?.name || curriculum.institutionId },
    program: { id: curriculum.programId, name: program?.name || curriculum.programId, levelId: program?.levelId || '' },
    specialization: curriculum.specializationId
      ? { id: curriculum.specializationId, name: specialization?.name || curriculum.specializationId }
      : null,
    syllabus: {
      verified: curriculum.syllabus.verified,
      verifiedBy: curriculum.syllabus.verifiedBy,
      verifiedAt: curriculum.syllabus.verifiedAt,
      sourceRef: curriculum.syllabus.sourceRef,
      notes: curriculum.syllabus.notes,
    },
    programOutcomes: list(curriculum.programOutcomes).map((outcome) => ({
      id: outcome.id,
      code: outcome.code,
      statement: outcome.statement,
    })),
    coverage: {
      claim: coverage.claim,
      verified: coverage.verified,
      partial: coverage.partial,
      none: coverage.none,
      courses: coverage.courses,
      modules: coverage.totals.modules,
      topics: coverage.totals.topics,
      subtopics: coverage.totals.subtopics,
    },
    terms: terms.map((term) => ({
      id: term.id,
      ordinal: term.ordinal,
      label: term.label,
      courseIds: courses.filter((course) => course.termId === term.id).map((course) => course.id),
    })),
    courses: courses.map((course) => ({
      id: course.id,
      code: course.code,
      name: course.name,
      termId: course.termId,
      credits: course.credits,
      kind: course.kind,
      subjectGroup: course.subjectGroup,
      moduleCount: course.modules.length,
      coverage: courseCoverage(course).state,
      outcomeIds: course.courseOutcomes.map((outcome) => outcome.id),
      modules: course.modules.map((module) => ({
        id: module.id,
        ordinal: module.ordinal,
        name: module.name,
        hours: module.hours,
        outcomeIds: module.outcomeIds,
        topics: module.topics.map((topic) => ({
          id: topic.id,
          name: topic.name,
          subtopics: topic.subtopics,
        })),
      })),
    })),
    publishedAt,
  };

  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (bytes > LIMITS.snapshotBytes) {
    throw new Error(
      `The published outline would be ${Math.round(bytes / 1024)} KB, over the ${Math.round(LIMITS.snapshotBytes / 1024)} KB safety limit. ` +
      'Split the curriculum by programme or reduce topics per course.'
    );
  }
  return snapshot;
}

/**
 * Compile the public taxonomy snapshot. Only published curricula appear, and a
 * curriculum summary carries its coverage claim so the storefront can filter on
 * "checked" instead of pretending every listed programme is complete.
 */
function buildTaxonomySnapshot({ taxonomy, curricula = [], version = 1, publishedAt = null }) {
  const normalized = normalizeTaxonomy(taxonomy);
  if (!normalized.ok) {
    throw new Error(`The taxonomy cannot be published: ${normalized.errors.slice(0, 6).join('; ')}.`);
  }
  const summaries = list(curricula).map((entry) => ({
    id: entry.curriculumId || entry.id,
    versionLabel: entry.versionLabel || '',
    institutionId: entry.institution?.id || entry.institutionId || '',
    institutionName: entry.institution?.name || '',
    programId: entry.program?.id || entry.programId || '',
    programName: entry.program?.name || '',
    levelId: entry.program?.levelId || '',
    specializationId: entry.specialization?.id || entry.specializationId || '',
    specializationName: entry.specialization?.name || '',
    termType: entry.termType || 'semester',
    termCount: Number(entry.termCount) || 0,
    courseCount: Number(entry.courseCount) || list(entry.courses).length,
    coverage: typeof entry.coverage === 'string' ? entry.coverage : entry.coverage?.claim || '',
    syllabusVerified: entry.syllabus?.verified === true || entry.syllabusVerified === true,
  }));

  return {
    status: 'published',
    version,
    levels: normalized.value.levels,
    programs: normalized.value.programs,
    specializations: normalized.value.specializations,
    institutions: normalized.value.institutions,
    curricula: summaries,
    publishedAt,
  };
}

// ── revision hashing ─────────────────────────────────────────────────────────

/** Stable JSON: object keys sorted so a hash never changes because of ordering. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function contentHash(value) {
  return crypto.createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

/** Compact row for the Studio list: no course bodies, no topic lists. */
function curriculumSummary(curriculum, { courseCount = 0, coverage = null } = {}) {
  return {
    id: curriculum.id,
    institutionId: curriculum.institutionId,
    programId: curriculum.programId,
    specializationId: curriculum.specializationId,
    versionLabel: curriculum.versionLabel,
    schemeYear: curriculum.schemeYear,
    termType: curriculum.termType,
    termCount: curriculum.termCount,
    status: curriculum.status || 'draft',
    structureVersion: Number(curriculum.structureVersion) || 0,
    courseCount,
    coverage: coverage ? coverage.claim : '',
    syllabusVerified: curriculum.syllabus?.verified === true,
    updatedAt: curriculum.updatedAt || null,
  };
}

module.exports = {
  BLOOM_LEVELS,
  COURSE_KINDS,
  COVERAGE_STATES,
  ID_PATTERN,
  INSTITUTION_TYPES,
  LIMITS,
  TERM_TYPES,
  VISIBILITY,
  assertId,
  assertPublishableCurriculum,
  buildStructureSnapshot,
  buildTaxonomySnapshot,
  contentHash,
  courseCoverage,
  coverageReport,
  curriculumSummary,
  isId,
  makeCurriculumId,
  mapLesson,
  normalizeAliases,
  normalizeCurriculum,
  normalizeMapping,
  normalizeTaxonomy,
  resolveProgram,
  resolveSpecialization,
  slugify,
  stableStringify,
};
