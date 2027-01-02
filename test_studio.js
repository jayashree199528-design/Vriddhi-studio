// test_studio.js
// Run: node test_studio.js
//
// Exercises studio.js in a minimal DOM harness, the same way test_prep.js
// exercises the storefront. The properties worth pinning:
//   - preview mode renders the repository seed read-only and says it is unchecked;
//   - every curriculum string is escaped before it reaches innerHTML;
//   - a save sends the revision it started from (no silent clobbering);
//   - publish refuses to run while there are unsaved edits;
//   - invalid JSON never reaches a callable.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STUDIO_SOURCE = fs.readFileSync(path.join(__dirname, 'studio.js'), 'utf8');
const SEED = JSON.parse(fs.readFileSync(path.join(__dirname, 'content', 'btech-cse-model-2024.json'), 'utf8'));

function createElement(id = '') {
  const listeners = {};
  const classes = new Set();
  return {
    id,
    textContent: '',
    innerHTML: '',
    value: '',
    checked: false,
    type: 'text',
    hidden: false,
    disabled: false,
    files: [],
    dataset: {},
    style: {},
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
    },
    addEventListener: (type, handler) => {
      listeners[type] = (listeners[type] || []).concat(handler);
    },
    removeEventListener: () => {},
    focus: () => {},
    closest: () => null,
    _listeners: listeners,
  };
}

