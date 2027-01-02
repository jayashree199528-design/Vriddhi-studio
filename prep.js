/* Vriddhi Lesson Studio — B2C storefront client.
 *
 * Security posture: this file is untrusted by design. It never decides access;
 * it asks `getLesson` and renders whatever the server allows. Any check here is
 * a convenience (hiding a paywall early), never the enforcement.
 *
 * Kept dependency-free and readable so a storefront change can be shipped
 * without a build step during launch week.
 */
'use strict';

// ── state ───────────────────────────────────────────────────────────────────
const state = {
  auth: null,
  // Which account the shelf on screen belongs to. A shared lab machine is the
  // normal case here, not the exception: the next student must not inherit the
  // previous one's programme, last lesson or doubt history.
  accountUid: '',
  // Set when a company-prep link pinned the shelf; cleared on any chip click.
  shelfPinned: false,
  functions: null,
  user: null,
  entitlement: null,
  authMode: 'signin',
  lessons: [],
  cursor: null,
  // Prices actually in force, from listCatalog (owner overrides applied).
  plans: null,
  // Semester → module → topic drill-down state (owner request): which blocks
  // are expanded. Keys are strings; values are booleans.
  treeOpen: { sems: {}, mods: {}, subs: {}, groups: {} },
  // Translated decks already fetched this session (lessonId_lang → deck), so
  // switching languages back and forth is instant instead of another call.
  translationCache: {},
  // Scene to jump to once the next lesson finishes loading (subtopic click).
  pendingSceneIndex: 0,
  // The learner's own programme (captured at signup, owner request): when set,
  // the shelf filters to it and the other programme chips are hidden.
  myProgramme: '',
  // Normalised branch (CSE/ECE/EEE/MECH/CIVIL) — picks which syllabus
  // skeleton the drill-down merges (owner: every branch, not just CSE).
  myBranchKey: '',
  filter: '',
  // Course the learner opened (subject name within courseProgramme). Empty means
  // the course list is showing instead of lessons.
  course: '',
  courseProgramme: '',
  courseBranch: '',
  // Every published lesson card, fetched from getCatalogLessons the first time
  // a learner searches or opens the purchase sheet. Null until then: the course
  // list does not need them, and at 5,000+ lessons they were 3 MB on load.
  catalogueLessons: null,
  // Course list and free lessons from getCatalogIndex (one document read).
  index: null,
  // Branch chip (B.E. / B.Tech only). Empty means the learner's branch.
  branch: '',
  semester: '',
  // True once the learner picks a semester by hand; before that, the semester
  // they gave at signup preselects the dropdown (owner: the shelf should open
  // on the semester being bought).
  semesterTouched: false,
  query: '',
  purchase: null,
  // The lesson currently open in the sheet.
  active: null,
  scenes: [],
  sceneIndex: 0,
  speaking: false,
  pendingLessonId: null,
  // Re-explain (AI rewrite of the current scene) and the doubt solver.
  reexplain: null,
  pendingDoubt: '',
  // The lesson plays itself: when narration for a scene finishes, the next
  // scene opens and starts speaking (owner request). Toggleable.
  autoAdvance: true,
  // Recent doubts, so closing the sheet never loses the answer (owner: "why
  // can't I rewatch it once it is closed").
  doubtHistory: [],
  // Lesson language (owner: Kannada, Hindi, Tamil, Telugu, Malayalam). 'en'
  // keeps the verified English deck; anything else swaps explanation text and
  // narration for the AI translation (cached server-side, so repeats are free).
  language: 'en',
  // Translated scenes for the open lesson, when loaded: { lang, scenes }.
  translations: null,
  // practice
  practice: null,
  answers: {},
  graded: null,
  submitting: false,
  revision: null,
  // demo mode
  demo: false,
  demoToken: null,
  demoCheckout: null,
};

// The standard template, matched to the owner's reference (playful brainstorm
// deck): pure white slide, chunky near-black ink type, and ONE vivid candy
// accent per scene. The rotation gives every deck variety inside one design.
const TEMPLATE_PALETTES = [
  { bg: '#ffffff', fg: '#20242a', accent: '#ffc83d' },
  { bg: '#fffef9', fg: '#20242a', accent: '#8b5cf0' },
  { bg: '#ffffff', fg: '#241f26', accent: '#f4568f' },
  { bg: '#fffef9', fg: '#1f2a24', accent: '#17b877' },
  { bg: '#ffffff', fg: '#2a211c', accent: '#ff8a3d' },
  { bg: '#fffef9', fg: '#1f242c', accent: '#4e8fe0' },
];

