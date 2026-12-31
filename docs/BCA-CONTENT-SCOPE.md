# Prep Studio BCA study-pack scope and verification

**Status:** Curator-authored candidate content for Prep Studio. This is **not** an
official university publication, a complete BCA degree syllabus, or a guarantee
that a particular college uses this scheme. Students should compare the course
titles, semester placement and exam scope with their current college handout,
and **faculty should review the pack before it is recommended to a class**.

---

## What is in the BCA seed pack

The BCA pack contains **23 study-pack records, 115 five-part study units and 115
module-linked practice questions**.

Each study unit is rendered in the existing Prep format: an explanation,
subtopic briefs, a key model, a worked application, an exam tip, a solve method
and a question. The module/unit IDs describe the current content, not the
university's paper-question IDs.

| Coverage | Included packs |
| --- | --- |
| Semester 1 | Programming Fundamentals with C · Digital Electronics and Computer Organisation · Programming Lab (C and Java) |
| Semester 2 | Mathematics for Computing · Office Applications, Web Basics and Communication |
| Semester 3 | Data Structures · Object Oriented Programming with Java · Computer Architecture |
| Semester 4 | Database Management Systems · Operating Systems · Database Lab (SQL and Design) · Artificial Intelligence |
| Semester 5 | Computer Networks · Software Engineering · Design and Analysis of Algorithms · Data Analytics |
| Semester 6 | Web Application Development · Python and Data Handling · Theory of Computation · Machine Learning · Mobile Application Development · Cloud Computing |
| Unsemestered | Foundations of Application Computing (bridging supplement, `order: 900`) |

**2 theory cores and 1 lab** in Semester 1, **2** theory cores in Semester 2,
**3** theory cores in Semester 3, **3 theory cores and 1 lab** in Semester 4,
**4** theory cores in Semester 5, and **6** theory cores in Semester 6, plus the
supplement. Total **23 packs / 115 units / 115 MCQs**, and with the two shared
universal supplements that apply to `bca` the seeded bundle validates at
**25 subjects / 123 topics / 123 questions**.

The Semester 3–6 additions (Computer Architecture, Artificial Intelligence,
Design and Analysis of Algorithms, Data Analytics, Theory of Computation,
Machine Learning, Mobile Application Development and Cloud Computing) round out
the computing spine against the Karnataka BCA schemes, whose later semesters
typically carry these subjects alongside the core database, systems and
development courses already covered.

---

## The evidence base — read this before trusting any course code

**No paper code is asserted anywhere in this pack.** `BCA_COURSE_SEEDS` contains
zero `courseCode` values, and a test pins that
(`asserts no unverified paper code` in `functions/test/prepCatalog.test.ts`).

This is deliberate and differs from the CSE/ECE/EEE/ME/CV packs, which do carry
codes. Those packs were built against the VTU 2022 engineering scheme, a single
published document that was mirrored consistently across several sources. **BCA
is not like that.** The VTU BCA scheme was not reachable while this pack was
authored, and no single mirror was available that could be cross-checked. Rather
than invent plausible-looking codes such as `BCA101`, the pack identifies each
course by **semester and title only**, and the college maps those onto its own
paper codes.

Consequences:

- The seed documents carry **no `universityRegion`** and a `syllabusRef` is not
  set, because the shared builder only writes those when a code exists. The
  subjects still carry `semester`, `yearGroup` and `programs: ['bca']`.
- The **semester placement of each course is a candidate**, not a claim. Values
  and communication courses in particular move around between schemes.
- If a college supplies its current BCA scheme, adding verified codes is a
  small edit: set `courseCode` on the matching course seeds. The shared builder
  will then start writing `universityRegion: 'karnataka'` and a
  `Candidate VTU … · <CODE> · Semester N` syllabus reference automatically, and
  the "no unverified paper code" test should be replaced with a per-semester
  code assertion like the CSE block has.

### What was deliberately omitted

- **Semester 6 elective groups and Semester 7–8** (where the college runs a
  three-year vs four-year structure) — the elective options vary too much
  between colleges to represent without the scheme.
