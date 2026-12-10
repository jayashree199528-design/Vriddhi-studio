# Integrating Vriddhi Studio with Vriddhi University & Vriddhi Engineering

**Date:** 2026-12-10 · Companion to `AUDIT-2026-12-10.md` and `B2C-GO-TO-MARKET.md`

This document answers three questions with evidence from the actual sibling repositories, not from assumptions:

1. What is the fastest path to a paying B2C customer?
2. Can generated output be cached and reused across learners?
3. Can Studio's animated content serve the other two Vriddhi products?

---

## 0. What I actually found in the sibling projects

I inspected the sibling repositories before writing this. One assumption you may be carrying is wrong.

| Claim | Reality |
|---|---|
| "Vriddhi Engineering is a course/content repo" | **It is the full academic platform** — React 18 + TS + Vite + MUI, Firebase `vriddhi-engineering`, `asia-south1`, multi-college, role-based (superadmin / admin / principal / hod / mentor / faculty / student / parent), attendance, tests, question banks, AI paper generation, fees, timetable, scheme packs, guest-faculty billing. ~32 MB, active Dec 2026. |
| "There are two projects: university and engineering" | There are **two repos, and they are the same product at different maturity levels.** `smanoj1813-collab/Vriddhi` (79 MB, Nov 2026) and `smanoj1813-collab/Vriddhi-engineering` (32 MB, Dec 2026) have **identical README titles** ("Vriddhi — Academic Management System for Colleges") and near-identical `functions/src/routes/prep.ts` (80,794 vs 81,769 bytes). They are diverging forks, not two products. **I could not find a separate "Vriddhi University" repository** — it is either one of these two, private, or not on GitHub. Please confirm which. |
| "Studio needs to build a catalogue" | **The catalogue already exists.** `functions/src/routes/prep.ts` is explicitly a *"PrepInsta-style Prep-Content API for UG/PG academic and placement catalogues"* with `prep_subjects/{subjectId}/topics/{topicId}`, `universalQuestions`, `prep_progress/{uid}`, `/content/draft`, `/content/publish`, `/seed-all`, `/papers`, and a **B2C learner role** (`POST /auth/init` sets a student role claim for a B2C learner). |
| "Caching would need building" | **It is already built and well designed.** `functions/src/ai/contentEngine.ts` is a content-addressed Firestore cache with model + prompt-version in the key, a 180-day TTL for syllabus content, hit/miss counters, and an explicit written rule that the key may never contain a student id. There are even prompt-version constants for a `prepDraft` (note: it exists but the prep route currently calls Gemini directly). |
| "Video has nowhere to go" | **It does.** `MaterialType` in `src/api/materialApi.ts` already includes `'video'`, and `StudentMaterials` renders a materials list with download/open actions backed by Cloud Storage (`colleges/{collegeId}/materials/`). |

**The strategic consequence is large and it changes the plan from the last document.** You do not need to build a B2C catalogue, a learner progress store, a question pool, entitlements scaffolding, or a content cache. They are built, in TypeScript, tested, and deployed on `vriddhi-engineering`. Studio's job is not to become a B2C product — it is to be the **explainer factory that feeds the B2C product that already exists.**

---

## 1. Fastest path to a paying B2C customer

Ordered by "time to first rupee", using what is already built.

### Step 1 — Close the security gaps (day 1–2)
`publicLessons` does not need building for B2C; the prep catalogue serves published content. But Studio's own holes still matter because it will hold the *source* of that content: App Check, per-UID quotas, the four headers I already added, and — still outstanding — a strict CSP once the inline handlers are removed.

### Step 2 — Ship one reviewed explainer into the existing catalogue (week 1)
Do not wait for a Studio rewrite. Take **ten** lessons through the existing internal review flow, then convert each deck to a prep topic and a `slides.json` bank with the adapter below, and publish through the existing `/content/publish` route. You now have ten animated explainers inside a product that already has login, browse, progress, quizzes and papers.

This is the single highest-leverage move available: no new B2C surface, no new auth, no new payments — just content flowing into a live catalogue.

### Step 3 — Put the video where students already look (week 2)
Upload the rendered MP4/WebM to Storage and register it as a `MaterialItem` with `type: 'video'`, `subject`, `canonicalSubject`, `topic`, `courseId`, `moduleId`. `StudentMaterials` will list it with zero frontend work, filterable by format. For the public, non-college B2C learner, attach the same URL to the prep topic payload.

### Step 4 — Monetise on the scaffolding that exists (week 3–4)
Razorpay + an `entitlements/{uid}` check. `prep_progress/{uid}` already stores learner progress; the paid/free gate belongs on the *topic detail* endpoint and the material download URL, not on the catalogue listing (keep listing free for SEO).

### Step 5 — Only then improve the factory (week 5+)
Better review ergonomics, TTS audio, revision loops. Not before.

---

## 2. Can generated results be cached and reused? Yes — and the design is already right

**Yes, and you should reuse the existing `contentEngine`, not write a new cache.**

