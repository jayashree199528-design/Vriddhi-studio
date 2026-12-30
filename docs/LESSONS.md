# From syllabus topic to animated lesson

The curriculum answers *what must be taught*. A lesson is the thing a student
actually watches. Between the two there is a pipeline, and this document is the
honest description of it — including what it cannot yet do.

## What a lesson is in this product

A lesson is a **seven-scene storyboard**. The scene sequence is fixed, because
the learner meets the same rhythm every time:

| # | Kind | Job | Visual |
|---|---|---|---|
| 1 | `intro` | one idea, stated plainly | `title` |
| 2 | `concept` | the mechanism, in words a student can repeat | `concept-map` |
| 3 | `steps` | the routine they will use in an exam | `flow` |
| 4 | `formula` | the symbols, with what each one means | `equation` |
| 5 | `example` | a worked example with real numbers | `example` |
| 6 | `trick` | the memory hook, or the common mistake | `memory` |
| 7 | `recap` | what to carry away | `recap` |

Each scene carries `explanation` (on-screen text), `narration` (spoken script),
`visualLabels` (2–4 labels, max 54 characters), `durationSeconds` (4–9) and a
`reviewNote` for the human who checks it.

The visuals are **drawn, not embedded**: `lesson-visuals.js` renders each scene
kind on a canvas from the labels, so a lesson has no images to host, no SVG to
escape and no per-topic asset pipeline. That is why diagrams stay sharp at any
size and why a lesson costs kilobytes rather than megabytes.

**Animation** is the scene's own motion plus the transition between scenes — the
canvas re-renders each frame, so the diagrams build up rather than appear.

**Video** is the honest part: a lesson plays scenes in order *with narration
audio*. There is no server-side MP4 encoder in this repository and this document
will not pretend otherwise. What you can ship today is an interactive, narrated
lesson; exporting a fixed MP4 is a separate piece of work (headless browser or
`ffmpeg`) that has not been built.

## The exemplar

`content/lessons/cs301-hashing.storyboard.json` covers **CS301 Module 4, topic
`m4-t2` — Hashing**, including a worked example with a table of size 10 and both
collision policies. It is the reference for tone, length and level of detail, and
it is deliberately marked `reviewed: false`.

```bash
node tools/lesson-backlog.js --semester=3     # see it marked as authored
node test_lessons.js                          # schema, linkage and honesty checks
```

## The backlog

A syllabus topic is not a lesson, and the curriculum has **486 topics**. The
tool enumerates them with a stable id and shows what is missing:

```bash
node tools/lesson-backlog.js                  # summary per semester
node tools/lesson-backlog.js --csv --out=backlog.csv
node tools/lesson-backlog.js --json --semester=4
```

The id is stable across reordering: `cs301-m4-t2` means CS301, module 4, topic 2.
A storyboard declares what it covers:

```json
"sourceTopic": { "curriculumId": "…-v1", "courseId": "cs301", "moduleId": "m4", "topicId": "m4-t2" }
```

If a storyboard points at a topic that no longer exists, `lesson-backlog.js`
exits non-zero and CI fails. That is the drift guard: renaming a topic without
touching its lesson is caught rather than shipped.

## Producing one lesson

1. Pick a topic from the backlog, ideally the one a student is stuck on.
2. Gather the source notes — the subtopics are the checklist, not the content.
3. Draft the seven scenes. `generateAnimatedLesson` (Gemini, already deployed)
   turns notes into a first storyboard; writing by hand is often better for the
   `example` and `trick` scenes, which are where teaching actually happens.
4. Review every scene for correctness: numbers, units, formulas, and any claim
   the source notes do not support. The prompt forbids inventing citations or
   statistics; it cannot stop a plausible-sounding error, so a person must.
5. Add the file to `content/lessons/`, set `reviewed: true` and name the
   reviewer once someone qualified has checked it.
6. Publish through the lesson builder (`staff-login.html`) → internal review →
   `publishLessonToCatalog`. A lesson reaches students only after that gate.
7. Practice questions are generated separately (`generatePracticeBank`) and are
   stripped of answers before reaching the browser.

## What "everything, all eight semesters" costs

486 topics. Realistic per-lesson effort, with AI assistance and a human reviewer:

| Work | Time |
|---|---|
| Draft seven scenes from good notes | 15–25 min |
| Correctness review and rewrites | 20–40 min |
| Practice bank + spot-check | 10–15 min |
| **Per lesson** | **45–80 min** |

So the full curriculum is **~360–650 hours** — roughly nine to fifteen weeks for
one full-time author, or one semester (60 topics, ~50–80 hours) in about two
weeks. That number is the reason this repository ships a curriculum, one
exemplary lesson and a backlog tool rather than 486 invented lessons: mass
auto-generation without review would fill the product with confident errors,
which is exactly the failure this project exists to avoid.

A defensible order of work:

1. **Semester 3 and 4** (60 topics each) — data structures, DBMS, OS, networks
   prerequisites are where students actually get stuck, and the visuals suit the
   fixed seven-scene format.
2. **Semester 5–6** — networks, TOC, compilers, AI.
3. **Semester 1–2** — mathematics and physics need more formula care per scene.
4. **Semester 7–8** — ML and projects; the highest-value lessons here are
   probably practice-heavy rather than animated.

## Honesty rules that apply to lessons

- `reviewed: false` until a named person has checked the lesson against a source.
- The curriculum coverage claim (`0 of 40 courses verified`) does not move
  because lessons exist. Lessons are content; verification is a syllabus fact.
- No lesson may claim to be from a specific university's scheme unless that
  scheme was actually used as the source.
