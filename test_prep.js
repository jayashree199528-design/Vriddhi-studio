// test_prep.js
const { allLessons, applyLessonChange, courseList, emptySummary, featuredLessons, showcaseCards, publishedCodesIn } = require('./functions/catalog-index-logic');
// Run: node test_prep.js
//
// Exercises prep.js in a minimal DOM/canvas harness. The point is not pixel
// perfection — it is that the storefront never renders untrusted text as HTML,
// never shows a plan the server would refuse, and survives a missing backend.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// ── harness ─────────────────────────────────────────────────────────────────

function createElement(id = '', tag = 'div') {
  const listeners = {};
  const classList = new Set();
  return {
    id,
    tagName: tag.toUpperCase(),
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    dataset: {},
    style: {},
    children: [],
    onclick: null,
    width: 0,
    height: 0,
    classList: {
      add: (name) => classList.add(name),
      remove: (name) => classList.delete(name),
      contains: (name) => classList.has(name),
      toggle: (name, force) => (force ? classList.add(name) : classList.delete(name)),
    },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    removeEventListener: () => {},
    focus: () => {},
    scrollIntoView: () => {},
    appendChild: (child) => { this.children = (this.children || []).concat(child); },
    getBoundingClientRect: () => ({ width: 640, height: 400, top: 0, left: 0 }),
    getContext: () => canvasContext(),
    querySelectorAll: () => [],
    _listeners: listeners,
  };
}

function canvasContext() {
  const noop = () => {};
  return {
    setTransform: noop, clearRect: noop, fillRect: noop, beginPath: noop, moveTo: noop,
    lineTo: noop, arc: noop, arcTo: noop, closePath: noop, fill: noop, stroke: noop,
    fillText: noop, setLineDash: noop, save: noop, restore: noop,
    translate: noop, rotate: noop, quadraticCurveTo: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '', textBaseline: '',
    globalAlpha: 1, lineDashOffset: 0,
  };
}

function createHarness({
  user = null,
  entitlements = null,
  catalogue = [],
  // Serve the catalogue on every listCatalog call (filter changes re-request it).
  repeatCatalogue = false,
  lessonResult = null,
  failCalls = false,
  practiceResponse = { allowed: true, questions: [], passMark: 60 },
  gradeResponse = () => ({ score: 1, correct: 1, total: 1, percent: 100, passed: true, results: [], mistakes: [] }),
  revisionResponse = { items: [], dueCount: 0, moreDue: 0 },
  reexplainResponse = null,
  solveDoubtResponse = null,
  hostname = 'example.test',
  search = '',
  fetchImpl = null,
  voices = [],
  catalogPlans = null,
  learnerProfile = null,
} = {}) {
  const elements = new Map();
  const calls = [];
  // Every SpeechSynthesisUtterance the player constructs is recorded so tests
  // can assert the language routing (owner: five regional languages).
  const utterances = [];
  function RecordedUtterance(text) {
    this.text = String(text);
    this.lang = '';
    this.rate = 1;
    this.voice = null;
    this.onend = null;
    utterances.push(this);
  }

  const document = {
    readyState: 'complete',
    body: createElement('body'),
    head: createElement('head'),
    documentElement: createElement('html'),
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createElement(id));
      return elements.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createElement('', tag),
    addEventListener: () => {},
  };

  // Realistic pagination: the FIRST call carries a next-page cursor, later
  // calls return the (already complete) catalogue with no cursor — otherwise
  // the drill-down's auto-loader would loop forever against the stub.
  let catalogueCalls = 0;
  // The storefront's course index is built from the same fixture with the real
  // index logic, so these tests see the shape the server returns.
  // The index the server now returns: courses with their semester histograms, one
  // free lesson per programme, and the published course codes — no lesson cards.
  const summaryFixture = () => {
    let summary = emptySummary();
    for (const lesson of catalogue) {
      summary = applyLessonChange(summary, lesson.id, null, { status: 'published', ...lesson, slug: lesson.slug || lesson.id });
    }
    return summary;
  };
  const publishedCodesOf = (summary) => {
    const out = {};
    for (const branch of Object.keys((summary && summary.codes) || {})) {
      const codes = publishedCodesIn(summary, branch);
      if (codes.length) out[branch] = codes;
    }
    return out;
  };
  const indexFixture = () => {
    const summary = summaryFixture();
    return {
      programmes: courseList(summary, ['B.Com', 'B.Sc', 'BBA', 'BA', 'BCA', 'B.E. / B.Tech', 'Placement Aptitude']),
      showcase: showcaseCards(summary),
      featured: featuredLessons(summary, 3),
      publishedCodes: publishedCodesOf(summary),
      indexed: true,
      ...(catalogPlans ? { plans: catalogPlans } : {}),
    };
  };
  const responses = {
    getCatalogIndex: () => indexFixture(),
    // Search and the purchase sheet ask for the cards on demand.
    getCatalogLessons: () => ({ lessons: allLessons(summaryFixture()), indexed: true }),
    // Teaser scenes are fetched one lesson at a time, by slug, as the server does.
    getLessonPreview: ({ slug } = {}) => {
      const lesson = catalogue.find(item => (item.slug || item.id) === slug);
      return { previewScenes: lesson && Array.isArray(lesson.previewScenes) ? lesson.previewScenes : [] };
    },
    listCatalog: (data = {}) => {
      catalogueCalls += 1;
      // Honour the subject filter the way the server does (subject-only query).
      const pool = catalogue.filter(lesson => !data.subject || lesson.subject === data.subject);
      if (repeatCatalogue) {
        return { lessons: pool, nextCursor: null, ...(catalogPlans ? { plans: catalogPlans } : {}) };
      }
      const firstPage = !data.cursor;
      return {
        lessons: firstPage ? pool : [],
        nextCursor: firstPage && pool.length ? 'cursor-2' : null,
        ...(catalogPlans ? { plans: catalogPlans } : {}),
      };
    },
    getLesson: () => lessonResult || { allowed: false, reason: 'free_limit_reached', paywall: { headline: 'Limit', detail: 'Buy' }, lesson: { topic: 'T', previewScenes: [] } },
    getMyProfile: () => ({ profile: learnerProfile }),
    getMyEntitlement: () => entitlements || { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    createPlanOrder: (data) => ({ orderId: 'order-1', planId: data.planId, planName: 'Semester', amountPaise: 49900, currency: 'INR' }),
    redeemAccessCode: () => ({ ok: true, planId: 'subject_pass', planName: 'Subject Pass' }),
    getLessonPractice: () => practiceResponse,
    submitPracticeAttempt: (data) => gradeResponse(data),
    getRevisionQueue: () => revisionResponse,
    confirmCheckoutPayment: () => ({ ok: true }),
    reexplainScene: (data) => (reexplainResponse || { error: `unexpected reexplainScene ${data.mode}` }),
    solveDoubt: (data) => (solveDoubtResponse || { error: 'unexpected solveDoubt' }),
    saveLearnerProfile: () => ({ ok: true }),
    requestLesson: (data) => ({ ok: true, key: 'k', topic: data.topic, count: 1, alreadyAsked: false, status: 'open', remainingToday: 4 }),
    submitLessonFeedback: () => ({ ok: true, duplicate: false }),
  };

  const firebase = {
    apps: [],
    initializeApp: () => app,
  };
  const app = {
    functions: () => ({
      httpsCallable: (name) => (data = {}) => {
        calls.push({ name, data });
        if (failCalls) return Promise.reject(Object.assign(new Error('boom'), { code: 'functions/unavailable' }));
        const handler = responses[name];
        if (!handler) return Promise.reject(new Error(`unexpected call ${name}`));
        return Promise.resolve({ data: handler(data) });
      },
    }),
  };
  firebase.auth = () => ({
    onAuthStateChanged: (callback) => { callback(user); },
    currentUser: user,
  });

  const window = {
    firebase,
    FIREBASE_CONFIG: { projectId: 'test' },
    speechSynthesis: { cancel: () => {}, speak: () => {}, getVoices: () => voices },
    SpeechSynthesisUtterance: RecordedUtterance,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    getComputedStyle: () => ({ fontFamily: 'system-ui' }),
    addEventListener: () => {},
    prompt: () => 'Microeconomics',
    // A real Map-backed store so the language preference round-trips like a
    // browser (boot restores it, setLanguage persists it).
    localStorage: {
      _map: {},
      getItem(key) { return Object.prototype.hasOwnProperty.call(this._map, key) ? this._map[key] : null; },
      setItem(key, value) { this._map[key] = String(value); },
      removeItem(key) { delete this._map[key]; },
    },
    location: { href: `https://${hostname}/prep.html${search}`, hostname, search },
  };

  const sandbox = {
    // prep.js preloads the template's mood art at boot; the sandbox has no
    // image decoder, and the renderer must simply skip unloaded art.
    Image: class { constructor() { this.complete = false; this.naturalWidth = 0; } set src(value) {} },
    // The player constructs utterances as a bare global (browser behaviour),
    // so the sandbox needs it at the top level, not only on window.
    SpeechSynthesisUtterance: RecordedUtterance,
    utterances,
    window,
    document,
    console: { log: () => {}, error: (...a) => { if (process.env.DEBUG_PREP) console.error('[sandbox]', ...a); }, warn: () => {} },
    performance: { now: () => 1000 },
    getComputedStyle: () => ({ fontFamily: 'system-ui' }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: fetchImpl || (() => Promise.reject(new Error('fetch is not available in this harness'))),
    URLSearchParams,
    JSON,
    Math,
    Date,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
  };
  vm.createContext(sandbox);

  // prep.js is a classic script; load it into the sandbox with `window` as global.
  const source = fs.readFileSync(path.join(__dirname, 'prep.js'), 'utf8');
  vm.runInContext(source, sandbox, { filename: 'prep.js' });

  return { sandbox, window, document, elements, calls, utterances, responses, api: sandbox.window.VriddhiPrep };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── tests ───────────────────────────────────────────────────────────────────

async function testEscapesUntrustedCatalogueText() {
  const { api } = createHarness();
  const hostile = '<img src=x onerror="alert(1)"> & "quoted"';
  const escaped = api.esc(hostile);
  assert.ok(!escaped.includes('<img'), 'angle brackets must be escaped');
  assert.ok(escaped.includes('&lt;img'), 'must produce an entity');
  assert.ok(escaped.includes('&amp;'), 'ampersand must be escaped');
  assert.ok(escaped.includes('&quot;'), 'quotes must be escaped');
}

/** Open one course on the storefront (what a learner's tap does). */
async function openCourseIn(harness, programme, subject) {
  harness.window.VriddhiPrep.openCourse(programme, subject);
  await flush();
}

async function testCatalogueRendersOnBoot() {
  const catalogue = [
    { id: 'l1', topic: 'Price elasticity', subject: 'Microeconomics', program: 'B.Com', semester: '3', durationLabel: '4m 12s', summary: 'Elasticity is responsiveness.', freePreview: true },
    { id: 'l2', topic: 'Ohm’s law', subject: 'Physics', program: 'B.Sc', semester: '2', durationLabel: '3m 40s', summary: 'V equals IR.', freePreview: true },
  ];
  const { document, calls, api } = createHarness({ catalogue });
  await flush();

  // Cost: the browse page reads the course index, never the lesson collection.
  assert.ok(calls.some((call) => call.name === 'getCatalogIndex'), 'the storefront reads the course index');
  assert.equal(calls.filter((call) => call.name === 'listCatalog').length, 0, 'no lesson is read on boot');
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Microeconomics') && html.includes('Physics'), 'each course is listed');
  assert.ok(html.includes('Price elasticity'), 'the free lessons are featured');
  assert.equal(api.state.lessons.length, 0, 'no lesson cards are loaded until a course opens');
  assert.equal(document.getElementById('moreButton').hidden, true, 'load more is retired for the browse view');
}

async function testCourseListNarrowsToTheChosenSemester() {
  // UG students pick a semester; the course list must show which semesters each
  // course covers and narrow to the chosen one. (Before this, the dropdown did
  // nothing on the course list and the semester was invisible.)
  const catalogue = [
    { id: 'm1', topic: 'Demand curve', subject: 'Microeconomics', program: 'B.Com', semester: '3', freePreview: true, durationLabel: '4m', summary: 'Demand.' },
    { id: 'm2', topic: 'Supply curve', subject: 'Microeconomics', program: 'B.Com', semester: '3', freePreview: false, durationLabel: '4m', summary: 'Supply.' },
    { id: 'm3', topic: 'Market forms', subject: 'Microeconomics', program: 'B.Com', semester: '4', freePreview: false, durationLabel: '4m', summary: 'Markets.' },
    { id: 'c1', topic: 'Cash flow', subject: 'Corporate Finance', program: 'B.Com', semester: '4', freePreview: false, durationLabel: '4m', summary: 'Cash.' },
    // Real catalogue lessons can carry the semester only in the module label.
    { id: 'f1', topic: 'T-Bills', subject: 'Financial Markets', program: 'B.Com', module: 'Semester 5 · Module 1 · Money market', freePreview: false, durationLabel: '4m', summary: 'Bills.' },
  ];
  const { document, api } = createHarness({ catalogue });
  await flush();
  const prep = api;

  let html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Corporate Finance') && html.includes('Microeconomics'), 'both courses are listed with no semester chosen');
  assert.ok(html.includes('Semester 3, 4'), 'a course card names every semester it covers');
  assert.ok(html.includes('Semester 5'), 'a semester given only in the module label still shows');

  prep.setSemester('3');
  await flush();
  html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Microeconomics'), 'the semester-3 course stays');
  assert.ok(!html.includes('Corporate Finance'), 'a course with no semester-3 lessons is hidden');
  assert.ok(html.includes('2 lessons'), 'the card counts only the chosen semester');
  assert.ok(document.getElementById('catalogueInfo').textContent.includes('Semester 3'), 'the count line says which semester');
  prep.setSemester('5');
  await flush();
  html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Financial Markets') && !html.includes('Microeconomics'), 'the filter also reads the module label');
}

async function testCatalogueCardShowsWhatIsInside() {
  // A card that shows only subject, title and duration is a bibliography entry.
  // It must say what the lesson contains, so two lessons are distinguishable
  // without opening both.
  const catalogue = [{
    id: 'l1', topic: 'Price elasticity', subject: 'Microeconomics', program: 'B.Com',
    semester: '3', durationLabel: '4m 12s', summary: 'Elasticity is responsiveness.',
    freePreview: true, sceneCount: 7, practiceCount: 5,
  }];
  const { document, api } = createHarness({ catalogue });
  await flush();
  // The card grid is the search view (the default browse is the semester
  // drill-down now), so search to render it.
  document.getElementById('findInput').value = 'elasticity';
  api.applyFind();
  // Search now fetches the lesson cards on first use, so the grid appears after a tick.
  await flush();
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('7 scenes'), 'the card must say how many scenes');
  assert.ok(html.includes('5 questions'), 'the card must say there is practice');
  assert.ok(/Open →/.test(html), 'the card must offer an action');
}

async function testCatalogueCardSaysNothingItDoesNotKnow() {
  // No practiceCount means practice has not been written. The card must stay
  // silent rather than claim "0 questions" or invent a number.
  const catalogue = [{
    id: 'l1', topic: 'Ohm law', subject: 'Physics', program: 'B.Sc',
    semester: '2', durationLabel: '3m', summary: 'V equals IR.', freePreview: true, sceneCount: 7,
  }];
  const harness = createHarness({ catalogue });
  await flush();
  const { document, api } = harness;
  document.getElementById('findInput').value = 'Ohm';
  api.applyFind();
  await flush();
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('7 scenes'), 'scene count still shows');
  assert.ok(!html.includes('question'), 'no practice claim when no practice exists');
}

async function testAnUnlockedLessonIsMarkedAsOwned() {
  // Telling a learner "you already own this" is the cheapest way to stop them
  // paying twice, and it is the one thing the paywall must never get wrong.
  const catalogue = [
    { id: 'l1', topic: 'Owned lesson', subject: 'Microeconomics', program: 'B.Com', semester: '3', durationLabel: '4m', summary: 's', freePreview: true },
    { id: 'l2', topic: 'Not owned', subject: 'Physics', program: 'B.Sc', semester: '2', durationLabel: '3m', summary: 's', freePreview: true },
  ];
  const harness = createHarness({
    catalogue,
    user: { uid: 'u1', email: 'a@b.c' },
    entitlements: {
      planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 1,
      unlockedLessonIds: ['l1'], plans: [],
    },
  });
  await flush();
  await openCourseIn(harness, 'B.Com', 'Microeconomics');
  const document = harness.document;
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Unlocked'), 'an owned lesson must be marked');
  assert.ok(html.includes('Re-watch'), 'an owned lesson offers re-watching, which is free');
  assert.equal((html.match(/Unlocked/g) || []).length, 1, 'only the owned lesson is marked');
}

async function testEmptyCatalogueShowsLaunchCopy() {
  const { document } = createHarness({ catalogue: [] });
  await flush();
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(/No courses published yet/i.test(html), 'an empty catalogue must explain itself');
  assert.ok(/1 January/i.test(html), 'launch date should be acknowledged, not hidden');
}

async function testBackendFailureDoesNotBlankThePage() {
  const { document } = createHarness({ failCalls: true });
  await flush();
  const html = document.getElementById('catalogueBody').innerHTML;
  assert.ok(/could not load/i.test(html), 'a failure must be rendered as a friendly state');
  assert.ok(/unavailable|retry/i.test(html), 'the message should tell the learner what to do');
}

async function testPlansRenderWithPricesAndFreeDisabled() {
  const { document } = createHarness();
  await flush();
  const html = document.getElementById('plansBody').innerHTML;
  assert.ok(html.includes('₹199'), 'Subject Pass price must be visible');
  assert.ok(html.includes('₹499'), 'Semester price must be visible');
  assert.ok(html.includes('₹899'), 'Annual price must be visible');
  assert.ok(html.includes('Most students pick this'), 'the recommended plan must be marked');
  // Free is not purchasable.
  const freeDisabled = /Free[\s\S]*?disabled/.test(html);
  assert.ok(freeDisabled, 'the free plan button must be disabled');
}

async function testActivePlanIsShownAsCurrentNotOfferedAgain() {
  const { document } = createHarness({
    user: { uid: 'u1', email: 'student@example.com' },
    entitlements: { planId: 'semester', planName: 'Semester', validUntil: Date.now() + 86400000, daysRemaining: 30, monthlyLessonLimit: null, unlockedLessonIds: [], plans: [] },
  });
  await flush();
  const html = document.getElementById('plansBody').innerHTML;
  assert.ok(html.includes('Your current plan'), 'the active plan must not be sold again');
}

