// integrations/course-slides/adapter.test.mjs
//
// Run: node --test integrations/course-slides/
//
// These tests lock the contract between Vriddhi Studio decks and the Vriddhi
// Engineering consumers. They assert *shape*, not prose: if the consumer's
// renderer would crash or the curator UI would show blank fields, a test fails.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCENE_ORDER,
  buildExplanationMarkdown,
  buildSlideBank,
  deckToCourseSlides,
  deckToPrepTopic,
  explainerCacheKey,
  sourceHash,
  tidy,
} from './adapter.mjs';

/** A realistic seven-scene deck, in the exact shape app.js/mergeStoryboard produces. */
function makeDeck(overrides = {}) {
  const scenes = [
    { kind: 'intro', kicker: 'TODAY’S IDEA', title: 'Price elasticity of demand', body: 'Why a small price change moves some products and not others.', narration: 'Today we look at price elasticity of demand.', steps: [] },
    { kind: 'concept', kicker: 'THE CORE IDEA', title: 'Responsiveness, not direction', body: 'Elasticity measures how much quantity reacts to a price change. It is a ratio of percentage changes, so it is unit-free.', narration: 'Elasticity is about responsiveness.', steps: [], animation: { visualType: 'concept-map', visualLabels: ['Price change', 'Quantity response', 'Unit-free ratio'], durationSeconds: 6 } },
    { kind: 'steps', kicker: 'BREAK IT DOWN', title: 'Compute it in four steps', body: 'Use the percentage method unless the question says otherwise.', narration: 'Here is the method.', steps: ['Find the change in quantity', 'Divide by the original quantity', 'Find the change in price', 'Divide and interpret the sign'], animation: { visualType: 'flow', visualLabels: ['Quantity', 'Price'], durationSeconds: 6 } },
    { kind: 'formula', kicker: 'FORMULA & KEY TERMS', title: 'Point elasticity formula', body: 'Ed = (% change in quantity demanded) / (% change in price)', narration: 'The formula is a ratio of percentages.', steps: [], animation: { visualType: 'equation', visualLabels: ['%ΔQ', '%ΔP'], durationSeconds: 6 } },
    { kind: 'example', kicker: 'APPLY THE IDEA', title: 'Worked example: coffee', body: 'A café raises filter coffee from ₹30 to ₹36 and sales fall from 200 to 170 cups. %ΔQ = -15%, %ΔP = +20%, so Ed = -0.75: inelastic.', narration: 'Let us work through the coffee example.', steps: [] },
    { kind: 'trick', kicker: 'REMEMBER IT', title: 'The revenue test', body: 'If price up and revenue up, demand is inelastic. If revenue falls, it is elastic.', narration: 'Use the revenue test.', steps: [], animation: { visualType: 'memory', visualLabels: ['Price up', 'Revenue up', 'Inelastic'], durationSeconds: 6 } },
    { kind: 'recap', kicker: 'QUICK RECAP', title: 'What to carry into the exam', body: 'Elasticity is a ratio of percentage changes; use the revenue test to check your answer.', narration: 'To recap.', steps: [] },
  ];
  const merged = scenes.map((scene) => ({ ...scene, ...(overrides[scene.kind] || {}) }));
  return { title: 'Price elasticity of demand', scenes: merged };
}

// ── course slides ───────────────────────────────────────────────────────────

test('deck converts to CourseSlide[] with the fields the renderer requires', () => {
  const { slides, warnings } = deckToCourseSlides(makeDeck(), { topicId: 'm1-t1', moduleId: 'm1' });
  assert.ok(slides.length >= 6, `expected at least 6 slides, got ${slides.length}`);
  assert.deepEqual(warnings, []);

  for (const slide of slides) {
    // Required by CourseSlide in src/shared/courses/types.ts
    assert.equal(typeof slide.id, 'string');
    assert.ok(slide.id.startsWith('m1-t1-s'), `stable id, got ${slide.id}`);
    assert.ok(slide.title && slide.title.length > 0, 'title must be non-empty');
    assert.equal(typeof slide.summary, 'string');
    assert.ok(slide.summary.length > 0, 'summary must be non-empty (list views show it)');
    assert.equal(typeof slide.explanation, 'string');
    assert.ok(slide.takeaway && slide.takeaway.length > 0, 'takeaway must be non-empty');
  }

  // Ids must be unique within the bank, or React keys collide.
  const ids = slides.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'slide ids must be unique');
});

