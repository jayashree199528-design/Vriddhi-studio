# Vriddhi Lesson Studio

Vriddhi Lesson Studio has two staff surfaces and one student surface, all in this repository and all on the `vriddhi-studio` Firebase project:

- **Content Studio** (`studio.html`) — curriculum catalogue: levels, programmes, specialisations, institutions, curriculum versions, terms, courses, modules, topics and subtopics, with draft/publish versioning and an audit trail.
- **Lesson builder** (`index.html`) — turns prepared notes into a seven-scene lesson, then routes it through internal authoring and review.
- **Vriddhi Lesson Studio** (`prep.html`) — the B2C storefront and player: free tier, subject/semester/annual plans, practice, revision, campus access codes, and "ask for this lesson" when a search finds nothing.

Published content is a copy, not a status flag on a draft: a curriculum is compiled into an immutable snapshot, and a lesson becomes a catalogue entry. Nothing is published from a browser. Gemini may simplify explanations and propose a storyboard; the browser draws animation from safe, built-in vector scenes.

## Run locally

Requirements: Python 3.10+ and internet access for Firebase Web SDK scripts.

```powershell
py server.py
```

Open http://127.0.0.1:8000. The app requires Firebase email/password sign-in and an internal role. New team drafts are stored in the shared `internalLessons` collection; the older `/users/{uid}/lessons` path remains available for private legacy drafts. The local `data/lessons.sqlite3` API remains for backend tests and is not used by the browser lesson workspace.

The shared review queue needs the Firebase callable functions and Firestore rules deployed. Gemini generation additionally needs its server-side secret. Hosting preview-channel deployment alone does not deploy callable functions; without them, the editor can still show older private drafts but cannot create or review shared ones.

## Firebase setup in this project

- Firebase project ID: `vriddhi-studio`.
- Firebase Web config: `firebase-config.js`. This is public client config, not a service-account credential. Firebase Auth and Firestore rules enforce access.
- Email/Password sign-in is enabled. There is no public registration form; create approved accounts through Firebase Authentication.
- Firestore database uses Production mode in `asia-south1`.
- `firestore.rules` gives shared-draft read access only to authenticated users with an admin-created `/allowedUsers/{uid}` role of `author`, `reviewer`, or `owner`. Browser writes to `/internalLessons/{lessonId}` are denied; callable functions perform all draft and workflow writes.
- Curriculum collections (`curricula`, `catalogTaxonomy`) have no client read or write path at all; the Studio reads them through callables. Compiled `catalogSnapshots` are readable only when `status == 'published'` **and** `visibility == 'public'`. `catalogAudit` is readable by owners only.
- An owner cannot approve their own lesson draft, so publishing a lesson needs a second internal reviewer account. Curriculum publishing is owner-only and does not depend on lesson review.
- Older private drafts under `/users/{uid}/lessons/{lessonId}` remain readable and writable only by that signed-in UID after allow-list approval.
- Firebase Functions uses the Node.js 22 runtime in `asia-south1`. Every callable verifies the signed-in user and the role stored in the private allow-list.

### Add an internal team member

1. In Firebase Console → Authentication → Users, create the internal user's email/password account.
2. Copy that user's UID.
3. In Firestore, create `allowedUsers/{uid}` with exactly one of these roles: `author`, `reviewer`, or `owner`.
   - `author`: create/edit owned drafts and submit them for review.
   - `reviewer`: read shared drafts and approve or request changes on another author's submission.
   - `owner`: author and review other people's drafts; self-review is still blocked.
4. Deploy `firestore.rules` before enabling the shared queue.

Never commit a service-account JSON key or provider API key. The Web SDK config is intended to be in the browser; a private key is not. For GitHub deploys, use a narrowly scoped secret or preferably Workload Identity Federation.

## Owner console and account page

Two pages sit either side of the Studio:

| Page | Who | What it does |
|---|---|---|
| `/admin.html` | `owner` only | Staff roles, campus codes, recent orders, revenue, payment readiness, prices in force |
| `/account.html` | any learner | Their plan, practice progress, code redemption |

Both are server-gated, not client-gated. `admin.html` calls `adminOverview`; a non-owner gets `permission-denied` and the page says so. `account.html` calls `getMyEntitlement` and `getMyProgress`, which only ever return the caller's own data.

