# Launch Runbook — Vriddhi Prep B2C

**Owner:** you · **Last reviewed:** 2 Jan 2027 · **Status:** code is launch-ready;
the open items below are business facts (payments KYC, legal details, content
review), not engineering gaps. Findings from the current audit live in
`docs/AUDIT-2027-01-02.md`.

This is the operational checklist, not the strategy. If a step is not done, the storefront can still be *deployed* — it will show an empty catalogue and explain why, which is the honest failure. It must never show a broken paywall.

---

## How to deploy

```bash
./deploy.sh --dry-run    # verify everything, deploy nothing
./deploy.sh              # rules → functions → hosting, then smoke check
```

`deploy.sh` refuses to publish if any test fails, if a dependency has a high
advisory, if the demo funnel breaks, or if the legal pages still contain
placeholders. It deploys functions **before** hosting, because a new button
calling an un-deployed function is a visible error while the reverse is harmless.

Full details, secrets, rollback and smoke checks: `docs/DEPLOY.md`.
Clicking through the product without deploying: `docs/DEMO.md`.

---

## What has been built

| Piece | Where | State |
|---|---|---|
| Plan, entitlement and access rules | `functions/b2c-logic.js` | Done |
| Catalogue, purchase, code-redemption callables | `functions/b2c.js` | Done |
| Callable wiring | `functions/index.js` | Done |
| Firestore security rules for B2C | `firestore.rules` | Done |
| Storefront (public, anonymous) | `prep.html` + `prep.js` | Done |
| Practice, grading and spaced revision | `functions/practice-logic.js`, `b2c.js` | Done |
| Razorpay order creation + checkout confirmation + signed webhook backstop | `functions/b2c.js` | Done · order-binding and webhook-lookup regression tests in `functions/checkout-signature.test.js` |
| Student AI explainers and translation | `functions/explain.js`, `translate.js` | Done · off until provider keys are set |
| Storefront served at `/` | `firebase.json` rewrite | Done |
| CI gates | `.github/workflows/ci.yml` | Done |

Test totals today: **317 Functions tests** (`npm --prefix functions test`),
**92 end-to-end funnel checks** (`python3 test_demo_funnel.py --spawn`), plus the
frontend, diagram, adapter and catalogue-seed suites. CI runs all of them; the
numbers move with every test added, so treat CI — not this page — as the count.

Two bugs were caught by the new module-load test that `node --check` cannot see, and both would have broken the deploy:

1. The Razorpay secrets were declared *below* the callable that referenced them, so `require()` threw a temporal-dead-zone `ReferenceError`.
2. `module.exports = {...}` at the bottom of `b2c.js` **replaced** the `exports.<name>` assignments, silently dropping all 16 callables from the bundle while the file still parsed cleanly.

### The three rules the module enforces

1. **The server decides the plan.** A client may read its entitlement, never write it. `entitlements/{uid}` is write-denied in rules.
2. **A plan requires evidence, bound to this order.** A verified Razorpay signature, or a single-use owner-issued access code. There is no "grant myself a plan" callable. The signature is checked against the Razorpay order id *stored on the order*, never one supplied by the browser, and `activateOrder` rejects a payment whose `order_id` is a different Razorpay order — so one genuine payment cannot be replayed across same-price orders (`functions/checkout-signature.test.js`).
3. **The deck is not public data.** `prepCatalog` holds metadata and teaser scenes; the full seven-scene deck is returned only by `getLesson` after an access check.

---

## Launch sequence

The week labels below are the original plan of record; the order is what matters,
not the dates. Nothing here has been deployed from this checkout.

### 1. Infrastructure
- [ ] Deploy rules: `firebase deploy --only firestore:rules --project vriddhi-studio`
- [ ] Deploy functions: `firebase deploy --only functions --project vriddhi-studio`
- [ ] Create the composite indexes the catalogue needs (Firebase prints a link on first query):
      `prepCatalog(status ASC, publishedAt DESC)`, and `prepCatalog(status, program, publishedAt)`, `prepCatalog(status, subject, publishedAt)`, plus `prepCatalog(slug ASC)`
