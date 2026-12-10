// lesson-visuals.js
//
// Domain-accurate diagram primitives for lesson scenes.
//
// The storefront used to draw the same three abstract shapes — an orbit, a
// pipeline, a concept ring — for every subject. A depreciation lesson and an
// Ohm's law lesson looked identical, which means the animation taught nothing;
// the text was doing all the work and the canvas was decoration.
//
// This module draws the *actual* diagram: a real depreciation curve, a demand
// curve that shifts, a resistor with current flowing. The author chooses it with
// `animation.visualType` and passes `animation.visualLabels`; the renderer does
// the rest.
//
// Design rules, learned from what looks wrong on a phone:
//
//   1. One idea per frame. If a diagram needs two labels to be understood, it is
//      two diagrams.
//   2. Label directly, in place. A legend costs vertical room that the copy needs.
//   3. Draw inside a safe rectangle. Text overlays the left third, so geometry
//      lives on the right — except full-width charts, which get a navy scrim
//      behind the text to stay legible.
//   4. Everything animates from a progress value in [0, 1], so a scene can be
//      paused, scrubbed, or drawn in a reduced-motion still.
//
// No DOM, no globals, no fonts by name: the caller passes helpers. This keeps it
// testable in Node without a canvas.

'use strict';

// ── shared helpers ──────────────────────────────────────────────────────────