async function testOpeningALessonWithoutSignInPromptsAuth() {
  const harness = createHarness({ user: null });
  await flush();
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('lesson-1');
  await flush();
  const authDialog = harness.document.getElementById('authDialog');
  assert.equal(authDialog.classList.contains('open'), true, 'an anonymous visitor must be asked to sign in');
  assert.equal(harness.window.VriddhiPrep.state.pendingLessonId, 'lesson-1', 'the tapped lesson must be remembered');
  assert.equal(harness.calls.some((c) => c.name === 'getLesson'), false, 'no lesson request without a user');
}

async function testLessonRendersScenesWhenAllowed() {
  const sceneDeck = [
    { kind: 'intro', kicker: 'IDEA', title: 'Intro scene', body: 'Body one', steps: [] },
    { kind: 'steps', kicker: 'STEPS', title: 'Do this', body: '', steps: ['one', 'two'] },
  ];
  const lessonResult = {
    allowed: true,
    reason: 'free_allowance',
    consumedFreeCredit: true,
    lesson: { id: 'l1', topic: 'Elasticity', program: 'B.Com', subject: 'Micro', module: 'M2', scenes: sceneDeck },
  };
  const harness = createHarness({
    user: { uid: 'u1', email: 'student@example.com' },
    lessonResult,
  });
  await flush();
  // The storefront exposes its internals for exactly this kind of check.
  const prep = harness.window.VriddhiPrep;
  prep.state.user = { uid: 'u1' };
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  assert.equal(typeof openLesson, 'function', 'openLesson must be reachable from the page');

  await openLesson('l1');
  await flush();

  assert.equal(harness.document.getElementById('sheet').classList.contains('open'), true, 'the sheet opens');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Elasticity');
  assert.equal(prep.state.scenes.length, 2);
  assert.equal(harness.document.getElementById('sceneCounter').textContent, 'Scene 1 of 2 · IDEA');
  assert.match(harness.document.getElementById('sceneRoadmap').innerHTML, /IDEA/);
  assert.match(harness.document.getElementById('sceneRoadmap').innerHTML, /STEPS/);
  assert.match(harness.document.getElementById('sheetNote').textContent, /one of your three free lessons/i);
}

async function testPaywallShowsForRefusedLesson() {
  const lessonResult = {
    allowed: false,
    reason: 'free_limit_reached',
    paywall: {
      headline: 'You have used your 3 free lessons this month.',
      detail: 'Unlock this subject for 45 days, or take the whole semester.',
      suggestedPlan: 'subject_pass',
      scopeHint: 'Microeconomics',
    },
    lesson: { id: 'l2', topic: 'Locked lesson', program: 'B.Com', subject: 'Microeconomics', previewScenes: [{ kind: 'intro', title: 'Teaser', body: 'x' }] },
  };
  const harness = createHarness({ user: { uid: 'u1' }, lessonResult });
  await flush();
  harness.window.VriddhiPrep.state.user = { uid: 'u1' };
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l2');
  await flush();

  const paywall = harness.document.getElementById('paywall');
  assert.equal(paywall.hidden, false, 'the paywall must be shown');
  assert.match(harness.document.getElementById('paywallHeadline').textContent, /3 free lessons/);
  const cta = harness.document.getElementById('paywallCta');
  assert.match(cta.textContent, /₹199/, 'the CTA must name the real price');
  assert.match(cta.textContent, /Microeconomics/, 'the CTA must name the subject being unlocked');
}

async function testFriendlyErrorsAreActionableNotRaw() {
  const { api } = createHarness();
  assert.match(api.friendlyError({ code: 'functions/unauthenticated' }), /sign in/i);
  assert.match(api.friendlyError({ code: 'functions/resource-exhausted' }), /try again in a minute/i);
  assert.match(api.friendlyError({ code: 'functions/not-found' }), /not available/i);
  assert.match(api.friendlyError({}), /something went wrong/i);
  const raw = api.friendlyError({ code: 'functions/internal', message: 'FirebaseError: INTERNAL at /srv/index.js:412' });
  assert.ok(!raw.includes('/srv/index.js'), 'stack paths must never reach the learner');
}

async function testCanvasRendererToleratesEmptyAndHostileScenes() {
  const { api, document } = createHarness();
  const canvas = document.getElementById('canvas');
  // No scene, no crash.
  api.drawStage(canvas, null, 0, 0);
  api.drawStage(canvas, undefined, 3, 100);
  // A scene with no animation still draws.
  api.drawStage(canvas, { kind: 'intro', title: 't', body: 'b' }, 0, 0);
  // Labels that are not strings must not throw.
  api.drawStage(canvas, { kind: 'concept', animation: { visualType: 'concept-map', visualLabels: [null, 42, 'ok'] } }, 1, 10);
  api.drawStage(canvas, { kind: 'steps', steps: ['a', null, 'c'], animation: { visualType: 'flow' } }, 2, 20);
  assert.equal(canvas.width > 0, true, 'the canvas should be sized from its bounding box');
}

async function testPalettesAreDefinedForEverySceneIndex() {
  const { api } = createHarness();
  assert.ok(Array.isArray(api.TEMPLATE_PALETTES) && api.TEMPLATE_PALETTES.length >= 6);
  for (const palette of api.TEMPLATE_PALETTES) {
    assert.match(palette.bg, /^#[0-9a-f]{6}$/i, 'background must be a hex colour');
    assert.match(palette.fg, /^#[0-9a-f]{6}$/i, 'foreground must be a hex colour');
  }
}

async function testPlanCopyMatchesServerPrices() {
  const { api } = createHarness();
  const { PLANS } = require('./functions/b2c-logic');
  assert.equal(api.PLAN_COPY.subject_pass.price, `₹${PLANS.subject_pass.pricePaise / 100}`);
  assert.equal(api.PLAN_COPY.semester.price, `₹${PLANS.semester.pricePaise / 100}`);
  assert.equal(api.PLAN_COPY.annual.price, `₹${PLANS.annual.pricePaise / 100}`);
}


async function testPracticeStripsAnswersBeforeDisplay() {
  const practice = {
    allowed: true,
    passMark: 60,
    mastery: { mastery: 0, total: 0, secure: 0 },
    questions: [
      { id: 'q1', question: 'What is elasticity?', options: ['A', 'B', 'C', 'D'], skill: 'recall' },
      { id: 'q2', question: 'Second?', options: ['A', 'B', 'C', 'D'], skill: 'recall' },
    ],
  };
  const harness = createHarness({ user: { uid: 'u1' }, practiceResponse: practice });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.loadPractice('l1');
  await flush();

  const html = harness.document.getElementById('practiceBody').innerHTML;
  assert.ok(html.includes('What is elasticity?'), 'questions must render');
  assert.equal(html.includes('answerIndex'), false, 'the answer index must never be rendered');
  assert.equal(html.includes('correct'), false, 'nothing may reveal the answer before grading');
  assert.equal(prep.state.practice.questions.length, 2);
}

async function testChoosingAnAnswerMarksItWithoutSubmitting() {
  const practice = {
    allowed: true,
    questions: [{ id: 'q1', question: 'Q?', options: ['A', 'B', 'C', 'D'] }],
    mastery: { mastery: 0, total: 0, secure: 0 },
  };
  const harness = createHarness({ user: { uid: 'u1' }, practiceResponse: practice });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.loadPractice('l1');
  await flush();

  prep.chooseAnswer('q1', 2);
  assert.equal(prep.state.answers.q1, 2);
  assert.equal(harness.calls.some((c) => c.name === 'submitPracticeAttempt'), false, 'choosing must not submit');
  const html = harness.document.getElementById('practiceBody').innerHTML;
  assert.ok(html.includes('aria-pressed="true"'), 'the chosen option must be marked for assistive tech');
}

async function testSubmittingSendsAnswersAndRendersResults() {
  const practice = {
    allowed: true,
    questions: [
      { id: 'q1', question: 'First?', options: ['A', 'B', 'C', 'D'] },
      { id: 'q2', question: 'Second?', options: ['A', 'B', 'C', 'D'] },
    ],
    mastery: { mastery: 0, total: 0, secure: 0 },
  };
  const grade = {
    correct: 1, total: 2, percent: 50, passed: false, mistakes: ['q2'],
    results: [
      { id: 'q1', chosen: 1, answerIndex: 1, correct: true, explanation: 'Because reasons.' },
      { id: 'q2', chosen: 0, answerIndex: 2, correct: false, explanation: 'It is option C.' },
    ],
  };
  const harness = createHarness({
    user: { uid: 'u1' },
    practiceResponse: practice,
    gradeResponse: () => grade,
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.loadPractice('l1');
  await flush();
  prep.chooseAnswer('q1', 1);
  prep.chooseAnswer('q2', 0);
  await prep.submitPractice();
  await flush();

  const submitCall = harness.calls.find((c) => c.name === 'submitPracticeAttempt');
  assert.ok(submitCall, 'the attempt must be submitted to the server');
  // The answers object is created inside the vm realm, so compare by value
  // rather than by prototype identity.
  assert.equal(JSON.stringify(submitCall.data.answers), JSON.stringify({ q1: 1, q2: 0 }));
  assert.ok(submitCall.data.attemptId, 'an attempt id is required for idempotency');

  const html = harness.document.getElementById('practiceBody').innerHTML;
  assert.ok(html.includes('1/2'), 'the score must be shown');
  assert.ok(html.includes('It is option C'), 'the explanation is revealed only after grading');
  assert.ok(html.includes('· correct'), 'the right option must be marked');
  assert.ok(html.includes('· your answer'), 'the wrong choice must be marked');
}

async function testPracticeIsHiddenWhenTheLessonIsPaywalled() {
  const lessonResult = {
    allowed: false,
    reason: 'free_limit_reached',
    paywall: { headline: 'Limit', detail: 'Buy', suggestedPlan: 'subject_pass', scopeHint: 'Micro' },
    lesson: { topic: 'Locked', previewScenes: [] },
  };
  const harness = createHarness({ user: { uid: 'u1' }, lessonResult });
  await flush();
  harness.document.getElementById('practice').hidden = false;
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l2');
  await flush();
  assert.equal(harness.document.getElementById('practice').hidden, true, 'practice must not be offered on a paywalled lesson');
}

async function testRevisionQueueRendersAndHandlesEmpty() {
  const revision = {
    dueCount: 2,
    moreDue: 3,
    items: [
      { lessonId: 'l1', subject: 'Microeconomics', topic: 'Elasticity', question: { id: 'q1', question: 'Why?', options: ['A', 'B', 'C', 'D'] } },
      { lessonId: 'l2', subject: 'Physics', topic: 'Ohm', question: { id: 'q2', question: 'How?', options: ['A', 'B', 'C', 'D'] } },
    ],
  };
  const harness = createHarness({ user: { uid: 'u1' }, revisionResponse: revision });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openRevision();
  await flush();

  const html = harness.document.getElementById('revisionBody').innerHTML;
  assert.ok(html.includes('Why?'));
  assert.ok(html.includes('Microeconomics'), 'the subject context must be shown');
  assert.match(harness.document.getElementById('revisionSub').textContent, /3 more later/);
}

async function testEmptyRevisionQueueIsEncouragingNotBlank() {
  const harness = createHarness({ user: { uid: 'u1' }, revisionResponse: { items: [], dueCount: 0, moreDue: 0 } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openRevision();
  await flush();
  const html = harness.document.getElementById('revisionBody').innerHTML;
  assert.ok(/All clear/i.test(html), 'an empty queue must say so plainly');
  assert.ok(/tomorrow/i.test(html), 'and explain how items get there');
}

async function testPracticeWithoutABankExplainsRatherThanFailing() {
  const harness = createHarness({
    user: { uid: 'u1' },
    practiceResponse: { allowed: true, questions: [], unavailable: 'Practice for this lesson is being prepared.' },
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.loadPractice('l1');
  await flush();
  const html = harness.document.getElementById('practiceBody').innerHTML;
  assert.ok(/being prepared/i.test(html), 'a missing bank must be stated honestly');
}

async function testPlanCardsSayWhoEachPlanIsFor() {
  // A price list without a "who this is for" line makes the buyer do the
  // deciding. Every paid plan must answer it.
  const { document } = createHarness();
  await flush();
  const html = document.getElementById('plansBody').innerHTML;
  for (const word of ['45 days', 'programme and semester', 'for a year']) {
    assert.ok(html.includes(word), `plan copy must state its duration: "${word}"`);
  }
  const notes = (html.match(/plan-note/g) || []).length;
  assert.ok(notes >= 4, `every plan needs a "who it is for" note, found ${notes}`);
}

async function testFreePlanNeverThreatensACharge() {
  // The free card is where trust is won or lost. It must not read like a trial
  // that quietly becomes a subscription. Checked as a pattern rather than a word
  // list: "no trial that turns into a charge" is a promise, not a threat, and a
  // substring check cannot tell the difference.
  const { api } = createHarness();
  const text = JSON.stringify(api.PLAN_COPY.free).toLowerCase();

  for (const pattern of [/(?<!no )auto[- ]?renew/, /free trial(?! that)/, /credit card (on file|required)/, /cancel before/]) {
    assert.ok(!pattern.test(text), `the free plan must not imply a future charge (${pattern})`);
  }
  assert.ok(text.includes('no card'), 'the free plan should say plainly that no card is needed');
  assert.ok(!/\bafter which\b|\bthen ₹/.test(text), 'free must not quietly become paid');
}

async function testDemoModeIsNeverEnteredOnARealDomain() {
  // The failure this guards against: a missing or unexpected hostname silently
  // turning the live shop into a demo that takes no money.
  for (const host of [
    'vriddhi-studio.web.app',
    'vriddhiprep.in',
    'www.vriddhiprep.in',
    'prep.vriddhiprep.in',
    '',
  ]) {
    const { api } = createHarness({ hostname: host });
    assert.equal(
      api.isLocalPreview(),
      false,
      `"${host || '(empty)'}" must NOT be treated as a preview host`
    );
  }
}

async function testDemoModeIsEnteredOnlyOnLocalHosts() {
  for (const host of ['localhost', '127.0.0.1', 'abc123.e2b.app', 'prep.local']) {
    const { api } = createHarness({ hostname: host });
    assert.equal(api.isLocalPreview(), true, `"${host}" should be recognised as a preview host`);
    assert.equal(api.state.demo, true, 'a preview host must switch the transport to the demo bridge');
  }
}

async function testDemoCheckoutDoesNotCallRazorpay() {
  // The sandbox must never attempt to load the Razorpay SDK: on a preview host
  // there is no account and no keys, and a failed script load is a dead button.
  const calls = [];
  const { api, window, document } = createHarness({
    hostname: 'localhost',
    fetchImpl: (url) => {
      calls.push(String(url));
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, planId: 'semester' }) });
    },
  });
  window.Razorpay = () => {
    throw new Error('the demo must not open a real Razorpay checkout');
  };

  const order = {
    orderId: 'order-demo-1',
    planId: 'semester',
    planName: 'Semester',
    amountPaise: 49900,
    demoCheckout: true,
  };

  await api.runDemoCheckout(order);

  assert.ok(document.getElementById('demoPayDialog').classList.contains('open'), 'the sandbox panel must open');
  assert.ok(
    document.getElementById('demoPaySummary').innerHTML.includes('₹499'),
    'the sandbox panel must show the real price'
  );
  assert.ok(
    document.getElementById('demoPaySummary').innerHTML.includes('order-demo-1'),
    'the sandbox panel must show the order it is confirming'
  );

  await api.confirmDemoPayment();

  assert.ok(
    calls.some((url) => url.endsWith('/api/confirmCheckoutPayment')),
    'confirming must run the same endpoint a real payment would'
  );
  assert.equal(
    document.getElementById('demoPayDialog').classList.contains('open'),
    false,
    'the panel must close after confirming'
  );
}

async function testDemoCheckoutIsNotReachableInProduction() {
  const { api, window } = createHarness({ hostname: 'vriddhiprep.in' });
  assert.equal(api.state.demo, false, 'production must use real callables');
  assert.equal(typeof window.Razorpay, 'undefined', 'the harness must not have stubbed Razorpay');
}

async function testPlanCopyClaimsOnlyWhatIsBuilt() {
  const { api } = createHarness();
  const all = Object.values(api.PLAN_COPY).flatMap((plan) => plan.features).join(' ').toLowerCase();
  // Every promise on a price card must correspond to something in the build.
  for (const promise of ['practice', 'revision']) {
    assert.ok(all.includes(promise), `plan cards should mention ${promise} because it now exists`);
  }
  assert.equal(all.includes('offline audio'), false, 'offline audio is not built, so it must not be sold');
}

// ── runner ──────────────────────────────────────────────────────────────────

const tests = [
  testEscapesUntrustedCatalogueText,
  testCatalogueRendersOnBoot,
  testCatalogueCardShowsWhatIsInside,
  testCourseListNarrowsToTheChosenSemester,
  testCatalogueCardSaysNothingItDoesNotKnow,
  testAnUnlockedLessonIsMarkedAsOwned,
  testEmptyCatalogueShowsLaunchCopy,
  testBackendFailureDoesNotBlankThePage,
  testPlansRenderWithPricesAndFreeDisabled,
  testActivePlanIsShownAsCurrentNotOfferedAgain,
  testLessonRendersScenesWhenAllowed,
  testPaywallShowsForRefusedLesson,
  testFriendlyErrorsAreActionableNotRaw,
  testCanvasRendererToleratesEmptyAndHostileScenes,
  testPalettesAreDefinedForEverySceneIndex,
  testPlanCopyMatchesServerPrices,
  testPracticeStripsAnswersBeforeDisplay,
  testChoosingAnAnswerMarksItWithoutSubmitting,
  testSubmittingSendsAnswersAndRendersResults,
  testPracticeIsHiddenWhenTheLessonIsPaywalled,
  testRevisionQueueRendersAndHandlesEmpty,
  testEmptyRevisionQueueIsEncouragingNotBlank,
  testPracticeWithoutABankExplainsRatherThanFailing,
  testPlanCopyClaimsOnlyWhatIsBuilt,
  testPlanCardsSayWhoEachPlanIsFor,
  testSubjectPickerFiltersTheFullList,
  testSubjectCartTotalsAndUpsellsAnnualForTwoSubjects,
  testEngineeringPurchaseAsksForBranch,
  testNonEngineeringPurchaseHasNoBranchPicker,
  testFreePlanNeverThreatensACharge,
  testDemoModeIsNeverEnteredOnARealDomain,
  testDemoModeIsEnteredOnlyOnLocalHosts,
  testDemoCheckoutDoesNotCallRazorpay,
  testDemoCheckoutIsNotReachableInProduction,
  testKeywordSearchNarrowsLoadedLessonsAndClears,
  testSemesterSelectIsSentToTheBackendFilter,
  testPurchaseDialogReplacesBrowserPrompts,
  testPurchaseDialogValidatesScopeBeforeOrder,
  testSemesterPurchaseDialogProducesValidScope,
  testCreditPillShowsRemainingFreeLessons,
  testSignedOutVisitorWatchesTeaserImmediately,
  testTeaserFallsBackToSignInWithoutPreviewScenes,
  testHeroWatchButtonOpensFirstFreeLesson,
  testGoogleSignInExplainsItselfWhenUnavailable,
  testPreviewParamForcesDemoOnAProductionHost,
  testProductionHostStaysLiveWithoutTheParam,
  testPreviewParamMustBeExactlyOne,
  testEveryRenderedInlineHandlerIsParseableLikeABrowserWould,
  testReexplainRowAppearsOnlyInsideAnEntitledLesson,
  testReexplainSwapsTheSceneAndOffersTheOriginal,
  testDoubtSolverRendersTheMiniLessonWithAnHonestLabel,
  testAutoAdvancePlaysTheNextSceneWhenNarrationEnds,
  testAutoPlayToggleStopsTheMarch,
  testDoubtHistoryChipsReopenAnswersWithoutCallingTheBackend,
  testSignupCapturesTheLeadProfileAndValidatesIt,
  testSemesterPassCoverageMirrorMatchesTheServerRules,
  testShelfMarksLessonsOutsideASemesterPass,
  testSemesterBannerTellsTheTruthWhileBrowsing,
  testPaywallNamesTheSemesterTheLearnerCrossedInto,
  testLanguageHandoffSendsSignedOutLearnersToSignIn,
  testLanguageSwapFetchesTheDeckAndRendersTheTranslatedScene,
  testKannadaNarrationUsesTheKannadaVoiceAndLangTag,
  testMissingVoiceFallsBackToEnglishNarrationWithTranslatedCaptions,
  testTranslationFailureAndDemoFallbackNeverBlankTheScene,
  testLanguagePickerIsDisabledOnTeaserAndPaywallSheets,
  testLanguagePickerReEnablesInsideAnAllowedLesson,
  testPlanCardsShowThePricesTheServerReports,
  testPlanCardsShowTheNameTheOwnerSet,
  testACompanyPrepLinkOpensTheModuleItTests,
  testAShelfPinnedByALinkSurvivesTheProfileArriving,
  testTheAptitudeShelfOffersAPurchaseInsteadOfJustBrowsing,
  testBuyingAptitudeScopesTheOrderToTheAptitudeShelf,
  testSigningInRecordsALeadEvenWithoutAProfile,
  testACompleteProfileDoesNotAskForALeadAgain,
  testUnlimitedFreeAccountsSeeAnUnlimitedState,
  testSignedInHeroDiffersAndContinuesTheLastLesson,
  testCatalogueDrillsDownSemesterModuleTopicSubtopic,
  testSyllabusSkeletonShowsEverySemesterWithProductionRows,
  testProgrammeScopingFiltersTheShelfToOneProgramme,
  testPaidLearnersLoseTheLoudPlansButton,
  testSyllabusRegistryPicksTheLearnersBranch,
  testANewAccountDoesNotInheritThePreviousStudentsShelf,
  testSigningInAgainAsTheSameAccountKeepsTheShelf,
  testACourseOpensStraightIntoItsModules,
  testSiblingCoursesAreNotAdvertisedInsideACourse,
  testBranchChipsScopeTheShelfToOneBranch,
  testProfileCompletionBannersDialogsAndScopes,
  testSignInRestoresTheSavedProfileBranchAndSemester,
  testCseSemesterOneShowsNoOtherBranchLessons,
  testAnonymousVisitorGetsOneFreeTeaserPerDevice,
  testBcaIsAProgrammeOfItsOwn,
  testUgGroupOpensItsProgrammesAsSubChips,
  testChipSwitchReusesCachedCatalogue,
  testAptitudeShelfIsOpenToEveryProgramme,
  testAptitudeGroupsBySubject,
  testAptitudeIgnoresSemesterFilter,
  testEngineeringCodesStayOnEngineeringShelf,
  testDrillDownKeepsEveryProgrammeAndBranch,
  testFreeLessonsShowOnePerGroupAndCoursesSortBySemester,
  testLessonFeedbackSendsARatingAndSuggestion,
  testMobileFieldClampsToTenDigits,
  testASearchThatFindsNothingAsksInsteadOfApologising,
  testAskingWhileSignedOutPromptsSignInAndSendsNothing,
  testAskingWhileSignedInRecordsTheTopicAndSaysHowManyAsked,
  testGoogleSignInFallsBackToRedirectWhenThePopupIsBlocked,
];

const autoScenes = [
  { kind: 'intro', kicker: "TODAY'S IDEA", title: 'Scene one', body: 'First explanation.' },
  { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Scene two', body: 'Second explanation.' },
];

function makeAutoHarness(extra = {}) {
  return createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    lessonResult: { allowed: true, lesson: { id: 'l1', topic: 'Sorting', scenes: autoScenes }, consumedFreeCredit: false },
    catalogue: [{ id: 'l1', topic: 'Sorting', subject: 'C', program: 'B.E. / B.Tech', freePreview: true, previewScenes: autoScenes.slice(0, 1) }],
    ...extra,
  });
}

async function testAutoAdvancePlaysTheNextSceneWhenNarrationEnds() {
  const harness = makeAutoHarness();
  await flush();
  const api = harness.window.VriddhiPrep;
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l1');
  await flush();
  // Make the browser speech stub finish instantly, like a fast voice.
  harness.window.speechSynthesis.speak = (utterance) => setTimeout(() => utterance.onend && utterance.onend(), 0);
  const speakScene = harness.sandbox.speakScene || harness.window.speakScene;
  speakScene();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(api.state.sceneIndex, 1, 'narration ending advances to scene two and speaks it');
  assert.equal(api.state.speaking, false, 'the walk stops after the last scene');
  const toggleLabel = harness.document.getElementById('autoPlayToggle').textContent;
  assert.match(toggleLabel, /Auto-play: On/);
}

async function testAutoPlayToggleStopsTheMarch() {
  const harness = makeAutoHarness();
  await flush();
  const api = harness.window.VriddhiPrep;
  const toggleAutoPlay = harness.sandbox.toggleAutoPlay || harness.window.toggleAutoPlay;
  toggleAutoPlay();
  assert.match(harness.document.getElementById('autoPlayToggle').textContent, /Auto-play: Off/);
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l1');
  await flush();
  harness.window.speechSynthesis.speak = (utterance) => setTimeout(() => utterance.onend && utterance.onend(), 0);
  const speakScene = harness.sandbox.speakScene || harness.window.speakScene;
  speakScene();
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(api.state.sceneIndex, 0, 'with auto-play off the learner stays on the scene');
  assert.equal(api.state.speaking, false);
}

async function testDoubtHistoryChipsReopenAnswersWithoutCallingTheBackend() {
  const harness = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    solveDoubtResponse: {
      title: 'Why binary search beats linear search',
      scenes: [
        { kind: 'intro', kicker: "TODAY'S IDEA", title: 'The guessing game', body: 'Open the middle.' },
        { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Halve, then halve again', body: 'Each check throws away half.' },
        { kind: 'trick', kicker: 'REMEMBER IT', title: 'Sorted first', body: 'No sorting, no binary search.' },
      ],
      cached: false,
    },
  });
  await flush();
  const api = harness.window.VriddhiPrep;
  const solveDoubt = harness.sandbox.solveDoubt || harness.window.solveDoubt;
  harness.document.getElementById('doubtQuestion').value = 'why is binary search faster?';
  await solveDoubt();
  await flush();
  const historyHtml = harness.document.getElementById('doubtHistory').innerHTML;
  assert.match(historyHtml, /Why binary search beats linear search/, 'the answered doubt becomes a chip');
  const callsBefore = harness.calls.filter((c) => c.name === 'solveDoubt').length;
  const restoreDoubt = harness.sandbox.restoreDoubt || harness.window.restoreDoubt;
  restoreDoubt(0);
  await flush();
  assert.equal(harness.document.getElementById('sheet').classList.contains('open'), true, 'the chip reopens the mini lesson');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Why binary search beats linear search');
  assert.equal(harness.calls.filter((c) => c.name === 'solveDoubt').length, callsBefore, 're-opening never calls the backend');
  assert.equal(api.state.doubtHistory.length, 1, 'history dedupes by title');
}

async function testSignupCapturesTheLeadProfileAndValidatesIt() {
  const harness = createHarness({ user: null });
  await flush();
  const api = harness.window.VriddhiPrep;
  // A production-shaped auth stub: sign-up succeeds without firing the observer.
  api.state.auth = {
    createUserWithEmailAndPassword: async () => ({ user: {} }),
    signInWithEmailAndPassword: async () => {},
  };
  const toggleAuthMode = harness.sandbox.toggleAuthMode || harness.window.toggleAuthMode;
  toggleAuthMode();
  assert.equal(harness.document.getElementById('profileFields').hidden, false, 'sign-up shows the lead-capture fields');

  // Missing name: the name is required before anything else.
  const submitSignIn = harness.sandbox.submitSignIn || harness.window.submitSignIn;
  await submitSignIn({ preventDefault() {} });
  assert.match(harness.document.getElementById('authError').textContent, /full name/i);

  // Missing mobile: validation speaks the learner's language, no account, no call.
  harness.document.getElementById('authName').value = 'Asha Rao';
  await submitSignIn({ preventDefault() {} });
  assert.match(harness.document.getElementById('authError').textContent, /mobile/i);

  // Complete form: account created, profile captured through the callable.
  harness.document.getElementById('authEmail').value = 'new.student@example.com';
  harness.document.getElementById('authPassword').value = 'secret1';
  harness.document.getElementById('authProgramme').value = 'B.Tech';
  harness.document.getElementById('authPhone').value = '98450 12345';
  harness.document.getElementById('authCollege').value = 'RV College of Engineering';
  harness.document.getElementById('authBranchSelect').value = 'CSE';
  harness.document.getElementById('authSemester').value = '3';
  await submitSignIn({ preventDefault() {} });
  const profileCall = harness.calls.find((c) => c.name === 'saveLearnerProfile');
  assert.ok(profileCall, 'the lead reaches the backend through the callable');
  assert.equal(profileCall.data.phone, '+919845012345');
  assert.equal(profileCall.data.name, 'Asha Rao');
  assert.equal(profileCall.data.college, 'RV College of Engineering');
  assert.equal(profileCall.data.branch, 'CSE');
  assert.equal(profileCall.data.programme, 'B.E. / B.Tech', 'B.Tech is the catalogue programme (programme scoping)');
  assert.equal(profileCall.data.degree, 'B.Tech', 'the degree is kept separately');
  assert.equal(profileCall.data.semester, 3);
  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), false, 'the dialog closes on success');
  assert.match(harness.document.getElementById('toast').textContent, /You're in as new\.student@example\.com/, 'sign-in success is impossible to miss');
}

async function testReexplainRowAppearsOnlyInsideAnEntitledLesson() {
  const fullScenes = [
    { kind: 'intro', kicker: "TODAY'S IDEA", title: 'Pointer idea', body: 'b1' },
    { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Dereference', body: 'b2' },
  ];
  const allowed = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    lessonResult: { allowed: true, lesson: { id: 'l1', topic: 'Pointers Fundamentals', scenes: fullScenes }, consumedFreeCredit: true },
    catalogue: [{ id: 'l1', topic: 'Pointers Fundamentals', subject: 'C', program: 'B.E. / B.Tech', freePreview: true, previewScenes: fullScenes.slice(0, 1) }],
  });
  await flush();
  const api = allowed.window.VriddhiPrep;
  const openLesson = allowed.sandbox.openLesson || allowed.window.openLesson;
  await openLesson('l1');
  await flush();
  assert.equal(allowed.document.getElementById('sheet').classList.contains('open'), true);
  assert.equal(allowed.document.getElementById('reexplainRow').hidden, false, 're-explain actions live inside an entitled lesson');

  const teaser = createHarness({
    catalogue: [{ id: 'l1', topic: 'Pointers Fundamentals', subject: 'C', program: 'B.E. / B.Tech', freePreview: true, previewScenes: fullScenes.slice(0, 1) }],
  });
  await flush();
  const openTeaser = teaser.sandbox.openTeaser || teaser.window.openTeaser;
  await openTeaser('l1');
  await flush();
  assert.equal(teaser.document.getElementById('sheet').classList.contains('open'), true);
  assert.equal(teaser.document.getElementById('reexplainRow').hidden, false, 'the teaser shows the chips to invite sign-in');
  const teaserReexplain = teaser.sandbox.onReexplain || teaser.window.onReexplain;
  await teaserReexplain('simpler');
  assert.equal(teaser.document.getElementById('authDialog').classList.contains('open'), true, 'a signed-out tap asks for sign-in');
  assert.match(teaser.document.getElementById('authError').textContent, /re-explain/i);
}

