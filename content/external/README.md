# External seed imports (read-only source material)

Extracted from the companion repo **smanoj1813-collab/Vriddhi-engineering**
(`functions/src/data/*2026Seed.ts`, and for ECE/EEE/ME/CV the detailed `*Core*` and
`*Labs*` files) by `tools/extract-external-seed.mjs`.

Regenerate any time the source repo updates:

```
node tools/extract-external-seed.mjs [path-to-Vriddhi-engineering-checkout]
```

(default path: `external/Vriddhi-engineering` — clone the repo there first)

| File | Branch | Courses | Modules (5 topics each) |
| --- | --- | --- | --- |
| `cse-2026-seed.json` | B.Tech CSE | 42 | 210 |
| `ece-2026-seed.json` | B.Tech ECE | 46 | 230 |
| `eee-2026-seed.json` | B.Tech EEE | 46 | 230 |
| `me-2026-seed.json` | B.Tech ME | 46 | 230 |
| `cv-2026-seed.json` | B.Tech CV | 46 | 230 |

## BCA study pack (curator-authored candidate)

`bca-2026-seed.json` holds 22 BCA courses (semesters 1–6), 110 modules, one lesson
per subtopic (440 lessons). It is a curator-authored candidate pack, not an official
university scheme. It asserts no course codes. Every lesson is `sourceQuality:
curator-candidate`, and faculty must review the pack before a class uses it.
The bridging supplement (`bca-foundations-application-computing`, no semester) is
left out. Scope and evidence: `docs/BCA-CONTENT-SCOPE.md`.

## B.Com, BBA, B.Sc and placement aptitude (curator-authored candidates)

These four packs come from the companion repo's commerce, science and aptitude
data. They are converted by `tools/convert-companion-packs.js` (usage is in its
header). Each pack is `candidate`, has no course codes, and needs faculty review
before a class uses it.

| Pack | Courses | Modules | Subtopics (lessons) | Semesters |
| --- | --- | --- | --- | --- |
| `bcom-2026-seed.json` | 19 | 58 | 290 | 1–6 |
| `bba-2026-seed.json` | 20 | 31 | 155 | 1–6 |
| `bsc-2026-seed.json` | 8 | 40 | 200 | 1–4 (the source has no 5–6 B.Sc subjects) |
| `aptitude-2026-seed.json` | 3 | 56 | 310 | none: applies to every programme |

Mapping: each subject becomes a course, each topic a module, and each subtopic a
lesson. The companion sources explain each topic in one markdown piece rather than
one per subtopic, so each subtopic's brief is a run of whole sentences from that
piece, in source order. Where the topic has a "###" section per subtopic, that
section is used instead. Where a brief is thin, the source only has short formula
labels. The mapping is reported by the converter. Aptitude has its own per-subtopic
briefs, and the B.Com/BBA/B.Sc subjects that are shared between programmes are
written once per programme, so their lesson ids stay unique.

Aptitude is shown as its own shelf beside the programme chips, and every
programme's learners can open it. It is not a degree and is never offered at
signup. Aptitude lessons have no semester, so the semester selector does not show
them.

## Detailed VTU layer (ECE, EEE, ME, CV)

For these four branches, semesters 3–7 core courses and labs come from the companion
repo's detailed files (VTU 2022 codes such as `BME301`, five modules each, worked
examples and MCQs). They replace the outline courses of the same semester. Outline
courses stay where no detailed counterpart exists: electives, mini projects, open
electives, internships and capstones, and the mathematics course for ME and CV, which the
VTU scheme does not have. Semesters 1–2 and 8 are outline-only. Options such as
`BEC306C` and `BEC405A` are not seeded. Each pack's `provenance.detailedLayer` records the counts.

Module quality follows this layer: only detailed-layer modules are `detailed`; everything else
in these four packs is `outline-only`. CSE is unchanged.

## Status of this content

**Candidate outline-level material authored by the owner's team** — course names,
semesters and module names are verbatim from the college curriculum sheet;
overviews, subtopic briefs, worked examples, exam tips and practice questions are
the team's own candidate content. The five subtopics inside each module still use
the sheet's template placeholder names ("… Fundamentals / Mathematical &
Analytical Modeling / Design & Implementation / Industry Standard Practices /
Case Study & Problem Solving") and must be **renamed to concrete topics** during
lesson authoring, exactly like Module 2 of BCSE104 was.

The studio review gate (`reviewed: false` storyboards → owner review → publish)
applies to everything generated from these files.

`tools/build-catalog-seeds.js` turns these packs into one catalog lesson per
subtopic under `content/seed/{cse,ece,eee,me,cv}-2026-lessons.json` (5,609 new
lessons plus the 26 owner-approved lessons in `cse-sem1-lessons.json` = 5,635
total). Each lesson is assembled strictly from the module's own brief, overview,
`keyModel`, `workedExample`, `examTip` and `question`, with three practice
questions. Generated lessons are `status: "candidate"`: modules marked
`sourceQuality: "outline-only"` (ECE, ME and CV semesters 3–8) have no
verified formulas or worked values in the imported pack and need subject-matter
authoring before student release. `tools/seed-real-catalog.js --all` validates
and stages them with explicit approval gates (`--approve-candidates`,
`--allow-outline-only`).

## Per-module record shape (the authoring fuel)

```json
{
  "id": "cse2026-bmat101-m1",
  "title": "Matrices",
  "overview": "…module overview paragraph…",
  "subtopics": [["Topic Name", "one-paragraph brief"], … ×5],
  "keyModel": "the core formula / mental model",
  "workedExample": "fully worked example",
  "examTip": "exam-hall tip",
  "question": { "question": "…", "answer": "…", "distractors": ["…","…","…"], "explanation": "…" },
  "prerequisites": ["…"]
}
```

Course code mapping is 1:1 with our curriculum (`CSE-BMAT101` → BMAT101, …),
including the labs (`CSE-BPHYL106`, `CSE-BCSEL107`).

## BA in Economics (curator-authored candidate, six semesters)

`ba-econ-2026-seed.json` holds 8 courses across semesters 1–6, 31 modules and 139
subtopics (139 lessons). Each course is tagged with `specialisation: "economics"`,
the `university` whose syllabus it follows, and its printed `courseCode`.

| Semester | Course | University source |
| --- | --- | --- |
| 1 | Micro Economics (ECO-DSC-E1) | Owner-supplied syllabus, aligned to Mysore |
| 2 | Macro Economics (ECO-DSC-E2) | Owner-supplied syllabus, aligned to Mysore |
| 2 | Karnataka Economy (G 102 DC2.2) | Mangalore University model syllabus |
| 3 | Microeconomics (DSC-3.1) | Bengaluru City University |
| 4 | Macroeconomics (DSC-4.1) | Bengaluru City University |
| 5 | Public Economics (ECO C9) | University of Mysore |
| 5 | Development Economics (ECO C10) | University of Mysore |
| 6 | Indian Public Finance (no code printed) | University of Mysore (search excerpt; verify) |

`specialisations` lists Economics (built), History and Political Science (planned,
not built, because their syllabi have not been read). Semester III/IV alternatives,
open electives and the Vijayanagara Karnataka Economy variant are not built. Scope and
sources: `docs/BA-PROGRAMME-SCOPE.md`. Every lesson is `candidate`; faculty review
is required before a class uses it.

**Full explanations (optional).** A subtopic may carry a third element: a plain-text full
explanation (paragraphs separated by blank lines). When present, the builder uses it for
the lesson's mechanism slide and its narration, with no clipping. Subtopics without one keep
the short brief. BA Economics Semester I (ECO-DSC-E1) is the first batch with full explanations.