/** Ease-out cubic, the one curve that makes a line draw feel natural. */
function easeOut(t) {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

/** Truncate a label without splitting a word, and add an ellipsis if cut. */
function fitText(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.5 ? cut.slice(0, space) : cut.slice(0, max)).trimEnd()}…`;
}

/** Read a list of numeric labels, falling back to the supplied defaults. */
function numbers(labels, defaults) {
  const source = Array.isArray(labels) ? labels : [];
  return defaults.map((fallback, index) => {
    const raw = source[index];
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number(String(raw).replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(parsed) ? parsed : fallback;
  });
}

/** Read a list of text labels, falling back to the supplied defaults. */
function words(labels, defaults) {
  const source = Array.isArray(labels) ? labels : [];
  return defaults.map((fallback, index) => {
    const raw = source[index];
    return raw === undefined || raw === null || raw === '' ? fallback : String(raw);
  });
}

// ── charts ──────────────────────────────────────────────────────────────────

/**
 * A line chart with an optional second series and an optional marker.
 *
 * Used for depreciation, exponential decay, cost curves, half-life, anything
 * where "the shape of the line" is the lesson. Draws progressively so the learner
 * watches the quantity behave rather than reading a finished picture.
 *
 * spec: {
 *   series: [{ points: [[x,y],...], color, dashed }],
 *   xLabel, yLabel, xTicks: [str], yTicks: [str],
 *   marker: { x, y, label }        // optional annotation
 * }
 */
function drawLineChart(ctx, box, spec, progress, theme) {
  if (!box || box.w < 80 || box.h < 60) return;
  const { plot, axisX, axisY } = chartFrame(box);
  const series = Array.isArray(spec.series) ? spec.series : [];
  const ticks = numbers(
    [spec.maxY, spec.minY],
    [maxOf(series), minOf(series)]
  );
  const maxY = ticks[0] > ticks[1] ? ticks[0] : ticks[1];
  const minY = ticks[0] > ticks[1] ? ticks[1] : ticks[0];

  drawAxes(ctx, plot, axisX, axisY, spec, theme);

  // easeOut(0) is 0, but the loop below always plots the first point of each
  // series. At zero progress that single point is the whole drawing, so a chart
  // looks like it is already there. Skip the series until it has started.
  if (progress <= 0) return;

  const growth = easeOut(progress * 1.15);
  series.forEach((line, seriesIndex) => {
    const points = Array.isArray(line?.points) ? line.points : [];
    if (points.length < 2) return;
    const colour = line.color || (seriesIndex === 0 ? theme.accent : theme.fg);

    ctx.save();
    ctx.strokeStyle = colour;
    ctx.lineWidth = seriesIndex === 0 ? 2.4 : 1.8;
    if (line.dashed) ctx.setLineDash([6, 5]);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();

    // Draw the curve up to `growth` of its horizontal span.
    const span = (points.length - 1) * growth;
    const whole = Math.floor(span);
    for (let index = 0; index <= whole && index < points.length; index += 1) {
      const [x, y] = points[index];
      const px = plot.x + (x / 100) * plot.w;
      const py = plot.y + plot.h - ((y - minY) / (maxY - minY || 1)) * plot.h;
      if (index === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    // Partial segment, so the line grows smoothly instead of in steps.
    if (whole < points.length - 1) {
      const fraction = span - whole;
      const [ax, ay] = points[whole];
      const [bx, by] = points[whole + 1];
      const px = plot.x + ((ax + (bx - ax) * fraction) / 100) * plot.w;
      const py = plot.y + plot.h - (((ay + (by - ay) * fraction) - minY) / (maxY - minY || 1)) * plot.h;
      ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  });

  if (spec.marker && growth > 0.92) {
    drawMarker(ctx, plot, spec.marker, minY, maxY, theme);
  }
}

function chartFrame(box) {
  // Room on the left and bottom for axis labels, on top for the title.
  const left = Math.min(46, box.w * 0.24);
  const bottom = 26;
  const top = 16;
  const right = 14;
  return {
    plot: { x: box.x + left, y: box.y + top, w: box.w - left - right, h: box.h - top - bottom },
    axisX: box.y + box.h - bottom,
    axisY: box.x + left,
  };
}

function drawAxes(ctx, plot, axisX, axisY, spec, theme) {
  ctx.save();
  ctx.strokeStyle = theme.dim;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(axisY, plot.y);
  ctx.lineTo(axisY, axisX);
  ctx.lineTo(plot.x + plot.w, axisX);
  ctx.stroke();

  // A faint grid is what makes a chart readable at phone size.
  ctx.globalAlpha = 0.5;
  for (let step = 1; step <= 3; step += 1) {
    const y = axisX - (plot.h * step) / 4;
    ctx.beginPath();
    ctx.moveTo(axisY, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
  }
  ctx.restore();

  ctx.save();
  ctx.fillStyle = theme.dim;
  ctx.font = `500 9px ${theme.font}`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  // Axis labels sit in the plot margin, which is 46px at most, but they are
  // allowed to run into the plot rather than be cut: "Book value…" tells the
  // reader less than "Book value (₹'000)" does.
  if (spec.yLabel) ctx.fillText(fitText(spec.yLabel, 24), plot.x, plot.y - 12);
  if (spec.xLabel) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fitText(spec.xLabel, 18), plot.x + plot.w, axisX + 22);
  }
  ctx.restore();
}

function drawMarker(ctx, plot, marker, minY, maxY, theme) {
  const x = plot.x + (marker.x / 100) * plot.w;
  const y = plot.y + plot.h - ((marker.y - minY) / (maxY - minY || 1)) * plot.h;
  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = theme.fg;
  ctx.globalAlpha = 0.6;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x, plot.y + plot.h);
  ctx.moveTo(x, y);
  ctx.lineTo(plot.x, y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.arc(x, y, 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = theme.fg;
  ctx.font = `700 10px ${theme.font}`;
  ctx.textAlign = x > plot.x + plot.w * 0.6 ? 'right' : 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(fitText(marker.label, 20), x + (ctx.textAlign === 'right' ? -8 : 8), y - 6);
  ctx.restore();
}

/** A bar chart, used for comparisons where the ratio is the point. */
function drawBars(ctx, box, spec, progress, theme) {
  const items = (Array.isArray(spec.bars) ? spec.bars : []).slice(0, 5);
  if (!items.length) return;
  const max = Math.max(...items.map(item => Number(item.value) || 0), 1);
  const gap = 10;
  const left = 48;
  const width = (box.w - left - 12 - gap * (items.length - 1)) / items.length;
  const baseY = box.y + box.h - 26;
  const topY = box.y + 18;

  ctx.save();
  ctx.strokeStyle = theme.dim;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(box.x + left, baseY);
  ctx.lineTo(box.x + box.w - 8, baseY);
  ctx.stroke();
  ctx.restore();

  items.forEach((item, index) => {
    const value = Number(item.value) || 0;
    const local = easeOut(Math.max(0, Math.min(1, progress * 1.3 - index * 0.12)));
    const height = ((value / max) * (baseY - topY) || 0) * local;
    const x = box.x + left + index * (width + gap);
    ctx.save();
    // Every bar inherits the scene's accent, stepped down in strength, so a
    // chart belongs to its lesson instead of looking like a library default.
    ctx.fillStyle = item.color || theme.accent;
    ctx.globalAlpha = (item.faded ? 0.45 : 1) * (index === 0 ? 0.95 : Math.max(0.34, 0.72 - index * 0.1));
    ctx.beginPath();
    ctx.rect(x, baseY - height, width, height);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.fillStyle = theme.fg;
    ctx.font = `700 10px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    if (local > 0.7) {
      ctx.fillText(fitText(item.valueLabel || String(value), 8), x + width / 2, baseY - height - 3);
    }
    ctx.fillStyle = theme.dim;
    ctx.font = `500 9px ${theme.font}`;
    ctx.fillText(fitText(item.label, 10), x + width / 2, baseY + 4);
    ctx.restore();
  });
}

// ── domain diagrams ─────────────────────────────────────────────────────────

/**
 * Supply and demand, with optional shift: the single most-used diagram in a
 * first-year economics course, and the one a generic shape cannot fake.
 */