async function testReexplainSwapsTheSceneAndOffersTheOriginal() {
  const scenes = [
    { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Dereferencing', body: 'The original wording.', narration: 'Original narration.', animation: { visualType: 'concept-map', visualLabels: ['a'] } },
    { kind: 'trick', kicker: 'REMEMBER IT', title: 'Star means value', body: 'b' },
  ];
  const harness = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    lessonResult: { allowed: true, lesson: { id: 'l1', topic: 'Pointers Fundamentals', scenes }, consumedFreeCredit: false },
    catalogue: [{ id: 'l1', topic: 'Pointers Fundamentals', subject: 'C', program: 'B.E. / B.Tech', freePreview: true, previewScenes: scenes.slice(0, 1) }],
    reexplainResponse: { title: 'Dereferencing, gently', body: 'A gentler wording.', steps: ['one', 'two'], narration: 'Gentle narration.', cached: false },
  });
  await flush();
  const api = harness.window.VriddhiPrep;
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l1');
  await flush();
  assert.equal(harness.document.getElementById('sheetSceneTitle').textContent, 'Dereferencing');

  const onReexplain = harness.sandbox.onReexplain || harness.window.onReexplain;
  await onReexplain('simpler');
  await flush();
  assert.equal(harness.document.getElementById('sheetSceneTitle').textContent, 'Dereferencing, gently', 'the rewrite takes over the stage');
  assert.equal(harness.document.getElementById('sheetCopy').textContent, 'A gentler wording.');
  assert.match(harness.document.getElementById('sheetNote').textContent, /verified facts/i, 'the label promises facts unchanged');
  assert.equal(harness.document.getElementById('reexplainReset').hidden, false, 'one tap returns to the approved wording');
  assert.equal(api.state.reexplain.mode, 'simpler', 'the mode travels for the cache key');

  const reset = harness.sandbox.resetReexplain || harness.window.resetReexplain;
  reset();
  await flush();
  assert.equal(harness.document.getElementById('sheetSceneTitle').textContent, 'Dereferencing', 'reset restores the approved scene');
}

async function testDoubtSolverRendersTheMiniLessonWithAnHonestLabel() {
  const harness = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    solveDoubtResponse: {
      title: 'Why binary search beats linear search',
      scenes: [
        { kind: 'intro', kicker: "TODAY'S IDEA", title: 'The guessing game', body: 'Open the middle of a sorted book.' },
        { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Halve, then halve again', body: 'Each check throws away half.' },
        { kind: 'trick', kicker: 'REMEMBER IT', title: 'Sorted first', body: 'No sorting, no binary search.' },
      ],
      cached: true,
    },
  });
  await flush();
  const api = harness.window.VriddhiPrep;
  const solveDoubt = harness.sandbox.solveDoubt || harness.window.solveDoubt;
  harness.document.getElementById('doubtQuestion').value = 'why is binary search faster?';
  await solveDoubt();
  await flush();

  assert.equal(harness.document.getElementById('sheet').classList.contains('open'), true, 'the mini lesson plays in the same player');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Why binary search beats linear search');
  assert.match(harness.document.getElementById('sceneCounter').textContent, /Scene 1 of 3/);
  assert.match(harness.document.getElementById('sheetNote').textContent, /AI-generated/i, 'the label is honest about provenance');
  assert.match(harness.document.getElementById('sheetNote').textContent, /Not the human-checked catalogue/i);
  assert.equal(harness.document.getElementById('paywall').hidden, true);
  assert.match(harness.document.getElementById('doubtStatus').textContent, /cache/i, 'the learner sees caching working for them');
  assert.equal(api.state.scenes.length, 3);
}


async function testKeywordSearchNarrowsLoadedLessonsAndClears() {
  const catalogue = [
    { id: 'l1', topic: 'Price elasticity of demand', subject: 'Microeconomics', program: 'B.Com', summary: 'Responsiveness' },
    { id: 'l2', topic: 'Depreciation', subject: 'Financial Accounting', program: 'B.Com', summary: 'Straight line' },
  ];
  const harness = createHarness({ catalogue });
  await flush();
  harness.document.getElementById('findInput').value = 'elasticity';
  harness.window.VriddhiPrep.applyFind();
  await flush();
  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.match(html, /Price elasticity of demand/);
  assert.doesNotMatch(html, /Depreciation/);
  assert.match(harness.document.getElementById('catalogueInfo').innerHTML, /1 matching lesson/);
  harness.window.VriddhiPrep.clearFind();
  const all = harness.document.getElementById('catalogueBody').innerHTML;
  assert.match(all, /Microeconomics/, 'clearing the search returns to the course list');
  assert.match(all, /Financial Accounting/);
  assert.doesNotMatch(all, /Price elasticity of demand/, 'no lesson cards once the search is cleared');
}

async function testSemesterSelectIsSentToTheBackendFilter() {
  // The semester narrows the engineering course list already on the page. No
  // request carries a semester, and the other semester's course is hidden, not
  // shown as production.
  const catalogue = [
    { id: 's2', topic: 'Binary Trees', subject: 'Data Structures', program: 'B.E. / B.Tech', branch: 'CSE', semester: '2', summary: 's', freePreview: true },
    { id: 's3', topic: 'Pointers', subject: 'C', program: 'B.E. / B.Tech', branch: 'CSE', semester: '3', summary: 's', freePreview: true },
  ];
  const harness = createHarness({ catalogue });
  await flush();
  harness.window.VriddhiPrep.setFilter('B.E. / B.Tech');
  await flush();
  harness.window.VriddhiPrep.setSemester('3');
  await flush();
  const listCalls = harness.calls.filter((call) => call.name === 'listCatalog');
  for (const call of listCalls) assert.equal(call.data.semester, undefined, 'no semester is sent to listCatalog');
  assert.equal(harness.window.VriddhiPrep.state.semester, '3');
  const body = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(body.includes('course-name">C<'), 'the chosen semester course shows');
  assert.ok(!body.includes('Data Structures'), 'other semesters are hidden, not shown as production');
  assert.ok(!body.includes('In production'), 'no production rows for the chosen semester');
}