The owner console is deliberately not a content tool — curation stays in the Studio and the storefront stays the shopping surface. What it adds is the work that previously needed the Firebase console:

- **Staff access**: paste a UID, pick `owner` / `author` / `reviewer` / `none`. Every change is written to `adminAudit`. The last owner cannot be demoted or removed — a workspace with no owner has no way back in.
- **Campus codes**: issue 1–50 at a time for a programme, subject or semester, then copy them one per line. Codes are stored as hashes, so the list is an audit trail and cannot reprint a batch.
- **Orders**: the ten most recent, with amounts and status. Revenue is **not** summed; the page says so rather than implying a report it never ran.
- **Prices in force**: read-only, straight from `b2c-logic.js`, so the page and the charge cannot drift.
- **Company prep, two sections, one shelf**: `companies.html` lists 15 companies with their latest test pattern, eligibility and application route, split into UG/PG and B.E./B.Tech. The aptitude lessons are shared between both; only the difficulty of each round changes. The pack is `content/external/company-patterns-2026.json`, generated into `company-prep-2026.js` (see `docs/COMPANY-PREP.md`).
- **Prices are copy, orders are contracts**: the owner edits a paid plan's name, price and duration in the console. The name is only what a student reads; the plan id and scope never move, so a rename cannot disturb an order already paid.
- **Every account is a lead**: the calling list is written from the verified token the first time an account signs in (`ensureMyLead`), not only from the signup form — Google sign-in never sends that form. **Import existing accounts** backfills the accounts already in Firebase.
- **One shelf per person, not per browser**: college lab machines are shared, so the account on the page owns the shelf. When the account changes, the previous student's programme, semester, last lesson and doubt history are dropped before the new profile arrives — a brand-new Google account used to inherit whatever shelf the last person had clicked.
- **What students asked for**: when a learner searches and the catalogue has nothing, the storefront offers to ask rather than apologising. Requests are deduped by topic and programme, counted once per student, capped at five a day per account, and listed here most-asked first with a *Mark added* button. Nothing is generated: writing a lesson still needs a reviewed draft, so this is the content roadmap in the order students actually want it.
- **Revenue and payment readiness**: three tiles — net for the last 30 days, net all time, and what has been refunded — summed by Firestore aggregation over every paid order, so the numbers are the database's, not the page's. Beside them, "Can this shop take money?" reports the key mode, whether the webhook secret is set, and whether Razorpay answers for those keys: test keys in production look exactly like a working shop until the first learner taps Pay.
- **Refund an order**: records the refund, takes back the access that order paid for, writes `adminAudit`, and reports any pass it left alone because a second order also paid for it. It does **not** move money — that stays in the Razorpay dashboard, where the refund is authenticated.
- **Retract or restore a lesson**: take a published lesson off the shelf (`unpublishLesson` → `archived`) or put it back (`restoreLesson`). A retracted lesson disappears from browse and `getLesson` returns `not-found`, but its slug stays reserved, its `publishedAt` is kept and **nobody's paid plan changes** — retraction is a content action, not a refund. Both directions are owner-only, idempotent and written to `adminAudit` with an optional reason.

Counting uses Firestore aggregation (`count()`), which bills about one read per 1,000 documents, and every list has a limit. A dashboard that "shows everything" is an invoice with a login form.

## Content Studio and the curriculum model

The catalogue is curriculum-driven, one product rather than one app per degree:

```
level → programme/degree → specialisation → institution → curriculum version
      → term (semester / trimester / annual) → course → module → topic → subtopic
      → lesson → question
```

- **Editable data:** `curricula/{id}` plus `terms` and `courses` subcollections. Modules, topics and subtopics are embedded in the course document because they are always read together; a separate collection would turn one Studio screen into an N+1 query.
- **Shared taxonomy:** `catalogTaxonomy/current` holds levels, programmes, specialisations and institutions in one small document. Programmes carry `aliases` so a legacy free-text value such as `B.E. / B.Tech` keeps resolving after a rename.
- **Published data:** `catalogSnapshots/structure__{curriculumId}` (one compiled outline) and `catalogSnapshots/taxonomy` (one compiled taxonomy). These are the only public curriculum documents, and only when the curriculum was published with `visibility: "public"`. Internal outlines stay behind a callable.
- **Audit:** every save and publish appends to `catalogAudit/{eventId}`.
- **Versioning:** a published curriculum is immutable. A correction is a new version id (`…-v1` → `…-v2`), so a lesson or purchase that points at a version keeps its meaning.
- **Honesty rule:** a syllabus may only be called verified when a reviewer, a date and a source are recorded. The validator rejects a `verified: true` without them, and the published snapshot carries the real coverage claim ("… not fully checked: 0 of 40 courses verified").

