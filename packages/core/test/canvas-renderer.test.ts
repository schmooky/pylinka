/**
 * The Canvas drawer, against a recording 2D context: what one draw record
 * (pos, age, life, seed) and the engine params turn into as canvas calls. Also
 * the shader maths it ports (shade.ts), which decides size, angle and frame.
 */
import { describe, expect, it } from 'vitest';
import type { System } from '@pylinka/graph';
import {
  CANVAS_BLEND,
  CanvasParticleRenderer,
  softDiscCanvas,
  type CanvasMatrix,
} from '../src/canvas/renderer.js';
import { easeCh, easeSel, frameIndex, rHash, type FrameGrid } from '../src/canvas/shade.js';
import type { Canvas2D } from '../src/canvas/tint.js';
import type { AtlasConfig } from '../src/webgl/engine.js';
import { extractParams, type EngineParams } from '../src/webgl/params.js';
import { EASE_LUT_N } from '../src/webgl/shaders.js';
import { CPU_DRAW_FLOATS } from '../src/webgl1/sim.js';
import { FakeCanvas, fakeFactory } from './fake-canvas.js';

const SYSTEM: System = {
  id: 's',
  name: 's',
  capacity: 8,
  blendMode: 'add',
  enabled: true,
  space: 'world',
  emitter: { mode: 'flow', rate: 1 },
  graph: { nodes: [], edges: [] },
};

/** Engine params of an empty graph, white and 10 px, with overrides. */
function params(over: Partial<EngineParams> = {}): EngineParams {
  return {
    ...extractParams(SYSTEM, [], {}),
    colorFrom: [1, 1, 1, 1],
    colorTo: [1, 1, 1, 1],
    colorEase: 0,
    sizeFrom: 10,
    sizeTo: 10,
    sizeEase: 0,
    alphaFrom: 1,
    alphaTo: 1,
    alphaEase: 0,
    rotStart: [0, 0],
    spin: [0, 0],
    rotFrom: 0,
    rotTo: 0,
    rotEase: 0,
    ...over,
  };
}

/** Draw records: [x, y, age, life, seed] per particle. */
const records = (...rows: [number, number, number, number, number][]): Float32Array =>
  new Float32Array(rows.flat());

const IDENTITY: CanvasMatrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function target(w = 200, h = 100) {
  const canvas = new FakeCanvas(w, h);
  return { canvas, ctx: canvas.ctx, c2d: canvas.ctx as unknown as Canvas2D };
}

/** A 4 x 2 atlas of 16 px frames with a 2 px gap. */
function atlas(over: Partial<AtlasConfig> = {}): AtlasConfig {
  const image = new FakeCanvas(4 * 18, 2 * 18).fill(0, 0, 72, 36, [255, 255, 255, 255]);
  return {
    image: image as unknown as TexImageSource,
    width: 72,
    height: 36,
    cols: 4,
    rows: 2,
    frameW: 16,
    frameH: 16,
    pad: 2,
    fps: 10,
    play: 0,
    pick: 1,
    row: 0,
    ...over,
  };
}

function drawer(a?: AtlasConfig) {
  const f = fakeFactory();
  return { r: new CanvasParticleRenderer(a, { createCanvas: f.make }), f };
}

