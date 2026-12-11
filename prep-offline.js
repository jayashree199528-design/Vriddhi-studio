/* Vriddhi Prep — offline pack manager (main thread).
 *
 * Downloads every lesson an entitlement covers into Cache Storage, keeps the
 * grant metadata alive across sessions, and hands the service worker the one
 * thing it cannot learn on its own: who is signed in and until when.
 *
 * This file is untrusted like the rest of the frontend — it decides nothing
 * about access. `getLesson` still gates every download server-side, and the
 * service worker re-checks uid + expiry on every offline replay. What this
 * module owns is bookkeeping: which lessons are saved, for whom, until when.
 *
 * Dependency injection (`deps`) exists for tests: `call`, `caches`, `now` and
 * `localStorage` can all be replaced with fakes.
 */
'use strict';

const Logic = (typeof module === 'object' && module.exports && typeof require === 'function')
  ? require('./offline-logic.js')
  : self.VriddhiOffline;

const PACK_PAGE_SIZE = 50;      // matches CATALOGUE_MAX_PAGE_SIZE in functions/b2c.js
const MAX_PACK_PAGES = 40;      // 2,000 lessons — a defensive ceiling, not a product limit
const MAX_PACK_LESSONS = 300;

function env() {
  return {
    caches: (typeof window !== 'undefined' && window.caches) || null,
    navigator: (typeof navigator !== 'undefined' && navigator) || null,
    localStorage: (typeof window !== 'undefined' && window.localStorage) || null,
    now: Date.now,
  };
}

function withDeps(deps) {
  const base = env();
  return Object.assign(base, deps || {});
}

// ── service worker registration ──────────────────────────────────────────────

/**
 * Register the worker on supported, secure contexts. Failure is not an error:
 * the storefront stays fully usable online, it just loses offline replay.
 */
async function registerSW(deps) {
  const { navigator } = withDeps(deps);
  if (!navigator || !('serviceWorker' in navigator)) return false;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    return true;
  } catch (error) {
    console.warn('Offline pack: service worker registration failed.', error && error.message);
    return false;
  }
}

/** Best-effort post to the active worker. Never throws, never hangs. */
async function postToSW(message, deps) {
  const { navigator } = withDeps(deps);
  if (!navigator || !('serviceWorker' in navigator)) return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const worker = registration && (registration.active || registration.waiting || registration.installing);
    if (worker) {
      worker.postMessage(message);
      return true;
    }
  } catch (_) {
    // No worker — the direct Cache Storage path still works from the page.
  }
  return false;
}

// ── grant synchronisation ────────────────────────────────────────────────────

/**
 * Reconcile the local grant with the server's answer about this account.
 *
 * Granted  → tell the worker, stamp every saved deck with the new expiry.
 * Refused  → delete the pack and tell the worker to forget it. An expired
 *            plan must leave nothing replayable behind, which is the whole
 *            point of treating the pack as a lease rather than a download.
 */
async function syncAccount(uid, entitlement, deps) {
  const d = withDeps(deps);
  const grant = Logic.computeGrant(entitlement, d.now());
  const scoped = Object.assign({}, grant, { uid: String(uid || '') });

  if (scoped.granted) {
    writeStoredGrant(scoped, d);
    await postToSW({ type: 'vriddhi-grant', uid: scoped.uid, expiresAt: scoped.expiresAt }, d);
    await refreshPackExpiry(scoped.uid, scoped, d);
    return scoped;
  }

  clearStoredGrant(d);
  await postToSW({ type: 'vriddhi-revoke', uid: scoped.uid }, d);
  await clearPack(scoped.uid, d);
  return scoped;
}

/**
 * Push the new expiry onto every cached entry so an expiry extension (or a
 * renewal) reaches decks saved earlier in the same plan window.
 */
async function refreshPackExpiry(uid, grant, deps) {
  const d = withDeps(deps);
  const name = Logic.packCacheName(uid);
  if (!name || !d.caches) return 0;
  const cache = await d.caches.open(name);
  const keys = await cache.keys();
  let updated = 0;

  for (const key of keys) {
    const url = String((key && key.url) || key);
    if (url.includes(Logic.MANIFEST_PATH)) continue;
    const existing = await cache.match(key);
    if (!existing) continue;
    if (url.includes(Logic.GRANT_PATH)) continue;
    const body = await existing.blob();
    const headers = new Headers(existing.headers);
    headers.set('x-pack-uid', String(grant.uid));
    headers.set('x-pack-expires', String(grant.expiresAt));
    headers.set('x-pack-granted', '1');
    await cache.put(key, new Response(body, { headers }));
    updated += 1;
  }

  const manifest = await readManifest(cache, uid, d);
  if (manifest) {
    manifest.expiresAt = grant.expiresAt;
    await writeManifest(cache, manifest, grant, d);
  }
  return updated;
}

