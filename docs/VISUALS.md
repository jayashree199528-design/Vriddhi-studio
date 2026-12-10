# Lesson diagrams

Every lesson scene draws a diagram while the narration runs. This document is
how to choose one and how to check it looks right.

## Why this exists

The first version of the storefront drew the same three abstract shapes for every
subject: an orbit for "formula", a pipeline for "steps", a ring for everything
else. A depreciation lesson and an Ohm's law lesson were visually identical, so
the animation taught nothing — the text did all the work and the canvas was
decoration.

Now each scene picks a diagram that carries the lesson's own numbers: a ₹2,00,000
machine draws its own depreciation curve, a 6 V / 2 Ω circuit shows 6 V and 2 Ω.

## Choosing a diagram

Set `animation.visualType` on a scene. `visualLabels` and `visualValues` carry
the data.

| `visualType` | Use it for | Data |
|---|---|---|
| `line-chart` / `curve` | Anything where the *shape* is the lesson: depreciation, decay, cost curves, V–I lines | `series: [{points: [[x,y],…], dashed}]`, `xLabel`, `yLabel`, `marker` |
| `bars` | Comparing quantities | `visualValues`, `visualLabels` |
| `supply-demand` | Economics | `shift: true` to draw the shifted curve |
| `circuit` | Physics | `visualLabels: ["6","2"]` = volts, ohms |
| `cash-cycle` | Working capital | `visualLabels` = collect days, pay days |
| `area-growth` | Accumulation, integral, total cost | `xLabel`, `yLabel` |
| `balance` | Accounting equation, trial balance | `visualValues: [L,R]`, `visualLabels` |
| `process` | A sequence or a convergence | `visualLabels` (2 = converging, 3–4 = chain) |
| `division` | Cell division | — |
| `formula-set` | Two or three related formulas | `visualLabels: ["SLM = (Cost − Scrap) ÷ Life", …]` |
| `flow` | Fallback for a `steps` scene | uses the scene's `steps` |

A scene with no diagram (only `body`) draws nothing and gives the copy the full
stage width. That is deliberate: an empty circle is worse than no circle.

## Checking it looks right

There is no browser in CI, so the diagrams are rendered to PNG by recording
canvas calls and replaying them through ImageMagick:

```bash
node tools/preview-visuals.js       # every diagram type → preview/*.png
```

Look at `preview/contact-sheet.png` before you ship a lesson. This is the only
way to catch the failures that matter: a wire crossing the whole circuit box, a
label colliding with a bar, a curve that should bend and does not.

## Rules the tests enforce

`lesson-visuals.test.js` runs on every push. It fails if:

- any diagram draws outside its box
- a label is set smaller than 8px, or is drawn off the box
- a long label overflows instead of being truncated, or a long *step* is
  truncated when it could have been stacked instead
- a chart does not change when its data changes (proof it is not decoration)
- a scene with nothing to draw renders an empty shape
- a `steps` scene draws its decorative labels instead of its steps

## Adding a diagram type

1. Write `drawYourThing(ctx, box, spec, progress, theme)` in `lesson-visuals.js`.
   Draw only inside `box`; animate from `progress` in 0…1.
2. Return `false` if you cannot draw anything (the caller then hides the canvas).
3. Add `case 'your-thing':` to `renderSceneDiagram` and to `VISUAL_TYPES`.
4. Add a sample to `tools/preview-visuals.js` and look at the PNG.
5. Add a geometry assertion to the test's box-bounds list.
