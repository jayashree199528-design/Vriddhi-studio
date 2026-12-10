# Deploying Vriddhi Prep

Everything here runs from a machine with internet access and a Firebase login.
The Arena sandbox cannot deploy (it has no route to Google's API hosts), so the
commands below are what you run locally or in CI.

---

## The short version

```bash
# once per machine
npm install -g firebase-tools
firebase login
cd functions && npm ci && cd ..

# every release
./deploy.sh --dry-run     # checks everything, deploys nothing
./deploy.sh               # host + functions + rules
```

`deploy.sh` refuses to publish if tests fail or if the legal pages still contain
placeholders. Both refusals are deliberate: a half-deployed shop that takes money
and cannot refund it is worse than a shop that is still closed.

---

## What gets deployed

| Target | What | Where |
|---|---|---|
| Hosting | `prep.html`, `prep.js`, `privacy.html`, `terms.html`, `firebase-config.js` | `https://vriddhi-studio.web.app` |
| Functions | the B2C callables, `asia-south1` | `https://asia-south1-vriddhi-studio.cloudfunctions.net` |
| Firestore rules | `firestore.rules` | project `vriddhi-studio` |
| Firestore indexes | `firestore.indexes.json` (6 composite indexes) | project `vriddhi-studio` |

Excluded from Hosting on purpose: `demo_server.py`, the test files, `docs/`,
`functions/`, `server.py`. They live in the repo, not on the public site.

---

## The indexes take a few minutes

`firestore.indexes.json` defines six composite indexes for the catalogue listing
(status + program/subject/semester + publishedAt). Firestore builds them in the
background; a fresh index takes a few minutes to become `READY`.

Until an index is ready, `listCatalog` returns "The catalogue index is still
building" rather than a bare internal error. Check progress with:

```bash
firebase firestore:indexes --project vriddhi-studio
```

---

## Order matters

Deploy **functions before hosting** when the frontend needs a new callable. A new
button that calls a missing function shows the learner an error; a deployed
function with no button is invisible and harmless.

`deploy.sh` does this automatically: rules, then functions, then hosting.

---

## Secrets

Set these once. The callables will not take a payment without them.

```bash
firebase functions:secrets:set RAZORPAY_KEY_ID
firebase functions:secrets:set RAZORPAY_KEY_SECRET
firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET
```

Then register the webhook in the Razorpay dashboard:

- URL: `https://asia-south1-vriddhi-studio.cloudfunctions.net/razorpayWebhook`
- Events: `payment.captured`, `order.paid`

The webhook is the backstop. The browser also confirms its own payment, so a
webhook that arrives late does not leave a paying learner locked out.

---

## Firestore cost

Firestore bills per document read and per document write. The product is designed
so that browsing is free of writes and per-learner costs stay flat as history
grows. `functions/firestore-cost.test.js` asserts every number below and fails CI
if a change makes it worse.

| Action | Reads | Writes |
|---|---|---|
| Browse the catalogue (20 lessons) | 21 | 0 |
| Open a lesson for the first time | 2 | 1 |
| Re-watch a lesson you own | 2 | 0 |
| Read the practice set | 4 | 0 |
| Submit an attempt | 5 | 2 |
| Progress dashboard | ≤101 | 0 |
| Revision queue | 1 + (due lessons) | 0 |

Two rules keep this true, and both are enforced by tests:

1. **Never read inside a loop.** The revision queue fetches question banks only
   for the lessons whose questions are actually due, using the `nextDueAt` field
   maintained on each lesson's progress document. Before this, a learner with 50
   practised lessons paid 51 reads every time they opened the app.
2. **Never write on a read path.** Re-opening a lesson you already unlocked
   writes nothing. A duplicate practice submission writes nothing.

At the free tier (50k reads, 20k writes per day) a few thousand active learners
fit comfortably. The first thing to watch in production is the revision queue's
per-call read count — it is the only endpoint whose cost scales with usage.

---

## Access codes need no deploy

Academic representatives sell codes offline. Generate them from the owner CLI so
a campus sale never requires a code change:

```bash
# from a machine logged in as an owner
curl -X POST https://asia-south1-vriddhi-studio.cloudfunctions.net/issueAccessCodes \
  -H "Authorization: Bearer $ID_TOKEN" \
  -H "content-type: application/json" \
  -d '{"count": 20, "planId": "semester", "scope": {"programme": "B.Com", "semester": "3"}}'
```

---

## Rollback

Hosting keeps every release. To go back to the previous one:

```bash
firebase hosting:rollback
```

Functions cannot be rolled back in place. To revert:

```bash
git revert <commit> && ./deploy.sh --functions
```

This is why `deploy.sh` will not push functions when tests fail: a bad function
is much harder to undo than a bad page.

---

## Verifying a deploy

```bash
# the shop is up and serving the storefront
curl -sI https://vriddhi-studio.web.app/ | head -1

# the legal pages exist and are indexable
curl -sI https://vriddhi-studio.web.app/privacy.html | head -1
curl -sI https://vriddhi-studio.web.app/terms.html | head -1

# the shop is NOT in demo mode (there must be no demo badge in the HTML)
curl -s https://vriddhi-studio.web.app/ | grep -c 'id="demoBadge"'   # expect 1, but hidden

# the catalogue callable answers without a login
curl -s -X POST https://asia-south1-vriddhi-studio.cloudfunctions.net/listCatalog \
  -H 'content-type: application/json' -d '{}'
```

The demo badge is a hidden element in the markup; it becomes visible only on a
localhost or sandbox preview host. If it renders on the live domain, stop and
check `isLocalPreview()` before taking any payment.

---

## Testing without taking a payment

Two options, both free:

1. **Local demo** — `python3 demo_server.py`, then open `http://localhost:8080`.
   Runs the real access rules through Node, with simulated payments. See
   `docs/DEMO.md`. Verify it with `python3 test_demo_funnel.py --spawn`.
2. **Razorpay test mode** — swap `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` for the
   `rzp_test_` pair, deploy, and pay with the test card `4111 1111 1111 1111`.
   Everything is real except the money.

Do the second one before launch day. The local demo proves the product logic; only
test mode proves the gateway, the webhook and the secrets are wired correctly.