- [ ] Enable **App Check** (reCAPTCHA Enterprise, web). The switch is ready: `functions/app-check.js` holds `ENFORCE_APP_CHECK`, read by every browse and AI callable. Register the site key, set `window.APP_CHECK_SITE_KEY` in `firebase-config.js`, then flip the flag and redeploy. Learner and payment endpoints stay ungated on purpose.
- [ ] Turn on **email/password** sign-in in Auth; set the password-reset email template with a Vriddhi subject line
- [ ] Turn on **Google** sign-in (`prep.js` already calls `signInWithPopup`); add your production domain to the OAuth consent screen's authorised origins. The Hosting CSP already allows `accounts.google.com` so enforcing it later won't break sign-in
- [ ] Set a Functions budget alert at ₹1,000 and a hard cap on `maxInstances` (already 10 for B2C callables)

### 2. Money (start the KYC first — it is the long pole)
- [ ] Create a Razorpay account, complete KYC (**start now — this is the long pole, 3–7 working days**)
- [ ] Create the three plans as Razorpay **Orders** (amounts come from `createPlanOrder`, so no Razorpay "Plan" objects are needed for a one-time purchase)
- [ ] Store the key id client-side in `firebase-config.js` as `window.RAZORPAY_KEY_ID` (public, like the Firebase config)
- [ ] `firebase functions:secrets:set RAZORPAY_KEY_ID` and `firebase functions:secrets:set RAZORPAY_KEY_SECRET` (server-side order creation and checkout verification)
- [ ] `firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET`
- [ ] Register the webhook URL in Razorpay: `https://asia-south1-vriddhi-studio.cloudfunctions.net/razorpayWebhook`, events `payment.captured` and `order.paid`
- [ ] Test the webhook with Razorpay's test keys and the "resend" button; confirm the order flips to `paid` once and only once

### 3. Content
- [ ] Publish at least **50 lessons**; 200 is the honest target for a shelf worth browsing
      (`node tools/seed-real-catalog.js --serviceAccount=… --write` for the 26 approved Sem 1
      lessons, or `--branch=CSE --semester=1 --approve-candidates`)
- [ ] If the shelf was seeded **before** slug uniqueness existed, repair it once:
      `node tools/repair-catalog-slugs.js --serviceAccount=…` (dry run, prints the plan), then
      add `--write`, then call `rebuildCatalogIndex`. 1,552 of the 5,324 seeded documents needed
      this — without it the signed-out teaser can play a sibling lesson's scenes
- [ ] Per subject, check coverage with `getCatalogCoverage` — a subject with 2 lessons and a ₹99 pass is a refund waiting to happen
- [ ] Populate practice banks for at least the 20 most-viewed lessons (`generatePracticeBank` with a reviewed question array — 5 questions each is enough to start)
- [ ] Generate **500 access codes** (`createAccessCodes`, batch `launch`) for campus ambassadors; store the printed list somewhere safe, they cannot be recovered
- [ ] Verify every published lesson plays end to end on a real phone, on 4G, in Chrome and Safari
- [ ] Know the retraction path before you need it: `/admin.html` → "Retract or restore a lesson".
      Retracting sets `archived`, removes the lesson from browse, makes `getLesson` return `not-found`
      and keeps the slug reserved; restoring brings back the same slug and `publishedAt`. Neither
      touches entitlements, so retract freely — but a learner who paid for a subject you empty out
      still expects the refund policy to apply

### 3b. Checking the live index (after a deploy or a re-seed)
The Firestore console cannot answer this: it renders `courses` as "Map of ~2100 is
too large to display", which hides whether that is 245 real courses or stale keys.
Read the index instead — it writes nothing:

```bash
node tools/inspect-catalog-index.js --serviceAccount=/path/key.json
```

Expect: `version 4`, **245 courses**, 5,324 lessons counted and in the buckets,
7 free cards, 3 featured, 5 code branches, summary ~50 KB, largest bucket ~185 KB
of the 900 KB cap, and `No structural problems`. A `!` line names the field that
drifted and the fix for it.

### 3d. Before the first real payment
- [ ] **Deploy the rules.** `./deploy.sh` ships `firestore.rules` before functions. The rule that matters:
      `prepCatalog` is now **server-only**. Its documents contain the full lesson deck, and the old rule served
      them to anyone holding the public web API key — that was the paywall, gone. Nothing in the browser reads
      Firestore directly, so the storefront, Studio, account page and console are unaffected
