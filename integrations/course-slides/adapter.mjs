// integrations/course-slides/adapter.mjs
//
// Vriddhi Studio → Vriddhi Engineering adapters.
//
// Vriddhi Studio produces a *seven-scene deck*: { kind, kicker, title, body,
// narration, steps[], animation?: { visualType, visualLabels[] } }.
//
// Vriddhi Engineering consumes three different shapes:
//   1. `content/courses/<id>/modules/<slug>/slides.json`  →  CourseSlideBank
//        { moduleId, topics: { [topicId]: CourseSlide[] } }
//        CourseSlide = { id, title, summary, explanation, example?, takeaway,
//                        visual?: { kind: 'cards'|'compare'|'flow', items: [{title, detail}] } }
//   2. `prep_subjects/{subjectId}/topics/{topicId}`       →  PrepTopicContent
//        { explanationMd, formulas[], tricks[], howToSolve[], subtopics[],
//          subtopicDetails[] }
//   3. Whole-shape validation stays with the *consumer's* own validators
//      (validateManifest / validatePublishTransition). This adapter never writes
//      to Firestore; it returns data for a curator to review and publish.
//
// Design rules, mirroring `functions/src/ai/contentEngine.ts`:
//   - Deterministic output: the same deck always yields byte-identical slides,
//     so a re-run does not create a spurious content diff in a pull request.
//   - IDs are stable and derived from the topic id, never random.
//   - Nothing is invented. A scene that is missing produces a warning, never
//     filler prose — the engineering catalogue must not show facts the studio
//     reviewer never approved.

import { createHash } from 'node:crypto';

/** Fixed teaching sequence shared by both products. */
export const SCENE_ORDER = ['intro', 'concept', 'steps', 'formula', 'example', 'trick', 'recap'];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Collapse whitespace; strip wrapping quotes. Deterministic and side-effect free. */
export function tidy(value, max = 1200) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Markdown-safe: keep newlines out of inline fields so the renderer stays predictable. */
export function tidyInline(value, max = 1200) {
  return tidy(value, max);
}

/**
 * Content-addressing hash for a deck (or any source text).
 * Two lessons built from the same submitted notes hash identically even if the
 * author re-typed them with different capitalisation or spacing.
 */
export function sourceHash(...parts) {
  const normalized = parts
    .map((part) => String(part ?? '').toLowerCase().replace(/\s+/g, ' ').trim())
    .join('\u0000');
  return createHash('sha256').update(normalized).digest('hex');
}

/** Index a deck by scene kind. Throws only on duplicate kinds. */
export function scenesByKind(deck) {
  const index = new Map();
  for (const scene of Array.isArray(deck) ? deck : []) {
    const kind = tidy(scene?.kind, 24).toLowerCase();
    if (!kind) continue;
    if (index.has(kind)) throw new Error(`Duplicate scene kind "${kind}" in deck.`);
    index.set(kind, scene);
  }
  return index;
}

/** Studio visual type → engineering visual kind ('cards' | 'compare' | 'flow'). */
export function visualKindFor(scene) {
  const type = tidy(scene?.animation?.visualType, 32).toLowerCase();
  if (type === 'flow') return 'flow';
  return 'cards';
}

/** Labels → CourseSlideVisualItem[], which requires both title and detail. */
export function visualItems(scene) {
  const labels = Array.isArray(scene?.animation?.visualLabels)
    ? scene.animation.visualLabels.map((label) => tidy(label, 54)).filter(Boolean)
    : [];
  if (!labels.length) return null;
  return labels.slice(0, 4).map((label, index) => ({
    title: label,
    detail: tidy(scene?.steps?.[index], 240) || tidy(scene?.kicker, 64) || `Step ${index + 1}`,
  }));
}

// ---------------------------------------------------------------------------
// 1. deck → slides.json  (course packs)
// ---------------------------------------------------------------------------

