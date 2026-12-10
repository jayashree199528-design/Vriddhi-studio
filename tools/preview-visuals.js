#!/usr/bin/env node
// tools/preview-visuals.js
//
// Renders every lesson diagram to a PNG so a human can look at it.
//
// There is no headless browser in this environment and no node-canvas, so this
// records the canvas draw calls and replays them as ImageMagick draw commands.
// That is enough to judge composition, spacing and legibility, which are the
// things that actually go wrong in a diagram.
//
//   node tools/preview-visuals.js            # writes preview/*.png + a contact sheet
//   node tools/preview-visuals.js --svg      # also writes the intermediate SVG
//
// Requires ImageMagick (`convert`) on PATH.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const visuals = require('../lesson-visuals.js');

const OUT = path.join(__dirname, '..', 'preview');
const W = 640;
const H = 360;

// ── a canvas that records instead of drawing ────────────────────────────────

function recorder() {
  const ops = [];
  const state = {
    fillStyle: '#fff',
    strokeStyle: '#fff',
    lineWidth: 1,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    lineDash: [],
    lineDashOffset: 0,
    transform: [1, 0, 0, 1, 0, 0],
  };
  const stack = [];
  let current = null;

  const ctx = {
    get fillStyle() { return state.fillStyle; },
    set fillStyle(value) { state.fillStyle = value; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(value) { state.strokeStyle = value; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(value) { state.lineWidth = value; },
    get font() { return state.font; },
    set font(value) { state.font = value; },
    get textAlign() { return state.textAlign; },
    set textAlign(value) { state.textAlign = value; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(value) { state.textBaseline = value; },
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(value) { state.globalAlpha = value; },
    get lineJoin() { return state.lineJoin; },
    set lineJoin(value) { state.lineJoin = value; },
    get lineCap() { return state.lineCap; },
    set lineCap(value) { state.lineCap = value; },
    get lineDashOffset() { return state.lineDashOffset; },
    set lineDashOffset(value) { state.lineDashOffset = value; },

    save() { stack.push({ ...state, lineDash: [...state.lineDash] }); },
    restore() { const previous = stack.pop(); if (previous) Object.assign(state, previous); },
    setTransform(a, b, c, d, e, f) { state.transform = [a, b, c, d, e, f]; },
    setLineDash(dash) { state.lineDash = Array.isArray(dash) ? [...dash] : []; },
    clearRect() {},
    fillRect(x, y, w, h) {
      ops.push({ kind: 'rect-fill', x, y, w, h, style: state.fillStyle, alpha: state.globalAlpha });
    },
    beginPath() { current = { points: [], circles: [], rects: [], closed: false }; },
    moveTo(x, y) { if (current) current.points.push([x, y]); },
    lineTo(x, y) { if (current) current.points.push([x, y]); },
    arc(cx, cy, r, start, end) {
      if (current) current.circles.push({ cx, cy, r, start, end });
    },
    arcTo(x1, y1, x2, y2, r) {
      // Flattened: a line to the corner is close enough for a composition check.
      if (current) current.points.push([x1, y1]);
    },
    closePath() { if (current) current.closed = true; },
    rect(x, y, w, h) { if (current) current.rects.push({ x, y, w, h }); },
    fill() {
      if (!current) return;
      for (const rect of current.rects) {
        ops.push({ kind: 'rect-fill', ...rect, style: state.fillStyle, alpha: state.globalAlpha });
      }
      for (const circle of current.circles) {
        ops.push({
          kind: 'circle-fill', cx: circle.cx, cy: circle.cy, r: circle.r,
          style: state.fillStyle, alpha: state.globalAlpha,
        });
      }
      if (current.points.length > 1) {
        ops.push({ kind: 'poly-fill', points: current.points, style: state.fillStyle, alpha: state.globalAlpha });
      }
    },
    stroke() {
      if (!current) return;
      for (const circle of current.circles) {
        ops.push({
          kind: 'circle-stroke', cx: circle.cx, cy: circle.cy, r: circle.r,
          style: state.strokeStyle, width: state.lineWidth, alpha: state.globalAlpha,
          dash: [...state.lineDash],
        });
      }
      for (const rect of current.rects) {
        ops.push({
          kind: 'rect-stroke', ...rect, style: state.strokeStyle,
          width: state.lineWidth, alpha: state.globalAlpha, dash: [...state.lineDash],
        });
      }
      if (current.points.length > 1) {
        ops.push({
          kind: 'poly-stroke', points: current.points, style: state.strokeStyle,
          width: state.lineWidth, alpha: state.globalAlpha, dash: [...state.lineDash],
          closed: current.closed,
        });
      }
    },
    fillText(text, x, y) {
      if (!String(text).trim()) return;
      ops.push({
        kind: 'text', text: String(text), x, y, style: state.fillStyle,
        font: state.font, align: state.textAlign, baseline: state.textBaseline,
        alpha: state.globalAlpha,
      });
    },
    measureText(text) { return { width: String(text).length * 5.2 }; },
  };
  return { ctx, ops };
}

// ── replay as ImageMagick arguments ─────────────────────────────────────────

function colour(value, alpha) {
  const raw = String(value || '#ffffff');
  if (raw.startsWith('rgba')) {
    const [r, g, b, a] = raw.slice(5, -1).split(',').map(Number);
    return `rgba(${r},${g},${b},${(a * alpha).toFixed(3)})`;
  }
  if (raw.startsWith('#')) {
    if (alpha >= 1) return raw;
    const hex = raw.slice(1);
    const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
  }
  return raw;
}

function pointList(points) {
  return points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
}

function fontOf(spec) {
  const match = /(\d+(?:\.\d+)?)px/.exec(String(spec.font || '12px'));
  return {
    size: match ? Math.max(7, Math.round(Number(match[1]))) : 12,
    bold: /bold|[7-9]00/.test(String(spec.font)),
    mono: /mono/i.test(String(spec.font)),
  };
}

function toDrawOps(ops) {
  // Returns argv token arrays, not a shell string: the draw arguments contain
  // spaces and commas, and rebuilding them with a regex splitter corrupts them.
  const draw = [];
  for (const op of ops) {
    const alpha = Number.isFinite(op.alpha) ? op.alpha : 1;
    if (alpha <= 0.02) continue;

    if (op.kind === 'rect-fill') {
      draw.push(['-fill', colour(op.style, alpha), '-stroke', 'none', '-draw',
        `rectangle ${op.x.toFixed(1)},${op.y.toFixed(1)} ${(op.x + op.w).toFixed(1)},${(op.y + op.h).toFixed(1)}`]);
    } else if (op.kind === 'circle-fill') {
      if (op.r <= 0.4) continue;
      draw.push(['-fill', colour(op.style, alpha), '-stroke', 'none', '-draw',
        `circle ${op.cx.toFixed(1)},${op.cy.toFixed(1)} ${(op.cx + op.r).toFixed(1)},${op.cy.toFixed(1)}`]);
    } else if (op.kind === 'circle-stroke') {
      if (op.r <= 0.4) continue;
      draw.push(['-fill', 'none', '-stroke', colour(op.style, alpha), '-strokewidth',
        Math.max(0.6, op.width || 1).toFixed(1), '-draw',
        `circle ${op.cx.toFixed(1)},${op.cy.toFixed(1)} ${(op.cx + op.r).toFixed(1)},${op.cy.toFixed(1)}`]);
    } else if (op.kind === 'rect-stroke') {
      draw.push(['-fill', 'none', '-stroke', colour(op.style, alpha), '-strokewidth',
        Math.max(0.6, op.width || 1).toFixed(1), '-draw',
        `rectangle ${op.x.toFixed(1)},${op.y.toFixed(1)} ${(op.x + op.w).toFixed(1)},${(op.y + op.h).toFixed(1)}`]);
    } else if (op.kind === 'poly-stroke') {
      const points = [...op.points];
      if (op.closed && points.length > 2) points.push(points[0]);
      if (points.length < 2) continue;
      draw.push(['-fill', 'none', '-stroke', colour(op.style, alpha), '-strokewidth',
        Math.max(0.6, op.width || 1).toFixed(1), '-draw', `polyline ${pointList(points)}`]);
    } else if (op.kind === 'poly-fill') {
      if (op.points.length < 3) continue;
      draw.push(['-fill', colour(op.style, alpha), '-stroke', 'none', '-draw',
        `polygon ${pointList(op.points)}`]);
    } else if (op.kind === 'text') {
      const font = fontOf(op);
      let y = op.y;
      if (op.baseline === 'middle') y += font.size * 0.36;
      else if (op.baseline === 'bottom') y -= font.size * 0.1;
      else if (op.baseline === 'top') y += font.size * 0.82;

      // ImageMagick annotate is left-anchored, so shift the origin for centred
      // and right-aligned text. 0.5em per character is close enough at these sizes.
      let x = op.x;
      if (op.align === 'center') x -= String(op.text).length * font.size * 0.29;
      else if (op.align === 'right') x -= String(op.text).length * font.size * 0.58;

      const family = font.bold ? 'DejaVu-Sans-Bold' : font.mono ? 'DejaVu-Sans-Mono' : 'DejaVu-Sans';
      draw.push(['-font', family, '-pointsize', String(font.size), '-fill', colour(op.style, alpha),
        // ImageMagick treats % as a property expansion, so "%ΔQ" would be
        // swallowed. Doubling it is the documented escape.
        '-stroke', 'none', '-annotate', `+${x.toFixed(1)}+${y.toFixed(1)}`, String(op.text).replace(/%/g, '%%')]);
    }
  }
  return draw;
}

function render(name, spec, { progress = 0.85, bg = '#145e61', fg = '#f6fcf8', accent = '#8fd6bb' } = {}) {
  const { ctx, ops } = recorder();
  const theme = { fg, accent, dim: 'rgba(246,252,248,0.45)', font: 'DejaVu Sans' };

  // The box the diagram gets: the right two thirds, matching the real layout.
  const box = { x: W * 0.30, y: 24, w: W * 0.66, h: H - 48 };
  visuals.renderSceneDiagram(ctx, box, spec, progress, theme);

  const draw = toDrawOps(ops);
  const png = path.join(OUT, `${name}.png`);
  const args = ['-size', `${W}x${H}`, `xc:${bg}`];
  for (const op of draw) args.push(...op);
  args.push(png);
  execFileSync('convert', args, { stdio: 'pipe' });
  return { png, ops: ops.length, box };
}

// ── the scenes under review ─────────────────────────────────────────────────

const SCENES = [
  ['line-chart-depreciation', {
    visualType: 'line-chart',
    series: [
      { points: [[0, 95], [20, 79], [40, 63], [60, 47], [80, 31], [100, 15]] },
      { points: [[0, 95], [100, 5]], dashed: true },
    ],
    xLabel: 'Years',
    yLabel: 'Book value',
    marker: { x: 60, y: 47, label: 'Year 3' },
  }],
  ['supply-demand', {
    visualType: 'supply-demand',
    shift: true,
  }],
  ['circuit-ohms-law', {
    visualType: 'circuit',
    visualLabels: ['6', '2'],
  }],
  ['cash-cycle', {
    visualType: 'cash-cycle',
    visualLabels: ['20', '45'],
  }],
  ['bars-comparison', {
    visualType: 'bars',
    visualValues: [100, 78, 52, 30],
    visualLabels: ['Y1', 'Y2', 'Y3', 'Y4'],
  }],
  ['area-growth', {
    visualType: 'area-growth',
    xLabel: 'Months',
    yLabel: 'Interest',
  }],
  ['balance-sheet', {
    visualType: 'balance',
    visualLabels: ['Assets', 'Liabilities'],
    visualValues: [100, 100],
  }],
  ['process-chain', {
    visualType: 'process',
    visualLabels: ['Glycolysis', 'Krebs cycle', 'Electron transport'],
  }],
  ['division-mitosis', {
    visualType: 'division',
    visualLabels: ['Mitosis'],
  }],
  ['concept-map-legacy', {
    visualType: 'concept-map',
    visualLabels: ['Price change', 'Quantity', 'Responsiveness'],
  }],
];

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const results = [];
  for (const [name, spec] of SCENES) {
    try {
      const result = render(name, spec);
      results.push({ name, ...result });
      console.log(`  ${name.padEnd(26)} ${String(result.ops).padStart(4)} ops → preview/${name}.png`);
    } catch (error) {
      console.error(`  ${name}: FAILED ${error.message}`);
    }
  }

  if (results.length) {
    const sheet = path.join(OUT, 'contact-sheet.png');
    const tiles = results.map(result => result.png);
    execFileSync('montage', [
      ...tiles,
      '-tile', '3x', '-geometry', '+8+8',
      '-background', '#f7f5ef',
      '-label', '%t',
      sheet,
    ], { stdio: 'pipe' });
    console.log(`\n  contact sheet → preview/contact-sheet.png`);
  }
}

if (require.main === module) main();
module.exports = { render, recorder, toDrawOps, SCENES, W, H };
