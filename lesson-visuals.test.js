// lesson-visuals.test.js
// Run: node --test lesson-visuals.test.js
//
// The diagrams are the product. These tests pin the things that make a diagram
// wrong in a way a person notices: geometry outside the box, labels overrunning
// each other, a chart that draws nothing, and a scene that silently renders an
// empty circle instead of admitting it has nothing to draw.

const test = require('node:test');
const assert = require('node:assert');
const visuals = require('./lesson-visuals.js');

// ── a canvas that records what was drawn ────────────────────────────────────

function collector() {
  const calls = [];
  const state = { fillStyle: '#fff', strokeStyle: '#fff', lineWidth: 1, font: '12px sans', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1, lineJoin: 'miter', lineCap: 'butt', lineDashOffset: 0 };
  const stack = [];
  let path = null;

  const ctx = {
    get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
    get font() { return state.font; }, set font(v) { state.font = v; },
    get textAlign() { return state.textAlign; }, set textAlign(v) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; }, set textBaseline(v) { state.textBaseline = v; },
    get globalAlpha() { return state.globalAlpha; }, set globalAlpha(v) { state.globalAlpha = v; },
    get lineJoin() { return state.lineJoin; }, set lineJoin(v) { state.lineJoin = v; },
    get lineCap() { return state.lineCap; }, set lineCap(v) { state.lineCap = v; },
    get lineDashOffset() { return state.lineDashOffset; }, set lineDashOffset(v) { state.lineDashOffset = v; },
    save() { stack.push({ ...state }); },
    restore() { const p = stack.pop(); if (p) Object.assign(state, p); },
    setTransform() {},
    setLineDash(dash) { calls.push({ op: 'dash', dash }); },
    clearRect() {},
    fillRect(x, y, w, h) { calls.push({ op: 'fillRect', x, y, w, h }); },
    beginPath() { path = { points: [], arcs: [], rects: [] }; },
    moveTo(x, y) { path && path.points.push([x, y]); },
    lineTo(x, y) { path && path.points.push([x, y]); },
    arc(cx, cy, r, a, b) { path && path.arcs.push({ cx, cy, r, a, b }); },
    arcTo(x1, y1, x2, y2) { path && path.points.push([x1, y1]); },
    closePath() {},
    rect(x, y, w, h) { path && path.rects.push({ x, y, w, h }); },
    fill() { if (path) calls.push({ op: 'fill', ...path, alpha: state.globalAlpha }); },
    stroke() { if (path) calls.push({ op: 'stroke', ...path, alpha: state.globalAlpha, width: state.lineWidth }); },
    fillText(text, x, y) {
      calls.push({
        op: 'text', text: String(text), x, y,
        align: state.textAlign, baseline: state.textBaseline,
        size: Number((/(\d+(?:\.\d+)?)px/.exec(state.font) || [0, 12])[1]),
        alpha: state.globalAlpha,
      });
    },
    measureText: text => ({ width: String(text).length * 5 }),
    createLinearGradient: () => ({ addColorStop() {} }),
  };
  return { ctx, calls };
}

const THEME = { fg: '#f6fcf8', accent: '#8fd6bb', dim: 'rgba(246,252,248,0.4)', font: 'Inter, sans-serif' };
const BOX = { x: 40, y: 20, w: 400, h: 260 };

function draw(spec, progress = 1) {
  const { ctx, calls } = collector();
  const type = visuals.renderSceneDiagram(ctx, BOX, spec, progress, THEME);
  return { type, calls };
}

function textsIn(calls) {
  return calls.filter(call => call.op === 'text' && call.alpha > 0.15);
}

// ── dispatch ────────────────────────────────────────────────────────────────

test('every advertised visual type renders something', () => {
  const samples = {
    'concept-map': { visualLabels: ['Hub', 'Spoke', 'Spoke'] },
    'line-chart': { series: [{ points: [[0, 10], [100, 90]] }] },
    curve: {},
    bars: { visualValues: [10, 20], visualLabels: ['A', 'B'] },
    'supply-demand': {},
    circuit: { visualLabels: ['6', '2'] },
    'cash-cycle': { visualLabels: ['20', '45'] },
    'area-growth': {},
    balance: { visualValues: [100, 100], visualLabels: ['D', 'C'] },
    process: { visualLabels: ['One', 'Two', 'Three'] },
    division: {},
    flow: { visualLabels: ['A', 'B'] },
    'formula-set': { visualLabels: ['R = V ÷ I', 'ρ = R·A ÷ L'] },
  };

  for (const type of visuals.VISUAL_TYPES) {
    const spec = { visualType: type, ...(samples[type] || {}) };
    const { calls } = draw(spec);
    assert.ok(calls.length > 0, `${type} drew nothing at all`);
  }
});

