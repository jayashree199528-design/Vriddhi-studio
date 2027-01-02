# Content Studio — schema and implementation plan

**Date:** 2026-12-10 · Branch `arena/5d6deb94-vriddhi-studio` at `c790dd7` (clean)
**Status:** design document, largely shipped — the taxonomy/curriculum model, the
Studio callables and the seven-scene lesson publish path all exist today. Treat the
plan sections as history; treat the "still open" items below as the live backlog.

> **What is still open from this plan (verified 2 Jan 2027):**
> - `unpublishLesson` and version rollback — not built.
> - Slug uniqueness — **done** (2027-01-02): `planCatalogSlugs` in `b2c-logic.js`,
>   `publishLessonToCatalog` keyed by lesson id, and `tools/repair-catalog-slugs.js`
>   for the already-seeded shelf. No `catalogSlugs` collection is needed: the
>   suffix is a hash of the lesson id, so uniqueness needs no registry.
> - `publishLessonToCatalog` is callable by an owner through the API, not wired to
>   a Studio button; publishing today goes through `tools/seed-real-catalog.js`.
> - Question-authoring UI for practice banks (M2) — banks are uploaded per lesson.
> - Level/course navigation and the coverage dashboard (M3).
>
> Everything claimed in §9 was built; the counting-fake budgets in
> `functions/firestore-cost.test.js` and `functions/studio.test.js` are the
> enforcement, and they run in CI.

This document is the design gate the brief asked for: inspect the existing content schema and
Firebase security, then propose the curriculum model and the Content Studio build before touching
code. Every claim below is from reading this checkout and running its test suite, not from the
earlier audit documents.

---

## 0. What was actually inspected, and what was verified by running