describe('shade — the render shader in TypeScript', () => {
  it('eases like the shader presets', () => {
    expect(easeSel(0, 0.3)).toBe(0.3);
    expect(easeSel(1, 0.5)).toBe(0.25);
    expect(easeSel(2, 0.5)).toBe(0.75);
    expect(easeSel(3, 0.5)).toBe(0.125);
    expect(easeSel(4, 0.5)).toBe(0.875);
    expect(easeSel(6, 1)).toBeCloseTo(1, 6);
    expect(easeSel(7, 0.5)).toBeCloseTo(0.5, 6);
    expect(easeSel(8, 1)).toBe(1);
  });

  it('reads a custom curve from its own channel of the LUT, interpolated', () => {
    const lut = new Array<number>(EASE_LUT_N * 4).fill(0);
    for (let i = 0; i < EASE_LUT_N; i++) lut[2 * EASE_LUT_N + i] = i * 2; // channel 2 only
    expect(easeCh(-1, 2, 0, lut)).toBe(0);
    expect(easeCh(-1, 2, 1, lut)).toBe((EASE_LUT_N - 1) * 2);
    expect(easeCh(-1, 2, 0.5 / (EASE_LUT_N - 1), lut)).toBeCloseTo(1, 6); // halfway between two samples
    expect(easeCh(-1, 1, 0.7, lut)).toBe(0);
    expect(easeCh(3, 2, 0.5, lut)).toBe(0.125); // a preset ignores the LUT
  });

  it('hashes a seed to a repeatable value in 0..1', () => {
    const seen = new Set<number>();
    for (let i = 1; i <= 200; i++) {
      const h = rHash(i * 0.37);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
      expect(rHash(i * 0.37)).toBe(h);
      seen.add(Math.floor(h * 10));
    }
    expect(seen.size).toBe(10); // spread over the range
  });

  it('picks the atlas cell by playback mode', () => {
    const g: FrameGrid = { cols: 4, rows: 2, fps: 10, play: 0, pick: 1, row: 1 };
    // stretch: the columns follow the lifetime, on the fixed row
    expect(frameIndex(g, 0.3, 9, 0)).toBe(4);
    expect(frameIndex(g, 0.3, 9, 0.5)).toBe(6);
    expect(frameIndex(g, 0.3, 9, 1)).toBe(7); // the end holds the last column
    // loop: by age, wrapping
    expect(frameIndex({ ...g, play: 1 }, 0.3, 0.55, 0)).toBe(4 + 1); // frame 5 of the loop
    // once: by age, then hold
    expect(frameIndex({ ...g, play: 2 }, 0.3, 0.25, 0)).toBe(4 + 2);
    expect(frameIndex({ ...g, play: 2 }, 0.3, 9, 0)).toBe(4 + 3);
    // a row per particle, from its seed
    expect(frameIndex({ ...g, pick: 0 }, 0.2, 0, 0)).toBe(0);
    expect(frameIndex({ ...g, pick: 0 }, 0.7, 0, 0)).toBe(4);
  });
});

describe('CanvasParticleRenderer — one record, one drawImage', () => {
  it('draws the soft disc centred on the particle, at its size', () => {
    const { r, f } = drawer();
    const { ctx, c2d } = target();
    const n = r.draw(c2d, records([50, 40, 0.5, 1, 0.3]), 1, params(), 1, IDENTITY);
    expect(n).toBe(1);
    const disc = softDiscCanvas(f.make);
    expect(ctx.named('drawImage').map((c) => c.args)).toEqual([
      [disc, 0, 0, 64, 64, 45, 35, 10, 10],
    ]);
    // one transform for the whole draw, none per particle
    expect(ctx.named('setTransform').map((c) => c.args)).toEqual([[1, 0, 0, 1, 0, 0]]);
    expect(ctx.named('save')).toHaveLength(0);
  });

  it('applies size over life, the size scale and the transform', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    const m = { a: 2, b: 0, c: 0, d: 2, tx: 10, ty: 20 };
    r.draw(c2d, records([50, 40, 0.5, 1, 0.3]), 1, params({ sizeFrom: 10, sizeTo: 30 }), 2, m);
    expect(ctx.named('setTransform')[0]!.args).toEqual([2, 0, 0, 2, 10, 20]);
    // halfway: 20 px, times the scale of 2
    expect(ctx.named('drawImage')[0]!.args.slice(5)).toEqual([30, 20, 40, 40]);
  });

  it('never rotates the disc, which looks the same at any angle', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    r.draw(
      c2d,
      records([50, 40, 0.5, 1, 0.3]),
      1,
      params({ rotStart: [1, 1], spin: [3, 3] }),
      1,
      IDENTITY,
    );
    expect(ctx.named('setTransform')).toHaveLength(1);
  });

  it('rotates a textured particle about its centre, under the transform', () => {
    const { r } = drawer(atlas());
    const { ctx, c2d } = target();
    const m = { a: 2, b: 0, c: 0, d: 2, tx: 10, ty: 20 };
    const p = params({ rotStart: [0.5, 0.5], spin: [2, 2], rotFrom: 0.25, rotTo: 0.25 });
    r.draw(c2d, records([50, 40, 0.5, 1, 0.3]), 1, p, 1, m);
    const rot = 0.5 + 2 * 0.5 + 0.25; // start + spin x age + ramp
    const [a, b, c, d, e, f] = ctx.named('setTransform')[0]!.args as number[];
    expect(a).toBeCloseTo(2 * Math.cos(rot), 6);
    expect(b).toBeCloseTo(2 * Math.sin(rot), 6);
    expect(c).toBeCloseTo(-2 * Math.sin(rot), 6);
    expect(d).toBeCloseTo(2 * Math.cos(rot), 6);
    expect([e, f]).toEqual([110, 100]); // the particle's centre in canvas pixels
    expect(ctx.named('drawImage')[0]!.args.slice(5)).toEqual([-5, -5, 10, 10]);
  });

  it('takes the frame rectangle from the atlas grid, gap included', () => {
    const a = atlas({ row: 1 });
    const { r } = drawer(a);
    const { ctx, c2d } = target();
    // three quarters through life: column 3 of 4, on row 1
    r.draw(c2d, records([50, 40, 0.75, 1, 0.3]), 1, params(), 1, IDENTITY);
    expect(ctx.named('drawImage')[0]!.args.slice(0, 5)).toEqual([a.image, 54, 18, 16, 16]);
    expect(r.tintSheet).toBeNull(); // white draws straight from the image
  });
});