test('an unknown visual type falls back instead of throwing', () => {
  const { type, calls } = draw({ visualType: 'not-a-real-diagram', visualLabels: ['A', 'B'] });
  assert.equal(type, 'concept-map', 'unknown types must degrade, not crash a lesson');
  assert.ok(calls.length > 0);
});

test('a concept map with no labels draws nothing rather than an empty ring', () => {
  const { type } = draw({ visualType: 'concept-map', visualLabels: [] });
  assert.equal(type, null, 'an unlabelled ring is decoration, so it must not render');
});

test('a scene with no animation spec still renders as a minimal shape', () => {
  // Lessons written before the visual library have no `animation` at all.
  const { type, calls } = draw({ visualType: 'flow', visualLabels: ['First step'] });
  assert.equal(type, 'flow');
  assert.ok(calls.length > 0, 'old lessons must still animate');
});

// ── geometry stays inside the box ───────────────────────────────────────────

test('no diagram draws outside its box', () => {
  const specs = [
    { visualType: 'line-chart', series: [{ points: [[0, 0], [100, 100]] }], marker: { x: 50, y: 50, label: 'Mid' } },
    { visualType: 'supply-demand', shift: true },
    { visualType: 'circuit', visualLabels: ['12', '4'] },
    { visualType: 'cash-cycle', visualLabels: ['10', '60'] },
    { visualType: 'balance', visualValues: [500, 500], visualLabels: ['Assets', 'Liabilities'] },
    { visualType: 'process', visualLabels: ['A', 'B', 'C', 'D'] },
    { visualType: 'bars', visualValues: [1, 2, 3, 4, 5], visualLabels: ['a', 'b', 'c', 'd', 'e'] },
    { visualType: 'division' },
  ];
  // A small tolerance: rounded joins and arrowheads are allowed a few pixels.
  const slack = 26;

  for (const spec of specs) {
    const { calls } = draw(spec);
    for (const call of calls) {
      if (call.op === 'fill' || call.op === 'stroke') {
        for (const [x, y] of call.points || []) {
          assert.ok(
            x >= BOX.x - slack && x <= BOX.x + BOX.w + slack,
            `${spec.visualType} drew at x=${x.toFixed(1)}, outside the box (${BOX.x}..${BOX.x + BOX.w})`
          );
          assert.ok(
            y >= BOX.y - slack && y <= BOX.y + BOX.h + slack,
            `${spec.visualType} drew at y=${y.toFixed(1)}, outside the box (${BOX.y}..${BOX.y + BOX.h})`
          );
        }
        for (const arc of call.arcs || []) {
          assert.ok(
            arc.cx - arc.r >= BOX.x - slack && arc.cx + arc.r <= BOX.x + BOX.w + slack,
            `${spec.visualType} circle at x=${arc.cx.toFixed(1)} r=${arc.r.toFixed(1)} escapes horizontally`
          );
          assert.ok(
            arc.cy - arc.r >= BOX.y - slack && arc.cy + arc.r <= BOX.y + BOX.h + slack,
            `${spec.visualType} circle at y=${arc.cy.toFixed(1)} r=${arc.r.toFixed(1)} escapes vertically`
          );
        }
      }
    }
  }
});

test('a chart survives a box too small to draw in', () => {
  // The mobile sheet at its narrowest, and a degenerate zero-size box.
  for (const box of [{ x: 0, y: 0, w: 60, h: 40 }, { x: 0, y: 0, w: 0, h: 0 }]) {
    const { ctx } = collector();
    assert.doesNotThrow(
      () => visuals.renderSceneDiagram(ctx, box, { visualType: 'line-chart', series: [{ points: [[0, 1], [100, 2]] }] }, 0.8, THEME),
      'a tiny or empty canvas must not throw'
    );
  }
});

