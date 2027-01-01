# Clicking through Vriddhi Prep

## Seeing the lessons in your own browser

Two ways the storefront runs, and how to tell them apart:

| Mode | When | Tell-tale sign |
|---|---|---|
| **Demo** | The sandbox preview, or any URL with **`?preview=1`** | A **"Demo"** badge in the header; fake checkout; sample catalogue |
| **Live** | Every other host (production) | No badge; real Firebase auth; the real (possibly empty) catalogue |

Auto-detection only trusts local/sandbox hosts, so a real student can never
land in demo mode by accident. `?preview=1` is an explicit owner override —
use it to check content from any machine before publishing.

## Putting reviewed lessons on the live site

`content/seed/` holds the owner-approved Semester 1 lessons
(`cse-sem1-lessons.json`) plus five generated branch catalogs —
`{cse,ece,eee,me,cv}-2026-lessons.json` — built from the imported 2026 packs by
`node tools/build-catalog-seeds.js`. Together they cover all 5,205 subtopics
across CSE, ECE, EEE, MECH and CIVIL, 8 semesters each. For ECE, EEE, MECH and CIVIL,
semesters 3–7 core courses and labs are the detailed VTU 2022 content; semesters 1–2 and 8,
electives and projects are outline-only.

```powershell
# 1. Firebase console → Project settings → Service accounts →
#    "Generate new private key" → save the JSON anywhere OUTSIDE this repo.
# 2. Dry run everything (writes nothing, validates all 5,205 lessons):
node tools/seed-real-catalog.js --serviceAccount=C:\path\to\key.json --all
# 3. Publish a branch at a time after subject review:
node tools/seed-real-catalog.js --serviceAccount=C:\path\to\key.json --all --branch=CSE --write --approve-candidates
# 4. Publish the remaining branches (outline-only modules need explicit sign-off).
#    --retire-stale marks outline lessons that the detailed layer replaced as retired:
node tools/seed-real-catalog.js --serviceAccount=C:\path\to\key.json --all --write --approve-candidates --allow-outline-only --retire-stale
```

To publish only the original 26 owner-approved Semester 1 lessons, omit `--all`:

```powershell
node tools/seed-real-catalog.js --serviceAccount=C:\path\to\key.json --write
```

Useful filters for a staged rollout: `--semester=1`, `--limit=250`, and
`--seed=content/seed/cse-2026-lessons.json` (repeatable).

The tool validates every lesson through the same code as the server publish
path (`toCatalogEntry` + `normalizeQuestions`), then writes `prepCatalog/{id}`
and `practiceQuestions/{id}`. It is idempotent — each run bumps the version.
Generated lessons are `status: "candidate"` with `sourceQuality` set to
`detailed` or `outline-only`: `--write` refuses to publish candidates until
`--approve-candidates` is passed, and outline-only modules (whose imported
source has no verified formulas or worked values) require `--allow-outline-only`
as well. Never commit the key; if one leaks, delete it in the console.

## The local demo server

The shop is fully testable before anything is deployed and before Razorpay
approves the account. No Firebase project, no keys, no money.

```bash
python3 demo_server.py
# open http://localhost:8080
```

You will see a **Demo** badge in the header and a note saying payments are
simulated. That badge is the whole safety mechanism: it appears only when the
page is served from `localhost`, `127.0.0.1`, a `*.e2b.app` sandbox host, or a
`*.local` name. On `vriddhi-studio.web.app` it never renders, and the shop uses
real Firebase callables. `test_prep.js` asserts both directions.

---

## What is real and what is fake

The demo exists so you can judge the product, not to mock it. As much as possible
is the real thing.

| Real | Fake |
|---|---|
| The catalogue, seven-scene lessons, practice banks and revision schedule | Firebase Authentication (in-memory, any email/password) |
| **Every access rule** — `resolveAccount`, `decideLessonAccess`, `applyConsumption` from `b2c-logic.js` | Razorpay (the checkout panel simulates success) |
| **Every grading rule** — `gradeAttempt`, `mergeAttemptIntoState`, `buildReviewQueue` from `practice-logic.js` | Access codes (disabled in demo) |
| The callable contract: same names, same request and response shapes | Firestore (an in-memory dict instead of a database) |

The rules are not reimplemented in Python. `demo_server.py` shells out to Node and
calls the same `b2c-logic.js` and `practice-logic.js` the deployed functions use,
so the demo cannot drift from production the way a hand-written mock would.

