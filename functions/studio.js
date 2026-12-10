// functions/studio.js
//
// Content Studio backend: the catalog layer above lessons.
//
// Everything here is staff-only and callable. No content collection is readable
// or writable from a browser: the Studio reads through these endpoints, and the
// only public artefacts are compiled snapshots whose visibility an owner chose.
//
// Two properties matter more than speed:
//   1. A published curriculum is immutable. Editing it requires a new version id,
//      so a lesson or a purchase that points at "generic-btech-cse-model-2024-v1"
//      will always mean the same syllabus.
//   2. A save is bounded and counted. The Studio's natural screens ("all drafts",
//      "all courses") are the easiest way to turn Firestore into an invoice, so
//      every query here has a limit and every write set is capped by the
//      curriculum validator.

const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const { getInternalRole } = require('./logic');
const {
  assertPublishableCurriculum,
  buildStructureSnapshot,
  buildTaxonomySnapshot,
  contentHash,
  coverageReport,
  isId,
  normalizeCurriculum,
  normalizeTaxonomy,
} = require('./curriculum-logic');

const STUDIO_OPTIONS = {
  region: 'asia-south1',
  timeoutSeconds: 60,
  memory: '256MiB',
  maxInstances: 5,
};

const CURRICULA = 'curricula';
const TAXONOMY = 'catalogTaxonomy';
const SNAPSHOTS = 'catalogSnapshots';
const AUDIT = 'catalogAudit';

// Bounds, not suggestions. 20 curricula is a list a person can act on; 20
// published curricula is a taxonomy document, not an archive.
const CURRICULA_PAGE = 20;
const PUBLISHED_LIMIT = 40;

function callable(handler, extraOptions = {}) {
  return onCall({ ...STUDIO_OPTIONS, ...extraOptions }, handler);
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Firestore Timestamps do not survive a callable's JSON response predictably.
 * Every staff-facing read converts them to epoch milliseconds, which the client
 * can format without knowing which SDK produced the value.
 */
function timestampMillis(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value.toMillis === 'function') {
    try { return value.toMillis(); } catch (_) { return null; }
  }
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value._seconds === 'number') return value._seconds * 1000;
  return null;
}

function plainRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };
  for (const field of ['createdAt', 'updatedAt', 'publishedAt', 'reviewedAt', 'submittedAt', 'catalogPublishedAt']) {
    if (field in copy) copy[field] = timestampMillis(copy[field]);
  }
  return copy;
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to open the Content Studio.');
  return request.auth;
}

async function requireStudioRole(request, db) {
  const auth = requireAuth(request);
  let role;
  try {
    role = await getInternalRole(db, auth.uid);
  } catch (error) {
    console.error('Studio role lookup failed:', error.name || 'Error');
    throw new HttpsError('internal', 'Could not verify access to the Content Studio.');
  }
  if (!role) {
    throw new HttpsError('permission-denied', 'This account does not have an internal content role.');
  }
  return { auth, role };
}

async function requireOwner(request, db) {
  const { auth, role } = await requireStudioRole(request, db);
  if (role !== 'owner') {
    throw new HttpsError('permission-denied', 'Only a workspace owner can edit or publish the curriculum catalogue.');
  }
  return auth;
}

function curriculumIdFrom(value) {
  const id = text(value, 96);
  if (!isId(id)) throw new HttpsError('invalid-argument', 'A valid curriculum id is required.');
  return id;
}