// One playful character per scene kind — the template's illustration set
// (art/ ships with the site). Every lesson, seeded or AI-drafted, gets the
// same cast; the diagram, when a scene has one, stays the hero.
const MOOD_ART = {
  intro: 'art/mood-think.png',
  concept: 'art/mood-idea.png',
  formula: 'art/mood-explain.png',
  example: 'art/mood-laptop.png',
  trick: 'art/mood-celebrate.png',
  recap: 'art/mood-phone.png',
  steps: 'art/mood-explain.png',
};
// Scene kinds the illustrated cast carries instead of a diagram.
const MOOD_KINDS = new Set(['intro', 'trick', 'recap']);
const MOOD_IMAGES = {};
function preloadMoodArt() {
  if (typeof Image !== 'function') return;
  for (const src of new Set(Object.values(MOOD_ART))) {
    if (MOOD_IMAGES[src]) continue;
    const img = new Image();
    img.src = src;
    MOOD_IMAGES[src] = img;
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────
function $(id) {
  return document.getElementById(id);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function heroNote(message) {
  const el = $('heroNote');
  if (el) el.textContent = message;
}

// ── canvas scene renderer ───────────────────────────────────────────────────
/* The same seven-scene visual language as the studio, drawn with primitives.
   No model-generated markup is ever inserted into the DOM — this is the reason
   the lesson format is safe to serve to the public. */
function drawStage(canvas, scene, index, time) {
  if (!canvas || !scene) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.round(rect.width * ratio);
  const height = Math.round(rect.height * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const palette = TEMPLATE_PALETTES[index % TEMPLATE_PALETTES.length];
  const w = rect.width;
  const h = rect.height;

  ctx.save();
  // The light slide field, plus one soft accent wash so even diagram scenes
  // feel designed rather than blank.
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  const wash = ctx.createLinearGradient(w, 0, w * 0.55, h);
  wash.addColorStop(0, hexAlpha(palette.accent, 0.13));
  wash.addColorStop(1, hexAlpha(palette.accent, 0));
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, w, h);

  const drawn = drawVisual(ctx, w, h, scene, index, time, palette);
  drawSceneDecor(ctx, w, h, palette, index, drawn ? 'edge' : 'full', time);
  if (!drawn) drawMoodArt(ctx, w, h, scene, index, time);
  ctx.restore();
  return drawn || 'mood';
}

/**
 * Draw the scene's illustrated character (template art, right side) with a
 * gentle idle bob — the reference deck's pages are illustrated; the canvas
 * version breathes instead of sitting still.
 */
function drawMoodArt(ctx, w, h, scene, index, time) {
  const src = MOOD_ART[scene && scene.kind] || MOOD_ART.concept;
  const img = MOOD_IMAGES[src];
  if (!img || !img.complete || !img.naturalWidth) return;
  const bob = Math.sin((time || 0) / 900 + index) * h * 0.012;
  const size = Math.min(w * 0.36, h * 0.68);
  ctx.save();
  ctx.globalAlpha = 0.98;
  ctx.drawImage(img, w * 0.60, h - size - h * 0.04 + bob, size, size);
  ctx.restore();
}

/**
 * The standard template's doodle field — matched to the owner's reference
 * deck: sparkles, squiggles, candy blobs and a ghost scene numeral scattered
 * on the white slide. Full strength when the scene has no diagram of its own;
 * light corner confetti when a diagram carries the scene. AI-written content
 * fills the template; the template supplies the design, so every lesson from
 * every author wears the same playful look.
 */
const CANDY_COLORS = ['#ffc83d', '#8b5cf0', '#f4568f', '#ff8a3d', '#17b877'];
function drawSceneDecor(ctx, w, h, palette, index, mode, time) {
  const candy = (offset) => CANDY_COLORS[(index + offset) % CANDY_COLORS.length];
  ctx.save();
  if (mode === 'full') {
    // Ghost scene numeral, right side ("01", "02", ...).
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = palette.fg;
    ctx.font = `800 ${Math.round(h * 0.34)}px 'Segoe UI', system-ui, sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(String(index + 1).padStart(2, '0'), w * 0.96, h * 0.42);
    // Big candy blob bleeding off the bottom-left corner.
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = candy(0);
    ctx.beginPath();
    ctx.arc(-h * 0.08, h * 1.04, h * 0.30, 0, Math.PI * 2);
    ctx.fill();
    // Second blob bleeding off the top-right corner.
    ctx.globalAlpha = 0.88;
    ctx.fillStyle = candy(2);
    ctx.beginPath();
    ctx.arc(w * 1.05, h * 0.02, h * 0.20, 0, Math.PI * 2);
    ctx.fill();
    // Bold ring.
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = candy(1);
    ctx.lineWidth = Math.max(3, h * 0.02);
    ctx.beginPath();
    ctx.arc(w * 0.82, h * 0.66, h * 0.13, 0, Math.PI * 2);
    ctx.stroke();
    // Chunky rounded square, slightly rotated.
    ctx.save();
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = candy(3);
    ctx.translate(w * 0.68, h * 0.24);
    ctx.rotate(Math.PI / 9);
    roundRect(ctx, -h * 0.05, -h * 0.05, h * 0.1, h * 0.1, h * 0.03);
    ctx.fill();
    ctx.restore();
    // Squiggle along the bottom.
    ctx.globalAlpha = 0.7;
    ctx.strokeStyle = candy(4);
    ctx.lineWidth = Math.max(2, h * 0.014);
    ctx.beginPath();
    const squiggleY = h * 0.88;
    ctx.moveTo(w * 0.42, squiggleY);
    for (let i = 1; i <= 6; i += 1) {
      ctx.lineTo(w * (0.42 + i * 0.045), squiggleY + (i % 2 ? -1 : 1) * h * 0.03);
    }
    ctx.stroke();
  }
  // Confetti both modes share: sparkles, a dot, a small ring. Sparkles
  // twinkle on a slow sine so the slide feels alive without looping motion.
  const twinkle = (phase) => 0.55 + 0.45 * Math.sin((time || 0) / 480 + phase);
  drawSparkle(ctx, w * 0.93, h * 0.13, h * 0.035, candy(1), (mode === 'full' ? 0.9 : 0.6) * twinkle(1.3));
  drawSparkle(ctx, w * 0.5, h * 0.1, h * 0.022, candy(2), 0.55 * twinkle(2.1));
  ctx.globalAlpha = mode === 'full' ? 0.9 : 0.6;
  ctx.fillStyle = candy(0);
  ctx.beginPath();
  ctx.arc(w * 0.955, h * 0.86, h * 0.016, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = mode === 'full' ? 0.85 : 0.55;
  ctx.strokeStyle = candy(2);
  ctx.lineWidth = Math.max(2, h * 0.008);
  ctx.beginPath();
  ctx.arc(w * 0.05, h * 0.12, h * 0.02, 0, Math.PI * 2);
  ctx.stroke();
  drawSparkle(ctx, w * 0.035, h * 0.55, h * 0.018, candy(3), 0.5);
  ctx.restore();
}

/** Four-point sparkle — the reference deck's signature star. */
function drawSparkle(ctx, x, y, size, color, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - size);
  ctx.quadraticCurveTo(x, y, x + size, y);
  ctx.quadraticCurveTo(x, y, x, y + size);
  ctx.quadraticCurveTo(x, y, x - size, y);
  ctx.quadraticCurveTo(x, y, x, y - size);
  ctx.fill();
  ctx.restore();
}

function hexAlpha(hex, alpha) {
  const value = String(hex).replace('#', '');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

/**
 * Scenes draw inside the left copy column on the white slide — except
 * full-width charts, which draw edge to edge behind a scrim.
 */
const FULL_WIDTH_VISUALS = new Set(['line-chart', 'curve', 'supply-demand', 'area-growth', 'bars']);

/**
 * Draw the diagram for a scene. The domain diagrams live in lesson-visuals.js
 * (shared with the studio); this decides where the diagram goes, what colours
 * it uses, and how large it renders on the current stage.
 */
function drawVisual(ctx, w, h, scene, index, time, palette) {
  const visuals = window.VriddhiVisuals;
  if (!visuals) return;
  // Illustrated scenes: the template's characters carry intro, trick and
  // recap (their generic node diagrams read as placeholders — owner report),
  // while data scenes (concept, steps, formula, example) keep their real
  // diagrams. Scenes with no spec at all are always illustrated.
  if (MOOD_KINDS.has(scene.kind) || !scene.animation || !scene.animation.visualType) return null;
  const type = scene.animation.visualType;
  const animation = scene.animation;

  const theme = {
    fg: palette.fg,
    accent: palette.accent,
    dim: hexAlpha(palette.fg, 0.38),
    font: (typeof getComputedStyle === 'function' ? getComputedStyle(document.body).fontFamily : '') || 'system-ui, sans-serif',
  };

  const spec = {
    ...animation,
    visualType: type,
    visualLabels: animation.visualLabels || [],
    steps: scene.steps,
  };

  // Animate in over the first 1.6s of the scene, then hold. Looping the growth
  // forever would make every scene look like it is buffering.
  const progress = Math.min(1, time / 1600);

  const full = FULL_WIDTH_VISUALS.has(type);
  // The diagram lives strictly to the right of the copy column — the labels
  // overlapped the paragraph text when the box reached under it (owner bug
  // report), so the box starts past the copy's worst-case width.
  const box = full
    ? { x: w * 0.04, y: h * 0.16, w: w * 0.92, h: h * 0.76 }
    : { x: w * 0.56, y: h * 0.14, w: w * 0.40, h: h * 0.72 };

  if (full) {
    // Copy overlays a chart, so it needs a scrim to stay readable. On the
    // white slide the scrim is the slide colour at high alpha.
    const scrim = ctx.createLinearGradient(0, 0, w * 0.62, 0);
    scrim.addColorStop(0, hexAlpha(palette.bg, 0.94));
    scrim.addColorStop(0.72, hexAlpha(palette.bg, 0.72));
    scrim.addColorStop(1, hexAlpha(palette.bg, 0));
    ctx.save();
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Diagram stroke and label sizes were tuned for the small hero canvas;
  // scale the whole drawing up on bigger stages, but cap it — past ~1.6x the
  // labels drift outside their box and collide with the copy (owner report).
  const diagramScale = Math.max(1, Math.min(1.6, w / 420));
  ctx.save();
  if (!full) ctx.globalAlpha = 0.94;
  ctx.scale(diagramScale, diagramScale);
  const scaledBox = {
    x: box.x / diagramScale,
    y: box.y / diagramScale,
    w: box.w / diagramScale,
    h: box.h / diagramScale,
  };
  const drawn = visuals.renderSceneDiagram(ctx, scaledBox, spec, progress, theme);
  ctx.restore();
  return drawn || null;
}

// ── hero animation ──────────────────────────────────────────────────────────
const HERO_SCENES = [
  {
    kind: 'intro',
    kicker: "TODAY'S IDEA",
    title: 'Price elasticity of demand',
    body: 'Elasticity is about responsiveness, not direction: how much quantity reacts when the price moves.',
    // The first thing a visitor sees should be a real economics diagram, not a
    // ring with three words orbiting it.
    animation: { visualType: 'supply-demand', shift: true },
  },
  {
    kind: 'steps',
    kicker: 'BREAK IT DOWN',
    title: 'Four steps, every time',
    body: '',
    steps: ['Change in quantity', 'Over original quantity', 'Change in price', 'Divide and interpret'],
    animation: { visualType: 'flow' },
  },
  {
    kind: 'formula',
    kicker: 'FORMULA & KEY TERMS',
    title: 'A ratio of percentages',
    body: 'Ed = (%ΔQ demanded) ÷ (%ΔP). Because it is a ratio of percentages, it has no units.',
    animation: {
      visualType: 'formula-set',
      visualLabels: ['Ed = %ΔQ ÷ %ΔP', '|Ed| > 1 → elastic', 'no units'],
    },
  },
];

let heroFrame = null;
let heroStarted = 0;
let heroIndex = 0;

function startHero() {
  const canvas = $('heroCanvas');
  if (!canvas) return;
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const paint = () => {
    const elapsed = performance.now() - heroStarted;
    const scene = HERO_SCENES[heroIndex];
    drawStage(canvas, scene, heroIndex, elapsed);
    if (reduceMotion) return;
    heroFrame = requestAnimationFrame(paint);
  };

  const renderText = () => {
    const scene = HERO_SCENES[heroIndex];
    $('heroKicker').textContent = scene.kicker;
    $('heroKicker').style.color = '#1b1e22';
    $('heroKicker').style.background = TEMPLATE_PALETTES[heroIndex % TEMPLATE_PALETTES.length].accent;
    $('heroTitle').textContent = scene.title;
    const copy = $('heroCopy');
    const steps = $('heroSteps');
    if (scene.steps) {
      copy.hidden = true;
      steps.hidden = false;
      steps.innerHTML = scene.steps.map((step) => `<li>${esc(step)}</li>`).join('');
    } else {
      copy.hidden = false;
      steps.hidden = true;
      copy.textContent = scene.body;
    }
    const dots = $('heroDots');
    dots.innerHTML = HERO_SCENES.map((_, i) => `<span class="dot${i === heroIndex ? ' on' : ''}"></span>`).join('');
  };

  renderText();
  heroStarted = performance.now();
  paint();

  setInterval(() => {
    heroIndex = (heroIndex + 1) % HERO_SCENES.length;
    heroStarted = performance.now();
    renderText();
  }, 5200);

  window.addEventListener('resize', () => {
    startHeroFrameOnce(canvas);
  });
}

function startHeroFrameOnce(canvas) {
  const scene = HERO_SCENES[heroIndex];
  drawStage(canvas, scene, heroIndex, performance.now() - heroStarted);
}

// ── backend calls ───────────────────────────────────────────────────────────
function call(name, data = {}) {
  if (state.demo) return demoCall(name, data);
  if (!state.functions) return Promise.reject(new Error('The lesson service is not reachable.'));
  return state.functions.httpsCallable(name)(data).then((response) => response.data);
}

/**
 * Demo transport.
 *
 * The sandbox has no Firebase project, so the storefront would otherwise open
 * on an error state and be untestable by a person. `demo_server.py` mirrors the
 * callable contract and runs the same access rules through Node, so this path
 * exercises real behaviour — not a mock of it.
 *
 * It is reachable only when the page is served from localhost or the Functions
 * client is missing; a production build has neither.
 */
async function demoCall(name, data = {}) {
  const response = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(state.demoToken ? { authorization: `Bearer ${state.demoToken}` } : {}),
    },
    body: JSON.stringify(data || {}),
  });

  let payload = {};
  try {
    payload = await response.json();
  } catch (_) {
    payload = {};
  }

  if (!response.ok) {
    const error = new Error(payload.error || `Request failed (${response.status})`);
    // Shape the error like a callable rejection so friendlyError() still works.
    error.code = response.status === 401 ? 'functions/unauthenticated'
      : response.status === 403 ? 'functions/permission-denied'
      : response.status === 404 ? 'functions/not-found'
      : 'functions/internal';
    throw error;
  }
  return payload;
}

function friendlyError(error) {
  const code = error && error.code ? String(error.code) : '';
  if (code.includes('unauthenticated')) return 'Please sign in first.';
  if (code.includes('permission-denied')) return 'This account does not have access to that.';
  if (code.includes('failed-precondition')) return error.message || 'That is not available yet.';
  if (code.includes('not-found')) return 'That lesson is not available.';
  if (code.includes('resource-exhausted')) return 'Too many requests just now. Try again in a minute.';
  if (code.includes('unavailable') || code.includes('internal')) return 'The lesson service is briefly unavailable. Please retry.';
  return (error && error.message) || 'Something went wrong. Please try again.';
}

// ── catalogue ───────────────────────────────────────────────────────────────
const PROGRAMS = ['All', 'B.Com', 'B.Sc', 'BBA', 'BA', 'BCA', 'B.E. / B.Tech'];
// Undergraduate group: one top-level chip that opens its programmes as sub-chips.
// It is a view, not a catalogue programme: lessons keep their own programme.
const UG_GROUP = 'UG';
const UG_PROGRAMS = ['B.Com', 'B.Sc', 'BBA', 'BA'];
// Placement aptitude applies to every programme, so it is a shelf of its own
// beside the programme chips. It is not a programme: signup never offers it.
const APTITUDE_SHELF = 'Placement Aptitude';
const SEMESTERS = ['1', '2', '3', '4', '5', '6', '7', '8'];
// Engineering is one programme with five branches. Their lessons share module
// titles and differ only in the course code, so the shelf must pick one branch
// at a time — otherwise a CSE student sees MECH and CIVIL modules as CSE.
const BRANCH_PROGRAMME = 'B.E. / B.Tech';
const BRANCHES = ['CSE', 'ECE', 'EEE', 'MECH', 'CIVIL'];
// The signup programme list offers B.E. and B.Tech separately; both are the
// catalogue programme BRANCH_PROGRAMME. The degree is kept on the profile.
const ENGINEERING_DEGREES = ['B.E.', 'B.Tech'];
// Browse loads pages of this size until the whole branch is in memory. A branch
// has ~1,035 lessons; the old 300 cap stopped partway, so later semesters were
// missing and showed as "In production".
const CATALOGUE_PAGE = 50;
const CATALOGUE_BROWSE_CAP = 1500;

/**
 * Map a free-text branch ("CSE", "cse", "Computer Science", "ECE", "Mechanical")
 * onto a syllabus track key. Empty when nothing matches — the CSE skeleton is
 * the default because it is the branch with live lessons.
 */
function normalizeBranchKey(branch) {
  const value = String(branch || '').toUpperCase().replace(/[^A-Z ]/g, ' ').trim();
  if (!value) return '';
  if (/^CSE\b|^CS\b|COMPUTER/.test(value)) return 'CSE';
  if (/^ECE\b|ELECTRONICS/.test(value) && !/ELECTRICAL/.test(value)) return 'ECE';
  if (/^EEE\b|^EE\b|ELECTRICAL/.test(value)) return 'EEE';
  if (/^MECH\b|^ME\b|MECHANICAL/.test(value)) return 'MECH';
  if (/^CIVIL\b|^CV\b|CIVIL/.test(value)) return 'CIVIL';
  return '';
}

/**
 * Digits only, max 10 (owner request: the mobile field cannot be mistyped
 * with stray characters or an over-long number).
 */
function clampPhoneInput(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) digits = digits.slice(2);
  return digits.slice(0, 10);
}

// ── profile completion (signed-in learners without a captured profile) ──────
/**
 * Google sign-in skips the lead-capture form, and accounts created before
 * programme scoping existed have no programme on file — so their shelf looks
 * exactly like the signed-out page (owner complaint). This banner is the
 * signed-in-only element that fixes both: complete the profile once and the
 * shelf scopes to their programme.
 */
function renderProfileBanner() {
  const banner = $('profileBanner');
  if (!banner) return;
  let done = false;
  try {
    done = Boolean(window.localStorage && window.localStorage.getItem('vriddhiProfileDone'));
  } catch (_) { /* private mode: show the banner for the session */ }
  banner.hidden = !(state.user && !done && !state.myProgramme);
}

function markProfileComplete() {
  try {
    if (window.localStorage) window.localStorage.setItem('vriddhiProfileDone', '1');
  } catch (_) { /* private mode */ }
  renderProfileBanner();
}

function dismissProfileBanner() {
  markProfileComplete();
  toast('You can complete your profile anytime from Account.');
}

/** Reuse the auth dialog as a profile-completion form (email/password hidden). */
function openProfileDialog() {
  state.authMode = 'profile';
  const title = $('authTitle');
  if (title) title.textContent = 'Complete your profile';
  const submit = $('authSubmit');
  if (submit) submit.textContent = 'Save & personalise';
  const hide = (id) => { const el = $(id); if (el) el.hidden = true; };
  hide('authSocialBlock');
  hide('authEmailField');
  hide('authPasswordField');
  hide('authAltBlocks');
  const profile = $('profileFields');
  if (profile) profile.hidden = false;
  const error = $('authError');
  if (error) error.textContent = '';
  openAuth(undefined, true);
}

/** Restore the auth dialog to its default sign-in shape. */
function resetAuthDialog() {
  const show = (id) => { const el = $(id); if (el) el.hidden = false; };
  show('authSocialBlock');
  show('authEmailField');
  show('authPasswordField');
  show('authAltBlocks');
  const error = $('authError');
  if (error) error.textContent = '';
}

/** The branch the shelf is showing, or '' outside the engineering programme. */
function activeBranch() {
  // No branch chosen means every branch is visible (drill-down by branch). A
  // signed-in learner whose profile names a branch sees only that branch.
  if (state.filter !== BRANCH_PROGRAMME) return '';
  return state.branch || (BRANCHES.includes(state.myBranchKey) ? state.myBranchKey : '');
}

/** A learner whose profile names a branch sees only that branch (owner: no other branches on their shelf). */
function scopedBranch() {
  if (state.myProgramme !== BRANCH_PROGRAMME) return '';
  return BRANCHES.includes(state.myBranchKey) ? state.myBranchKey : '';
}

function renderBranchChips() {
  const own = scopedBranch();
  if (own) {
    return `<span class=\"scope-note\">Your branch</span><button class=\"chip\" type=\"button\" aria-pressed=\"true\" title=\"Your branch, captured at signup\">${esc(own)}</button>`;
  }
  const current = activeBranch();
  const chips = BRANCHES.map((branch) => `<button class="chip" type="button" aria-pressed="${current === branch}" onclick="setBranch(${esc(JSON.stringify(branch))})">${esc(branch)}</button>`).join('');
  return `<span class="scope-note">Branch</span>${chips}`;
}

function programChip(label, value, active) {
  return `<button class="chip" type="button" aria-pressed="${active}" onclick="setFilter(${esc(JSON.stringify(value))})">${esc(label)}</button>`;
}

function renderUgChips() {
  const current = state.filter;
  return `<span class="scope-note">UG programmes</span>${programChip('All UG', UG_GROUP, current === UG_GROUP)}`
    + UG_PROGRAMS.map((programme) => programChip(programme, programme, current === programme)).join('');
}

/**
 * Placement Aptitude is browsable by every programme, and it used to be the one
 * shelf a student could read but never buy: the subject list existed inside the
 * purchase dialog, but nothing on the aptitude shelf said "unlock this" (owner
 * report). This bar is that sentence, with both honest options on it.
 */
function renderShelfOffer() {
  const el = $('shelfOffer');
  if (!el) return;
  if (state.filter !== APTITUDE_SHELF) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const subjects = new Set();
  for (const lesson of knownLessons()) {
    if (lesson.program === APTITUDE_SHELF && lesson.subject) subjects.add(lesson.subject);
  }
  const count = knownLessons().filter((lesson) => lesson.program === APTITUDE_SHELF).length;
  const all = planPriceLabel('semester');
  const one = planPriceLabel('subject_pass');
  const shape = count
    ? `${subjects.size || 3} subjects · ${count} lessons`
    : 'Quantitative, reasoning and verbal';
  el.hidden = false;
  el.innerHTML = `
    <div class="shelf-offer-copy">
      <b>Placement Aptitude — ${esc(shape)}</b>
      <p>Open to every programme. Unlock the whole shelf with the ${esc(planDisplayName('semester'))}
      (${esc(all.price)} ${esc(all.unit)}), or take one subject with the ${esc(planDisplayName('subject_pass'))}
      (${esc(one.price)} ${esc(one.unit)}).</p>
    </div>
    <div class="shelf-offer-actions">
      <button class="btn btn-sm" type="button" onclick="startPurchase('semester', { programme: ${esc(JSON.stringify(APTITUDE_SHELF))} })">Unlock all aptitude</button>
      <button class="btn btn-ghost btn-sm" type="button" onclick="startPurchase('subject_pass')">One subject</button>
    </div>`;
}

function renderFilters() {
  const el = $('filters');
  const aptitudeChip = `<button class="chip" type="button" aria-pressed="${state.filter === APTITUDE_SHELF}" title="Quantitative, reasoning and verbal aptitude. Open to every programme." onclick="setFilter(${esc(JSON.stringify(APTITUDE_SHELF))})">${esc(APTITUDE_SHELF)}</button>`;
  // Programme scoping (owner request): a student mapped to a programme at
  // signup sees only their programme — other programmes' chips are hidden.
  // Placement aptitude stays reachable from the scoped shelf.
  if (state.myProgramme && PROGRAMS.includes(state.myProgramme)) {
    const onAptitude = state.filter === APTITUDE_SHELF;
    el.innerHTML = `<button class="chip" type="button" aria-pressed="${!onAptitude}" title="Your programme, captured at signup" onclick="setFilter(${esc(JSON.stringify(state.myProgramme))})">${esc(state.myProgramme)}</button>`
      + aptitudeChip
      + `<span class="scope-note">${onAptitude ? 'Open to every programme' : 'Showing your programme only'}</span>`
      + (!onAptitude && state.myProgramme === BRANCH_PROGRAMME ? renderBranchChips() : '');
    renderShelfOffer();
    return;
  }
  const onUg = state.filter === UG_GROUP || UG_PROGRAMS.includes(state.filter);
  el.innerHTML = programChip('All', '', state.filter === '')
    + programChip('UG', UG_GROUP, onUg)
    + programChip('BCA', 'BCA', state.filter === 'BCA')
    + programChip(BRANCH_PROGRAMME, BRANCH_PROGRAMME, state.filter === BRANCH_PROGRAMME)
    + aptitudeChip
    + (onUg ? renderUgChips() : '')
    + (state.filter === BRANCH_PROGRAMME ? renderBranchChips() : '');
  renderShelfOffer();
}

/**
 * Apply the learner's captured programme (owner request: a CSE student should
 * never browse B.Com lessons). Persists locally, scopes the shelf, reloads.
 */
function applyProfileProgramme(profile) {
  const programme = String((profile && profile.programme) || '').trim();
  const branchKey = normalizeBranchKey(profile && profile.branch);
  if (branchKey) {
    state.myBranchKey = branchKey;
    state.branch = branchKey;
    try {
      if (window.localStorage) window.localStorage.setItem('vriddhiBranchKey', branchKey);
    } catch (_) { /* private mode */ }
  }
  if (!PROGRAMS.includes(programme)) {
    renderFilters();
    renderCatalogue();
    return;
  }
  state.myProgramme = programme;
  try {
    if (window.localStorage) window.localStorage.setItem('vriddhiProgramme', programme);
  } catch (_) { /* private mode: the scoping lives for the session */ }
  // A company-prep link pinned the shelf deliberately; the profile must not
  // yank the student back to their own programme mid-practice.
  if (!state.shelfPinned) state.filter = programme;
  state.course = '';
  state.courseProgramme = '';
  state.courseBranch = '';
  state.cursor = null;
  state.lessons = [];
  renderFilters();
  loadCatalogue(true);
}

/**
 * Restore the signed-in learner's saved profile (programme, branch, semester) on
 * every sign-in. Before this, scoping was applied only at signup, so a later
 * sign-in showed the unscoped shelf.
 */
/**
 * localStorage keys that belong to a PERSON, not to the browser.
 *
 * A college lab computer is shared, and the storefront used to carry one
 * student's programme, last opened lesson, doubt history and "profile done" flag
 * straight into the next one's session. Preferences (language, auto-play) are
 * device settings and deliberately survive.
 */
const DEVICE_KEYS = ['vriddhiProfileDone', 'vriddhiLastLesson', 'vriddhiDoubts', 'vriddhiProgramme', 'vriddhiBranchKey'];

function forgetPersonScopedState() {
  try {
    if (window.localStorage && typeof window.localStorage.removeItem === 'function') {
      for (const key of DEVICE_KEYS) window.localStorage.removeItem(key);
    }
  } catch (_) { /* private mode: nothing was stored */ }
}

/**
 * The shelf is a person's programme, not the device's. When the account on the
 * page changes, everything scoped to the previous one is dropped before the new
 * learner's profile arrives — otherwise a fresh account (Google sign-in carries
 * no profile at all) landed on whatever shelf the last person had clicked,
 * "Placement Aptitude" included.
 *
 * Returns true when the account actually changed.
 */
function adoptAccount(user) {
  const uid = user ? String(user.uid || '') : '';
  if (uid === state.accountUid) return false;
  state.accountUid = uid;
  forgetPersonScopedState();
  state.myProgramme = '';
  state.myBranchKey = '';
  state.branch = '';
  // A company-prep link pinned the shelf on purpose; signing in must not undo the
  // page the student deliberately opened.
  if (!state.shelfPinned) state.filter = '';
  state.semester = '';
  state.course = '';
  state.courseProgramme = '';
  state.courseBranch = '';
  state.query = '';
  state.lessons = [];
  state.cursor = null;
  state.treeOpen = { sems: {}, mods: {}, subs: {}, groups: {} };
  const find = $('findInput');
  if (find) find.value = '';
  renderFilters();
  return true;
}

/**
 * Make sure this account has a lead row, even without a completed profile.
 *
 * Best effort and idempotent: the server writes the row from the verified token,
 * so nothing here can invent a phone number, and calling it on every sign-in
 * costs one read. A failure is logged rather than shown — a student must never be
 * blocked from lessons because the owner's calling list is behind.
 */
let leadRecordedFor = '';
async function recordAccountLead() {
  const uid = (state.user && state.user.uid) || '';
  if (!uid || leadRecordedFor === uid) return;
  leadRecordedFor = uid;
  try {
    await call('ensureMyLead', {});
  } catch (error) {
    console.warn('Lead row not written:', (error && error.message) || error);
    leadRecordedFor = '';
  }
}

async function restoreLearnerProfile() {
  if (!state.user || state.authMode === 'profile') return;
  let data;
  try {
    data = await call('getMyProfile', {});
  } catch (_) {
    return;
  }
  const profile = data && data.profile;
  if (!profile) {
    // No profile on file: Google sign-in never fills the form, and a signup whose
    // profile save failed silently leaves nothing behind. The account itself is
    // real and the owner needs to reach that student, so the lead row is written
    // from the verified token before anything else.
    recordAccountLead();
    return;
  }
  if (!profile.programme) return;
  const branchKey = normalizeBranchKey(profile.branch);
  // Reload whenever the shelf on screen is not the saved profile's scope, not
  // only when the stored values differ. A returning learner's remembered values
  // can match while the lessons on screen were loaded unscoped.
  const wanted = `${profile.programme}|${branchKey || ''}`;
  if (wanted !== catalogueScope()) applyProfileProgramme(profile);
  if (profile.semester) applyProfileSemester(profile);
}

function setFilter(value) {
  state.filter = value;
  state.shelfPinned = false;
  state.course = '';
  state.courseProgramme = '';
  state.courseBranch = '';
  state.cursor = null;
  state.lessons = [];
  renderFilters();
  loadCatalogue(true);
}

/** Show one branch's modules only (owner: CSE must not show MECH modules). */
function setBranch(value) {
  const branch = BRANCHES.includes(value) ? value : '';
  if (!branch || branch === activeBranch()) return;
  state.branch = branch;
  state.course = '';
  state.courseProgramme = '';
  state.courseBranch = '';
  state.cursor = null;
  state.lessons = [];
  state.treeOpen = { sems: {}, mods: {}, subs: {}, groups: {} };
  renderFilters();
  loadCatalogue(true);
}

/** Semester is a real Firestore filter; the select writes to it directly. */
function setSemester(value) {
  state.semesterTouched = true;
  state.semester = /^\d{1,2}$/.test(String(value || '').trim()) ? String(value).trim() : '';
  // The whole branch is already on the page, so the semester narrows it without
  // a new request. (A server-side semester filter left the other semesters
  // empty, and the skeleton showed them as "In production".)
  renderCatalogue();
}

// ── pass coverage (display mirror of the server's decideLessonAccess) ───────
//
// The SERVER decides at open time — getLesson runs decideLessonAccess and its
// answer is final. These helpers only decide what the shelf SHOWS, so a
// learner can see which cards sit outside their pass before tapping. If the
// mirror and the server ever disagree, the server wins and this is a
// convenience, never the enforcement.
function coversLesson(account, lesson) {
  if (!account || !account.active) return false;
  const lessonSource = lesson || {};
  if (account.scope === 'all') return true;
  if (account.scope === 'subject') {
    const target = String(account.scopeSubject || '').trim().toLowerCase();
    if (!target) return false;
    return target === String(lessonSource.subject || '').trim().toLowerCase();
  }
  if (account.scope === 'programme') {
    const programme = String(account.scopeProgramme || '').trim().toLowerCase();
    if (!programme) return false;
    const lessonProgramme = String(lessonSource.program || lessonSource.programme || '').trim().toLowerCase();
    if (programme !== lessonProgramme) return false;
    // A semester pass is scoped to one semester when the purchase recorded one;
    // a lesson with no semester metadata must not become unopenable.
    const semester = String(account.scopeSemester || '').trim();
    const lessonSemester = String(lessonSource.semester || '').trim();
    if (semester && lessonSemester && semester !== lessonSemester) return false;
    return true;
  }
  return false;
}

/** The shelf ribbon for one card, or null when the shelf says nothing. */
function passBadgeFor(account, lesson) {
  if (!account || !account.active || account.scope === 'none') return null;
  return coversLesson(account, lesson)
    ? { cls: 'covered', label: 'In your pass' }
    : { cls: 'locked', label: lesson && lesson.semester && account.scopeSemester
      ? `Semester ${lesson.semester} pass`
      : 'Outside your pass' };
}

/**
 * The one-line banner above the shelf while a semester filter is on: a
 * semester-pass holder is told plainly whether the browsed semester is theirs
 * (owner: "restrict other semester content if the student buys 1 sem" — the
 * restriction must be visible while browsing, not only on click).
 */
function renderPassBanner() {
  const el = $('passBanner');
  if (!el) return;
  const account = state.entitlement;
  const applies = state.user && account && account.active
    && account.scope === 'programme' && state.semester && account.scopeSemester;
  if (!applies) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const browsed = String(state.semester);
  const scoped = String(account.scopeSemester);
  if (browsed === scoped) {
    el.innerHTML = `<strong>Semester ${esc(browsed)} is in your pass ✓</strong><span>Everything on this shelf opens with your current plan.</span>`;
    el.hidden = false;
    return;
  }
  el.innerHTML = `<strong>You’re browsing Semester ${esc(browsed)} — your pass covers Semester ${esc(scoped)}.</strong>`
    + `<span>Lessons outside your semester open with the Semester ${esc(browsed)} pass.</span>`
    + `<button class="btn btn-primary btn-sm" type="button" onclick="scrollToPlans()">See the Semester ${esc(browsed)} pass</button>`;
  el.hidden = false;
}

/**
 * Preselect the shelf's semester dropdown from the semester the learner gave
 * at signup — but never override a choice they already made by hand.
 */
function applyProfileSemester(profile) {
  const semester = Number(profile && profile.semester);
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) return;
  if (state.semesterTouched) return;
  state.semesterTouched = true;
  state.semester = String(semester);
  const select = $('semesterSelect');
  if (select) select.value = state.semester;
  // The whole branch is loaded once; the semester narrows the page, so this
  // never refetches. Render now only if lessons are already on the page.
  if (state.lessons.length) renderCatalogue();
}

/** Keyword search runs on loaded lessons (Firestore has no substring query). */
function matchesQuery(lesson, query) {
  const term = String(query || '').trim().toLowerCase();
  if (!term) return true;
  return [lesson?.topic, lesson?.subject, lesson?.program, lesson?.module, lesson?.summary]
    .some((field) => String(field || '').toLowerCase().includes(term));
}

function applyFind(event) {
  if (event && event.preventDefault) event.preventDefault();
  const input = $('findInput');
  state.query = input ? input.value.trim() : '';
  refreshSearch();
  renderCatalogue();
  scrollToCatalogue();
}

function clearFind() {
  state.query = '';
  const input = $('findInput');
  if (input) input.value = '';
  refreshSearch();
  renderCatalogue();
}

/**
 * "I could not find this" — recorded, deduped and counted on the server.
 *
 * The page never generates a lesson. Writing one needs a reviewed draft and a
 * human decision, so the honest promise is "it is on the list", and the promise
 * is only made when the write actually succeeded.
 */
async function askForLesson() {
  const topic = String(state.query || '').trim();
  const note = $('askNote');
  const button = $('askForLesson');
  if (!topic) return;
  if (!state.user) {
    // A request nobody can attribute is a request nobody can weigh.
    openAuth('Sign in so we can count your request, then tap Ask again.');
    if (note) note.textContent = 'Sign in, then tap “Ask for this lesson” again.';
    return;
  }
  if (button) button.disabled = true;
  if (note) note.textContent = 'Sending…';
  try {
    const result = await call('requestLesson', {
      topic,
      programme: state.myProgramme || (state.filter === BRANCH_PROGRAMME ? state.courseProgramme : state.filter) || '',
      subject: state.course || '',
      semester: state.semester || '',
    });
    if (note) {
      if (result.status === 'added') {
        note.textContent = 'This lesson exists now — clear the search to see it.';
      } else if (result.alreadyAsked && result.count <= 1) {
        note.textContent = 'On the list. We work down it in order of how many students asked.';
      } else {
        const students = Number(result.count) || 1;
        note.textContent = `On the list — ${students} student${students === 1 ? ' has' : 's have'} asked for this.`;
      }
    }
    if (button) {
      button.textContent = 'Asked';
      button.disabled = true;
    }
  } catch (error) {
    if (note) note.textContent = friendlyError(error);
    if (button) button.disabled = false;
  }
}

/**
 * Search on a course view runs over the course index (one read, already
 * loaded for the browse page), not over every lesson. Hits become the shelf's
 * lessons, so the cards keep their badges.
 */
function searchHits() {
  const index = Array.isArray(state.catalogueLessons)
    ? state.catalogueLessons
    : (state.index && Array.isArray(state.index.lessons) ? state.index.lessons : []);
  // On All, search reaches every programme (engineering included, since a
  // search hit names its programme). Other chips keep their own scope.
  const branch = state.filter === BRANCH_PROGRAMME ? activeBranch() : '';
  return index.filter(lesson => (state.filter === '' || courseScopeAllows(lesson.program))
    && (!branch || branchKeyOf(lesson) === branch)
    && matchesQuery(lesson, state.query));
}

/**
 * The same query across every programme, ignoring the chip and branch filters.
 * Used only to tell "you are looking in the wrong shelf" apart from "we do not
 * have this lesson", because only the second one is worth asking the owner for.
 */
function globalSearchHits() {
  const index = Array.isArray(state.catalogueLessons)
    ? state.catalogueLessons
    : (state.index && Array.isArray(state.index.lessons) ? state.index.lessons : []);
  if (!state.query) return [];
  return index.filter(lesson => matchesQuery(lesson, state.query));
}

function refreshSearch() {
  if (!isCourseView() || state.course) return;
  if (!state.query) {
    state.lessons = [];
    return;
  }
  if (Array.isArray(state.catalogueLessons)) {
    state.lessons = searchHits();
    return;
  }
  if (state.index) {
    // The course list arrived without the lesson cards: fetch them now, once.
    state.lessons = searchHits();
    const query = state.query;
    loadCatalogLessons().then(() => {
      if (state.query !== query || state.course || !isCourseView()) return;
      state.lessons = searchHits();
      renderCatalogue();
    }).catch(() => {});
    return;
  }
  const query = state.query;
  loadCatalogIndex().then((data) => {
    if (state.query !== query || state.course || !isCourseView()) return;
    state.index = data;
    state.lessons = searchHits();
    renderCatalogue();
    // The course list has no lesson cards; search does. Fetch them once.
    return loadCatalogLessons().then(() => {
      if (state.query !== query || state.course || !isCourseView()) return;
      state.lessons = searchHits();
      renderCatalogue();
    });
  }).catch(() => {});
}

function renderCatalogueInfo(count) {
  const info = $('catalogueInfo');
  if (!info) return;
  const parts = [];
  if (state.filter) parts.push(state.filter);
  if (activeBranch()) parts.push(`${activeBranch()} branch`);
  if (state.semester && state.filter !== APTITUDE_SHELF) parts.push(`Semester ${state.semester}`);
  const scope = parts.length ? ` in ${parts.join(' · ')}` : '';
  if (state.query) {
    info.innerHTML = `${count} matching lesson${count === 1 ? '' : 's'} for “${esc(state.query)}” from the lessons loaded${scope}. <button class="btn btn-ghost btn-sm" type="button" onclick="clearFind()" style="min-height:0;padding:0 4px;text-decoration:underline">Clear search</button>`;
  } else {
    info.textContent = `${count} lesson${count === 1 ? '' : 's'} loaded${scope}.`;
  }
}

/**
 * Browse cost guard. Every chip click re-requested the whole catalogue (the
 * browse tree pages to the cap), so each click re-billed up to 1,500 reads.
 * Pages are cached in memory for a short time, keyed by what was asked for.
 * The cache holds promises, so requests that are still in flight are shared,
 * and a failed request is dropped so the next attempt goes to the server.
 */
const CATALOGUE_CACHE_TTL_MS = 10 * 60 * 1000;
const catalogueCache = new Map();

function listCatalogCached(params) {
  const key = JSON.stringify([params.program || '', params.subject || '', params.branch || '', params.cursor || '', params.limit || 0]);
  const hit = catalogueCache.get(key);
  if (hit && Date.now() - hit.at < CATALOGUE_CACHE_TTL_MS) return hit.promise;
  const promise = call('listCatalog', params);
  catalogueCache.set(key, { at: Date.now(), promise });
  promise.catch(() => {
    if (catalogueCache.get(key)?.promise === promise) catalogueCache.delete(key);
  });
  return promise;
}

// ── course-first browse ─────────────────────────────────────────────────────
//
// Browse no longer loads the whole catalogue. The All, UG, BCA and Aptitude
// views show the course list (one read: getCatalogIndex) and three free lessons.
// A learner opens a course, and only that course's lessons are read. The B.E.
// chip stays on the branch path, because subjects repeat across branches.

const INDEX_CACHE_TTL_MS = 10 * 60 * 1000;
let catalogIndexCache = null;

function loadCatalogIndex() {
  if (catalogIndexCache && Date.now() - catalogIndexCache.at < INDEX_CACHE_TTL_MS) return catalogIndexCache.promise;
  const promise = call('getCatalogIndex', {});
  catalogIndexCache = { at: Date.now(), promise };
  promise.catch(() => {
    if (catalogIndexCache && catalogIndexCache.promise === promise) catalogIndexCache = null;
  });
  return promise;
}

// Every lesson card, for search and the purchase sheet's subject list. Fetched
// on demand and cached for the session: the browse page itself never needs it.
const CATALOGUE_LESSONS_TTL_MS = 10 * 60 * 1000;
let catalogLessonsCache = null;

function loadCatalogLessons() {
  if (Array.isArray(state.catalogueLessons)) return Promise.resolve(state.catalogueLessons);
  if (catalogLessonsCache && Date.now() - catalogLessonsCache.at < CATALOGUE_LESSONS_TTL_MS) return catalogLessonsCache.promise;
  const promise = call('getCatalogLessons', {})
    .then((data) => {
      const lessons = Array.isArray(data.lessons) ? data.lessons : [];
      state.catalogueLessons = lessons;
      return lessons;
    });
  catalogLessonsCache = { at: Date.now(), promise };
  promise.catch(() => {
    if (catalogLessonsCache && catalogLessonsCache.promise === promise) catalogLessonsCache = null;
  });
  return promise;
}

/** True when the shelf shows courses (everything except the B.E. branch shelf). */
function isCourseView() {
  // Every shelf is course-first now, engineering included: the course list comes
  // from the index, and lessons load only when a course opens.
  return true;
}

/** The branch of an engineering lesson or course, upper-cased ('' for others). */
function branchKeyOf(value) {
  return String((value && value.branch) || '').trim().toUpperCase();
}

/** Identity of a course across programme, branch and subject (subjects repeat across branches). */
function courseIdentity(program, branch, subject) {
  return `${program}\u0000${branch || ''}\u0000${subject}`;
}

/** Which programmes a course list shows for the chip on screen. */
function courseScopeAllows(programme) {
  if (programme === BRANCH_PROGRAMME) return state.filter === BRANCH_PROGRAMME;
  if (state.filter === UG_GROUP) return UG_PROGRAMS.includes(programme);
  if (state.filter === '') return true;
  if (state.filter === APTITUDE_SHELF) return programme === APTITUDE_SHELF;
  return programme === state.filter;
}

/** The programme and branch the shelf is scoped to right now. */
function catalogueScope() {
  return `${state.filter || ''}|${activeBranch() || ''}`;
}

/** Stale-response guard: a response is shown only if its view is still on screen. */
function viewScope() {
  return `${catalogueScope()}#${state.course}#${state.courseProgramme}#${state.courseBranch}`;
}

async function loadCatalogue(reset = false) {
  const body = $('catalogueBody');
  if (reset) {
    body.innerHTML = '<div class="state"><strong>Loading the catalogue…</strong><p>Fetching courses.</p></div>';
  }
  const scope = viewScope();
  try {
    if (isCourseView() && !state.course) {
      const data = await loadCatalogIndex();
      if (scope !== viewScope()) return;
      state.index = data;
      if (Array.isArray(data.plans)) {
        state.plans = data.plans;
        renderPlans();
      }
      renderCatalogue();
      return;
    }
    if (state.course) {
      // One course: its subject across programmes, then kept to this programme.
      // Bounded by the subject's size, and cached for a short time.
      const fetched = [];
      let cursor;
      do {
        const data = await listCatalogCached({ limit: CATALOGUE_PAGE, subject: state.course, cursor: cursor || undefined });
        if (scope !== viewScope()) return;
        fetched.push(...(data.lessons || []));
        if (Array.isArray(data.plans)) {
          state.plans = data.plans;
          renderPlans();
        }
        cursor = data.nextCursor;
      } while (cursor && fetched.length < CATALOGUE_BROWSE_CAP);
      if (scope !== viewScope()) return;
      state.lessons = fetched.filter(lesson => String(lesson.program || '') === state.courseProgramme
        && (!state.courseBranch || branchKeyOf(lesson) === state.courseBranch));
      state.cursor = null;
      renderCatalogue();
      return;
    }
    // Every shelf is course-first (isCourseView is always true), so nothing below
    // this point loads lessons for the list.
    renderCatalogue();
  } catch (error) {
    if (scope !== viewScope()) return;
    body.innerHTML = `
      <div class="state">
        <strong>The catalogue could not load.</strong>
        <p>${esc(friendlyError(error))}</p>
      </div>`;
  }
}

/** Open one course: load only its lessons. */
function openCourse(programme, subject, branch = '') {
  state.courseProgramme = String(programme || '');
  state.courseBranch = String(branch || '').toUpperCase();
  state.course = String(subject || '');
  state.cursor = null;
  state.lessons = [];
  state.query = '';
  const input = $('findInput');
  if (input) input.value = '';
  loadCatalogue(true);
  scrollToCatalogue();
}

/** Back to the course list. */
function closeCourse() {
  state.course = '';
  state.courseProgramme = '';
  state.courseBranch = '';
  state.cursor = null;
  state.lessons = [];
  state.treeOpen = { sems: {}, mods: {}, subs: {}, groups: {} };
  loadCatalogue(true);
}

function courseBackHtml() {
  if (!state.course) return '';
  return `<div class="course-head">
      <button class="btn btn-ghost btn-sm" type="button" onclick="closeCourse()">← All courses</button>
      <strong>${esc(state.course)}</strong>
      <span class="dot-sep"></span><span>${esc(state.courseProgramme)}${state.courseBranch ? ` · ${esc(state.courseBranch)}` : ''}</span>
    </div>`;
}

/**
 * Semester counts per course, read from the lesson cards the index already
 * carries: { "program\u0000subject" -> { "3": 2, "4": 1 } }. No extra read.
 */
/**
 * Semester histogram per course, straight from the index's course rows — the
 * server keeps the counts alongside the course, so the shelf does not need every
 * lesson card to know how many lessons Semester 3 has.
 */
function courseSemesterCounts(groups) {
  const counts = new Map();
  for (const group of groups || []) {
    for (const course of group.courses || []) {
      const bySemester = course.bySemester && typeof course.bySemester === 'object' ? course.bySemester : {};
      if (!Object.keys(bySemester).length) continue;
      counts.set(courseIdentity(group.program, course.branch, course.subject), bySemester);
    }
  }
  return counts;
}

/** "Semester 3, 4" for a course, or '' when its lessons carry no semester. */
function semesterLabel(bySemester) {
  const semesters = Object.keys(bySemester || {}).sort((a, b) => Number(a) - Number(b));
  return semesters.length ? `Semester ${semesters.join(', ')}` : '';
}

/** One course as a compact row (a list, not a box: the page stays short). */
function courseRowHtml(program, course) {
  if (course.production) {
    return `<li>
      <div class="course-row pending">
        <span class="course-name">${esc(course.subject)}</span>
        <span class="course-meta">Semester ${esc(course.semester)} · <span class="tag">In production</span></span>
      </div>
    </li>`;
  }
  const semesters = semesterLabel(course.bySemester);
  const branchTag = course.branch ? `<span class="course-branch">${esc(course.branch)}</span>` : '';
  const lessons = `${esc(String(course.shown))} lesson${course.shown === 1 ? '' : 's'}`;
  return `<li>
      <button class="course-row" type="button" onclick="openCourse(${esc(JSON.stringify(program))}, ${esc(JSON.stringify(course.subject))}, ${esc(JSON.stringify(course.branch || ''))})">
        <span class="course-name">${esc(course.subject)}</span>
        ${branchTag}
        <span class="course-meta">${semesters ? `${esc(semesters)} · ` : ''}${lessons}</span>
        <span class="card-go">Open →</span>
      </button>
    </li>`;
}

// The All view's free-lesson sample: one lesson from each group, in this order.
// Tech is the engineering and computer programmes; non-tech is the commerce,
// management and arts programmes.
const SHOWCASE_GROUPS = [
  { label: 'Non-tech', programmes: ['B.Com', 'BBA', 'BA', 'B.Sc'] },
  { label: 'Tech', programmes: ['B.E. / B.Tech', 'BCA'] },
  { label: 'Aptitude', programmes: [APTITUDE_SHELF] },
];

/**
 * The newest free lesson in each group, skipping a group that has none. The
 * server sends one free card per programme (the newest of each), so this picks
 * the group's newest from those without shipping every lesson to the browser.
 */
function showcaseLessons(cards) {
  const free = (Array.isArray(cards) ? cards : [])
    .filter(card => card && card.freePreview !== false)
    .sort((a, b) => (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0));
  return SHOWCASE_GROUPS
    .map(group => free.find(card => group.programmes.includes(card.program)))
    .filter(Boolean);
}

/** Semester order 1 to 8, published courses before production rows, then name. No-semester courses last. */
function courseSemesterRank(course) {
  if (course.production) return Number(course.semester) || Infinity;
  const semesters = Object.keys(course.bySemester || {}).map(Number).filter(Number.isFinite);
  return semesters.length ? Math.min(...semesters) : Infinity;
}

function compareCourseRows(a, b) {
  return (courseSemesterRank(a) - courseSemesterRank(b))
    || (Number(Boolean(a.production)) - Number(Boolean(b.production)))
    || String(a.subject || '').localeCompare(String(b.subject || ''));
}

/** The browse page: three free lessons, then the course list by programme. */
function renderCourseIndex() {
  const body = $('catalogueBody');
  const more = $('moreButton');
  if (more) more.hidden = true;
  renderPassBanner();
  const data = state.index;
  if (!data) {
    body.innerHTML = '<div class="state"><strong>Loading the catalogue…</strong><p>Fetching courses.</p></div>';
    renderCatalogueInfo(0);
    renderShelfOffer();
    return;
  }
  // The semester dropdown narrows the course list too. Placement aptitude has no
  // semester, so its shelf ignores the filter (as the lesson view does).
  const semesterFilter = state.semester && state.filter !== APTITUDE_SHELF ? String(state.semester) : '';
  // Engineering is one programme with five branches: the chip picks one, or
  // every branch shows under its own heading.
  const branch = state.filter === BRANCH_PROGRAMME ? activeBranch() : '';
  // Production rows follow the chosen branch, or CSE (the live branch) when none is chosen.
  const productionBranch = branch || (state.filter === BRANCH_PROGRAMME ? 'CSE' : '');
  const semesterCounts = courseSemesterCounts(data.programmes);
  const groups = (data.programmes || [])
    .filter(group => courseScopeAllows(group.program))
    .map(group => {
      const courses = (group.courses || [])
        .map(course => {
          const bySemester = semesterCounts.get(courseIdentity(group.program, course.branch, course.subject)) || {};
          const shown = semesterFilter ? (bySemester[semesterFilter] || 0) : Number(course.count) || 0;
          return { ...course, bySemester, shown };
        })
        .filter(course => !semesterFilter || course.shown > 0)
        .filter(course => !branch || course.branch === branch);
      if (group.program === BRANCH_PROGRAMME && productionBranch) {
        for (const row of productionCourseRows(productionBranch, data.publishedCodes)) {
          if (semesterFilter && row.semester !== semesterFilter) continue;
          courses.push({ ...row, shown: 0 });
        }
      }
      courses.sort(compareCourseRows);
      const total = courses.reduce((sum, course) => sum + (course.shown || 0), 0);
      return { program: group.program, courses, total };
    })
    .filter(group => group.courses.length);
  // Free lessons are a sample, so All shows them from every programme, engineering
  // included. The course list below stays programme by programme.
  // The All view shows one free lesson per group. Other views keep the newest
  // free lessons, narrowed by the chosen programme, branch and semester.
  const featured = (state.filter === '' && !semesterFilter)
    ? showcaseLessons(data.showcase)
    : (data.featured || [])
      .filter(card => state.filter === '' || courseScopeAllows(card.program))
    .filter(card => !branch || branchKeyOf(card) === branch)
    .filter(card => !semesterFilter || lessonSemester(card) === semesterFilter);
  const courseTotal = groups.reduce((sum, group) => sum + group.courses.filter(course => !course.production).length, 0);
  const info = $('catalogueInfo');
  if (info) {
    const scope = [state.filter, branch, semesterFilter ? `Semester ${semesterFilter}` : ''].filter(Boolean).join(', ');
    info.textContent = `${courseTotal} course${courseTotal === 1 ? '' : 's'}${scope ? ` in ${scope}` : ''}.`;
  }

  let html = '';
  if (featured.length) {
    html += `<section class="course-group">
        <h3>Start with free lessons</h3>
        <div class="cards">${featured.slice(0, 3).map(card => `
          <button class="card" type="button" onclick="openLesson(${esc(JSON.stringify(card.id))})">
            <div class="card-top"><span class="tag free">Free lesson</span></div>
            <h3>${esc(card.topic)}</h3>
            <p>${esc(card.summary || 'A focused concept explainer.')}</p>
            <div class="card-meta"><span>${esc(card.program || '')}</span><span class="dot-sep"></span><span>${esc(card.subject || '')}</span></div>
            <div class="card-foot"><span></span><span class="card-go">Open →</span></div>
          </button>`).join('')}</div>
      </section>`;
  }
  for (const group of groups) {
    // Engineering lists each branch under its own heading, in branch order.
    const sections = group.program === BRANCH_PROGRAMME
      ? BRANCHES.map(name => ({ name, courses: group.courses.filter(course => course.branch === name) }))
        .concat([{ name: 'Other', courses: group.courses.filter(course => !BRANCHES.includes(course.branch)) }])
        .filter(section => section.courses.length)
      : [{ name: '', courses: group.courses }];
    for (const section of sections) {
      const total = section.courses.reduce((sum, course) => sum + (course.shown || 0), 0);
      const heading = section.name ? `${esc(group.program)} · ${esc(section.name)}` : esc(group.program);
      html += `<section class="course-group">
        <h3>${heading} <span class="dot-sep"></span> <span>${esc(String(total))} lessons</span></h3>
        <ul class="course-rows">${section.courses.map(course => courseRowHtml(group.program, course)).join('')}</ul>
      </section>`;
    }
  }
  if (!html) {
    body.innerHTML = `<div class="state"><strong>No courses published yet.</strong><p>The catalogue is being filled ahead of the 1 January launch. Check back shortly.</p></div>`;
    return;
  }
  // The engineering branch picker sits above the list, so no extra card is needed.
  if (state.filter === '') {
    html += `<section class="course-group">
        <h3>B.E. / B.Tech</h3>
        <p>Choose your branch to see its courses.</p>
        <button class="btn btn-ghost btn-sm" type="button" onclick="setFilter(${esc(JSON.stringify(BRANCH_PROGRAMME))})">Choose a branch →</button>
      </section>`;
  }
  body.innerHTML = html;
}

function loadMore() {
  loadCatalogue(false);
}

// ── semester → module → topic drill-down ────────────────────────────────────
/**
 * Split a catalogue module label such as
 *   "Semester 1 · Module 4 · Pointers (CSE-BCSE104)"
 * into its parts. Returns null for labels that do not follow the contract —
 * those lessons still appear, grouped under "More lessons".
 */
function parseModuleLabel(moduleStr) {
  const match = /^Semester\s+(\d{1,2})\s*·\s*Module\s+(\d{1,2})\s*·\s*(.+?)(?:\s*\(([^)]+)\))?$/.exec(
    String(moduleStr || '').trim()
  );
  if (!match) return null;
  return { semester: match[1], no: Number(match[2]), title: match[3].trim(), code: match[4] || '' };
}

/**
 * Group the loaded catalogue into the drill-down tree: semesters ascending,
 * modules within a semester by module number, lessons in catalogue order.
 */
// Placement aptitude has no semester. Its lessons form one group per subject,
// in this order, and each topic is a module inside its group.
const APTITUDE_SUBJECT_ORDER = ['Quantitative Aptitude', 'Logical Reasoning', 'Verbal Ability & Reading Skills'];

/** "Module 3 · Title (code)" with no semester, as used by the aptitude packs. */
function parseUnsemesteredModule(moduleStr) {
  const match = /^Module\s+(\d{1,2})\s*·\s*(.+?)(?:\s*\(([^)]+)\))?$/.exec(String(moduleStr || '').trim());
  if (!match) return null;
  return { no: Number(match[1]), title: match[2].trim(), code: match[3] || '' };
}

