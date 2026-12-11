// test_offline.js
// Run: node test_offline.js
//
// Pins the rules that make an offline pack a lease instead of a download:
// grants never outlive the plan, a cached deck serves only to the account
// and window it was saved under, sign-out deletes everything, and the service
// worker fails closed when any of those are missing. The pack manager and the
// worker are exercised through fakes of Cache Storage and fetch — no browser,
// no network, no Firebase.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Logic = require('./offline-logic.js');
const Pack = require('./prep-offline.js');

const DAY = 86_400_000;

// ── fakes ────────────────────────────────────────────────────────────────────

const BASE = 'https://app.test';

function normalizeKey(key) {
  const raw = String((key && key.url) || key);
  return new URL(raw, BASE).href;
}

/** In-memory CacheStorage with real Response objects. */
function makeCaches() {
  const stores = new Map();

  function wrap(name) {
    const entries = stores.get(name);
    return {
      async put(key, response) {
        const headers = {};
        response.headers.forEach((value, header) => { headers[header] = value; });
        entries.set(normalizeKey(key), { body: await response.text(), headers });
      },
      async match(key) {
        const record = entries.get(normalizeKey(key));
        if (!record) return undefined;
        return new Response(record.body, { status: 200, headers: record.headers });
      },
      async keys() {
        return [...entries.keys()].map((url) => ({ url }));
      },
      async delete(key) {
        return entries.delete(normalizeKey(key));
      },
      async matchAll() {
        return [...entries.keys()].map((url) => new Response(entries.get(url).body, {
          status: 200, headers: entries.get(url).headers,
        }));
      },
    };
  }

  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return wrap(name);
    },
    async has(name) { return stores.has(name); },
    async delete(name) { return stores.delete(name); },
    async keys() { return [...stores.keys()]; },
  };
}

function makeLocalStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

function makeNavigator() {
  return { userAgent: 'test', onLine: true };
}

const activePlan = (now = Date.now(), days = 90) => ({
  active: true,
  planId: 'subject_pass',
  validUntil: now + days * DAY,
});

const sampleDeck = (id = 'l1') => ({
  allowed: true,
  reason: 'plan_scope',
  viaPlan: 'subject_pass',
  consumedFreeCredit: false,
  lesson: {
    id,
    topic: `Topic ${id}`,
    program: 'B.Com',
    subject: 'Microeconomics',
    module: 'M1',
    scenes: [{ kind: 'intro', title: 'T', body: 'B' }],
  },
});

/**
 * A scripted backend: listCatalog pages and getLesson answers come from
 * fixtures; every call is recorded so tests can assert what was (and was
 * never) asked for.
 */
function makeBackend({ pages = [], lessons = {} } = {}) {
  const calls = [];
  const call = async (name, data = {}) => {
    calls.push({ name, data });
    if (name === 'listCatalog') {
      const index = pages.findIndex((page) => page.cursor === (data.cursor || null));
      if (index === -1) throw new Error(`unexpected cursor ${data.cursor}`);
      return pages[index].response;
    }
    if (name === 'getLesson') {
      const answer = lessons[data.lessonId];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error(`unexpected lesson ${data.lessonId}`);
      return typeof answer === 'function' ? answer() : answer;
    }
    throw new Error(`unexpected call ${name}`);
  };
  return { call, calls };
}

function packDeps(overrides = {}) {
  return Object.assign({
    caches: makeCaches(),
    localStorage: makeLocalStorage(),
    navigator: makeNavigator(),
    now: Date.now,
  }, overrides);
}

// ── service worker harness ───────────────────────────────────────────────────