async function readCurriculumPayload(db, curriculumId) {
  const snapshot = await db.collection(CURRICULA).doc(curriculumId).get();
  if (!snapshot.exists) {
    throw new HttpsError('not-found', 'That curriculum does not exist yet.');
  }
  // Deliberately no `orderBy`: Firestore omits documents where the ordered
  // field is missing, so `orderBy('code')` would make a course with no code yet
  // invisible — and then publishing it would silently drop it. Sort in memory
  // instead; both lists are bounded.
  const [termsSnapshot, coursesSnapshot] = await Promise.all([
    db.collection(CURRICULA).doc(curriculumId).collection('terms').limit(40).get(),
    db.collection(CURRICULA).doc(curriculumId).collection('courses').limit(200).get(),
  ]);
  const curriculum = { id: curriculumId, ...snapshot.data() };
  const terms = termsSnapshot.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((left, right) => (Number(left.ordinal) || 0) - (Number(right.ordinal) || 0));
  const courses = coursesSnapshot.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((left, right) => String(left.code || left.name || left.id).localeCompare(String(right.code || right.name || right.id)));
  return { curriculum, terms, courses };
}

async function readTaxonomy(db) {
  const snapshot = await db.collection(TAXONOMY).doc('current').get();
  return snapshot.exists ? snapshot.data() : null;
}

async function writeAudit(transaction, db, event) {
  const ref = db.collection(AUDIT).doc();
  transaction.create(ref, {
    ...event,
    at: FieldValue.serverTimestamp(),
  });
  return ref.id;
}

// ── read endpoints ───────────────────────────────────────────────────────────

/**
 * One screen's worth of Studio state: who you are, the editable taxonomy, the
 * curriculum list, and the last published taxonomy (so the Studio can show
 * drift between draft and public).
 *
 * Reads: role (1) + curricula page (≤20) + taxonomy draft (1) + taxonomy
 * snapshot (1) = ≤23. No collection is scanned.
 */
exports.getStudioBootstrap = callable(async (request) => {
  const db = getFirestore();
  const { auth, role } = await requireStudioRole(request, db);

  const [curriculaSnapshot, taxonomy, publishedTaxonomySnapshot] = await Promise.all([
    db.collection(CURRICULA).orderBy('updatedAt', 'desc').limit(CURRICULA_PAGE).get(),
    readTaxonomy(db),
    db.collection(SNAPSHOTS).doc('taxonomy').get(),
  ]);

  return {
    role,
    uid: auth.uid,
    email: auth.token.email || '',
    curricula: curriculaSnapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        institutionId: text(data.institutionId, 64),
        programId: text(data.programId, 64),
        specializationId: text(data.specializationId, 64),
        versionLabel: text(data.versionLabel, 40),
        schemeYear: Number(data.schemeYear) || 0,
        termType: text(data.termType, 20),
        termCount: Number(data.termCount) || 0,
        courseCount: Number(data.courseCount) || 0,
        status: data.status === 'published' ? 'published' : 'draft',
        structureVersion: Number(data.structureVersion) || 0,
        revision: Number(data.revision) || 0,
        coverage: text(data.coverageClaim, 240),
        syllabusVerified: data.syllabus?.verified === true,
        updatedAt: timestampMillis(data.updatedAt),
      };
    }),
    taxonomy: taxonomy
      ? {
          levels: taxonomy.levels || [],
          programs: taxonomy.programs || [],
          specializations: taxonomy.specializations || [],
          institutions: taxonomy.institutions || [],
          updatedAt: timestampMillis(taxonomy.updatedAt),
        }
      : null,
    publishedTaxonomy: publishedTaxonomySnapshot.exists
      ? {
          version: Number(publishedTaxonomySnapshot.data().version) || 0,
          curriculumCount: (publishedTaxonomySnapshot.data().curricula || []).length,
          publishedAt: timestampMillis(publishedTaxonomySnapshot.data().publishedAt),
          visibility: publishedTaxonomySnapshot.data().visibility || 'internal',
        }
      : null,
  };
});

/** The editable structure for one curriculum. Reads: 1 + terms + courses. */
exports.getCurriculum = callable(async (request) => {
  const db = getFirestore();
  await requireStudioRole(request, db);
  const curriculumId = curriculumIdFrom(request.data?.curriculumId);
  const payload = await readCurriculumPayload(db, curriculumId);
  const normalized = normalizeCurriculum(payload);
  return {
    curriculum: plainRecord(payload.curriculum),
    terms: payload.terms,
    courses: payload.courses.map(plainRecord),
    coverage: coverageReport(payload),
    validation: { errors: normalized.errors, warnings: normalized.warnings },
  };
});