test('visual kinds stay inside the consumer union cards|compare|flow', () => {
  const { slides } = deckToCourseSlides(makeDeck(), { topicId: 'm1-t1' });
  const allowed = new Set(['cards', 'compare', 'flow']);
  for (const slide of slides) {
    if (!slide.visual) continue;
    assert.ok(allowed.has(slide.visual.kind), `unexpected visual kind: ${slide.visual.kind}`);
    assert.ok(Array.isArray(slide.visual.items) && slide.visual.items.length > 0);
    for (const item of slide.visual.items) {
      // CourseSlideVisualItem requires BOTH title and detail.
      assert.ok(item.title && item.title.length > 0);
      assert.ok(item.detail && item.detail.length > 0, `visual item "${item.title}" missing detail`);
    }
  }
});

test('steps scene becomes an ordered flow with one item per step', () => {
  const { slides } = deckToCourseSlides(makeDeck(), { topicId: 'm1-t1' });
  const flow = slides.find((s) => s.visual?.kind === 'flow' && s.visual.items.some((i) => i.title.startsWith('Step')));
  assert.ok(flow, 'expected a flow visual built from steps');
  assert.equal(flow.visual.items.length, 4);
  assert.match(flow.visual.items[0].detail, /change in quantity/i);
  assert.match(flow.explanation, /^1\./);
});

test('output is deterministic: same deck yields byte-identical slides', () => {
  const a = deckToCourseSlides(makeDeck(), { topicId: 'm1-t1' });
  const b = deckToCourseSlides(makeDeck(), { topicId: 'm1-t1' });
  assert.deepEqual(a, b, 'adapter must not introduce nondeterminism (PR diffs stay clean)');
});

test('a missing scene warns and skips instead of inventing content', () => {
  const deck = makeDeck();
  deck.scenes = deck.scenes.filter((s) => s.kind !== 'formula');
  const { slides, warnings } = deckToCourseSlides(deck, { topicId: 'm1-t1' });
  assert.ok(warnings.some((w) => /formula/.test(w)), `expected a formula warning, got ${JSON.stringify(warnings)}`);
  assert.ok(!slides.some((s) => /formula/i.test(s.title || '') && !s.visual));
});

test('an empty deck throws rather than silently producing nothing', () => {
  assert.throws(() => deckToCourseSlides({ scenes: [] }, { topicId: 'x' }), /No usable slides/);
});

test('topicId is mandatory so the bank stays keyed correctly', () => {
  assert.throws(() => deckToCourseSlides(makeDeck(), {}), /topicId is required/);
});

test('duplicate scene kinds are rejected, not silently overwritten', () => {
  const deck = makeDeck();
  deck.scenes.push({ kind: 'concept', title: 'smuggled', body: 'x' });
  assert.throws(() => deckToCourseSlides(deck, { topicId: 'm1-t1' }), /Duplicate scene kind/);
});

test('slide bank assembles multiple topics under one module', () => {
  const { bank, warnings } = buildSlideBank('m1', [
    { topicId: 'm1-t1', deck: makeDeck() },
    { topicId: 'm1-t2', deck: makeDeck() },
  ]);
  assert.equal(bank.moduleId, 'm1');
  assert.deepEqual(Object.keys(bank.topics).sort(), ['m1-t1', 'm1-t2']);
  assert.equal(warnings.length, 0);
  // Every slide id must be scoped by its topic id.
  for (const [topicId, slides] of Object.entries(bank.topics)) {
    for (const slide of slides) assert.ok(slide.id.startsWith(topicId), `${slide.id} not scoped to ${topicId}`);
  }
});

// ── prep topics ─────────────────────────────────────────────────────────────

test('deck converts to a PrepTopicContent patch with all four required arrays', () => {
  const { patch, warnings } = deckToPrepTopic(makeDeck(), { topicId: 'm1-t1', subjectName: 'Microeconomics', moduleName: 'Demand' });

  // Required by PrepTopicContent
  assert.equal(typeof patch.explanationMd, 'string');
  assert.ok(patch.explanationMd.length > 100, 'explanation must be substantial');
  for (const field of ['formulas', 'tricks', 'howToSolve']) {
    assert.ok(Array.isArray(patch[field]), `${field} must be an array`);
    assert.ok(patch[field].length > 0, `${field} must not be empty for this deck`);
  }
  assert.deepEqual(warnings, []);
});