### B.E. / B.Tech CSE seed, semesters 1–8

`content/btech-cse-model-2024.json` is a repository-authored **model** curriculum, not a reproduction of any university scheme. It covers all eight semesters: 40 courses, 162 modules, 486 topics, 1458 subtopics, course outcomes per course and programme outcomes, and every course is explicitly marked unverified.

The shape follows common Indian B.E./B.Tech CSE schemes — mathematics and sciences in the first year, data structures, digital logic, computer organisation and databases in the middle, and networks, compilers, AI/ML and a project at the end — but the ordering and credits are a model, not a claim about any institution. Seat a real scheme by copying the JSON, adjusting it and importing it under a new curriculum id.

A syllabus is not a lesson. `tools/lesson-backlog.js` lists every topic that has no lesson yet (486 of them), and `content/lessons/` holds the storyboards that exist. One is written end to end as the reference: `content/lessons/cs301-hashing.storyboard.json` (CS301, Hashing, with a worked example and both collision policies). See `docs/LESSONS.md` for the seven-scene format, the review gate, and what "animations and video" honestly means here.

Validate it with the same logic the callables use:

```powershell
node tools/validate-curriculum.js
```

Open `studio.html` from a local server (for example `python3 demo_server.py`, then `http://localhost:8080/studio.html`). On a local or sandbox host the Studio runs in **preview mode**: it renders the seed read-only and says so. Saving and publishing need the deployed Studio callables and an internal role.

### Content Studio callables

| Callable | Role | Purpose |
|---|---|---|
| `getStudioBootstrap` | author, reviewer, owner | Role, bounded curriculum list (20), taxonomy and last published taxonomy |
| `getCurriculum` | internal | One curriculum's full editable structure |
| `saveCurriculum` | owner | Validate and save draft curriculum + terms + courses + taxonomy, with `expectedRevision` concurrency |
| `publishCurriculum` | owner | Compile the outline and taxonomy snapshots and append an audit event, transactionally |
| `getPublishedCurriculum` | internal, or anyone when public | The compiled outline |

Reads and writes are budgeted in `functions/studio.test.js`; a regression fails CI the same way a logic bug does.

## Internal authoring and review

1. An `author` or `owner` enters the course context and prepared source notes, then chooses **Arrange into lesson slides**. `createInternalLesson` stores a shared draft in `/internalLessons/{lessonId}`.
2. The author may check the consent box and choose **Create animated explanation**. The authenticated callable sends the bounded course context and notes to Gemini; consent is required for every generation.
3. Gemini returns plain-language explanations, narration, visual labels and review notes in the fixed sequence: title, core idea, steps, formula/key terms, worked example, memory cue and recap. The author can edit the script and scenes before submitting.
4. The author submits the draft for review. A different `reviewer` or `owner` may approve it internally or request changes with a note. The author cannot approve their own work. All role and status checks are enforced by callable functions, not just by hidden UI controls.
5. Internal approval does **not** publish the lesson to customers. The B2C viewer and integration with the central Prep Studio catalogue are intentionally deferred. Team members can play the animated scenes with browser speech or download a captioned WebM.

The browser renders labels through built-in canvas vector scenes. No model-generated HTML, SVG, CSS, or executable code is run. AI may add general explanatory context or an illustrative example when notes are sparse, but must not invent citations, statistics, precise formulas or unsupported course-specific facts. Review every explanation, formula and example against the source. The WebM currently includes animation and captions; browser speech is preview-only and is not embedded in the downloaded file.

The notes are sent to Google Gemini only when an author checks the consent box and starts generation. Do not include student-identifiable or institution-sensitive information unless the institution has approved that data handling. The backend limits one source to 24,000 characters and caps concurrent instances to help control use.