/**
 * The compiled outline. Public only when an owner published the curriculum with
 * `visibility: "public"`; internal staff can read any snapshot for parity checks.
 */
exports.getPublishedCurriculum = callable(async (request) => {
  const db = getFirestore();
  const curriculumId = curriculumIdFrom(request.data?.curriculumId);
  const snapshot = await db.collection(SNAPSHOTS).doc(`structure__${curriculumId}`).get();
  if (!snapshot.exists) throw new HttpsError('not-found', 'That curriculum has not been published yet.');
  const data = snapshot.data();
  if (data.visibility !== 'public') {
    const { role } = await requireStudioRole(request, db);
    if (!role) throw new HttpsError('permission-denied', 'This curriculum is not public.');
  }
  return { curriculumId, snapshot: data };
}, { cors: true });

// ── writes ───────────────────────────────────────────────────────────────────

/**
 * Save (or create) a curriculum draft, its terms, its courses, and optionally
 * the shared taxonomy.
 *
 * `expectedRevision` is optimistic concurrency: two tabs editing the same
 * syllabus cannot silently overwrite each other, because the second save is
 * rejected and told to reload.
 *
 * A published curriculum cannot be edited here at all. Versioning is by id
 * (`…-v1` → `…-v2`) so published content never changes meaning under a learner.
 */
exports.saveCurriculum = callable(async (request) => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);

  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const normalized = normalizeCurriculum(data);
  if (!normalized.ok) {
    throw new HttpsError('invalid-argument', normalized.errors.slice(0, 8).join(' '));
  }

  let taxonomy = null;
  if (data.taxonomy) {
    const normalizedTaxonomy = normalizeTaxonomy(data.taxonomy);
    if (!normalizedTaxonomy.ok) {
      throw new HttpsError('invalid-argument', normalizedTaxonomy.errors.slice(0, 8).join(' '));
    }
    taxonomy = normalizedTaxonomy.value;
  }

  const { curriculum, terms, courses } = normalized.value;
  const curriculumRef = db.collection(CURRICULA).doc(curriculum.id);
  const existing = await curriculumRef.get();
  if (existing.exists && existing.data().status === 'published') {
    throw new HttpsError(
      'failed-precondition',
      `"${curriculum.id}" is published and cannot be edited. Create a new version id (for example …-v2) to change its syllabus.`
    );
  }

  const expectedRevision = Number(data.expectedRevision);
  if (Number.isInteger(expectedRevision) && existing.exists && Number(existing.data().revision || 0) !== expectedRevision) {
    throw new HttpsError('failed-precondition', 'This curriculum changed in another tab. Reload before saving again.');
  }

  const revision = (Number(existing.exists ? existing.data().revision : 0) || 0) + 1;
  const coverage = coverageReport(normalized.value);
  const hash = contentHash({ terms, courses });

  const [existingTerms, existingCourses] = await Promise.all([
    curriculumRef.collection('terms').limit(40).get(),
    curriculumRef.collection('courses').limit(200).get(),
  ]);
  const termIds = new Set(terms.map((term) => term.id));
  const courseIds = new Set(courses.map((course) => course.id));
  const stale = [
    ...existingTerms.docs.filter((doc) => !termIds.has(doc.id)).map((doc) => doc.ref),
    ...existingCourses.docs.filter((doc) => !courseIds.has(doc.id)).map((doc) => doc.ref),
  ];

  let taxonomyRevision = 0;
  await db.runTransaction(async (transaction) => {
    const current = await transaction.get(curriculumRef);
    if (current.exists && current.data().status === 'published') {
      throw new HttpsError('failed-precondition', 'This curriculum was published while you were editing. Reload before saving.');
    }
    if (Number.isInteger(expectedRevision) && current.exists && Number(current.data().revision || 0) !== expectedRevision) {
      throw new HttpsError('failed-precondition', 'This curriculum changed in another tab. Reload before saving again.');
    }

    // Transactions require every read before the first write.
    if (taxonomy) {
      const taxonomySnapshot = await transaction.get(db.collection(TAXONOMY).doc('current'));
      taxonomyRevision = (Number(taxonomySnapshot.exists ? taxonomySnapshot.data().revision : 0) || 0) + 1;
    }

    transaction.set(curriculumRef, {
      ...curriculum,
      status: 'draft',
      revision,
      courseCount: courses.length,
      termCount: terms.length,
      coverageClaim: coverage.claim,
      contentHash: hash,
      updatedAt: FieldValue.serverTimestamp(),
      updatedByUid: auth.uid,
      updatedByEmail: auth.token.email || '',
      ...(current.exists ? {} : { createdAt: FieldValue.serverTimestamp(), createdByUid: auth.uid }),
    });

    for (const term of terms) {
      transaction.set(curriculumRef.collection('terms').doc(term.id), { ...term, curriculumId: curriculum.id });
    }
    for (const course of courses) {
      transaction.set(curriculumRef.collection('courses').doc(course.id), {
        ...course,
        curriculumId: curriculum.id,
        coverage: coverage.byCourse.find((entry) => entry.courseId === course.id)?.state || 'none',
      });
    }
    for (const ref of stale) transaction.delete(ref);

    if (taxonomy) {
      transaction.set(db.collection(TAXONOMY).doc('current'), {
        ...taxonomy,
        revision: taxonomyRevision,
        updatedAt: FieldValue.serverTimestamp(),
        updatedByUid: auth.uid,
      });
    }

    await writeAudit(transaction, db, {
      action: 'save_curriculum',
      curriculumId: curriculum.id,
      actorUid: auth.uid,
      actorEmail: auth.token.email || '',
      revision,
      terms: terms.length,
      courses: courses.length,
      taxonomy: Boolean(taxonomy),
    });
  });

  return {
    curriculumId: curriculum.id,
    revision,
    terms: terms.length,
    courses: courses.length,
    staleRemoved: stale.length,
    coverage,
    warnings: normalized.warnings,
    taxonomyRevision: taxonomy ? taxonomyRevision : undefined,
  };
});