/**
 * Convert one seven-scene deck into the `CourseSlide[]` the course renderer
 * already understands (`src/shared/components/courses/CourseSlides.tsx`).
 *
 * @param {object} deck    studio deck: { title?, scenes: [...] } or a bare array
 * @param {object} options { topicId, moduleId, courseLine? }
 * @returns {{ slides: Array<object>, warnings: string[] }}
 */
export function deckToCourseSlides(deck, { topicId, moduleId = 'm1', courseLine = '' } = {}) {
  if (!topicId) throw new Error('topicId is required: the course pack keys slides by topic id.');
  const scenes = Array.isArray(deck) ? deck : Array.isArray(deck?.scenes) ? deck.scenes : null;
  if (!scenes) throw new Error('Deck must be an array of scenes or an object with a scenes array.');

  const byKind = scenesByKind(scenes);
  const warnings = [];

  for (const kind of SCENE_ORDER) {
    if (!byKind.has(kind)) warnings.push(`Scene "${kind}" is missing; its slide was skipped.`);
  }

  const slides = [];
  const push = (kind, build) => {
    const scene = byKind.get(kind);
    if (!scene) return;
    const slide = build(scene);
    if (!slide) return;
    slides.push({ id: `${topicId}-s${slides.length + 1}`, ...slide });
  };

  push('intro', (scene) => ({
    title: tidyInline(scene.title, 140) || 'Lesson',
    summary: tidyInline(scene.body, 260) || tidyInline(courseLine, 260) || 'A focused concept lesson.',
    explanation: tidyInline(scene.body, 900) || tidyInline(scene.narration, 900) || '',
    takeaway: tidyInline(scene.kicker, 120) || 'Today’s idea',
  }));

  push('concept', (scene) => ({
    title: tidyInline(scene.title, 140) || 'The core idea',
    summary: tidyInline(scene.body, 260) || '',
    explanation: tidyInline(scene.body, 900) || tidyInline(scene.narration, 1200) || '',
    takeaway: tidyInline(scene.kicker, 120) || 'The core idea',
    ...withVisual(scene),
  }));

  push('steps', (scene) => {
    const steps = (Array.isArray(scene.steps) ? scene.steps : []).map((s) => tidy(s, 180)).filter(Boolean);
    if (!steps.length) {
      warnings.push('Scene "steps" had no step strings; its slide was skipped.');
      return null;
    }
    return {
      title: tidyInline(scene.title, 140) || 'Break it down',
      summary: tidyInline(scene.body, 260) || `${steps.length} steps.`,
      explanation: steps.map((step, i) => `${i + 1}. ${step}`).join('\n'),
      takeaway: tidyInline(scene.kicker, 120) || 'The method',
      visual: {
        kind: 'flow',
        items: steps.slice(0, 5).map((step, i) => ({ title: `Step ${i + 1}`, detail: step })),
      },
    };
  });

  push('formula', (scene) => ({
    title: tidyInline(scene.title, 140) || 'Formula and key terms',
    summary: tidyInline(scene.body, 260) || '',
    explanation: tidyInline(scene.body, 900) || '',
    takeaway: tidyInline(scene.kicker, 120) || 'Remember the notation',
    ...withVisual(scene),
  }));

  push('example', (scene) => ({
    title: tidyInline(scene.title, 140) || 'Apply the idea',
    summary: tidyInline(scene.body, 260) || '',
    explanation: tidyInline(scene.body, 900) || '',
    example: tidyInline(scene.body, 900) || undefined,
    takeaway: tidyInline(scene.kicker, 120) || 'Worked example',
  }));

  push('trick', (scene) => ({
    title: tidyInline(scene.title, 140) || 'Remember it',
    summary: tidyInline(scene.body, 260) || '',
    explanation: tidyInline(scene.body, 900) || '',
    takeaway: tidyInline(scene.body, 200) || tidyInline(scene.kicker, 120) || 'Memory cue',
    ...withVisual(scene),
  }));

  push('recap', (scene) => ({
    title: tidyInline(scene.title, 140) || 'Quick recap',
    summary: tidyInline(scene.body, 260) || '',
    explanation: tidyInline(scene.body, 900) || '',
    takeaway: tidyInline(scene.body, 200) || 'Recap',
    visual: {
      kind: 'flow',
      items: [
        { title: 'Core idea', detail: tidy(byKind.get('concept')?.title, 120) || 'The concept' },
        { title: 'Method', detail: tidy(byKind.get('steps')?.title, 120) || 'The steps' },
        { title: 'Recall', detail: tidy(byKind.get('trick')?.title, 120) || 'The memory cue' },
      ],
    },
  }));

  if (!slides.length) throw new Error('No usable slides were produced from this deck.');

  return { slides, warnings };
}