async function testPurchaseDialogReplacesBrowserPrompts() {
  const catalogue = [
    { id: 'l1', topic: 'Elasticity', subject: 'Microeconomics', program: 'B.Com', summary: 'x' },
  ];
  const harness = createHarness({ user: { uid: 'u1' }, catalogue });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('subject_pass', { subject: 'Microeconomics' });
  assert.equal(harness.document.getElementById('purchaseDialog').classList.contains('open'), true);
  assert.equal(harness.document.getElementById('purchaseSubjectField').hidden, false);
  assert.equal(harness.document.getElementById('purchaseSubject').value, 'Microeconomics');
  assert.match(harness.document.getElementById('purchaseSubject').innerHTML, /Microeconomics/);
  prep.confirmPurchaseScope();
  await flush();
  const order = harness.calls.find((call) => call.name === 'createPlanOrder');
  assert.equal(order.data.planId, 'subject_pass');
  assert.equal(order.data.subject, 'Microeconomics');
  assert.equal(harness.document.getElementById('purchaseDialog').classList.contains('open'), false);
}

async function testSubjectCartTotalsAndUpsellsAnnualForTwoSubjects() {
  const catalogue = [
    { id: 'l1', topic: 'Elasticity', subject: 'Microeconomics', program: 'B.Com', summary: 'x' },
    { id: 'l2', topic: 'Ledgers', subject: 'Financial Accounting', program: 'B.Com', summary: 'x' },
  ];
  const harness = createHarness({ user: { uid: 'u1' }, catalogue });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const doc = harness.document;
  prep.startPurchase('subject_pass');
  doc.getElementById('purchaseSubject').value = 'Microeconomics';
  prep.addPurchaseSubject();
  assert.equal(doc.getElementById('purchaseUpsell').hidden, true, 'no upsell for one subject');
  assert.match(doc.getElementById('purchaseTotal').textContent, /1 subject/);
  doc.getElementById('purchaseSubject').value = 'Financial Accounting';
  prep.addPurchaseSubject();
  assert.equal(doc.getElementById('purchaseUpsell').hidden, false, 'upsell appears at two subjects');
  assert.match(doc.getElementById('purchaseTotal').textContent, /2 subjects × ₹199 = ₹398/);
  assert.match(doc.getElementById('purchaseUpsell').innerHTML, /₹899/);
  // Duplicates are refused, not double-charged.
  doc.getElementById('purchaseSubject').value = 'Microeconomics';
  prep.addPurchaseSubject();
  assert.match(doc.getElementById('purchaseError').textContent, /already in your cart/);
  prep.removePurchaseSubject(0);
  assert.match(doc.getElementById('purchaseTotal').textContent, /1 subject/);
  assert.equal(harness.calls.some((call) => call.name === 'createPlanOrder'), false, 'nothing ordered yet');
}

async function testSubjectPickerFiltersTheFullList() {
  const catalogue = [
    { id: 'l1', topic: 'Elasticity', subject: 'Microeconomics', program: 'B.Com', summary: 'x' },
    { id: 'l2', topic: 'Ledgers', subject: 'Financial Accounting', program: 'B.Com', summary: 'x' },
  ];
  const harness = createHarness({ user: { uid: 'u1' }, catalogue });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('subject_pass');
  // The sheet loads the full lesson cards on demand, so the list fills after a tick.
  await flush();
  const doc = harness.document;
  assert.match(doc.getElementById('purchaseSubject').innerHTML, /Financial Accounting/, 'every subject is offered');
  assert.match(doc.getElementById('purchaseSubject').innerHTML, /Microeconomics/);

  doc.getElementById('purchaseSubjectFilter').value = 'fin';
  prep.renderPurchaseSubjects();
  const filtered = doc.getElementById('purchaseSubject').innerHTML;
  assert.match(filtered, /Financial Accounting/);
  assert.ok(!filtered.includes('Microeconomics'), 'the filter hides subjects that do not match');
  assert.match(doc.getElementById('purchaseSubjectCount').textContent, /1 of 2/);
}

async function testPurchaseDialogValidatesScopeBeforeOrder() {
  const harness = createHarness({ user: { uid: 'u1' } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('subject_pass');
  harness.document.getElementById('purchaseSubject').value = '   ';
  prep.confirmPurchaseScope();
  await flush();
  assert.match(harness.document.getElementById('purchaseError').textContent, /choose a subject/i);
  assert.equal(harness.calls.some((call) => call.name === 'createPlanOrder'), false);
}

async function testSemesterPurchaseDialogProducesValidScope() {
  const harness = createHarness({ user: { uid: 'u1' } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('semester', { programme: 'B.Com', semester: '3' });
  assert.equal(harness.document.getElementById('purchaseProgrammeField').hidden, false);
  assert.equal(harness.document.getElementById('purchaseSemesterField').hidden, false);
  assert.equal(harness.document.getElementById('purchaseProgramme').value, 'B.Com');
  assert.equal(harness.document.getElementById('purchaseSemester').value, '3');
  prep.confirmPurchaseScope();
  await flush();
  const order = harness.calls.find((call) => call.name === 'createPlanOrder');
  assert.equal(order.data.planId, 'semester');
  assert.equal(order.data.programme, 'B.Com');
  assert.equal(order.data.semester, '3');
}

async function testEngineeringPurchaseAsksForBranch() {
  const harness = createHarness({ user: { uid: 'u1' } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('semester', { programme: 'B.E. / B.Tech', semester: '3' });
  const doc = harness.document;
  assert.equal(doc.getElementById('purchaseBranchField').hidden, false, 'engineering shows the branch picker');
  const options = doc.getElementById('purchaseBranch').innerHTML;
  for (const branch of ['CSE', 'ECE', 'EEE', 'MECH', 'CIVIL']) {
    assert.ok(options.includes(`value="${branch}"`), `the ${branch} branch is offered`);
  }

  prep.confirmPurchaseScope();
  await flush();
  assert.match(doc.getElementById('purchaseError').textContent, /choose your branch/i);
  assert.equal(harness.calls.some((call) => call.name === 'createPlanOrder'), false, 'no order without a branch');

  doc.getElementById('purchaseBranch').value = 'ECE';
  prep.confirmPurchaseScope();
  await flush();
  const order = harness.calls.find((call) => call.name === 'createPlanOrder');
  assert.equal(order.data.programme, 'B.E. / B.Tech');
  assert.equal(order.data.branch, 'ECE');
}

async function testNonEngineeringPurchaseHasNoBranchPicker() {
  const harness = createHarness({ user: { uid: 'u1' } });
  await flush();
  harness.window.VriddhiPrep.startPurchase('semester', { programme: 'B.Com', semester: '3' });
  assert.equal(harness.document.getElementById('purchaseBranchField').hidden, true);
}

async function testCreditPillShowsRemainingFreeLessons() {
  const harness = createHarness({
    user: { uid: 'u1' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 1, unlockedLessonIds: [] },
  });
  await flush();
  const pill = harness.document.getElementById('creditPill');
  assert.equal(pill.hidden, false);
  assert.match(pill.textContent, /2 of 3 free left/);
}

const teaserScenes = [
  { kind: 'intro', kicker: 'IDEA', title: 'Intro scene', body: 'Body one', steps: [] },
  { kind: 'concept', kicker: 'CORE IDEA', title: 'Core scene', body: 'Body two', steps: ['step a'] },
];

async function testSignedOutVisitorWatchesTeaserImmediately() {
  const harness = createHarness({
    catalogue: [{ id: 'l1', topic: 'Elasticity', subject: 'Microeconomics', program: 'B.Com', summary: 'x', freePreview: true, previewScenes: teaserScenes }],
  });
  await flush();
  const api = harness.window.VriddhiPrep;
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l1');
  await flush();

  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), false, 'no sign-in wall before any value is shown');
  assert.equal(harness.document.getElementById('sheet').classList.contains('open'), true, 'the teaser plays immediately');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Elasticity');
  assert.match(harness.document.getElementById('sceneCounter').textContent, /Scene 1 of 2/);
  assert.equal(harness.document.getElementById('paywall').hidden, false);
  assert.match(harness.document.getElementById('paywallCta').textContent, /free/i, 'one clear free sign-in CTA');
  assert.equal(harness.document.getElementById('practice').hidden, true, 'practice is not offered on the teaser');
  assert.equal(api.state.pendingLessonId, 'l1', 'the lesson is remembered for after sign-in');

  harness.document.getElementById('paywallCta').onclick();
  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), true, 'the CTA opens sign-in');
}

async function testTeaserFallsBackToSignInWithoutPreviewScenes() {
  const harness = createHarness({
    catalogue: [{ id: 'l2', topic: 'No preview shipped', subject: 'Physics', program: 'B.Sc', freePreview: true }],
  });
  await flush();
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  await openLesson('l2');
  await flush();
  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), true);
  assert.equal(harness.window.VriddhiPrep.state.pendingLessonId, 'l2');
}

async function testHeroWatchButtonOpensFirstFreeLesson() {
  const harness = createHarness({
    catalogue: [
      { id: 'l1', topic: 'Elasticity first', subject: 'Microeconomics', program: 'B.Com', freePreview: true, previewScenes: teaserScenes },
      { id: 'l2', topic: 'Second lesson', subject: 'Physics', program: 'B.Sc', freePreview: true, previewScenes: teaserScenes },
    ],
  });
  await flush();
  const api = harness.window.VriddhiPrep;
  api.openFirstFreeLesson();
  await flush();
  assert.equal(harness.document.getElementById('sheet').classList.contains('open'), true, 'one click reaches a playing lesson');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Elasticity first');
  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), false);
}

async function testGoogleSignInExplainsItselfWhenUnavailable() {
  const harness = createHarness({ catalogue: [] });
  await flush();
  const openAuth = harness.sandbox.openAuth || harness.window.openAuth;
  openAuth('');
  await harness.window.VriddhiPrep.signInWithGoogle();
  const message = harness.document.getElementById('authError').textContent;
  assert.match(message, /not available|demo/i, 'a friendly explanation, never a raw Firebase error');
  assert.doesNotMatch(message, /firebase|internal|undefined/i);
}

async function testASearchThatFindsNothingAsksInsteadOfApologising() {
  // The dead end is the most valuable moment on the page: it is the one time a
  // learner says exactly what to write next. "No lessons published yet" read like
  // a broken site and lost the signal.
  const catalogue = [{
    id: 'l1', topic: 'Price elasticity', subject: 'Microeconomics', program: 'B.Com',
    semester: '3', freePreview: true, sceneCount: 7,
  }];
  const harness = createHarness({ catalogue });
  await flush();
  harness.document.getElementById('findInput').value = 'marginal costing';
  harness.window.VriddhiPrep.applyFind();
  await flush();

  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(/No lesson for/.test(html), 'the search miss is named');
  assert.match(html, /id="askForLesson"/, 'and it offers to ask');
  assert.doesNotMatch(html, /No lessons published yet/, 'a search miss is not an empty catalogue');
}

async function testAskingWhileSignedOutPromptsSignInAndSendsNothing() {
  const harness = createHarness({ catalogue: [] });
  await flush();
  const api = harness.window.VriddhiPrep;
  api.state.query = 'marginal costing';
  await api.askForLesson();
  await flush();

  assert.equal(harness.calls.some((call) => call.name === 'requestLesson'), false,
    'an unattributable request is not worth recording');
  assert.equal(harness.document.getElementById('authDialog').classList.contains('open'), true,
    'the sign-in dialog explains why');
}

async function testAskingWhileSignedInRecordsTheTopicAndSaysHowManyAsked() {
  const harness = createHarness({ catalogue: [], user: { uid: 'u1', email: 'learner@example.com' } });
  await flush();
  const api = harness.window.VriddhiPrep;
  harness.responses.requestLesson = (data) => ({
    ok: true, key: 'any--marginal-costing', topic: data.topic, count: 3, alreadyAsked: false, status: 'open', remainingToday: 4,
  });

  api.state.query = 'marginal costing';
  api.state.myProgramme = 'B.Com';
  api.state.semester = '3';
  await api.askForLesson();
  await flush();

  const sent = harness.calls.find((call) => call.name === 'requestLesson');
  assert.ok(sent, 'the request reaches the server');
  assert.equal(sent.data.topic, 'marginal costing');
  assert.equal(sent.data.programme, 'B.Com');
  assert.equal(sent.data.semester, '3');
  assert.match(harness.document.getElementById('askNote').textContent, /3 students have asked for this/);
}

async function testGoogleSignInFallsBackToRedirectWhenThePopupIsBlocked() {
  const harness = createHarness({ catalogue: [] });
  await flush();
  const calls = [];
  const state = harness.window.VriddhiPrep.state;
  state.auth = {
    // jscpd:ignore-start
    signInWithPopup: async () => {
      const error = new Error('popup blocked');
      error.code = 'auth/popup-blocked';
      throw error;
    },
    signInWithRedirect: async () => { calls.push('redirect'); },
    // jscpd:ignore-end
  };
  state.demo = false;
  harness.window.firebase = {
    auth: { GoogleAuthProvider: function GoogleAuthProvider() { this.setCustomParameters = () => {}; } },
  };
  await harness.window.VriddhiPrep.signInWithGoogle();
  await flush();
  assert.deepEqual(calls, ['redirect'], 'a blocked popup hands over to the redirect flow');
  assert.doesNotMatch(harness.document.getElementById('authError').textContent, /firebase|undefined/i);
}

async function testPreviewParamForcesDemoOnAProductionHost() {
  const harness = createHarness({ hostname: 'vriddhi-studio.web.app', search: '?preview=1' });
  await flush();
  const api = harness.window.VriddhiPrep;
  assert.equal(api.previewOverride(), true);
  assert.equal(api.state.demo, true, 'an explicit ?preview=1 enters demo even on the production host');
  assert.equal(harness.document.getElementById('demoBadge').hidden, false, 'the page says it is a demo');
}

async function testProductionHostStaysLiveWithoutTheParam() {
  const harness = createHarness({ hostname: 'vriddhi-studio.web.app' });
  await flush();
  const api = harness.window.VriddhiPrep;
  assert.equal(api.previewOverride(), false);
  assert.equal(api.state.demo, false, 'without the parameter the production host stays live');
}

async function testPreviewParamMustBeExactlyOne() {
  const harness = createHarness({ hostname: 'vriddhi-studio.web.app', search: '?preview=0' });
  await flush();
  assert.equal(harness.window.VriddhiPrep.previewOverride(), false, 'preview=0 is not a demo request');
}

/**
 * Parse inline handlers the way a real browser does. A handler built as
 * onclick="openLesson("id")" silently compiles as just `openLesson(` — the
 * exact bug that made every lesson card unclickable in production (reported
 * from a real browser as prep.html:1 SyntaxError: Unexpected end of input)
 * while every logic-level test stayed green. Decode the attribute exactly like
 * HTML does, then require the handler source to be parseable JavaScript.
 */
function decodeHtmlAttribute(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function assertInlineHandlersParse(html, label) {
  const handlers = [...String(html).matchAll(/onclick="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(handlers.length > 0, `${label}: expected at least one inline handler to check`);
  for (const raw of handlers) {
    const source = decodeHtmlAttribute(raw);
    let error = null;
    try {
      new Function(source);
    } catch (caught) {
      error = caught;
    }
    assert.ok(!error, `${label}: inline handler "${raw}" is broken JavaScript once the browser parses the attribute (${error && error.message})`);
  }
}

async function testEveryRenderedInlineHandlerIsParseableLikeABrowserWould() {
  const practice = {
    allowed: true,
    questions: [{ id: 'q1', question: 'What does &x give?', options: ['Value', 'Address', 'Copy', 'Size'] }],
    mastery: { mastery: 0, total: 0, secure: 0 },
  };
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [
      { id: 'l1', topic: 'Pointers', subject: 'Problem Solving through C Programming', program: 'B.E. / B.Tech', semester: '1', freePreview: true, previewScenes: teaserScenes },
      { id: 'l2', topic: 'Matrices', subject: 'Engineering Mathematics - I', program: 'B.E. / B.Tech', semester: '1', freePreview: true, previewScenes: teaserScenes },
    ],
    practiceResponse: practice,
  });
  await flush();
  const prep = harness.window.VriddhiPrep;

  assertInlineHandlersParse(harness.document.getElementById('catalogueBody').innerHTML, 'catalogue cards');
  assertInlineHandlersParse(harness.document.getElementById('filters').innerHTML, 'programme chips');

  prep.setFilter('B.E. / B.Tech');
  await flush();
  assertInlineHandlersParse(harness.document.getElementById('filters').innerHTML, 'programme chips after filtering');

  await prep.loadPractice('l1');
  await flush();
  assertInlineHandlersParse(harness.document.getElementById('practiceBody').innerHTML, 'practice options');
}

(async () => {
  let failed = 0;
  for (const test of tests) {
    try {
      await test();
      console.log(`ok   ${test.name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${test.name}`);
      console.error(`     ${error.message}`);
    }
  }
  if (failed) {
    console.error(`\n${failed} frontend test(s) failed.`);
    process.exit(1);
  }
  console.log('\nFrontend storefront tests passed.');
})();

// ── semester pass shelf behaviour (owner: buy 1 sem → restrict the rest) ─────

const SEMESTER_PASS = {
  planId: 'semester', planName: 'Semester', scope: 'programme',
  scopeProgramme: 'B.E. / B.Tech', scopeSemester: '1', active: true,
  monthlyLessonLimit: null, usedThisMonth: 0, unlockedLessonIds: [], plans: [],
};

const TWO_SEMESTER_CATALOGUE = [
  { id: 'csem1', topic: 'Loops Fundamentals', subject: 'C Programming', program: 'B.E. / B.Tech', semester: '1', durationLabel: '4m', summary: 's', freePreview: false },
  { id: 'csem2', topic: 'Differential equations', subject: 'Mathematics - II', program: 'B.E. / B.Tech', semester: '2', durationLabel: '4m', summary: 's', freePreview: false },
];

async function testSemesterPassCoverageMirrorMatchesTheServerRules() {
  // The shelf mirror must agree with decideLessonAccess — a badge that shows
  // "In your pass" for a lesson the server would refuse is a false promise.
  const prep = createHarness().window.VriddhiPrep;
  const sem1 = { program: 'B.E. / B.Tech', semester: '1', subject: 'C Programming' };
  const sem2 = { program: 'B.E. / B.Tech', semester: '2', subject: 'Mathematics - II' };
  assert.equal(prep.coversLesson(SEMESTER_PASS, sem1), true, 'a Semester 1 pass covers its own semester');
  assert.equal(prep.coversLesson(SEMESTER_PASS, sem2), false, 'a Semester 1 pass must NOT cover Semester 2');
  assert.equal(prep.coversLesson({ active: true, scope: 'all' }, sem2), true, 'annual covers every semester');
  assert.equal(prep.coversLesson({ active: true, scope: 'programme', scopeProgramme: 'B.E. / B.Tech' }, sem2), true, 'a programme pass with no recorded semester covers the programme');
  assert.equal(prep.coversLesson({ active: true, scope: 'subject', scopeSubject: 'Physics' }, { subject: 'physics', program: 'B.Sc' }), true, 'subject scope matches case-insensitively');
  assert.equal(prep.coversLesson({ active: true, scope: 'subject', scopeSubject: 'Physics' }, { subject: 'Maths', program: 'B.Sc' }), false, 'a subject pass does not leak to other subjects');
  assert.equal(prep.coversLesson({ active: false, scope: 'all' }, sem1), false, 'an inactive entitlement covers nothing');
}

async function testShelfMarksLessonsOutsideASemesterPass() {
  const harness = createHarness({
    catalogue: TWO_SEMESTER_CATALOGUE,
    user: { uid: 'u1' },
    entitlements: SEMESTER_PASS,
  });
  await flush();
  harness.document.getElementById('findInput').value = 'a';
  harness.window.VriddhiPrep.applyFind();
  await flush();
  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('In your pass'), 'the covered lesson is labelled');
  assert.ok(html.includes('Semester 2 pass'), 'the other-semester lesson says it needs its own pass');
  assert.equal((html.match(/Semester 2 pass/g) || []).length, 1, 'only the Semester 2 card is locked');
  assert.ok(html.includes('Unlock'), 'a locked card offers Unlock, not Open');
  assert.ok(html.includes('card-locked'), 'the locked card carries the muted styling hook');
}