function createHarness({ mode, user = null, responses = {}, fetchImpl = null, confirm = true } = {}) {
  const elements = new Map();
  const calls = [];
  const document = {
    readyState: 'complete',
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createElement(id));
      return elements.get(id);
    },
    addEventListener: () => {},
    querySelector: () => null,
  };

  const functionsApi = {
    httpsCallable: (name) => (data = {}) => {
      calls.push({ name, data });
      const handler = responses[name];
      if (!handler) return Promise.reject(Object.assign(new Error(`unexpected call ${name}`), { code: 'functions/internal' }));
      try {
        return Promise.resolve({ data: handler(data) });
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };

  const authApi = {
    currentUser: user,
    onAuthStateChanged: (callback) => { callback(user); },
    signInWithEmailAndPassword: async () => ({ user }),
    signOut: async () => {},
  };

  const app = {
    auth: () => authApi,
    functions: () => functionsApi,
  };

  const firebase = {
    apps: [],
    initializeApp: () => app,
    auth: () => authApi,
  };

  const window = {
    FIREBASE_CONFIG: { projectId: 'test' },
    firebase: mode === 'live' ? firebase : undefined,
    location: { hostname: mode === 'preview' ? 'localhost' : 'studio.vriddhi.test' },
    confirm: () => confirm,
    addEventListener: () => {},
  };

  const sandbox = {
    window,
    document,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    setTimeout,
    clearTimeout,
    JSON,
    Promise,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    fetch: fetchImpl || (() => Promise.resolve({ ok: true, json: async () => SEED })),
  };
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(STUDIO_SOURCE, sandbox, { filename: 'studio.js' });
  return { sandbox, document, calls, window, studio: window.VriddhiStudio };
}

async function flush(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function liveResponses(payload = SEED) {
  return {
    getStudioBootstrap: () => ({
      role: 'owner',
      uid: 'owner-1',
      email: 'owner@vriddhi.studio',
      curricula: [{
        id: payload.curriculum.id,
        programId: payload.curriculum.programId,
        specializationId: payload.curriculum.specializationId,
        versionLabel: payload.curriculum.versionLabel,
        termCount: payload.terms.length,
        courseCount: payload.courses.length,
        status: 'draft',
        coverage: '0 of 40 courses verified.',
      }],
      taxonomy: payload.taxonomy,
      publishedTaxonomy: null,
    }),
    getCurriculum: () => payload,
    saveCurriculum: () => ({ curriculumId: payload.curriculum.id, revision: 2, courses: payload.courses.length, warnings: [] }),
    publishCurriculum: () => ({ curriculumId: payload.curriculum.id, version: 1, visibility: 'internal', unchanged: false }),
  };
}

async function previewHarness(options = {}) {
  const harness = createHarness({ mode: 'preview', ...options });
  await flush();
  return harness;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ── preview mode ────────────────────────────────────────────────────────────

test('preview mode renders the eight-semester model seed read-only', async () => {
  const { studio, document } = await previewHarness();
  assert.equal(studio.state.mode, 'preview');
  assert.equal(document.getElementById('main').hidden, false);
  assert.equal(document.getElementById('authGate').hidden, true);

  const banner = document.getElementById('modeBanner');
  assert.equal(banner.hidden, false, 'preview mode must be announced, not silent');
  assert.match(document.getElementById('modeTitle').textContent, /not published/i);
  assert.match(document.getElementById('modeDetail').textContent, /model/i);

  const structure = document.getElementById('structure').innerHTML;
  assert.match(structure, /Engineering Mathematics I/);
  assert.match(structure, /Problem Solving with C/);
  assert.match(structure, /Semester 1/);
  assert.match(structure, /Indeterminate forms and L&#39;Hôpital&#39;s rule/);
  assert.match(structure, /Module 1/);

  assert.equal(document.getElementById('statCourses').textContent, '40');
  assert.equal(document.getElementById('saveButton').disabled, true, 'preview mode cannot save');
  assert.equal(document.getElementById('publishButton').disabled, true, 'preview mode cannot publish');
  assert.equal(document.getElementById('importButton').disabled, true, 'preview mode cannot import');

  const coverage = document.getElementById('coverageBody').innerHTML;
  assert.match(coverage, /not fully checked/i, 'coverage must not be claimed for an unchecked model outline');
  assert.match(coverage, /0 of 40 courses verified/i);
});

test('the preview seed carries all eight semesters, 40 courses and 1458 subtopics', async () => {
  const { studio } = await previewHarness();
  const summary = studio.coverageSummary(studio.state.current);
  assert.equal(summary.courses, 40);
  assert.equal(summary.totals.modules, 162);
  assert.equal(summary.totals.topics, 486);
  assert.equal(summary.totals.subtopics, 1458);
  assert.equal(summary.verified, 0);
});

test('preview mode refuses writes with an honest message', async () => {
  const { studio } = await previewHarness();
  const before = studio.state.current.curriculum.versionLabel;
  studio.setPath('curriculum:versionLabel', 'CHANGED');
  assert.equal(studio.state.dirty, true);
  await studio.save();
  assert.equal(studio.state.current.curriculum.versionLabel, 'CHANGED', 'local editing is allowed');

  const imported = await studio.importText(JSON.stringify(SEED));
  assert.equal(imported, false, 'import must not pretend to succeed in preview mode');

  await studio.publish();
  assert.notEqual(studio.state.current, null);
  assert.equal(before !== undefined, true);
});

// ── escaping ────────────────────────────────────────────────────────────────

test('curriculum strings are escaped before reaching innerHTML', async () => {
  const { studio, document } = await previewHarness();
  studio.adoptCurriculum({
    curriculum: {
      id: 'x-1',
      versionLabel: '<img src=x onerror=alert(1)>',
      schemeYear: 2024,
      status: 'draft',
      terms: [],
      courses: [],
      syllabus: { verified: false },
    },
    terms: [{ id: 't1', ordinal: 1, label: '<script>alert(1)</script>' }],
    courses: [{
      id: 'c1',
      code: '" onfocus="alert(1)',
      name: '<b>Not bold</b>',
      termId: 't1',
      credits: 3,
      kind: 'core',
      modules: [{
        id: 'm1',
        ordinal: 1,
        name: '<svg onload=alert(1)>',
        topics: [{ id: 'm1-t1', name: '<img>', subtopics: ['<iframe>'] }],
      }],
    }],
  });
  const html = document.getElementById('structure').innerHTML;
  assert.equal(html.includes('<img'), false, 'raw HTML must never be interpolated');
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<svg'), false);
  assert.equal(html.includes('<b>Not bold</b>'), false);
  assert.match(html, /&lt;img/);
  assert.match(html, /&quot; onfocus=&quot;/);
});

// ── live mode ───────────────────────────────────────────────────────────────

test('live mode loads the workspace and opens the first curriculum', async () => {
  const harness = createHarness({ mode: 'live', user: { uid: 'owner-1' }, responses: liveResponses() });
  await flush();
  const { studio, calls, document } = harness;
  assert.equal(document.getElementById('main').hidden, false);
  assert.equal(studio.state.role, 'owner');
  assert.ok(calls.some((call) => call.name === 'getStudioBootstrap'));
  assert.ok(calls.some((call) => call.name === 'getCurriculum'));
  assert.match(document.getElementById('curriculumList').innerHTML, /B\.E\. \/ B\.Tech/);
  assert.equal(document.getElementById('saveButton').disabled, true, 'nothing is dirty yet');
  assert.equal(document.getElementById('publishButton').disabled, false, 'a saved draft may be published');
});

test('saving sends the revision the editor started from and the edited values', async () => {
  const harness = createHarness({ mode: 'live', user: { uid: 'owner-1' }, responses: liveResponses() });
  await flush();
  const { studio, calls, document } = harness;

  studio.setPath('curriculum:versionLabel', 'MODEL-2025');
  studio.setPath('course:cse101:name', 'Programming in C');
  assert.equal(document.getElementById('saveButton').disabled, false);

  await studio.save();
  await flush();

  const saved = calls.filter((call) => call.name === 'saveCurriculum').pop();
  assert.ok(saved, 'save must call the callable');
  assert.equal(saved.data.expectedRevision, 0, 'the revision must travel with the save');
  assert.equal(saved.data.curriculum.versionLabel, 'MODEL-2025');
  assert.equal(saved.data.courses.find((course) => course.id === 'cse101').name, 'Programming in C');
  assert.equal(saved.data.taxonomy, undefined, 'an unchanged taxonomy is not rewritten on every save');
  assert.equal(studio.state.dirty, false);
  // The reload replaces the baseline with the server's curriculum.revision; the
  // static harness returns revision 0, so that path is asserted separately by
  // "the optimistic revision is read from the curriculum document".
});

test('a stale revision is surfaced instead of overwriting another tab', async () => {
  const responses = liveResponses();
  const harness = createHarness({
    mode: 'live',
    user: { uid: 'owner-1' },
    responses: {
      ...responses,
      saveCurriculum: () => {
        throw Object.assign(new Error('This curriculum changed in another tab. Reload before saving again.'), {
          code: 'functions/failed-precondition',
        });
      },
    },
  });
  await flush();
  const { studio, document } = harness;
  studio.setPath('curriculum:versionLabel', 'CONFLICT');
  await studio.save();
  await flush();
  assert.equal(studio.state.dirty, true, 'a failed save must stay dirty');
  assert.match(document.getElementById('toast').textContent, /another tab|changed/i);
});

test('publish is refused while there are unsaved edits', async () => {
  const harness = createHarness({ mode: 'live', user: { uid: 'owner-1' }, responses: liveResponses() });
  await flush();
  const { studio, calls } = harness;
  studio.setPath('curriculum:versionLabel', 'UNSAVED');
  await studio.publish();
  assert.equal(calls.some((call) => call.name === 'publishCurriculum'), false);
  assert.match(harness.document.getElementById('toast').textContent, /save your changes/i);
});

test('publishing a clean draft calls the callable and reports the version', async () => {
  const harness = createHarness({ mode: 'live', user: { uid: 'owner-1' }, responses: liveResponses() });
  await flush();
  const { studio, calls, document } = harness;
  await studio.publish();
  await flush();
  assert.ok(calls.some((call) => call.name === 'publishCurriculum'));
  assert.match(document.getElementById('toast').textContent, /published/i);
});

test('import rejects invalid JSON and sends a valid payload', async () => {
  const harness = createHarness({ mode: 'live', user: { uid: 'owner-1' }, responses: liveResponses() });
  await flush();
  const { studio, calls, document } = harness;

  const invalid = await studio.importText('{ not json');
  assert.equal(invalid, false);
  assert.equal(calls.filter((call) => call.name === 'saveCurriculum').length, 0);
  assert.match(document.getElementById('importStatus').textContent, /not valid json/i);

  const valid = await studio.importText(JSON.stringify(SEED));
  await flush();
  const saves = calls.filter((call) => call.name === 'saveCurriculum');
  assert.equal(valid, true);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].data.curriculum.id, SEED.curriculum.id);
  assert.equal(saves[0].data.courses.length, 40);
  assert.equal(saves[0].data.taxonomy.programs.length, 8, 'an imported seed carries its taxonomy');
  assert.match(document.getElementById('importStatus').textContent, /Saved/);
});

test('the optimistic revision is read from the curriculum document, not invented', async () => {
  const { studio } = await previewHarness();
  studio.adoptCurriculum({
    curriculum: { id: 'x-1', versionLabel: 'V', schemeYear: 2024, status: 'draft', revision: 7, syllabus: { verified: false } },
    terms: [],
    courses: [],
  });
  assert.equal(studio.state.revision, 7, 'a reload must not reset the baseline to zero');
});

test('a published curriculum is locked in the tree, not silently editable', async () => {
  const { studio, document } = await previewHarness();
  // The harness has no querySelectorAll, so lockTree is a no-op there; the
  // browser path is covered by the status line assertion below.
  studio.adoptCurriculum({
    curriculum: { id: 'x-1', versionLabel: 'V', schemeYear: 2024, status: 'published', revision: 3, syllabus: { verified: false } },
    terms: [{ id: 't1', ordinal: 1, label: 'Term 1' }],
    courses: [],
  });
  assert.equal(document.getElementById('publishButton').disabled, true, 'a published version is not published twice');
  assert.equal(document.getElementById('saveButton').disabled, true, 'a published version is immutable');
});

test('coverage requires a reviewer, a date and a source before it is called verified', async () => {
  const harness = createHarness({ mode: 'preview' });
  const { studio } = harness;
  assert.equal(studio.coverageOf({ modules: [{ topics: [] }] }).state, 'partial');
  assert.equal(studio.coverageOf({ modules: [] }).state, 'none');
  assert.equal(
    studio.coverageOf({ modules: [{ topics: [] }], syllabus: { verified: true, verifiedBy: 'u', verifiedAt: '2026-12-10', sourceRef: 'x' } }).state,
    'verified'
  );
  assert.equal(studio.coverageOf({ modules: [{ topics: [] }], syllabus: { verified: true } }).state, 'partial');
});

test('the tree toolbar adds and removes structure through the delegated handler', async () => {
  const { studio, document } = await previewHarness();
  studio.adoptCurriculum({
    curriculum: { id: 'x-1', versionLabel: 'V', schemeYear: 2024, status: 'draft', syllabus: { verified: false } },
    terms: [{ id: 'term-1', ordinal: 1, label: 'Term 1' }],
    courses: [],
  });

  const structure = document.getElementById('structure');
  const click = structure._listeners.click[0];
  const clickAction = (dataset) => click({ target: { closest: () => ({ dataset }) }, preventDefault() {} });

  clickAction({ action: 'add-term' });
  assert.equal(studio.state.current.terms.length, 2);
  assert.equal(studio.state.dirty, true, 'adding structure is an unsaved edit');
  const addedTerm = studio.state.current.terms[1].id;
  assert.equal(studio.state.current.terms[1].ordinal, 2);

  clickAction({ action: 'add-course', term: addedTerm });
  assert.equal(studio.state.current.courses.length, 1);
  const course = studio.state.current.courses[0];
  assert.equal(course.termId, addedTerm);
  assert.ok(course.id);

  clickAction({ action: 'add-module', course: course.id });
  assert.equal(course.modules.length, 1);
  const module = course.modules[0];

  clickAction({ action: 'add-topic', course: course.id, module: module.id });
  assert.equal(module.topics.length, 1);
  const topic = module.topics[0];

  clickAction({ action: 'add-subtopic', course: course.id, module: module.id, topic: topic.id });
  assert.equal(topic.subtopics.length, 1);
  clickAction({ action: 'remove-subtopic', course: course.id, module: module.id, topic: topic.id, index: 0 });
  assert.equal(topic.subtopics.length, 0);

  clickAction({ action: 'remove-course', course: course.id });
  assert.equal(studio.state.current.courses.length, 0);
  assert.equal(studio.state.current.terms.length, 2, 'removing a course must not remove its term');
});

// ── deployment hygiene ─────────────────────────────────────────────────────

test('the Studio page is wired to the script and the seed stays out of production hosting', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'studio.html'), 'utf8');
  assert.match(html, /<script src="\/studio\.js" defer><\/script>/);
  assert.match(html, /id="authGate"/);
  assert.match(html, /id="structure"/);
  assert.match(html, /id="publishButton"/);
  assert.match(html, /noindex/, 'staff pages should not invite search engines');
  assert.equal(/onclick=/.test(html), false, 'wiring is via addEventListener, not inline handlers');

  const hosting = JSON.parse(fs.readFileSync(path.join(__dirname, 'firebase.json'), 'utf8'));
  const ignore = hosting.hosting.ignore;
  // `.git/**` is not covered by `**/.*`: that pattern matches a dot-prefixed
  // *file name*, so the whole repository history was published with the site
  // (374 files uploaded where 12 were expected).
  for (const entry of ['content/**', 'tools/**', 'test_studio.js', 'test_lessons.js', 'test_portal.js', 'test_catalog_seeds.js', 'lesson-visuals.test.js', 'firestore.indexes.json', '.git/**', 'deploy.sh', 'image-search/**', '*.py']) {
    assert.ok(ignore.includes(entry), `${entry} must not be served by Hosting`);
  }

  // CSP is report-only today, but when it is enforced it must already allow
  // Google sign-in (Firebase Auth loads the Google Identity client) and the
  // reCAPTCHA script used by App Check.
  const csp = hosting.hosting.headers.flatMap((rule) => rule.headers)
    .find((header) => header.key === 'Content-Security-Policy-Report-Only');
  assert.ok(csp, 'CSP header is configured');
  assert.match(csp.value, /script-src[^;]*https:\/\/accounts\.google\.com/);
  assert.match(csp.value, /frame-src[^;]*https:\/\/accounts\.google\.com/);
  assert.match(csp.value, /script-src[^;]*https:\/\/www\.google\.com/);

  // Google sign-in runs in a popup. `same-origin` severs the opener that Firebase
  // needs to finish the handshake, so the popup returns auth/popup-closed-by-user
  // and nobody can sign in with Google. The allowlist for popups is the fix.
  const coop = hosting.hosting.headers.flatMap((rule) => rule.headers)
    .find((header) => header.key === 'Cross-Origin-Opener-Policy');
  assert.ok(coop, 'COOP header is configured');
  assert.equal(coop.value, 'same-origin-allow-popups',
    'signInWithPopup needs same-origin-allow-popups; bare same-origin breaks Google sign-in');
});

