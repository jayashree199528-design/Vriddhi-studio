const { getApps, initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const {
  canAuthor,
  canReview,
  getInternalRole,
  transitionInternalStatus,
  validateInput,
  validateInternalLesson,
} = require('./logic');
const { createStoryboard } = require('./providers');
const { DEFAULT_MODELS } = require('./providers/models');
const { GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY } = require('./params');

if (!getApps().length) initializeApp();
const db = getFirestore();
// Pick one provider at deploy time with AI_PROVIDER (gemini | groq | deepseek).
// The callable mounts all provider secrets so switching providers needs only a
// config change, not a code change; only the selected one's value is read.
const PROVIDER_ALIASES = { gemini: 'gemini', groq: 'groq', deepseek: 'deepseek', openai: 'openai' };
const AI_PROVIDER = PROVIDER_ALIASES[process.env.AI_PROVIDER] || 'gemini';
const MODEL_ENV_NAMES = { gemini: 'GEMINI_MODEL', groq: 'GROQ_MODEL', deepseek: 'DEEPSEEK_MODEL', openai: 'OPENAI_MODEL' };
const AI_MODEL = process.env.AI_MODEL
  || process.env[MODEL_ENV_NAMES[AI_PROVIDER]]
  || DEFAULT_MODELS[AI_PROVIDER];
const INTERNAL_LESSONS = 'internalLessons';
const CALLABLE_OPTIONS = {
  region: 'asia-south1',
  timeoutSeconds: 120,
  memory: '512MiB',
  maxInstances: 2,
};

function callable(handler, extraOptions = {}) {
  return onCall({ ...CALLABLE_OPTIONS, ...extraOptions }, handler);
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to use the internal lesson workspace.');
  return request.auth;
}

async function requireWorkspaceRole(request) {
  const auth = requireAuth(request);
  let role;
  try {
    role = await getInternalRole(db, auth.uid);
  } catch (error) {
    console.error('Internal workspace role lookup failed:', error.name || 'Error');
    throw new HttpsError('internal', 'Could not verify access to the internal lesson workspace.');
  }
  if (!role) throw new HttpsError('permission-denied', 'This account does not have an internal author or reviewer role.');
  return { auth, role };
}

function lessonId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'A valid internal lesson ID is required.');
  }
  return value;
}

function validatedLesson(value) {
  try {
    return validateInternalLesson(value);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }
}

function roleCanEditOwn(role, auth, lesson) {
  return canAuthor(role) && (role === 'owner' || lesson.createdByUid === auth.uid);
}

exports.getInternalWorkspace = callable(async request => {
  const { auth, role } = await requireWorkspaceRole(request);
  return { role, uid: auth.uid, email: auth.token.email || '' };
});

exports.createInternalLesson = callable(async request => {
  const { auth, role } = await requireWorkspaceRole(request);
  if (!canAuthor(role)) throw new HttpsError('permission-denied', 'Only an internal author can create lesson drafts.');

  const content = validatedLesson(request.data);
  const ref = db.collection(INTERNAL_LESSONS).doc();
  await ref.create({
    ...content,
    status: 'draft',
    createdByUid: auth.uid,
    authorEmail: auth.token.email || '',
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    submittedAt: null,
    reviewSummary: '',
    reviewedByUid: null,
    reviewedByEmail: '',
    reviewedAt: null,
  });
  return { id: ref.id, status: 'draft' };
});