function subjectRank(subject) {
  const index = APTITUDE_SUBJECT_ORDER.indexOf(subject);
  return index < 0 ? APTITUDE_SUBJECT_ORDER.length : index;
}

/** Semesters first (ascending), then subject groups in APTITUDE_SUBJECT_ORDER. */
function compareTreeBlocks(a, b) {
  if (Boolean(a.subjectGroup) !== Boolean(b.subjectGroup)) return a.subjectGroup ? 1 : -1;
  if (a.subjectGroup) return (subjectRank(a.label) - subjectRank(b.label)) || String(a.label).localeCompare(String(b.label));
  return Number(a.semester) - Number(b.semester);
}

function buildCatalogTree(lessons) {
  const semesters = new Map();
  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    const parsed = parseModuleLabel(lesson && lesson.module);
    const noSemester = !parsed && !String((lesson && lesson.semester) || '').trim();
    const semesterKey = parsed
      ? parsed.semester
      : (noSemester ? `subject:${lesson.subject || lesson.program || 'Other'}` : String((lesson && lesson.semester) || '0'));
    if (!semesters.has(semesterKey)) {
      semesters.set(semesterKey, { modules: new Map(), subjectGroup: noSemester, label: noSemester ? (lesson.subject || lesson.program || 'Other') : '' });
    }
    const group = semesters.get(semesterKey);
    const modules = group.modules;
    const unsemestered = noSemester ? parseUnsemesteredModule(lesson.module) : null;
    const moduleKey = parsed ? `${parsed.no}·${parsed.code || parsed.title}`
      : (unsemestered ? `${unsemestered.no}·${unsemestered.code || unsemestered.title}` : '0·more');
    if (!modules.has(moduleKey)) {
      const info = parsed || unsemestered;
      modules.set(moduleKey, info
        ? { no: info.no, title: info.title, code: info.code, lessons: [] }
        : { no: 0, title: 'More lessons', code: '', lessons: [] });
    }
    modules.get(moduleKey).lessons.push(lesson);
  }
  return [...semesters.entries()]
    .map(([semester, group]) => ({
      semester,
      subjectGroup: group.subjectGroup,
      label: group.label,
      modules: [...group.modules.values()].sort((a, b) => (a.no - b.no) || a.title.localeCompare(b.title)),
    }))
    .sort(compareTreeBlocks);
}