function writeStoredGrant(grant, deps) {
  const d = withDeps(deps);
  try {
    if (d.localStorage) d.localStorage.setItem(Logic.GRANT_STORAGE_KEY, JSON.stringify(grant));
  } catch (_) {
    // Storage may be full or blocked; the worker keeps its own copy.
  }
}

function clearStoredGrant(deps) {
  const d = withDeps(deps);
  try {
    if (d.localStorage) d.localStorage.removeItem(Logic.GRANT_STORAGE_KEY);
  } catch (_) { /* nothing to clear */ }
}

/**
 * The grant as the page last knew it. Preferred source is the worker's own
 * record (authoritative, survives restarts); localStorage is the fallback for
 * browsers without a worker so a signed-in learner still replays offline.
 */
async function readStoredGrant(deps) {
  const d = withDeps(deps);
  if (d.caches) {
    try {
      const grantCache = await d.caches.open(Logic.GRANT_CACHE);
      const hit = await grantCache.match(Logic.GRANT_PATH);
      if (hit) {
        const record = await hit.json();
        if (record && record.uid) return record;
      }
    } catch (_) { /* fall through to localStorage */ }
  }
  try {
    if (d.localStorage) {
      const raw = d.localStorage.getItem(Logic.GRANT_STORAGE_KEY);
      if (raw) {
        const record = JSON.parse(raw);
        if (record && record.uid) return record;
      }
    }
  } catch (_) { /* corrupt record: refuse rather than guess */ }
  return null;
}

/** Resolve the grant to enforce for one lookup, given the page's entitlement. */
async function resolveGrant(uid, entitlement, deps) {
  const d = withDeps(deps);
  const stored = await readStoredGrant(d);
  if (stored && String(stored.uid) === String(uid) && Logic.isGrantLive(stored, d.now())) {
    return stored;
  }
  const fresh = Logic.computeGrant(entitlement, d.now());
  if (fresh.granted) return { uid: String(uid), expiresAt: fresh.expiresAt };
  return null;
}

// ── manifest ─────────────────────────────────────────────────────────────────

async function readManifest(cache, uid, deps) {
  const d = withDeps(deps);
  try {
    const hit = await cache.match(Logic.MANIFEST_PATH);
    if (!hit) return null;
    const manifest = await hit.json();
    if (!manifest || manifest.uid !== uid || typeof manifest.decks !== 'object') return null;
    return manifest;
  } catch (_) {
    return null;
  }
}

async function writeManifest(cache, manifest, grant, deps) {
  const d = withDeps(deps);
  manifest.uid = String(grant.uid);
  manifest.expiresAt = grant.expiresAt;
  manifest.updatedAt = d.now();
  const headers = Logic.grantHeaders(grant);
  await cache.put(Logic.MANIFEST_PATH, new Response(JSON.stringify(manifest), { headers }));
}

function emptyManifest(uid) {
  return { uid: String(uid), expiresAt: 0, updatedAt: 0, decks: {} };
}

// ── downloading ──────────────────────────────────────────────────────────────

/**
 * Save every lesson the entitlement covers.
 *
 * Enumeration pages through `listCatalog`; saving goes one lesson at a time
 * through `getLesson`, which is the server's gate — anything out of scope
 * comes back `allowed: false` and is skipped, not fought. A page that adds
 * no new ids stops the loop: the demo backend historically ignored cursors,
 * and a client that trusts a cursor blindly can spin forever.
 */