exports.saveInternalLesson = callable(async request => {
  const { auth, role } = await requireWorkspaceRole(request);
  if (!canAuthor(role)) throw new HttpsError('permission-denied', 'Only an internal author can edit lesson drafts.');

  const id = lessonId(request.data?.id);
  const ref = db.collection(INTERNAL_LESSONS).doc(id);
  let nextStatus = 'draft';
  try {
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new HttpsError('not-found', 'This internal lesson draft no longer exists.');
      const existing = snapshot.data();
      if (!roleCanEditOwn(role, auth, existing)) {
        throw new HttpsError('permission-denied', 'You can only edit your own draft unless you are an owner.');
      }
      if (existing.status !== 'draft' && existing.status !== 'changes_requested') {
        throw new HttpsError('failed-precondition', 'Only a draft or a draft returned for changes can be edited.');
      }
      const content = validatedLesson({ ...existing, ...request.data });
      nextStatus = existing.status === 'changes_requested' ? 'draft' : existing.status;
      transaction.update(ref, {
        ...content,
        status: nextStatus,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error('Internal lesson save failed:', error.name || 'Error');
    throw new HttpsError('internal', 'Could not save the internal lesson draft.');
  }
  return { id, status: nextStatus };
});

exports.transitionInternalLesson = callable(async request => {
  const { auth, role } = await requireWorkspaceRole(request);
  const id = lessonId(request.data?.id);
  const action = request.data?.action;
  if (!['submit_for_review', 'approve', 'request_changes'].includes(action)) {
    throw new HttpsError('invalid-argument', 'Choose submit_for_review, approve, or request_changes.');
  }
  if (action === 'submit_for_review' && !canAuthor(role)) {
    throw new HttpsError('permission-denied', 'Only an internal author can submit a draft for review.');
  }
  if (action !== 'submit_for_review' && !canReview(role)) {
    throw new HttpsError('permission-denied', 'Only an internal reviewer can review a draft.');
  }
  const summary = typeof request.data.reviewSummary === 'string' ? request.data.reviewSummary.trim().slice(0, 1_200) : '';
  if (action === 'request_changes' && summary.length < 5) {
    throw new HttpsError('invalid-argument', 'Add a short review note explaining the requested changes.');
  }

  const ref = db.collection(INTERNAL_LESSONS).doc(id);
  let nextStatus = '';
  try {
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new HttpsError('not-found', 'This internal lesson draft no longer exists.');
      const existing = snapshot.data();
      try {
        nextStatus = transitionInternalStatus(existing.status, action, role, auth.uid, existing.createdByUid);
      } catch (error) {
        throw new HttpsError('failed-precondition', error.message);
      }

      const update = { status: nextStatus, updatedAt: FieldValue.serverTimestamp() };
      if (action === 'submit_for_review') {
        update.submittedAt = FieldValue.serverTimestamp();
      } else {
        update.reviewSummary = summary;
        update.reviewedByUid = auth.uid;
        update.reviewedByEmail = auth.token.email || '';
        update.reviewedAt = FieldValue.serverTimestamp();
      }
      transaction.update(ref, update);
    });
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error('Internal lesson workflow update failed:', error.name || 'Error');
    throw new HttpsError('internal', 'Could not update the internal lesson review state.');
  }
  return { id, status: nextStatus };
});

exports.generateAnimatedLesson = callable(async request => {
  const { role } = await requireWorkspaceRole(request);
  if (!canAuthor(role)) throw new HttpsError('permission-denied', 'Only an internal author can generate lesson explanations.');

  let input;
  try {
    input = validateInput(request.data);
  } catch (error) {
    throw new HttpsError('invalid-argument', error.message);
  }

  const PROVIDER_SECRETS = { gemini: GEMINI_API_KEY, groq: GROQ_API_KEY, deepseek: DEEPSEEK_API_KEY, openai: OPENAI_API_KEY };
  const secret = PROVIDER_SECRETS[AI_PROVIDER] || GEMINI_API_KEY;
  const secretName = `${AI_PROVIDER.toUpperCase()}_API_KEY`;
  const apiKey = secret.value();
  if (!apiKey) {
    throw new HttpsError(
      'failed-precondition',
      `The ${AI_PROVIDER} provider is not configured yet. Set the ${secretName} Firebase Functions secret and deploy the function.`
    );
  }

  try {
    return await createStoryboard(input, { provider: AI_PROVIDER, apiKey, model: AI_MODEL });
  } catch (error) {
    if (error.providerCode === 'rate-limit') {
      throw new HttpsError('resource-exhausted', 'The explanation provider is busy or its quota was reached. Please try again shortly.');
    }
    if (error.providerCode === 'network' || error.status >= 500) {
      throw new HttpsError('unavailable', 'The explanation provider is temporarily unavailable. Please try again shortly.');
    }
    console.error('Animated lesson generation failed:', error.name || 'Error', error.status || 'no-status');
    throw new HttpsError('internal', 'Could not create the animated explanation. Check the lesson notes and try again.');
  }
}, { secrets: [GEMINI_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY] });