function treeSemesterOpen(key, firstKey) {
  if (key in state.treeOpen.sems) return state.treeOpen.sems[key];
  return key === firstKey; // the first semester starts open so the drill-down is visible
}

function toggleSemester(key) {
  state.treeOpen.sems[key] = !(key in state.treeOpen.sems
    ? state.treeOpen.sems[key]
    : false);
  renderCatalogue();
}

function toggleGroup(key) {
  state.treeOpen.groups[key] = !state.treeOpen.groups[key];
  renderCatalogue();
}

function toggleModule(key) {
  state.treeOpen.mods[key] = !state.treeOpen.mods[key];
  renderCatalogue();
}

function toggleSubtopics(lessonId) {
  state.treeOpen.subs[lessonId] = !state.treeOpen.subs[lessonId];
  renderCatalogue();
}

/**
 * Merge the CSE syllabus skeleton (window.VRIDDHI_SYLLABUS, generated from the
 * engineering content pack) into the published-lesson tree (owner request:
 * "complete the CSE all 6 sem"). Courses whose lessons are still being
 * produced appear as honest "in production" rows; semesters without any
 * published lessons appear collapsed. Published modules win — the skeleton
 * only ever ADDS, never hides real lessons.
 */
/**
 * Compare course codes without the branch prefix: a published module is
 * "CSE-BCSE301" and a skeleton course may be "BCSE301" — both must match, or
 * a course that already has lessons is shown again as "In production".
 */
function courseKey(code) {
  return String(code || '').toUpperCase().replace(/^[A-Z]+-/, '').replace(/[\s-]/g, '');
}

function syllabusCourseCodes(publishedModules) {
  const codes = new Set();
  for (const mod of publishedModules) if (mod.code) codes.add(courseKey(mod.code));
  return codes;
}

/**
 * The skeleton for one branch. A branch group uses its own skeleton only; CSE is
 * the fallback just for an unscoped view, because it is the branch that is live.
 */
function syllabusForBranch(branchKey = '') {
  const registry = (typeof window !== 'undefined' && window.VRIDDHI_SYLLABI) || null;
  const legacy = (typeof window !== 'undefined' && window.VRIDDHI_SYLLABUS) || null;
  if (!registry) return legacy;
  return branchKey
    ? (registry[branchKey] || null)
    : (registry[activeBranch() || state.myBranchKey || 'CSE'] || registry.CSE || null);
}

/**
 * "In production" course rows for one engineering branch: skeleton courses with
 * no published lesson yet. Codes are read from the lesson modules in the index.
 */
function productionCourseRows(branchKey, publishedCodes) {
  const syllabus = syllabusForBranch(branchKey);
  if (!syllabus || !Array.isArray(syllabus.semesters)) return [];
  // The server sends the course codes that already have a published lesson, per
  // branch, so the syllabus skeleton needs no lesson cards at all.
  const codes = (publishedCodes && publishedCodes[branchKey]) || [];
  const published = new Set((Array.isArray(codes) ? codes : []).map(code => courseKey(code)));
  const rows = [];
  for (const entry of syllabus.semesters) {
    for (const course of entry.courses || []) {
      if (published.has(courseKey(course.code))) continue;
      rows.push({ semester: String(entry.semester), subject: course.name, branch: branchKey, production: true });
    }
  }
  return rows;
}

function mergeSyllabusIntoTree(tree, branchKey = '') {
  // One course is open: its own modules are the whole page. The syllabus merge
  // below adds a row for every course of the semester that is not in THIS block,
  // which inside a course meant advertising its siblings -- including courses that
  // are already written, shown as "In production" while their 25 lessons sat one
  // click away on the course list.
  if (state.course) return [...tree].sort(compareTreeBlocks);
  // A view that holds only placement-aptitude groups has no semester skeleton:
  // adding production semesters there would bury the subject groups.
  if (tree.length && tree.every((block) => block.subjectGroup)) return [...tree].sort(compareTreeBlocks);
  // Production rows are engineering course rows. Only the B.E. / B.Tech shelf
  // shows them; All, B.Com, BBA, B.Sc, BA and BCA never do.
  if (state.filter !== BRANCH_PROGRAMME) return [...tree].sort(compareTreeBlocks);
  // The learner's branch picks the skeleton (owner: CSE, ECE, EEE, MECH and
  // CIVIL packs all ship); CSE is the default because it is what is live.
  const syllabus = syllabusForBranch(branchKey);
  const bySemester = new Map(tree.filter((block) => !block.subjectGroup).map((block) => [String(block.semester), block]));
  const merged = [...tree];
  if (!syllabus || !Array.isArray(syllabus.semesters)) return merged;
  for (const entry of syllabus.semesters) {
    const key = String(entry.semester);
    let block = bySemester.get(key);
    if (!block) {
      block = { semester: key, modules: [], syllabusOnlySemester: true };
      bySemester.set(key, block);
      merged.push(block);
    }
    const publishedCodes = syllabusCourseCodes(block.modules);
    for (const course of entry.courses || []) {
      if (publishedCodes.has(courseKey(course.code))) continue;
      // no: 99 keeps production rows BELOW real modules (modules sort by number).
      block.modules.push({ no: 99, title: course.name, code: course.code, lessons: [], production: course });
    }
  }
  return merged.sort(compareTreeBlocks);
}

/**
 * One semester → module → topic drill-down. `prefix` keeps open-state keys
 * unique when the same semester appears under several programmes or branches.
 */
function renderSemesterTree(lessons, unlocked, prefix = '', branchKey = '') {
  // Placement aptitude has no semester: its shelf ignores the semester filter
  // and never gets the engineering semester skeleton.
  const onAptitude = state.filter === APTITUDE_SHELF;
  const built = buildCatalogTree(lessons);
  const tree = (onAptitude ? built : mergeSyllabusIntoTree(built, branchKey))
    .filter((block) => onAptitude || !state.semester || String(block.semester) === state.semester);
  if (!tree.length) return '';
  const firstSemester = prefix + tree[0].semester;
  return tree.map((semesterBlock) => {
    const semId = semesterBlock.semester;
    const semKey = prefix + semId;
    const semOpen = treeSemesterOpen(semKey, firstSemester);
    const lessonTotal = semesterBlock.modules.reduce((total, mod) => total + mod.lessons.length, 0);
    const moduleRows = semesterBlock.modules.map((mod, modIndex) => {
      const modKey = `${semKey}·${modIndex}`;
      const modOpen = Boolean(state.treeOpen.mods[modKey]);
      const topicRows = mod.lessons.map((lesson) => {
        const owned = unlocked.has(lesson.id);
        const badge = owned ? null : passBadgeFor(state.entitlement, lesson);
        const signIn = !owned && signedOutLocked(lesson);
        const locked = signIn || (badge && badge.cls === 'locked');
        const subs = Array.isArray(lesson.subtopics) ? lesson.subtopics : [];
        const subsOpen = Boolean(state.treeOpen.subs[lesson.id]);
        const subRows = subs.map((title, index) => `
            <button class="subtopic" type="button" onclick="openLessonAt(${esc(JSON.stringify(lesson.id))}, ${index})">
              <span class="subtopic-no">${index + 1}</span>
              <span>${esc(title)}</span>
              <span class="subtopic-go">watch →</span>
            </button>`).join('');
        return `
        <div class="topic">
          <div class="topic-main">
            <button class="topic-title" type="button" onclick="openLesson(${esc(JSON.stringify(lesson.id))})">
              ${owned ? '<span class="tag owned">Unlocked</span>'
                : signIn ? '<span class="tag locked">Sign in to open</span>'
                : badge ? `<span class="tag ${badge.cls}">${esc(badge.label)}</span>`
                : lesson.freePreview ? '<span class="tag free">Free preview</span>' : ''}
              <span class="topic-name">${esc(lesson.topic)}</span>
              <span class="topic-go">${owned ? 'Re-watch' : locked ? 'Unlock' : 'Open'} →</span>
            </button>
            <p class="topic-summary">${esc(lesson.summary || 'A focused concept explainer.')}</p>
            ${subs.length ? `
            <button class="topic-inside" type="button" onclick="toggleSubtopics(${esc(JSON.stringify(lesson.id))})">
              ${subsOpen ? '▾' : '▸'} ${subs.length} subtopic${subs.length === 1 ? '' : 's'} inside
            </button>
            <div class="subtopics"${subsOpen ? '' : ' hidden'}>${subRows}</div>` : ''}
          </div>
        </div>`;
      }).join('');
      if (mod.production) {
        const planned = mod.production.modules || [];
        return `
      <div class="module module-production">
        <button class="module-head" type="button" onclick="toggleModule(${esc(JSON.stringify(modKey))})">
          <span class="module-title">${esc(mod.production.title || mod.title)}</span>
          <span class="tag soon">In production</span>
          <span class="module-count">${planned.length} module${planned.length === 1 ? '' : 's'} planned · ${planned.reduce((total, m) => total + (m.subtopics || 0), 0)} subtopics</span>
          <span class="chev">${modOpen ? '▾' : '▸'}</span>
        </button>
        <div class="module-body production-list"${modOpen ? '' : ' hidden'}>${planned.map((m) => `<div class="production-topic">${esc(m.title)}<span class="tag soon">soon</span></div>`).join('')}</div>
      </div>`;
      }
      return `
      <div class="module">
        <button class="module-head" type="button" onclick="toggleModule(${esc(JSON.stringify(modKey))})">
          <span class="module-title">${mod.no ? `Module ${mod.no}` : 'More lessons'}${mod.title ? ` · ${esc(mod.title)}` : ''}</span>
          <span class="module-count">${mod.lessons.length} topic${mod.lessons.length === 1 ? '' : 's'}</span>
          <span class="chev">${modOpen ? '▾' : '▸'}</span>
        </button>
        <div class="module-body"${modOpen ? '' : ' hidden'}>${topicRows}</div>
      </div>`;
    }).join('');
    return `
    <section class="semester${semesterBlock.syllabusOnlySemester ? ' semester-production' : ''}">
      <button class="semester-head" type="button" onclick="toggleSemester(${esc(JSON.stringify(semKey))})">
        <span class="semester-title">${semesterBlock.subjectGroup ? esc(semesterBlock.label) : `Semester ${esc(semId)}`}</span>
        <span class="semester-count">${lessonTotal ? `${lessonTotal} lesson${lessonTotal === 1 ? '' : 's'}` : 'in production'}</span>
        <span class="chev">${semOpen ? '▾' : '▸'}</span>
      </button>
      <div class="semester-body"${semOpen ? '' : ' hidden'}>${moduleRows}</div>
    </section>`;
  }).join('');
}

/**
 * The semester a lesson belongs to. Some approved lessons were written without a
 * `semester` field, but their module label ("Semester 1 · Module 1 · …") still says it.
 */
function groupShell(key, title, count, body) {
  const open = Boolean(state.treeOpen.groups[key]);
  return `
    <section class="semester group">
      <button class="semester-head" type="button" onclick="toggleGroup(${esc(JSON.stringify(key))})">
        <span class="semester-title">${esc(title)}</span>
        <span class="semester-count">${count} lesson${count === 1 ? '' : 's'}</span>
        <span class="chev">${open ? '▾' : '▸'}</span>
      </button>
      <div class="semester-body"${open ? '' : ' hidden'}>${body}</div>
    </section>`;
}

/** Engineering: B.E. / B.Tech → branch (CSE, ECE, EEE, MECH, CIVIL) → semester → module → topic. */
function renderBranchGroups(lessons, unlocked, prefix, showEmpty) {
  // Inside one course the branch is already written in the header, and there is
  // only ever one of them here, so the accordion was a click that revealed a
  // single block -- the course looked empty until you pressed it.
  if (state.course) return renderSemesterTree(lessons, unlocked, `${prefix}course|`, state.courseBranch);
  const byBranch = new Map();
  for (const lesson of lessons) {
    const key = String(lesson.branch || '').toUpperCase() || 'Other';
    if (!byBranch.has(key)) byBranch.set(key, []);
    byBranch.get(key).push(lesson);
  }
  // The B.E. shelf lists every branch, even one with no lessons yet, so its
  // syllabus rows stay visible. The All view lists only branches with lessons.
  const chosen = activeBranch();
  const pool = showEmpty ? (chosen ? [chosen] : BRANCHES) : [];
  const branches = [...new Set([...pool, ...byBranch.keys()])];
  const order = (b) => { const i = BRANCHES.indexOf(b); return i < 0 ? 99 : i; };
  return branches.sort((a, b) => order(a) - order(b) || a.localeCompare(b)).map((branch) => {
    const subset = byBranch.get(branch) || [];
    const key = `${prefix}branch:${branch}`;
    return groupShell(key, branch, subset.length,
      renderSemesterTree(subset, unlocked, `${key}|`, branch));
  }).join('');
}

/** All view: programme → (branch for engineering) → semester → module → topic. */
function renderProgrammeGroups(lessons, unlocked) {
  const byProgramme = new Map();
  for (const lesson of lessons) {
    const key = String(lesson.program || 'Other');
    if (!byProgramme.has(key)) byProgramme.set(key, []);
    byProgramme.get(key).push(lesson);
  }
  const order = (p) => { const i = PROGRAMS.indexOf(p); return i < 0 ? 99 : i; };
  return [...byProgramme.keys()].sort((a, b) => order(a) - order(b) || a.localeCompare(b)).map((programme) => {
    const subset = byProgramme.get(programme);
    const key = `programme:${programme}`;
    const body = programme === BRANCH_PROGRAMME
      ? renderBranchGroups(subset, unlocked, `${key}|`, false)
      : renderSemesterTree(subset, unlocked, `${key}|`);
    return groupShell(key, programme, subset.length, body);
  }).join('');
}

function renderCatalogueTree(lessons, unlocked) {
  if (state.filter === '' || state.filter === UG_GROUP) return renderProgrammeGroups(lessons, unlocked);
  if (state.filter === BRANCH_PROGRAMME) return renderBranchGroups(lessons, unlocked, '', true);
  return renderSemesterTree(lessons, unlocked, '');
}

function lessonSemester(lesson) {
  if (lesson && lesson.semester) return String(lesson.semester);
  const parsed = parseModuleLabel(lesson && lesson.module);
  return parsed ? String(Number(parsed.semester)) : '';
}

/**
 * Client-side guard, matching the server's filters: a lesson from another
 * programme or branch never shows, even if it was loaded before the scope changed.
 */
function lessonInScope(lesson) {
  if (state.course) {
    return String(lesson.subject || '') === state.course
      && String(lesson.program || '') === state.courseProgramme
      && (!state.courseBranch || branchKeyOf(lesson) === state.courseBranch);
  }
  if (state.filter === UG_GROUP) {
    if (!UG_PROGRAMS.includes(String(lesson.program || ''))) return false;
  } else if (state.filter && String(lesson.program || '') !== state.filter) {
    return false;
  }
  const branch = activeBranch();
  if (state.filter === BRANCH_PROGRAMME && branch) {
    return String(lesson.branch || '').toUpperCase() === branch;
  }
  return true;
}

function renderCatalogue() {
  if (isCourseView() && !state.course && !state.query) return renderCourseIndex();
  const body = $('catalogueBody');
  const more = $('moreButton');
  const visible = state.lessons.filter((lesson) => matchesQuery(lesson, state.query)
    && lessonInScope(lesson)
    && (!state.semester || state.filter === APTITUDE_SHELF || lessonSemester(lesson) === state.semester));
  renderPassBanner();

  if (!visible.length) {
    renderCatalogueInfo(0);
    // A search that found nothing at all is the most valuable moment on the page:
    // it is the one time a learner tells us exactly what to write next. The old
    // page answered it with "No lessons published yet", which read like a broken
    // site. Ask instead — but only when the lesson is genuinely absent, not just
    // hidden behind the programme chip.
    if (state.query && !state.lessons.length) {
      if (globalSearchHits().length) {
        body.innerHTML = courseBackHtml() + `
          <div class="state">
            <strong>“${esc(state.query)}” belongs to another programme.</strong>
            <p>Choose <button class="btn btn-ghost btn-sm" type="button" onclick="setFilter('')" style="min-height:0;padding:0 4px;text-decoration:underline">All programmes</button> to see it.</p>
          </div>`;
        more.hidden = true;
        return;
      }
      body.innerHTML = courseBackHtml() + `
        <div class="state">
          <strong>No lesson for “${esc(state.query)}” yet.</strong>
          <p>We write lessons in the order students ask for them. Ask, and it goes on the list with your programme and semester.</p>
          <button class="btn btn-primary" id="askForLesson" type="button" onclick="askForLesson()">Ask for this lesson</button>
          <p class="note" id="askNote"></p>
        </div>`;
      more.hidden = true;
      return;
    }
    if (state.query && state.lessons.length) {
      body.innerHTML = courseBackHtml() + `
        <div class="state">
          <strong>No lesson matches “${esc(state.query)}” yet.</strong>
          <p>Try a shorter word such as “elasticity” or “depreciation”, change the semester, or <button class="btn btn-ghost btn-sm" type="button" onclick="clearFind()" style="min-height:0;padding:0 4px;text-decoration:underline">show all loaded lessons</button>.</p>
        </div>`;
      more.hidden = !state.cursor;
      return;
    }
    // No published lessons in scope, but the syllabus still lists this branch's
    // courses: draw them as production rows rather than a bare "not published".
    if (!state.query) {
      const skeleton = renderCatalogueTree([], new Set());
      if (skeleton) {
        body.innerHTML = courseBackHtml() + `<div class="tree">${skeleton}</div>`;
        more.hidden = !state.cursor;
        return;
      }
    }
    body.innerHTML = courseBackHtml() + `
      <div class="state">
        <strong>No lessons published yet.</strong>
        <p>The catalogue is being filled ahead of the 1 January launch. Check back shortly — or sign in and we will keep your place.</p>
      </div>`;
    more.hidden = true;
    return;
  }

  renderCatalogueInfo(visible.length);

  const unlocked = new Set(
    (state.entitlement && state.entitlement.unlockedLessonIds) || []
  );

  /**
   * A card has one job: get the right lesson tapped.
   *
   * The earlier card showed subject, topic, summary and duration, which is a
   * bibliography entry — it did not say what the lesson would *do*. Each card now
   * leads with the scenario line, says whether you already own it, and shows
   * what is inside (scenes, practice) so a learner can tell two lessons apart
   * without opening both.
   */
  function lessonCardHtml(lesson) {
    const owned = unlocked.has(lesson.id);
    const badge = owned ? null : passBadgeFor(state.entitlement, lesson);
    const signIn = !owned && signedOutLocked(lesson);
    const locked = signIn || (badge && badge.cls === 'locked');
    return `
    <button class="card${owned ? ' card-owned' : ''}${locked ? ' card-locked' : ''}" type="button" onclick="openLesson(${esc(JSON.stringify(lesson.id))})">
      <div class="card-top">
        <span class="tag">${esc(lesson.subject || 'Lesson')}</span>
        ${owned
          ? '<span class="tag owned">Unlocked</span>'
          : signIn ? '<span class="tag locked">Sign in to open</span>'
          : badge
            ? `<span class="tag ${badge.cls}">${esc(badge.label)}</span>`
            : lesson.freePreview ? '<span class="tag free">Free preview</span>' : ''}
      </div>
      <h3>${esc(lesson.topic)}</h3>
      <p>${esc(lesson.summary || 'A focused concept explainer.')}</p>
      <div class="card-meta">
        <span>${esc(lesson.program || '')}</span>
        ${lesson.semester ? '<span class="dot-sep"></span><span>Sem ' + esc(lesson.semester) + '</span>' : ''}
        <span class="dot-sep"></span>
        <span>${esc(lesson.durationLabel || '')}</span>
      </div>
      <div class="card-foot">
        <span class="card-inside">${lesson.sceneCount ? esc(String(lesson.sceneCount)) + ' scenes' : 'Seven scenes'}${
          lesson.practiceCount ? ' · ' + esc(String(lesson.practiceCount)) + ' questions' : ''}</span>
        <span class="card-go">${owned ? 'Re-watch' : locked ? 'Unlock' : 'Open'} →</span>
      </div>
    </button>`;
  }

  if (!state.query) {
    // Default browse: the semester drill-down (owner request). Search keeps
    // the flat card grid — a list of hits, not a hierarchy to walk.
    body.innerHTML = courseBackHtml() + `<div class="tree">${renderCatalogueTree(visible, unlocked)}</div>`;
  } else {
    body.innerHTML = courseBackHtml() + `<div class="cards">${visible.map(lessonCardHtml).join('')}</div>`;
  }

  more.hidden = !state.cursor;
}

