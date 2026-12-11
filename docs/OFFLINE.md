# Offline packs — design and threat model

**Date:** 2026-12-11 · Branch `arena/ff8b220b-vriddhi-studio`

Offline packs let a paid learner save every lesson their pass covers to one
device and replay it with no network. The feature exists because the same
lesson that needs four minutes of animation must survive a bus ride — and it
had to be built without creating a file that outlives the subscription that
paid for it.

---

## 1. What it is, and what it deliberately is not

| It is | It is not |
|---|---|
| Cache Storage entries keyed per account | An MP4, PDF or ZIP the learner keeps |
| A lease with an expiry that never outlives the plan | A perpetual download |
| Watermarked on screen, traceable to one account | Anonymous content |
| Re-checked at replay time by the service worker | Trusted because it was checked once at save time |

There is no export button, and the storefront says so in the section copy:
*"Nothing is exported as a file, so there is nothing to forward."* The threat
this design accepts is screen recording — which exists with or without any
download feature — and answers it with a deterministic per-account watermark
plus a lease that dies with the plan.

## 2. The three rules

### A grant is a lease

`offline-logic.js#computeGrant(account, now)`:

- no active plan → `granted: false` (`no_plan`)
- plan end in the past → `granted: false` (`plan_expired`)
- otherwise → `expiresAt = min(now + 7 days, validUntil)`

Seven days is the offline grace window: long enough to survive a weekend of
bad signal, short enough that a lapsed plan cannot be extended by caching.
An `active` plan with no recorded `validUntil` fails closed — `resolveAccount`
always sets one, so its absence is corrupt data, not a generous plan.

On every entitlement refresh, `prep-offline.js#syncAccount` either stamps the
new expiry onto every saved entry (`refreshPackExpiry`) or deletes the whole
pack (`clearPack`) and tells the worker to forget the grant. Sign-out does
the same. The plan card copy and `describePlan` stay in step because both
promise only what the server honours.

### Every replay re-checks uid and expiry

A saved deck is a `Response` with `x-pack-uid` and `x-pack-expires` headers.
The predicate is one function, `shouldServePack(entryMeta, grant, now)`:

```
entry.uid === grant.uid  &&  now < entry.expiresAt  &&  now < grant.expiresAt
```

Both the service worker (`sw.js#replayDeck`) and the page path
(`prep-offline.js#getCachedDeck`) apply it, so a browser without a worker
is not a softer way around the rule. Any miss returns 503 with a body the
storefront already renders as "service briefly unavailable" — nothing of the
deck leaks in the error.

The grant itself lives in two places: the worker's `vriddhi-grant-v1` cache
(authoritative for offline replay) and a `localStorage` mirror (so the page
can enforce the rule before the worker activates). A stored grant always wins
only if it is live and belongs to the requested uid; otherwise the page falls
back to `computeGrant(entitlement)` — which is stricter, never looser.

### The stage is watermarked

`drawStage` finishes every frame with `vriddhi·<8 hex>` at 14% opacity,
bottom-right. The value is `fnv1a(uid + '::watermark')` — the same account
always draws the same mark, so a recording can be matched back to its source,
and the mark contains no email, no raw uid, no name. Anonymous viewers see
no watermark because there is no account to trace to.

## 3. What gets cached, and what never does

| Request | Cache? | Rule |
|---|---|---|
| `getLesson` (`allowed: true`) | Yes, while a grant is live | One entry per lesson, keyed `lessonId + contentHash(payload)`; a re-published lesson hashes differently, so stale decks are replaced, not served |
| `getLesson` (`allowed: false`) | No | The server refused; we do not store refusals |
| `getLesson` with no grant | No | Free-tier opens leave nothing offline |
| `listCatalog` | Last good answer per query | Public metadata only; replayed offline so the catalogue still browses |
| sign-in, practice, payment POSTs | Never | Replaying those would be a correctness bug |
| Shell assets (js/html/svg) | Stale-while-revalidate | Opens fast on bad signal, still picks up deploys |

Downloads enumerate `listCatalog` (page size 50, hard caps at 40 pages /
300 lessons) and then fetch each lesson individually through `getLesson` —
the server's own gate. An out-of-scope lesson returns `allowed: false` and is
skipped. A page that adds no new ids stops the loop, so a backend that echoes
its cursor forever cannot spin the client (the demo server's cursor used to be
echoed and never read; `demo_server.py` now honours it as an offset).

## 4. Lifecycle

```
sign in + active plan
  └─ refreshEntitlement → syncAccount → grant written (SW + localStorage)
       └─ "Save lessons for offline study" → downloadPack
            └─ per lesson: getLesson → allowed? → cache.put + manifest

every app open / 'online' event
  └─ syncAccount: extend stamps, or delete everything if the plan lapsed

sign out (any path) → clearPack(uid) + worker revoke → nothing remains

offline → openLesson fails → lessonFromPack → shouldServePack → replay
        → chip "Offline · saved", note says practice needs a connection
```

## 5. Tests

`node test_offline.js` (20 tests) runs the real modules against fakes of
Cache Storage, fetch and the backend:

- grant caps at plan end; fails closed without a plan
- uid mismatch / expired entry / expired grant each refuse, in both the pack
  manager and the worker (the worker is loaded in a VM with stubbed events)
- download saves only `allowed` decks; refuses before enumerating without a
  grant; terminates on a stuck cursor; one dead lesson does not abort a pack
- lapsed plan deletes cache, manifest and local mirror; renewal re-stamps
- watermark is deterministic and PII-free
- wiring: manifest link, script order, CI step, hosting ignore

`node test_prep.js` adds two integration tests: a signed-in learner with a
dead network opens the saved deck from the pack (with the offline note and
chip), and the stage draws the watermark for a signed-in learner but not for
an anonymous one.

## 6. Known limits (stated, not hidden)

- **Practice, grading and revision need the network.** The offline sheet note
  says so; the practice panel shows the normal friendly error.
- **The pack is per-device.** There is no sync between a phone and a laptop;
  each device holds its own lease.
- **The watermark is deterrent, not DRM.** It raises the cost of a leak and
  makes one traceable; it cannot prevent a determined recording.
- **Offline audio is a different feature** and is still not built (see
  `LAUNCH-RUNBOOK.md`). What ships here is the lesson — animation, captions
  and text — replayed from cache with browser-speech narration when the OS
  provides voices.