async function testSemesterBannerTellsTheTruthWhileBrowsing() {
  const harness = createHarness({
    catalogue: TWO_SEMESTER_CATALOGUE,
    user: { uid: 'u1' },
    entitlements: SEMESTER_PASS,
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setSemester('2');
  await flush();
  let banner = harness.document.getElementById('passBanner');
  assert.equal(banner.hidden, false, 'browsing outside the pass shows the banner');
  assert.ok(banner.innerHTML.includes('Semester 2'), 'the banner names the browsed semester');
  assert.ok(banner.innerHTML.includes('Semester 1'), 'the banner names the semester the pass covers');
  assert.ok(banner.innerHTML.includes('scrollToPlans'), 'the banner offers the pass CTA');

  prep.setSemester('1');
  await flush();
  banner = harness.document.getElementById('passBanner');
  assert.equal(banner.hidden, false, 'browsing the owned semester still confirms');
  assert.ok(banner.innerHTML.includes('in your pass'), 'the owned semester gets the positive confirmation');
  assert.ok(!banner.innerHTML.includes('scrollToPlans'), 'no upsell CTA inside the covered semester');
}

async function testPaywallNamesTheSemesterTheLearnerCrossedInto() {
  const harness = createHarness({
    user: { uid: 'u1' },
    entitlements: SEMESTER_PASS,
    catalogue: TWO_SEMESTER_CATALOGUE,
    lessonResult: {
      allowed: false,
      reason: 'out_of_scope',
      paywall: { headline: 'This lesson is outside your current pass.', detail: 'Extend it.', suggestedPlan: 'semester', scopeHint: '2' },
      lesson: { topic: 'Differential equations', semester: '2', previewScenes: [] },
    },
  });
  await flush();
  await harness.window.VriddhiPrep.openLesson('csem2');
  await flush();
  const headline = harness.document.getElementById('paywallHeadline').textContent;
  assert.ok(headline.includes('Semester 2'), 'the paywall names the semester they crossed into');
  assert.ok(headline.includes('Semester 1'), 'the paywall names the semester they own');
}

// ── lesson languages (owner: Kannada, Hindi, Tamil, Telugu, Malayalam) ──────

const BILINGUAL_SCENES = [
  { kind: 'intro', kicker: "TODAY'S IDEA", title: 'Loops', body: 'A loop repeats work.', narration: 'Let us begin with loops.', steps: [], visualLabels: ['init · test · update'] },
  { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Three parts', body: 'Init, test, update.', narration: 'Every loop has three moves.', steps: ['check', 'run'] },
];

const KN_DECK = {
  lang: 'kn',
  cached: true,
  sourceHash: 'abc123',
  scenes: [
    { title: 'ಲೂಪ್‌ಗಳು', body: 'ಒಂದು ಲೂಪ್ ಕೆಲಸವನ್ನು ಪುನರಾವರ್ತಿಸುತ್ತದೆ.', narration: 'ಲೂಪ್‌ಗಳೊಂದಿಗೆ ಪ್ರಾರಂಭಿಸೋಣ. ಇದು ಪುನರಾವರ್ತನೆಯ ಪಾಠ.', steps: [] },
    { title: 'ಮೂರು ಭಾಗಗಳು', body: 'ಪ್ರಾರಂಭ, ಪರೀಕ್ಷೆ, ನವೀಕರಣ.', narration: 'ಪ್ರತಿ ಲೂಪ್ ಮೂರು ಚಲನೆಗಳನ್ನು ಹೊಂದಿದೆ.', steps: ['ಪರಿಶೀಲಿಸಿ', 'ಚಲಿಸಿ'] },
  ],
};

function makeLanguageHarness(extra = {}) {
  const harness = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    lessonResult: { allowed: true, lesson: { id: 'l1', topic: 'Loops Fundamentals', scenes: BILINGUAL_SCENES }, consumedFreeCredit: false },
    catalogue: [{ id: 'l1', topic: 'Loops Fundamentals', subject: 'C Programming', program: 'B.E. / B.Tech', semester: '1', freePreview: true, previewScenes: BILINGUAL_SCENES.slice(0, 1) }],
    ...extra,
  });
  // The default language harness has a cached Kannada deck ready (the server
  // caches per lesson + language, so a repeat learner gets exactly this).
  harness.responses.translateLesson = () => KN_DECK;
  return harness;
}

async function testLanguageHandoffSendsSignedOutLearnersToSignIn() {
  const harness = createHarness();
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setLanguage('kn');
  assert.equal(prep.state.language, 'en', 'a signed-out visitor stays on English');
  assert.ok(harness.document.getElementById('authDialog').classList.contains('open'), 'the sign-in dialog opens (same handoff as re-explain)');
  assert.ok(harness.document.getElementById('toast').textContent.length > 0, 'the toast explains why');
  const select = harness.document.getElementById('langSelect');
  assert.equal(select.value, 'en', 'the picker reverts to English');
}

async function testLanguageSwapFetchesTheDeckAndRendersTheTranslatedScene() {
  const harness = makeLanguageHarness();
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openLesson('l1');
  await flush();
  assert.ok(harness.document.getElementById('sheetCopy').textContent.includes('A loop repeats work.'), 'English renders first, no spinner');
  prep.setLanguage('kn');
  await flush();
  const translateCalls = harness.calls.filter((call) => call.name === 'translateLesson');
  assert.equal(translateCalls.length, 1, 'one callable for the WHOLE deck, not one per scene');
  assert.equal(translateCalls[0].data.lang, 'kn');
  assert.equal(translateCalls[0].data.lessonId, 'l1');
  assert.ok(harness.document.getElementById('sheetCopy').textContent.includes('ಪುನರಾವರ್ತಿಸುತ್ತದೆ'), 'the explanation is Kannada');
  assert.ok(harness.document.getElementById('sheetSceneTitle').textContent.includes('ಲೂಪ್‌ಗಳು'), 'the scene title is Kannada');
  assert.equal(prep.state.language, 'kn', 'the choice sticks');
  assert.equal(harness.window.localStorage.getItem('vriddhiLanguage'), 'kn', 'the choice is remembered across visits');
  prep.setLanguage('en');
  await flush();
  assert.ok(harness.document.getElementById('sheetCopy').textContent.includes('A loop repeats work.'), 'switching back restores the verified English deck');
  assert.equal(harness.calls.filter((call) => call.name === 'translateLesson').length, 1, 'no refetch when returning to English');
}

async function testKannadaNarrationUsesTheKannadaVoiceAndLangTag() {
  const harness = makeLanguageHarness({ voices: [{ lang: 'kn-IN', name: 'Kannada' }, { lang: 'en-IN', name: 'English India' }] });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openLesson('l1');
  await flush();
  prep.setLanguage('kn');
  await flush();
  prep.speakScene();
  assert.ok(harness.utterances.length > 0, 'narration is spoken');
  assert.equal(harness.utterances[0].lang, 'kn-IN', 'the utterance carries the Kannada BCP-47 tag');
  assert.equal(harness.utterances[0].voice && harness.utterances[0].voice.lang, 'kn-IN', 'the Kannada voice is selected');
  assert.ok(harness.utterances[0].text.includes('ಲೂಪ್'), 'the SPOKEN text is the translated narration');
}

async function testMissingVoiceFallsBackToEnglishNarrationWithTranslatedCaptions() {
  const harness = makeLanguageHarness({ voices: [{ lang: 'en-IN', name: 'English India' }] });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openLesson('l1');
  await flush();
  prep.setLanguage('kn');
  await flush();
  prep.speakScene();
  assert.ok(harness.document.getElementById('toast').textContent.includes("isn't installed"), 'the learner is told the device lacks the voice');
  assert.equal(harness.utterances[0].lang, 'en-IN', 'audio stays English rather than mangling Kannada');
  assert.ok(harness.document.getElementById('sheetCopy').textContent.includes('ಪುನರಾವರ್ತಿಸುತ್ತದೆ'), 'captions stay Kannada');
}

async function testTranslationFailureAndDemoFallbackNeverBlankTheScene() {
  const failing = makeLanguageHarness();
  failing.window.VriddhiPrep.state.demo = false;
  failing.responses.translateLesson = () => { throw new Error('provider down'); };
  await flush();
  await failing.window.VriddhiPrep.openLesson('l1');
  await flush();
  failing.window.VriddhiPrep.setLanguage('kn');
  await flush();
  assert.ok(failing.document.getElementById('sheetCopy').textContent.includes('A loop repeats work.'), 'a provider failure keeps the English scene on screen');

  const demo = makeLanguageHarness();
  await flush();
  await demo.window.VriddhiPrep.openLesson('l1');
  await flush();
  demo.responses.translateLesson = () => ({ unavailable: true, note: 'Translation is being switched on in the demo.' });
  demo.window.VriddhiPrep.setLanguage('kn');
  await flush();
  assert.ok(demo.document.getElementById('sheetCopy').textContent.includes('A loop repeats work.'), 'the demo fallback keeps the English scene');
  assert.ok(demo.document.getElementById('toast').textContent.includes('switched on'), 'the demo says honestly what is happening');
}

async function testLanguagePickerIsDisabledOnTeaserAndPaywallSheets() {
  // Owner screenshot: the language picker sat visible on a paywalled teaser
  // and silently did nothing. It must be disabled with a reason there.
  const teaser = createHarness({
    catalogue: [{ id: 'l1', topic: 'Loops Fundamentals', subject: 'C', program: 'B.E. / B.Tech', semester: '1', freePreview: true, previewScenes: BILINGUAL_SCENES.slice(0, 1) }],
  });
  await flush();
  const prep = teaser.window.VriddhiPrep;
  await prep.openLesson('l1');
  await flush();
  let select = teaser.document.getElementById('langSelect');
  assert.equal(select.disabled, true, 'the teaser sheet disables the language picker');
  assert.ok(select.title.length > 0, 'the disabled picker carries a reason');

  const paywalled = createHarness({
    user: { uid: 'u1' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 3, unlockedLessonIds: [], plans: [] },
    catalogue: [{ id: 'l1', topic: 'Loops Fundamentals', subject: 'C', program: 'B.E. / B.Tech', semester: '1', freePreview: true, previewScenes: BILINGUAL_SCENES.slice(0, 1) }],
    lessonResult: { allowed: false, reason: 'free_limit_reached', paywall: { headline: 'Limit', detail: 'Buy' }, lesson: { topic: 'Loops Fundamentals', previewScenes: [] } },
  });
  await flush();
  await paywalled.window.VriddhiPrep.openLesson('l1');
  await flush();
  select = paywalled.document.getElementById('langSelect');
  assert.equal(select.disabled, true, 'the paywall sheet disables the language picker');
  // Changing it anyway (keyboard/select edge) reverts and explains.
  select.value = 'kn';
  paywalled.window.VriddhiPrep.setLanguage('kn');
  assert.ok(paywalled.document.getElementById('toast').textContent.includes('Open the full lesson'), 'the guard explains why nothing happened');
  assert.equal(select.value, 'en', 'the selection reverts to English');
}

async function testLanguagePickerReEnablesInsideAnAllowedLesson() {
  const harness = makeLanguageHarness();
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.openLesson('l1');
  await flush();
  const select = harness.document.getElementById('langSelect');
  assert.equal(select.disabled, false, 'an allowed lesson re-enables the picker');
  assert.equal(select.title, 'Lesson language', 'the reason is cleared');
  prep.setLanguage('kn');
  await flush();
  assert.equal(select.value, 'kn', 'the picker works inside an allowed lesson');
}

async function testPlanCardsShowThePricesTheServerReports() {
  // The owner changes prices in the console; the shelf must show the new
  // prices (listCatalog carries the values actually in force), not stale copy.
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [{ id: 'l1', topic: 'Loops', subject: 'C', program: 'B.E. / B.Tech', semester: '1', freePreview: true }],
    catalogPlans: [
      { id: 'free', name: 'Free', pricePaise: 0, durationDays: 0, scope: 'none' },
      { id: 'subject_pass', name: 'Subject Pass', pricePaise: 14_900, durationDays: 90, scope: 'subject' },
      { id: 'semester', name: 'Semester', pricePaise: 24_900, durationDays: 150, scope: 'programme' },
      { id: 'annual', name: 'Annual', pricePaise: 49_900, durationDays: 365, scope: 'all' },
    ],
  });
  await flush();
  const html = harness.document.getElementById('plansBody').innerHTML;
  assert.ok(html.includes('₹249'), 'the semester card shows the override price');
  assert.ok(html.includes('₹149'), 'the subject card shows the override price');
  assert.ok(html.includes('₹499'), 'the annual card keeps its price');
  assert.ok(!html.includes('₹199'), 'the stale default is gone');
  assert.ok(html.includes('for 150 days'), 'the duration label follows the override');
  // The purchase summary uses the same label, so a learner never confirms a
  // price the server would not charge.
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('semester', { programme: 'B.E. / B.Tech', semester: '1' });
  const summary = harness.document.getElementById('purchaseSummary').innerHTML;
  assert.ok(summary.includes('₹249'), 'the purchase dialog shows the override price too');
}

