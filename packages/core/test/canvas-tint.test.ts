/**
 * The tint cache of the Canvas drawer: how a colour ramp is rounded to steps,
 * how a sheet of tinted copies is sized, and what the sheet does as copies are
 * asked for: reuse, growth, replacing the least recently drawn, running out,
 * an unreadable image, and sharing between systems.
 */
import { describe, expect, it } from 'vitest';
import {
  acquireTintSheet,
  planTint,
  rampSteps,
  stepColor,
  TINT_DEFAULTS,
  tintPixels,
  TintSheet,
  type TintPlan,
} from '../src/canvas/tint.js';
import { FakeCanvas, fakeFactory, TaintedImage } from './fake-canvas.js';

const WHITE = [1, 1, 1, 1];
const BLACK = [0, 0, 0, 1];

describe('rampSteps', () => {
  it('needs one step for a constant colour, whatever its alpha does', () => {
    expect(rampSteps([1, 0.5, 0, 1], [1, 0.5, 0, 0])).toBe(1);
  });

  it('keeps neighbouring steps within four 8-bit levels', () => {
    // 40 levels apart in the widest channel: 10 gaps of 4, so 11 steps
    expect(rampSteps([0, 0, 0, 1], [40 / 255, 8 / 255, 0, 1])).toBe(11);
    expect(rampSteps([0, 0, 0, 1], [1 / 255, 0, 0, 1])).toBe(2);
  });

  it('stops at the largest step count', () => {
    expect(rampSteps(WHITE, BLACK)).toBe(TINT_DEFAULTS.maxSteps);
    expect(rampSteps(WHITE, BLACK, 16)).toBe(16);
  });
});

describe('stepColor', () => {
  it('gives the two ends of the ramp at the first and last step', () => {
    const from = [1, 0.5, 0, 1];
    const to = [0, 0.25, 1, 1];
    expect(stepColor(from, to, 0, 5)).toBe(0xff8000);
    expect(stepColor(from, to, 4, 5)).toBe(0x0040ff);
    expect(stepColor(from, to, 2, 5)).toBe(0x806080); // midpoint, rounded per channel
  });

  it('is the start colour for a single step and clamps out-of-range channels', () => {
    expect(stepColor([2, -1, 0.5, 1], BLACK, 0, 1)).toBe(0xff0080);
  });
});

describe('tintPixels', () => {
  it('multiplies colour by the tint and copies alpha', () => {
    const src = new Uint8ClampedArray([255, 255, 255, 200, 100, 50, 10, 7]);
    const out = new Uint8ClampedArray(8);
    tintPixels(src, 0xff8000, out);
    expect(Array.from(out)).toEqual([255, 128, 0, 200, 100, 25, 0, 7]);
  });
});

describe('planTint', () => {
  const base = { frameW: 64, frameH: 64, cols: 1, rows: 1, play: 0, pick: 1, steps: 16 };

  it('copies a small frame at its own size', () => {
    const p = planTint(base);
    expect([p.cellW, p.cellH, p.steps]).toEqual([64, 64, 16]);
    expect(p.rows).toBeLessThanOrEqual(p.maxRows);
  });

  it('copies a large frame at reduced size', () => {
    const p = planTint({ ...base, frameW: 512, frameH: 256 });
    expect([p.cellW, p.cellH]).toEqual([256, 128]);
  });

  it('lays the sheet out by copy size alone, so two ramps share one sheet', () => {
    const a = planTint({ ...base, steps: 2 });
    const b = planTint({ ...base, steps: 64 });
    expect([a.cellW, a.cellH, a.columns, a.maxRows]).toEqual([
      b.cellW,
      b.cellH,
      b.columns,
      b.maxRows,
    ]);
  });

  it('starts no larger than the copies the system can have alive', () => {
    // 8 columns stretched over life, 16 steps: a frame meets only nearby steps
    const stretch = planTint({ ...base, cols: 8, steps: 16 });
    expect(stretch.columns * stretch.rows).toBeGreaterThanOrEqual(8 + 16);
    expect(stretch.rows).toBe(Math.ceil((8 + 16) / stretch.columns));
    // played by time, any frame can meet any step
    const loop = planTint({ ...base, cols: 8, steps: 16, play: 1 });
    expect(loop.rows).toBe(Math.ceil((8 * 16) / loop.columns));
  });

  it('cuts colour steps before resolution when memory is short, down to 8', () => {
    // room for 4 x 4 copies of 64 px: 16 frames looping cannot have 16 steps each
    const p = planTint({ ...base, cols: 2, steps: 16, play: 1, maxPixels: 260 * 260 });
    expect([p.cellW, p.steps]).toEqual([64, 8]);
  });

  it('halves the copies when even 8 steps do not fit', () => {
    const p = planTint({ ...base, cols: 4, steps: 16, play: 1, maxPixels: 260 * 260 });
    // at 64 px only 4 steps fit; at 32 px, 49 cells over 4 frames give 12
    expect(p.cellW).toBe(32);
    expect(p.steps).toBe(12);
  });
});