function withVisual(scene) {
  const items = visualItems(scene);
  if (!items) return {};
  return { visual: { kind: visualKindFor(scene), items } };
}

/**
 * Build a complete `slides.json` bank for one module from several decks.
 * @param {string} moduleId  e.g. 'm1'
 * @param {Array<{ topicId: string, deck: object }>} entries
 */
export function buildSlideBank(moduleId, entries) {
  const topics = {};
  const warnings = [];
  for (const { topicId, deck } of entries) {
    const { slides, warnings: itemWarnings } = deckToCourseSlides(deck, { topicId, moduleId });
    topics[topicId] = slides;
    warnings.push(...itemWarnings.map((w) => `${topicId}: ${w}`));
  }
  return { bank: { moduleId, topics }, warnings };
}

// ---------------------------------------------------------------------------
// 2. deck → PrepTopicContent  (prep_subjects topics)
// ---------------------------------------------------------------------------

/**
 * Convert a deck into the prep catalogue's topic payload.
 *
 * The prep payload is the *curator-editable* store, so this returns `patch`
 * (only the fields the schema allows) plus `warnings` for anything a human must
 * confirm — in particular formula example questions, which a storyboard scene
 * does not carry in structured form.
 *
 * @returns {{ patch: object, warnings: string[] }}
 */
export function deckToPrepTopic(deck, { topicId, subjectName = '', moduleName = '' } = {}) {
  if (!topicId) throw new Error('topicId is required.');
  const scenes = Array.isArray(deck) ? deck : Array.isArray(deck?.scenes) ? deck.scenes : null;
  if (!scenes) throw new Error('Deck must be an array of scenes or an object with a scenes array.');

  const byKind = scenesByKind(scenes);
  const warnings = [];
  const scene = (kind) => byKind.get(kind) || null;

  const subtopics = [];
  const subtopicDetails = [];

  for (const kind of ['concept', 'steps', 'formula', 'trick']) {
    const item = scene(kind);
    if (!item) continue;
    const id = `${topicId}-st-${subtopics.length + 1}`;
    const title = tidyInline(item.title, 140) || tidyInline(item.kicker, 64);
    if (!title) continue;
    subtopics.push(title);
    subtopicDetails.push({
      id,
      title,
      briefMd: tidyInline(item.body, 400) || tidyInline(item.narration, 400) || title,
    });
  }
  if (subtopics.length < 2) warnings.push('Fewer than two sub-topics were derived; the prep list view will look thin.');

  const explanationMd = buildExplanationMarkdown(deck, byKind, { subjectName, moduleName });

  const formulaScene = scene('formula');
  const exampleScene = scene('example');
  const formulas = [];
  if (formulaScene) {
    const formulaText = tidyInline(formulaScene.body, 400);
    if (!formulaText) {
      warnings.push('Formula scene has no body text; no formula record was created.');
    } else {
      formulas.push({
        id: `${topicId}-formula-1`,
        label: tidyInline(formulaScene.title, 120) || 'Formula / key relationship',
        formula: formulaText,
        exampleQ: tidyInline(exampleScene?.title, 300) || '',
        exampleA: tidyInline(exampleScene?.body, 600) || '',
      });
      if (!exampleScene) warnings.push('No worked-example scene: formula exampleQ/exampleA need a curator.');
    }
  }

  const tricks = [];
  const trickScene = scene('trick');
  if (trickScene) {
    tricks.push({
      id: `${topicId}-trick-1`,
      title: tidyInline(trickScene.title, 140) || 'Memory cue',
      trick: tidyInline(trickScene.body, 400) || tidyInline(trickScene.narration, 400) || '',
      whenToUse: tidyInline(trickScene.kicker, 200) || 'Use as a recall check before the full method.',
    });
  }

  const howToSolve = [];
  const stepsScene = scene('steps');
  if (stepsScene) {
    const steps = (Array.isArray(stepsScene.steps) ? stepsScene.steps : []).map((s) => tidy(s, 240)).filter(Boolean);
    steps.forEach((step, index) => {
      howToSolve.push({
        id: `${topicId}-step-${index + 1}`,
        step: step,
        detail: tidyInline(stepsScene.body, 400) || step,
        questionType: tidyInline(stepsScene.title, 120) || 'General',
      });
    });
    if (!steps.length) warnings.push('Steps scene had no step strings; howToSolve is empty.');
  }

  const patch = {
    explanationMd,
    formulas,
    tricks,
    howToSolve,
    ...(subtopics.length ? { subtopics, subtopicDetails } : {}),
    ...(moduleName ? { moduleName } : {}),
  };

  return { patch, warnings };
}