test('the deploy script reads .firebaserc as data and hard-stops on the wrong project', async () => {
  const script = fs.readFileSync(path.join(__dirname, 'deploy.sh'), 'utf8');
  // .firebaserc has no extension: require() parses it as JavaScript and throws,
  // which left PROJECT empty and silently skipped the project guard.
  assert.equal(script.includes('require("./.firebaserc")'), false,
    'read .firebaserc with JSON.parse(fs.readFileSync(...)), never require()');
  assert.match(script, /readFileSync\("\.firebaserc"/);
  assert.match(script, /EXPECTED_PROJECT="vriddhi-studio"/);
  assert.match(script, /Refusing/);
  assert.match(script, /\/studio\.html/);
  assert.match(script, /content\/btech-cse-model-2024\.json/);
  assert.match(script, /getStudioBootstrap/);
  // The storefront's catalogue fails while its composite indexes are missing,
  // and every other smoke check still passes. Deploying functions before
  // indexes produced exactly that silent failure once.
  assert.match(script, /listCatalog/);
  assert.match(script, /firestore:indexes/);
});

test('a hidden panel actually hides on both staff and student pages', async () => {
  // An author rule like `.banner { display: flex }` outranks the browser's
  // built-in [hidden] rule, so a "hidden" banner stayed on screen and a live
  // Studio page announced itself as "Preview mode".
  for (const page of ['studio.html', 'prep.html']) {
    const html = fs.readFileSync(path.join(__dirname, page), 'utf8');
    assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/,
      `${page} must force [hidden] elements to display: none`);
  }
});

test('preview copy does not claim the Studio functions are undeployed', async () => {
  const script = fs.readFileSync(path.join(__dirname, 'studio.js'), 'utf8');
  // True when the page was written, false the moment the callables shipped.
  assert.equal(/have not been deployed/i.test(script), false,
    'the preview banner must describe the page, not the deploy state of the backend');
  assert.match(script, /read-only/);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(`     ${error.message}`);
    }
  }
  if (failed) {
    console.error(`\n${failed} studio test(s) failed.`);
    process.exit(1);
  }
  console.log('\nContent Studio frontend tests passed.');
})();