/** A 2 x 1 atlas of 4 px frames: frame 0 white, frame 1 mid grey, both half transparent at the left edge. */
function atlas(): FakeCanvas {
  const c = new FakeCanvas(8, 4);
  c.fill(0, 0, 4, 4, [255, 255, 255, 255]);
  c.fill(4, 0, 4, 4, [128, 128, 128, 255]);
  c.fill(0, 0, 1, 4, [255, 255, 255, 100]);
  return c;
}

const plan = (over: Partial<TintPlan> = {}): TintPlan => ({
  cellW: 4,
  cellH: 4,
  steps: 4,
  columns: 2,
  rows: 1,
  maxRows: 2,
  ...over,
});

function sheet(over: Partial<TintPlan> = {}, image: unknown = atlas()) {
  const f = fakeFactory();
  const s = new TintSheet({
    image: image as CanvasImageSource,
    cols: 2,
    frameW: 4,
    frameH: 4,
    pad: 0,
    plan: plan(over),
    createCanvas: f.make,
  });
  s.refs = 1;
  return { s, f, canvas: () => s.canvas as FakeCanvas };
}

describe('TintSheet', () => {
  it('paints a copy as frame pixels times the tint, alpha untouched', () => {
    const { s, canvas } = sheet();
    s.beginDraw();
    const a = s.cell(0, 0xff8000);
    const b = s.cell(1, 0xff8000);
    expect([s.xs[a], s.ys[a]]).toEqual([0, 0]);
    expect([s.xs[b], s.ys[b]]).toEqual([5, 0]); // one clear pixel between cells
    expect(canvas().at(2, 2)).toEqual([255, 128, 0, 255]);
    expect(canvas().at(0, 2)).toEqual([255, 128, 0, 100]);
    expect(canvas().at(5 + 2, 2)).toEqual([128, 64, 0, 255]);
    expect(canvas().at(4, 2)).toEqual([0, 0, 0, 0]); // the gap stays transparent
  });

  it('hands back the same cell for the same frame and tint, and reads the frame once', () => {
    const { s, f } = sheet();
    s.beginDraw();
    const a = s.cell(0, 0x112233);
    expect(s.cell(0, 0x112233)).toBe(a);
    s.cell(0, 0x445566);
    expect(s.size).toBe(2);
    const reader = f.made[1]!; // made[0] is the sheet
    expect(reader.ctx.named('drawImage')).toHaveLength(1);
  });

  it('grows by rows and keeps the copies it had', () => {
    const { s, canvas } = sheet();
    s.beginDraw();
    s.cell(0, 0xff0000);
    s.cell(0, 0x00ff00);
    const before = canvas();
    expect(s.capacity).toBe(2);
    const c = s.cell(0, 0x0000ff);
    expect(s.capacity).toBe(4);
    expect(canvas()).not.toBe(before);
    expect(before.width).toBe(0); // the old pixels are let go
    expect(canvas().at(2, 2)).toEqual([255, 0, 0, 255]);
    expect(canvas().at(5 + 2, 2)).toEqual([0, 255, 0, 255]);
    expect([s.xs[c], s.ys[c]]).toEqual([0, 5]);
    expect(canvas().at(2, 5 + 2)).toEqual([0, 0, 255, 255]);
  });

  it('replaces the copy drawn longest ago once it cannot grow', () => {
    const { s, canvas } = sheet({ maxRows: 1 });
    s.beginDraw();
    const a = s.cell(0, 0xff0000);
    const b = s.cell(0, 0x00ff00);
    // three draws later only the green copy is still in use
    for (let i = 0; i < 3; i++) s.stamps[b] = s.beginDraw();
    const c = s.cell(0, 0x0000ff);
    expect(c).toBe(a);
    expect(s.keys[a]).toBe(0x0000ff);
    expect(canvas().at(2, 2)).toEqual([0, 0, 255, 255]);
    expect(s.size).toBe(2);
    expect(s.overflowed).toBe(false);
    // the red copy is gone: asking again makes it anew, in the other stale cell
    for (let i = 0; i < 3; i++) s.stamps[c] = s.beginDraw();
    expect(s.cell(0, 0xff0000)).toBe(b);
  });

  it('answers -1 and flags overflow when every copy was drawn just now', () => {
    const { s } = sheet({ maxRows: 1 });
    s.beginDraw();
    s.cell(0, 0xff0000);
    s.cell(0, 0x00ff00);
    expect(s.cell(0, 0x0000ff)).toBe(-1);
    expect(s.overflowed).toBe(true);
    expect(s.size).toBe(2);
  });

  it('tints an unreadable image by compositing instead', () => {
    const { s, f } = sheet({}, new TaintedImage(8, 4));
    s.beginDraw();
    const a = s.cell(1, 0xff8000);
    expect(a).toBe(0);
    expect(s.tainted).toBe(true);
    const stage = f.made[f.made.length - 1]!;
    const ops = stage.ctx.named('globalCompositeOperation').map((c) => c.args[0]);
    expect(ops).toEqual(['copy', 'multiply', 'destination-in']);
    expect(stage.ctx.fillStyle).toBe('#ff8000');
    // both draws take frame 1 of the source
    for (const d of stage.ctx.named('drawImage')) expect(d.args.slice(1, 5)).toEqual([4, 0, 4, 4]);
    const onSheet = (s.canvas as FakeCanvas).ctx.named('drawImage');
    expect(onSheet).toHaveLength(1);
    expect(onSheet[0]!.args.slice(0, 3)).toEqual([stage, 0, 0]);
    // and it does not try to read again: no new reader canvas
    const made = f.made.length;
    s.cell(0, 0xff8000);
    expect(f.made).toHaveLength(made);
  });
});