- [ ] **Prove it**, before and after: run the anonymous REST probe in `docs/AUDIT-B2C-2027-01-02.md` §1. Before
      the deploy it returns the field names of a published lesson, `scenes` included. After it returns HTTP 403
- [ ] **Verify your own email.** The unlimited-free exemption now requires `email_verified: true` on the token, so
      an account can no longer claim a listed address. Open `/account.html` while signed in: an unverified account
      shows a "Verify your email" banner with a resend button (`sendEmailVerification`). Click the mail, reload, and
      confirm the storefront still says "unlimited free lessons". For anyone else, set a custom claim instead of editing
      `UNLIMITED_FREE_EMAILS`:
      ```bash
      # one-off, with your service-account key — never commit the key
      node -e "const a=require('./functions/node_modules/firebase-admin');a.initializeApp({credential:a.cert(require('./key.json'))});a.auth().setCustomUserClaims('<uid>',{unlimitedFree:true}).then(()=>console.log('claim set'))"
      ```
      The claim only counts on a **verified** address, so verify first, then set it
- [ ] **Know the refund path.** `/admin.html` → "Refund an order": paste the order id, give a reason, confirm. That
      marks the order `refunded`, removes the passes that order paid for, writes `adminAudit`, and tells you if a
      pass was kept because another order also paid for it. **It does not move money** — refund in the Razorpay
      dashboard against the same `razorpayOrderId`, then keep the two in step
- [ ] **Decide the GST sentence** at `terms.html:114` before the first charge, and issue a receipt: there is no
      invoice anywhere in the codebase, and "prices include GST" is either a registration you must invoice for or
      a claim you cannot make
- [ ] A learner may hold **40 running passes**; buying past that is refused at order creation with an explicit
      message, instead of the old behaviour where the 41st pass was dropped after payment
- [ ] **Press "Check now" in the console's "Can this shop take money?" card.** It reports the key mode (live or
      test), whether the webhook secret is set, and whether Razorpay actually answered for those keys. Test keys in
      the production project are indistinguishable from a working shop until a learner taps Pay — this is the one
      check that catches it. Fix with: `firebase functions:secrets:set RAZORPAY_KEY_ID` /
      `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET`, then redeploy
- [ ] **Read the money tiles** after the first sale: *net, last 30 days*, *net, all time*, *refunded*. They are
      summed by Firestore aggregation from `paidAt` and `refundedAt` — single-field filters only, so no composite
      index stands between the owner and the console. They should agree with the Razorpay dashboard minus what you
      have given back
- [ ] **If the money tiles ever show "Revenue could not be read"**, the console still works — refunds, codes and the
      payment check are unaffected. The reason is printed in the card and in the `adminOverview` logs. Money is
      summed from `paidAt` (written by activation) and `refundedAt` (written by a refund), so an order with neither
      is not money

### 3e. The demand list ("ask for this lesson")

- [ ] A learner who searches for something absent is offered **Ask for this lesson** instead of "No lessons
      published yet". Signing in is required — an unattributable request cannot be weighed — and each account may
      ask five times a day. Asking twice for the same topic still counts once
- [ ] Read the list at `/admin.html` → **What students asked for**, most-asked first. Build down it in the Studio;
      press **Mark added** when the lesson is published so the row closes, **Reopen** if it is retracted
- [ ] Nothing is generated from this list. `agent.js` writes drafts for a human to review and never reaches a
      learner, and a request only costs one document write — no AI spend
- [ ] `lessonRequests` and `lessonRequestQuota` are server-only in `firestore.rules`; the storefront writes them
      through `requestLesson` only. `functions/firestore-rules-contract.test.js` fails the build if that changes
- [ ] Optional, later: instant generation for paid learners. The estimator puts a full lesson at ~₹1.15 on
      `gemini-2.5-flash`, so cost is not the obstacle — review, delivery outside the public catalogue, and
      per-learner quotas are. Do not ship it before a demand list exists to prove what is worth generating

### 3f. One course, one name (catalogue data)