function scrollToCatalogue() {
  $('catalogue').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function scrollToPlans(fromPaywall = false) {
  if (fromPaywall) closeSheet();
  $('plans').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── lesson sheet ────────────────────────────────────────────────────────────
let sheetFrame = null;
let sheetStarted = 0;

/**
 * Open a lesson and land directly on one of its subtopics (the drill-down's
 * subtopic rows). Signed-out visitors land on the clamped teaser scene.
 */
function openLessonAt(lessonId, sceneIndex) {
  const index = Number(sceneIndex) || 0;
  state.pendingSceneIndex = index > 0 ? index : 0;
  openLesson(lessonId);
}

/** Consume the pending subtopic jump once scenes are on screen. */
function applyPendingSceneIndex() {
  if (!state.pendingSceneIndex) return;
  const max = Math.max(0, state.scenes.length - 1);
  state.sceneIndex = Math.min(state.pendingSceneIndex, max);
  state.pendingSceneIndex = 0;
}

async function openLesson(lessonId) {
  if (!state.user) {
    // A curious visitor watches the free teaser immediately. No form, no
    // account, no waiting — sign-in is asked for only once they are hooked.
    openTeaser(lessonId);
    return;
  }

  showSheet('Loading…', '');
  try {
    const data = await call('getLesson', { lessonId });
    if (!data.allowed) {
      renderPaywall(data);
      return;
    }
    state.scenes = data.lesson.scenes || [];
    state.sceneIndex = 0;
    state.activeLessonId = lessonId;
    // Language preference applies the moment a real lesson opens (teasers
    // stay English — translation is an account feature).
    state.translations = null;
    setLanguagePickerEnabled(true);
    rememberLastLesson(lessonId);
    if (state.language !== 'en' && state.user) loadTranslations(lessonId, state.language);
    $('paywall').hidden = true;
    $('sheetTitle').textContent = data.lesson.topic;
    // The course breadcrumb stays on the card; inside the player the lesson
    // speaks for itself (owner's call — the line cluttered the header).
    $('sheetSub').hidden = true;
    $('sheetNote').textContent = data.consumedFreeCredit
      ? 'This used one of your three free lessons this month. Re-opening it later is always free.'
      : 'Included in your plan. Re-open this lesson any time.';
    applyPendingSceneIndex();
    renderScene();
    loadPractice(lessonId);
    renderLessonFeedback(lessonId);
    if (data.consumedFreeCredit) {
      refreshEntitlement();
      refreshRevisionButton();
    }
  } catch (error) {
    showSheet('Could not open the lesson', friendlyError(error));
  }
}

function showSheet(title, sub) {
  $('sheet').classList.add('open');
  document.body.style.overflow = 'hidden';
  $('sheetTitle').textContent = title;
  $('sheetSub').textContent = sub || '';
  $('sheetSub').hidden = !sub;
  $('sheetPlay').focus();
}

/**
 * Play the anonymous teaser straight from the catalogue payload (listCatalog
 * already ships previewScenes), with one sign-in CTA below the stage. When the
 * visitor signs in, the auth-state observer re-opens the full lesson.
 */
/**
 * A signed-out visitor gets ONE free teaser, on this device (the copy says "open
 * one free"). The first lesson they open is remembered; any other lesson asks
 * for sign-in. This is a device limit, not a server limit: clearing storage
 * resets it. The server cannot count anonymous visitors without App Check.
 */
const TEASER_LESSON_KEY = 'vriddhiTeaserLesson';

/**
 * Signed-out visitors may open one free lesson per device. Once that lesson is
 * used, every other title stays listed but greyed out, and opening it asks for
 * sign-in.
 */
function signedOutLocked(lesson) {
  if (state.user) return false;
  const used = rememberedTeaserLesson();
  return Boolean(used) && used !== lesson.id;
}

function rememberedTeaserLesson() {
  try {
    return window.localStorage ? window.localStorage.getItem(TEASER_LESSON_KEY) || '' : '';
  } catch (_) {
    return '';
  }
}

async function openTeaser(lessonId) {
  const lesson = lessonById(lessonId);
  const remembered = rememberedTeaserLesson();
  if (remembered && remembered !== lessonId) {
    state.pendingLessonId = lessonId;
    openAuth('Your free lesson is used up on this device. Sign in free to keep watching — you get three new lessons every month.');
    return;
  }
  // The catalogue list no longer carries teaser text; fetch this one lesson's.
  let previews = lesson && Array.isArray(lesson.previewScenes) ? lesson.previewScenes : [];
  if (!previews.length && lesson && lesson.slug) {
    try {
      const data = await call('getLessonPreview', { slug: lesson.slug });
      previews = Array.isArray(data.previewScenes) ? data.previewScenes : [];
    } catch (_) {
      previews = [];
    }
  }
  if (!previews.length) {
    state.pendingLessonId = lessonId;
    openAuth('Create a free account to watch this lesson — it takes a moment.');
    return;
  }
  try {
    if (window.localStorage) window.localStorage.setItem(TEASER_LESSON_KEY, lessonId);
  } catch (_) { /* private mode: the limit lives for this session */ }
  renderCatalogue();
  state.pendingLessonId = lessonId;
  state.scenes = previews;
  state.sceneIndex = 0;
  state.activeLessonId = '';
  showSheet(lesson.topic || 'Lesson preview');
  $('paywall').hidden = false;
  $('paywallHeadline').textContent = 'You are watching the free preview';
  $('paywallDetail').textContent = 'Sign in free to watch every scene and practise. A free account gets three new lessons every month.';
  const cta = $('paywallCta');
  cta.textContent = 'Continue — it\'s free';
  cta.onclick = () => openAuth('Sign in to watch the whole lesson. Your three free lessons are waiting.');
  $('sheetNote').textContent = 'Free preview — the opening scenes of the full lesson.';
  $('practice').hidden = true;
  setLanguagePickerEnabled(false);
  applyPendingSceneIndex();
  renderScene();
}

/** The shortest path to the product: play a lesson right now, no browsing. */
/**
 * The signed-in hero CTA: reopen the lesson the learner last had open (owner
 * request: the page used to look identical before and after signing in).
 * Falls back to the first free lesson when nothing is remembered yet.
 */
function rememberLastLesson(lessonId) {
  try {
    if (window.localStorage && lessonId) window.localStorage.setItem('vriddhiLastLesson', lessonId);
  } catch (_) { /* private mode: nothing remembered */ }
}

function continueLastLesson() {
  let last = null;
  try {
    last = window.localStorage ? window.localStorage.getItem('vriddhiLastLesson') : null;
  } catch (_) { /* private mode */ }
  if (last && lessonById(last)) openLesson(last);
  else openFirstFreeLesson();
}

/**
 * A lesson's card, wherever it is on screen: the open course, or the course
 * index's free lessons. Opening a lesson never needs the whole catalogue.
 */
function lessonById(id) {
  return knownLessons().find((item) => item.id === id) || null;
}

/** Every lesson card on hand: the open course, and the index (free lessons and search). */
function knownLessons() {
  const index = state.index || {};
  const cards = [
    ...(Array.isArray(index.featured) ? index.featured : []),
    ...(Array.isArray(index.showcase) ? index.showcase : []),
    ...(Array.isArray(index.lessons) ? index.lessons : []),
    ...(Array.isArray(state.catalogueLessons) ? state.catalogueLessons : []),
  ];
  return state.lessons.concat(cards);
}

async function openFirstFreeLesson() {
  let index = state.index;
  if (!index) {
    try {
      index = await loadCatalogIndex();
      state.index = index;
    } catch (_) {
      index = null;
    }
  }
  const featured = index && Array.isArray(index.featured) ? index.featured : [];
  const lesson = featured[0] || state.lessons.find((item) => item.freePreview !== false) || state.lessons[0];
  if (!lesson) {
    scrollToCatalogue();
    return;
  }
  openLesson(lesson.id);
}

function closeSheet() {
  $('sheet').classList.remove('open');
  document.body.style.overflow = '';
  stopSpeaking();
  setLanguagePickerEnabled(true);
  if (sheetFrame) cancelAnimationFrame(sheetFrame);
  sheetFrame = null;
  state.scenes = [];
  state.practice = null;
  state.graded = null;
  state.answers = {};
  state.reexplain = null;
  $('practice').hidden = true;
  const roadmap = $('sceneRoadmap');
  if (roadmap) roadmap.innerHTML = '';
}

function renderPaywall(data) {
  state.activeLessonId = '';
  state.translations = null;
  setLanguagePickerEnabled(false);
  showSheet(data.lesson?.topic || 'Lesson');
  // Show the teaser scenes behind the paywall so the learner sees the quality.
  state.scenes = (data.lesson?.previewScenes || []).slice(0, 1);
  state.sceneIndex = 0;
  if (state.scenes.length) renderScene();
  $('practice').hidden = true;
  $('paywall').hidden = false;
  // Semester-aware paywall: a semester-pass holder tapping another semester's
  // lesson is told exactly which semester they crossed into (the server's
  // out_of_scope copy is generic; the shelf knows both semesters).
  let headline = data.paywall?.headline || 'Unlock this lesson';
  const lessonSemester = data.lesson?.semester ? String(data.lesson.semester) : '';
  const scopedSemester = state.entitlement && state.entitlement.scopeSemester
    ? String(state.entitlement.scopeSemester) : '';
  if (data.reason === 'out_of_scope' && lessonSemester && scopedSemester && lessonSemester !== scopedSemester) {
    headline = `Semester ${lessonSemester} isn’t in your Semester ${scopedSemester} pass`;
  }
  $('paywallHeadline').textContent = headline;
  $('paywallDetail').textContent = data.paywall?.detail || '';
  $('sheetNote').textContent = '';
  const cta = $('paywallCta');
  const plan = data.paywall?.suggestedPlan;
  const hint = data.paywall?.scopeHint;
  cta.textContent = plan === 'subject_pass' ? `Unlock ${hint || 'this subject'} — ${planPriceLabel('subject_pass').price}` : 'See plans';
  cta.dataset.plan = plan || '';
  cta.dataset.scope = hint || '';
  // Go straight to a prefilled scope dialog rather than making the learner
  // scroll to the plans and re-type the subject they just tried to open.
  if (plan) {
    cta.onclick = () => {
      closeSheet();
      openPurchase(plan, {
        subject: hint || '',
        programme: data.lesson?.program || '',
        semester: data.lesson?.semester || '',
      });
    };
  } else {
    cta.onclick = () => scrollToPlans(true);
  }
}

/** A visible seven-step path so the learner knows what is coming next. */
function renderSceneRoadmap() {
  const el = $('sceneRoadmap');
  if (!el) return;
  el.innerHTML = state.scenes
    .map((scene, i) => `<span class="${i === state.sceneIndex ? 'on' : ''}">${esc(scene.kicker || `Scene ${i + 1}`)}</span>`)
    .join('');
}

// ── lesson languages (owner: Kannada, Hindi, Tamil, Telugu, Malayalam) ──────
//
// The server translates the WHOLE approved deck in one callable, caches it by
// source hash (one learner pays once, every learner after is free), and the
// browser speaks it with its own voices. English always stays the fallback:
// every swap below keeps the English field whenever a translation field is
// missing, and the re-explain (generated in English) deliberately wins over a
// translation because it is a deliberate per-scene action.
const LESSON_LANGUAGES = {
  en: { label: 'English', bcp47: 'en-IN' },
  kn: { label: 'ಕನ್ನಡ', bcp47: 'kn-IN' },
  hi: { label: 'हिन्दी', bcp47: 'hi-IN' },
  ta: { label: 'தமிழ்', bcp47: 'ta-IN' },
  te: { label: 'తెలుగు', bcp47: 'te-IN' },
  ml: { label: 'മലയാളം', bcp47: 'ml-IN' },
};

/** The scene as shown: language translation first, then the AI re-explain. */
function sceneForDisplay() {
  let scene = state.scenes[state.sceneIndex];
  if (!scene) return scene;
  if (state.language !== 'en' && state.translations
      && state.translations.lang === state.language
      && Array.isArray(state.translations.scenes)) {
    const translated = state.translations.scenes[state.sceneIndex];
    if (translated) {
      scene = {
        ...scene,
        title: translated.title || scene.title,
        body: translated.body || scene.body,
        steps: (Array.isArray(translated.steps) && translated.steps.length) ? translated.steps : (scene.steps || []),
        narration: translated.narration || scene.narration,
        // Keep the English wording for the voice fallback when the device has
        // no installed voice for the chosen language.
        _english: { narration: scene.narration, body: scene.body },
      };
    }
  }
  const alt = state.reexplain;
  if (!alt) return scene;
  return {
    ...scene,
    title: alt.title || scene.title,
    body: alt.body || scene.body,
    steps: (Array.isArray(alt.steps) && alt.steps.length) ? alt.steps : (scene.steps || []),
    narration: alt.narration || scene.narration,
  };
}

/**
 * Pick the language for the player. Signed-out learners get the sign-in
 * handoff (translation is an account feature, like re-explain); the choice is
 * remembered across visits.
 */
/**
 * The picker only works on a FULL lesson: translations are fetched per lesson
 * id with watch-access enforced, and a teaser/paywall sheet has no lesson to
 * translate (owner screenshot: the picker sat there doing nothing). Disable it
 * with a reason instead of a silent no-op.
 */
function setLanguagePickerEnabled(enabled) {
  const select = $('langSelect');
  if (!select) return;
  select.disabled = !enabled;
  select.title = enabled ? 'Lesson language' : 'Open the full lesson to read it in another language';
}

function setLanguage(lang) {
  const code = LESSON_LANGUAGES[lang] ? lang : 'en';
  if (code !== 'en' && !state.user) {
    toast('Sign in free to read and hear lessons in your language.');
    openAuth();
    const select = $('langSelect');
    if (select) select.value = state.language;
    return;
  }
  if (code !== 'en' && !state.activeLessonId) {
    // Teaser or paywall sheet: nothing to translate yet (the picker is
    // disabled; this guard catches the keyboard/select edge cases too).
    toast('Open the full lesson to read it in another language.');
    const select = $('langSelect');
    if (select) select.value = state.language;
    return;
  }
  state.language = code;
  if (window.localStorage) window.localStorage.setItem('vriddhiLanguage', code);
  const select = $('langSelect');
  if (select) select.value = code;
  if (!state.scenes.length) return;
  if (code === 'en') {
    state.translations = null;
    renderScene();
    return;
  }
  loadTranslations(state.activeLessonId, code);
}

/**
 * Fetch the translated deck for the open lesson (one callable, cached
 * server-side). Scenes keep rendering English until the translation lands, so
 * the learner is never staring at a spinner.
 */
const TRANSLATION_RETRY_DELAY_MS = 1200;

async function loadTranslations(lessonId, lang, attempt = 1) {
  if (!lessonId || !lang || lang === 'en') return;
  const info = LESSON_LANGUAGES[lang];
  // Session cache: a language the learner already fetched this visit applies
  // instantly instead of another round trip (the server cache makes repeat
  // *learners* fast; this makes repeat *toggles* fast too).
  const cacheKey = `${lessonId}_${lang}`;
  const cached = state.translationCache[cacheKey];
  if (cached) {
    if (state.activeLessonId !== lessonId || state.language !== lang) return;
    state.translations = cached;
    renderScene();
    return;
  }
  if (attempt === 1) {
    toast(`Translating to ${info ? info.label : lang} — the first time takes about 20 seconds, the next time it is instant.`);
  }
  try {
    const data = await call('translateLesson', { lessonId, lang });
    if (state.activeLessonId !== lessonId || state.language !== lang) return;
    if (data && data.unavailable) {
      // One quiet retry rides over cold starts and provider blips; after
      // that, say so honestly. (Demo mode never retries: its "unavailable"
      // answer is deliberate, and the note must appear immediately.)
      if (attempt < 2 && !state.demo) {
        setTimeout(() => loadTranslations(lessonId, lang, 2), TRANSLATION_RETRY_DELAY_MS);
        return;
      }
      toast(data.note || 'Translation is being switched on — showing English for now.');
      return;
    }
    const deck = { lang: data.lang, scenes: data.scenes || [] };
    state.translationCache[cacheKey] = deck;
    state.translations = deck;
    renderScene();
    toast(`Now showing in ${info ? info.label : lang}.`);
  } catch (error) {
    if (state.activeLessonId !== lessonId || state.language !== lang) return;
    if (attempt < 2 && !state.demo) {
      setTimeout(() => loadTranslations(lessonId, lang, 2), TRANSLATION_RETRY_DELAY_MS);
      return;
    }
    toast(friendlyError(error));
  }
}

function renderScene() {
  const scene = state.scenes[state.sceneIndex];
  if (!scene) return;
  const display = sceneForDisplay();
  const stage = $('sheetStage');
  const palette = TEMPLATE_PALETTES[state.sceneIndex % TEMPLATE_PALETTES.length];
  stage.style.background = palette.bg;
  stage.style.color = palette.fg;

  $('sheetKicker').textContent = scene.kicker || '';
  $('sheetKicker').style.color = '#1b1e22';
  $('sheetKicker').style.background = palette.accent;
  const sceneTitle = $('sheetSceneTitle');
  sceneTitle.textContent = display.title || '';
  // Long topic names would fill most of the card at the default size.
  sceneTitle.classList.toggle('long-title', (display.title || '').length > 42);
  const copy = $('sheetCopy');
  const steps = $('sheetSteps');
  if (Array.isArray(display.steps) && display.steps.length) {
    copy.hidden = Boolean(display.body);
    if (display.body) copy.textContent = display.body; else copy.hidden = true;
    steps.hidden = false;
    steps.innerHTML = display.steps.map((step) => `<li>${esc(step)}</li>`).join('');
  } else {
    copy.hidden = false;
    copy.textContent = display.body || '';
    steps.hidden = true;
    steps.innerHTML = '';
  }

  // Re-explain chips show wherever scenes play on the real backend (teaser
  // included — tapping one asks for sign-in); the offline demo hides them.
  const row = $('reexplainRow');
  if (row) {
    row.hidden = Boolean(state.demo);
    const reset = $('reexplainReset');
    if (reset) reset.hidden = !state.reexplain;
    if (state.reexplain) {
      $('sheetNote').textContent = 'AI re-explained — same verified facts, different wording.';
    }
  }

  // The canvas always paints: the scene's diagram when it has one, the mood
  // art + doodle field when it hasn't. A scene is never a flat, empty field.
  const drawn = drawStage($('sheetCanvas'), scene, state.sceneIndex, 0);
  stage.classList.toggle('stage-with-diagram', drawn === true);
  stage.classList.toggle('stage-with-mood', drawn !== true);

  $('sheetDots').innerHTML = state.scenes
    .map((_, i) => `<span class="dot${i === state.sceneIndex ? ' on' : ''}"></span>`).join('');
  const kicker = scene.kicker || `Scene ${state.sceneIndex + 1}`;
  $('sceneCounter').textContent = `Scene ${state.sceneIndex + 1} of ${state.scenes.length} · ${kicker}`;
  renderSceneRoadmap();

  // Animate the canvas for this scene.
  if (sheetFrame) cancelAnimationFrame(sheetFrame);
  const canvas = $('sheetCanvas');
  sheetStarted = performance.now();
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const paint = () => {
    drawStage(canvas, scene, state.sceneIndex, performance.now() - sheetStarted);
    if (!reduceMotion) sheetFrame = requestAnimationFrame(paint);
  };
  paint();
}

function stepScene(delta) {
  if (!state.scenes.length) return;
  stopSpeaking();
  state.reexplain = null;
  state.sceneIndex = Math.max(0, Math.min(state.scenes.length - 1, state.sceneIndex + delta));
  renderScene();
}

// ── AI explainers (re-explain + doubt solver) ───────────────────────────────
/** Re-explain the current scene: same verified facts, learner-chosen angle. */
async function onReexplain(mode) {
  if (state.demo) return;
  if (!state.activeLessonId) {
    // Teaser or paywall: the server only re-explains lessons the learner can
    // watch, so hand off to sign-in (the teaser resumes the full lesson after)
    // or point a capped learner at the plans.
    if (!state.user) {
      openAuth('Sign in free to re-explain this scene — Simpler, Deeper or Exam view.');
      return;
    }
    toast('Re-explaining works on lessons you can watch — see plans below.');
    return;
  }
  const buttons = Array.from(document.querySelectorAll('.reexplain-row .rx'));
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const result = await call('reexplainScene', {
      lessonId: state.activeLessonId,
      sceneIndex: state.sceneIndex,
      mode,
    });
    state.reexplain = { ...result, mode };
    renderScene();
  } catch (error) {
    toast(friendlyError(error));
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

function resetReexplain() {
  state.reexplain = null;
  renderScene();
}

/** Doubt solver: any question, answered as a 3-scene mini lesson. */
function updateDoubtCount() {
  const input = $('doubtQuestion');
  const count = $('doubtCount');
  if (!input || !count) return;
  count.textContent = `${input.value.length} / ${input.maxLength} characters`;
}

async function solveDoubt() {
  const input = $('doubtQuestion');
  const status = $('doubtStatus');
  const button = $('doubtButton');
  const question = String(input.value || '').trim();
  if (question.length < 8) {
    status.textContent = 'Type the doubt in a few words — a topic, a formula, or "why does X happen?".';
    input.focus();
    return;
  }
  if (!state.user) {
    state.pendingDoubt = question;
    openAuth('Sign in free to use the doubt solver — 3 doubts a day, and answers are cached for everyone asking the same thing.');
    return;
  }
  button.disabled = true;
  const originalLabel = button.textContent;
  button.textContent = 'Thinking…';
  status.textContent = '';
  try {
    const result = await call('solveDoubt', { question });
    openDoubtResult(result);
  } catch (error) {
    status.textContent = friendlyError(error);
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
}

/** Render the mini lesson in the same player the catalogue uses. */
function openDoubtResult(result) {
  closeSheet();
  state.reexplain = null;
  state.scenes = result.scenes || [];
  state.sceneIndex = 0;
  state.activeLessonId = '';
  recordDoubtResult(result);
  showSheet(result.title || 'Your doubt, explained');
  $('paywall').hidden = true;
  $('practice').hidden = true;
  $('sheetNote').textContent = 'AI-generated explainer — double-check with your textbook. Not the human-checked catalogue.';
  renderScene();
  const status = $('doubtStatus');
  if (status) {
    status.textContent = result.cached
      ? 'From the answered cache — instant, and free for everyone asking the same thing.'
      : 'Fresh answer — now cached, so the next student asking this gets it instantly.';
  }
}

/**
 * Recent doubts stay one tap away: closing the sheet never loses the answer
 * (owner report). Re-opening replays the stored scenes and never calls the
 * backend — the server's shared cache already made repeats free.
 */
function recordDoubtResult(result) {
  const entry = { title: result.title || 'Your doubt', question: result.question || '', scenes: result.scenes || [] };
  state.doubtHistory = [entry, ...state.doubtHistory.filter((item) => item.title !== entry.title)].slice(0, 8);
  persistDoubtHistory();
  renderDoubtHistory();
}

function persistDoubtHistory() {
  try {
    if (window.localStorage) window.localStorage.setItem('vriddhiDoubts', JSON.stringify(state.doubtHistory.slice(0, 8)));
  } catch (_) { /* private mode: history lives for the session */ }
}

function renderDoubtHistory() {
  const wrap = $('doubtHistory');
  if (!wrap) return;
  if (!state.doubtHistory.length) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }
  wrap.hidden = false;
  wrap.innerHTML = state.doubtHistory
    .map((item, index) => `<button class="chip" type="button" onclick="restoreDoubt(${index})">${esc(String(item.title).slice(0, 38))}</button>`)
    .join('');
}

function restoreDoubt(index) {
  const entry = state.doubtHistory[Number(index)];
  if (!entry) return;
  openDoubtResult({ ...entry, cached: true });
}

// ── narration (browser speech, preview quality) ─────────────────────────────
// Playback speed the learner controls: the pill in the stage footer cycles
// slow → normal → brisk → fast, and a running narration restarts at the new
// speed immediately.
const SPEECH_RATES = [0.85, 1, 1.15, 1.3];
function cycleSpeechRate() {
  const current = Number.isInteger(state.speechRateIndex) ? state.speechRateIndex : 1;
  state.speechRateIndex = (current + 1) % SPEECH_RATES.length;
  const label = `${SPEECH_RATES[state.speechRateIndex]}×`;
  const button = $('sheetRate');
  if (button) button.textContent = label;
  if (state.speaking) {
    stopSpeaking();
    speakScene();
  }
}

function stopSpeaking() {
  state.speaking = false;
  state.speechSession = (state.speechSession || 0) + 1;
  const button = $('sheetPlay');
  if (button) button.textContent = '▶';
  try {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  } catch (_) { /* speech is optional */ }
}

function speakScene() {
  const scene = sceneForDisplay();
  if (!scene || !window.speechSynthesis) {
    toast('Your browser cannot read this aloud. The captions are on screen.');
    return;
  }
  if (state.speaking) {
    stopSpeaking();
    return;
  }

  // Language: the translated narration when one is loaded, otherwise English.
  // If the device has no voice for the chosen language, say so once and speak
  // the English wording instead — captions stay translated either way.
  let lang = 'en';
  let text = [scene.narration, scene.body, ...(scene.steps || [])]
    .filter(Boolean).join('. ').trim();
  if (state.language !== 'en' && state.translations
      && state.translations.lang === state.language) {
    const info = LESSON_LANGUAGES[state.language];
    const voices = window.speechSynthesis.getVoices() || [];
    const base = state.language;
    const match = voices.find((voice) => new RegExp(`^${base}[-_]`, 'i').test(voice.lang || ''));
    if (match) {
      lang = base;
    } else {
      toast(`${info ? info.label : state.language} voice isn't installed on this device — narration stays English, captions are translated.`);
      const english = scene._english || {};
      text = [english.narration, english.body, ...(scene.steps || [])]
        .filter(Boolean).join('. ').trim();
    }
  }
  if (!text) return;

  // Speak sentence by sentence with a short pause between sentences. One flat
  // utterance reads like a robot; sentence cadence with room to breathe reads
  // like a person explaining something (owner: "no expression"). The danda (।)
  // is a real sentence end in Hindi narration.
  const sentences = text.match(/[^.!?।]+[.!?।]+|[^.!?।]+$/g) || [text];
  const session = (state.speechSession || 0) + 1;
  state.speechSession = session;
  const speakNext = (i) => {
    if (session !== state.speechSession) return;
    if (i >= sentences.length) {
      state.speaking = false;
      const button = $('sheetPlay');
      if (button) button.textContent = '▶';
      scheduleAutoAdvance();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(sentences[i].trim());
    utterance.rate = SPEECH_RATES[Number.isInteger(state.speechRateIndex) ? state.speechRateIndex : 1] || 1;
    utterance.lang = LESSON_LANGUAGES[lang] ? LESSON_LANGUAGES[lang].bcp47 : 'en-IN';
    const voices = window.speechSynthesis.getVoices() || [];
    const base = lang === 'en' ? 'en' : lang;
    const match = voices.find((voice) => new RegExp(`^${base}[-_]`, 'i').test(voice.lang || ''))
      || (lang === 'en' ? voices.find((voice) => /^en[-_]IN$/i.test(voice.lang || '')) : null);
    if (match) utterance.voice = match;
    utterance.onend = () => {
      if (session !== state.speechSession) return;
      setTimeout(() => speakNext(i + 1), 140);
    };
    window.speechSynthesis.speak(utterance);
  };
  state.speaking = true;
  $('sheetPlay').textContent = '❚❚';
  speakNext(0);
}

// ── auto-play (the lesson plays itself) ─────────────────────────────────────
/**
 * When a scene's narration finishes, open the next scene and start speaking —
 * the player behaves like a video instead of a flipbook (owner request).
 * Stops on the last scene; disabled entirely by the Auto-play toggle.
 */
function scheduleAutoAdvance() {
  if (!state.autoAdvance) return;
  if (state.sceneIndex >= state.scenes.length - 1) return;
  setTimeout(() => {
    if (state.speaking || !state.scenes.length) return;
    if (state.sceneIndex >= state.scenes.length - 1) return;
    stepScene(1);
    speakScene();
  }, 420);
}

function toggleAutoPlay() {
  state.autoAdvance = !state.autoAdvance;
  persistAutoPlay();
  const button = $('autoPlayToggle');
  if (button) button.textContent = `Auto-play: ${state.autoAdvance ? 'On' : 'Off'}`;
}

function persistAutoPlay() {
  try {
    if (window.localStorage) window.localStorage.setItem('vriddhiAutoPlay', state.autoAdvance ? '1' : '0');
  } catch (_) { /* private mode: the toggle just lives for the session */ }
}

// ── auth ────────────────────────────────────────────────────────────────────
function openAuth(message, keepMode = false) {
  if (state.authMode === 'profile' && !keepMode) {
    state.authMode = 'signin';
    resetAuthDialog();
    const title = $('authTitle');
    if (title) title.textContent = 'Sign in to keep your lessons';
    const submit = $('authSubmit');
    if (submit) submit.textContent = 'Sign in';
    const profile = $('profileFields');
    if (profile) profile.hidden = true;
  }
  $('authDialog').classList.add('open');
  if (message) $('authError').textContent = message;
  const email = $('authEmail');
  if (email && !$('authEmailField').hidden) email.focus();
}

function closeAuth() {
  $('authDialog').classList.remove('open');
  $('authError').textContent = '';
}

function toggleAuthMode() {
  if (state.authMode === 'profile') {
    resetAuthDialog();
    state.authMode = 'signup';
  } else {
    state.authMode = state.authMode === 'signin' ? 'signup' : 'signin';
  }
  const signup = state.authMode === 'signup';
  $('authTitle').textContent = signup ? 'Create your free account' : 'Sign in to keep your lessons';
  $('authSubmit').textContent = signup ? 'Create account' : 'Sign in';
  $('authModeToggle').textContent = signup ? 'Sign in instead' : 'Create an account';
  $('authError').textContent = '';
  // Lead capture (owner request): mobile, college, branch and semester so a
  // real person can help the student choose a plan. Sign-in stays short.
  const profile = $('profileFields');
  if (profile) profile.hidden = !signup;
}

/** Read + validate the lead-capture fields; throws learner-friendly errors. */
/** Engineering shows a branch dropdown; other programmes keep the free-text branch. */
function syncBranchField() {
  const programmeRaw = String($('authProgramme') ? $('authProgramme').value : '').trim();
  const engineering = ENGINEERING_DEGREES.includes(programmeRaw);
  const select = $('authBranchSelect');
  const input = $('authBranch');
  if (select) select.hidden = !engineering;
  if (input) input.hidden = engineering;
}

function readProfileFields() {
  const name = String($('authName') ? $('authName').value : '').trim();
  if (name.length < 2) throw new Error('Add your full name.');
  const digits = String($('authPhone').value || '').replace(/\D/g, '');
  const phone = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  if (phone.length !== 10) throw new Error('Enter your 10-digit mobile number — we use it only to help you pick a plan.');
  // Optional: a missing programme must never block an account (the profile
  // banner nags until it is captured); an INVALID one is simply ignored.
  // B.E. and B.Tech are one catalogue programme with a separate degree.
  const programmeRaw = String($('authProgramme') ? $('authProgramme').value : '').trim();
  const degree = ENGINEERING_DEGREES.includes(programmeRaw) ? programmeRaw : '';
  const programme = degree ? BRANCH_PROGRAMME : (PROGRAMS.includes(programmeRaw) ? programmeRaw : '');
  const college = String($('authCollege').value || '').trim();
  if (college.length < 3) throw new Error('Add your college name so we can suggest the right plans.');
  const branchSelect = $('authBranchSelect');
  const branch = String((degree && branchSelect ? branchSelect.value : $('authBranch').value) || '').trim();
  if (branch.length < 2) throw new Error(degree ? 'Choose your branch.' : 'Add your branch (e.g. CSE, ECE, Mechanical).');
  const semester = Number($('authSemester').value);
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) throw new Error('Pick your semester.');
  return { phone: `+91${phone}`, name, programme, degree, college, branch, semester };
}

async function submitSignIn(event) {
  event.preventDefault();
  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  const button = $('authSubmit');
  $('authError').textContent = '';
  button.disabled = true;
  const original = button.textContent;
  button.textContent = state.authMode === 'signup' ? 'Creating…' : 'Signing in…';

  try {
    if (state.authMode === 'profile') {
      // Signed-in profile completion: save, scope the shelf, done.
      const profile = readProfileFields();
      if (!state.demo) {
        try {
          await call('saveLearnerProfile', profile);
        } catch (error) {
          console.warn('Profile not saved:', (error && error.message) || error);
          toast('Saved on this device. We will sync it next time you sign in.');
        }
      }
      markProfileComplete();
      applyProfileProgramme(profile);
      applyProfileSemester(profile);
      resetAuthDialog();
      state.authMode = 'signin';
      $('authTitle').textContent = 'Sign in to keep your lessons';
      $('authSubmit').textContent = 'Sign in';
      $('profileFields').hidden = true;
      closeAuth();
      toast(profile.programme
        ? `Your shelf now shows ${profile.programme} lessons only.`
        : 'Profile saved — welcome aboard.');
      return;
    }
    if (state.demo) {
      const endpoint = state.authMode === 'signup' ? '/api/demo/signup' : '/api/demo/signin';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const payload = await response.json();
      if (!response.ok) throw Object.assign(new Error(payload.error), { code: 'auth/invalid-credential' });
      state.demoToken = payload.token;
      const user = { uid: payload.uid, email: payload.email };
      // The demo path has no auth observer, so it adopts the account itself --
      // otherwise a second demo sign-in inherited the first one's shelf too.
      if (adoptAccount(user) && (state.index || state.lessons.length)) loadCatalogue(true);
      state.user = user;
      renderAuthState();
      await refreshEntitlement();
      await refreshRevisionButton();
      closeAuth();
      toast(`You're in as ${email}. Three free lessons are yours this month.`);
      if (state.pendingLessonId) {
        const lessonId = state.pendingLessonId;
        state.pendingLessonId = null;
        openLesson(lessonId);
      } else if (state.pendingDoubt) {
        const question = state.pendingDoubt;
        state.pendingDoubt = '';
        $('doubtQuestion').value = question;
        solveDoubt();
      }
      return;
    }

    if (!state.auth) throw new Error('Sign-in is not available right now.');
    if (state.authMode === 'signup') {
      const profile = readProfileFields();
      const credential = await state.auth.createUserWithEmailAndPassword(email, password);
      if (credential.user && credential.user.sendEmailVerification) {
        credential.user.sendEmailVerification().catch(() => {});
      }
      // A failed profile save must never block the account -- but it must not be
      // invisible either: this call IS the owner's lead list. One retry, then the
      // lead row still exists from the token (recordAccountLead) and the console
      // shows the account with an incomplete profile instead of nothing at all.
      try {
        await call('saveLearnerProfile', profile);
      } catch (first) {
        try {
          await call('saveLearnerProfile', profile);
        } catch (second) {
          console.warn('Profile not saved:', (second && second.message) || second);
        }
      }
      // The shelf opens on the semester they signed up for, scoped to their
      // programme (owner requests): a CSE student never browses B.Com lessons.
      applyProfileProgramme(profile);
      applyProfileSemester(profile);
    } else {
      await state.auth.signInWithEmailAndPassword(email, password);
    }
    closeAuth();
    toast(`You're in as ${email}. Three free lessons are yours this month.`);
    if (state.pendingLessonId) {
      const lessonId = state.pendingLessonId;
      state.pendingLessonId = null;
      openLesson(lessonId);
    } else if (state.pendingDoubt) {
      const question = state.pendingDoubt;
      state.pendingDoubt = '';
      $('doubtQuestion').value = question;
      solveDoubt();
    }
  } catch (error) {
    $('authError').textContent = authErrorCopy(error);
  } finally {
    button.disabled = false;
    button.textContent = state.authMode === 'signup' ? 'Create account' : 'Sign in';
  }
}

/**
 * One-tap Google sign-in: the shortest path from "curious" to "watching".
 * Email/password stays below it for students without a Google account.
 */
async function signInWithGoogle() {
  $('authError').textContent = '';
  if (state.demo) {
    $('authError').textContent = 'Google sign-in is not available in this preview — use the demo email sign-in below.';
    return;
  }
  const providerCtor = window.firebase && window.firebase.auth && window.firebase.auth.GoogleAuthProvider;
  if (!state.auth || !providerCtor) {
    $('authError').textContent = 'Sign-in is not available right now.';
    return;
  }
  const provider = new providerCtor();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    await state.auth.signInWithPopup(provider);
    closeAuth();
    // The auth-state observer re-opens the lesson the visitor was reading.
  } catch (error) {
    // A blocked popup is the one failure the learner can escape without changing
    // browser settings: hand the flow to the redirect, which finishes on this page
    // and is picked up by the same auth-state observer.
    if (error && error.code === 'auth/popup-blocked' && typeof state.auth.signInWithRedirect === 'function') {
      try {
        await state.auth.signInWithRedirect(provider);
        return;
      } catch (redirectError) {
        $('authError').textContent = authErrorCopy(redirectError);
        return;
      }
    }
    $('authError').textContent = authErrorCopy(error);
  }
}

function authErrorCopy(error) {
  const code = (error && error.code) || '';
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'That email and password do not match. New here? Create an account.';
  }
  if (code === 'auth/email-already-in-use') return 'That email already has an account. Sign in instead.';
  if (code === 'auth/weak-password') return 'Use at least 6 characters for the password.';
  if (code === 'auth/invalid-email') return 'That email address does not look right.';
  if (code === 'auth/too-many-requests') return 'Too many attempts. Please wait a minute and try again.';
  if (code === 'auth/popup-closed-by-user') return 'The Google window closed before finishing — try again.';
  if (code === 'auth/popup-blocked') return 'The browser blocked the Google window. Allow popups, or use the email option below.';
  if (code === 'auth/unauthorized-domain') return 'Google sign-in is not enabled for this address yet — please use email for now.';
  if (code === 'auth/operation-not-allowed') return 'This sign-in method is not enabled yet — please use email.';
  return (error && error.message) || 'Could not sign you in.';
}

async function sendReset() {
  const email = $('authEmail').value.trim();
  if (!email) {
    $('authError').textContent = 'Enter your email above first, then tap reset.';
    $('authEmail').focus();
    return;
  }
  try {
    if (state.demo) {
      $('authError').textContent = 'Demo mode: no email is sent. Just create an account with any email.';
      return;
    }
    await state.auth.sendPasswordResetEmail(email);
    $('authError').textContent = 'Sent. Check your inbox for the reset link.';
  } catch (error) {
    $('authError').textContent = authErrorCopy(error);
  }
}

// Signing out always returns the visitor to the public landing page. The
// landing page is where a signed-out visitor starts again, so this page is
// never left showing the previous learner's catalogue.
const LANDING_URL = './index.html';

async function signOut() {
  stopSpeaking();
  closeSheet();
  // The page navigates away before the auth observer can run, so clear the
  // person-scoped keys here or they wait for the next student on this device.
  forgetPersonScopedState();
  try {
    if (state.demo) {
      state.demoToken = null;
      state.user = null;
      state.entitlement = null;
    } else {
      await state.auth.signOut();
    }
  } catch (_) {
    toast('Could not sign out. Please try again.');
    return;
  }
  window.location.href = LANDING_URL;
}

// ── plans ───────────────────────────────────────────────────────────────────
const PLAN_COPY = {
  free: {
    name: 'Free',
    price: '₹0',
    unit: 'forever',
    features: [
      '3 different lessons every month',
      'Re-watch those same lessons as often as you like',
      'Full catalogue browsing and 3-question previews',
      'No card, no trial that turns into a charge',
    ],
    note: 'A good fit for one subject you are stuck on.',
    cta: 'You are here',
  },
  subject_pass: {
    name: 'Subject Pass',
    price: '₹199',
    unit: 'for 45 days',
    features: [
      'Every lesson in one subject, for 45 days',
      'Practice questions, graded with explanations',
      'Revision queue built from what you got wrong',
      'Works out at about ₹4 a day',
    ],
    note: 'One subject standing between you and the exam.',
    cta: 'Unlock a subject',
  },
  semester: {
    name: 'Semester',
    price: '₹499',
    unit: 'for 120 days',
    features: [
      'Every lesson in one programme and semester',
      'Practice, grading and revision included',
      'New lessons in that semester are added free',
      'Priced for one exam, not a whole year',
    ],
    note: 'Most students buy this in exam month.',
    cta: 'Take the semester',
  },
  annual: {
    name: 'Annual',
    price: '₹899',
    unit: 'for a full year',
    features: [
      'Every lesson in the catalogue for a year',
      'All programmes, subjects and semesters',
      'Practice and revision included throughout',
      'Worth it if you have more than one semester left',
    ],
    note: 'Cheapest per month if you will sit two exams.',
    cta: 'Go annual',
  },
};

/**
 * The plan record as the server reports it in listCatalog (owner price
 * overrides applied), or null. The fallback is PLAN_COPY — kept in sync with
 * the code defaults by a test — so the page still shows prices if the field
 * is missing (demo mode, older cache).
 */
function serverPlan(planId) {
  if (!state.plans || !Array.isArray(state.plans)) return null;
  return state.plans.find((plan) => plan && plan.id === planId) || null;
}

/**
 * The plan's name, as the owner set it in the console, or the code default.
 * Names are copy: the plan id, the scope and every stored order stay the same,
 * so renaming a plan can never break a purchase already made.
 */
function planDisplayName(planId) {
  const server = serverPlan(planId);
  const name = server && typeof server.name === 'string' ? server.name.trim() : '';
  if (name) return name;
  const copy = PLAN_COPY[planId];
  return copy ? copy.name : planId;
}

function planPriceLabel(planId) {
  const server = serverPlan(planId);
  if (server && Number.isFinite(server.pricePaise)) {
    const rupees = server.pricePaise / 100;
    return {
      price: Number.isInteger(rupees) ? `₹${rupees}` : `₹${rupees.toFixed(2)}`,
      unit: server.durationDays ? `for ${server.durationDays} days` : 'forever',
    };
  }
  const copy = PLAN_COPY[planId];
  return copy ? { price: copy.price, unit: copy.unit } : { price: '', unit: '' };
}

function renderPlans() {
  const body = $('plansBody');
  const featured = 'semester';
  body.innerHTML = Object.entries(PLAN_COPY).map(([id, plan]) => {
    const current = state.entitlement && state.entitlement.planId === id;
    const label = planPriceLabel(id);
    return `
    <div class="plan${id === featured ? ' featured' : ''}">
      ${id === featured ? '<span class="plan-badge">Most students pick this</span>' : ''}
      <h3>${esc(planDisplayName(id))}</h3>
      <div class="price">${esc(label.price)} <small>${esc(label.unit)}</small></div>
      ${plan.note ? `<p class="plan-note">${esc(plan.note)}</p>` : ''}
      <ul>${plan.features.map((feature) => `
        <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="color:var(--forest);flex:0 0 auto;margin-top:3px"><path d="m4 12 5 5L20 6"/></svg><span>${esc(feature)}</span></li>`).join('')}
      </ul>
      <button class="btn ${id === featured ? 'btn-primary' : ''} btn-block" type="button"
        ${id === 'free' || (current && id !== 'subject_pass') ? 'disabled' : ''}
        onclick="startPurchase('${id}')">${current && id !== 'subject_pass' ? 'Your current plan' : esc(plan.cta)}</button>
    </div>`;
  }).join('');
}

/**
 * Begin a purchase.
 *
 * The server creates the order and returns the amount; this function never
 * sends a price. Razorpay Checkout is loaded on demand so the storefront stays
 * fast on a phone data connection.
 *
 * Until the Razorpay keys are configured, the button explains what is missing
 * instead of failing silently — launch week should not depend on a debugger.
 */
/**
 * Collect the plan's scope in an accessible dialog before creating the order.
 * A browser prompt gave learners no list of valid subjects or semesters, so a
 * typo could produce an order for the wrong scope — or fail server validation.
 */
function startPurchase(planId, hints = {}) {
  if (!state.user) {
    openAuth('Sign in first so the plan attaches to your account.');
    return;
  }
  const plan = PLAN_COPY[planId];
  if (!plan || planId === 'free') return;

  const label = planPriceLabel(planId);
  state.purchase = { planId, hints };
  $('purchaseTitle').textContent = `Unlock ${planDisplayName(planId)}`;
  const summary = $('purchaseSummary');
  summary.innerHTML = `<b>${esc(planDisplayName(planId))} · ${esc(label.price)} ${esc(label.unit)}</b>${esc(plan.note)}`;
  $('purchaseError').textContent = '';

  const known = knownLessons();
  const subjects = [...new Set(known.map((lesson) => lesson.subject).filter(Boolean))].sort();
  const programmes = [...new Set(PROGRAMS.slice(1).concat(known.map((lesson) => lesson.program).filter(Boolean)))];
  const semesters = [...new Set(SEMESTERS.concat(known.map((lesson) => String(lesson.semester || '')).filter(Boolean)))];

  const needsSubject = planId === 'subject_pass';
  const needsSemester = planId === 'semester';
  $('purchaseSubjectField').hidden = !needsSubject;
  $('purchaseProgrammeField').hidden = !needsSemester;
  $('purchaseSemesterField').hidden = !needsSemester;

  if (needsSubject) {
    purchaseSubjectList = subjects;
    $('purchaseSubjectFilter').value = '';
    renderPurchaseSubjects(hints.subject || '');
    purchaseCartSubjects = hints.subject && purchaseSubjectList.includes(hints.subject) ? [hints.subject] : [];
    renderPurchaseCart();
    // The browsed page may not contain every subject. Load the full catalogue
    // index (cached after the first read) and refresh the list when it arrives.
    if (!state.index) {
      loadCatalogIndex().then((index) => {
        state.index = index;
        purchaseSubjectList = [...new Set(knownLessons().map((lesson) => lesson.subject).filter(Boolean))].sort();
        renderPurchaseSubjects();
      }).catch(() => {});
    }
    // The subject list must name every subject on the shelf, so it needs the
    // lesson cards — fetched here, once, rather than on page load.
    loadCatalogLessons().then((lessons) => {
      if (!Array.isArray(lessons) || !lessons.length) return;
      purchaseSubjectList = [...new Set(lessons.map((lesson) => lesson.subject).filter(Boolean))].sort();
      renderPurchaseSubjects();
    }).catch(() => {});
  }
  if (needsSemester) {
    $('purchaseProgramme').innerHTML = programmes
      .map((programme) => `<option value="${esc(programme)}">${esc(programme)}</option>`).join('');
    $('purchaseProgramme').value = hints.programme || state.entitlement?.scopeProgramme || 'B.Com';
    $('purchaseSemester').innerHTML = '<option value="">Any semester</option>'
      + semesters.map((semester) => `<option value="${esc(semester)}">Semester ${esc(semester)}</option>`).join('');
    $('purchaseSemester').value = /^\d{1,2}$/.test(String(hints.semester || '')) ? String(hints.semester) : '';
    $('purchaseBranch').innerHTML = '<option value="">Select your branch</option>'
      + BRANCHES.map((branch) => `<option value="${esc(branch)}">${esc(branch)}</option>`).join('');
    // Prefer the branch this learner chose at sign-up, then the last purchase.
    const profileBranch = BRANCHES.includes(state.myBranchKey) ? state.myBranchKey : '';
    $('purchaseBranch').value = BRANCHES.includes(hints.branch) ? hints.branch
      : (BRANCHES.includes(state.entitlement?.scopeBranch) ? state.entitlement.scopeBranch : profileBranch);
    syncPurchaseBranch();
  }

  $('purchaseDialog').classList.add('open');
  if (needsSubject) $('purchaseSubject').focus();
  else if (needsSemester) $('purchaseProgramme').focus();
  else $('purchaseConfirm').focus();
}

let purchaseSubjectList = [];

/** Filterable subject dropdown. Typing narrows the list; the choice is kept if it still matches. */
function renderPurchaseSubjects(selected = '') {
  const select = $('purchaseSubject');
  const query = $('purchaseSubjectFilter').value.trim().toLowerCase();
  const all = purchaseSubjectList.slice();
  const chosen = selected || select.value;
  if (chosen && !all.includes(chosen)) all.push(chosen);
  all.sort();
  const shown = query ? all.filter((subject) => subject.toLowerCase().includes(query)) : all;
  select.innerHTML = '<option value="">Choose a subject</option>'
    + shown.map((subject) => `<option value="${esc(subject)}">${esc(subject)}</option>`).join('');
  if (chosen && shown.includes(chosen)) select.value = chosen;
  $('purchaseSubjectCount').textContent = shown.length === all.length
    ? `${all.length} subjects`
    : `${shown.length} of ${all.length} subjects match`;
}

/** Subject cart: each pick is added, the total is shown, and 2+ subjects suggest the annual pass. */
let purchaseCartSubjects = [];
const MAX_CART_SUBJECTS = 10;

function planRupees(planId) {
  const server = serverPlan(planId);
  if (server && Number.isFinite(server.pricePaise)) return server.pricePaise / 100;
  const copy = PLAN_COPY[planId];
  return copy ? Number(String(copy.price).replace(/[^\d.]/g, '')) || 0 : 0;
}

function addPurchaseSubject() {
  const picked = $('purchaseSubject').value.trim();
  if (!picked) {
    $('purchaseError').textContent = 'Choose a subject from the list first.';
    return;
  }
  if (purchaseCartSubjects.includes(picked)) {
    $('purchaseError').textContent = `${picked} is already in your cart.`;
    return;
  }
  if (purchaseCartSubjects.length >= MAX_CART_SUBJECTS) {
    $('purchaseError').textContent = `You can add up to ${MAX_CART_SUBJECTS} subjects in one purchase.`;
    return;
  }
  purchaseCartSubjects.push(picked);
  $('purchaseError').textContent = '';
  $('purchaseSubject').value = '';
  renderPurchaseCart();
}

function removePurchaseSubject(index) {
  purchaseCartSubjects.splice(index, 1);
  $('purchaseError').textContent = '';
  renderPurchaseCart();
}

function renderPurchaseCart() {
  const list = $('purchaseCart');
  list.innerHTML = purchaseCartSubjects.map((subject, index) => `
    <li><span>${esc(subject)}</span>
      <button class="btn btn-ghost" type="button" aria-label="Remove ${esc(subject)}" onclick="removePurchaseSubject(${index})">Remove</button></li>`).join('');
  const count = purchaseCartSubjects.length;
  const perSubject = planRupees('subject_pass');
  const total = count * perSubject;
  $('purchaseTotal').textContent = count
    ? `${count} subject${count === 1 ? '' : 's'} × ₹${perSubject} = ₹${total}`
    : '';
  const annual = planRupees('annual');
  const upsell = $('purchaseUpsell');
  upsell.hidden = count < 2;
  if (count >= 2) {
    // Only claim a saving when the annual pass really costs less than this cart.
    const saving = total - annual;
    upsell.innerHTML = `<strong>Buying ${count} subjects?</strong>
      <span>The annual pass (₹${annual} for 365 days) covers every subject in every semester, including ones you add later.${saving > 0 ? ` It costs ₹${saving} less than this cart.` : ` It costs ₹${-saving} more than this cart today, and it keeps working for a full year.`}</span>
      <button class="btn" type="button" onclick="switchPurchaseToAnnual()">See the annual pass</button>`;
  }
}

function switchPurchaseToAnnual() {
  closePurchase();
  startPurchase('annual');
}

function closePurchase() {
  $('purchaseDialog').classList.remove('open');
  state.purchase = null;
}

function confirmPurchaseScope(event) {
  if (event && event.preventDefault) event.preventDefault();
  const current = state.purchase;
  if (!current) return;
  const scope = {};

  if (current.planId === 'subject_pass') {
    // A subject still selected in the list counts as part of the cart.
    const pending = $('purchaseSubject').value.trim();
    if (pending && !purchaseCartSubjects.includes(pending)) purchaseCartSubjects.push(pending);
    if (!purchaseCartSubjects.length) {
      $('purchaseError').textContent = 'Choose a subject and add it to your cart.';
      $('purchaseSubject').focus();
      return;
    }
    scope.subjects = purchaseCartSubjects.slice();
    scope.subject = scope.subjects[0];
  } else if (current.planId === 'semester') {
    scope.programme = $('purchaseProgramme').value.trim();
    scope.semester = $('purchaseSemester').value.trim();
    if (!scope.programme) {
      $('purchaseError').textContent = 'Choose your programme.';
      return;
    }
    if (scope.semester && !/^\d{1,2}$/.test(scope.semester)) {
      $('purchaseError').textContent = 'Choose a semester number, or leave it on Any semester.';
      return;
    }
    if (scope.programme === BRANCH_PROGRAMME) {
      scope.branch = $('purchaseBranch').value.trim();
      if (!BRANCHES.includes(scope.branch)) {
        $('purchaseError').textContent = 'Choose your branch: CSE, ECE, EEE, MECH or CIVIL.';
        $('purchaseBranch').focus();
        return;
      }
    }
  }

  $('purchaseError').textContent = '';
  startPurchaseOrder(current.planId, scope);
}

/** Server creates the order; the client only renders what it returns. */
async function startPurchaseOrder(planId, scope) {
  try {
    const order = await call('createPlanOrder', { planId, ...scope });
    closePurchase();
    await launchCheckout(order);
  } catch (error) {
    // The server's payment messages are written for learners; show them as-is.
    const message = error && error.message && String(error.code || '').includes('unavailable')
      ? error.message
      : friendlyError(error);
    // Keep the dialog open so the learner sees why, and can correct the choice.
    if ($('purchaseDialog').classList.contains('open')) $('purchaseError').textContent = message;
    else toast(message);
  }
}

/** The branch picker only applies to engineering, where branches are the unit. */
function syncPurchaseBranch() {
  const engineering = $('purchaseProgramme').value === BRANCH_PROGRAMME;
  $('purchaseBranchField').hidden = !engineering;
}

/**
 * Razorpay Checkout. Loaded from their CDN only when a purchase starts.
 * The amount comes from the server-created order, never from this file.
 */
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve(true);
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
}