---

## The five-minute walkthrough

Sign up with any email and any password of six characters or more.

1. **Look at the shop.** Four lessons across B.Com, B.Sc and BBA, with prices.
   The free plan reads "First 3 lessons every month".
2. **Open a lesson.** Pick *Price elasticity of demand*. Seven scenes, next/back,
   narration via the speaker button. Notice the credit counter go to 1 of 3.
3. **Re-open the same lesson.** It opens, and the counter stays at 1. This is the
   "re-watch is always free" promise, and it is enforced in a transaction.
4. **Open two more lessons.** Counter reaches 3 of 3.
5. **Try a fourth.** You get the paywall, with the real prices. This is the moment
   that decides whether the product converts — look at it critically.
6. **Practise.** Open any unlocked lesson, tap *Practise*, answer five questions.
   Wrong answers come back with explanations. Your score and mastery show.
7. **Buy a Subject Pass.** ₹199. The sandbox panel shows the order and amount; the
   *Simulate successful payment* button runs the same confirmation endpoint a real
   payment would. Your plan becomes Subject Pass for 45 days.
8. **Confirm the scope.** The Microeconomics lesson still opens. A Physics lesson
   is refused with `out_of_scope` — not silently downgraded to a free credit.
9. **Check the revision badge.** Nothing is due today, because a wrong answer
   returns tomorrow and a right answer returns in one day. That is the schedule
   working, not a bug.
10. **Sign out.** Browse the catalogue as an anonymous visitor. The shop is public;
    the lessons are not.

Reset everything at any time: `curl -X POST localhost:8080/api/demo/reset`.

---

## Verifying the funnel automatically

```bash
python3 test_demo_funnel.py --spawn
```

53 assertions covering the commercial promises a paying student would notice:
the free allowance, free re-watching, the paywall naming a real price, a plan
opening only its own subject, a replayed payment not extending the plan twice,
answers never leaving the server before submission, and one learner never being
able to confirm another learner's order.

This runs in CI on every push, and `deploy.sh` blocks a deploy if it fails.

---

## What to look at in a lesson

The canvas is the product, so judge it as a diagram and not as decoration. Each
scene draws the subject's own numbers — a wrong or generic picture is a defect,
not a style choice.

- **Microeconomics → Price elasticity.** Supply and demand with the shift drawn
  dashed; then a bar chart of |Ed| for salt, coffee and brand water, because the
  comparison *is* the idea.
- **Financial Accounting → Depreciation.** Two curves on one chart: the straight
  line falling evenly, the written-down value flattening. If they were both
  straight, the lesson would be teaching the opposite of its title.
- **Physics → Ohm's law.** A closed circuit with a battery gap, a resistor zigzag,
  and current dots that speed up as V/R rises.
- **Management → Cash cycle.** The collect/pay ring with the days gap in the
  middle, then the three components as bars.

A scene with nothing diagrammatic to show hides the canvas and lets the copy take
the full stage, so you will see some scenes without a drawing. That is deliberate:
an empty circle is worse than no circle.

`node tools/preview-visuals.js` renders every diagram type to `preview/*.png` if
you want to look at them without a browser. `docs/VISUALS.md` explains how to
choose one for a new lesson.

## What the demo cannot tell you

Be honest with yourself about the gaps, or launch day will find them for you:

- **Razorpay is not exercised.** No order is created at the gateway, no signature
  is verified, no webhook arrives. Before launch, deploy with `rzp_test_` keys and
  pay with `4111 1111 1111 1111`.
- **Firestore is not exercised.** Indexes, rules and read costs are only real
  against the database. `functions/firestore-cost.test.js` covers the cost shape,
  not the index deployment.
- **Narration is the browser's own voice**, not a recorded or server-synthesised
  track. It sounds different on every device, and iOS requires a tap to start.
- **Nothing persists.** Restart the server and every account is gone.

---

## Adding lessons to the demo

The seed lives in `demo_server.py` as `SEED`. Each entry needs an id, program,
subject, semester, topic, seven scenes, and a practice bank of at least three
questions. If you add a lesson, add it to `SEED` and re-run the funnel test — it
asserts every seeded lesson renders and grades.

Do not add lesson content to the demo that you would not publish. Two people will
see this before launch: you, and whoever you show it to.