describe('CanvasParticleRenderer — alpha, blend, culling', () => {
  it('sets globalAlpha only when it changes, and restores the context state', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    ctx.globalAlpha = 0.9;
    ctx.globalCompositeOperation = 'destination-over';
    ctx.imageSmoothingEnabled = false;
    ctx.calls.length = 0;
    const data = records([10, 10, 0, 1, 0.1], [20, 10, 0, 1, 0.2], [30, 10, 0.5, 1, 0.3]);
    r.draw(c2d, data, 3, params({ alphaFrom: 1, alphaTo: 0, blend: 'screen' }), 1, IDENTITY);
    expect(ctx.named('globalAlpha').map((c) => c.args[0])).toEqual([1, 0.5, 0.9]);
    expect(ctx.named('globalCompositeOperation').map((c) => c.args[0])).toEqual([
      'screen',
      'destination-over',
    ]);
    expect(ctx.imageSmoothingEnabled).toBe(false);
  });

  it('maps every blend mode to its compositing operation', () => {
    expect(CANVAS_BLEND).toEqual({
      normal: 'source-over',
      add: 'lighter',
      screen: 'screen',
      multiply: 'multiply',
    });
    for (const blend of ['normal', 'add', 'screen', 'multiply'] as const) {
      const { r } = drawer();
      const { ctx, c2d } = target();
      r.draw(c2d, records([10, 10, 0, 1, 0.1]), 1, params({ blend }), 1, IDENTITY);
      expect(ctx.named('globalCompositeOperation')[0]!.args[0]).toBe(CANVAS_BLEND[blend]);
    }
  });

  it('multiplies the colour ramp alpha by the alpha ramp, clamps it, and skips the invisible', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    const p = params({
      colorFrom: [1, 1, 1, 0.5],
      colorTo: [1, 1, 1, 0.5],
      alphaFrom: 4,
      alphaTo: 0,
    });
    const data = records([10, 10, 0, 1, 0.1], [20, 10, 0.9, 1, 0.2], [30, 10, 1, 1, 0.3]);
    expect(r.draw(c2d, data, 3, p, 1, IDENTITY)).toBe(2); // the last one has alpha 0
    const alphas = ctx.named('globalAlpha').map((c) => c.args[0] as number);
    expect(alphas[0]).toBe(1); // 0.5 x 4, clamped
    expect(alphas[1]).toBeCloseTo(0.2, 5);
  });

  it('leaves out particles that are off the target or have no size', () => {
    const { r } = drawer();
    const { ctx, c2d } = target(200, 100);
    const data = records(
      [-20, 50, 0, 1, 0.1], // left of the target
      [100, 130, 0, 1, 0.2], // below it
      [-3, 50, 0, 1, 0.3], // centre outside, edge inside: drawn
      [100, 50, 0, 1, 0.4],
    );
    expect(r.draw(c2d, data, 4, params(), 1, IDENTITY)).toBe(2);
    expect(ctx.named('drawImage').map((c) => c.args[5])).toEqual([-8, 95]);
    expect(r.draw(c2d, data, 4, params({ sizeFrom: 0, sizeTo: 0 }), 1, IDENTITY)).toBe(0);
  });

  it('reads no more records than the buffer holds', () => {
    const { r } = drawer();
    const { c2d } = target();
    expect(
      r.draw(c2d, new Float32Array(CPU_DRAW_FLOATS * 2).fill(0.5), 50, params(), 1, IDENTITY),
    ).toBe(2);
    expect(r.draw(c2d, new Float32Array(0), 0, params(), 1, IDENTITY)).toBe(0);
  });
});