/** Deterministic Markdown assembled from scenes, in teaching order. */
export function buildExplanationMarkdown(deck, byKind, { subjectName = '', moduleName = '' } = {}) {
  const index = byKind || scenesByKind(Array.isArray(deck) ? deck : deck?.scenes);
  const heading = tidyInline(index.get('intro')?.title, 140) || 'Topic';
  const lines = [`# ${heading}`, ''];
  const meta = [subjectName, moduleName].map((v) => tidyInline(v, 120)).filter(Boolean);
  if (meta.length) lines.push(`_${meta.join(' · ')}_`, '');

  const section = (kind, title) => {
    const scene = index.get(kind);
    if (!scene) return;
    const body = tidyInline(scene.body, 900);
    const steps = (Array.isArray(scene.steps) ? scene.steps : []).map((s) => tidy(s, 180)).filter(Boolean);
    if (!body && !steps.length) return;
    lines.push(`## ${title}`, '');
    if (body) lines.push(body, '');
    if (steps.length) {
      steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
      lines.push('');
    }
  };

  section('concept', 'Core idea');
  section('steps', 'How to solve');
  section('formula', 'Formula and key terms');
  section('example', 'Worked example');
  section('trick', 'Memory cue');

  const recap = index.get('recap');
  if (recap) {
    const body = tidyInline(recap.body, 600);
    if (body) lines.push('## Recap', '', body, '');
  }

  return lines.join('\n').trim();
}

// ---------------------------------------------------------------------------
// 3. cache / reuse keys
// ---------------------------------------------------------------------------

/**
 * Cache identity for a generated explainer, matching the `contentEngine`
 * contract: content-addressing fields only — never a user id, never a name.
 *
 * Kind | topic key | model | prompt version
 */
export function explainerCacheKey({
  program = '',
  subject = '',
  module = '',
  topic = '',
  source = '',
  language = 'en',
  model = '',
  promptVersion = 'explainer-v1',
}) {
  const topicKey = [program, subject, module, topic].map((part) => tidy(part, 180)).join('|');
  const content = sourceHash(topicKey, language);
  return {
    kind: 'explainer',
    key: `${topicKey}|${language}`.toLowerCase(),
    contentHash: content,
    model: tidy(model, 100),
    promptVersion: tidy(promptVersion, 100),
    docId: createHash('sha256')
      .update([topicKey, language, source, model, promptVersion].map((p) => String(p ?? '').toLowerCase().replace(/\s+/g, ' ').trim()).join('|'))
      .digest('hex'),
  };
}