test('explanation markdown has headings in teaching order and no markup leaks', () => {
  const { patch } = deckToPrepTopic(makeDeck(), { topicId: 'm1-t1' });
  const md = patch.explanationMd;
  assert.match(md, /^# /);
  const order = ['## Core idea', '## How to solve', '## Formula and key terms', '## Worked example', '## Memory cue', '## Recap'];
  const positions = order.map((h) => md.indexOf(h));
  for (let i = 0; i < positions.length; i += 1) {
    assert.ok(positions[i] >= 0, `missing section ${order[i]}`);
    if (i > 0) assert.ok(positions[i] > positions[i - 1], `${order[i]} is out of order`);
  }
  // A newline inside an inline field would corrupt the Markdown structure.
  assert.ok(!/undefined|null|\[object Object\]/.test(md), 'no stringified junk in markdown');
});

test('prep patch derives sub-topic details whose titles mirror subtopics', () => {
  const { patch } = deckToPrepTopic(makeDeck(), { topicId: 'm1-t1' });
  assert.ok(Array.isArray(patch.subtopics) && patch.subtopics.length >= 2);
  assert.equal(patch.subtopicDetails.length, patch.subtopics.length, 'subtopics mirrors subtopicDetails titles');
  assert.deepEqual(patch.subtopicDetails.map((d) => d.title), patch.subtopics);
  for (const detail of patch.subtopicDetails) {
    assert.ok(detail.id.startsWith('m1-t1-st-'), `unstable subtopic id ${detail.id}`);
    assert.ok(detail.briefMd.length > 0, 'briefMd must not be empty');
  }
});

test('formula record keeps the equation verbatim and flags missing worked example', () => {
  const full = deckToPrepTopic(makeDeck(), { topicId: 'm1-t1' });
  assert.match(full.patch.formulas[0].formula, /% change in quantity demanded/);
  assert.match(full.patch.formulas[0].exampleA, /0\.75|inelastic|170/, 'worked example should carry the numbers');

  const deck = makeDeck();
  deck.scenes = deck.scenes.filter((s) => s.kind !== 'example');
  const partial = deckToPrepTopic(deck, { topicId: 'm1-t1' });
  assert.ok(partial.warnings.some((w) => /worked-example/.test(w)), 'a curator must be told the example is missing');
  assert.equal(partial.patch.formulas[0].exampleA, '', 'missing example must be blank, never invented');
});

test('howToSolve keeps step order and one record per step', () => {
  const { patch } = deckToPrepTopic(makeDeck(), { topicId: 'm1-t1' });
  assert.equal(patch.howToSolve.length, 4);
  assert.match(patch.howToSolve[0].step, /change in quantity/i);
  assert.match(patch.howToSolve[3].step, /interpret the sign/i);
  patch.howToSolve.forEach((record, i) => assert.equal(record.id, `m1-t1-step-${i + 1}`));
  // PrepHowToSolve.questionType is required by the schema.
  patch.howToSolve.forEach((record) => assert.ok(record.questionType.length > 0));
});

test('buildExplanationMarkdown accepts a scenes array directly', () => {
  const deck = makeDeck();
  const md = buildExplanationMarkdown(deck.scenes);
  assert.match(md, /## Core idea/);
});

// ── caching ─────────────────────────────────────────────────────────────────

test('cache key is content-addressing only and ignores case/whitespace', () => {
  const a = explainerCacheKey({ program: 'B.Com', subject: 'Microeconomics', module: 'Demand', topic: 'Elasticity' });
  const b = explainerCacheKey({ program: 'b.com', subject: '  microeconomics ', module: 'demand', topic: 'ELASTICITY' });
  assert.equal(a.docId, b.docId, 'capitalisation/whitespace must not split the cache');
  assert.equal(a.kind, 'explainer');
});

test('cache key changes when the source notes, model, or prompt version change', () => {
  const base = { program: 'B.Com', subject: 'Micro', module: 'Demand', topic: 'Elasticity', source: 'notes v1' };
  const k = explainerCacheKey(base);
  assert.notEqual(k.docId, explainerCacheKey({ ...base, source: 'notes v2' }).docId, 'edited source must regenerate');
  assert.notEqual(k.docId, explainerCacheKey({ ...base, model: 'gemini-3-flash' }).docId, 'model is part of the key');
  assert.notEqual(k.docId, explainerCacheKey({ ...base, promptVersion: 'explainer-v2' }).docId, 'prompt bump invalidates');
});

test('cache key never carries user identity', () => {
  const k = explainerCacheKey({ program: 'BBA', subject: 'HR', module: 'm1', topic: 'Recruitment', uid: 'student-123', email: 'a@b.c' });
  const serialized = JSON.stringify(k);
  assert.ok(!serialized.includes('student-123'), 'user id must not influence cache identity');
  assert.ok(!serialized.includes('a@b.c'), 'email must not influence cache identity');
});

test('sourceHash differing only in whitespace is identical', () => {
  assert.equal(sourceHash('a b', 'c'), sourceHash(' a  b ', 'c'));
  assert.notEqual(sourceHash('a b', 'c'), sourceHash('a b', 'd'));
});

// ── hygiene ─────────────────────────────────────────────────────────────────

test('tidy trims and caps length', () => {
  assert.equal(tidy('  hello   world  '), 'hello world');
  assert.equal(tidy('abcdef', 3), 'abc');
});

test('SCENE_ORDER matches the studio and the prep catalogue sequence', () => {
  assert.deepEqual(SCENE_ORDER, ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap']);
});