A course's identity on the shelf is its **`subject` string**, so two spellings of the same course become two
courses. Confirmed in the live catalogue: *Engineering Mathematics - I* (1 lesson) and *Engineering Mathematics - I
(Calculus & Linear Algebra)* (24 lessons) are both `CSE-BMAT101`, because `content/seed/cse-sem1-lessons.json`
carries 26 lessons with the short subject and **no `semester` field**, while `content/seed/cse-2026-lessons.json`
carries the full name and 24 of the 25 maths lessons.

- [ ] Before seeding, decide the canonical course name per code and use it everywhere
- [ ] That stray file is a delete-then-reseed job, not a code fix: the 26 lessons under the short name need removing
- [ ] The duplicate is visible to a learner as two rows and, in one of them, "1 lesson"
- [ ] `lessonSemester()` reads the semester from the module label when the field is missing, so those lessons still
      land under Semester 1 — the missing field is not what breaks the display, the subject spelling is

### 3g. Two students, one computer

The storefront runs on shared college-lab machines, so "the account" is not the same thing as "the browser".

- [ ] Sign in as student A, open a lesson, ask a doubt, switch the shelf to Placement Aptitude. Sign out.
- [ ] Sign in as **student B** — including via **Google**, which carries no profile at all. B must land on the neutral
      shelf (or their own programme once their profile arrives), never on A's, and must be asked for their own
      profile: `vriddhiProfileDone`, `vriddhiLastLesson`, `vriddhiDoubts`, `vriddhiProgramme` and
      `vriddhiBranchKey` are cleared when the account changes (`adoptAccount`). Language and auto-play are device
      preferences and deliberately survive
- [ ] A token refresh for the SAME account must change nothing — that is the other half of the rule, and it is tested

### 3h. Live keys are not live until the functions are rebuilt

Secrets are mounted into a function **when it is built**, not when they are saved. Setting the live pair and
seeing "these are not live keys" afterwards is not a bug: the running revision still carries the values it was
deployed with.