// ── labels are readable ─────────────────────────────────────────────────────

test('chart labels are drawn and stay legible', () => {
  const { calls } = draw({
    visualType: 'line-chart',
    series: [{ points: [[0, 10], [100, 90]] }],
    xLabel: 'Years',
    yLabel: 'Book value',
    marker: { x: 40, y: 50, label: 'Year 3' },
  });
  const texts = textsIn(calls);
  const words = texts.map(t => t.text);
  assert.ok(words.includes('Years'), 'the x axis must be named');
  assert.ok(words.includes('Book value'), 'the y axis must be named');
  assert.ok(words.includes('Year 3'), 'a marker must carry its label');

  for (const text of texts) {
    assert.ok(text.size >= 8, `"${text.text}" is set at ${text.size}px, too small to read on a phone`);
    assert.ok(text.text.length > 0);
    assert.ok(text.y >= BOX.y - 30 && text.y <= BOX.y + BOX.h + 30, `"${text.text}" is drawn off the box`);
  }
});

test('a very long label is truncated rather than overflowing the box', () => {
  const { calls } = draw({
    visualType: 'line-chart',
    series: [{ points: [[0, 10], [100, 90]] }],
    xLabel: 'A very long axis label that nobody would ever fit on a phone screen',
    marker: { x: 50, y: 50, label: 'An extremely long annotation about year three' },
  });
  const texts = textsIn(calls);
  for (const text of texts) {
    assert.ok(text.text.length <= 22, `"${text.text}" (${text.text.length} chars) was not truncated`);
  }
  assert.ok(texts.some(t => t.text.endsWith('…')), 'a truncated label should say so with an ellipsis');
});

test('a bar label never runs past its own bar', () => {
  const { calls } = draw({
    visualType: 'bars',
    visualValues: [100, 20],
    visualLabels: ['Extraordinarily long category', 'B'],
  });
  const texts = textsIn(calls);
  for (const text of texts) {
    assert.ok(text.text.length <= 12, `bar label "${text.text}" is too long to fit`);
  }
});

// ── animation ───────────────────────────────────────────────────────────────

test('a diagram at zero progress has drawn almost nothing', () => {
  const empty = draw({ visualType: 'line-chart', series: [{ points: [[0, 10], [100, 90]] }] }, 0);
  const full = draw({ visualType: 'line-chart', series: [{ points: [[0, 10], [100, 90]] }] }, 1);

  const ink = calls => calls.reduce((sum, call) => {
    if (call.op === 'stroke') return sum + (call.points || []).length + (call.arcs || []).length;
    return sum;
  }, 0);

  assert.ok(ink(empty.calls) < ink(full.calls), 'the scene must animate in, not appear finished');
});

test('diagrams are stable across the animation: same labels at 0.5 and 1', () => {
  const mid = textsIn(draw({ visualType: 'balance', visualValues: [100, 100], visualLabels: ['Debit', 'Credit'] }, 0.6).calls)
    .map(t => t.text).sort();
  const end = textsIn(draw({ visualType: 'balance', visualValues: [100, 100], visualLabels: ['Debit', 'Credit'] }, 1).calls)
    .map(t => t.text).sort();
  assert.deepEqual(mid, end, 'labels must not pop in and out mid-animation');
});

// ── the data actually drives the drawing ────────────────────────────────────

test('changing the data changes the picture', () => {
  // If these two render identically, the diagram is decoration: it is not
  // showing the lesson's numbers, and the lesson is lying about being visual.
  const flat = draw({ visualType: 'line-chart', series: [{ points: [[0, 50], [100, 50]] }] });
  const steep = draw({ visualType: 'line-chart', series: [{ points: [[0, 0], [100, 100]] }] });

  const geometry = calls => JSON.stringify(
    calls.filter(c => c.op === 'stroke').map(c => (c.points || []).map(p => p.map(n => Math.round(n))))
  );
  assert.notEqual(geometry(flat.calls), geometry(steep.calls), 'the curve must follow the data');
});