function loadServiceWorker({ caches, fetchImpl }) {
  const listeners = {};
  const sandbox = {
    caches,
    fetch: fetchImpl,
    Response,
    Headers,
    URL,
    console,
    Date,
    JSON,
    Math,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    setTimeout,
    clearTimeout,
  };
  sandbox.self = sandbox;
  sandbox.location = { href: `${BASE}/sw.js`, origin: BASE };
  sandbox.skipWaiting = async () => {};
  sandbox.clients = { claim: async () => {} };
  sandbox.addEventListener = (type, handler) => { listeners[type] = handler; };
  sandbox.importScripts = (scriptPath) => {
    const file = path.join(__dirname, String(scriptPath).replace(/^\/+/, ''));
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8'), context, { filename: 'sw.js' });

  return {
    listeners,
    async fetchEvent(request) {
      let captured = null;
      const event = {
        request,
        respondWith: (promise) => { captured = promise; },
        waitUntil: (promise) => promise,
      };
      listeners.fetch(event);
      if (!captured) return { intercepted: false, response: null };
      return { intercepted: true, response: await captured };
    },
    async messageEvent(data) {
      let pending = null;
      const event = { data, waitUntil: (promise) => { pending = promise; } };
      listeners.message(event);
      if (pending) await pending;
    },
  };
}

const postRequest = (url, body) => new Request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const getRequest = (url) => new Request(url, { method: 'GET' });

async function seedGrant(caches, uid, expiresAt) {
  const cache = await caches.open(Logic.GRANT_CACHE);
  await cache.put(Logic.GRANT_PATH, new Response(JSON.stringify({ uid, expiresAt })));
}

async function seedDeck(caches, uid, lessonId, payload, expiresAt) {
  const cache = await caches.open(Logic.packCacheName(uid));
  const hash = Logic.contentHash(payload);
  const key = Logic.deckKey(lessonId, hash);
  await cache.put(key, new Response(JSON.stringify(payload), {
    headers: Logic.grantHeaders({ uid, expiresAt }),
  }));
  await cache.put(Logic.MANIFEST_PATH, new Response(JSON.stringify({
    uid,
    expiresAt,
    updatedAt: Date.now(),
    decks: { [lessonId]: { key, hash, topic: 'Topic' } },
  }), { headers: Logic.grantHeaders({ uid, expiresAt }) }));
}

// ── offline-logic tests ──────────────────────────────────────────────────────

function testGrantNeverOutlivesThePlan() {
  const now = Date.now();
  const longPlan = Logic.computeGrant(activePlan(now, 90), now);
  assert.equal(longPlan.granted, true);
  assert.equal(longPlan.expiresAt, now + Logic.OFFLINE_GRACE_MS, 'a long plan grants only the grace window');

  const expiringSoon = Logic.computeGrant(activePlan(now, 2), now);
  assert.equal(expiringSoon.granted, true);
  assert.equal(expiringSoon.expiresAt, now + 2 * DAY, 'a plan ending sooner caps the grant');
}

function testGrantFailsClosedWithoutAPlan() {
  const now = Date.now();
  assert.equal(Logic.computeGrant(null, now).granted, false);
  assert.equal(Logic.computeGrant({ active: false }, now).reason, 'no_plan');
  assert.equal(Logic.computeGrant({ active: true, validUntil: now - 1 }, now).reason, 'plan_expired');
  assert.equal(Logic.computeGrant({ active: true, validUntil: 0 }, now).granted, false,
    'an active plan with no recorded end is corrupt data, not a free pass');
}

function testPackCacheNamesArePerAccountAndSanitised() {
  assert.equal(Logic.packCacheName('user-1_ABC'), 'vriddhi-pack--user-1_ABC');
  assert.equal(Logic.packCacheName('weird/../uid'), 'vriddhi-pack--weirduid');
  assert.equal(Logic.packCacheName(''), null);
  assert.equal(Logic.packCacheName(null), null);
}

function testContentHashTracksThePayload() {
  const one = Logic.contentHash(sampleDeck());
  const two = Logic.contentHash(sampleDeck());
  assert.equal(one, two, 'the same payload must hash the same');
  const changed = Logic.contentHash(sampleDeck('l2'));
  assert.notEqual(one, changed, 'a re-published lesson must change its hash');
}

function testShouldServePackEnforcesUidAndExpiry() {
  const now = Date.now();
  const grant = { uid: 'u1', expiresAt: now + DAY };
  const meta = { uid: 'u1', expiresAt: now + DAY };

  assert.equal(Logic.shouldServePack(meta, grant, now), true);
  assert.equal(Logic.shouldServePack({ uid: 'u2', expiresAt: now + DAY }, grant, now), false,
    "another account's cache must never serve");
  assert.equal(Logic.shouldServePack({ uid: 'u1', expiresAt: now - 1 }, grant, now), false,
    'an expired entry must not serve even inside a live grant');
  assert.equal(Logic.shouldServePack(meta, { uid: 'u1', expiresAt: now - 1 }, now), false,
    'an expired grant must not serve even with a fresh entry');
  assert.equal(Logic.shouldServePack(null, grant, now), false);
  assert.equal(Logic.shouldServePack(meta, null, now), false);
}

function testWatermarkIsDeterministicAndPiiFree() {
  const mark = Logic.watermarkText('student@example.com');
  assert.equal(mark, Logic.watermarkText('student@example.com'), 'the same account must draw the same mark');
  assert.notEqual(mark, Logic.watermarkText('other@example.com'));
  assert.ok(!mark.includes('@'), 'the mark must not leak the email');
  assert.ok(!mark.includes('student'), 'the mark must not leak the local part');
  assert.ok(/^vriddhi·[0-9a-f]{8}$/.test(mark), `unexpected mark format: ${mark}`);
}

// ── pack manager tests ───────────────────────────────────────────────────────

async function testDownloadPackSavesOnlyWhatTheServerAllows() {
  const now = Date.now();
  const caches = makeCaches();
  const deps = packDeps({ caches });
  const backend = makeBackend({
    pages: [
      { cursor: null, response: { lessons: [{ id: 'l1' }, { id: 'l2' }], nextCursor: '50' } },
      { cursor: '50', response: { lessons: [{ id: 'l2' }, { id: 'l3' }], nextCursor: null } },
    ],
    lessons: {
      l1: sampleDeck('l1'),
      l2: { allowed: false, reason: 'out_of_scope', paywall: { headline: 'Nope' }, lesson: { topic: 'X' } },
      l3: new Error('network died mid-pack'),
    },
  });

  const result = await Pack.downloadPack(
    { uid: 'u1', entitlement: activePlan(now), call: backend.call },
    deps
  );

  assert.equal(result.ok, true);
  assert.equal(result.total, 3, 'each lesson counted once despite the duplicate row');
  assert.equal(result.saved, 1, 'only the allowed deck is saved');
  assert.equal(result.skipped, 1, 'the refused deck is skipped, not fought');
  assert.equal(result.failed, 1, 'a dead fetch fails one lesson, not the pack');

  const status = await Pack.getPackStatus('u1', deps);
  assert.equal(status.count, 1, 'the manifest counts saved decks only');

  const deck = await Pack.getCachedDeck('u1', 'l1', deps);
  assert.ok(deck, 'the saved deck must replay');
  assert.equal(deck.lesson.topic, 'Topic l1');

  const other = await Pack.getCachedDeck('u2', 'l1', deps);
  assert.equal(other, null, "another account must find nothing");
}

async function testDownloadPackRefusesWithoutAGrant() {
  const caches = makeCaches();
  const deps = packDeps({ caches });
  const backend = makeBackend({ pages: [], lessons: {} });

  const result = await Pack.downloadPack(
    { uid: 'u1', entitlement: { active: false }, call: backend.call },
    deps
  );

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_plan');
  assert.equal(backend.calls.length, 0, 'a free account must not even enumerate the catalogue');
  assert.equal(await caches.has(Logic.packCacheName('u1')), false, 'no cache namespace may be created');
}

async function testEnumerationStopsOnABrokenCursor() {
  // A backend that echoes the same cursor forever must not spin the client.
  const deps = packDeps();
  const seen = [];
  const backend = {
    call: async (name) => {
      seen.push(name);
      if (name === 'listCatalog') {
        // The backend echoes the same cursor and the same rows forever —
        // exactly the demo-server bug the offset fix removed.
        return { lessons: [{ id: 'l1' }], nextCursor: 'stuck' };
      }
      return sampleDeck('l1');
    },
  };

  const result = await Pack.downloadPack(
    { uid: 'u1', entitlement: activePlan(), call: backend.call },
    deps
  );

  const listCalls = seen.filter((name) => name === 'listCatalog').length;
  assert.equal(listCalls, 2, `a page that adds nothing must stop the loop, took ${listCalls} pages`);
  assert.equal(result.ok, true);
}

async function testLapsedPlanDeletesThePack() {
  const now = Date.now();
  const caches = makeCaches();
  const localStorage = makeLocalStorage();
  const deps = packDeps({ caches, localStorage });
  const backend = makeBackend({
    pages: [{ cursor: null, response: { lessons: [{ id: 'l1' }], nextCursor: null } }],
    lessons: { l1: sampleDeck('l1') },
  });

  await Pack.downloadPack({ uid: 'u1', entitlement: activePlan(now), call: backend.call }, deps);
  assert.equal((await Pack.getPackStatus('u1', deps)).count, 1);

  // The plan lapses: sync must leave nothing replayable behind.
  const grant = await Pack.syncAccount('u1', { active: false, validUntil: now - 1 }, deps);
  assert.equal(grant.granted, false);
  assert.equal(await caches.has(Logic.packCacheName('u1')), false, 'the pack cache must be deleted');
  assert.equal(localStorage.getItem(Logic.GRANT_STORAGE_KEY), null, 'the local grant mirror must be cleared');
  assert.equal((await Pack.getPackStatus('u1', deps)).count, 0, 'the manifest must be gone');
  assert.equal(await Pack.getCachedDeck('u1', 'l1', deps), null, 'nothing may replay after lapsing');
}

async function testRenewalExtendsTheExpiryOfSavedDecks() {
  const now = Date.now();
  const caches = makeCaches();
  // Fixed clock: every expiry in this test must derive from the same `now`.
  const deps = packDeps({ caches, now: () => now });
  const backend = makeBackend({
    pages: [{ cursor: null, response: { lessons: [{ id: 'l1' }], nextCursor: null } }],
    lessons: { l1: sampleDeck('l1') },
  });

  await Pack.downloadPack({ uid: 'u1', entitlement: activePlan(now, 30), call: backend.call }, deps);

  // A renewal pushes the plan end out; the same decks get the new window.
  const renewed = await Pack.syncAccount('u1', activePlan(now, 120), deps);
  assert.equal(renewed.expiresAt, now + Logic.OFFLINE_GRACE_MS);

  const cache = await caches.open(Logic.packCacheName('u1'));
  const manifest = await cache.match(Logic.MANIFEST_PATH);
  const record = Logic.readEntryMeta(manifest);
  assert.equal(Number(record.expiresAt), renewed.expiresAt, 'the manifest must carry the new expiry');
  const deck = await Pack.getCachedDeck('u1', 'l1', deps);
  assert.ok(deck, 'the deck must still replay after renewal');
}

async function testExpiredGrantRefusesAStoredDeck() {
  const now = Date.now();
  const caches = makeCaches();
  const localStorage = makeLocalStorage();
  const deps = packDeps({ caches, localStorage, now: () => now });

  await seedDeck(caches, 'u1', 'l1', sampleDeck('l1'), now - 1000);
  localStorage.setItem(Logic.GRANT_STORAGE_KEY, JSON.stringify({ uid: 'u1', expiresAt: now - 500 }));

  const deck = await Pack.getCachedDeck('u1', 'l1', deps);
  assert.equal(deck, null, 'an expired grant must refuse even a present deck');
}

// ── service worker tests ─────────────────────────────────────────────────────

async function testWorkerReplaysSavedDeckWhenOffline() {
  const caches = makeCaches();
  const now = Date.now();
  await seedGrant(caches, 'u1', now + DAY);
  await seedDeck(caches, 'u1', 'l1', sampleDeck('l1'), now + DAY);

  const sw = loadServiceWorker({
    caches,
    fetchImpl: () => Promise.reject(new Error('network down')),
  });

  const { intercepted, response } = await sw.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  assert.equal(intercepted, true, 'the worker must intercept getLesson');
  assert.equal(response.status, 200, 'a saved deck must replay offline');
  assert.equal(response.headers.get('x-vriddhi-offline'), '1');
  const payload = await response.json();
  assert.equal(payload.allowed, true);
  assert.equal(payload.lesson.topic, 'Topic l1');
}

async function testWorkerRefusesOfflineWithoutALiveGrant() {
  const caches = makeCaches();
  // A deck exists but the grant is gone (signed out / revoked).
  await seedDeck(caches, 'u1', 'l1', sampleDeck('l1'), Date.now() + DAY);

  const sw = loadServiceWorker({ caches, fetchImpl: () => Promise.reject(new Error('network down')) });
  const { response } = await sw.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  assert.equal(response.status, 503, 'no grant means no replay');
  const payload = await response.json();
  assert.ok(!payload.lesson, 'nothing of the deck may leak');
}

async function testWorkerRefusesWhenEntryAndGrantDisagreeOnAccount() {
  const caches = makeCaches();
  const now = Date.now();
  await seedGrant(caches, 'u1', now + DAY);
  // The entry claims u2 — tampered or restored from another device's backup.
  await seedDeck(caches, 'u1', 'l1', sampleDeck('l1'), now + DAY);
  const cache = await caches.open(Logic.packCacheName('u1'));
  const manifest = await cache.match(Logic.MANIFEST_PATH);
  const record = await manifest.json();
  const entryKey = record.decks.l1.key;
  const entry = await cache.match(entryKey);
  await cache.put(entryKey, new Response(await entry.text(), {
    headers: Logic.grantHeaders({ uid: 'u2', expiresAt: now + DAY }),
  }));

  const sw = loadServiceWorker({ caches, fetchImpl: () => Promise.reject(new Error('network down')) });
  const { response } = await sw.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  assert.equal(response.status, 503, "another account's entry must never replay");
}

async function testWorkerCachesAllowedDecksOnlyWhileGrantIsLive() {
  const caches = makeCaches();
  const now = Date.now();
  await seedGrant(caches, 'u1', now + DAY);

  const online = { body: sampleDeck('l1') };
  const sw = loadServiceWorker({
    caches,
    fetchImpl: () => Promise.resolve(new Response(JSON.stringify(online.body), {
      status: 200, headers: { 'content-type': 'application/json' },
    })),
  });

  const { response } = await sw.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  assert.equal(response.status, 200, 'the network answer passes through untouched');
  const pack = await caches.open(Logic.packCacheName('u1'));
  const manifest = await pack.match(Logic.MANIFEST_PATH);
  assert.ok(manifest, 'an allowed deck under a live grant must be saved for later');
  const record = await manifest.json();
  assert.ok(record.decks.l1, 'the manifest must index the saved deck');

  // No grant (free tier): the answer still flows, but nothing is stored.
  const freeCaches = makeCaches();
  const swFree = loadServiceWorker({
    caches: freeCaches,
    fetchImpl: () => Promise.resolve(new Response(JSON.stringify(online.body), {
      status: 200, headers: { 'content-type': 'application/json' },
    })),
  });
  await swFree.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  const freePack = await freeCaches.open(Logic.packCacheName('u1'));
  assert.equal(await freePack.match(Logic.MANIFEST_PATH), undefined,
    'a free-tier open must leave no offline copy');
}

async function testWorkerReplaysLastCatalogueWhenOffline() {
  const caches = makeCaches();
  const query = { limit: 50 };
  const body = JSON.stringify(query);
  const shell = await caches.open(Logic.SHELL_CACHE);
  const key = Logic.listKey(`${BASE}/api/listCatalog`, body);
  await shell.put(key, new Response(JSON.stringify({ lessons: [{ id: 'l1' }], nextCursor: null })));

  const sw = loadServiceWorker({ caches, fetchImpl: () => Promise.reject(new Error('network down')) });
  const { response } = await sw.fetchEvent(postRequest(`${BASE}/api/listCatalog`, query));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.lessons.length, 1, 'the last good catalogue must replay offline');
}