### Configure the Gemini secret

Install Firebase CLI, authenticate on the machine that will deploy, and set the key through Firebase Secret Manager. The CLI prompts locally for the value; **do not put the key in this repository, a browser file, or chat**.

```powershell
firebase functions:secrets:set GEMINI_API_KEY --project vriddhi-studio
```

The default model is `gemini-2.5-flash`. Provider integration is isolated in `functions/providers/gemini.js` so a different provider can be added later without putting its key in the frontend. Firebase Functions deployment may require the Firebase project to use the Blaze billing plan.

After reviewing and merging the code, deploy the callable workflow, rules and frontend from this folder:

```powershell
firebase deploy --only functions,firestore:rules,hosting --project vriddhi-studio
```

The callables use Firebase's callable CORS handling by default. A Hosting-only deployment does not create the function endpoint; if the browser shows a CORS preflight failure, first verify that the `vriddhi-studio` Functions were deployed in `asia-south1`. No production Hosting, Functions or Firestore Rules deployment is performed as part of this code change.

## Existing lesson and playback behavior

- Program, branch/specialization, subject, module, topic, and a six-step guided source workflow: topic brief, explanation, formulas/key terms, worked examples, tricks/shortcuts, and how-to-solve steps.
- Fixed seven-scene teaching sequence; the AI storyboard enriches those scenes rather than changing their order.
- Existing private drafts are routed into the closest matching steps when opened and saved back as labeled source text. The authoring flow shows a 24,000-character source meter; existing drafts autosave after a short idle pause to avoid repeated writes while typing, and a new lesson is sent to Firebase when the author creates it from the final step.
- Optional source labels remain supported: `TOPIC BRIEF:`, `CONCEPT:`, `EXPLANATION:`, `STEPS:`, `FORMULA / KEY TERMS:`, `WORKED EXAMPLE:`, and `TRICK / SHORTCUT:`.
- Continuous browser speech; each scene advances after narration ends, plus a configurable 0/2/4/6-second pause (2 seconds by default). If speech is unavailable, timing is estimated from narration length.
- Pause, resume, stop, manual next/previous, single-scene narration, and speech cleanup when closing or signing out.
- Auto/Female/Male browser voice preference where a matching English voice is available.
- Campus, Notebook, and Midnight slide themes; Gentle rise, Fade, Slide in, and None transitions; reduced-motion preferences are respected.
- Internal-only Firebase email/password authentication and role-gated shared drafts; legacy private drafts remain user-scoped. The student storefront is separate: see **Vriddhi Lesson Studio** below.

## Vriddhi Lesson Studio (student storefront)

`prep.html` and `prep.js` are the student-facing storefront. Students browse the catalogue, open free lessons, and buy access.

- **Browse:** `getCatalogIndex` returns the course list with its semester histograms, one free lesson per programme, the three newest free cards and the published course codes — from the index summary alone, so a cold load is ~51 KB and two document reads. `getCatalogLessons` returns every lesson card (3.3 MB on the current shelf) and is fetched the first time a learner searches or opens the purchase sheet, never on page load. Both are cached on each function instance for five minutes, and in the browser for ten.
- **Lessons:** `getLesson` returns a lesson's full deck only after an entitlement check. Lesson lists load when a course is opened.
- **Sign-in:** email/password and Google (`signInWithPopup` in `prep.js`). Google sign-in needs the provider enabled in Firebase Auth and `accounts.google.com` allowed by the Hosting CSP (see `firebase.json`).
- **Plans:** Subject Pass, Semester and Annual. Prices come from `functions/b2c-logic.js`, and owners can change them with `setPlanOverrides`. The browser never sets a price.
- **Payments:** Razorpay orders are created on the server, and `confirmCheckoutPayment` plus the signed webhook activate the plan. Both verify the signature against the Razorpay order id **stored on the Firestore order**, and `activateOrder` refuses a payment whose `order_id` is not that order, so one paid order cannot activate another unpaid order of the same price (`functions/checkout-signature.test.js`). Without `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` set as function secrets, purchases show a "Payments are being switched on" message.
- **Access codes:** owners issue campus codes with `createAccessCodes`. Codes are stored hashed.
- **Cost:** `functions/firestore-cost.test.js` asserts per-endpoint read and write budgets. Run it before adding any Firestore read to a browse or learner path.

