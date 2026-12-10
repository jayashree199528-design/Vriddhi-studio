# Launch Runbook — Vriddhi Prep B2C, 1 January 2027

**Owner:** you · **Dry-run date:** 27 Dec 2026 · **Go/no-go:** 29 Dec 2026

This is the operational checklist, not the strategy. If a step is not done, the storefront can still be *deployed* — it will show an empty catalogue and explain why, which is the honest failure. It must never show a broken paywall.

---

## What has been built (this branch)

| Piece | Where | State |
|---|---|---|
| Plan, entitlement and access rules | `functions/b2c-logic.js` | Done · **52 tests pass** |
| Catalogue, purchase, code-redemption callables | `functions/b2c.js` | Done |
| Callable wiring | `functions/index.js` | Done |
| Firestore security rules for B2C | `firestore.rules` | Done |
| Storefront (public, anonymous) | `prep.html` + `prep.js` | Done · **12 tests pass** |
| Practice, grading and spaced revision | `functions/practice-logic.js`, `b2c.js` | Done · 31 tests |
| Razorpay order creation + checkout confirmation | `functions/b2c.js` | Done |
| Storefront served at `/` | `firebase.json` rewrite | Done |
| CI gates | `.github/workflows/ci.yml` | Done |

Total: **111 automated tests** covering the paid-access boundary, grading, and the storefront.

Two bugs were caught by the new module-load test that `node --check` cannot see, and both would have broken the deploy:

1. The Razorpay secrets were declared *below* the callable that referenced them, so `require()` threw a temporal-dead-zone `ReferenceError`.
2. `module.exports = {...}` at the bottom of `b2c.js` **replaced** the `exports.<name>` assignments, silently dropping all 16 callables from the bundle while the file still parsed cleanly.

### The three rules the module enforces

1. **The server decides the plan.** A client may read its entitlement, never write it. `entitlements/{uid}` is write-denied in rules.
2. **A plan requires evidence.** A verified Razorpay signature, or a single-use owner-issued access code. There is no "grant myself a plan" callable.
3. **The deck is not public data.** `prepCatalog` holds metadata and teaser scenes; the full seven-scene deck is returned only by `getLesson` after an access check.

---

## Day-by-day to 1 January

### Week of 15 Dec — infrastructure
- [ ] Deploy rules: `firebase deploy --only firestore:rules --project vriddhi-studio`
- [ ] Deploy functions: `firebase deploy --only functions --project vriddhi-studio`
- [ ] Create the composite indexes the catalogue needs (Firebase prints a link on first query):
      `prepCatalog(status ASC, publishedAt DESC)`, and `prepCatalog(status, program, publishedAt)`, `prepCatalog(status, subject, publishedAt)`, plus `prepCatalog(slug ASC)`
- [ ] Enable **App Check** (reCAPTCHA Enterprise, web) and enforce it on Functions
- [ ] Turn on **email/password** sign-in in Auth; set the password-reset email template with a Vriddhi subject line
- [ ] Set a Functions budget alert at ₹1,000 and a hard cap on `maxInstances` (already 10 for B2C callables)

### Week of 22 Dec — money
- [ ] Create a Razorpay account, complete KYC (**start now — this is the long pole, 3–7 working days**)
- [ ] Create the three plans as Razorpay **Orders** (amounts come from `createPlanOrder`, so no Razorpay "Plan" objects are needed for a one-time purchase)
- [ ] Store the key id client-side in `firebase-config.js` as `window.RAZORPAY_KEY_ID` (public, like the Firebase config)
- [ ] `firebase functions:secrets:set RAZORPAY_KEY_ID` and `firebase functions:secrets:set RAZORPAY_KEY_SECRET` (server-side order creation and checkout verification)
- [ ] `firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET`
- [ ] Register the webhook URL in Razorpay: `https://asia-south1-vriddhi-studio.cloudfunctions.net/razorpayWebhook`, events `payment.captured` and `order.paid`
- [ ] Test the webhook with Razorpay's test keys and the "resend" button; confirm the order flips to `paid` once and only once

### Week of 29 Dec — content
- [ ] Publish at least **50 lessons**; 200 is the honest target for a shelf worth browsing
- [ ] Per subject, check coverage with `getCatalogCoverage` — a subject with 2 lessons and a ₹99 pass is a refund waiting to happen
- [ ] Populate practice banks for at least the 20 most-viewed lessons (`generatePracticeBank` with a reviewed question array — 5 questions each is enough to start)
- [ ] Generate **500 access codes** (`createAccessCodes`, batch `launch`) for campus ambassadors; store the printed list somewhere safe, they cannot be recovered
- [ ] Verify every published lesson plays end to end on a real phone, on 4G, in Chrome and Safari

### 30–31 Dec — rehearsal
- [ ] Full dry run on the production URL with a test account: free → 3 lessons → paywall → code redemption → paid access
- [ ] Confirm the paywall appears on the **4th** lesson and not the 3rd
- [ ] Confirm re-opening an unlocked lesson does not consume a credit
- [ ] Confirm an expired plan grants nothing (set `validUntil` in the past on a test doc)
- [ ] Print the support email and the refund policy on the storefront footer
- [ ] Publish the privacy policy and terms (DPDP notice, grievance officer) — **not optional, see below**

---

## Legal minimum to sell on 1 Jan

These are launch blockers, not follow-ups:

- [ ] **Privacy policy + terms** pages, linked in the footer. The storefront footer currently links a support address; add `/privacy.html` and `/terms.html` before taking money.
- [ ] **DPDP Act 2023 notice**: purpose, data collected (email, plan, lesson opens), retention, deletion route, grievance officer name and contact. Under-18 users need verifiable parental consent, or an explicit 18+ declaration at signup — pick one and write it down.
- [ ] **Refund policy.** One sentence, clearly stated: e.g. "full refund within 7 days if you have opened fewer than 5 lessons". Indian consumers expect this and it prevents chargebacks.
- [ ] **GST**: if turnover crosses the threshold, prices must carry tax. The storefront says "prices include taxes" — make that true, or remove the line.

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

That last point is the one to fix today: the copy is written for the product you are about to have, and copy is cheaper to change than a refund.

---

## The number to check on 8 January

Of the accounts created in the first week, how many opened a lesson in week 2?

- **Above 25%** — the hook works; put money into content volume.
- **10–25%** — the lessons are fine but the catalogue is too thin; publish more before spending anything on ads.
- **Below 10%** — the promise on the homepage is not what students need. Change the promise, not the price.

Do not run paid ads before this number exists. The free tier is your research instrument; the first thousand accounts are data, not revenue.