async function testWorkerMessageGrantAndRevoke() {
  const caches = makeCaches();
  const now = Date.now();
  const sw = loadServiceWorker({ caches, fetchImpl: () => Promise.reject(new Error('down')) });

  await sw.messageEvent({ type: 'vriddhi-grant', uid: 'u1', expiresAt: now + DAY });
  const grantCache = await caches.open(Logic.GRANT_CACHE);
  const stored = await (await grantCache.match(Logic.GRANT_PATH)).json();
  assert.equal(stored.uid, 'u1');

  await seedDeck(caches, 'u1', 'l1', sampleDeck('l1'), now + DAY);
  await sw.messageEvent({ type: 'vriddhi-revoke', uid: 'u1' });
  assert.equal(await caches.has(Logic.packCacheName('u1')), false, 'revoke must delete the pack');
  assert.equal(await (await grantCache.match(Logic.GRANT_PATH)), undefined, 'revoke must clear the grant');

  const { response } = await sw.fetchEvent(postRequest(`${BASE}/api/getLesson`, { lessonId: 'l1' }));
  assert.equal(response.status, 503, 'after revoke nothing may replay');
}

// ── wiring tests ─────────────────────────────────────────────────────────────

function testWiringIsInPlace() {
  const prepHtml = fs.readFileSync(path.join(__dirname, 'prep.html'), 'utf8');
  assert.ok(prepHtml.includes('rel="manifest" href="/manifest.webmanifest"'), 'the page must link the manifest');
  assert.ok(prepHtml.includes('/offline-logic.js'), 'the logic module must load');
  assert.ok(prepHtml.includes('/prep-offline.js'), 'the pack manager must load');
  assert.ok(prepHtml.includes('id="offlineChip"'), 'the offline chip must exist');
  assert.ok(prepHtml.includes('id="offlineStatus"'), 'the offline card must exist');
  assert.ok(prepHtml.indexOf('/offline-logic.js') < prepHtml.indexOf('/prep.js'),
    'logic must load before the storefront');
  assert.ok(prepHtml.indexOf('/prep-offline.js') < prepHtml.indexOf('/prep.js'),
    'the pack manager must load before the storefront');

  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.start_url, '/prep.html');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length, 'a manifest without icons installs nothing useful');

  const ci = fs.readFileSync(path.join(__dirname, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.includes('test_offline.js'), 'CI must run this suite');

  const firebase = fs.readFileSync(path.join(__dirname, 'firebase.json'), 'utf8');
  assert.ok(firebase.includes('test_offline.js'), 'test files must not deploy to hosting');
}