| Check | Result |
|---|---|
| Branch / base | `arena/5d6deb94-vriddhi-studio`, clean, at `c790dd7` (PRs #6 and #7 merged) |
| `npm ci --prefix functions` + `npm --prefix functions test` | **100 pass, 0 fail** |
| `node --test lesson-visuals.test.js` | **21 pass** |
| `node --test integrations/course-slides/adapter.test.mjs` | **21 pass** |
| `node test_prep.js` (storefront) | pass |
| `node test_app.js` (player) | pass |
| `python3 test_demo_funnel.py --spawn` | **62 pass, 0 fail** |
| `python3 -m unittest discover` | 2 pass |
| `npm --prefix functions audit --audit-level=high` | 0 high / 0 critical, 6 moderate |
| `python3 check_legal.py` | **18 placeholders**, launch blocker (unchanged, out of scope) |
| `.firebaserc` default project | `vriddhi-studio`; `firebase-config.js` project number matches `311065034671` |
| Firebase CLI / emulator in this sandbox | **not installed** — no project or rules verification is possible from here, and nothing will be deployed |

Two corrections to the brief's context:

1. **There is no `data/` directory in the repository.** It is listed as `data/**` in
   `firebase.json` and `data/` in `.gitignore`, but it does not exist in the checkout. Content today
   lives only in Firestore (plus the Python demo seed in `demo_server.py`). There is no seed file to
   migrate, which makes this schema change cheaper than it would otherwise be — and also means
   there is no reproducible content fixture for tests beyond `demo_server.py`.
2. **`README.md` is stale.** It says the project has "no B2C/customer publishing module", while the
   B2C callables, storefront, plans and access codes all exist. The README should be corrected in
   the same PR that lands the Content Studio, otherwise the next reader is misled about the surface
   they are securing.

---

## 1. Current data model (as built)

| Collection | Written by | Read by | Shape |
|---|---|---|---|
| `internalLessons/{lessonId}` | callables in `functions/index.js` | Studio client (`app.js:137`) | flat lesson: free-text `program`, `branch`, `subject`, `module`, `topic`, `source`, fixed `slides[7]`, `status` (`draft`/`in_review`/`approved`/`changes_requested`), author/reviewer metadata, `catalogId`, `catalogVersion` |
| `prepCatalog/{lessonId}` | `publishLessonToCatalog` only | public (rules: `status == 'published'`), and all B2C callables | published snapshot: same free-text coordinates + `scenes[7]`, `slug`, `version`, `previewSceneKinds`, `freePreview`, `publishedAt` |
| `practiceQuestions/{lessonId}` | `generatePracticeBank` (owner) | B2C callables only | `questions[]` with `answerIndex` + `explanation`; ids are positional (`${lessonId}-p1`…) |
| `prepProgress/{uid}` + `lessons/*` + `attempts/*` | `submitPracticeAttempt` | learner + dashboard | aggregate mastery, `questions` state map keyed by question id, `nextDueAt`, attempts |
| `entitlements/{uid}` | `activateOrder` / `redeemAccessCode` | learner read-only | `plan`, validity window, monthly counter, `unlockedLessonIds`, `scopeSubject/scopeProgramme/scopeSemester` (free-text) |
| `accessCodes/{codeHash}` | `createAccessCodes` | server only | plan + free-text scope, single redemption |
| `prepOrders/{orderId}` | `createPlanOrder` / webhook | server only | order + activation record |
| `allowedUsers/{uid}` | console / Admin SDK | rules + callables | `role`: `author` \| `reviewer` \| `owner` |

Firestore rules are deny-by-default with one public read path (`prepCatalog` where `status ==
'published'`) and no client writes anywhere. That posture is good and the Content Studio must not
weaken it: **every new admin surface should be a callable, not a browser-readable collection.**

Indexes: six composite indexes, all on `prepCatalog` (`status` + one of `program`/`subject`/
`semester` + `publishedAt`). No index exists on `internalLessons` because both Studio queries order
by `updatedAt` only.

### What the student experience depends on

`listCatalog` (`functions/b2c.js:149`) filters by `program` **or** `subject`, plus optional
`semester`, ordered by `publishedAt`. The storefront chips are a hardcoded array
(`prep.js:338`): `B.Com`, `B.Sc`, `BBA`, `BA`, `B.E. / B.Tech`. Access is decided by lowercase
string comparison of `subject` (Subject Pass) or `program` + `semester` (Semester pass) in
`planCoversLesson` (`functions/b2c-logic.js`).

**So the product's entire notion of "which programme/semester this content belongs to" is four
free-text strings plus a regex.** This is the constraint the Content Studio has to replace without
breaking any existing lesson, purchase or access code.

---

## 2. Findings that shape the design

Ranked by how quietly they fail. Each one is a reason a schema decision is needed now.

### F1 — Semester is inferred from the module title, not stored (`b2c-logic.js:408`, `:432`)
`toCatalogEntry` sets `semester: semesterFrom(source.module, source.semester)` — **module first**.
A lesson whose module is labelled "Module 3" but which belongs to semester 5 is published as
semester 3, and `lessonScope` repeats the same derivation, so the access decision agrees with the
wrong value. A Semester-pass holder for semester 5 is then blocked from a semester-5 lesson, or
worse, a semester-3 pass opens it. This cannot be fixed by UI validation alone; term must become
first-class data.

### F2 — Programmes are free text, but the storefront chips are hardcoded (`prep.js:338`)
Publishing a lesson with `program: "B.Tech"` (the natural name for the new degree) instead of
`"B.E. / B.Tech"` makes it invisible under every chip except "All". Adding BCA or any PG programme
to the catalogue today produces content that cannot be filtered to, and the failure is silent: the
publish callable validates no vocabulary. The same string is compared during access checks, so
renaming a programme later silently revokes access from everyone whose entitlement stored the old
name.

### F3 — Publishing is not transactional and allows duplicate slugs (`functions/b2c.js:736-786`)
The sequence is: read lesson → find catalog doc by `slug` → `set` catalog → `update` lesson. There
is no transaction and no slug uniqueness constraint. Two publishes of the same lesson (two owner
tabs, or a retry after a timeout) both see "no existing slug", both write new catalog documents, and
the catalogue now has two live copies of one lesson at the same URL-slug while the internal lesson
points at one of them. A failure between the two writes leaves a published lesson whose draft has no
`catalogId`, which also means a later re-publish cannot find it by slug and creates another copy.

### F4 — Nothing calls the publishing, practice, coverage or access-code callables
`grep` across `*.js`/`*.html` outside `functions/` finds **zero** references to
`publishLessonToCatalog`, `generatePracticeBank`, `getCatalogCoverage` or `createAccessCodes`. The
only way to publish today is to invoke the callable manually. This is the single biggest gap the
Content Studio closes — not a new backend, but an operable, audited front door to what already
exists.

### F5 — Question banks are published in place, with positional ids (`practice-logic.js:72`)
`normalizeQuestions` assigns `id: ${lessonId}-p${index+1}` and `generatePracticeBank` overwrites the
whole bank. Consequences:
- Editing a bank renumbers every question, so every learner's stored revision state and mastery map
  points at ids that no longer mean the same question. Mastery silently becomes meaningless.
- There is no draft, review or preview for question content; an owner typo in `answerIndex` is live
  immediately and there is no history to roll back to.
- `getRevisionQueue` drops state entries whose question is gone (`b2c.js:1008-1016`), so a bank
  replacement silently shrinks a learner's queue and under-reports `dueCount`.

### F6 — Coverage is a full-collection scan and an arbitrary readiness claim (`b2c.js:786-800`)
`getCatalogCoverage` reads every published document and reports `launchReady: total >= 50`. At 50
lessons that is fine; at 2,000 it is 2,000 reads every time an owner opens the dashboard. "Ready"
also means nothing academically — the brief is explicit that coverage may only be claimed for
syllabi that were actually added and checked. Coverage must become per-course, based on recorded
verification, not a global count.

### F7 — `submitPracticeAttempt` reports a replayed attempt as new (`b2c.js:906`, `:948`)
When the attempt document already exists the transaction returns early, but the response still
returns the freshly computed grade with `duplicate: false`. A retried request therefore reports a
different score than the stored one. Small, but it is exactly the kind of silent lie this codebase's
comments claim it does not tell; fix it while the practice path is open.

### F8 — No unpublish, no archive, no version history, no audit
A published lesson can only be corrected by republishing (which bumps `version` even when nothing
changed), and cannot be withdrawn from the catalogue from any UI at all. For a college buyer, "who
published this, when, from which draft, and what changed" is expected; today only `publishedByUid`
and `catalogVersion` exist, on the draft.

### F9 — Single-owner projects cannot publish anything
`publishLessonToCatalog` requires `owner`; `transitionInternalStatus` forbids approving your own
draft (`logic.js:transitionInternalStatus`), and app.js's review UI enforces the same. With one
staff account there is no way to reach `approved`, therefore no way to publish. This is a product
decision, not a bug to patch silently (see §7, Q1).

### F10 — Rules are not tested
CI runs logic, cost and UI tests, but nothing executes `firestore.rules`. Adding new collections and
a public taxonomy read path without a rules test means the only verification of the security model
is reading it. The Emulator Suite (and `@firebase/rules-unit-testing`) needs Java, which this CI
image does not currently install; the plan below adds it as a dedicated job.

### F11 — Firestore cost growth is real once Studio exists
Studio screens naturally want "all drafts", "all curricula", "all coverage". Each of those is a
collection scan. The existing cost suite (`functions/firestore-cost.test.js`) is the right gate and
must be extended to every new callable before it ships, not after.

### F12 — Minor deployment hygiene
`firebase.json`'s hosting `ignore` list covers the other test files but **not**
`lesson-visuals.test.js` or `firestore.indexes.json`, so both are downloadable from production.
Not a secret, but it publishes the schema and an internal test harness.

---

## 3. Proposed curriculum model

One product, one hierarchy, levels through questions. Existing collections keep their roles; the
new model is additive so every current lesson, purchase and code continues to work.

```
level (UG / PG / …)
  └─ program / degree (B.Tech, BCA, B.Com, MBA, …)
      └─ specialization (CSE, Finance, …)         optional; a default per program
          └─ institution (generic / college)      generic = cross-institution syllabus
              └─ curriculum version (scheme + year + revision)
                  └─ term (semester / trimester / annual, ordinal)
                      └─ course (code, title, credits, outcomes, syllabus audit)
                          └─ module (ordinal, title, topics, outcome mapping)
                              └─ lesson (deck, practice bank, outcomes)
                                  └─ question (stable id, answer, outcome, difficulty)
```

### 3.1 Identity rules

- Every id is a lowercase slug, `[a-z0-9][a-z0-9-]{0,63}`; child ids are prefixed by their parent
  (`btech-cse`, `btech-cse-r2024-v1`, course ids `cse301`).
- Curriculum ids are **stable and human-readable**: `{institution}-{program}[-{specialization}]-
  {scheme}-v{n}`. Publishing a new revision creates a new id — never mutates an existing one in a
  way that changes meaning for already-purchased content.
- Display names are *derived at publish time* into snapshots. Renaming a programme never retroactively
  rewrites published lessons; it updates the taxonomy and marks snapshots stale, which the Studio
  shows explicitly.

### 3.2 Taxonomy collections (owner-authored, callable-written, server-read)

> **Built differently, deliberately (see §9):** the implementation stores the four
> taxonomy lists in one small document, `catalogTaxonomy/current`, instead of four
> collections. It is edited as a unit, read once per Studio bootstrap, and published
> as one snapshot — which is cheaper and avoids a query per entity type. The field
> shapes below are unchanged.

```
catalogLevels/{levelId}
  id, name, order, description, status: 'published'|'hidden'

catalogPrograms/{programId}
  id, levelId, name, degreeType, durationTerms, order, status,
  aliases: ['B.E. / B.Tech', 'BTech'],      // legacy strings → this program
  summary

catalogSpecializations/{specializationId}    // e.g. 'btech-cse'
  id, programId, name, aliases: [], status, order

catalogInstitutions/{institutionId}
  id, name, type: 'generic'|'university'|'autonomous'|'college', status, aliases: []
```

`generic` is a first-class institution so a BCA core syllabus that is not tied to one college is
modelled the same way as a college-specific scheme. This keeps "support all curricula" honest: the
system can represent both, and nothing claims a college's syllabus until that curriculum exists.

### 3.3 Curriculum structure (owner-authored, server-read; published as a snapshot)

```
curricula/{curriculumId}
  institutionId, programId, specializationId|null,
  versionLabel: 'R2024', schemeYear, effectiveFrom, effectiveTo|null,
  termType: 'semester'|'trimester'|'annual', termCount,
  status: 'draft'|'published'|'retired',
  programOutcomes: [{ id, code, statement, type: 'po'|'pso' }],
  syllabus: { verified: false, verifiedBy: '', verifiedAt: null, sourceRef: '' },
  publishedAt, publishedBy, structureVersion

curricula/{curriculumId}/terms/{termId}          // termId = 'sem-3'
  ordinal: 3, label: 'Semester 3', name: ''

curricula/{curriculumId}/courses/{courseId}      // courseId = 'cse301'
  code: 'CS301', name: 'Data Structures', credits: 4, termId: 'sem-3',
  kind: 'core'|'elective'|'lab'|'ability', subjectGroup: 'Data Structures',
  courseOutcomes: [{ id: 'co1', code: 'CO1', statement, bloom: 'apply' }],
  moduleCount: 5,
  syllabus: { verified: true, verifiedBy: 'uid', verifiedAt, sourceRef: 'scheme-copy-2024.pdf',
              notes: '' }          // coverage may only be claimed when verified is true

curricula/{curriculumId}/courses/{courseId}/modules/{moduleId}
  ordinal: 2, name: 'Trees and graphs', topics: [{id, name, subtopics: ['…']}],
  outcomeIds: ['co2','co3'], hours: 8
```

> **Built differently, deliberately (see §9):** modules, topics and subtopics are
> embedded in the course document rather than stored one level deeper. They are
> always read and saved together, and the published snapshot is one document, so a
> subcollection would only add an N+1 query and more writes per save.

Term is deliberately not called "semester": annual and trimester schemes are modelled by the same
docs with `termType` + `ordinal`. `semester` remains a *derived display field* on published lessons
for the existing storefront.

### 3.4 Published snapshots (public read, immutable per version)

```
catalogSnapshots/taxonomy                       // one document, rebuilt on taxonomy publish
  status: 'published', version,
  levels: [...], programs: [...], specializations: [...], institutions: [...],
  curricula: [{ id, programId, label, termType, terms: [{ordinal,label}], courseCount }],
  publishedAt

catalogSnapshots/structure__{curriculumId}      // one document per curriculum outline
  status: 'published', curriculumId, version,
  terms: [...], courses: [{ id, code, name, termId, credits, kind, moduleCount,
                            modules: [{id, ordinal, name, topics}] }],
  publishedAt
```

Why snapshots: the storefront must render the programme chips and a course outline without reading
N taxonomy documents per visit. A single taxonomy document is **1 read per page load**; a course
outline is **1 read** instead of 1 + courses + modules. The granular collections stay the editable
source of truth for the Studio; the snapshot is the compiled artefact — the same principle the
catalogue already uses (published copy, not a status flag).

### 3.5 Lessons: mapping, not more free text

`internalLessons/{lessonId}` gains (all optional, so existing drafts stay valid):

```
mapping: {
  levelId, programId, specializationId|null, institutionId, curriculumId,
  termId, termNumber, courseId, moduleId, outcomeIds: ['co2']
}
syllabusBasis: { courseCode, moduleName, schemeRef }
questions: [ …draft bank, see §3.7 ]
questionRevision: 3
contentHash: 'sha256:…'          // hash of slides+questions+mapping at approval
reviewChecklist: { syllabusChecked: bool, answersChecked: bool, sourcesChecked: bool }
```

The legacy `program`/`branch`/`subject`/`module`/`topic` fields stay and remain what the student
sees. At publish they are **derived from the mapping** (`program` = program name, `branch` =
specialization name, `subject` = course name, `module` = `'Module 2 · Trees and graphs'`,
`semester` = term ordinal as a string) with a fallback to the hand-entered strings when unmapped.
That is what lets old lessons and new curricula share one storefront.

`prepCatalog/{id}` (id becomes the internal lesson id — deterministic, no more slug lookup to decide
identity) gains:

```
levelId, levelName, programId, programName, specializationId, specializationName,
institutionId, institutionName, curriculumId, curriculumVersion, termId, termNumber, termLabel,
courseId, courseCode, courseName, moduleId, moduleOrdinal, moduleName,
outcomeSummary: [{code, statement}],     // for display and audit
practiceCount, syllabusVerified,
status: 'published'|'archived',          // archived is invisible to the public read rule
publishedByUid, publishedByEmail, publishedAt, version, contentHash
```

plus, server-only:

```
prepCatalog/{id}/versions/{version}      // full immutable snapshot (deck, mapping, questions copy)
catalogSlugs/{slug}                      // { lessonId, version, status, updatedAt }
catalogAudit/{eventId}                   // append-only: action, actor, before/after hashes, reason
```

The immutable version document is what makes rollback and "what did we publish on 3 January"
answerable; `catalogSlugs` is what makes slugs unique transactionally and keeps URLs stable.

### 3.6 Access and entitlement mapping (reusable across curricula)

Entitlements keep their current fields and gain optional id scopes:

```
scopeIds: { curriculumIds: [], courseIds: [], programIds: [], specializationIds: [], termNumbers: [] }
```

`planCoversLesson` gains an id-first path:
1. If both account and lesson have ids, match on ids (course → program/semester fallback).
2. Otherwise fall back to today's lowercase string comparison, with one addition: resolve the
   program through `aliases` so a rename does not silently revoke paid access.
3. Unknown ids never widen access. A malformed scope still degrades to free, as today.

Plans themselves do not change: `free`, `subject_pass`, `semester`, `annual`. A Subject Pass maps to
a course or subject group; a Semester pass maps to a program + term, now with real ids. Campus access
codes gain optional `institutionId`, `curriculumId`, `courseIds`, `cohortLabel` and continue to be
single-use hashed codes; a 200-student campus cohort is 200 generated codes (4 batches of 50) with
one cohort label for reporting, not a new redemption model.

### 3.7 Questions: draft first, stable ids, published bank versioned

Draft questions live on the internal lesson (`questions[]`), each:

```
{ id: 'q-7f3a2c', question, options[4], answerIndex, explanation, outcomeId, difficulty,
  status: 'active'|'retired', authoredBy, updatedAt }
```

Rules:
- An id is assigned once (server-generated, not positional) and never reused or renumbered.
- Editing a published bank produces a **new bank version**; ids survive edits, retired questions keep
  their id in `retiredQuestionIds`, and learners' state for retired ids is filtered explicitly
  (and reported, see §6) rather than silently shrunk.
- `practiceQuestions/{lessonId}` keeps its exact learner-facing shape (`questions`, `passMark`) so
  `getLessonPractice`, `submitPracticeAttempt` and `getRevisionQueue` need no changes beyond reading
  the new fields defensively; `versions/{n}` holds history.
- Publishing a bank requires the lesson to be published or approved, validates with the existing
  `normalizeQuestions` (3–10 questions, 4 unique options, in-range answer) plus new checks: outcome
  id must exist in the curriculum when mapping is present, and every answer/explanation must be
  non-empty.

### 3.8 Storefront compatibility

`listCatalog` keeps working exactly as it does now for existing callers and keeps returning the same
fields. New optional params: `levelId`, `programId`, `specializationId`, `curriculumId`, `courseId`,
`termNumber`, plus `legacyProgram` (existing `program` string). Precedence is fixed and documented:

> At most one *identity* filter is applied per request (course > curriculum > specialization >
> program > legacy program), optionally combined with `termNumber`, and the response echoes
> `appliedFilters` so the UI can never claim a filter it did not apply.

That constraint is what keeps the index count linear instead of combinatorial. Chips come from
`catalogSnapshots/taxonomy` (1 read) with the current hardcoded list as fallback when no snapshot
exists, so the storefront works before any taxonomy is published.

---

## 4. Callable API and permission matrix

All new endpoints are callables in a new `functions/studio.js` (re-exported from `index.js`), keeping
`b2c.js` focused on learner traffic. Role checks reuse `requireWorkspaceRole`-style logic so no new
authorization vocabulary is invented.

| Callable | Who | Reads / writes (budgeted) | Purpose |
|---|---|---|---|
| `getStudioDashboard` | author, reviewer, owner | counters doc 1 + recent 20 | Drafts by state, publish queue, unmapped lessons, coverage warnings. No collection scans. |
| `listCurricula` | internal | ≤ 30 docs + snapshot 1 | Filter by level/program/institution; paginated. |
| `getCurriculum` | internal | 1 + terms + courses (≤ 60) | Full editable structure for the mapping UI. |
| `saveCurriculumDraft` | owner | 1 read + 1–2 writes | Create/update curriculum, terms, courses, modules; validates ids, ordinals, outcome refs. Transactional for the curriculum doc; child writes batched. |
| `publishCurriculum` | owner | 1 + N reads, 2 writes | Validate + write `catalogSnapshots/structure__{id}` and taxonomy update, audit event. Refuses courses whose `syllabus.verified` is false when the caller asks for a "verified" claim. |
| `publishTaxonomy` | owner | N reads (≤ 80), 1 write | Rebuild `catalogSnapshots/taxonomy`; bump version. |
| `saveLessonMapping` | author (own), owner | 1 read + 1 write | Validate mapping against the curriculum; derive display fields; reject unknown ids. |
| `saveLessonQuestions` | author (own), owner | 1 read + 1 write | Validate draft bank, preserve ids, retire removed ones. Refuses once approved (edit requires a new revision). |
| `getStudioLessonPreview` | internal | 2 reads (lesson + curriculum) | Draft deck, questions **with answers**, mapping, validation report, and a student-parity render payload. Never consumes a learner credit. |
| `publishLessonToCatalog` (upgraded) | owner (+ publisher if added) | 4 reads, 5 writes, 1 transaction | Transactional publish: catalog doc keyed by lesson id, unique slug registry, immutable version, counters, audit. Idempotent via `contentHash` + optional `requestId`. |
| `unpublishLesson` | owner | 2 reads, 3 writes | Sets `status: 'archived'`, frees/redirects the slug, writes audit, leaves entitlements untouched. |
| `restoreLessonVersion` | owner | 3 reads, 3 writes | Re-publish a prior version as a new version (history is append-only, never rewritten). |
| `publishPracticeBank` (replaces direct `generatePracticeBank` writes) | owner | 2 reads, 3 writes | Validate, version, stable ids, update `practiceCount` on the catalog entry. |
| `getCatalogHealth` | owner | 1 + probe queries | Index probe (each catalogue query with `limit(1)`), orphan/duplicate slug check, unmapped/stale snapshot counts, honest coverage report. |

Student-facing callables (`listCatalog`, `getLesson`, `getLessonPractice`,
`submitPracticeAttempt`, `getRevisionQueue`, `getMyProgress`, purchase/redeem) keep their auth and
response shapes. `getCatalogCoverage` is retained for compatibility but reimplemented on counters and
per-course records; it stops claiming a readiness threshold.

---

## 5. Firestore rules and indexes

### Rules additions (deny-by-default preserved)

```
match /catalogSnapshots/{docId} {
  allow read: if resource.data.status == 'published';
  allow write: if false;
}
match /catalogSlugs/{slug} {
  allow read: if true;            // slug → lesson id only; no content
  allow write: if false;
}
match /catalogAudit/{eventId} {
  allow read: if isOwner();       // isInternalMember() && role == 'owner'
  allow write: if false;
}
match /catalogLevels/{id}          { allow read: if false; allow write: if false; }
match /catalogPrograms/{id}        { same }
match /catalogSpecializations/{id} { same }
match /catalogInstitutions/{id}    { same }
match /curricula/{id=**}           { allow read, write: if false; }
match /prepCatalog/{id}/versions/{v}   { allow read, write: if false; }
match /practiceQuestions/{id}/versions/{v} { allow read, write: if false; }
```

Granular taxonomy stays server-only even for staff: the Studio reads it through callables, so
exposing it to browsers would add risk and rule-read cost for no benefit. Only compiled snapshots
are public.

`isOwner()` is a new helper in `firestore.rules`; `allowedUsers` remains console-only. Adding a
`publisher` role later would be a one-line change in the helper and `INTERNAL_ROLES`, but it is
**not** included here because it changes the review-separation story and needs an explicit decision
(§7, Q1).

### Index plan (linear, not combinatorial)

Existing six stay. New:

| # | Collection | Fields |
|---|---|---|
| 7 | `prepCatalog` | `status`, `programId`, `publishedAt` desc |
| 8 | `prepCatalog` | `status`, `programId`, `termNumber`, `publishedAt` desc |
| 9 | `prepCatalog` | `status`, `specializationId`, `publishedAt` desc |
| 10 | `prepCatalog` | `status`, `curriculumId`, `publishedAt` desc |
| 11 | `prepCatalog` | `status`, `courseId`, `publishedAt` desc |
| 12 | `prepCatalog` | `status`, `courseId`, `termNumber`, `publishedAt` desc |
| 13 | `internalLessons` | `status`, `updatedAt` desc (Studio queue) |
| 14 | `catalogAudit` | `lessonId`, `createdAt` desc |

Missing indexes fail at runtime as `failed-precondition` with a misleading "index is still building"
message (`b2c.js:181-190`). Mitigations, all cheap:
- a static test that every query the code declares exists in `firestore.indexes.json` (query
  registry + parser);
- `getCatalogHealth` probing each query with `limit(1)` and reporting which index is actually
  missing;
- a post-deploy checklist item to run `getCatalogHealth` before announcing a launch.

A real emulator run would be better, but the CLI is not available here and adding it to CI is its own
milestone (§6).

> **Built differently, deliberately (see §9):** this milestone adds **no composite
> indexes**. Every new query is a single-field equality or a single-field `orderBy`
> with a `limit`, both covered by automatic indexes: the Studio curriculum list
> (`curricula` ordered by `updatedAt`, limit 20), its terms and courses
> subcollections, the published-curricula lookup used to rebuild the taxonomy
> snapshot, and the snapshot document reads.

---

## 6. Test strategy (actual behavior, not signatures)

Extend the existing harnesses rather than inventing new ones.

1. **Pure logic** — new `functions/curriculum-logic.js` + `curriculum-logic.test.js`:
   id/slug validation, hierarchy consistency (course term exists, module ordinals unique, outcome
   ids resolve), mapping validation, legacy→id resolution via aliases, coverage state machine
   (`none`/`partial`/`verified` with required audit fields), publish diffing (`contentHash`),
   question id preservation, retirement handling, entitlement id-first matching with legacy
   fallback.
2. **Cost budgets** — extend `functions/firestore-cost.test.js` with every new callable. The fake
   needs three small capabilities first: `count()` aggregation, nested subcollection writes, and
   `limit` on doc reads (it has the last two partially). Budgets are stated in the table in §4 and
   become assertions: e.g. `getStudioDashboard` ≤ 21 reads / 0 writes; `publishLessonToCatalog` ≤ 4
   reads / 5 writes; `getCurriculum` ≤ 62 reads; `unpublishLesson` ≤ 2 reads / 3 writes.
3. **Publish correctness** — two concurrent publishes of one lesson must leave exactly one catalog
   document and one slug; a failed second write must leave no published orphan (transaction test
   using the fake's store inspection); re-publishing identical content must not bump the version.
4. **Access regression** — a matrix over (plan × legacy string lesson × id-mapped lesson × alias
   rename) asserting the same decisions as today for existing catalog documents, including a
   Semester pass whose scope has a stale program name after a rename.
5. **Storefront** — `test_prep.js` additions: chips render from the taxonomy snapshot; fall back to
   the legacy list when absent; a course filter cannot be silently dropped (the existing
   "every filter reported is applied" test extended to ids); cards show level and course without
   breaking the pinned strings.
6. **Studio UI harness** — same pattern as `test_prep.js` (custom document/function stubs, no
   browser): render tests for the curriculum tree, mapping validation errors, question editor
   (answer never rendered to students), and preview parity (same scene payload as `getLesson`).
7. **Rules tests** — new CI job with Java + Firebase Emulator: public reads only from
   `catalogSnapshots` when published, no client writes to any content collection, `catalogAudit`
   owner-only, `prepCatalog` archived lessons invisible, entitlement/progress writes still denied.
   Until that job exists, the rules change is reviewed by inspection only and the PR must say so.
8. **Funnel** — extend `test_demo_funnel.py`/`demo_server.py` in lockstep for the new `listCatalog`
   params (the demo backend is an independent implementation and will otherwise drift).

---

## 7. Decisions needed before implementation

**Q1 — Who may publish?** Today only `owner`, and an owner cannot approve their own draft, so a
one-account project can publish nothing. Options: (a) add a second reviewer account (no code change,
strongest separation); (b) allow an owner to publish an approved-by-them draft only with an explicit
`selfApproval: true` audit event and a warning in Studio; (c) add a `publisher` role that can publish
approved content but not edit it. Recommendation: (a) for launch, (c) as the long-term model.

**Q2 — Which curricula are real for the first build?** The schema models all of them, but seeding
needs facts: which B.Tech branches, which BCA scheme (institution-specific or generic), which PG
programmes, and which syllabus documents have actually been checked. Until those exist, the Studio
should show them as `draft` and the storefront must not claim coverage.

**Q3 — Should curricula and outlines be public pages, or only the taxonomy chips?** A public course
outline page improves SEO and is `1 read`; it also exposes syllabus structure you may not want
public before launch. Recommendation: publish taxonomy publicly, keep outlines internal until a
curriculum is marked verified, then expose them.

**Q4 — First milestone boundary.** Recommendation: M1 = taxonomy + curriculum editor + mapping +
transactional publish + preview + version history (no questions), M2 = question authoring and
versioned banks, M3 = storefront level/course navigation + coverage dashboard + campus code scopes.

---

## 8. Implementation plan

| Milestone | Scope | Acceptance |
|---|---|---|
| **M0 (this PR)** | This document; README corrections; no behaviour change | Plan reviewed, decisions Q1–Q4 recorded |
| **M1** | `curriculum-logic.js` + tests; cost-fake capabilities; `studio.js` taxonomy/curriculum callables; rules + indexes; `studio.html`/`studio.js` catalog editor with lesson mapping and draft preview; transactional `publishLessonToCatalog` with `catalogSlugs`, versions, audit, unpublish, restore; `getCatalogHealth` | All 100 existing tests still pass; new logic/cost tests; one published lesson visible on the storefront with unchanged student behaviour; publish is idempotent and concurrency-safe |
| **M2** | Question authoring UI + `publishPracticeBank`; stable ids; bank versions; retired-id reporting in revision queue; fix F7 | A bank can be edited, previewed with answers, published, rolled back; learner progress survives two republishes; `submitPracticeAttempt` reports duplicates truthfully |
| **M3** | Storefront chips/outline from taxonomy + level navigation; coverage dashboard with per-course verification states; campus code scopes (`institutionId`, `curriculumId`, `courseIds`, `cohortLabel`); entitlement id scopes | Storefront works with and without a published taxonomy; legacy lessons still browseable; access decisions match the regression matrix; coverage page states what is verified and what is not |
| **M4** | Rules-test CI job; post-deploy `getCatalogHealth` check; hosting ignore-list fixes (F12); documentation of the publish runbook | Emulator rules suite green; index probe clean on `vriddhi-studio`; no test/schema files served |

Deployment stays out of scope for all of these. `.firebaserc` points at `vriddhi-studio`, and the
plan is to keep it that way; `vriddhi-engineering` and `vriddhi-academic` are not touched. The
project-dedication check the brief asks for cannot be performed from this sandbox (no Firebase CLI
and no project credentials); it must happen on the machine that will deploy, before
`firebase deploy` is ever run.

---

## 9. Implementation status — first slice (2026-12-10)

Built in this branch, all tests green:

| Area | What exists now |
|---|---|
| Curriculum logic | `functions/curriculum-logic.js` — ids, hierarchy validation, caps, coverage states, mapping + display derivation, snapshot compilation, stable hashing, alias resolution |
| Studio backend | `functions/studio.js` — bootstrap, get curriculum, save (optimistic revision), publish (transactional snapshots + audit), public snapshot read |
| Studio UI | `studio.html` + `studio.js` — sign-in, curriculum list, full term/course/module/topic/subtopic editor, syllabus-check fields, validation and coverage panels, JSON import, save/publish; read-only seed preview on local/sandbox hosts |
| Content | `content/btech-cse-model-2024.json` — B.E. CSE semesters 1–8: 40 courses, 162 modules, 486 topics, 1458 subtopics, course outcomes, explicitly unverified |
| Tooling | `tools/validate-curriculum.js` (CI), README corrections, hosting ignore list fixed for tests/schema/seeds |
| Rules | curriculum/taxonomy server-only, snapshots public only when `visibility == 'public'`, audit owner-readable |
| Tests | 16 curriculum-logic, 20 Studio backend/cost, 11 Studio frontend, seed validated in CI; existing 100 functions + 21 diagram + 21 adapter + 62 funnel tests still pass |

**Deliberate deviations from the first draft above**

1. **One taxonomy document** (`catalogTaxonomy/current`) instead of four collections.
2. **Embedded modules/topics/subtopics** inside course documents.
3. **No new composite indexes** — every new query is single-field.
4. **No `catalogSlugs` yet.** Lesson publishing is unchanged, so the slug registry
   (and the duplicate-slug bug it fixes, F3) is still open.
5. **No question authoring yet.** Practice banks remain owner-written and
   positional (F5). This milestone touched no learner path.
6. **Publishing a curriculum is owner-only**, and curriculum publishing does not
   depend on lesson review, so a single-owner workspace can publish a curriculum
   today. Lesson publishing still needs a second reviewer (F9 / Q1).

**Still open, in the order they matter**

- Lesson mapping + draft preview in the Studio (callable exists as a library:
  `mapLesson`; the UI and `saveLessonMapping` are next).
- Question authoring, stable ids and versioned banks (F5), plus the truthful
  `duplicate` response (F7).
- Storefront navigation by level/programme/course using the taxonomy and structure
  snapshots; the existing hardcoded chips remain until then.
- Transactional lesson publishing with `catalogSlugs`, versions, unpublish and
  restore (F3, F8), and coverage per course in the dashboard (F6).
- Rules unit tests (F10); the rules change in this slice is reviewed by inspection
  only.
- Seeding `vriddhi-studio` requires the deployed callables and an owner account.
  Nothing has been deployed, and the project-dedication check still has to happen
  on the deploying machine.

## 10. Non-goals

- No new UI framework or bundler. The Studio is plain HTML/JS like the storefront, reusing
  `lesson-visuals.js` for scenes and the existing builder for deck editing.
- No rewrite of the learner surface, plans, payments or progress model.
- No AI-generated curricula or question banks. The model may draft text; a human maps outcomes and
  publishes, and every published state records who verified what.
- No claim that "all curricula" are covered. The system can model them; the UI reports only what has
  been added, checked and published, per course.