describe('CanvasParticleRenderer — the frame budget', () => {
  const many = (n: number): Float32Array => {
    const rows: [number, number, number, number, number][] = [];
    for (let i = 0; i < n; i++) rows.push([20 + i / 8, 50, 0, 1, (i + 0.5) / n]);
    return records(...rows);
  };

  it('draws about the share asked for, and always the same particles', () => {
    const { r } = drawer();
    const data = many(1000);
    const a = target();
    const drawn = r.draw(a.c2d, data, 1000, params(), 1, IDENTITY, 0.25);
    expect(drawn).toBeGreaterThan(180);
    expect(drawn).toBeLessThan(320);
    expect(r.skipped).toBe(1000 - drawn);
    const b = target();
    r.draw(b.c2d, data, 1000, params(), 1, IDENTITY, 0.25);
    const xs = (t: typeof a) => t.ctx.named('drawImage').map((c) => c.args[5]);
    expect(xs(b)).toEqual(xs(a));
  });

  it('keeps the particles of a smaller share when the share grows', () => {
    const { r } = drawer();
    const data = many(400);
    const few = target();
    const more = target();
    r.draw(few.c2d, data, 400, params(), 1, IDENTITY, 0.2);
    r.draw(more.c2d, data, 400, params(), 1, IDENTITY, 0.6);
    const xs = (t: typeof few) => t.ctx.named('drawImage').map((c) => c.args[5] as number);
    const inMore = new Set(xs(more));
    expect(xs(more).length).toBeGreaterThan(xs(few).length);
    expect(xs(few).every((x) => inMore.has(x))).toBe(true);
    const all = target();
    expect(r.draw(all.c2d, data, 400, params(), 1, IDENTITY, 1)).toBe(400);
    expect(r.skipped).toBe(0);
  });
});