function testPriceCardsPromiseOfflineBecauseItIsBuilt() {
  const prepHtml = fs.readFileSync(path.join(__dirname, 'prep.html'), 'utf8');
  assert.ok(prepHtml.includes('Nothing is exported as a file'), 'the card must state the sharing rule');

  const source = fs.readFileSync(path.join(__dirname, 'prep.js'), 'utf8');
  const paidFeatures = (source.match(/Save every lesson for offline study on this device/g) || []).length;
  assert.equal(paidFeatures, 3, 'every paid plan must carry the offline promise');
  assert.ok(!/offline audio/i.test(source), 'audio is not shipped and must not be claimed');
}

// ── runner ───────────────────────────────────────────────────────────────────

const tests = [
  testGrantNeverOutlivesThePlan,
  testGrantFailsClosedWithoutAPlan,
  testPackCacheNamesArePerAccountAndSanitised,
  testContentHashTracksThePayload,
  testShouldServePackEnforcesUidAndExpiry,
  testWatermarkIsDeterministicAndPiiFree,
  testDownloadPackSavesOnlyWhatTheServerAllows,
  testDownloadPackRefusesWithoutAGrant,
  testEnumerationStopsOnABrokenCursor,
  testLapsedPlanDeletesThePack,
  testRenewalExtendsTheExpiryOfSavedDecks,
  testExpiredGrantRefusesAStoredDeck,
  testWorkerReplaysSavedDeckWhenOffline,
  testWorkerRefusesOfflineWithoutALiveGrant,
  testWorkerRefusesWhenEntryAndGrantDisagreeOnAccount,
  testWorkerCachesAllowedDecksOnlyWhileGrantIsLive,
  testWorkerReplaysLastCatalogueWhenOffline,
  testWorkerMessageGrantAndRevoke,
  testWiringIsInPlace,
  testPriceCardsPromiseOfflineBecauseItIsBuilt,
];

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
    console.error(`\n${failed} offline test(s) failed.`);
    process.exit(1);
  }
  console.log('\nOffline pack tests passed.');
})();
