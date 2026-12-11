/* Vriddhi Prep — B2C storefront client.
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
  functions: null,
  user: null,
  entitlement: null,
  authMode: 'signin',
  lessons: [],
  cursor: null,
  filter: '',
  // The lesson currently open in the sheet.
  active: null,
  scenes: [],
  sceneIndex: 0,
  speaking: false,
  pendingLessonId: null,
  // True when the open deck came from the offline pack rather than the network.
  deckFromPack: false,
  // Offline pack download state, rendered by renderOfflineCard().
  offlineBusy: false,
  offlineProgress: null,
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

const TEMPLATE_PALETTES = [
  { bg: '#145e61', fg: '#f6fcf8', accent: '#8fd6bb' },
  { bg: '#295a7c', fg: '#f7fbff', accent: '#a8cdea' },
  { bg: '#6c4f73', fg: '#fffaff', accent: '#d8b3dd' },
  { bg: '#506944', fg: '#fbfff7', accent: '#c2ddab' },
  { bg: '#965c38', fg: '#fffaf5', accent: '#eec49e' },
  { bg: '#405569', fg: '#f8fbff', accent: '#b3c9de' },
];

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
  // Soft field behind the text so copy stays legible over any drawing.
  const gradient = ctx.createLinearGradient(w, 0, w * 0.35, h);
  gradient.addColorStop(0, hexAlpha(palette.accent, 0.24));
  gradient.addColorStop(1, hexAlpha(palette.accent, 0));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);

  const drawn = drawVisual(ctx, w, h, scene, index, time, palette);
  drawWatermark(ctx, palette, w, h);
  ctx.restore();
  return drawn;
}

// The watermark is a deterministic hash of the account id — never the email,
// never the raw uid — so a screen recording of a paid lesson can be traced
// back to one account if it surfaces in a study group.
let watermarkMemo = { uid: '', text: '' };

function drawWatermark(ctx, palette, w, h) {
  if (!state.user || !window.VriddhiOffline) return;
  const uid = String(state.user.uid || '');
  if (watermarkMemo.uid !== uid) {
    watermarkMemo = { uid, text: window.VriddhiOffline.watermarkText(uid) };
  }
  ctx.save();
  ctx.globalAlpha = 0.14;
  ctx.fillStyle = palette.fg;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillText(watermarkMemo.text, w - 10, h - 8);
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
 * Draw the diagram for a scene.
 *
 * The domain diagrams live in lesson-visuals.js so the studio authoring tool and
 * the storefront draw identically, and so they can be previewed to PNG without a
 * browser (tools/preview-visuals.js). This function only decides where the
 * diagram goes and what colours it uses.
 *
 * The copy sits in the left third of the stage, so diagrams get the right of the
 * stage — except full-width charts, which draw edge to edge behind a scrim.
 */
const FULL_WIDTH_VISUALS = new Set(['line-chart', 'curve', 'supply-demand', 'area-growth', 'bars']);