async function launchCheckout(order) {
  if (order.demoCheckout || state.demo) {
    await runDemoCheckout(order);
    return;
  }
  const loaded = await loadRazorpay();
  if (!loaded) {
    toast('Could not reach the payment window. Check your connection and try again.');
    return;
  }
  // The key id arrives with the order: the browser never holds a pricing or
  // configuration source of its own.
  const key = order.keyId || window.RAZORPAY_KEY_ID;
  if (!key) {
    toast('Payments are being switched on. Use an access code from your campus representative, or try again shortly.');
    return;
  }

  const checkout = new window.Razorpay({
    key,
    amount: order.amountPaise,
    currency: order.currency,
    name: 'Vriddhi Lesson Studio',
    description: `${order.planName}${order.subject ? ' · ' + order.subject : order.programme ? ' · ' + order.programme + (order.branch ? ' · ' + order.branch : '') : ''}`,
    order_id: order.razorpayOrderId,
    prefill: { email: state.user.email || '' },
    notes: { orderId: order.orderId, uid: state.user.uid },
    theme: { color: '#315b49' },
    handler: async (response) => {
      // Razorpay Checkout hands back a signed handshake. Confirming it server
      // side activates the plan immediately; the webhook remains the backstop
      // if the learner closes the tab before this resolves.
      toast('Payment received. Activating your plan…');
      try {
        // The server verifies the signature against the Razorpay order id it
        // stored when it created this order; the browser sends only the
        // checkout handshake.
        await call('confirmCheckoutPayment', {
          orderId: order.orderId,
          razorpayPaymentId: response.razorpay_payment_id,
          razorpaySignature: response.razorpay_signature,
        });
        toast('Your plan is active. Enjoy the lessons.');
        await refreshEntitlement();
        await refreshRevisionButton();
      } catch (error) {
        // Never tell a paying learner the payment failed because a network
        // call did: the webhook may still activate it a few seconds later.
        toast('Payment received. Your plan will appear shortly.');
        setTimeout(refreshEntitlement, 6000);
      }
    },
    modal: {
      ondismiss: () => toast('Payment window closed. Nothing was charged.'),
    },
  });
  checkout.open();
}