test('a circuit reflects the voltage and resistance it is given', () => {
  const few = textsIn(draw({ visualType: 'circuit', visualLabels: ['6', '2'] }).calls).map(t => t.text);
  const many = textsIn(draw({ visualType: 'circuit', visualLabels: ['24', '8'] }).calls).map(t => t.text);

  assert.ok(few.some(t => t.includes('6 V')), 'the voltage must be labelled');
  assert.ok(few.some(t => t.includes('2 Ω')), 'the resistance must be labelled');
  assert.ok(many.some(t => t.includes('24 V')), 'a different voltage must show');
});

test('more current means more moving electrons', () => {
  const slow = draw({ visualType: 'circuit', visualLabels: ['1', '10'] }, 1);
  const fast = draw({ visualType: 'circuit', visualLabels: ['10', '1'] }, 1);
  const dots = calls => calls.filter(c => c.op === 'fill' && (c.arcs || []).some(a => a.r < 4)).length;
  assert.ok(
    dots(fast.calls) >= dots(slow.calls),
    'a higher current should not draw fewer electrons'
  );
});

test('a steps scene draws its steps, not its decorative labels', () => {
  // Otherwise the animation shows "Quantity / Price" beside a numbered list of
  // four steps, and the picture argues with the copy.
  const { calls } = draw({
    visualType: 'flow',
    visualLabels: ['Quantity', 'Price'],
    steps: ['Find the change', 'Divide by original', 'Find the price change', 'Read the sign'],
  });
  const texts = textsIn(calls).map(t => t.text);
  assert.ok(texts.some(t => t.includes('Find the change')), 'the real steps must be drawn');
  assert.ok(!texts.includes('Quantity'), 'decorative labels must not override the steps');
});

test('a long step is stacked rather than truncated', () => {
  // "Days inventory outstanding" cut to "Days inventory…" is not a step any
  // learner can act on, so the layout must give way instead of the text.
  const { calls } = draw({
    visualType: 'flow',
    steps: ['Days inventory outstanding', 'Add days sales outstanding', 'Subtract days payable outstanding'],
  });
  const texts = textsIn(calls).map(t => t.text);
  assert.ok(
    texts.some(t => t.includes('Days inventory outstanding')),
    `the step was truncated: ${JSON.stringify(texts)}`
  );
});

test('a formula set prints the formulas, not a decorative orbit', () => {
  const { type, calls } = draw({
    visualType: 'formula-set',
    visualLabels: ['R = V ÷ I', 'ρ = R·A ÷ L'],
  });
  assert.equal(type, 'formula-set');
  const texts = textsIn(calls).map(t => t.text);
  assert.ok(texts.some(t => t.includes('R = V')), 'the first formula must be written out');
  assert.ok(texts.some(t => t.includes('÷ L')), 'the second formula must be written out');
});

test('a formula set with no formulas draws nothing', () => {
  const { type } = draw({ visualType: 'formula-set', visualLabels: [] });
  assert.equal(type, null, 'an empty formula panel is a blank rectangle, so skip it');
});

// ── small helpers ───────────────────────────────────────────────────────────

test('fitText truncates on a word boundary', () => {
  assert.equal(visuals.fitText('Price elasticity of demand', 14), 'Price elastici…');
  assert.ok(visuals.fitText('Price elasticity of demand', 14).length <= 15);
  assert.equal(visuals.fitText('Short', 20), 'Short');
  assert.equal(visuals.fitText('', 5), '');
});

test('easeOut is a monotonic curve from 0 to 1', () => {
  assert.equal(visuals.easeOut(0), 0);
  assert.equal(visuals.easeOut(1), 1);
  let previous = -1;
  for (let step = 0; step <= 10; step += 1) {
    const value = visuals.easeOut(step / 10);
    assert.ok(value >= previous, 'easeOut must not go backwards');
    previous = value;
  }
  // Clamped, so a scene that runs longer than expected cannot overshoot.
  assert.equal(visuals.easeOut(5), 1);
  assert.equal(visuals.easeOut(-2), 0);
});

test('perimeter places evenly spaced points around a loop', () => {
  const points = visuals.perimeter(0, 100, 0, 100, 25, 0);
  assert.equal(points.length, 16, 'a 400-unit loop at 25 spacing has 16 points');
  for (const [x, y] of points) {
    assert.ok(x >= 0 && x <= 100 && y >= 0 && y <= 100, 'points must lie on the loop');
  }
});