describe('acquireTintSheet', () => {
  const opts = (image: FakeCanvas, make = fakeFactory().make) => ({
    image: image as unknown as CanvasImageSource,
    cols: 2,
    frameW: 4,
    frameH: 4,
    pad: 0,
    plan: plan(),
    createCanvas: make,
  });

  it('shares one sheet between systems on the same image and layout', () => {
    const image = atlas();
    const a = acquireTintSheet(opts(image));
    const b = acquireTintSheet(opts(image));
    expect(b).toBe(a);
    expect(a.refs).toBe(2);
    expect(acquireTintSheet(opts(atlas()))).not.toBe(a);
    expect(acquireTintSheet({ ...opts(image), plan: plan({ cellW: 2, cellH: 2 }) })).not.toBe(a);
  });

  it('frees the canvases with the last user, and starts over after that', () => {
    const image = atlas();
    const a = acquireTintSheet(opts(image));
    acquireTintSheet(opts(image));
    a.beginDraw();
    a.cell(0, 0xff0000);
    const canvas = a.canvas as FakeCanvas;
    a.release();
    expect(canvas.width).toBeGreaterThan(0); // still in use by the other system
    a.release();
    expect(canvas.width).toBe(0);
    const again = acquireTintSheet(opts(image));
    expect(again).not.toBe(a);
    expect(again.size).toBe(0);
  });
});