/**
 * Sandbox checkout.
 *
 * Shows the same order summary a learner would see, then calls the same
 * confirmation endpoint. It is deliberately a separate, obvious panel: nobody
 * should mistake a demo payment for a real one during launch rehearsal.
 */
async function runDemoCheckout(order) {
  state.demoCheckout = order;
  const dialog = $('demoPayDialog');
  const summary = $('demoPaySummary');
  const amount = `₹${(order.amountPaise / 100).toFixed(0)}`;
  summary.innerHTML = `
    <div class="demo-pay-row"><span>${esc(order.planName)}</span><b>${esc(amount)}</b></div>
    <div class="demo-pay-row"><span>Order</span><code>${esc(order.orderId)}</code></div>
    <div class="demo-pay-row"><span>Currency</span><span>INR</span></div>`;
  dialog.classList.add('open');
  $('demoPayConfirm').focus();
}

async function confirmDemoPayment() {
  const order = state.demoCheckout;
  if (!order) return;
  const button = $('demoPayConfirm');
  button.disabled = true;
  button.textContent = 'Confirming…';
  try {
    await call('confirmCheckoutPayment', { orderId: order.orderId });
    closeDemoPay();
    toast('Payment simulated. Your plan is active.');
    await refreshEntitlement();
    await refreshRevisionButton();
  } catch (error) {
    toast(friendlyError(error));
  } finally {
    button.disabled = false;
    button.textContent = 'Simulate successful payment';
  }
}

function closeDemoPay() {
  $('demoPayDialog').classList.remove('open');
  state.demoCheckout = null;
}

// ── access codes ────────────────────────────────────────────────────────────
function openRedeem() {
  if (!state.user) {
    openAuth('Sign in first, then redeem your code.');
    return;
  }
  $('redeemDialog').classList.add('open');
  $('redeemCode').focus();
}

function closeRedeem() {
  $('redeemDialog').classList.remove('open');
  $('redeemError').textContent = '';
}

async function submitRedeem(event) {
  event.preventDefault();
  const code = $('redeemCode').value.trim();
  $('redeemError').textContent = '';
  try {
    const result = await call('redeemAccessCode', { code });
    closeRedeem();
    toast(`${result.planName} unlocked. Enjoy.`);
    refreshEntitlement();
  } catch (error) {
    $('redeemError').textContent = friendlyError(error);
  }
}

// ── entitlement ─────────────────────────────────────────────────────────────
/**
 * Plans entry points (owner request): once a learner is ON a paid plan the
 * loud "Plans" button leaves the nav — a small icon takes over so the page
 * reads like their product, not a sales page. Signed-out and free learners
 * keep the full button (that is the conversion path).
 */
function renderPlanEntries(account) {
  const button = $('planButton');
  const icon = $('planIcon');
  const active = Boolean(account && account.active);
  if (button) button.hidden = active;
  if (icon) {
    icon.hidden = !active;
    if (account && account.planName) icon.title = `${account.planName} — view your plan`;
  }
  const heroPlans = $('heroPlansBtn');
  if (heroPlans) heroPlans.hidden = active;
}

function renderCreditPill() {
  const el = $('creditPill');
  if (!el) return;
  const account = state.entitlement;
  if (!state.user || !account) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  if (account.unlimitedFree) {
    el.textContent = 'Unlimited free access';
  } else if (account.planId !== 'free') {
    el.textContent = `${account.planName}${account.daysRemaining ? ` · ${account.daysRemaining}d left` : ''}`;
  } else {
    const limit = account.monthlyLessonLimit ?? 3;
    const left = Math.max(0, limit - (account.usedThisMonth || 0));
    el.textContent = `${left} of ${limit} free left`;
  }
}

async function refreshEntitlement() {
  if (!state.user) {
    state.entitlement = null;
    renderCreditPill();
    renderPlans();
    renderCatalogue();
    return;
  }
  try {
    state.entitlement = await call('getMyEntitlement');
    const account = state.entitlement;
    if (account.active && account.validUntil) {
      heroNote(`Your ${account.planName} plan is active — ${account.daysRemaining} day${account.daysRemaining === 1 ? '' : 's'} left.`);
    } else if (account.unlimitedFree) {
      heroNote('Your account has unlimited free lessons — open anything.');
    } else if (account.monthlyLessonLimit) {
      const left = Math.max(0, account.monthlyLessonLimit - account.usedThisMonth);
      heroNote(left > 0
        ? `${left} of ${account.monthlyLessonLimit} free lessons left this month. No card needed.`
        : `You have used your free lessons this month. A Subject Pass is ${planPriceLabel('subject_pass').price}.`);
    }
    renderCreditPill();
    renderPlanEntries(account);
    renderPlans();
    renderCatalogue();
  } catch (error) {
    console.error('Entitlement lookup failed:', error.code || 'unknown');
  }
}


// ── practice ────────────────────────────────────────────────────────────────
/* Questions arrive from the server with answers already stripped, so this
 * module cannot "know" the right option until the attempt is graded. That is
 * the point: the UI must not be the source of truth for grading. */

// ── lesson feedback ──────────────────────────────────────────────────────────
// After each lesson: a 1 to 5 star rating and an optional suggestion. The server
// checks it and writes it to the team's sheet. Sent lessons are remembered for
// this visit so the thank-you stays after closing and reopening the lesson.
const FEEDBACK_SENT = new Set();

function renderLessonFeedback(lessonId) {
  const box = $('lessonFeedback');
  if (!box) return;
  box.hidden = false;
  box.dataset.lessonId = lessonId;
  if (FEEDBACK_SENT.has(lessonId)) {
    box.innerHTML = feedbackThanksHtml();
    return;
  }
  state.feedbackRating = 0;
  box.innerHTML = `
    <div class="feedback-head"><h4>How was this lesson?</h4><span class="feedback-note">Your rating helps us improve the next lessons.</span></div>
    <div class="stars" role="radiogroup" aria-label="Rating, from 1 to 5 stars">
      ${[1, 2, 3, 4, 5].map(n => `<button class="star" type="button" role="radio" aria-checked="false" aria-label="${n} star${n === 1 ? '' : 's'}" data-rating="${n}" onclick="setLessonRating(${n})">★</button>`).join('')}
    </div>
    <label class="feedback-label" for="feedbackSuggestion">What should we improve? (optional)</label>
    <textarea id="feedbackSuggestion" maxlength="500" rows="3" placeholder="For example: a worked example for the second formula"></textarea>
    <div class="feedback-actions">
      <button class="btn btn-primary btn-sm" type="button" id="feedbackSubmit" onclick="submitLessonFeedback()" disabled>Send feedback</button>
      <span class="error-text" id="feedbackError" role="alert"></span>
    </div>`;
}