- [ ] Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` to the **live** values.
- [ ] **Redeploy the functions** — a deploy that reports every function as "skipped" changed nothing, so the new
      secret versions never reached the code.
- [ ] Open the console and press **Check now** in *Can this shop take money?*. It must read "Live keys, a secret,
      and a webhook secret: this shop can take real money." The card also prints when the running code started, so
      a key set after that time is visibly one deploy behind.
- [ ] The card lists what is *missing*, in the order it blocks a sale. Live keys without a webhook secret are
      **not** ready: without it a payment cannot be confirmed if the buyer closes the tab, so `readyForRealMoney`
      stays false on purpose.

### 3i. Leads — every account, not every form

The calling list used to depend on the signup form: Google sign-in never sends it, and a failed profile save was
swallowed, so a real student could exist in Firebase and be invisible in the console.

- [ ] Sign in with a **fresh Google account**. It must appear in *Leads* with a row, "no details yet" in the
      Profile column, and no invented phone number (`ensureMyLead` writes it from the verified token).
- [ ] Press **Import existing accounts** once on the live project: it reads Firebase Auth and writes the missing
      rows, keeping every profile already on file. It is bounded (200 new rows per press) and audited.
- [ ] Complete a profile from the banner: the same row fills in and the Profile column turns to "complete".

### 3j. Company prep

- [ ] Open `/companies.html`. Two tabs: **UG & PG** and **B.E. / B.Tech**. Each lists the companies
      that hire from it, with a difficulty chip and how many minutes of tests the pattern puts on a clock.
- [ ] Open a company (e.g. TCS NQT → B.E./B.Tech). The rounds show their minutes and the aptitude modules each
      one tests; clicking a module opens the shelf already filtered to that module, on the Placement Aptitude
      shelf, **even when the signed-in learner belongs to another programme**.
- [ ] The detail view names its sources with check dates and says whether the pattern is `official` or
      `reported`. If a company's page was updated in the last 90 days, the pack is current; if a drive has been
      announced since, update the JSON and regenerate.
- [ ] On the lesson shelf, switch to **Placement Aptitude**: the offer bar appears with the whole-shelf and
      single-subject prices from the console. Buying the whole shelf must open the purchase dialog scoped to
      `Placement Aptitude` with no branch field.

### 3k. Prices and names

- [ ] Rename a paid plan in *Prices in force*, save, and reload the storefront: the card, the purchase dialog and
      the Razorpay description all use the new name. The plan id never changes, so existing orders and passes keep
      working — the name is copy, the id is the contract.

### 4. Rehearsal
- [ ] Full dry run on the production URL with a test account: free → 3 lessons → paywall → code redemption → paid access
- [ ] Confirm the paywall appears on the **4th** lesson and not the 3rd
- [ ] Confirm re-opening an unlocked lesson does not consume a credit
- [ ] Confirm an expired plan grants nothing (set `validUntil` in the past on a test doc)
- [ ] Print the support email and the refund policy on the storefront footer
- [ ] Publish the privacy policy and terms (DPDP notice, grievance officer) — **not optional, see below**

---

## Legal minimum to sell

The pages are **written and linked**, and `python3 check_legal.py` currently
reports no placeholders. What remains is confirming that the details written in
them are your real, current business facts — and settling the GST question below.

- [x] **Privacy policy + terms** at `/privacy.html` and `/terms.html`, linked from
      both footers and the paywall. `firebase.json` publishes them.
- [x] **DPDP Act 2023 notice**: purpose, what is collected, retention per category,
      deletion route, grievance officer, under-18 parental consent, breach duty,
      and a plain statement that answers are never used to train anything.
- [x] **Refund policy**: full refund within 7 days if fewer than 5 lessons opened,
      plus automatic refunds for double charges and dead plans, plus the
      Consumer Protection Act 2019 carve-out.
- [x] **Placeholders filled.** `python3 check_legal.py` reports "complete and
      placeholder-free": business name, entity type, postal address,
      privacy/support/grievance emails, grievance officer and court city are all
      written. `deploy.sh` still refuses to deploy if a placeholder ever returns.
- [ ] **GST — owner decision, don't guess.** `terms.html` says prices "include
      GST". That is only true once you are registered and the ₹99/₹199/₹499/₹999
      prices actually carry a tax component; if you are not registered, remove
      the line before publishing. A false tax statement is a consumer-law
      problem, not a copywriting one.
- [ ] **Razorpay KYC** in the business name that appears on these pages. If the
      privacy notice names a different entity than the payment account, expect a
      settlement query later.

---

---

## Firestore cost budget

Firestore bills per document read and write. Every number below is asserted by
`functions/firestore-cost.test.js`, which runs the real callables against a
counting fake. A change that doubles a read count fails CI.

| Action | Reads | Writes |
|---|---|---|
| Open the storefront (course list) | **2** (summary + prices) | 0 |
| First search or purchase sheet in a session | 9 (summary + buckets) | 0 |
| Browse the catalogue (`listCatalog`) | 21 (one page + lookahead) | 0 |
| Open a lesson, first time | 2 | 1 |
| Re-watch a lesson you own | 2 | **0** |
| Read a practice set | 4 | 0 |
| Submit an attempt | 5 | 2 |
| Duplicate submission | — | **0** |
| Progress dashboard | ≤101 | 0 |
| Revision queue | 1 + one per due lesson | 0 |

Two design rules produced these numbers, and both were bugs before they were rules:

1. **Never read inside a loop.** The revision queue used to fetch a question bank
   for every lesson ever practised and then discard all but ten questions — 51
   reads per open for a learner with 50 lessons. Lesson progress now carries a
   `nextDueAt` field, so the queue queries only lessons with something due.
2. **Never write on a read path.** Re-opening an unlocked lesson writes nothing;
   the unlock is recorded once and reused for every re-watch. That is also what
   makes "re-watch is always free" cheap to honour.

**What to watch in production:** the revision queue is the only endpoint whose
cost scales with usage. If a support ticket says the app feels slow, check its
read count first.

---

## The 20-minute smoke test after deploy

Run these in order; each must pass before you tell anyone the URL.

1. Open `/` in a private window → hero animates, catalogue loads, no console errors.
2. Sign up with a fresh email → entitlement shows "3 of 3 free lessons".
3. Open a lesson → plays, narration works, note says "one of your three free lessons".
4. Open it again → **no** second credit consumed.
5. Open two more → paywall on the 4th.
6. Buy a Subject Pass with a Razorpay test card → the checkout handler confirms the signature and the plan shows active **immediately** (not after the webhook).
7. Replay the same webhook from the Razorpay dashboard → **plan is not extended twice**.
7b. Open a lesson → practice panel appears → answer all, submit → score and explanations render → open Revise → the missed question is queued for tomorrow.
8. Redeem a launch code on a second account → single use confirmed; second attempt is refused.
9. Sign out → catalogue still browsable anonymously; lesson tap asks for sign-in.
10. Throttle to 3G → first screen usable in under ~5 s.

---

## What is deliberately not in this slice

Being explicit so nobody assumes it exists:

- **No Razorpay account yet.** The code now creates the real Razorpay order server-side and verifies the checkout signature, but it needs three secrets set before it can: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Until they exist, `createPlanOrder` fails with an honest "payments are being switched on" message and access codes still work.
- **No server-rendered lesson pages.** The catalogue is client-fetched, so Google indexes the storefront but not individual lesson URLs. For SEO this matters in month 2, not launch week — the fix is a static page per lesson, not a rewrite.
- **No video.** Playback is the live canvas plus browser narration, which is honest and needs no render pipeline. Server TTS + MP4 is the month-2 upgrade.
- **Practice banks are not generated automatically.** The callables, grading, scheduling and UI all exist and are tested, but a bank has to be supplied per lesson through `generatePracticeBank`. Generate offline (or from the reviewed script), review, then upload in batches — the callable deliberately does not call a model, so nothing unreviewed reaches a learner.
- **Offline audio is not built**, and the Annual card no longer claims it.
- **The catalogue index has a ceiling, now twice as high.** Sixteen bucket documents capped at 900 KB each. Measured on the live shelf after the 2 Jan deploy: **7,169 published lessons, 4,645 KB of buckets, largest bucket 338 KB** (`lessons-12`, which carries a third of the traffic a uniform spread would) — so browsing breaks loudly at roughly **19,000 lessons** with today's spread, ~22,000 if the cards were evenly distributed. It was eight buckets / ~10,600 lessons until the retraction release bumped `INDEX_BUCKETS` to 16 and `INDEX_VERSION` to 4 (a live v3 index rebuilds itself on the next browse). Raise `INDEX_BUCKETS` again before the catalogue doubles.
- **The repository's seed files no longer reproduce production.** The 12 files in `content/seed/` build 5,324 lessons and 245 courses; the live index holds **7,169 lessons across 307 courses**, 62 more engineering courses than the seeds contain. Either production was seeded from a larger source, or lessons were published through the Studio. Nobody should run a destructive re-seed until that is settled — and if those 1,845 extra lessons came from generated candidates, they are on the shelf unreviewed.
- **The CSP is report-only.** `firebase.json` ships `Content-Security-Policy-Report-Only` and already lists `accounts.google.com`, `www.google.com` (App Check reCAPTCHA) and Razorpay, so it can be promoted to an enforcing header without breaking sign-in or checkout. Promote it only after a week of clean reports.
- **No version rollback.** A published lesson can be retracted — `unpublishLesson` moves it to `archived` (off the shelf, `getLesson` returns `not-found`, slug reserved, paid plans untouched) and `restoreLesson` puts it back on the same slug and `publishedAt`; both are owner-only, audited to `adminAudit` and exposed as the console's "Retract or restore a lesson" card. What is still missing is rolling *back* to a previous version of the content: the only way to replace a deck is to republish over it. Slugs are unique by construction (`planCatalogSlugs` in `b2c-logic.js`), so the "two lessons, one URL" bug is closed.
- **Nothing is bulk-published.** Production `prepCatalog` is empty until an owner runs `tools/seed-real-catalog.js` (or `publishLessonToCatalog`) on reviewed content. That is the expected state, not a bug — but it means the storefront must be checked with real content before launch, not just with the demo seed.

Two of these are safe to say out loud on the storefront and are already handled
in copy: no offline audio is claimed, and AI explainers are labelled as
AI-generated. Say the rest plainly if a learner asks — an honest "not yet" costs
a support reply, an inflated claim costs a refund.

---

## The number to check in week 2

Of the accounts created in the first week, how many opened a lesson in week 2?

- **Above 25%** — the hook works; put money into content volume.
- **10–25%** — the lessons are fine but the catalogue is too thin; publish more before spending anything on ads.
- **Below 10%** — the promise on the homepage is not what students need. Change the promise, not the price.

Do not run paid ads before this number exists. The free tier is your research instrument; the first thousand accounts are data, not revenue.