function drawSupplyDemand(ctx, box, spec, progress, theme) {
  const { plot, axisX, axisY } = chartFrame(box);
  drawAxes(ctx, plot, axisX, axisY, { xLabel: 'Quantity', yLabel: 'Price' }, theme);

  const growth = easeOut(progress * 1.2);
  const line = (from, to, colour, dashed) => {
    ctx.save();
    ctx.strokeStyle = colour;
    ctx.lineWidth = 2.2;
    if (dashed) ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(from[0], from[1]);
    ctx.lineTo(
      from[0] + (to[0] - from[0]) * growth,
      from[1] + (to[1] - from[1]) * growth
    );
    ctx.stroke();
    ctx.restore();
  };

  // Demand slopes down, supply slopes up: drawn in plot coordinates.
  const p = (u, v) => [plot.x + u * plot.w, plot.y + plot.h - v * plot.h];
  line(...[p(0.08, 0.92), p(0.92, 0.1)], theme.accent, false);
  line(...[p(0.1, 0.1), p(0.95, 0.9)], theme.fg, false);

  if (spec.shift && growth > 0.6) {
    // The shift is the whole point of the lesson: draw it dashed, to the right.
    ctx.save();
    ctx.globalAlpha = Math.min(1, (growth - 0.6) * 2.5);
    line(...[p(0.34, 0.92), p(1, 0.28)], theme.accent, true);
    ctx.restore();
  }

  ctx.save();
  ctx.fillStyle = theme.fg;
  ctx.font = `700 10px ${theme.font}`;
  ctx.textAlign = 'left';
  if (growth > 0.5) {
    ctx.fillText('D', plot.x + plot.w * 0.86, plot.y + plot.h * 0.94);
    ctx.fillText('S', plot.x + plot.w * 0.88, plot.y + plot.h * 0.16);
  }
  ctx.restore();
}

/**
 * A circuit with current flowing: voltage source, resistor, animated electrons.
 *
 * Geometry note: an earlier version drew a horizontal segment across the middle
 * of the box to reach the battery, which read as a wire cutting the circuit in
 * half. The loop now closes properly and the battery sits *in* the left rail as
 * a gap, which is how a circuit diagram is actually drawn.
 */