async function downloadPack(options, deps) {
  const opts = options || {};
  const d = withDeps(deps);
  const uid = String(opts.uid || (d.navigator && d.navigator.currentUser && d.navigator.currentUser.uid) || '');
  if (!uid) return { ok: false, reason: 'unauthenticated', saved: 0, skipped: 0, failed: 0, total: 0 };

  const grant = Logic.computeGrant(opts.entitlement, d.now());
  if (!grant.granted) {
    return { ok: false, reason: grant.reason, saved: 0, skipped: 0, failed: 0, total: 0 };
  }
  const scopedGrant = { uid, expiresAt: grant.expiresAt };
  const call = opts.call || (deps && deps.call);
  if (typeof call !== 'function') return { ok: false, reason: 'no_backend', saved: 0, skipped: 0, failed: 0, total: 0 };
  if (!d.caches) return { ok: false, reason: 'unsupported', saved: 0, skipped: 0, failed: 0, total: 0 };

  const lessons = [];
  let cursor = null;
  for (let page = 0; page < MAX_PACK_PAGES && lessons.length < MAX_PACK_LESSONS; page += 1) {
    const data = await call('listCatalog', {
      limit: PACK_PAGE_SIZE,
      program: opts.program || undefined,
      subject: opts.subject || undefined,
      semester: opts.semester || undefined,
      cursor: cursor || undefined,
    });
    const rows = data && Array.isArray(data.lessons) ? data.lessons : [];
    let added = 0;
    for (const row of rows) {
      if (!row || !row.id || lessons.some((existing) => existing.id === row.id)) continue;
      lessons.push(row);
      added += 1;
      if (lessons.length >= MAX_PACK_LESSONS) break;
    }
    cursor = data ? data.nextCursor : null;
    if (!cursor || !added) break;
  }

  const cache = await d.caches.open(Logic.packCacheName(uid));
  const manifest = (await readManifest(cache, uid, d)) || emptyManifest(uid);

  let saved = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < lessons.length; i += 1) {
    const row = lessons[i];
    if (typeof opts.onProgress === 'function') {
      opts.onProgress({ done: i + 1, total: lessons.length, saved, skipped });
    }
    try {
      const data = await call('getLesson', { lessonId: row.id });
      if (!data || !data.allowed || !data.lesson) {
        skipped += 1;
        continue;
      }
      await saveDeck(cache, manifest, scopedGrant, row.id, data, d);
      saved += 1;
    } catch (_) {
      // One dead lesson must not abort the pack — the next one still saves.
      failed += 1;
    }
  }

  await writeManifest(cache, manifest, scopedGrant, d);
  writeStoredGrant(scopedGrant, d);
  await postToSW({ type: 'vriddhi-grant', uid, expiresAt: scopedGrant.expiresAt }, d);
  if (typeof opts.onProgress === 'function') {
    opts.onProgress({ done: lessons.length, total: lessons.length, saved, skipped, finished: true });
  }
  return { ok: true, reason: 'granted', saved, skipped, failed, total: lessons.length };
}

async function saveDeck(cache, manifest, grant, lessonId, payload, d) {
  const hash = Logic.contentHash(payload);
  const key = Logic.deckKey(lessonId, hash);
  const previous = manifest.decks[lessonId];
  if (previous && previous.key && previous.key !== key) {
    await cache.delete(previous.key);
  }
  const headers = Logic.grantHeaders(grant);
  await cache.put(key, new Response(JSON.stringify(payload), { headers }));
  manifest.decks[lessonId] = {
    key,
    hash,
    topic: String((payload.lesson && payload.lesson.topic) || '').slice(0, 160),
  };
}

// ── reading ──────────────────────────────────────────────────────────────────

/**
 * Fetch a saved deck for offline replay, or null.
 *
 * Returns the payload only when `shouldServePack` passes — the same rule the
 * service worker applies — so a page without a worker cannot become the
 * softer path around an expired grant.
 */
async function getCachedDeck(uid, lessonId, deps) {
  const opts = deps || {};
  const d = withDeps(opts);
  if (!uid || !lessonId || !d.caches) return null;

  const grant = await resolveGrant(uid, opts.entitlement, d);
  if (!grant) return null;

  const name = Logic.packCacheName(String(uid));
  if (!name) return null;
  const cache = await d.caches.open(name);
  const manifest = await readManifest(cache, uid, d);
  if (!manifest) return null;
  const entry = manifest.decks[lessonId];
  if (!entry || !entry.key) return null;

  const response = await cache.match(entry.key);
  if (!response) return null;
  const meta = Logic.readEntryMeta(response);
  if (!Logic.shouldServePack(meta, grant, d.now())) return null;
  try {
    return await response.json();
  } catch (_) {
    return null;
  }
}

/** What the offline card shows: how many lessons, until when. */
async function getPackStatus(uid, deps) {
  const d = withDeps(deps);
  if (!uid || !d.caches) return { count: 0, expiresAt: 0 };
  try {
    const cache = await d.caches.open(Logic.packCacheName(String(uid)));
    const manifest = await readManifest(cache, uid, d);
    if (!manifest) return { count: 0, expiresAt: 0 };
    return { count: Object.keys(manifest.decks || {}).length, expiresAt: Number(manifest.expiresAt) || 0 };
  } catch (_) {
    return { count: 0, expiresAt: 0 };
  }
}

/** Delete everything saved for one account, locally and in the worker. */
async function clearPack(uid, deps) {
  const d = withDeps(deps);
  clearStoredGrant(d);
  await postToSW({ type: 'vriddhi-revoke', uid: String(uid || '') }, d);
  if (!uid || !d.caches) return false;
  try {
    return await d.caches.delete(Logic.packCacheName(String(uid)));
  } catch (_) {
    return false;
  }
}

const api = {
  registerSW,
  postToSW,
  syncAccount,
  refreshPackExpiry,
  readStoredGrant,
  resolveGrant,
  downloadPack,
  getCachedDeck,
  getPackStatus,
  clearPack,
  PACK_PAGE_SIZE,
  MAX_PACK_PAGES,
  MAX_PACK_LESSONS,
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (typeof self !== 'undefined') {
  self.VriddhiPack = api;
}