describe('CanvasParticleRenderer — colour', () => {
  it('draws a constant colour from one tinted copy', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    const p = params({ colorFrom: [1, 0.5, 0, 1], colorTo: [1, 0.5, 0, 0] });
    r.draw(c2d, records([10, 10, 0, 1, 0.1], [30, 10, 0.5, 1, 0.2]), 2, p, 1, IDENTITY);
    const sheet = r.tintSheet!;
    expect(r.tintSteps).toBe(1);
    expect(sheet.size).toBe(1);
    expect(sheet.keys[0]).toBe(0xff8000);
    const draws = ctx.named('drawImage');
    expect(draws.every((c) => c.args[0] === sheet.canvas)).toBe(true);
    expect(draws[0]!.args.slice(1, 5)).toEqual([0, 0, 64, 64]);
    // the ramp's own alpha is not baked into the copy
    expect(ctx.named('globalAlpha').map((c) => c.args[0])).toEqual([1, 0.5, 1]);
    expect((sheet.canvas as FakeCanvas).at(32, 32).slice(0, 3)).toEqual([255, 128, 0]);
  });

  it('rounds a ramp to steps and makes a copy only for the steps it meets', () => {
    const { r } = drawer();
    const { ctx, c2d } = target();
    const p = params({ colorFrom: [1, 1, 1, 1], colorTo: [1, 0, 0, 1] });
    const data = records([10, 10, 0, 1, 0.1], [30, 10, 1, 1, 0.2], [50, 10, 0.001, 1, 0.3]);
    r.draw(c2d, data, 3, p, 1, IDENTITY);
    const sheet = r.tintSheet!;
    expect(r.tintSteps).toBe(64);
    expect(sheet.size).toBe(2); // first and last step; the third particle rounds to the first
    const cellsUsed = ctx
      .named('drawImage')
      .map((c) => `${String(c.args[1])},${String(c.args[2])}`);
    expect(cellsUsed[2]).toBe(cellsUsed[0]);
    expect(cellsUsed[1]).not.toBe(cellsUsed[0]);
    expect(new Set([sheet.keys[0], sheet.keys[1]])).toEqual(new Set([0xffffff, 0xff0000]));
  });

  it('keeps one copy per frame and step for an atlas', () => {
    const { r } = drawer(atlas());
    const { c2d } = target();
    const p = params({ colorFrom: [0, 1, 0, 1], colorTo: [0, 1, 0, 1] });
    // start and end of life: columns 0 and 3
    r.draw(c2d, records([10, 10, 0, 1, 0.1], [30, 10, 1, 1, 0.2]), 2, p, 1, IDENTITY);
    const sheet = r.tintSheet!;
    expect(sheet.size).toBe(2);
    expect(new Set([sheet.keys[0], sheet.keys[1]])).toEqual(
      new Set([0x00ff00, 3 * 0x1000000 + 0x00ff00]),
    );
  });

  it('re-plans when the ramp changes and lets the sheet go when it turns white', () => {
    const { r } = drawer();
    const { c2d } = target();
    const one = records([10, 10, 0, 1, 0.1]);
    r.draw(c2d, one, 1, params({ colorFrom: [1, 0, 0, 1], colorTo: [1, 0, 0, 1] }), 1, IDENTITY);
    const sheet = r.tintSheet!;
    expect(sheet.refs).toBe(1);
    r.draw(c2d, one, 1, params({ colorFrom: [0, 0, 1, 1], colorTo: [0, 0, 1, 1] }), 1, IDENTITY);
    expect(r.tintSheet).toBe(sheet); // same image, same layout: same sheet
    expect(sheet.refs).toBe(1);
    expect(sheet.size).toBe(2);
    r.draw(c2d, one, 1, params(), 1, IDENTITY);
    expect(r.tintSheet).toBeNull();
    expect(sheet.refs).toBe(0);
  });

  it('draws another copy, not nothing, when the sheet is full', () => {
    const f = fakeFactory();
    // 8 looping frames, a row per particle, and room for 4 copies of 16 px
    const r = new CanvasParticleRenderer(atlas({ play: 1, pick: 0 }), {
      createCanvas: f.make,
      maxTintPixels: 40 * 40,
    });
    const { ctx, c2d } = target();
    const p = params({ colorFrom: [1, 0, 0, 1], colorTo: [1, 0, 0, 1] });
    const rows: [number, number, number, number, number][] = [];
    for (let i = 0; i < 8; i++)
      rows.push([20 + i * 10, 10, 0.05 + (i % 4) * 0.1, 1, i < 4 ? 0.2 : 0.7]);
    expect(r.draw(c2d, records(...rows), 8, p, 1, IDENTITY)).toBe(8);
    const sheet = r.tintSheet!;
    expect(sheet.maxCapacity).toBe(4);
    expect(sheet.overflowed).toBe(true);
    expect(sheet.size).toBe(4);
    const draws = ctx.named('drawImage');
    expect(draws).toHaveLength(8);
    // the fifth frame onward reuses the last copy that was made
    expect(draws[7]!.args.slice(1, 3)).toEqual(draws[3]!.args.slice(1, 3));
  });

  it('releases its sheet on destroy', () => {
    const { r } = drawer();
    const { c2d } = target();
    r.draw(
      c2d,
      records([10, 10, 0, 1, 0.1]),
      1,
      params({ colorFrom: [1, 0, 0, 1], colorTo: [1, 0, 0, 1] }),
      1,
      IDENTITY,
    );
    const sheet = r.tintSheet!;
    r.destroy();
    expect(sheet.refs).toBe(0);
    expect((sheet.canvas as FakeCanvas).width).toBe(0);
  });
});
