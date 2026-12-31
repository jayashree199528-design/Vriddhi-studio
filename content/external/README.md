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