/**
 * Compile and publish one curriculum: immutable structure snapshot + refreshed
 * taxonomy snapshot + audit event, in one transaction.
 *
 * Publishing an unchanged syllabus is a no-op (no version bump, no writes), so
 * a retried request after a timeout cannot create a spurious version.
 */
exports.publishCurriculum = callable(async (request) => {
  const db = getFirestore();
  const auth = await requireOwner(request, db);
  const curriculumId = curriculumIdFrom(request.data?.curriculumId);

  const payload = await readCurriculumPayload(db, curriculumId);
  const normalized = normalizeCurriculum(payload);
  let value;
  try {
    value = assertPublishableCurriculum(normalized);
  } catch (error) {
    throw new HttpsError('failed-precondition', error.message);
  }

  const taxonomyDoc = await readTaxonomy(db);
  if (!taxonomyDoc) {
    throw new HttpsError('failed-precondition', 'Save the taxonomy (levels, programmes, specialisations, institutions) before publishing.');
  }
  const taxonomy = normalizeTaxonomy(taxonomyDoc);
  if (!taxonomy.ok) {
    throw new HttpsError('failed-precondition', `The saved taxonomy is invalid: ${taxonomy.errors.slice(0, 5).join(' ')}`);
  }

  const coverage = coverageReport(value);
  const hash = contentHash({ curriculum: value.curriculum, terms: value.terms, courses: value.courses });
  const now = new Date();

  const taxonomySnapshotRef = db.collection(SNAPSHOTS).doc('taxonomy');
  const structureRef = db.collection(SNAPSHOTS).doc(`structure__${curriculumId}`);
  const curriculumRef = db.collection(CURRICULA).doc(curriculumId);

  // Published curricula summaries come from denormalised fields on each
  // curriculum document, so refreshing the taxonomy does not read every
  // structure snapshot.
  const publishedSnapshot = await db.collection(CURRICULA)
    .where('status', '==', 'published')
    .limit(PUBLISHED_LIMIT)
    .get();
  const others = publishedSnapshot.docs
    .filter((doc) => doc.id !== curriculumId)
    .map((doc) => doc.data())
    .filter((entry) => entry.publicSummary && typeof entry.publicSummary === 'object')
    .map((entry) => entry.publicSummary);

  const previousStructure = await structureRef.get();
  const nextStructureVersion = previousStructure.exists
    ? (Number(previousStructure.data().version) || 0) + 1
    : 1;

  const structure = buildStructureSnapshot({
    value,
    taxonomy: taxonomy.value,
    version: previousStructure.exists && previousStructure.data().contentHash === hash
      ? Number(previousStructure.data().version) || 1
      : nextStructureVersion,
    publishedAt: now.toISOString(),
    visibility: value.curriculum.visibility,
  });
  structure.contentHash = hash;

  const previousTaxonomy = await taxonomySnapshotRef.get();
  const taxonomyVersion = (Number(previousTaxonomy.exists ? previousTaxonomy.data().version : 0) || 0) + 1;
  const taxonomySnapshot = buildTaxonomySnapshot({
    taxonomy: taxonomy.value,
    curricula: [...others, structure],
    version: taxonomyVersion,
    publishedAt: now.toISOString(),
  });
  taxonomySnapshot.visibility = value.curriculum.visibility;

  let unchanged = false;
  let version = structure.version;

  await db.runTransaction(async (transaction) => {
    const current = await transaction.get(curriculumRef);
    if (!current.exists) throw new HttpsError('not-found', 'That curriculum disappeared before it could be published.');
    if (current.data().status === 'published' && current.data().contentHash === hash) {
      unchanged = true;
      version = Number((previousStructure.exists && previousStructure.data().version) || 0) || 0;
      return;
    }

    transaction.set(structureRef, structure);
    transaction.set(taxonomySnapshotRef, taxonomySnapshot);
    transaction.update(curriculumRef, {
      status: 'published',
      structureVersion: structure.version,
      revision: (Number(current.data().revision) || 0) + 1,
      publishedAt: FieldValue.serverTimestamp(),
      publishedByUid: auth.uid,
      publishedByEmail: auth.token.email || '',
      contentHash: hash,
      coverageClaim: coverage.claim,
      publicSummary: {
        curriculumId,
        versionLabel: value.curriculum.versionLabel,
        institution: structure.institution,
        program: structure.program,
        specialization: structure.specialization,
        termType: structure.termType,
        termCount: structure.termCount,
        courseCount: structure.courses.length,
        coverage: structure.coverage.claim,
        syllabusVerified: structure.syllabus.verified,
      },
    });

    await writeAudit(transaction, db, {
      action: 'publish_curriculum',
      curriculumId,
      actorUid: auth.uid,
      actorEmail: auth.token.email || '',
      structureVersion: structure.version,
      taxonomyVersion,
      visibility: structure.visibility,
      coverageClaim: coverage.claim,
    });
  });

  return {
    curriculumId,
    unchanged,
    version,
    visibility: structure.visibility,
    coverage,
    taxonomyVersion: unchanged ? undefined : taxonomyVersion,
    publishedAt: unchanged ? undefined : now.toISOString(),
  };
});

// Note: merge into exports, never replace the object.
module.exports = Object.assign(module.exports, {
  AUDIT,
  plainRecord,
  timestampMillis,
  CURRICULA,
  CURRICULA_PAGE,
  PUBLISHED_LIMIT,
  SNAPSHOTS,
  STUDIO_OPTIONS,
  TAXONOMY,
});