function drawVisual(ctx, w, h, scene, index, time, palette) {
  const animation = scene.animation || {};
  const type = animation.visualType || (scene.kind === 'steps' ? 'flow' : 'concept-map');
  const visuals = window.VriddhiVisuals;
  if (!visuals) return;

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
  const box = full
    ? { x: w * 0.04, y: h * 0.16, w: w * 0.92, h: h * 0.76 }
    : { x: w * 0.42, y: h * 0.12, w: w * 0.56, h: h * 0.78 };

  if (full) {
    // Copy overlays a chart, so it needs a scrim to stay readable.
    const scrim = ctx.createLinearGradient(0, 0, w * 0.62, 0);
    scrim.addColorStop(0, hexAlpha(palette.bg, 0.94));
    scrim.addColorStop(0.72, hexAlpha(palette.bg, 0.72));
    scrim.addColorStop(1, hexAlpha(palette.bg, 0));
    ctx.save();
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  ctx.save();
  if (!full) ctx.globalAlpha = 0.94;
  const drawn = visuals.renderSceneDiagram(ctx, box, spec, progress, theme);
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
const PROGRAMS = ['All', 'B.Com', 'B.Sc', 'BBA', 'BA', 'B.E. / B.Tech'];

function renderFilters() {
  const el = $('filters');
  el.innerHTML = PROGRAMS.map((program) => {
    const value = program === 'All' ? '' : program;
    return `<button class="chip" type="button" aria-pressed="${state.filter === value}" onclick="setFilter(${JSON.stringify(value)})">${esc(program)}</button>`;
  }).join('');
}

function setFilter(value) {
  state.filter = value;
  state.cursor = null;
  state.lessons = [];
  renderFilters();
  loadCatalogue(true);
}

async function loadCatalogue(reset = false) {
  const body = $('catalogueBody');
  if (reset) {
    body.innerHTML = '<div class="state"><strong>Loading the catalogue…</strong><p>Fetching published lessons.</p></div>';
  }
  try {
    const data = await call('listCatalog', {
      limit: 12,
      program: state.filter || undefined,
      cursor: state.cursor || undefined,
    });
    state.lessons = reset ? data.lessons : state.lessons.concat(data.lessons);
    state.cursor = data.nextCursor;
    renderCatalogue();
  } catch (error) {
    body.innerHTML = `
      <div class="state">
        <strong>The catalogue could not load.</strong>
        <p>${esc(friendlyError(error))}</p>
      </div>`;
  }
}

function loadMore() {
  loadCatalogue(false);
}

function renderCatalogue() {
  const body = $('catalogueBody');
  const more = $('moreButton');

  if (!state.lessons.length) {
    body.innerHTML = `
      <div class="state">
        <strong>No lessons published yet.</strong>
        <p>The catalogue is being filled ahead of the 1 January launch. Check back shortly — or sign in and we will keep your place.</p>
      </div>`;
    more.hidden = true;
    return;
  }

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
  body.innerHTML = `<div class="cards">${state.lessons.map((lesson) => {
    const owned = unlocked.has(lesson.id);
    return `
    <button class="card${owned ? ' card-owned' : ''}" type="button" onclick="openLesson(${JSON.stringify(lesson.id)})">
      <div class="card-top">
        <span class="tag">${esc(lesson.subject || 'Lesson')}</span>
        ${owned
          ? '<span class="tag owned">Unlocked</span>'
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
        <span class="card-go">${owned ? 'Re-watch' : 'Open'} →</span>
      </div>
    </button>`;
  }).join('')}</div>`;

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

async function openLesson(lessonId) {
  if (!state.user) {
    state.pendingLessonId = lessonId;
    openAuth('Please sign in — the free lessons are tied to your account.');
    return;
  }

  showSheet('Loading…', '');
  let data;
  let fromPack = false;
  try {
    data = await call('getLesson', { lessonId });
  } catch (error) {
    // Network down. The pack may still have this lesson — and it may only
    // answer if its grant is live, which getCachedDeck re-checks here.
    data = await lessonFromPack(lessonId);
    if (!data) {
      showSheet('Could not open the lesson', friendlyError(error));
      return;
    }
    fromPack = true;
  }
  if (!data.allowed) {
    renderPaywall(data);
    return;
  }
  state.scenes = data.lesson.scenes || [];
  state.sceneIndex = 0;
  state.activeLessonId = lessonId;
  state.deckFromPack = fromPack;
  $('paywall').hidden = true;
  $('sheetTitle').textContent = data.lesson.topic;
  $('sheetSub').textContent = [data.lesson.program, data.lesson.subject, data.lesson.module]
    .filter(Boolean).join(' · ');
  $('sheetNote').textContent = fromPack
    ? 'Offline · playing from your saved pack. Practice and progress need a connection.'
    : data.consumedFreeCredit
      ? 'This used one of your three free lessons this month. Re-opening it later is always free.'
      : 'Included in your plan. Re-open this lesson any time.';
  updateOfflineChip();
  renderScene();
  loadPractice(lessonId);
  if (data.consumedFreeCredit) {
    refreshEntitlement();
    refreshRevisionButton();
  }
}

/** The saved copy of a deck, or null. */
async function lessonFromPack(lessonId) {
  const pack = window.VriddhiPack;
  if (!pack || !state.user) return null;
  try {
    const payload = await pack.getCachedDeck(state.user.uid, lessonId, { entitlement: state.entitlement });
    if (payload && payload.allowed && payload.lesson) return payload;
  } catch (_) {
    // A missing or expired pack is simply "no cache" — same user-visible path.
  }
  return null;
}

function updateOfflineChip() {
  const chip = $('offlineChip');
  if (!chip) return;
  const offlineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
  chip.hidden = !(offlineNow || state.deckFromPack);
}

function showSheet(title, sub) {
  $('sheet').classList.add('open');
  document.body.style.overflow = 'hidden';
  $('sheetTitle').textContent = title;
  $('sheetSub').textContent = sub;
  $('sheetPlay').focus();
}

function closeSheet() {
  $('sheet').classList.remove('open');
  document.body.style.overflow = '';
  stopSpeaking();
  if (sheetFrame) cancelAnimationFrame(sheetFrame);
  sheetFrame = null;
  state.scenes = [];
  state.practice = null;
  state.graded = null;
  state.answers = {};
  state.deckFromPack = false;
  updateOfflineChip();
  $('practice').hidden = true;
}

function renderPaywall(data) {
  showSheet(data.lesson?.topic || 'Lesson', [data.lesson?.program, data.lesson?.subject].filter(Boolean).join(' · '));
  // Show the teaser scenes behind the paywall so the learner sees the quality.
  state.scenes = (data.lesson?.previewScenes || []).slice(0, 1);
  state.sceneIndex = 0;
  if (state.scenes.length) renderScene();
  $('practice').hidden = true;
  $('paywall').hidden = false;
  $('paywallHeadline').textContent = data.paywall?.headline || 'Unlock this lesson';
  $('paywallDetail').textContent = data.paywall?.detail || '';
  $('sheetNote').textContent = '';
  const cta = $('paywallCta');
  const plan = data.paywall?.suggestedPlan;
  const hint = data.paywall?.scopeHint;
  cta.textContent = plan === 'subject_pass' ? `Unlock ${hint || 'this subject'} — ₹99` : 'See plans';
  cta.dataset.plan = plan || '';
  cta.dataset.scope = hint || '';
}

function renderScene() {
  const scene = state.scenes[state.sceneIndex];
  if (!scene) return;
  const stage = $('sheetStage');
  stage.style.background = TEMPLATE_PALETTES[state.sceneIndex % TEMPLATE_PALETTES.length].bg;
  stage.style.color = TEMPLATE_PALETTES[state.sceneIndex % TEMPLATE_PALETTES.length].fg;

  $('sheetKicker').textContent = scene.kicker || '';
  $('sheetSceneTitle').textContent = scene.title || '';
  const copy = $('sheetCopy');
  const steps = $('sheetSteps');
  if (Array.isArray(scene.steps) && scene.steps.length) {
    copy.hidden = Boolean(scene.body);
    if (scene.body) copy.textContent = scene.body; else copy.hidden = true;
    steps.hidden = false;
    steps.innerHTML = scene.steps.map((step) => `<li>${esc(step)}</li>`).join('');
  } else {
    copy.hidden = false;
    copy.textContent = scene.body || '';
    steps.hidden = true;
    steps.innerHTML = '';
  }

  // A scene with no diagram should not keep a blank right-hand column. Decide
  // the layout once per scene, from what the renderer actually drew.
  const hasDiagram = Boolean(drawStage($('sheetCanvas'), scene, state.sceneIndex, 0));
  stage.classList.toggle('stage-wide-copy', !hasDiagram);

  $('sheetDots').innerHTML = state.scenes
    .map((_, i) => `<span class="dot${i === state.sceneIndex ? ' on' : ''}"></span>`).join('');
  $('sceneCounter').textContent = `Scene ${state.sceneIndex + 1} of ${state.scenes.length}`;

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
  state.sceneIndex = Math.max(0, Math.min(state.scenes.length - 1, state.sceneIndex + delta));
  renderScene();
}

// ── narration (browser speech, preview quality) ─────────────────────────────
function stopSpeaking() {
  state.speaking = false;
  const button = $('sheetPlay');
  if (button) button.textContent = '▶';
  try {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  } catch (_) { /* speech is optional */ }
}

function speakScene() {
  const scene = state.scenes[state.sceneIndex];
  if (!scene || !window.speechSynthesis) {
    toast('Your browser cannot read this aloud. The captions are on screen.');
    return;
  }
  if (state.speaking) {
    stopSpeaking();
    return;
  }
  const text = [scene.narration, scene.body, ...(scene.steps || [])]
    .filter(Boolean).join('. ').trim();
  if (!text) return;

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 0.94;
  utterance.lang = 'en-IN';
  const voices = window.speechSynthesis.getVoices() || [];
  const indian = voices.find((voice) => /^en[-_]IN$/i.test(voice.lang || ''));
  if (indian) utterance.voice = indian;

  utterance.onend = () => {
    state.speaking = false;
    const button = $('sheetPlay');
    if (button) button.textContent = '▶';
  };
  state.speaking = true;
  $('sheetPlay').textContent = '❚❚';
  window.speechSynthesis.speak(utterance);
}

// ── auth ────────────────────────────────────────────────────────────────────
function openAuth(message) {
  $('authDialog').classList.add('open');
  if (message) $('authError').textContent = message;
  $('authEmail').focus();
}

function closeAuth() {
  $('authDialog').classList.remove('open');
  $('authError').textContent = '';
}

function toggleAuthMode() {
  state.authMode = state.authMode === 'signin' ? 'signup' : 'signin';
  const signup = state.authMode === 'signup';
  $('authTitle').textContent = signup ? 'Create your free account' : 'Sign in to keep your lessons';
  $('authSubmit').textContent = signup ? 'Create account' : 'Sign in';
  $('authModeToggle').textContent = signup ? 'Sign in instead' : 'Create an account';
  $('authError').textContent = '';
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
      state.user = user;
      renderAuthState();
      await refreshEntitlement();
      await refreshRevisionButton();
      closeAuth();
      if (state.pendingLessonId) {
        const lessonId = state.pendingLessonId;
        state.pendingLessonId = null;
        openLesson(lessonId);
      }
      return;
    }

    if (!state.auth) throw new Error('Sign-in is not available right now.');
    if (state.authMode === 'signup') {
      const credential = await state.auth.createUserWithEmailAndPassword(email, password);
      if (credential.user && credential.user.sendEmailVerification) {
        credential.user.sendEmailVerification().catch(() => {});
      }
    } else {
      await state.auth.signInWithEmailAndPassword(email, password);
    }
    closeAuth();
    if (state.pendingLessonId) {
      const lessonId = state.pendingLessonId;
      state.pendingLessonId = null;
      openLesson(lessonId);
    }
  } catch (error) {
    $('authError').textContent = authErrorCopy(error);
  } finally {
    button.disabled = false;
    button.textContent = state.authMode === 'signup' ? 'Create account' : 'Sign in';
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

async function signOut() {
  stopSpeaking();
  closeSheet();
  const signedOutUid = state.user && state.user.uid;
  try {
    if (state.demo) {
      state.demoToken = null;
      state.user = null;
      state.entitlement = null;
      if (signedOutUid && window.VriddhiPack) {
        window.VriddhiPack.clearPack(signedOutUid).catch(() => {});
      }
      renderAuthState();
      renderPlans();
      renderOfflineCard();
      heroNote(DEMO_NOTE);
      toast('Signed out.');
      return;
    }
    await state.auth.signOut();
    toast('Signed out.');
  } catch (_) {
    toast('Could not sign out. Please try again.');
  }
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
    price: '₹99',
    unit: 'for 90 days',
    features: [
      'Every lesson in one subject, for 90 days',
      'Practice questions, graded with explanations',
      'Revision queue built from what you got wrong',
      'Save every lesson for offline study on this device',
      'Works out at about ₹1 a day',
    ],
    note: 'One subject standing between you and the exam.',
    cta: 'Unlock a subject',
  },
  semester: {
    name: 'Semester',
    price: '₹199',
    unit: 'for one semester',
    features: [
      'Every lesson in one programme and semester',
      'Practice, grading and revision included',
      'New lessons in that semester are added free',
      'Save every lesson for offline study on this device',
      'Priced for one exam, not a whole year',
    ],
    note: 'Most students buy this in exam month.',
    cta: 'Take the semester',
  },
  annual: {
    name: 'Annual',
    price: '₹499',
    unit: 'for a full year',
    features: [
      'Every lesson in the catalogue for a year',
      'All programmes, subjects and semesters',
      'Practice and revision included throughout',
      'Save every lesson for offline study on this device',
      'Worth it if you have more than one semester left',
    ],
    note: 'Cheapest per month if you will sit two exams.',
    cta: 'Go annual',
  },
};

function renderPlans() {
  const body = $('plansBody');
  const featured = 'semester';
  body.innerHTML = Object.entries(PLAN_COPY).map(([id, plan]) => {
    const current = state.entitlement && state.entitlement.planId === id;
    return `
    <div class="plan${id === featured ? ' featured' : ''}">
      ${id === featured ? '<span class="plan-badge">Most students pick this</span>' : ''}
      <h3>${esc(plan.name)}</h3>
      <div class="price">${esc(plan.price)} <small>${esc(plan.unit)}</small></div>
      ${plan.note ? `<p class="plan-note">${esc(plan.note)}</p>` : ''}
      <ul>${plan.features.map((feature) => `
        <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="color:var(--forest);flex:0 0 auto;margin-top:3px"><path d="m4 12 5 5L20 6"/></svg><span>${esc(feature)}</span></li>`).join('')}
      </ul>
      <button class="btn ${id === featured ? 'btn-primary' : ''} btn-block" type="button"
        ${id === 'free' || current ? 'disabled' : ''}
        onclick="startPurchase('${id}')">${current ? 'Your current plan' : esc(plan.cta)}</button>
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
async function startPurchase(planId) {
  if (!state.user) {
    openAuth('Sign in first so the plan attaches to your account.');
    return;
  }

  // Scope is required: a Subject Pass must name a subject.
  let scope = {};
  if (planId === 'subject_pass') {
    const suggestion = state.entitlement && state.entitlement.scopeSubject;
    const subject = suggestion || window.prompt('Which subject do you want to unlock? (e.g. Microeconomics)');
    if (!subject) return;
    scope = { subject: subject.trim() };
  } else if (planId === 'semester') {
    const programme = window.prompt('Which programme? (e.g. B.Com)', state.entitlement?.scopeProgramme || 'B.Com');
    if (!programme) return;
    const semester = window.prompt('Which semester? (e.g. 3)');
    scope = { programme: programme.trim(), semester: (semester || '').trim() };
  }

  try {
    const order = await call('createPlanOrder', { planId, ...scope });
    await launchCheckout(order);
  } catch (error) {
    toast(friendlyError(error));
  }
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
    name: 'Vriddhi Prep',
    description: `${order.planName}${order.subject ? ' · ' + order.subject : order.programme ? ' · ' + order.programme : ''}`,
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
        await call('confirmCheckoutPayment', {
          orderId: order.orderId,
          razorpayOrderId: response.razorpay_order_id,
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
async function refreshEntitlement() {
  if (!state.user) {
    state.entitlement = null;
    renderPlans();
    renderOfflineCard();
    return;
  }
  try {
    state.entitlement = await call('getMyEntitlement');
    const account = state.entitlement;
    if (account.active && account.validUntil) {
      heroNote(`Your ${account.planName} plan is active — ${account.daysRemaining} day${account.daysRemaining === 1 ? '' : 's'} left.`);
    } else if (account.monthlyLessonLimit) {
      const left = Math.max(0, account.monthlyLessonLimit - account.usedThisMonth);
      heroNote(left > 0
        ? `${left} of ${account.monthlyLessonLimit} free lessons left this month. No card needed.`
        : 'You have used your free lessons this month. A Subject Pass is ₹99.');
    }
    renderPlans();
    // The server's answer about the plan is what the offline pack leases
    // itself against — a lapsed plan must immediately stop serving caches.
    await syncOfflinePack();
  } catch (error) {
    console.error('Entitlement lookup failed:', error.code || 'unknown');
    renderOfflineCard();
  }
}


// ── practice ────────────────────────────────────────────────────────────────
/* Questions arrive from the server with answers already stripped, so this
 * module cannot "know" the right option until the attempt is graded. That is
 * the point: the UI must not be the source of truth for grading. */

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
            onclick="chooseAnswer(${JSON.stringify(question.id)}, ${optionIndex})">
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
            onclick="chooseAnswer(${JSON.stringify(item.question.id)}, ${optionIndex})">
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

// ── offline packs ────────────────────────────────────────────────────────────
/* A pack is a lease, not a download: it lives in this browser's Cache
 * Storage, is stamped with the account and an expiry that never outlives the
 * plan, and is deleted on sign-out. There is no export button because a file
 * is a gift to a WhatsApp group; a cache dies with the subscription that
 * paid for it. Every rule lives in offline-logic.js and is re-checked by the
 * service worker at replay time — this section only renders and reports. */

function revokeOfflinePack() {
  const pack = window.VriddhiPack;
  if (!pack) return Promise.resolve();
  return pack.readStoredGrant()
    .then((stored) => (stored && stored.uid ? pack.clearPack(stored.uid) : null))
    .catch(() => null);
}

async function syncOfflinePack() {
  const pack = window.VriddhiPack;
  if (!pack || !state.user || !window.VriddhiOffline) return;
  try {
    await pack.syncAccount(state.user.uid, state.entitlement);
  } catch (error) {
    console.warn('Offline grant sync failed:', error && error.message);
  }
  renderOfflineCard();
}

function offlineDaysLeft(expiresAt) {
  return Math.max(0, Math.ceil((Number(expiresAt) - Date.now()) / 86_400_000));
}

async function renderOfflineCard() {
  const status = $('offlineStatus');
  const actions = $('offlineActions');
  const progress = $('offlineProgress');
  if (!status || !actions || !progress) return;

  const pack = window.VriddhiPack;
  const offlineNow = typeof navigator !== 'undefined' && navigator.onLine === false;

  if (!pack || !window.VriddhiOffline) {
    status.innerHTML = '<strong>This browser cannot save lessons for offline study.</strong> '
      + 'Open Vriddhi Prep in Chrome or Edge to keep lessons without a network.';
    actions.hidden = true;
    progress.hidden = true;
    return;
  }

  if (state.offlineBusy && state.offlineProgress) {
    const done = state.offlineProgress.done || 0;
    const total = state.offlineProgress.total || 0;
    const percent = total ? Math.round((done / total) * 100) : 0;
    status.innerHTML = `<strong>Saving lessons to this device… ${done} of ${total}</strong> `
      + 'Keep this tab open until it finishes.';
    actions.hidden = true;
    progress.hidden = false;
    progress.innerHTML = `${state.offlineProgress.saved || 0} saved · ${(state.offlineProgress.skipped || 0)} skipped`
      + `<div class="bar"><i style="width:${percent}%"></i></div>`;
    return;
  }

  if (!state.user) {
    status.innerHTML = '<strong>Sign in with a pass to save lessons here.</strong> '
      + 'Saved lessons replay without a network — and stop when your pass does.';
    actions.hidden = true;
    progress.hidden = true;
    return;
  }

  const grant = window.VriddhiOffline.computeGrant(state.entitlement, Date.now());
  if (!grant.granted) {
    status.innerHTML = '<strong>Offline packs are part of a paid pass.</strong> '
      + 'A Subject Pass and above saves every lesson it covers to this device, '
      + 'so bad signal never costs you a study session.';
    actions.hidden = true;
    progress.hidden = true;
    return;
  }

  const packStatus = await pack.getPackStatus(state.user.uid);
  const prefix = offlineNow ? '<strong>You are offline.</strong> ' : '';

  if (!packStatus.count) {
    status.innerHTML = prefix + '<strong>Your pass is ready for offline study.</strong> '
      + 'Save every lesson your pass covers to this device — they are small vector lessons, not video files.';
    actions.hidden = false;
    actions.innerHTML = '<button class="btn btn-primary" type="button" onclick="downloadOfflinePack()">'
      + 'Save lessons for offline study</button>';
    progress.hidden = true;
    return;
  }

  const days = offlineDaysLeft(packStatus.expiresAt);
  status.innerHTML = prefix + `<strong>${packStatus.count} lesson${packStatus.count === 1 ? '' : 's'} saved on this device.</strong> `
    + (days > 0
      ? `They replay without a network for another ${days} day${days === 1 ? '' : 's'}, then check your pass again.`
      : 'Your offline access has expired — reconnect once to refresh it.');
  actions.hidden = false;
  actions.innerHTML = `
    <button class="btn btn-primary" type="button" onclick="downloadOfflinePack()">Update saved lessons</button>
    <button class="btn btn-ghost" type="button" onclick="clearOfflinePack()">Remove from this device</button>`;
  progress.hidden = true;
}

async function downloadOfflinePack() {
  const pack = window.VriddhiPack;
  if (state.offlineBusy || !pack || !state.user || !state.entitlement) return;
  state.offlineBusy = true;
  state.offlineProgress = { done: 0, total: 0, saved: 0, skipped: 0 };
  renderOfflineCard();
  try {
    const result = await pack.downloadPack({
      uid: state.user.uid,
      entitlement: state.entitlement,
      call,
      onProgress: (step) => {
        state.offlineProgress = step;
        renderOfflineCard();
      },
    });
    if (!result.ok) {
      toast(result.reason === 'no_plan'
        ? 'An active pass is required to save lessons.'
        : 'Could not save lessons on this device. Please try again.');
    } else if (result.failed) {
      toast(`${result.saved} saved · ${result.failed} could not be fetched. Tap update to retry.`);
    } else {
      toast(`${result.saved} lesson${result.saved === 1 ? '' : 's'} saved for offline study.`);
    }
  } catch (error) {
    toast(friendlyError(error));
  } finally {
    state.offlineBusy = false;
    state.offlineProgress = null;
    renderOfflineCard();
  }
}

async function clearOfflinePack() {
  const pack = window.VriddhiPack;
  if (!pack || !state.user) return;
  try {
    await pack.clearPack(state.user.uid);
    toast('Saved lessons removed from this device.');
  } catch (_) {
    toast('Could not clear saved lessons. Please try again.');
  }
  renderOfflineCard();
}

/**
 * Back online with a pack-sourced lesson open: revalidate silently so the
 * chip and note stop claiming "offline" without resetting the scene position
 * the learner is watching.
 */
async function revalidateOpenLesson() {
  updateOfflineChip();
  if (!state.deckFromPack || !state.activeLessonId || !state.user) return;
  try {
    const data = await call('getLesson', { lessonId: state.activeLessonId });
    if (data && data.allowed) {
      state.deckFromPack = false;
      $('sheetNote').textContent = data.consumedFreeCredit
        ? 'This used one of your three free lessons this month. Re-opening it later is always free.'
        : 'Included in your plan. Re-open this lesson any time.';
      refreshEntitlement();
    }
  } catch (_) {
    // Still offline — keep playing from the pack.
  }
  updateOfflineChip();
}

// ── boot ────────────────────────────────────────────────────────────────────
function renderAuthState() {
  const button = $('authButton');
  const who = $('whoLabel');
  if (state.user) {
    button.textContent = 'Sign out';
    button.onclick = signOut;
    who.hidden = false;
    who.textContent = state.user.email || 'Signed in';
  } else {
    button.textContent = 'Sign in';
    button.onclick = () => openAuth();
    const revise = $('reviseButton');
    if (revise) revise.hidden = true;
    who.hidden = true;
    who.textContent = '';
  }
}

function boot() {
  renderFilters();
  renderPlans();
  renderOfflineCard();
  startHero();

  // The backend client must exist before the first fetch, otherwise the
  // catalogue request is rejected locally and the page opens on an error
  // state even though everything is fine.
  initBackend();

  loadCatalogue(true);

  // Register the worker for offline replay. Failure is non-fatal: the shop
  // keeps working online, it just cannot answer without a network.
  if (window.VriddhiPack) window.VriddhiPack.registerSW();

  window.addEventListener('online', () => {
    if (state.user) refreshEntitlement();
    revalidateOpenLesson();
  });
  window.addEventListener('offline', updateOfflineChip);

  $('sheetPlay').addEventListener('click', speakScene);

  // Escape closes whichever layer is open, topmost first.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('demoPayDialog').classList.contains('open')) closeDemoPay();
    else if ($('revisionDialog').classList.contains('open')) closeRevision();
    else if ($('redeemDialog').classList.contains('open')) closeRedeem();
    else if ($('authDialog').classList.contains('open')) closeAuth();
    else if ($('sheet').classList.contains('open')) closeSheet();
  });

  // Click the backdrop to dismiss.
  for (const [id, close] of [['authDialog', closeAuth], ['redeemDialog', closeRedeem], ['sheet', closeSheet], ['revisionDialog', closeRevision], ['demoPayDialog', closeDemoPay]]) {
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

function initBackend() {
  // Prefer the demo bridge on a local preview: it makes the whole funnel
  // clickable without a deployed Firebase project.
  if (isLocalPreview()) {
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
    state.auth = window.firebase.auth(app);
    state.functions = app.functions('asia-south1');
    state.auth.onAuthStateChanged((user) => {
      state.user = user;
      renderAuthState();
      if (user) {
        refreshEntitlement();
        refreshRevisionButton();
      }
      else {
        state.entitlement = null;
        // Sign-out (here or anywhere the session dies) deletes the pack:
        // a saved lesson must not outlive the account that saved it.
        revokeOfflinePack();
        renderPlans();
        renderOfflineCard();
        heroNote('Three free lessons every month. No card needed.');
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
  esc,
  friendlyError,
  renderPlans,
  PLAN_COPY,
  TEMPLATE_PALETTES,
  openLesson,
  lessonFromPack,
  updateOfflineChip,
  renderOfflineCard,
  downloadOfflinePack,
  clearOfflinePack,
  syncOfflinePack,
  revokeOfflinePack,
  revalidateOpenLesson,
  drawWatermark,
};