async function testPlanCardsShowTheNameTheOwnerSet() {
  // The owner renames a plan in the console the same way they reprice it. The
  // name is copy: the plan id, its scope and every stored order stay put, so the
  // card must follow the server's name and the purchase dialog must agree.
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [{ id: 'l1', topic: 'Loops', subject: 'C', program: 'B.E. / B.Tech', semester: '1', freePreview: true }],
    catalogPlans: [
      { id: 'free', name: 'Free', pricePaise: 0, durationDays: 0, scope: 'none' },
      { id: 'subject_pass', name: 'One Subject', pricePaise: 19_900, durationDays: 45, scope: 'subject' },
      { id: 'semester', name: 'Exam Semester Pack', pricePaise: 49_900, durationDays: 120, scope: 'programme' },
      { id: 'annual', name: 'Annual', pricePaise: 89_900, durationDays: 365, scope: 'all' },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const html = harness.document.getElementById('plansBody').innerHTML;
  assert.ok(html.includes('One Subject'), 'the renamed subject card uses the owner\'s name');
  assert.ok(html.includes('Exam Semester Pack'), 'and so does the semester card');
  assert.ok(!html.includes('<h3>Subject Pass</h3>'), 'the code default is gone once a name is set');
  assert.ok(html.includes('<h3>Annual</h3>'), 'a plan the owner did not rename keeps its default');
  assert.equal(prep.planDisplayName('semester'), 'Exam Semester Pack');
  assert.equal(prep.planDisplayName('annual'), 'Annual', 'the default is the fallback, not a blank card');

  prep.startPurchase('semester', { programme: 'B.E. / B.Tech', semester: '1' });
  assert.equal(harness.document.getElementById('purchaseTitle').textContent, 'Unlock Exam Semester Pack',
    'the dialog a learner confirms says the same name');
  assert.ok(harness.document.getElementById('purchaseSummary').innerHTML.includes('Exam Semester Pack'));
  // The plan id is what the server charges and what an order stores: it must not
  // have moved with the copy.
  assert.equal(prep.state.purchase.planId, 'semester');
}

async function testACompanyPrepLinkOpensTheModuleItTests() {
  // companies.html links to `?shelf=Placement Aptitude&q=<module>`. Without the
  // shelf parameter a CSE student's own scope answers "no lesson matches" for a
  // lesson that is published and free to preview.
  const harness = createHarness({
    search: '?shelf=Placement%20Aptitude&q=Percentages',
    repeatCatalogue: true,
    catalogue: [
      { id: 'a1', topic: 'Percentages — base and successive change', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', semester: '', freePreview: true },
      { id: 'b1', topic: 'Loops', subject: 'Problem Solving through C Programming', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', freePreview: true },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  assert.equal(prep.state.filter, 'Placement Aptitude', 'the link pins the aptitude shelf');
  assert.equal(prep.state.query, 'Percentages', 'and the module search it names');
  assert.equal(harness.document.getElementById('findInput').value, 'Percentages', 'the search box shows what is being searched');
  await flush(); await flush();
  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Percentages'), 'the matching module is on screen');
  assert.ok(!html.includes('Loops'), 'and the rest of the catalogue is filtered out');
}

async function testAShelfPinnedByALinkSurvivesTheProfileArriving() {
  const harness = createHarness({
    search: '?shelf=Placement%20Aptitude&q=Percentages',
    repeatCatalogue: true,
    user: { uid: 'u-cse', email: 'cse@example.com' },
    learnerProfile: { name: 'Ravi', programme: 'B.E. / B.Tech', branch: 'CSE', semester: 1 },
    catalogue: [
      { id: 'a1', topic: 'Percentages — base', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', semester: '', freePreview: true },
    ],
  });
  await flush();
  await flush();
  const prep = harness.window.VriddhiPrep;
  assert.equal(prep.state.filter, 'Placement Aptitude',
    'practice from a company page must not be interrupted by the learner\'s own programme');
  assert.equal(prep.state.myProgramme, 'B.E. / B.Tech', 'their programme is still known for the chips');

  // A chip click is a deliberate change of mind and releases the pin.
  prep.setFilter('B.E. / B.Tech');
  assert.equal(prep.state.shelfPinned, false);
}

async function testTheAptitudeShelfOffersAPurchaseInsteadOfJustBrowsing() {
  // Owner report: aptitude was visible to everyone and impossible to buy from
  // where it was visible. The offer bar is the fix, and it must name real prices.
  const harness = createHarness({
    user: { uid: 'u1' },
    repeatCatalogue: true,
    catalogue: [
      { id: 'a1', topic: 'Percentages', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', semester: '', freePreview: true },
      { id: 'a2', topic: 'Syllogisms', subject: 'Logical Reasoning', program: 'Placement Aptitude', semester: '', freePreview: true },
    ],
    catalogPlans: [
      { id: 'free', name: 'Free', pricePaise: 0, durationDays: 0, scope: 'none' },
      { id: 'subject_pass', name: 'Subject Pass', pricePaise: 19_900, durationDays: 45, scope: 'subject' },
      { id: 'semester', name: 'Semester', pricePaise: 49_900, durationDays: 120, scope: 'programme' },
      { id: 'annual', name: 'Annual', pricePaise: 89_900, durationDays: 365, scope: 'all' },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const offer = harness.document.getElementById('shelfOffer');

  assert.equal(offer.hidden, true, 'no offer on the default shelf');

  prep.setFilter('Placement Aptitude');
  await flush();
  assert.equal(offer.hidden, false, 'the aptitude shelf sells itself');
  assert.ok(offer.innerHTML.includes('₹499'), 'the whole-shelf price comes from the server, not from copy');
  assert.ok(offer.innerHTML.includes('₹199'), 'and so does the single-subject price');
  assert.match(offer.innerHTML, /\d+ subjects · \d+ lessons/, 'it counts what is actually on the shelf');
  assert.ok(offer.innerHTML.includes('Unlock all aptitude'));
  assert.ok(offer.innerHTML.includes('One subject'));
}

async function testBuyingAptitudeScopesTheOrderToTheAptitudeShelf() {
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [
      { id: 'a1', topic: 'Percentages', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', semester: '', freePreview: true },
    ],
    catalogPlans: [
      { id: 'free', name: 'Free', pricePaise: 0, durationDays: 0, scope: 'none' },
      { id: 'subject_pass', name: 'Subject Pass', pricePaise: 19_900, durationDays: 45, scope: 'subject' },
      { id: 'semester', name: 'Semester', pricePaise: 49_900, durationDays: 120, scope: 'programme' },
      { id: 'annual', name: 'Annual', pricePaise: 89_900, durationDays: 365, scope: 'all' },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.startPurchase('semester', { programme: 'Placement Aptitude' });
  const programme = harness.document.getElementById('purchaseProgramme');
  assert.equal(programme.value, 'Placement Aptitude', 'the order is scoped to the aptitude shelf');
  assert.equal(harness.document.getElementById('purchaseBranchField').hidden, true,
    'aptitude has no branches, so the branch field must not appear');
  assert.equal(prep.state.purchase.planId, 'semester');
}

async function testSigningInRecordsALeadEvenWithoutAProfile() {
  // The owner's calling list used to depend on the signup form: a Google account
  // produced no row at all. Signing in now asks the server to write the row from
  // the verified token, without inventing a phone number.
  const harness = createHarness({ user: { uid: 'g-1', email: 'new@example.com' }, learnerProfile: null });
  await flush();
  await flush();
  const calls = harness.calls.filter((entry) => entry.name === 'ensureMyLead');
  assert.equal(calls.length, 1, 'one idempotent call per account, not one per render');
  const store = harness.window.localStorage;
  assert.equal(store.getItem('vriddhiProgramme'), null, 'nothing is scoped from a profile that does not exist');
}

async function testACompleteProfileDoesNotAskForALeadAgain() {
  const harness = createHarness({
    user: { uid: 'u-1', email: 'has@example.com' },
    learnerProfile: { name: 'Ananya', programme: 'B.Com', branch: 'Commerce', semester: 3 },
  });
  await flush();
  await flush();
  assert.equal(harness.calls.filter((entry) => entry.name === 'ensureMyLead').length, 0,
    'an account with a profile is already in the list');
}

async function testUnlimitedFreeAccountsSeeAnUnlimitedState() {
  // Owner request: jayashree199528@gmail.com and smanoj1813@gmail.com must
  // never be blocked by the 3-lesson cap, and the chrome must SAY so instead
  // of "0 of 3 free left".
  const harness = createHarness({
    user: { uid: 'u-owner', email: 'jayashree199528@gmail.com' },
    entitlements: {
      planId: 'free', planName: 'Free', unlimitedFree: true,
      monthlyLessonLimit: null, usedThisMonth: 9, unlockedLessonIds: [], plans: [],
    },
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  await prep.refreshEntitlement();
  await flush();
  assert.equal(harness.document.getElementById('creditPill').textContent, 'Unlimited free access',
    'the pill shows unlimited instead of "0 of 3 free left"');
  assert.ok(harness.document.getElementById('heroNote').textContent.includes('unlimited free lessons'),
    'the hero note says the account is unlimited');
  assert.equal(harness.document.getElementById('heroEyebrow').textContent, 'Welcome back — pick up where you stopped',
    'a signed-in learner is greeted (the page must visibly change after sign-in)');
}

async function testSignedInHeroDiffersAndContinuesTheLastLesson() {
  // Owner report: before and after sign-in looked identical. Signed in, the
  // primary CTA becomes "Continue where you left off" and actually reopens the
  // remembered lesson; signed out, the marketing CTA stays.
  const lesson = { id: 'l1', topic: 'Loops', subject: 'C', program: 'B.E. / B.Tech', semester: '1', freePreview: true };
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [lesson],
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 1, unlockedLessonIds: ['l1'], plans: [] },
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const cta = harness.document.getElementById('heroPrimaryCta');
  assert.equal(cta.textContent, 'Continue where you left off', 'signed-in CTA is the continue CTA');
  assert.ok(!harness.document.getElementById('heroEyebrow').textContent.includes('Reviewed by an academic'),
    'the default marketing eyebrow is swapped out when signed in');

  // Remember a lesson (the allowed path records it), then continue.
  prep.rememberLastLesson('l1');
  prep.continueLastLesson();
  await flush();
  assert.ok(harness.document.getElementById('sheet').classList.contains('open'), 'continue reopens the remembered lesson');

  // A fresh account with nothing remembered falls back to the first lesson.
  const fresh = createHarness({
    user: { uid: 'u2' },
    catalogue: [lesson],
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
  });
  await flush();
  fresh.window.VriddhiPrep.continueLastLesson();
  await flush();
  assert.ok(fresh.document.getElementById('sheet').classList.contains('open'), 'no memory yet falls back to a lesson');

  // Signed out, the marketing CTA is back.
  const anon = createHarness({ catalogue: [lesson] });
  await flush();
  const anonCta = anon.document.getElementById('heroPrimaryCta');
  assert.equal(anonCta.textContent, 'Watch a lesson now');
  assert.equal(anon.document.getElementById('heroEyebrow').textContent, 'Reviewed by an academic before it ships');

  // The exhausted-free note quotes the price actually in force, not a hardcoded ₹99.
  const priced = createHarness({
    user: { uid: 'u3' },
    catalogPlans: [
      { id: 'free', name: 'Free', pricePaise: 0, durationDays: 0, scope: 'none' },
      { id: 'subject_pass', name: 'Subject Pass', pricePaise: 14_900, durationDays: 90, scope: 'subject' },
    ],
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 3, unlockedLessonIds: [], plans: [] },
  });
  await flush();
  await priced.window.VriddhiPrep.refreshEntitlement();
  assert.ok(priced.document.getElementById('heroNote').textContent.includes('₹149'),
    'the exhausted note quotes the live subject-pass price');
}

async function testCatalogueDrillsDownSemesterModuleTopicSubtopic() {
  // Owner request: the drill-down must not be a flat wall of cards. The course
  // list opens each course to a Semester → Module → Topic drill-down, and inside
  // each topic the scene titles are the subtopics, each clickable to its scene.
  const catalogue = [
    { id: 'm4a', topic: 'Pointers and arrays', subject: 'C Programming', program: 'B.E. / B.Tech', semester: '1',
      module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 'Addresses, not values.', freePreview: true,
      sceneCount: 3, subtopics: ['A pointer is an address', 'Arrays decay to pointers', 'Null and dangling'],
      previewScenes: BILINGUAL_SCENES.slice(0, 3) },
    { id: 'm1a', topic: 'Algorithms Fundamentals', subject: 'C Programming', program: 'B.E. / B.Tech', semester: '1',
      module: 'Semester 1 · Module 1 · Algorithms (CSE-BCSE104)', summary: 'What makes an algorithm.', freePreview: true,
      sceneCount: 3, subtopics: ['Every algorithm: input to output', 'Finite and terminating'],
      previewScenes: BILINGUAL_SCENES.slice(0, 3) },
    { id: 's2a', topic: 'Differential equations', subject: 'Mathematics', program: 'B.E. / B.Tech', semester: '2',
      module: 'Semester 2 · Module 1 · Matrices (BMAT102)', summary: 'Rates of change.', freePreview: true,
      sceneCount: 3, subtopics: ['What is a derivative'], previewScenes: BILINGUAL_SCENES.slice(0, 3) },
  ];
  const harness = createHarness({ catalogue });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setFilter('B.E. / B.Tech');
  await flush();
  let html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('course-name">C Programming<') && html.includes('course-name">Mathematics<'), 'the course list shows each course as a row');
  assert.ok(!html.includes('Module 1 · Algorithms'), 'no module tree loads on the course list');
  assert.ok(!html.includes('semester-head'), 'the drill-down waits until a course opens');

  prep.openCourse('B.E. / B.Tech', 'C Programming', '');
  await flush();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('>Semester 1<'), 'the opened course has a Semester 1 block');
  assert.ok(!html.includes('>Semester 2<'), 'other courses stay out of the opened course');
  assert.ok(html.indexOf('Module 1 · Algorithms') < html.indexOf('Module 4 · Pointers'),
    'modules sort by module number, not catalogue order');
  assert.ok(!html.includes('CSE-BCSE104'), 'course codes are not shown on the module row');
  assert.ok(html.includes('module-body" hidden'), 'module bodies start collapsed');
  assert.ok(html.includes('Algorithms Fundamentals'), 'the open first semester already lists its topics');

  // Expand a module → its topic cards appear.
  prep.toggleModule('1·1');
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Pointers and arrays'), 'expanding the module reveals its topics');
  assert.ok(html.includes('3 subtopics inside'), 'a topic offers its subtopics');

  // Expand subtopics → scene titles; click one → the lesson opens at that scene.
  prep.toggleSubtopics('m4a');
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Arrays decay to pointers'), 'subtopic titles are the scene titles');
  assert.ok(!html.includes('secret'), 'no scene bodies leak into the tree');
  prep.openLessonAt('m4a', 1);
  await flush();
  assert.ok(harness.document.getElementById('sheet').classList.contains('open'), 'a subtopic opens the lesson');
  assert.equal(prep.state.sceneIndex, 1, 'the lesson lands on the clicked subtopic scene');

  // Search from the course list keeps the flat grid (hits, not a hierarchy).
  prep.closeCourse();
  await flush();
  harness.document.getElementById('findInput').value = 'Pointers';
  prep.applyFind();
  await flush();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('class="cards"'), 'search renders the flat card grid');
  assert.ok(!html.includes('semester-head'), 'search hides the drill-down tree');

  // Clearing the search returns to the course list.
  prep.clearFind();
  await flush();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('course-rows'), 'clearing the search restores the course list');
}

async function testSyllabusSkeletonShowsEverySemesterWithProductionRows() {
  // Owner request: "complete the CSE all 6 sem". The engineering course list shows
  // skeleton courses still being produced as "In production" rows, so the
  // structure is visible before every lesson is authored.
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [{
      id: 'c1', topic: 'Pointers and arrays', subject: 'C Programming', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1',
      module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true, sceneCount: 3,
      subtopics: ['A pointer is an address'],
    }],
  });
  harness.window.VRIDDHI_SYLLABUS = {
    programme: 'B.E. / B.Tech',
    semesters: [
      { semester: 1, courses: [
        { code: 'CSE-BCSE104', name: 'Problem Solving through C Programming', modules: [{ title: 'Pointers', subtopics: 3 }] },
        { code: 'CSE-BPHY102', name: 'Applied Engineering Physics', modules: [{ title: 'Quantum Mechanics', subtopics: 5 }] },
      ] },
      { semester: 2, courses: [
        { code: 'CSE-BMAT201', name: 'Engineering Mathematics - II', modules: [{ title: 'ODEs', subtopics: 5 }] },
      ] },
    ],
  };
  await flush();
  harness.window.VriddhiPrep.setFilter('B.E. / B.Tech');
  await flush();
  const html = harness.document.getElementById('catalogueBody').innerHTML;

  assert.ok(html.includes('Applied Engineering Physics'), 'a sem-1 course without lessons shows as a production row');
  assert.ok(html.includes('In production'), 'the production badge is shown');
  assert.ok(html.includes('Semester 2 · '), 'a semester with no published lessons still appears, with its courses');
  assert.ok(html.includes('Engineering Mathematics - II'), 'sem-2 courses are listed');
  assert.ok(!html.includes('CSE-BPHY102'), 'course codes are not shown on production rows');
  // A course that already has lessons is not shown again as in production.
  assert.ok(!html.includes('Problem Solving through C Programming'), 'a published course is not shown as in production');
  assert.ok(html.includes('course-name">C Programming<'), 'the published course keeps its row');
  assert.ok(html.indexOf('course-name">C Programming<') < html.indexOf('Applied Engineering Physics'),
    'production rows sort below published courses');

  // Without the syllabus global the list still works, with no production rows.
  const bare = createHarness({ catalogue: [{ id: 'c1', topic: 'T', subject: 'S', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true }] });
  bare.window.VRIDDHI_SYLLABUS = null;
  await flush();
  bare.window.VriddhiPrep.setFilter('B.E. / B.Tech');
  await flush();
  const bareHtml = bare.document.getElementById('catalogueBody').innerHTML;
  assert.ok(bareHtml.includes('course-name">S<'), 'the published course still lists');
  assert.ok(!bareHtml.includes('In production'), 'no syllabus means no production rows');
}

async function testProgrammeScopingFiltersTheShelfToOneProgramme() {
  // Owner request: a B.Tech/BE CSE student should never browse B.Com lessons.
  // Signup captures the programme; the shelf filters to it and the other
  // programme chips disappear.
  const harness = createHarness({
    catalogue: [
      { id: 'cse1', topic: 'Pointers', subject: 'C Programming', program: 'B.E. / B.Tech', semester: '1', summary: 's', freePreview: true },
      { id: 'bcom1', topic: 'Elasticity', subject: 'Microeconomics', program: 'B.Com', semester: '3', summary: 's', freePreview: true },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const catalogueCalls = () => harness.calls.filter((c) => c.name === 'listCatalog');

  prep.applyProfileProgramme({ programme: 'B.E. / B.Tech' });
  await flush();
  const chips = harness.document.getElementById('filters').innerHTML;
  assert.ok(chips.includes('B.E. / B.Tech'), 'their own programme chip shows');
  assert.ok(!chips.includes('>B.Com<'), 'other programme chips are hidden');
  assert.ok(!chips.includes('>All<'), 'the All chip is hidden too');
  assert.ok(chips.includes('Showing your programme only'), 'the scoping is explained on the page');
  assert.equal(harness.window.localStorage.getItem('vriddhiProgramme'), 'B.E. / B.Tech',
    'the scoping is remembered across visits');
  assert.equal(catalogueCalls().length, 0, 'the course list reads no lessons');
  assert.ok(!harness.document.getElementById('catalogueBody').innerHTML.includes('Elasticity'),
    'the B.Com card is not on a CSE student\'s shelf');

  // An unknown/garbage programme is ignored — the shelf stays open.
  const lax = createHarness({ catalogue: [{ id: 'x1', topic: 'T', subject: 'S', program: 'B.Com', semester: '1', summary: 's', freePreview: true }] });
  await flush();
  lax.window.VriddhiPrep.applyProfileProgramme({ programme: 'PhD Quantum Alchemy' });
  await flush();
  assert.equal(lax.window.VriddhiPrep.state.myProgramme, '', 'a programme outside the chip list is ignored');
}

async function testPaidLearnersLoseTheLoudPlansButton() {
  // Owner request: once a student takes a subscription, the Plans button
  // leaves the main page — a small icon keeps the entry point instead.
  const paid = createHarness({
    user: { uid: 'u1' },
    catalogue: [{ id: 'l1', topic: 'T', subject: 'S', program: 'P', semester: '1', summary: 's', freePreview: true }],
    entitlements: { planId: 'semester', planName: 'Semester', active: true, validUntil: Date.now() + 86400000, daysRemaining: 30, monthlyLessonLimit: null, unlockedLessonIds: [], plans: [] },
  });
  await flush();
  const prep = paid.window.VriddhiPrep;
  await prep.refreshEntitlement();
  assert.equal(paid.document.getElementById('planButton').hidden, true, 'the loud Plans button is hidden for a subscriber');
  assert.equal(paid.document.getElementById('planIcon').hidden, false, 'a small plan icon replaces it');
  assert.ok(paid.document.getElementById('planIcon').title.includes('Semester'), 'the icon names their plan');
  assert.equal(paid.document.getElementById('heroPlansBtn').hidden, true, 'the hero See plans button hides too');

  const free = createHarness({
    user: { uid: 'u2' },
    catalogue: [],
    entitlements: { planId: 'free', planName: 'Free', active: false, monthlyLessonLimit: 3, usedThisMonth: 1, unlockedLessonIds: [], plans: [] },
  });
  await flush();
  await free.window.VriddhiPrep.refreshEntitlement();
  assert.equal(free.document.getElementById('planButton').hidden, false, 'free learners keep the Plans button (conversion path)');
  assert.equal(free.document.getElementById('planIcon').hidden, true, 'the icon stays hidden for free learners');

  const anon = createHarness({ catalogue: [] });
  await flush();
  assert.equal(anon.document.getElementById('planButton').hidden, false, 'signed-out visitors keep the Plans button');
}

async function testSyllabusRegistryPicksTheLearnersBranch() {
  // Owner: "why are ECE EEE MECH CIVIL not uploaded?" — all five branch
  // skeletons now ship in one registry; the learner's branch picks the track.
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [{
      id: 'c1', topic: 'Pointers and arrays', subject: 'C Programming', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1',
      module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true, sceneCount: 3,
      subtopics: ['A pointer is an address'],
    }],
  });
  harness.window.VRIDDHI_SYLLABI = {
    CSE: { programme: 'B.E. / B.Tech', branch: 'CSE', semesters: [{ semester: 1, courses: [{ code: 'CSE-BPHY102', name: 'CSE Physics', modules: [] }] }] },
    ECE: { programme: 'B.E. / B.Tech', branch: 'ECE', semesters: [{ semester: 1, courses: [{ code: 'ECE-BMAT101', name: 'ECE Maths', modules: [] }, { code: 'ECE-BEC303', name: 'Signals & Systems', modules: [] }] }] },
  };
  await flush();
  const prep = harness.window.VriddhiPrep;

  harness.window.VriddhiPrep.setFilter('B.E. / B.Tech');
  await flush();
  let html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('CSE Physics'), 'the default track is CSE');

  prep.state.myBranchKey = 'ECE';
  prep.renderCatalogue();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Signals &amp; Systems'), 'an ECE learner sees the ECE skeleton (escaped & in HTML)');
  assert.ok(!html.includes('ECE-BEC303'), 'course codes are not shown');
  assert.ok(!html.includes('Pointers and arrays'), 'a CSE lesson is not shown on the ECE shelf');
}

async function testANewAccountDoesNotInheritThePreviousStudentsShelf() {
  // Owner report: a brand-new student landed on "Placement Aptitude". The shelf
  // belongs to a person, and this storefront is opened on shared college machines:
  // whatever the last visitor had clicked was still on screen. Google sign-in
  // carries no profile, so nothing re-scoped it.
  const harness = createHarness({ catalogue: [], user: { uid: 'student-a', email: 'a@example.com' } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const store = harness.window.localStorage;

  prep.state.filter = 'Placement Aptitude';
  prep.state.myProgramme = 'B.E. / B.Tech';
  prep.state.semester = '3';
  store.setItem('vriddhiLastLesson', 'les-private');
  store.setItem('vriddhiDoubts', '[{"doubt":"mine"}]');
  store.setItem('vriddhiProfileDone', '1');
  store.setItem('vriddhiLanguage', 'kn');
  store.setItem('vriddhiAutoPlay', '0');

  const switched = prep.adoptAccount({ uid: 'student-b', email: 'b@example.com' });

  assert.equal(switched, true, 'a different uid is a different person');
  assert.equal(prep.state.filter, '', 'the new student starts unscoped, not on the last shelf');
  assert.equal(prep.state.myProgramme, '', 'and not scoped to the last programme');
  assert.equal(prep.state.semester, '', 'the semester filter is the last student\'s too');
  assert.equal(store.getItem('vriddhiLastLesson'), null, 'the last opened lesson is not the next student\'s');
  assert.equal(store.getItem('vriddhiDoubts'), null, 'nor their doubt history');
  assert.equal(store.getItem('vriddhiProfileDone'), null, 'and the new student is asked for their own profile');
  // Device preferences are not a person's: they stay.
  assert.equal(store.getItem('vriddhiLanguage'), 'kn', 'a language preference is the device\'s');
  assert.equal(store.getItem('vriddhiAutoPlay'), '0', 'so is auto-play');
}

async function testSigningInAgainAsTheSameAccountKeepsTheShelf() {
  const harness = createHarness({ catalogue: [], user: { uid: 'student-a', email: 'a@example.com' } });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const store = harness.window.localStorage;
  prep.state.filter = 'B.Com';
  store.setItem('vriddhiLastLesson', 'les-1');

  const switched = prep.adoptAccount({ uid: 'student-a', email: 'a@example.com' });

  assert.equal(switched, false, 'a token refresh is not a new person');
  assert.equal(prep.state.filter, 'B.Com', 'their shelf is untouched');
  assert.equal(store.getItem('vriddhiLastLesson'), 'les-1', 'and so is their place in a lesson');
}

async function testACourseOpensStraightIntoItsModules() {
  // Owner report: opening a course showed "CSE · 25 lessons" and nothing else —
  // a collapsed branch accordion containing the only branch there is. A learner
  // had to click a second time to discover the course had any content.
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [
      { id: 'c1', topic: 'Pointers', subject: 'C Programming', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1',
        module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true, sceneCount: 3 },
      { id: 'c2', topic: 'Algorithms', subject: 'C Programming', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1',
        module: 'Semester 1 · Module 1 · Algorithms (CSE-BCSE104)', summary: 's', freePreview: true, sceneCount: 3 },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setFilter('B.E. / B.Tech');
  await flush();

  await openCourseIn(harness, 'B.E. / B.Tech', 'C Programming');
  const html = harness.document.getElementById('catalogueBody').innerHTML;

  assert.ok(html.includes('Module 1 · Algorithms'), 'the modules are on screen immediately');
  assert.ok(!html.includes('toggleGroup('), 'no branch accordion to click through first');
  assert.ok(!html.includes('hidden">'), 'the semester block is expanded, not hidden behind a chevron');
}

async function testSiblingCoursesAreNotAdvertisedInsideACourse() {
  // The syllabus merge adds a row for every course of the semester that is missing
  // from THIS block. Inside one course that meant listing its siblings as
  // "In production" — including siblings that have published lessons, which made
  // the page contradict its own course list.
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [
      { id: 'c1', topic: 'Pointers', subject: 'Problem Solving through C Programming', program: 'B.E. / B.Tech',
        branch: 'CSE', semester: '1', module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true },
      { id: 'p1', topic: 'Quantum Mechanics', subject: 'Applied Engineering Physics', program: 'B.E. / B.Tech',
        branch: 'CSE', semester: '1', module: 'Semester 1 · Module 1 · Quantum Mechanics (CSE-BPHY102)', summary: 's', freePreview: true },
    ],
  });
  harness.window.VRIDDHI_SYLLABI = {
    CSE: { programme: 'B.E. / B.Tech', branch: 'CSE', semesters: [{ semester: 1, courses: [
      { code: 'CSE-BCSE104', name: 'Problem Solving through C Programming', modules: [{ title: 'Algorithms', subtopics: 5 }] },
      // Has 25 published lessons in the catalogue above, so it is NOT in production.
      { code: 'CSE-BPHY102', name: 'Applied Engineering Physics', modules: [{ title: 'Quantum Mechanics', subtopics: 5 }] },
      { code: 'CSE-BMAT101', name: 'Engineering Mathematics - I', modules: [{ title: 'Matrices', subtopics: 5 }] },
    ] }] },
  };
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setFilter('B.E. / B.Tech');
  await flush();

  await openCourseIn(harness, 'B.E. / B.Tech', 'Problem Solving through C Programming');
  const inside = harness.document.getElementById('catalogueBody').innerHTML;

  assert.ok(inside.includes('Module 4 · Pointers'), 'the opened course still shows its own modules');
  assert.ok(!/In production/i.test(inside), 'no sibling course is advertised inside another course');
  assert.ok(!inside.includes('Applied Engineering Physics'), 'a written sibling is not called "in production"');
  assert.ok(!inside.includes('Engineering Mathematics'), 'an unwritten sibling is not advertised here either');

  // The course LIST still shows the skeleton — that is where it belongs.
  prep.closeCourse();
  await flush();
  const list = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(list.includes('Engineering Mathematics - I'), 'the shelf still lists the planned course');
  assert.match(list, /In production/, 'and still says it is in production');
}

async function testBranchChipsScopeTheShelfToOneBranch() {
  // Owner report: MECH and other branches' modules appeared inside CSE. Their
  // lessons share module titles and differ only by course code, so the shelf
  // must ask for ONE branch and show that branch's syllabus only.
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [
      { id: 'cse1', topic: 'Pointers', subject: 'C', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', module: 'Semester 1 · Module 4 · Pointers (CSE-BCSE104)', summary: 's', freePreview: true, sceneCount: 3, subtopics: ['A pointer is an address'] },
    ],
  });
  harness.window.VRIDDHI_SYLLABI = {
    CSE: { programme: 'B.E. / B.Tech', branch: 'CSE', semesters: [{ semester: 1, courses: [
      { code: 'BCSE104', name: 'Problem Solving through C', modules: [] },
      { code: 'CSE-BPHY102', name: 'CSE Applied Physics', modules: [] },
    ] }] },
    MECH: { programme: 'B.E. / B.Tech', branch: 'MECH', semesters: [{ semester: 1, courses: [
      { code: 'MECH-BME101', name: 'Engineering Mechanics', modules: [] },
    ] }] },
  };
  await flush();
  const prep = harness.window.VriddhiPrep;
  const listCalls = () => harness.calls.filter((c) => c.name === 'listCatalog');

  prep.setFilter('B.E. / B.Tech');
  await flush();
  const chips = harness.document.getElementById('filters').innerHTML;
  for (const branch of ['CSE', 'ECE', 'EEE', 'MECH', 'CIVIL']) {
    assert.ok(chips.includes(`>${branch}<`), `the ${branch} branch chip is offered`);
  }
  assert.equal(listCalls().length, 0, 'the course list reads no lessons');

  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('course-name">C<'), 'the CSE course shows');
  // Each branch is its own heading: CSE courses sit under CSE, never under MECH.
  assert.ok(html.includes('B.E. / B.Tech · CSE'), 'the CSE branch has its own heading');
  assert.ok(!html.includes('Engineering Mechanics'), 'another branch skeleton is not merged into the CSE list');
  assert.ok(html.includes('CSE Applied Physics'), 'a CSE course without lessons is still a production row');
  assert.ok(!html.includes('Problem Solving through C'),
    'a CSE course that already has lessons is not shown again as in production (BCSE104 matches CSE-BCSE104)');

  prep.setBranch('MECH');
  await flush();
  assert.equal(listCalls().length, 0, 'choosing a branch still reads no lessons');
  const mechHtml = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(mechHtml.includes('Engineering Mechanics'), 'the MECH skeleton shows when MECH is chosen');
  assert.ok(!mechHtml.includes('CSE Applied Physics'), 'CSE production rows leave the MECH view');
  assert.ok(!mechHtml.includes('course-name">C<'), 'CSE courses leave the MECH view');

  const before = listCalls().length;
  prep.setFilter('B.Com');
  await flush();
  assert.equal(listCalls().length, before, 'the B.Com course list reads no lessons');
  prep.openCourse('B.Com', 'Subject');
  await flush();
  assert.equal(listCalls().slice(-1)[0].data.branch, undefined, 'a course never sends the branch filter');
  assert.ok(!harness.document.getElementById('filters').innerHTML.includes('>MECH<'), 'branch chips hide for other programmes');
}

async function testProfileCompletionBannersDialogsAndScopes() {
  // Owner complaint: the page looked identical before and after sign-in.
  // Google sign-ins never captured a programme, so the shelf never scoped.
  // The signed-in-only banner + completion dialog fix both.
  const harness = createHarness({
    user: { uid: 'u1' },
    catalogue: [
      { id: 'cse1', topic: 'Pointers', subject: 'C', program: 'B.E. / B.Tech', semester: '1', summary: 's', freePreview: true },
      { id: 'bcom1', topic: 'Elasticity', subject: 'Micro', program: 'B.Com', semester: '3', summary: 's', freePreview: true },
    ],
  });
  await flush();
  const prep = harness.window.VriddhiPrep;

  assert.equal(harness.document.getElementById('profileBanner').hidden, false,
    'a signed-in learner without a profile sees the personalise banner');
  assert.ok(harness.window.localStorage.getItem('vriddhiProfileDone') === null);

  prep.dismissProfileBanner();
  assert.equal(harness.document.getElementById('profileBanner').hidden, true, 'Not now dismisses it');
  assert.equal(harness.window.localStorage.getItem('vriddhiProfileDone'), '1', 'the dismissal is remembered');
  harness.window.localStorage.setItem('vriddhiProfileDone', '');

  prep.renderProfileBanner();
  assert.equal(harness.document.getElementById('profileBanner').hidden, false);
  prep.openProfileDialog();
  const dialog = harness.document.getElementById('authDialog');
  assert.ok(dialog.classList.contains('open'), 'the auth dialog opens as the completion form');
  assert.ok(harness.document.getElementById('authTitle').textContent.includes('Complete your profile'));
  assert.equal(harness.document.getElementById('authEmailField').hidden, true, 'email is hidden in profile mode');
  assert.equal(harness.document.getElementById('authPasswordField').hidden, true, 'password is hidden in profile mode');
  assert.equal(harness.document.getElementById('authSocialBlock').hidden, true, 'the Google button is hidden in profile mode');
  assert.equal(harness.document.getElementById('profileFields').hidden, false, 'the profile fields show');

  // Completing the form (demo mode: no backend call) scopes the shelf.
  harness.document.getElementById('authName').value = 'Asha Rao';
  harness.document.getElementById('authProgramme').value = 'B.E.';
  harness.document.getElementById('authPhone').value = '9845012345';
  harness.document.getElementById('authCollege').value = 'RV College of Engineering';
  harness.document.getElementById('authBranchSelect').value = 'CSE';
  harness.document.getElementById('authSemester').value = '1';
  const submitSignIn = harness.sandbox.submitSignIn || harness.window.submitSignIn;
  await submitSignIn({ preventDefault() {} });
  await flush();
  assert.ok(harness.window.localStorage.getItem('vriddhiProfileDone') === '1', 'completion is remembered');
  assert.ok(harness.document.getElementById('filters').innerHTML.includes('Showing your programme only'),
    'the shelf scoped to the chosen programme');
  assert.ok(!harness.document.getElementById('catalogueBody').innerHTML.includes('Elasticity'),
    'the B.Com card is gone from a scoped shelf');
  assert.equal(prep.state.myBranchKey, 'CSE', 'the branch key drives the syllabus track');
  assert.equal(harness.document.getElementById('profileBanner').hidden, true, 'the banner retires once scoped');

  // A signed-out visitor never sees the banner.
  const anon = createHarness({ catalogue: [] });
  await flush();
  assert.equal(anon.document.getElementById('profileBanner').hidden, true, 'no banner when signed out');
}

async function testSignInRestoresTheSavedProfileBranchAndSemester() {
  // Owner report: a CSE, Semester 2 learner saw every branch and the wrong
  // semester after sign-in. The saved profile must scope the shelf on every
  // sign-in, not only at signup, and the semester must filter client-side.
  const harness = createHarness({
    user: { uid: 'u2' },
    learnerProfile: { name: 'Asha Rao', programme: 'B.E. / B.Tech', degree: 'B.E.', college: 'RVCE', branch: 'CSE', semester: 2 },
    catalogue: [
      { id: 'c2', topic: 'Binary Trees', subject: 'Data Structures', program: 'B.E. / B.Tech', branch: 'CSE', semester: '2', summary: 's', freePreview: true },
    ],
    repeatCatalogue: true,
  });
  await flush();
  await flush();
  const prep = harness.window.VriddhiPrep;
  assert.equal(prep.state.myBranchKey, 'CSE', 'the saved branch drives the shelf');
  assert.equal(prep.state.semester, '2', 'the saved semester is selected');
  const listCalls = harness.calls.filter((c) => c.name === 'listCatalog');
  assert.equal(listCalls.length, 0, 'the course list reads no lessons');
  assert.ok(harness.document.getElementById('filters').innerHTML.includes('Your branch'), 'the branch is locked to the profile');
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Data Structures'), 'the semester-2 CSE course shows');
}

async function testCseSemesterOneShowsNoOtherBranchLessons() {
  // Owner report: CSE, Semester 1 selected, yet other branches' Semester 1
  // modules appeared. This server returns every branch's lesson whatever branch
  // is asked for (what an unscoped or late response looks like), so the client
  // must keep the CSE shelf to CSE lessons on its own.
  const harness = createHarness({
    user: { uid: 'u3' },
    learnerProfile: { name: 'Asha Rao', programme: 'B.E. / B.Tech', degree: 'B.Tech', college: 'RVCE', branch: 'CSE', semester: 1 },
    catalogue: [
      { id: 'cse-s1', topic: 'Pointers', subject: 'C', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', module: 'Semester 1 · Module 4 · Pointers (BCSE104)', summary: 's', freePreview: true },
      { id: 'ece-s1', topic: 'Diodes', subject: 'Electronics', program: 'B.E. / B.Tech', branch: 'ECE', semester: '1', module: 'Semester 1 · Module 2 · Diodes (BECE101)', summary: 's', freePreview: true },
      { id: 'cse-appr', topic: 'Matrices Approved', subject: 'Maths', program: 'B.E. / B.Tech', branch: 'CSE', semester: null, module: 'Semester 1 · Module 1 · Matrices (CSE-BMAT101)', summary: 's', freePreview: true },
      { id: 'mech-s1', topic: 'Engineering Mechanics Lab', subject: 'Mechanics', program: 'B.E. / B.Tech', branch: 'MECH', semester: '1', module: 'Semester 1 · Module 3 · Mechanics (MECH101)', summary: 's', freePreview: true },
    ],
    repeatCatalogue: true,
  });
  await flush();
  await flush();
  const prep = harness.window.VriddhiPrep;
  assert.equal(prep.state.semester, '1', 'Semester 1 is selected from the profile');
  const html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Pointers'), 'the CSE Semester 1 lesson shows');
  assert.ok(!html.includes('Diodes'), 'no ECE Semester 1 lesson');
  assert.ok(!html.includes('Mechanics'), 'no MECH Semester 1 lesson');
  assert.ok(html.includes('Matrices Approved'), 'an approved CSE lesson with no semester field still shows in Semester 1');
}

async function testAnonymousVisitorGetsOneFreeTeaserPerDevice() {
  // Owner decision: a signed-out visitor gets one free lesson teaser, then sign-in.
  // Before this, every lesson's teaser was open to anyone with no limit.
  const previews = (title) => [{ kind: 'intro', kicker: 'TODAY', title, body: `${title} body`, steps: [] }];
  const catalogue = [
    { id: 'a', slug: 'a-slug', topic: 'Alpha', program: 'B.Com', summary: 's', freePreview: true, previewScenes: previews('Alpha intro') },
    { id: 'b', slug: 'b-slug', topic: 'Beta', program: 'B.Com', summary: 's', freePreview: true, previewScenes: previews('Beta intro') },
  ];
  const harness = createHarness({ user: null, catalogue, repeatCatalogue: true });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const dialog = () => harness.document.getElementById('authDialog').classList.contains('open');

  await prep.openLesson('a');
  await flush();
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Alpha', 'the first lesson teaser opens');
  assert.equal(dialog(), false, 'no sign-in prompt for the first free lesson');

  await prep.openLesson('b');
  await flush();
  assert.equal(dialog(), true, 'a second lesson asks for sign-in');
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Alpha', 'the second lesson does not open');

  await prep.openLesson('a');
  await flush();
  assert.equal(harness.document.getElementById('sheetTitle').textContent, 'Alpha', 'the same lesson can be reopened');
}

async function testBcaIsAProgrammeOfItsOwn() {
  // BCA is a programme with no branches. Its chip shows BCA courses, and opening
  // one asks for that course's subject with no engineering branch.
  const catalogue = [
    { id: 'bca1', topic: 'Pointers in C', subject: 'Programming Fundamentals with C', program: 'BCA', branch: null, semester: '1', module: 'Semester 1 · Module 1 · Computing systems and program structure', summary: 's', freePreview: true },
  ];
  const harness = createHarness({ catalogue, repeatCatalogue: true });
  await flush();
  harness.window.VriddhiPrep.setFilter('BCA');
  await flush();
  assert.ok(harness.document.getElementById('filters').innerHTML.includes('>BCA<'), 'the BCA chip is offered');
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Programming Fundamentals with C'), 'the BCA course list shows its subject');
  await openCourseIn(harness, 'BCA', 'Programming Fundamentals with C');
  const listCall = harness.calls.filter((c) => c.name === 'listCatalog').slice(-1)[0];
  assert.equal(listCall.data.subject, 'Programming Fundamentals with C', 'opening the course asks for its subject');
  assert.equal(listCall.data.branch, undefined, 'no engineering branch is sent for BCA');
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Pointers in C'), 'the course lessons show');
}

async function testUgGroupOpensItsProgrammesAsSubChips() {
  // The UG chip lists the UG courses (B.Com, B.Sc, BBA, BA). BCA has its own
  // chip, and engineering is never part of UG.
  const catalogue = [
    { id: 'bca1', topic: 'Pointers in C', subject: 'Programming Fundamentals with C', program: 'BCA', branch: null, semester: '1', module: 'Semester 1 · Module 1 · Computing systems and program structure', summary: 's', freePreview: true },
    { id: 'bcom1', topic: 'Accounting basics', subject: 'Financial Accounting', program: 'B.Com', branch: null, semester: '1', module: 'Semester 1 · Module 1 · Accounting basics', summary: 's', freePreview: true },
    { id: 'ce1', topic: 'Kinematics', subject: 'Engineering Physics', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', module: 'Semester 1 · Module 1 · Kinematics', summary: 's', freePreview: true },
  ];
  const harness = createHarness({ catalogue, repeatCatalogue: true });
  await flush();
  harness.window.VriddhiPrep.setFilter('UG');
  await flush();
  const chips = harness.document.getElementById('filters').innerHTML;
  assert.match(chips, /aria-pressed="true"[^>]*>UG</, 'the UG chip is pressed');
  for (const programme of ['B.Com', 'B.Sc', 'BBA', 'BA']) {
    assert.ok(chips.includes(`>${programme}<`), `${programme} is a UG sub-chip`);
  }
  assert.ok(!chips.includes('>BCA<', chips.indexOf('UG programmes')), 'BCA is not a UG sub-chip');
  const body = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(body.includes('Financial Accounting'), 'the UG course list shows B.Com courses');
  assert.ok(!body.includes('Programming Fundamentals with C'), 'BCA courses stay out of the UG list');
  assert.ok(!body.includes('Engineering Physics'), 'engineering courses stay out of the UG list');
  assert.equal(harness.calls.filter((c) => c.name === 'listCatalog').length, 0, 'the UG list reads no lessons');
  await openCourseIn(harness, 'B.Com', 'Financial Accounting');
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Accounting basics'), 'an opened UG course shows its lessons');
}

async function testAptitudeShelfIsOpenToEveryProgramme() {
  // Placement aptitude is a shelf beside the programme chips, reachable from a
  // scoped B.Com learner's shelf, and never offered as a degree at signup.
  const catalogue = [
    { id: 'apt1', topic: 'Percentages', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', branch: null, semester: '', module: 'Module 1 · Percentages', summary: 's', freePreview: true },
  ];
  const harness = createHarness({ catalogue, repeatCatalogue: true });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.applyProfileProgramme({ programme: 'B.Com' });
  await flush();
  const chips = harness.document.getElementById('filters').innerHTML;
  assert.ok(chips.includes('Placement Aptitude'), 'a scoped learner sees the aptitude shelf');
  assert.ok(chips.includes('>B.Com<'), 'their own programme chip is still there');
  prep.setFilter('Placement Aptitude');
  await flush();
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Quantitative Aptitude'), 'the aptitude course list shows its subjects');
  await openCourseIn(harness, 'Placement Aptitude', 'Quantitative Aptitude');
  const listCall = harness.calls.filter((c) => c.name === 'listCatalog').slice(-1)[0];
  assert.equal(listCall.data.subject, 'Quantitative Aptitude', 'opening an aptitude course asks for its subject');
  assert.ok(harness.document.getElementById('filters').innerHTML.includes('Open to every programme'),
    'the aptitude shelf says it is open to every programme');
  const signup = fs.readFileSync(path.join(__dirname, 'prep.html'), 'utf8');
  assert.ok(!/<option value="Placement Aptitude"/.test(signup), 'aptitude is not offered as a degree at signup');
}

async function testAptitudeGroupsBySubject() {
  // Placement aptitude has no semester. It is grouped by subject (Quantitative,
  // Logical Reasoning, Verbal), with its topics as modules, and never filed
  // under production semesters.
  const lesson = (id, subject, module) => ({
    id, subject, program: 'Placement Aptitude', semester: '', module, topic: id, freePreview: false, subtopics: [],
  });
  const lessons = [
    lesson('q2', 'Quantitative Aptitude', 'Module 2 · Percentages'),
    lesson('q1', 'Quantitative Aptitude', 'Module 1 · Number System'),
    lesson('v1', 'Verbal Ability & Reading Skills', 'Module 1 · Parts of Speech'),
    lesson('r1', 'Logical Reasoning', 'Module 1 · Syllogisms'),
  ];
  const harness = createHarness({ catalogue: [], repeatCatalogue: false });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const tree = prep.buildCatalogTree(lessons);
  assert.equal(JSON.stringify(tree.map((block) => block.label)), JSON.stringify([
    'Quantitative Aptitude', 'Logical Reasoning', 'Verbal Ability & Reading Skills',
  ]), 'three subject groups in order');
  assert.equal(JSON.stringify(tree[0].modules.map((mod) => mod.no)), '[1,2]', 'topics are modules, in number order');
  const html = prep.renderCatalogueTree(lessons, new Set());
  assert.ok(html.includes('Quantitative Aptitude') && html.includes('Logical Reasoning'), 'subject headers render');
  assert.ok(!/Semester \d/.test(html), 'no production semester rows on the aptitude shelf');
  assert.ok(!html.includes('More lessons'), 'nothing falls into a catch-all group');
}

async function testAptitudeIgnoresSemesterFilter() {
  // Aptitude has no semester. Choosing a semester must not empty the aptitude
  // shelf or bring back the engineering "in production" semester rows.
  const lesson = (id, subject, module) => ({
    id, subject, program: 'Placement Aptitude', semester: '', module, topic: id, freePreview: false, subtopics: [],
  });
  const lessons = [lesson('q1', 'Quantitative Aptitude', 'Module 1 · Number System')];
  const harness = createHarness({ catalogue: [], repeatCatalogue: false });
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.state.filter = 'Placement Aptitude';
  prep.state.semester = '1';
  const html = prep.renderCatalogueTree(lessons, new Set());
  assert.ok(html.includes('Quantitative Aptitude'), 'the aptitude group shows under a semester filter');
  assert.ok(!/in production/.test(html), 'no engineering production rows on the aptitude shelf');
  assert.ok(!/CSE-/.test(html), 'no engineering course codes on the aptitude shelf');
  prep.state.semester = '';
  prep.state.filter = '';
}

async function testEngineeringCodesStayOnEngineeringShelf() {
  // CSE course rows (production syllabus) must appear only on the B.E. / B.Tech shelf.
  const lesson = (id, program, semester, module, topic) => ({
    id, subject: 'Accounting', program, semester, module, topic, freePreview: false, subtopics: [],
  });
  const harness = createHarness({ catalogue: [], repeatCatalogue: false });
  harness.window.VRIDDHI_SYLLABI = {
    CSE: { programme: 'B.E. / B.Tech', branch: 'CSE', semesters: [{ semester: 1, courses: [{ code: 'CSE-BMAT101', name: 'Engineering Mathematics - I', modules: [] }] }] },
  };
  await flush();
  const prep = harness.window.VriddhiPrep;
  const bcomLessons = [lesson('b1', 'B.Com', '1', 'Module 1', 'Accounting Principles')];
  prep.state.filter = 'B.Com';
  prep.state.semester = '';
  const bcomHtml = prep.renderCatalogueTree(bcomLessons, new Set());
  assert.ok(!/CSE-/.test(bcomHtml), 'B.Com must not show CSE course codes');
  assert.ok(!/in production/.test(bcomHtml), 'B.Com must not show engineering production rows');
  prep.state.filter = 'BA';
  const baHtml = prep.renderCatalogueTree([], new Set());
  assert.ok(!/CSE-/.test(baHtml), 'BA must not show CSE course codes');
  prep.state.filter = '';
  const allHtml = prep.renderCatalogueTree([], new Set());
  assert.ok(!/In production|CSE-/.test(allHtml), 'the All view shows no production rows or course codes');
  prep.state.filter = 'B.E. / B.Tech';
  const engHtml = prep.renderCatalogueTree([], new Set());
  assert.ok(/In production/.test(engHtml), 'the engineering shelf keeps its production rows');
  prep.state.filter = '';
}

async function testDrillDownKeepsEveryProgrammeAndBranch() {
  // All → programme → branch (engineering) → semester → module → topic.
  // Every branch stays visible on the B.E. shelf; semester keys are unique per programme.
  const lesson = (id, program, branch, semester, topic) => ({
    id, topic, subject: 'Subject', program, branch, semester, module: `Semester ${semester} · Module 1 · Unit (X)`,
    summary: 's', freePreview: false, subtopics: [],
  });
  const harness = createHarness({
    repeatCatalogue: true,
    catalogue: [
      lesson('c1', 'B.E. / B.Tech', 'CSE', '1', 'Cse topic'),
      lesson('e1', 'B.E. / B.Tech', 'ECE', '1', 'Ece topic'),
      lesson('m1', 'B.Com', null, '1', 'Commerce topic'),
      lesson('a1', 'BA', null, '1', 'Arts topic'),
    ],
  });
  harness.window.VRIDDHI_SYLLABI = {
    CSE: { programme: 'B.E. / B.Tech', branch: 'CSE', semesters: [{ semester: 1, courses: [{ code: 'CSE-BMAT101', name: 'Maths', modules: [] }] }] },
    EEE: { programme: 'B.E. / B.Tech', branch: 'EEE', semesters: [{ semester: 1, courses: [{ code: 'EEE-BMAT101', name: 'EEE Maths', modules: [] }] }] },
  };
  await flush();
  const prep = harness.window.VriddhiPrep;
  prep.setFilter('');
  await flush();
  let html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('B.Com') && html.includes('BA'), 'the All view lists each programme as a course group');
  assert.ok(html.includes('Choose a branch'), 'engineering is offered as a branch choice on All');
  assert.ok(!html.includes('Commerce topic'), 'no lessons load on the course list');
  await openCourseIn(harness, 'B.Com', 'Subject');
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('programme:B.Com|1'), 'an opened B.Com course keeps its semester key');
  assert.ok(html.includes('Commerce topic'), 'the opened course shows its lessons');
  assert.ok(!html.includes('Arts topic'), 'other programmes stay out of the opened course');
  prep.setFilter('');
  await flush();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  assert.ok(html.includes('Choose a branch'), 'back on All, the course list returns');

  prep.setFilter('B.E. / B.Tech');
  await flush();
  html = harness.document.getElementById('catalogueBody').innerHTML;
  for (const branch of ['CSE', 'ECE']) {
    assert.ok(html.includes(`B.E. / B.Tech · ${branch}`), `the B.E. shelf lists the ${branch} branch`);
  }
  assert.ok(!html.includes('Commerce topic'), 'the B.E. shelf shows no B.Com lessons');
}

async function testChipSwitchReusesCachedCatalogue() {
  // Browse cost guard: opening a course again must not re-request its lessons.
  // Each request can read a full page, and the same course is opened often.
  const catalogue = [
    { id: 'bcom1', topic: 'Accounting basics', subject: 'Financial Accounting', program: 'B.Com', branch: null, semester: '1', module: 'Semester 1 · Module 1 · Accounting basics', summary: 's', freePreview: true },
  ];
  const harness = createHarness({ catalogue, repeatCatalogue: true });
  await flush();
  const prep = harness.window.VriddhiPrep;
  const listCount = () => harness.calls.filter(call => call.name === 'listCatalog').length;
  await openCourseIn(harness, 'B.Com', 'Financial Accounting');
  const first = listCount();
  assert.ok(first >= 1, 'the course fetched its lessons');
  prep.closeCourse();
  await flush();
  await openCourseIn(harness, 'B.Com', 'Financial Accounting');
  assert.equal(listCount(), first, 'opening the same course again reuses the cache');
  assert.ok(harness.document.getElementById('catalogueBody').innerHTML.includes('Accounting basics'), 'the cached course still renders');
}

async function testFreeLessonsShowOnePerGroupAndCoursesSortBySemester() {
  // Owner request: the All view shows one free lesson from non-tech, one from tech
  // and one from aptitude. Course rows run semester 1 to 8, not A to Z.
  const catalogue = [
    { id: 'n1', topic: 'Newest commerce lesson', subject: 'Accounts', program: 'B.Com', semester: '1', summary: 's', freePreview: true, publishedAt: 50 },
    { id: 't1', topic: 'Tech lesson', subject: 'Zoology Basics', program: 'B.E. / B.Tech', branch: 'CSE', semester: '1', module: 'Semester 1 · Module 1 · Tech lesson (CSE-X1)', summary: 's', freePreview: true, publishedAt: 40 },
    { id: 'a1', topic: 'Aptitude lesson', subject: 'Quantitative Aptitude', program: 'Placement Aptitude', semester: '', module: 'Module 1 · Percentages (APT-1)', summary: 's', freePreview: true, publishedAt: 30 },
    { id: 'n2', topic: 'Older commerce lesson', subject: 'Accounts', program: 'B.Com', semester: '1', summary: 's', freePreview: true, publishedAt: 10 },
    { id: 'c3', topic: 'Sem three course', subject: 'Cost Accounting', program: 'B.Com', semester: '3', summary: 's', freePreview: false, publishedAt: 5 },
    { id: 'c1', topic: 'Sem one course', subject: 'Business Communication', program: 'B.Com', semester: '1', summary: 's', freePreview: false, publishedAt: 4 },
  ];
  const harness = createHarness({ catalogue });
  await flush();
  const html = harness.document.getElementById('catalogueBody').innerHTML;
  const freeStart = html.indexOf('Start with free lessons');
  const freeEnd = html.indexOf('course-group', freeStart + 10);
  const free = html.slice(freeStart, freeEnd > 0 ? freeEnd : undefined);
  assert.ok(free.includes('Newest commerce lesson') && !free.includes('Older commerce lesson'), 'one non-tech lesson: the newest');
  assert.ok(free.includes('Tech lesson'), 'one tech lesson');
  assert.ok(free.includes('Aptitude lesson'), 'one aptitude lesson');
  assert.ok(free.indexOf('Newest commerce lesson') < free.indexOf('Tech lesson')
    && free.indexOf('Tech lesson') < free.indexOf('Aptitude lesson'), 'non-tech, then tech, then aptitude');
  const bcom = html.indexOf('Business Communication');
  const cost = html.indexOf('Cost Accounting');
  assert.ok(bcom > 0 && cost > bcom, 'semester 1 courses come before semester 3');
}

async function testLessonFeedbackSendsARatingAndSuggestion() {
  // Owner request: after each lesson, ask for a 1 to 5 star rating and a suggestion.
  // Nothing is sent until a rating is chosen, and the thank-you stays after reopening.
  const scenes = [
    { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Sorting', body: 'Order the list.', narration: 'Order the list.', animation: { visualType: 'concept-map', visualLabels: ['a'] } },
  ];
  const harness = createHarness({
    user: { uid: 'u1', email: 's@example.com' },
    entitlements: { planId: 'free', planName: 'Free', monthlyLessonLimit: 3, usedThisMonth: 0, unlockedLessonIds: [], plans: [] },
    lessonResult: { allowed: true, lesson: { id: 'l1', topic: 'Sorting', scenes }, consumedFreeCredit: false },
    catalogue: [{ id: 'l1', topic: 'Sorting', subject: 'Algorithms', program: 'B.E. / B.Tech', freePreview: true, previewScenes: scenes }],
  });
  await flush();
  const openLesson = harness.sandbox.openLesson || harness.window.openLesson;
  const setRating = harness.sandbox.setLessonRating || harness.window.setLessonRating;
  const submit = harness.sandbox.submitLessonFeedback || harness.window.submitLessonFeedback;
  await openLesson('l1');
  await flush();
  const doc = harness.document;
  assert.equal(doc.getElementById('lessonFeedback').hidden, false, 'the feedback question shows after a lesson opens');
  assert.match(doc.getElementById('lessonFeedback').innerHTML, /id="feedbackSubmit"[^>]*disabled/, 'a rating is needed before sending');

  setRating(4);
  assert.equal(doc.getElementById('feedbackSubmit').disabled, false, 'sending unlocks once a star is chosen');
  doc.getElementById('feedbackSuggestion').value = '  More worked examples  ';
  await submit();
  await flush();
  const sent = harness.calls.find((c) => c.name === 'submitLessonFeedback');
  assert.ok(sent, 'the feedback is sent to the server');
  assert.equal(sent.data.lessonId, 'l1');
  assert.equal(sent.data.rating, 4);
  assert.equal(sent.data.suggestion, 'More worked examples', 'the suggestion is trimmed');
  assert.ok(doc.getElementById('lessonFeedback').innerHTML.includes('Thank you'), 'the learner sees a thank-you');

  await openLesson('l1');
  await flush();
  assert.ok(doc.getElementById('lessonFeedback').innerHTML.includes('Thank you'), 'reopening the lesson does not ask again');
}

async function testMobileFieldClampsToTenDigits() {
  // Owner request: the mobile field only accepts 10 digits — no letters, no
  // +91 prefix, no over-paste.
  const prep = createHarness().window.VriddhiPrep;
  assert.equal(prep.clampPhoneInput('98450 12345'), '9845012345');
  assert.equal(prep.clampPhoneInput('+91 9845012345'), '9845012345', 'a +91 country code is dropped, not swallowed');
  assert.equal(prep.clampPhoneInput('98abc450123'), '98450123');
  assert.equal(prep.clampPhoneInput('123456789012345'), '1234567890');
  assert.equal(prep.clampPhoneInput(''), '');
  assert.equal(prep.clampPhoneInput(null), '');
}