Why it is the correct design, quoted from the code itself:

- **Key = content-addressing fields only** — `kind | subject | topic | programme | language | model | promptVersion`. The file states the rule: *"Never a student id, never a name, never anything from `users/*`. A cache that keys on student data would hand one student another's pack."*
- **A model change or prompt change is a cache invalidation**, because both are in the hash — *"nobody has to remember to clear the cache on deploy."*
- **The economics are already written down**: *"a study pack costs roughly ₹0.4–0.6… every new student of that subject pays again. The cache turns the second and later asks into a Firestore read."*
- **Empty output is never cached** (`isCacheEntryFresh` rejects empty strings) so one bad generation cannot poison 180 days of requests.
- **Hit/miss counters** land in `platform/aiCacheStats`, so the saving is measurable rather than asserted.
- **I/O is injected**, so hit/miss/stale/fallback paths are unit-tested without an emulator.

### Where Studio differs, and why that matters

Studio currently has **no** cache: `generateAnimatedLesson` calls Gemini on demand, per author, per click. That is fine for a handful of staff and wrong for B2C. Three distinct things should be cached, and they have different lifetimes:

| Artefact | Cache key | TTL | Why |
|---|---|---|---|
| **Explainer deck (scenes)** | programme + subject + module + topic + language + model + promptVersion | 180 days | Syllabus is stable; re-generating the same topic for the 40th student is pure waste |
| **Narration audio (TTS)** | sha256 of the exact narration text + voice + model | effectively forever | Text-addressed; if the text does not change the audio cannot. This is the single biggest TTS saving |
| **Rendered video (MP4)** | hash of the deck + theme + voice | effectively forever | Render once per published lesson version, serve from CDN/Storage to everyone |

Two rules that must hold for the Studio side:

1. **Never key on the author.** Two authors writing the same topic must share one entry.
2. **Publish snapshots, then cache the snapshot.** Once a lesson is approved, its deck is immutable — so the video and audio can be treated as immutable build artefacts, exactly like a compiled binary. Re-rendering should only happen on a new published version.

`integrations/course-slides/adapter.mjs` already exports `explainerCacheKey()` implementing rule 1, with tests asserting that whitespace/case do not split the cache and that identity fields never leak in.

### The one addition worth making
Add an `explainer` prompt kind to the existing `AI_PROMPT_VERSIONS` map (e.g. `explainer: 'explainer-v1'`) and route Studio generation through `generateContentWithCache` with `kind: 'explainer'` and `parse: normalizeStoryboard`. You then inherit the TTL, the counter, the stale handling and the tests for free — and Studio and the prep catalogue share one accounting surface.

---

## 3. Can the generated video/content serve the other projects? Yes — three channels

The good news: **the shapes already line up, because the teaching sequence is the same.** Studio's seven scenes (`intro, concept, steps, formula, example, trick, recap`) and `prep.ts`'s `PrepTopicContent` (`explanationMd, formulas[], tricks[], howToSolve[], subtopics[]`) are the same pedagogy in two notations. That is why the adapter is ~300 lines and not a migration project.

### Channel A — `slides.json` course packs (Engineering, in-app)
Engineering's `CourseSlideBank` requires `{ moduleId, topics: { [topicId]: CourseSlide[] } }` with `CourseSlide = { id, title, summary, explanation, example?, takeaway, visual? }` and `CourseSlideVisualKind = 'cards' | 'compare' | 'flow'`.

