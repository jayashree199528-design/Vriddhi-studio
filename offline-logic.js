/* Pure logic for offline lesson packs.
 *
 * A pack is a *cache*, not a file. There is no export button and there will
 * not be one: a saved lesson lives in this browser's Cache Storage, keyed to
 * the account that saved it, and it stops serving the moment its grant
 * expires. Nothing here talks to the network or to the DOM — every function
 * is deterministic so `test_offline.js` can pin the rules that keep a shared
 * phone from becoming a permanent free copy.
 *
 * Three rules the rest of the feature depends on:
 *   1. A grant is short (7 days offline grace) and never outlives the plan.
 *   2. A cached deck may only be served when the entry's uid and expiry both
 *      match the live grant — uid mismatch, clock past expiry: refuse.
 *   3. The watermark is a deterministic hash of the uid, so a leaked screen
 *      recording is traceable to one account and contains no PII itself.
 */
'use strict';

const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const PACK_CACHE_PREFIX = 'vriddhi-pack--';
const SHELL_CACHE = 'vriddhi-shell-v1';
const GRANT_CACHE = 'vriddhi-grant-v1';
const GRANT_PATH = '/__pack__/grant';
const MANIFEST_PATH = '/__pack__/manifest';
const LIST_PREFIX = '/__pack__/list/';
const GRANT_STORAGE_KEY = 'vriddhi-pack-grant';

/** FNV-1a, 32 bit — small, fast, and stable across runs and platforms. */
function fnv1a(input) {
  const text = String(input == null ? '' : input);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Hash of a full getLesson payload — a re-published lesson changes its hash. */
function contentHash(payload) {
  const canonical = typeof payload === 'string' ? payload : JSON.stringify(payload == null ? '' : payload);
  return fnv1a(canonical);
}

/**
 * Decide whether this account may hold an offline grant right now.
 *
 * The grant is capped at min(now + grace, plan end): a learner can always
 * keep studying through a weekend of bad signal, but an expired plan can
 * never be extended by caching. Fail closed on an active plan with no
 * recorded end — resolveAccount always sets one, so its absence is corrupt
 * data, not a generous plan.
 */
function computeGrant(account, now = Date.now()) {
  const source = account && typeof account === 'object' ? account : {};
  if (!source.active) {
    return { granted: false, expiresAt: 0, reason: 'no_plan' };
  }
  const validUntil = Number(source.validUntil) || 0;
  if (validUntil <= now) {
    return { granted: false, expiresAt: 0, reason: 'plan_expired' };
  }
  const expiresAt = Math.min(now + OFFLINE_GRACE_MS, validUntil);
  return { granted: true, expiresAt, reason: 'granted' };
}

/** One Cache Storage namespace per account — sign-out deletes the whole cache. */
function packCacheName(uid) {
  const clean = String(uid == null ? '' : uid).replace(/[^A-Za-z0-9_-]/g, '');
  if (!clean) return null;
  return PACK_CACHE_PREFIX + clean;
}

/** Cache key for one deck. The hash means a re-published lesson never serves stale. */
function deckKey(lessonId, hash) {
  return '/__pack__/deck/' + encodeURIComponent(String(lessonId)) + '.' + String(hash);
}

/** Cache key for the last successful listCatalog response of a given query. */
function listKey(url, bodyText) {
  return LIST_PREFIX + fnv1a(String(url) + '\n' + String(bodyText == null ? '' : bodyText));
}

/** Headers stamped on every cached deck so the SW can audit it later. */
function grantHeaders(grant) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-pack-uid': String(grant.uid),
    'x-pack-expires': String(grant.expiresAt),
    'x-pack-granted': '1',
  };
}

/** Read { uid, expiresAt } back off a cached Response. */
function readEntryMeta(response) {
  const headers = response && response.headers;
  const get = (name) => (headers && typeof headers.get === 'function' ? headers.get(name) : null);
  const expiresAt = Number(get('x-pack-expires'));
  return {
    uid: get('x-pack-uid') || null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
  };
}

function isGrantLive(grant, now = Date.now()) {
  return Boolean(
    grant
    && grant.uid
    && Number(grant.expiresAt) > now
  );
}

/**
 * The enforcement predicate: serve a cached deck only when the entry belongs
 * to the current grant's account and neither side has expired.
 */
function shouldServePack(entryMeta, grant, now = Date.now()) {
  if (!entryMeta || !grant) return false;
  if (!entryMeta.uid || entryMeta.uid !== grant.uid) return false;
  if (!(Number(entryMeta.expiresAt) > now)) return false;
  return isGrantLive(grant, now);
}

/**
 * A traceable, PII-free mark for the lesson stage. Deterministic per uid:
 * the same account always draws the same code, so any screen recording can be
 * matched back to its source — but the code itself reveals no email or id.
 */
function watermarkText(uid) {
  return 'vriddhi·' + fnv1a(String(uid == null ? 'guest' : uid) + '::watermark');
}

const api = {
  OFFLINE_GRACE_MS,
  PACK_CACHE_PREFIX,
  SHELL_CACHE,
  GRANT_CACHE,
  GRANT_PATH,
  MANIFEST_PATH,
  GRANT_STORAGE_KEY,
  fnv1a,
  contentHash,
  computeGrant,
  packCacheName,
  deckKey,
  listKey,
  grantHeaders,
  readEntryMeta,
  isGrantLive,
  shouldServePack,
  watermarkText,
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
}
if (typeof self !== 'undefined') {
  // Browser window and service worker both expose `self`.
  self.VriddhiOffline = api;
}