// ── Vriddhi Lesson Studio — B2C module ────────────────────────────────────────────────
// The catalogue, entitlement, purchase and access-code callables live in their
// own file so the internal authoring workflow stays readable. Re-exporting them
// here keeps a single deployable entry point (`functions/index.js`).
const b2c = require('./b2c');
const explain = require('./explain');

exports.listCatalog = b2c.listCatalog;
exports.getLessonPreview = b2c.getLessonPreview;
exports.getLesson = b2c.getLesson;
exports.getMyEntitlement = b2c.getMyEntitlement;
exports.createPlanOrder = b2c.createPlanOrder;
exports.razorpayWebhook = b2c.razorpayWebhook;
exports.submitLessonFeedback = b2c.submitLessonFeedback;
exports.createAccessCodes = b2c.createAccessCodes;
exports.saveLearnerProfile = b2c.saveLearnerProfile;
exports.getMyProfile = b2c.getMyProfile;
exports.reexplainScene = explain.reexplainScene;
exports.solveDoubt = explain.solveDoubt;
const translate = require('./translate');
exports.translateLesson = translate.translateLesson;
exports.setPlanOverrides = b2c.setPlanOverrides;
exports.listLearnerProfiles = b2c.listLearnerProfiles;
exports.ensureMyLead = b2c.ensureMyLead;
exports.importExistingLeads = b2c.importExistingLeads;
exports.redeemAccessCode = b2c.redeemAccessCode;
exports.refundOrder = b2c.refundOrder;
exports.billingStatus = b2c.billingStatus;
exports.requestLesson = b2c.requestLesson;
exports.listLessonRequests = b2c.listLessonRequests;
exports.setLessonRequestStatus = b2c.setLessonRequestStatus;
exports.publishLessonToCatalog = b2c.publishLessonToCatalog;
exports.unpublishLesson = b2c.unpublishLesson;
exports.restoreLesson = b2c.restoreLesson;
exports.getPublishReviewGate = b2c.getPublishReviewGate;
exports.setPublishReviewGate = b2c.setPublishReviewGate;
exports.getCatalogCoverage = b2c.getCatalogCoverage;
exports.getCatalogIndex = b2c.getCatalogIndex;
exports.getCatalogLessons = b2c.getCatalogLessons;
exports.rebuildCatalogIndex = b2c.rebuildCatalogIndex;
exports.indexCatalogLesson = b2c.indexCatalogLesson;
exports.confirmCheckoutPayment = b2c.confirmCheckoutPayment;

// Internal AI agent: a queued storyboard/practice drafts generator with rate
// spacing, provider fallback and a daily budget cap. Staff-only; its output
// always lands as a draft a human must apply before anything ships.
const agent = require('./agent');

exports.enqueueAgentJob = agent.enqueueAgentJob;
exports.getAgentJobs = agent.getAgentJobs;
exports.applyAgentStoryboard = agent.applyAgentStoryboard;
exports.applyAgentPracticeBank = agent.applyAgentPracticeBank;
exports.processAgentJob = agent.processAgentJob;
exports.agentSweeper = agent.agentSweeper;

// Practice, revision and learner progress.
// Content Studio: the catalog layer above lessons. Staff-only callables; no
// curriculum document is readable or writable from a browser.
const studio = require('./studio');

exports.getStudioBootstrap = studio.getStudioBootstrap;
exports.getCurriculum = studio.getCurriculum;
exports.getPublishedCurriculum = studio.getPublishedCurriculum;
exports.saveCurriculum = studio.saveCurriculum;
exports.publishCurriculum = studio.publishCurriculum;

// Owner console: staff roles, campus codes, orders and the prices in force.
const admin = require('./admin');

exports.adminOverview = admin.adminOverview;
exports.adminListStaff = admin.adminListStaff;
exports.adminSetStaffRole = admin.adminSetStaffRole;
exports.adminListCodes = admin.adminListCodes;

exports.getLessonPractice = b2c.getLessonPractice;
exports.submitPracticeAttempt = b2c.submitPracticeAttempt;
exports.getRevisionQueue = b2c.getRevisionQueue;
exports.generatePracticeBank = b2c.generatePracticeBank;
exports.getMyProgress = b2c.getMyProgress;