### Student AI, on top of the verified shelf

Three callables sit in front of the catalogue and never write to it:

| Callable | What the learner gets | Guardrail that makes it affordable |
|---|---|---|
| `reexplainScene` (`functions/explain.js`) | One scene of an approved lesson re-explained simpler/deeper/in exam view | Facts come from the stored lesson, not the prompt; result cached by content hash |
| `solveDoubt` (`functions/explain.js`) | A three-scene mini-lesson for any typed question, labelled in the UI as AI-generated | Per-UID daily cap, junk detection, shared USD budget |
| `translateLesson` (`functions/translate.js`) | The whole deck in Kannada, Hindi, Tamil, Telugu or Malayalam | Cached per lesson + language by source hash, so one learner pays and everyone after is free |

All three share one `agentBudget` USD ceiling with the internal authoring agent, the same four-provider fallback chain (Gemini → Groq → DeepSeek → OpenAI) and per-UID daily caps. If every provider is unavailable they return an honest "unavailable" rather than a worse answer. Labelling is deliberate: `solveDoubt` is AI-generated and says so; the catalogue is human-checked.

They are also the endpoints App Check protects first. `functions/app-check.js` holds the single `ENFORCE_APP_CHECK` flag; every browse and AI callable reads it, and learner, owner and payment callables are deliberately left ungated so a lost App Check token can never block a paying learner. Flip it only after registering a reCAPTCHA Enterprise site key and setting `window.APP_CHECK_SITE_KEY` in `firebase-config.js`.

### One URL per lesson

A slug is built from programme + subject + the **module-level** topic, so every sibling subtopic of a module produces the same base slug — 5,324 seeded lessons would share 3,772 slugs, and `getLessonPreview` resolves a slug to one arbitrary document, so the signed-out teaser could play a different lesson than the card. The rule is now: inside a group sharing a base slug, the lowest lesson id keeps the bare slug and every other lesson gets a stable `-<6 hex of sha1(lesson id)>` suffix (`planCatalogSlugs` / `allocateCatalogSlug` in `functions/b2c-logic.js`). It is deterministic, so the seed tool, `publishLessonToCatalog` and the repair script cannot disagree, and a published URL never moves. A shelf seeded before this rule ran is repaired once with `node tools/repair-catalog-slugs.js --serviceAccount=… [--write]`.

### Getting lessons onto the shelf

Content lands as seed files (`content/seed/*.json`, 5,324 lessons) and is published to `prepCatalog` by the owner-only `publishLessonToCatalog` callable — via `tools/seed-real-catalog.js`, not from any browser button. A seed lesson is `candidate` until reviewed; `outline-only` lessons say on the card that a subject reviewer must supply the verified formulas first. Nothing is published automatically, which is why an empty production catalogue is the expected, honest state until someone reviews content.

Deploy the storefront with functions and hosting together:

```powershell
firebase deploy --only functions --project vriddhi-studio
firebase deploy --only hosting --project vriddhi-studio
```

## Tests

```powershell
python -m unittest discover -v
python -m py_compile server.py test_server.py
node --check app.js
node test_app.js
node test_prep.js
node tools/validate-curriculum.js
node --check studio.js
node test_studio.js
node test_lessons.js
node --check admin.js && node --check account.js
node test_portal.js
npm ci --prefix functions
npm --prefix functions test
npm --prefix functions run check
python test_demo_funnel.py --spawn
python check_legal.py
```

`functions/firestore-cost.test.js` is part of `npm --prefix functions test`. It fails the build if a Firestore read or write budget is exceeded.

The backend tests mock Gemini responses and do not require a real API key or make external model calls.

## GitHub PR and CI

`.github/workflows/ci.yml` runs on pushes to `main` and pull requests targeting `main`. It covers the Python tests, every browser suite (playback, storefront, Content Studio, owner console, lesson pipeline, catalogue seeds), the Functions tests and dependency audit, the Firestore read and write budgets, and the demo funnel. The legal check reports placeholders as a warning; `deploy.sh` is the hard gate. `.github/pull_request_template.md` is included.