`deckToCourseSlides()` produces exactly that. Verified against the consumer:
- every required field non-empty (list views show `summary`; the renderer prints `{slide.summary}` as text)
- visual items carry **both** `title` and `detail` (the consumer's schema requires both; missing `detail` renders an empty line)
- `flow` is used for the steps scene, `flow` for recap, `cards` elsewhere — so `CourseSlides.tsx` picks a real layout instead of falling through
- stable ids `topicId-sN`, so React keys never collide and PR diffs stay clean
- output is deterministic and **nothing is invented** — a missing scene produces a warning and is skipped

### Channel B — `prep_subjects` topics (Engineering/B2C, catalogue)
`deckToPrepTopic()` produces a `PrepTopicContent` patch: `explanationMd` (deterministic Markdown with `## Core idea / How to solve / Formula and key terms / Worked example / Memory cue / Recap`), `formulas[]`, `tricks[]`, `howToSolve[]` and mirrored `subtopics`/`subtopicDetails`.

It deliberately leaves `exampleQ`/`exampleA` blank and emits a warning when the deck has no worked-example scene — a curator must fill that in. **A catalogue is not allowed to show a formula example that no human verified.**

### Channel C — video as study material (both)
Register the rendered file as a `MaterialItem` with `type: 'video'`, plus `canonicalSubject`/`canonicalTopic` from `curriculumMatcher` so it appears against the right syllabus node. `StudentMaterials` already filters by format, so a "VIDEO" chip appears with no UI work. For the public catalogue, attach the same URL to the prep topic.

### Channel D — question banks (the free win nobody plans for)
Every approved lesson already has a **human-verified** script. Generating 5–10 MCQs from the *published* deck and pushing them into `universalQuestions` / the lesson `quiz.json` costs one cheap call and inherits the review guarantee. This is the cheapest quality differentiator you have, and it converts a passive explainer into a practice loop.

### What NOT to share
- **Do not share auth.** Studio's `allowedUsers` roles and Engineering's `collegeId` tenancy are different models. Studio needs a service credential to write to `vriddhi-engineering`, or a published-artefact handoff (recommended: `content/` PRs + a signed Storage upload), not a shared login.
- **Do not share Firestore projects.** Studio is on `vriddhi-studio`, Engineering on `vriddhi-engineering`. Keep them separate; hand off immutable artefacts.
- **Do not let the adapter write to Firestore.** It returns data; a curator or CI publishes it.

---

## 4. The adapter — what is in this repo now and what it proves

```
integrations/course-slides/
├── adapter.mjs        # deck → CourseSlide[] | PrepTopicContent | cache key
├── adapter.test.mjs   # 21 tests locking the consumer contract
└── cli.mjs            # slides | prep | key, for CI and manual runs
```

Run them:

```bash
node --test integrations/course-slides/adapter.test.mjs
node integrations/course-slides/cli.mjs slides deck.json --topic m1-t1
node integrations/course-slides/cli.mjs prep   deck.json --topic m1-t1 --subject Microeconomics
node integrations/course-slides/cli.mjs key    deck.json
```

The CLI exits **2** when the conversion produced warnings, so a CI step fails loudly on a deck that would publish an incomplete topic. Both the tests and the syntax check are wired into `.github/workflows/ci.yml`.

What the tests pin down (21 assertions, all passing):
- every `CourseSlide` required field is present and non-empty
- `visual.kind` never leaves `cards|compare|flow`; every visual item has `title` **and** `detail`
- slide ids are unique and topic-scoped
- output is byte-identical across runs (clean PR diffs)
- a missing scene warns and skips — content is never invented
- duplicate scene kinds are rejected instead of silently overwriting
- `PrepTopicContent` markdown sections appear in teaching order
- `subtopics` mirrors `subtopicDetails` titles exactly
- a missing worked example blanks the field and warns, rather than fabricating numbers
- the cache key ignores case/whitespace, changes on source/model/prompt edits, and never carries a user id

### One decision to make explicitly
The adapter currently passes model text through as **plain text**. Engineering renders it via React text nodes (`{slide.summary}`, `{slide.explanation}`) and its Markdown renderer (`CourseMarkdown.tsx`) does **not** use `dangerouslySetInnerHTML`, so a `<script>` in a deck body is displayed, not executed. That is safe today — but it is safe by accident, not by contract. Before Studio content is published at scale I recommend sanitizing/unwrapping angle-bracket text in the adapter, so the guarantee travels with the data rather than depending on every future consumer rendering it correctly.

---

## 5. Revised 90-day plan (supersedes §8 of the GTM doc)

The previous plan assumed you had to build the B2C shop. You do not.

| Weeks | Focus | Deliverable |
|---|---|---|
| 1 | Security P0s | App Check, quotas, headers (done), strict CSP after removing inline handlers |
| 1–2 | **Prove the pipe** | 10 reviewed lessons → `slides.json` + prep topics via the adapter → published through `/content/publish` |
| 2 | Video delivery | Render MP4, upload to Storage, register as `MaterialItem type:'video'` |
| 3 | Studio cache | Route generation through `contentEngine` with `kind:'explainer'`; counters on `platform/aiCacheStats` |
| 3–4 | Monetise | Razorpay + `entitlements/{uid}` gate on topic detail + video URL |
| 4–5 | Questions | Generate MCQ sets from published decks into `universalQuestions` |
| 5–8 | **Content sprint** | 100–150 reviewed lessons across 2 programmes — the real bottleneck, so staff for it now |
| 8–10 | Factory throughput | Batch review UI, TTS audio, re-render on version bump only |
| 10–12 | Measure | Week-4 retention from `prep_progress`, cache hit rate, funnel |

**Decision to make this week:** confirm whether "Vriddhi University" is a separate repo/tenant or one of the two I found. If it is a third product, the same `slides.json` / prep-topic adapter applies unchanged — only the *publish destination* differs, which is exactly why the adapter returns data instead of writing to Firestore.

---

## 6. The honest risk in this integration

The two sibling repos have **already diverged** (951 vs 759 seeded questions, 81 KB vs 80 KB `prep.ts`). If you integrate Studio against one and the team keeps working in the other, you will have a three-way drift problem worse than the one you have today with `server.py`.

Before writing any production integration code: **pick one canonical repository, archive or clearly mark the other, and record the decision in a `docs/` note.** That single act is worth more than the adapter. The adapter is designed to survive the choice — it holds no Firestore knowledge — but the *contracts* it targets must have exactly one owner.