function drawCircuit(ctx, box, spec, progress, theme) {
  const [volts, ohms] = numbers(spec.labels, [6, 2]);
  const pad = 30;
  const left = box.x + pad;
  const right = box.x + box.w - pad;
  const top = box.y + 26;
  const bottom = box.y + box.h - 30;
  const midY = (top + bottom) / 2;
  const draw = easeOut(progress * 1.3);

  // The battery occupies a gap in the left rail, so the rail is drawn in two
  // pieces and the plates sit between them.
  const gapHalf = 15;

  const segments = [
    // left rail, above the battery
    [[left, midY - gapHalf], [left, top]],
    // top rail
    [[left, top], [right, top]],
    // right rail, with the resistor in it
    [[right, top], [right, bottom - 46]],
    [[right, bottom - 46], [right, bottom]],
    // bottom rail
    [[right, bottom], [left, bottom]],
    // left rail, below the battery
    [[left, bottom], [left, midY + gapHalf]],
  ];

  ctx.save();
  ctx.strokeStyle = theme.fg;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.globalAlpha = 0.9;

  // Draw the wire as one progressively-revealed path.
  const total = segments.reduce((sum, [[x1, y1], [x2, y2]]) =>
    sum + Math.hypot(x2 - x1, y2 - y1), 0);
  let remaining = total * draw;

  ctx.beginPath();
  for (const [[x1, y1], [x2, y2]] of segments) {
    const length = Math.hypot(x2 - x1, y2 - y1);
    if (remaining <= 0) break;
    const fraction = Math.min(1, remaining / length);
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 + (x2 - x1) * fraction, y1 + (y2 - y1) * fraction);
    remaining -= length;
  }
  ctx.stroke();
  ctx.restore();

  // Battery plates: long line is positive, short line is negative.
  if (draw > 0.45) {
    ctx.save();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'butt';
    const plateX = left;
    ctx.beginPath();
    ctx.moveTo(plateX - 13, midY - gapHalf + 4);
    ctx.lineTo(plateX + 13, midY - gapHalf + 4);
    ctx.stroke();
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(plateX - 7, midY + gapHalf - 4);
    ctx.lineTo(plateX + 7, midY + gapHalf - 4);
    ctx.stroke();

    ctx.fillStyle = theme.fg;
    ctx.font = `700 11px ${theme.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${volts} V`, left + 20, midY);
    ctx.restore();
  }

  // Resistor: the zigzag in the right rail is what makes it a resistor.
  if (draw > 0.75) {
    ctx.save();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'miter';
    const zx = right;
    const zigTop = bottom - 46;
    const zigBottom = bottom;
    const amplitude = 9;
    const steps = 6;
    ctx.beginPath();
    ctx.moveTo(zx, zigTop);
    for (let step = 0; step < steps; step += 1) {
      const y = zigTop + ((zigBottom - zigTop) * (step + 0.5)) / steps;
      ctx.lineTo(zx + (step % 2 === 0 ? amplitude : -amplitude), y);
    }
    ctx.lineTo(zx, zigBottom);
    ctx.stroke();

    ctx.fillStyle = theme.fg;
    ctx.font = `700 11px ${theme.font}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${ohms} Ω`, right - 18, (zigTop + zigBottom) / 2);
    ctx.restore();
  }

  // Current: dots travelling around the loop, faster with more current.
  if (draw > 0.85) {
    const current = volts / (ohms || 1);
    const spacing = 34;
    const speed = Math.min(3, Math.max(0.6, current));
    const offset = (progress * 520 * speed) % spacing;
    const points = perimeter(left, right, top, bottom, spacing, offset);
    ctx.save();
    ctx.fillStyle = theme.accent;
    for (const [x, y] of points) {
      // Skip dots that would sit inside the resistor or across the battery gap.
      const inResistor = Math.abs(x - right) < 12 && y > bottom - 50;
      const inBattery = Math.abs(x - left) < 12 && Math.abs(y - midY) < 16;
      if (inResistor || inBattery) continue;
      ctx.beginPath();
      ctx.arc(x, y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

function perimeter(left, right, top, bottom, spacing, offset) {
  const edges = [
    { from: [left, top], to: [right, top], length: right - left },
    { from: [right, top], to: [right, bottom], length: bottom - top },
    { from: [right, bottom], to: [left, bottom], length: right - left },
    { from: [left, bottom], to: [left, top], length: bottom - top },
  ];
  const total = edges.reduce((sum, edge) => sum + edge.length, 0);
  const points = [];
  for (let distance = offset; distance < total; distance += spacing) {
    let remaining = distance;
    for (const edge of edges) {
      if (remaining <= edge.length) {
        const t = remaining / edge.length;
        points.push([
          edge.from[0] + (edge.to[0] - edge.from[0]) * t,
          edge.from[1] + (edge.to[1] - edge.from[1]) * t,
        ]);
        break;
      }
      remaining -= edge.length;
    }
  }
  return points;
}

/**
 * Cash flowing in and out over a cycle: arrows in, arrows out, and the net gap,
 * which is the number the lesson is about.
 */
function drawCashCycle(ctx, box, spec, progress, theme) {
  const [inDays, outDays] = numbers(spec.labels, [20, 45]);
  const cx = box.x + box.w * 0.58;
  const cy = box.y + box.h * 0.5;
  const radius = Math.min(box.w * 0.34, box.h * 0.33);
  const draw = easeOut(progress * 1.15);

  // A track behind the arcs, so the ring reads as a cycle even before it fills.
  ctx.save();
  ctx.strokeStyle = theme.dim;
  ctx.globalAlpha = 0.35;
  ctx.lineWidth = 1.2;
  ctx.setLineDash([3, 6]);
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  /**
   * One arc plus its label. The label sits at the arc's midpoint, pushed out
   * past the ring, and is aligned by which side of the circle it lands on — an
   * earlier version centred every label, so "Pay" and "Collect" overlapped the
   * ring and each other.
   */
  const arc = ({ from, to, colour, label, days }) => {
    ctx.save();
    ctx.strokeStyle = colour;
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, radius, from, from + (to - from) * draw);
    ctx.stroke();

    const mid = from + (to - from) / 2;
    const lx = cx + Math.cos(mid) * (radius + 26);
    const ly = cy + Math.sin(mid) * (radius + 26);
    const alignment = Math.cos(mid) > 0.3 ? 'left' : Math.cos(mid) < -0.3 ? 'right' : 'center';
    ctx.globalAlpha = Math.min(1, draw * 1.6);
    ctx.textAlign = alignment;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = theme.fg;
    ctx.font = `700 10px ${theme.font}`;
    ctx.fillText(label, lx, ly - 7);
    ctx.fillStyle = colour;
    ctx.font = `600 9px ${theme.font}`;
    ctx.fillText(`${days} days`, lx, ly + 6);
    ctx.restore();
  };

  // Money in: the top half. Money out: the bottom half. Drawn separately so both
  // are visible at the same progress value.
  arc({ from: Math.PI * 1.12, to: Math.PI * 1.88, colour: theme.accent, label: 'Collect', days: inDays });
  arc({ from: Math.PI * 0.12, to: Math.PI * 0.88, colour: theme.fg, label: 'Pay', days: outDays });

  // The number the lesson is about: how long the gap is.
  if (draw > 0.75) {
    const gap = Math.max(0, outDays - inDays);
    ctx.save();
    ctx.globalAlpha = Math.min(1, (draw - 0.75) * 4);
    ctx.fillStyle = theme.fg;
    ctx.font = `800 22px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(gap), cx, cy - 8);
    ctx.font = `700 7.5px ${theme.font}`;
    ctx.fillStyle = theme.accent;
    ctx.fillText('DAYS GAP', cx, cy + 12);
    ctx.restore();
  }
}

/** A curve with a shaded area under it: accumulation, integral, total cost. */
function drawAreaGrowth(ctx, box, spec, progress, theme) {
  const { plot, axisX, axisY } = chartFrame(box);
  drawAxes(ctx, plot, axisX, axisY, { xLabel: spec.xLabel || 'Time', yLabel: spec.yLabel || '' }, theme);
  const curve = (Array.isArray(spec.points) && spec.points.length > 1)
    ? spec.points
    : [[0, 8], [25, 16], [50, 34], [75, 58], [100, 90]];
  const growth = easeOut(progress * 1.1);

  const at = index => {
    const [x, y] = curve[index];
    return [plot.x + (x / 100) * plot.w, plot.y + plot.h - (y / 100) * plot.h];
  };

  const span = (curve.length - 1) * growth;
  const whole = Math.floor(span);

  ctx.save();
  // The shaded area is the concept; draw it first and faintly.
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.moveTo(plot.x, plot.y + plot.h);
  for (let index = 0; index <= whole && index < curve.length; index += 1) {
    const [x, y] = at(index);
    ctx.lineTo(x, y);
  }
  if (whole < curve.length - 1) ctx.lineTo(...at(whole));
  ctx.lineTo(plot.x + (curve[Math.min(whole, curve.length - 1)][0] / 100) * plot.w, plot.y + plot.h);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (let index = 0; index <= whole && index < curve.length; index += 1) {
    const [x, y] = at(index);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * A balance or ledger: debits on one side, credits on the other, and equal bars
 * when the books balance. Used for the accounting equation and trial balance.
 */
function drawBalance(ctx, box, spec, progress, theme) {
  const [leftLabel, rightLabel] = words(spec.labels, ['Debit', 'Credit']);
  const [leftValue, rightValue] = numbers(spec.values, [100, 100]);
  const draw = easeOut(progress * 1.25);
  const max = Math.max(leftValue, rightValue, 1);
  const balanced = leftValue === rightValue;

  const columnWidth = Math.min(96, (box.w - 70) / 2);
  const gap = 26;
  const totalWidth = columnWidth * 2 + gap;
  const startX = box.x + (box.w - totalWidth) / 2;
  const baseY = box.y + box.h * 0.72;
  const maxHeight = box.h * 0.42;

  /**
   * Labels are deliberately *below* the baseline and values *above* the bar.
   * An earlier version put the label inside the bar's baseline row, where a
   * long label ("Liabilities") collided with the neighbouring value ("100").
   */
  const column = (index, label, value, colour, faded) => {
    const x = startX + index * (columnWidth + gap);
    const height = (value / max) * maxHeight * draw;
    ctx.save();
    ctx.globalAlpha = faded ? 0.45 : 0.85;
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.rect(x, baseY - height, columnWidth, height);
    ctx.fill();

    ctx.globalAlpha = 1;
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.2;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.rect(x, baseY - height, columnWidth, height);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.fillStyle = theme.fg;
    ctx.font = `800 13px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    if (draw > 0.6) ctx.fillText(String(value), x + columnWidth / 2, baseY - height - 5);

    ctx.fillStyle = theme.dim;
    ctx.font = `600 9px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(fitText(label, 14), x + columnWidth / 2, baseY + 6);
    ctx.restore();
  };

  column(0, leftLabel, leftValue, theme.accent, false);
  column(1, rightLabel, rightValue, theme.dim, true);

  // Equal-sign if the books balance, so the idea is stated and not implied.
  if (draw > 0.85 && balanced) {
    ctx.save();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(startX + columnWidth + gap / 2 - 7, baseY - maxHeight * 0.62);
    ctx.lineTo(startX + columnWidth + gap / 2 + 7, baseY - maxHeight * 0.62);
    ctx.moveTo(startX + columnWidth + gap / 2 - 7, baseY - maxHeight * 0.52);
    ctx.lineTo(startX + columnWidth + gap / 2 + 7, baseY - maxHeight * 0.52);
    ctx.stroke();
    ctx.fillStyle = theme.accent;
    ctx.font = `800 9px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('BALANCED', box.x + box.w / 2, box.y + box.h - 14);
    ctx.restore();
  }
}

/**
 * A process with converging or diverging arrows: mitosis, memory consolidation,
 * a production pipeline. Nodes are labelled; arrows animate along the path.
 */
function drawProcess(ctx, box, spec, progress, theme) {
  const steps = (Array.isArray(spec.labels) ? spec.labels : ['Input', 'Process', 'Output'])
    .slice(0, 4)
    .map(step => String(step));
  const draw = easeOut(progress * 1.2);

  if (steps.length === 2) {
    // Converging: two inputs meet a result. Used for "A plus B gives C".
    const cy = box.y + box.h * 0.5;
    const joinX = box.x + box.w * 0.62;
    const spread = Math.min(box.h * 0.24, 52);
    const stems = [cy - spread, cy + spread];

    stems.forEach((y, index) => {
      const local = easeOut(Math.max(0, Math.min(1, draw * 1.5 - index * 0.2)));
      ctx.save();
      ctx.strokeStyle = index === 0 ? theme.accent : theme.dim;
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(box.x + box.w * 0.08, y);
      ctx.lineTo(box.x + box.w * 0.08 + (joinX - box.x - box.w * 0.08) * local, y + (cy - y) * local);
      ctx.stroke();

      ctx.fillStyle = theme.fg;
      ctx.font = `600 10px ${theme.font}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(fitText(steps[index], 13), box.x + box.w * 0.08, y - 7);
      ctx.restore();
    });

    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, (draw - 0.55) * 3));
    ctx.fillStyle = theme.accent;
    ctx.beginPath();
    ctx.arc(joinX + 22, cy, Math.min(22, box.h * 0.13), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  /**
   * A numbered chain with real connectors.
   *
   * The earlier version drew bare dots: no line between the steps, so a sequence
   * read as a scatter of unrelated words. Every step now has an index, a label,
   * and an arrow from the previous step, which is what makes it a process.
   */
  const count = steps.length;
  const vertical = box.h > box.w * 0.42 && count > 2;
  const labelX = vertical ? box.x + box.w * 0.16 : null;

  const nodeAt = index => {
    if (vertical) {
      return [
        labelX,
        box.y + box.h * (0.16 + (0.68 * index) / Math.max(1, count - 1)),
      ];
    }
    return [
      box.x + box.w * (0.13 + (0.74 * index) / Math.max(1, count - 1)),
      box.y + box.h * 0.5,
    ];
  };

  // Connectors first, so nodes sit on top of them.
  for (let index = 1; index < count; index += 1) {
    const local = easeOut(Math.max(0, Math.min(1, draw * 1.8 - (index - 1) * 0.2)));
    if (local <= 0) continue;
    const [x1, y1] = nodeAt(index - 1);
    const [x2, y2] = nodeAt(index);
    const ex = x1 + (x2 - x1) * local;
    const ey = y1 + (y2 - y1) * local;

    ctx.save();
    ctx.strokeStyle = theme.dim;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.setLineDash([]);

    // A small arrowhead, only once the connector has actually reached the node.
    if (local > 0.9) {
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const tipX = x2 - Math.cos(angle) * 12;
      const tipY = y2 - Math.sin(angle) * 12;
      ctx.fillStyle = theme.dim;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - Math.cos(angle - 0.5) * 6, tipY - Math.sin(angle - 0.5) * 6);
      ctx.lineTo(tipX - Math.cos(angle + 0.5) * 6, tipY - Math.sin(angle + 0.5) * 6);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  steps.forEach((step, index) => {
    const local = easeOut(Math.max(0, Math.min(1, draw * 1.9 - index * 0.18)));
    if (local <= 0) return;
    const [x, y] = nodeAt(index);

    ctx.save();
    // Numbered disc: the index is what conveys order at a glance.
    ctx.globalAlpha = local;
    ctx.fillStyle = index === 0 ? theme.accent : 'transparent';
    ctx.strokeStyle = index === 0 ? theme.accent : theme.dim;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, 11 * local, 0, Math.PI * 2);
    if (index === 0) ctx.fill();
    ctx.stroke();

    ctx.fillStyle = index === 0 ? '#123c33' : theme.fg;
    ctx.font = `800 10px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(index + 1), x, y + 0.5);

    ctx.fillStyle = theme.fg;
    ctx.font = `600 10.5px ${theme.font}`;
    ctx.textAlign = vertical ? 'left' : 'center';
    ctx.textBaseline = vertical ? 'middle' : 'top';
    const label = fitText(step, vertical ? 22 : 16);
    if (vertical) ctx.fillText(label, x + 18, y);
    else ctx.fillText(label, x, y + 17);
    ctx.restore();
  });
}

/** Cell division, drawn as circles splitting: the biology counterpart to a chart. */
function drawDivision(ctx, box, spec, progress, theme) {
  const round = Math.min(box.w, box.h) * 0.26;
  const cx = box.x + box.w * 0.6;
  const cy = box.y + box.h * 0.5;
  const draw = easeOut(progress);

  const cell = (x, y, r, alpha, accent) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = accent ? theme.accent : 'transparent';
    ctx.globalAlpha = alpha * (accent ? 0.25 : 1);
    if (accent) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = accent ? theme.accent : theme.fg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    // A nucleus, so it reads as a cell and not a bubble.
    ctx.fillStyle = accent ? theme.accent : theme.fg;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  if (draw < 0.5) {
    const shrink = 1 - draw * 0.5;
    cell(cx, cy, round * shrink, 1, false);
    return;
  }

  const split = (draw - 0.5) * 2;
  const offset = round * 0.95 * split;
  cell(cx - offset, cy, round * (0.85 + 0.15 * (1 - split)), 1 - split * 0.15, true);
  cell(cx + offset, cy, round * (0.85 + 0.15 * (1 - split)), 1 - split * 0.15, true);

  ctx.save();
  ctx.fillStyle = theme.fg;
  ctx.font = `700 9px ${theme.font}`;
  ctx.textAlign = 'center';
  ctx.fillText('2 cells', cx, box.y + box.h - 6);
  ctx.restore();
}

/**
 * A set of related formulas, drawn to show what differs between them.
 *
 * The old fallback drew an orbit with a "÷" in it and then printed two labels —
 * which is not a formula, it is a decoration with text. Here each expression is
 * laid out as `name = expression` and the point of similarity (a shared term, a
 * contrast) is marked in the accent colour.
 *
 * labels: ["R = V ÷ I", "ρ = R·A ÷ L"]  → one line each.
 * `shared` names a token to highlight in every line.
 */
function drawFormulaSet(ctx, box, spec, progress, theme) {
  const lines = (Array.isArray(spec.labels) ? spec.labels : []).filter(Boolean).slice(0, 4);
  if (!lines.length) return false;

  const draw = easeOut(progress * 1.3);
  const lineHeight = Math.min(34, (box.h - 20) / lines.length);
  const startY = box.y + box.h * 0.5 - (lineHeight * lines.length) / 2 + lineHeight * 0.6;

  lines.forEach((line, index) => {
    const local = easeOut(Math.max(0, Math.min(1, draw * 1.7 - index * 0.22)));
    if (local <= 0) return;
    const y = startY + lineHeight * index;

    // A tinted plate per line, so multiple formulas read as separate items.
    ctx.save();
    ctx.globalAlpha = local * (index === 0 ? 0.14 : 0.07);
    ctx.fillStyle = theme.accent;
    ctx.beginPath();
    ctx.rect(box.x + 2, y - lineHeight * 0.62, (box.w - 4) * local, lineHeight * 0.86);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = local;
    const text = fitText(line, Math.max(10, Math.floor((box.w - 24) / 7.4)));
    ctx.fillStyle = theme.fg;
    ctx.font = `700 13px ${theme.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, box.x + 12, y);

    // Underline the part that marks this formula, once it has finished drawing.
    if (local > 0.85 && index > 0) {
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(box.x + 12, y + lineHeight * 0.3);
      ctx.lineTo(box.x + 12 + Math.min(box.w - 24, text.length * 7.2), y + lineHeight * 0.3);
      ctx.stroke();
    }
    ctx.restore();
  });
  return true;
}

// ── fallbacks ───────────────────────────────────────────────────────────────

/** The old generic shapes, kept for scenes that predate the visual library. */
function drawConceptMap(ctx, box, labels, progress, theme) {
  const list = (Array.isArray(labels) ? labels : []).filter(Boolean).slice(0, 4);
  if (!list.length) return false;
  const cx = box.x + box.w * 0.5;
  const cy = box.y + box.h * 0.46;
  const radius = Math.min(box.w, box.h) * 0.3;
  const draw = easeOut(progress * 1.2);

  // The hub: the single idea the satellites depend on.
  ctx.save();
  ctx.globalAlpha = 0.2 * draw;
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.52, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 1.4;
  ctx.globalAlpha = draw;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.52, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  const count = Math.max(1, list.length);
  list.forEach((label, index) => {
    const angle = (index * Math.PI * 2) / count - Math.PI / 2;
    const local = easeOut(Math.max(0, Math.min(1, draw * 1.6 - index * 0.15)));
    if (local <= 0) return;
    const x = cx + Math.cos(angle) * radius * 1.34;
    const y = cy + Math.sin(angle) * radius * 0.98;

    // Spoke from hub to satellite.
    ctx.save();
    ctx.strokeStyle = theme.dim;
    ctx.lineWidth = 1.2;
    ctx.globalAlpha = local * 0.8;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * radius * 0.55, cy + Math.sin(angle) * radius * 0.55);
    ctx.lineTo(cx + Math.cos(angle) * radius * 1.18, cy + Math.sin(angle) * radius * 0.86);
    ctx.stroke();
    ctx.restore();

    // Satellite dot plus its label, anchored to the side it sits on.
    ctx.save();
    ctx.globalAlpha = local;
    ctx.fillStyle = index === 0 ? theme.accent : theme.fg;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(angle) * radius * 1.24, cy + Math.sin(angle) * radius * 0.9, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = theme.fg;
    ctx.font = `600 10px ${theme.font}`;
    const alignment = Math.cos(angle) > 0.35 ? 'left' : Math.cos(angle) < -0.35 ? 'right' : 'center';
    ctx.textAlign = alignment;
    ctx.textBaseline = Math.sin(angle) < -0.35 ? 'bottom' : 'top';
    const offsetX = alignment === 'left' ? 9 : alignment === 'right' ? -9 : 0;
    const offsetY = Math.sin(angle) < -0.35 ? -6 : 7;
    ctx.fillText(fitText(label, 16), x + offsetX, y + offsetY);
    ctx.restore();
  });
}

function drawPipeline(ctx, box, items, progress, theme) {
  const list = (items || []).filter(Boolean).map(String).slice(0, 4);
  if (!list.length) return;

  /**
   * Horizontal, but only when each box can hold its label.
   *
   * Two earlier versions failed here: the first drew 40px boxes with 18-char
   * labels so every one overflowed onto the next, the second spread two steps
   * across the full width leaving a dead gap. The rule is now explicit: a box
   * gets at least 78px to be horizontal, otherwise the chain stacks.
   */
  // Choose the layout from the labels, not from a constant: a 3-step chain with
  // long steps ("Days inventory outstanding") does not fit across the stage, and
  // truncating it to "Days inventory…" throws away the meaning. If any label
  // would be cut, stack instead.
  const maxCharsHorizontal = Math.floor(((box.w - 16) / Math.max(1, list.length) - 24) / 6.2);
  const fitsAcross = list.every(item => item.length <= maxCharsHorizontal);
  const horizontal = list.length <= 3 && box.w >= list.length * 86 + 30 && fitsAcross;
  const gutter = horizontal ? (box.w - 16) / list.length : 0;

  list.forEach((item, index) => {
    const local = easeOut(Math.max(0, Math.min(1, progress * 1.7 - index * 0.14)));
    if (local <= 0) return;
    const last = index === list.length - 1;

    const height = horizontal ? Math.min(30, box.h * 0.3) : Math.min(26, (box.h - 26) / list.length);
    const width = horizontal ? gutter - 10 : box.w * 0.7;
    const x = horizontal
      ? box.x + 6 + gutter * index
      : box.x + 6;
    const y = horizontal
      ? box.y + box.h * 0.5 - height / 2
      : box.y + 8 + (height + 6) * index;

    ctx.save();
    ctx.globalAlpha = local;

    // The final step is the answer, so it is the filled one.
    ctx.fillStyle = last ? theme.accent : theme.dim;
    ctx.globalAlpha = local * (last ? 0.9 : 0.16);
    ctx.beginPath();
    ctx.rect(x, y, width * local, height);
    ctx.fill();

    ctx.globalAlpha = local;
    ctx.strokeStyle = last ? theme.accent : theme.dim;
    ctx.lineWidth = last ? 1.6 : 1.1;
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.stroke();

    // Label sizing follows the box, so text never spills onto its neighbour.
    const maxChars = Math.max(6, Math.floor((width - 14) / 6.2));
    ctx.fillStyle = last ? '#123c33' : theme.fg;
    ctx.font = `${last ? '700' : '600'} 10.5px ${theme.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(fitText(item, maxChars), x + 8, y + height / 2 + 0.5);
    ctx.restore();
  });
}

// ── dispatch ────────────────────────────────────────────────────────────────

/**
 * Render one scene's diagram.
 *
 * `spec.visualType` selects the drawing; an unknown type falls back to the old
 * generic shapes rather than throwing, because a broken animation must never
 * stop a lesson from being readable.
 *
 * ctx must provide the 2D canvas API. theme is { fg, accent, dim, font }.
 */
function renderSceneDiagram(ctx, box, spec, progress, theme) {
  const source = spec && typeof spec === 'object' ? spec : {};
  const type = String(source.visualType || 'concept-map');
  const labels = Array.isArray(source.visualLabels) ? source.visualLabels : [];
  const values = Array.isArray(source.visualValues) ? source.visualValues : [];

  // A diagram that cannot be drawn must not fall back to an empty circle: the
  // caller hides the canvas and lets the copy take the whole stage instead.
  if (type === 'concept-map' && !labels.filter(Boolean).length) return null;

  /**
   * A "flow" scene exists to show its steps. `visualLabels` on such a scene is
   * earlier, decorative shorthand, and letting it win made the animation show
   * "Quantity / Price" while the numbered list beside it showed four steps —
   * the picture contradicting the copy.
   *
   * This lives in the library rather than in the caller so every surface that
   * renders a scene (storefront, studio, previews) gets the same behaviour.
   */
  const flowLabels = type === 'flow' && Array.isArray(source.steps) && source.steps.length
    ? source.steps
    : labels;

  switch (type) {
    case 'line-chart':
    case 'curve':
      drawLineChart(ctx, box, { ...source, series: source.series || [{ points: defaultCurve(values) }] }, progress, theme);
      return type;
    case 'bars':
      drawBars(ctx, box, {
        ...source,
        bars: source.bars || values.map((value, index) => ({
          value,
          label: labels[index] || `Item ${index + 1}`,
        })),
      }, progress, theme);
      return type;
    case 'supply-demand':
      drawSupplyDemand(ctx, box, { ...source, shift: source.shift !== false }, progress, theme);
      return type;
    case 'circuit':
      drawCircuit(ctx, box, { ...source, labels }, progress, theme);
      return type;
    case 'cash-cycle':
      drawCashCycle(ctx, box, { ...source, labels }, progress, theme);
      return type;
    case 'area-growth':
      drawAreaGrowth(ctx, box, source, progress, theme);
      return type;
    case 'balance':
      drawBalance(ctx, box, { ...source, labels, values }, progress, theme);
      return type;
    case 'formula':
    case 'formula-set':
      return drawFormulaSet(ctx, box, { ...source, labels }, progress, theme) === false ? null : 'formula-set';
    case 'process':
      drawProcess(ctx, box, { ...source, labels }, progress, theme);
      return type;
    case 'division':
      drawDivision(ctx, box, source, progress, theme);
      return type;
    case 'flow':
      drawPipeline(ctx, box, flowLabels, progress, theme);
      return type;
    default:
      return drawConceptMap(ctx, box, labels, progress, theme) === false ? null : 'concept-map';
  }
}

/** A plausible rising curve, used when a chart scene supplies only values. */
function defaultCurve(values) {
  const [start = 4, end = 92] = values.length >= 2 ? values : [];
  return [
    [0, start],
    [25, start + (end - start) * 0.18],
    [50, start + (end - start) * 0.45],
    [75, start + (end - start) * 0.72],
    [100, end],
  ];
}

function maxOf(series) {
  const all = series.flatMap(line => (Array.isArray(line?.points) ? line.points : []).map(point => point[1]));
  return all.length ? Math.max(...all) : 100;
}

function minOf(series) {
  const all = series.flatMap(line => (Array.isArray(line?.points) ? line.points : []).map(point => point[1]));
  return all.length ? Math.min(...all) : 0;
}

const VISUAL_TYPES = [
  'concept-map', 'line-chart', 'curve', 'bars', 'supply-demand', 'circuit',
  'cash-cycle', 'area-growth', 'balance', 'process', 'division', 'flow',
  'formula-set',
];

const api = {
  renderSceneDiagram,
  drawLineChart,
  drawBars,
  drawSupplyDemand,
  drawCircuit,
  drawCashCycle,
  drawAreaGrowth,
  drawBalance,
  drawProcess,
  drawDivision,
  drawFormulaSet,
  drawConceptMap,
  drawPipeline,
  VISUAL_TYPES,
  easeOut,
  fitText,
  fitTextFor: fitText,
  perimeter,
};

if (typeof module === 'object' && module.exports) {
  module.exports = api;
} else if (typeof window !== 'undefined') {
  window.VriddhiVisuals = api;
}