- **Common language and ability-enhancement courses** (English, Kannada,
  Hindi, environmental studies, constitution) — these are shared across every
  programme and are not computing content.
- **Value-added and skill courses** (internship, mini project, seminar) — these
  have no stable module map to author.
- **Any university paper code.** See above.

---

## Structurally what this pack guarantees

These are enforced by `validatePrepCatalog()` and by the test block, not by
convention:

- Exactly **5 modules per course**, numbered 1–5 in order.
- **At least 4 subtopics** per module, each with a brief of at least 20
  characters (in practice 120–300 characters of real content).
- One practice question per module: the correct answer first, exactly three
  distractors, and an explanation.
- A `keyModel`, a worked example and an exam tip per module.
- Unique subject, topic, subtopic and question IDs across the whole catalogue.
- Subject IDs prefixed `bca-`, module IDs prefixed `bca-<abbr>-mN-`, so no
  collision with CSE/ECE/EEE/ME/CV is possible.
- The supplement carries `order: 900`, no semester and a `scopeNote` that
  explicitly disclaims a syllabus mapping.
- No `undefined` values reach Firestore (the seeder would reject the write).

The lab courses' descriptions say that the five study blocks organise typical
exercises and that **the college lab sheet defines the official list**. That is
the same convention the CSE/ECE labs use.

---

## How this pack was built

Reused the shared engineering builder (`engineeringSeedHelpers.ts`) through a
thin `bcaSeedHelpers.ts` profile, exactly as CSE/ECE/EEE/ME/CV do. The CSE
output is hash-pinned in the development check script and was confirmed
unchanged by this work
(`98ba832d9d5aecfd78311f6666c8f35e7d783164`), so adding BCA cannot have altered
any existing pack.

| File | Contents |
| --- | --- |
| `functions/src/data/bcaSeedHelpers.ts` | Profile + `buildBcaCatalog` |
| `functions/src/data/bcaSeedData.ts` | Aggregator exporting `BCA_COURSE_SEEDS`, `BCA_SUBJECTS`, `SEEDED_BCA_TOPICS`, `SEEDED_BCA_QUESTIONS` |
| `functions/src/data/bcaCoreSemesters1to2.ts` | 4 courses |
| `functions/src/data/bcaCoreSemesters3to4.ts` | 6 courses |
| `functions/src/data/bcaCoreSemesters5to6.ts` | 10 courses |
| `functions/src/data/bcaCoreLabsAndSupplement.ts` | 2 labs + the supplement |

Registration: `withUniversalSupplement('bca', …)` in
`functions/src/routes/prep.ts` (`PREP_SEED_BUNDLES`), and the Prep Studio chip in
`src/modules/admin/components/PrepContentStudioTab.tsx`. Everything else — the
programme catalogue, `PREP_PROGRAM_CODES`, the public hub's
`PUBLIC_PROGRAM_CODES`, the aptitude and universal `ALL_PROGRAMS` lists, the
import-lib program map and the `computing` stream colour/label — already listed
`bca` and needed no change.

---

## Verification the college should do

1. Compare each course title and semester against the college's current BCA
   scheme and rename where it differs.
2. Add the paper codes once the scheme is in hand (see above).
3. Have a faculty member read the two labs against the college lab manuals,
   because experiment lists differ more than theory module maps do.
4. Treat the Module 5 content in Software Engineering and Networks as practice
   guidance, not as an examined specification.

---

## Not covered, and why it matters

- **No previous-year question papers for BCA.** The Drive PYQ inventory
  (`functions/src/data/prepPapers/drivePyqSources.json`) contains BBA, BSW,
  Languages and open electives only. Engineering and BCA have no seeded papers.
- **No hand-authored question bank** under `content/question-banks/`. Only BBA
  has one (22 subjects × 50 questions). The 75 BCA questions here are
  module-linked practice items, not an exam bank.
- **No slides.** Course-pack slides are a `content/courses/` concept and do not
  apply to Prep study packs.