function feedbackThanksHtml() {
  return '<div class="feedback-head"><h4>Thank you</h4><span class="feedback-note">Your feedback is saved. It helps us choose the next lessons.</span></div>';
}

function setLessonRating(rating) {
  state.feedbackRating = rating;
  document.querySelectorAll('#lessonFeedback .star').forEach(button => {
    const value = Number(button.dataset.rating);
    button.classList.toggle('on', value <= rating);
    button.setAttribute('aria-checked', String(value === rating));
  });
  $('feedbackSubmit').disabled = false;
}

async function submitLessonFeedback() {
  const box = $('lessonFeedback');
  const lessonId = box && box.dataset.lessonId;
  if (!lessonId || !state.feedbackRating) return;
  $('feedbackError').textContent = '';
  $('feedbackSubmit').disabled = true;
  try {
    await call('submitLessonFeedback', {
      lessonId,
      rating: state.feedbackRating,
      suggestion: $('feedbackSuggestion').value.trim(),
    });
    FEEDBACK_SENT.add(lessonId);
    box.innerHTML = feedbackThanksHtml();
  } catch (error) {
    $('feedbackError').textContent = friendlyError(error);
    $('feedbackSubmit').disabled = false;
  }
}

async function loadPractice(lessonId) {
  const panel = $('practice');
  const body = $('practiceBody');
  const mastery = $('practiceMastery');
  panel.hidden = false;
  body.innerHTML = '<p class="qresult">Loading practice…</p>';
  mastery.textContent = '';
  state.practice = null;
  state.answers = {};
  state.graded = null;

  try {
    const data = await call('getLessonPractice', { lessonId });
    if (!data.allowed) {
      // A learner can open a lesson but be outside the practice scope only if
      // the plan changed mid-session; render it as a small, non-blocking note.
      body.innerHTML = '<p class="qresult">Practice is included with the paid plans.</p>';
      return;
    }
    if (!data.questions || !data.questions.length) {
      body.innerHTML = `<p class="qresult">${esc(data.unavailable || 'Practice for this lesson is being prepared.')}</p>`;
      return;
    }
    state.practice = data;
    renderPractice();
  } catch (error) {
    body.innerHTML = `<p class="qresult">${esc(friendlyError(error))}</p>`;
  }
}

function renderPractice() {
  const data = state.practice;
  const body = $('practiceBody');
  if (!data) return;

  if (data.mastery && data.mastery.total) {
    $('practiceMastery').textContent = `${data.mastery.mastery}% secure`;
  } else {
    $('practiceMastery').textContent = '';
  }

  if (state.graded) {
    renderPracticeResult();
    return;
  }

  body.innerHTML = data.questions.map((question, index) => `
    <div class="qcard">
      <p class="qtext">${index + 1}. ${esc(question.question)}</p>
      <div class="opts" role="group" aria-label="Question ${index + 1}">
        ${question.options.map((option, optionIndex) => `
          <button class="opt" type="button"
            aria-pressed="${state.answers[question.id] === optionIndex}"
            onclick="chooseAnswer(${esc(JSON.stringify(question.id))}, ${optionIndex})">
            <span class="key">${String.fromCharCode(65 + optionIndex)}</span>
            <span>${esc(option)}</span>
          </button>`).join('')}
      </div>
    </div>`).join('') + `
    <div class="practice-actions">
      <button class="btn btn-primary btn-sm" type="button" id="practiceSubmit" onclick="submitPractice()">
        Check my answers
      </button>
      <span class="who" id="practiceHint">${Object.keys(state.answers).length} of ${data.questions.length} answered</span>
    </div>`;
}

function chooseAnswer(questionId, optionIndex) {
  if (state.graded || state.submitting) return;
  state.answers[questionId] = optionIndex;
  renderPractice();
}

async function submitPractice() {
  if (!state.practice || state.submitting) return;
  const unanswered = state.practice.questions.filter(question => state.answers[question.id] === undefined);
  if (unanswered.length) {
    toast(`Answer all ${state.practice.questions.length} questions before checking — or leave them blank and they count as wrong.`);
  }
  state.submitting = true;
  const button = $('practiceSubmit');
  if (button) {
    button.disabled = true;
    button.textContent = 'Checking…';
  }

  try {
    const data = await call('submitPracticeAttempt', {
      lessonId: state.activeLessonId,
      // A stable id makes the request idempotent: a retry cannot double-count.
      attemptId: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      answers: state.answers,
    });
    state.graded = data;
    renderPractice();
    refreshRevisionButton();
  } catch (error) {
    toast(friendlyError(error));
    if (button) {
      button.disabled = false;
      button.textContent = 'Check my answers';
    }
  } finally {
    state.submitting = false;
  }
}

function renderPracticeResult() {
  const grade = state.graded;
  const data = state.practice;
  const body = $('practiceBody');

  body.innerHTML = `
    <div class="practice-score">
      <div class="big">${grade.correct}/${grade.total}</div>
      <p>${grade.passed
        ? 'That is a pass. The missed ones will come back in your revision queue.'
        : 'Not quite. The ones you missed are now in your revision queue for tomorrow.'}</p>
    </div>
    ${data.questions.map((question, index) => {
      const result = grade.results.find(item => item.id === question.id) || {};
      return `
      <div class="qcard">
        <p class="qtext">${index + 1}. ${esc(question.question)}</p>
        <div class="opts">
          ${question.options.map((option, optionIndex) => {
            const isAnswer = optionIndex === result.answerIndex;
            const isChosen = optionIndex === result.chosen;
            const cls = isAnswer ? ' correct' : (isChosen ? ' wrong' : '');
            return `
            <button class="opt${cls}" type="button" disabled>
              <span class="key">${String.fromCharCode(65 + optionIndex)}</span>
              <span>${esc(option)}${isAnswer ? ' · correct' : (isChosen ? ' · your answer' : '')}</span>
            </button>`;
          }).join('')}
        </div>
        ${result.explanation ? `<p class="qresult"><b>Why:</b> ${esc(result.explanation)}</p>` : ''}
      </div>`;
    }).join('')}
    <div class="practice-actions">
      <button class="btn btn-sm" type="button" onclick="retryPractice()">Try again</button>
      <button class="btn btn-ghost btn-sm" type="button" onclick="openRevision()">Go to revision</button>
    </div>`;
}

function retryPractice() {
  state.graded = null;
  state.answers = {};
  renderPractice();
}

// ── revision ────────────────────────────────────────────────────────────────

async function openRevision() {
  if (!state.user) {
    openAuth('Sign in to keep a revision queue.');
    return;
  }
  const dialog = $('revisionDialog');
  const body = $('revisionBody');
  dialog.classList.add('open');
  body.innerHTML = '<p class="qresult">Loading your queue…</p>';
  $('revisionSub').textContent = 'Five minutes on what you got wrong.';

  try {
    const data = await call('getRevisionQueue');
    state.revision = data;
    renderRevision();
  } catch (error) {
    body.innerHTML = `<p class="qresult">${esc(friendlyError(error))}</p>`;
  }
}

function closeRevision() {
  $('revisionDialog').classList.remove('open');
}

function renderRevision() {
  const data = state.revision;
  const body = $('revisionBody');
  if (!data) return;

  if (!data.items.length) {
    body.innerHTML = `
      <div class="practice-score">
        <div class="big">All clear</div>
        <p>Nothing is due today. Practise a lesson and anything you miss will appear here tomorrow.</p>
      </div>
      <div class="practice-actions">
        <button class="btn btn-primary btn-sm" type="button" onclick="closeRevision();scrollToCatalogue()">Find a lesson</button>
      </div>`;
    return;
  }

  $('revisionSub').textContent = `${data.items.length} question${data.items.length === 1 ? '' : 's'} due${data.moreDue ? ` · ${data.moreDue} more later` : ''}`;

  body.innerHTML = data.items.map((item, index) => `
    <div class="qcard">
      <div class="revision-topic">${esc(item.subject || 'Lesson')}${item.topic ? ' · ' + esc(item.topic) : ''}</div>
      <p class="qtext">${index + 1}. ${esc(item.question.question)}</p>
      <div class="opts" role="group" aria-label="Revision question ${index + 1}">
        ${item.question.options.map((option, optionIndex) => `
          <button class="opt" type="button"
            aria-pressed="${state.answers[item.question.id] === optionIndex}"
            onclick="chooseAnswer(${esc(JSON.stringify(item.question.id))}, ${optionIndex})">
            <span class="key">${String.fromCharCode(65 + optionIndex)}</span>
            <span>${esc(option)}</span>
          </button>`).join('')}
      </div>
    </div>`).join('');
}

async function refreshRevisionButton() {
  const button = $('reviseButton');
  if (!button) return;
  if (!state.user) {
    button.hidden = true;
    return;
  }
  try {
    const data = await call('getRevisionQueue');
    button.hidden = false;
    button.textContent = data.dueCount ? `Revise (${data.dueCount})` : 'Revise';
  } catch (_) {
    button.hidden = false;
    button.textContent = 'Revise';
  }
}

// ── boot ────────────────────────────────────────────────────────────────────
const HERO_EYEBROW_DEFAULT = 'Reviewed by an academic before it ships';

function renderAuthState() {
  const button = $('authButton');
  const who = $('whoLabel');
  const account = $('accountLink');
  // The hero must visibly change when a learner signs in (owner report: the
  // page used to look identical before and after). Primary CTA becomes
  // "continue where you left off", the eyebrow greets them, and the note line
  // is handled by refreshEntitlement's plan state.
  const primaryCta = $('heroPrimaryCta');
  if (primaryCta) {
    primaryCta.textContent = state.user ? 'Continue where you left off' : 'Watch a lesson now';
    primaryCta.onclick = state.user ? continueLastLesson : openFirstFreeLesson;
  }
  const eyebrow = $('heroEyebrow');
  if (eyebrow) eyebrow.textContent = state.user ? 'Welcome back — pick up where you stopped' : HERO_EYEBROW_DEFAULT;
  if (state.user) {
    button.textContent = 'Sign out';
    button.onclick = signOut;
    // Signed-in chrome: quiet sign-out, email + credits + Account visible.
    button.classList.remove('btn-primary');
    button.classList.add('btn-ghost');
    if (account) account.hidden = false;
    who.hidden = false;
    who.textContent = state.user.email || 'Signed in';
  } else {
    button.textContent = 'Sign in';
    button.onclick = () => openAuth();
    // Signed-out chrome: one loud CTA, no Account door (owner report: the two
    // states used to look identical).
    button.classList.add('btn-primary');
    button.classList.remove('btn-ghost');
    const revise = $('reviseButton');
    if (revise) revise.hidden = true;
    if (account) account.hidden = true;
    who.hidden = true;
    who.textContent = '';
    renderCreditPill();
    renderPlanEntries(null);
    renderProfileBanner();
  }
  renderProfileBanner();
}

let signInPromptShown = false;

function boot() {
  preloadMoodArt();
  try {
    if (window.localStorage && window.localStorage.getItem('vriddhiAutoPlay') === '0') state.autoAdvance = false;
  } catch (_) { /* private mode */ }
  try {
    const remembered = window.localStorage ? window.localStorage.getItem('vriddhiProgramme') : '';
    if (remembered && (PROGRAMS.includes(remembered) || remembered === UG_GROUP)) {
      state.myProgramme = remembered;
      state.filter = remembered;
    }
  } catch (_) { /* private mode: no remembered scoping */ }
  try {
    const branch = window.localStorage ? window.localStorage.getItem('vriddhiBranchKey') : '';
    if (branch) state.myBranchKey = branch;
  } catch (_) { /* private mode */ }
  applyShelfDeepLink();
  const phoneInput = $('authPhone');
  if (phoneInput) {
    phoneInput.addEventListener('input', () => {
      const clamped = clampPhoneInput(phoneInput.value);
      if (clamped !== phoneInput.value) phoneInput.value = clamped;
    });
  }
  const autoButton = $('autoPlayToggle');
  if (autoButton) autoButton.textContent = `Auto-play: ${state.autoAdvance ? 'On' : 'Off'}`;
  // Remembered lesson language (owner: five regional languages). Signed-out
  // learners keep the preference but translations start after sign-in.
  try {
    const savedLang = window.localStorage ? window.localStorage.getItem('vriddhiLanguage') : '';
    if (savedLang && LESSON_LANGUAGES[savedLang]) state.language = savedLang;
  } catch (_) { /* private mode */ }
  const langSelect = $('langSelect');
  if (langSelect) langSelect.value = state.language;
  try {
    if (window.localStorage) {
      const saved = JSON.parse(window.localStorage.getItem('vriddhiDoubts') || '[]');
      if (Array.isArray(saved)) state.doubtHistory = saved.slice(0, 8);
    }
  } catch (_) { /* corrupt storage: start fresh */ }
  renderDoubtHistory();
  if (state.demo) {
    const doubt = $('doubt');
    if (doubt) doubt.hidden = true;
  }
  renderFilters();
  renderPlans();
  startHero();

  // The backend client must exist before the first fetch, otherwise the
  // catalogue request is rejected locally and the page opens on an error
  // state even though everything is fine.
  initBackend();

  // A company-prep link arrives with a search already typed. The query can only
  // run once the catalogue is on the page (Firestore has no substring query), so
  // it is applied after the first load rather than before it.
  Promise.resolve(loadCatalogue(true))
    .then(() => { if (state.query) refreshSearch(); })
    .catch(() => {});

  $('sheetPlay').addEventListener('click', speakScene);

  // Escape closes whichever layer is open, topmost first.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('purchaseDialog').classList.contains('open')) closePurchase();
    else if ($('demoPayDialog').classList.contains('open')) closeDemoPay();
    else if ($('revisionDialog').classList.contains('open')) closeRevision();
    else if ($('redeemDialog').classList.contains('open')) closeRedeem();
    else if ($('authDialog').classList.contains('open')) closeAuth();
    else if ($('sheet').classList.contains('open')) closeSheet();
  });

  // Click the backdrop to dismiss.
  for (const [id, close] of [['authDialog', closeAuth], ['redeemDialog', closeRedeem], ['sheet', closeSheet], ['revisionDialog', closeRevision], ['purchaseDialog', closePurchase], ['demoPayDialog', closeDemoPay]]) {
    const el = $(id);
    el.addEventListener('click', (event) => {
      if (event.target === el) close();
    });
  }

}

/**
 * Wire the Firebase SDK. Kept separate from boot() so the order is explicit:
 * backend first, then the first catalogue fetch.
 *
 * Returns true when a client is ready. A missing config leaves the storefront
 * readable (the hero and plans are static) with an honest message instead of a
 * blank page.
 */
const DEMO_NOTE = 'Demo mode · three free lessons every month. Payments are simulated.';

/**
 * True on a local or sandbox preview host, and only there.
 *
 * Deliberately strict, and it fails closed. An earlier version treated a
 * missing `location.hostname` as local, which meant any environment without one
 * — a file:// page, a test harness, a future server-side render — silently
 * switched the shop into demo mode with simulated payments. Demo mode must be
 * an explicit allowlist match, never the result of absent information.
 */
function isLocalPreview() {
  const host = String((window.location && window.location.hostname) || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  return /(^|\.)e2b\.app$/.test(host) || /\.local$/.test(host);
}

/**
 * Deep links from the company-prep page: `?shelf=Placement Aptitude&q=Percentages`.
 *
 * A company's round links to the exact module it tests. Without this the link
 * could only open the shelf and leave the student to find the module by hand —
 * and if the shelf happened to be scoped to their own programme, the search would
 * come back empty for a lesson that is definitely published.
 *
 * Only values the storefront already knows are honoured, so a hand-edited URL can
 * never scope the page to a programme that does not exist.
 */
function applyShelfDeepLink() {
  let params;
  try {
    params = new URLSearchParams(window.location ? window.location.search : '');
  } catch (_) {
    return;
  }
  const shelf = String(params.get('shelf') || '').trim();
  if (shelf && (shelf === APTITUDE_SHELF || PROGRAMS.includes(shelf))) {
    state.filter = shelf;
    // An explicit shelf is a deliberate request: it outranks the remembered
    // programme for this page load, but the next visit without the parameter
    // still uses the learner's own scope.
    state.shelfPinned = true;
  }
  const find = String(params.get('q') || '').trim();
  if (find) {
    state.query = find;
    const input = $('findInput');
    if (input) input.value = find;
  }
}

/**
 * Explicit preview switch: ?preview=1 forces the demo storefront on any host.
 * Auto-detection stays strict (local hosts only) so a real student can never
 * land in demo mode by accident; this only runs when a human typed the
 * parameter on purpose — the owner checking content before publishing.
 */
function previewOverride() {
  try {
    const params = new URLSearchParams(window.location ? window.location.search : '');
    return params.get('preview') === '1';
  } catch (_) {
    return false;
  }
}


/**
 * App Check proves the requests come from this site, which limits scripted abuse
 * of the public browse endpoints. It starts only when a site key is configured;
 * without one, no token is sent and the server does not enforce it.
 */
function startAppCheck(app) {
  const key = window.APP_CHECK_SITE_KEY;
  if (!key || typeof window.firebase.appCheck !== 'function') return;
  try {
    window.firebase.appCheck(app).activate(key, true);
  } catch (error) {
    console.warn('App Check did not start:', error && error.message);
  }
}

function initBackend() {
  // Prefer the demo bridge on a local preview: it makes the whole funnel
  // clickable without a deployed Firebase project.
  if (isLocalPreview() || previewOverride()) {
    state.demo = true;
    const badge = document.getElementById('demoBadge');
    if (badge) badge.hidden = false;
    heroNote(DEMO_NOTE);
    renderPlans();
    return true;
  }

  if (!window.firebase || !window.FIREBASE_CONFIG) {
    console.error('Firebase config missing');
    $('catalogueBody').innerHTML = `
      <div class="state">
        <strong>The lesson service is not configured.</strong>
        <p>Firebase setup is missing. Please contact support.</p>
      </div>`;
    return false;
  }

  try {
    const app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(window.FIREBASE_CONFIG);
    startAppCheck(app);
    state.auth = window.firebase.auth(app);
    state.functions = app.functions('asia-south1');
    state.auth.onAuthStateChanged((user) => {
      const switched = adoptAccount(user);
      state.user = user;
      renderAuthState();
      if (user) {
        refreshEntitlement();
        refreshRevisionButton();
        // The new account's own profile re-scopes the shelf; until it arrives the
        // page shows the neutral view rather than the last person's.
        if (switched && (state.index || state.lessons.length)) loadCatalogue(true);
        restoreLearnerProfile();
      }
      else {
        state.entitlement = null;
        renderPlans();
        heroNote('Three free lessons every month. No card needed.');
        // A session that ends while the page is open (token expired, signed out
        // in another tab) must not keep the previous learner's lock state.
        if (state.lessons && state.lessons.length) renderCatalogue();
        // The landing page's "Sign in" button arrives here as ?signin=1.
        if (!signInPromptShown && new URLSearchParams(window.location.search).get('signin') === '1') {
          signInPromptShown = true;
          openAuth('');
        }
      }
    });
    return true;
  } catch (error) {
    console.error('Firebase init failed', error);
    return false;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

// Exposed for tests and for the inline handlers in prep.html.
window.VriddhiPrep = {
  state,
  openCourse,
  closeCourse,
  renderCourseIndex,
  drawStage,
  initBackend,
  loadPractice,
  renderPractice,
  chooseAnswer,
  submitPractice,
  openRevision,
  renderRevision,
  drawVisual,
  runDemoCheckout,
  confirmDemoPayment,
  isLocalPreview,
  previewOverride,
  esc,
  friendlyError,
  renderPlans,
  renderCreditPill,
  refreshEntitlement,
  renderCatalogue,
  coversLesson,
  passBadgeFor,
  serverPlan,
  planPriceLabel,
  rememberLastLesson,
  continueLastLesson,
  parseModuleLabel,
  buildCatalogTree,
  renderCatalogueTree,
  toggleSemester,
  toggleModule,
  toggleSubtopics,
  openLessonAt,
  applyPendingSceneIndex,
  applyProfileProgramme,
  renderPlanEntries,
  mergeSyllabusIntoTree,
  normalizeBranchKey,
  clampPhoneInput,
  adoptAccount,
  applyShelfDeepLink,
  renderShelfOffer,
  recordAccountLead,
  forgetPersonScopedState,
  renderProfileBanner,
  markProfileComplete,
  dismissProfileBanner,
  openProfileDialog,
  resetAuthDialog,
  renderPassBanner,
  applyProfileSemester,
  renderSceneRoadmap,
  matchesQuery,
  globalSearchHits,
  askForLesson,
  applyFind,
  clearFind,
  openTeaser,
  openFirstFreeLesson,
  openLesson,
  speakScene,
  signInWithGoogle,
  toggleAutoPlay,
  restoreDoubt,
  readProfileFields,
  setSemester,
  setFilter,
  setBranch,
  syncBranchField,
  restoreLearnerProfile,
  setLanguage,
  loadTranslations,
  LESSON_LANGUAGES,
  startPurchase,
  closePurchase,
  confirmPurchaseScope,
  renderPurchaseSubjects,
  addPurchaseSubject,
  removePurchaseSubject,
  renderPurchaseCart,
  PLAN_COPY,
  planDisplayName,
  TEMPLATE_PALETTES,
};
