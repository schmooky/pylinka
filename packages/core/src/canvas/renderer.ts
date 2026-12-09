/**
 * Draws CPU-simulated particles with Canvas 2D: one `drawImage` per particle.
 *
 * It reads the same compact buffer the WebGL1 renderer uploads (CpuSim
 * `drawData`, `CPU_DRAW_FLOATS` per particle: pos.xy, age, life, seed) and the
 * same `EngineParams`, and derives what the WebGL1 vertex shader derives: size,
 * rotation, colour, alpha and the atlas cell (shade.ts). The simulation is not
 * touched, so an effect moves the same way on both.
 *
 * What a 2D context cannot do the way a shader does:
 *
 * - Colour. There is no multiply per draw, so the colour ramp is rounded to at
 *   most 64 steps and each step draws from a tinted copy of the frame (tint.ts).
 *   Alpha is not rounded: it is `globalAlpha`.
 * - Blending. `add` is `lighter`, `screen` and `multiply` are the compositing
 *   modes of the same name. On an opaque backdrop they give what the WebGL
 *   blend functions give.
 * - Cost. Every particle is a call into the browser, where WebGL draws all of
 *   them in one. See the README for particles per frame.
 *
 * The drawer leaves the context's transform changed. It restores
 * `globalAlpha`, `globalCompositeOperation` and `imageSmoothingEnabled`.
 */
import type { AtlasConfig } from '../webgl/engine.js';
import type { EngineParams } from '../webgl/params.js';
import { EASE_CH_ALPHA, EASE_CH_COLOR, EASE_CH_ROT, EASE_CH_SIZE } from '../webgl/shaders.js';
import { CPU_DRAW_FLOATS } from '../webgl1/sim.js';
import { easeCh, frameIndex, rHash, type FrameGrid } from './shade.js';
import {
  acquireTintSheet,
  defaultCanvasFactory,
  planTint,
  rampSteps,
  stepColor,
  type Canvas2D,
  type CanvasFactory,
  type CanvasLike,
  type TintSheet,
} from './tint.js';

/** A 2×3 affine: x' = a·x + c·y + tx, y' = b·x + d·y + ty. */
export interface CanvasMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

/** `EngineParams.blend` as a Canvas 2D compositing mode. */
export const CANVAS_BLEND: Record<EngineParams['blend'], GlobalCompositeOperation> = {
  normal: 'source-over',
  add: 'lighter',
  screen: 'screen',
  multiply: 'multiply',
};

/** Edge of the procedural soft sprite, px. The profile is smooth, so it scales up cleanly. */
const DISC_PX = 64;

const discs = new WeakMap<CanvasFactory, CanvasLike>();

/**
 * The untextured particle: a white disc whose alpha is `1 - smoothstep(0, 1, d)`,
 * the same profile the WebGL fragment shader computes per pixel.
 */
export function softDiscCanvas(make: CanvasFactory = defaultCanvasFactory): CanvasLike {
  const got = discs.get(make);
  if (got !== undefined) return got;
  const canvas = make(DISC_PX, DISC_PX);
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('Pylinka (Canvas): could not get a 2D context.');
  const img = ctx.createImageData(DISC_PX, DISC_PX);
  for (let y = 0; y < DISC_PX; y++) {
    for (let x = 0; x < DISC_PX; x++) {
      const u = (x + 0.5) / DISC_PX - 0.5;
      const v = (y + 0.5) / DISC_PX - 0.5;
      const d = Math.min(1, Math.sqrt(u * u + v * v) * 2);
      const o = (y * DISC_PX + x) * 4;
      img.data[o] = 255;
      img.data[o + 1] = 255;
      img.data[o + 2] = 255;
      img.data[o + 3] = (1 - d * d * (3 - 2 * d)) * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  discs.set(make, canvas);
  return canvas;
}

export interface CanvasParticleRendererOptions {
  /** Makes the tint sheet and scratch canvases. Defaults to DOM canvases. */
  createCanvas?: CanvasFactory;
  /** Most pixels one tint sheet may hold (default 4 million, 16 MB). */
  maxTintPixels?: number;
}

/** An image the 2D context can draw: `ImageData` is the one `TexImageSource` it cannot. */
function drawable(image: TexImageSource, make: CanvasFactory): CanvasImageSource {
  if (typeof ImageData !== 'undefined' && image instanceof ImageData) {
    const c = make(image.width, image.height);
    c.getContext('2d')?.putImageData(image, 0, 0);
    return c as unknown as CanvasImageSource;
  }
  return image as CanvasImageSource;
}

export class CanvasParticleRenderer {
  private readonly image: CanvasImageSource;
  private readonly grid: FrameGrid;
  private readonly frameW: number;
  private readonly frameH: number;
  private readonly pad: number;
  private readonly frames: number;
  /** The soft disc looks the same at any angle, so its rotation is never applied. */
  private readonly symmetric: boolean;
  private readonly make: CanvasFactory;
  private readonly maxTintPixels: number | undefined;

  // Tint state, rebuilt when the colour ramp of the params changes.
  private rampKey = '';
  private steps = 1;
  private readonly stepRgb: number[] = [];
  private sheet: TintSheet | null = null;
  /** Cell of each (frame, step) pair on the sheet, -1 until first drawn. */
  private cells = new Int32Array(0);

  /** Particles drawn by the last draw(). */
  drawn = 0;
  /** Particles the last draw() left out because of `keep`. */
  skipped = 0;

  constructor(atlas?: AtlasConfig, opts: CanvasParticleRendererOptions = {}) {
    this.make = opts.createCanvas ?? defaultCanvasFactory;
    this.maxTintPixels = opts.maxTintPixels;
    this.symmetric = atlas === undefined;
    if (atlas === undefined) {
      this.image = softDiscCanvas(this.make) as unknown as CanvasImageSource;
      this.grid = { cols: 1, rows: 1, fps: 0, play: 0, pick: 1, row: 0 };
      this.frameW = DISC_PX;
      this.frameH = DISC_PX;
      this.pad = 0;
    } else {
      this.image = drawable(atlas.image, this.make);
      this.grid = {
        cols: Math.max(1, atlas.cols),
        rows: Math.max(1, atlas.rows),
        fps: atlas.fps,
        play: atlas.play,
        pick: atlas.pick,
        row: atlas.row,
      };
      this.frameW = atlas.frameW;
      this.frameH = atlas.frameH;
      this.pad = atlas.pad;
    }
    this.frames = this.grid.cols * this.grid.rows;
  }

  /** The tint sheet in use, or null while the system draws untinted. For stats and tests. */
  get tintSheet(): TintSheet | null {
    return this.sheet;
  }

  /** Colour steps the current ramp is rounded to (1 = one colour). */
  get tintSteps(): number {
    return this.steps;
  }

  /** Re-plan the tint when the ramp's two colours changed. */
  private syncRamp(p: EngineParams): void {
    const f = p.colorFrom;
    const t = p.colorTo;
    const key = `${f[0]},${f[1]},${f[2]}|${t[0]},${t[1]},${t[2]}`;
    if (key === this.rampKey) return;
    this.rampKey = key;
    const want = rampSteps(f, t);
    const white = want === 1 && stepColor(f, t, 0, 1) === 0xffffff;
    if (white) {
      // untinted: draw straight from the image, no copies at all
      this.sheet?.release();
      this.sheet = null;
      this.steps = 1;
      return;
    }
    const plan = planTint({
      frameW: this.frameW,
      frameH: this.frameH,
      cols: this.grid.cols,
      rows: this.grid.rows,
      play: this.grid.play,
      pick: this.grid.pick,
      steps: want,
      ...(this.maxTintPixels !== undefined ? { maxPixels: this.maxTintPixels } : {}),
    });
    const next = acquireTintSheet({
      image: this.image,
      cols: this.grid.cols,
      frameW: this.frameW,
      frameH: this.frameH,
      pad: this.pad,
      plan,
      createCanvas: this.make,
    });
    // acquire before release: the same sheet must not be freed in between
    this.sheet?.release();
    this.sheet = next;
    this.steps = plan.steps;
    this.stepRgb.length = 0;
    for (let k = 0; k < plan.steps; k++) this.stepRgb.push(stepColor(f, t, k, plan.steps));
    this.cells = new Int32Array(this.frames * plan.steps).fill(-1);
  }

  /**
   * Draw `count` particles from `data` (CpuSim `drawData`) into `ctx`.
   *
   * `m` maps world px to canvas pixels, the resolution included. `keep` in
   * 0..1 draws that fraction of the particles, always the same ones for the
   * same seeds, which is how a frame budget thins an effect without flicker.
   * Returns how many were drawn.
   */
  draw(
    ctx: Canvas2D,
    data: Float32Array,
    count: number,
    p: EngineParams,
    sizeScale: number,
    m: CanvasMatrix,
    keep = 1,
  ): number {
    this.drawn = 0;
    this.skipped = 0;
    const n = Math.min(count, Math.floor(data.length / CPU_DRAW_FLOATS));
    if (n <= 0) return 0;
    this.syncRamp(p);

    const A = m.a;
    const B = m.b;
    const C = m.c;
    const D = m.d;
    const TX = m.tx;
    const TY = m.ty;
    // longest a unit vector gets under m: bounds the on-screen size for culling
    const reach = Math.sqrt(Math.max(A * A + B * B, C * C + D * D)) * 0.7072;
    const viewW = ctx.canvas.width;
    const viewH = ctx.canvas.height;

    const lut = p.easeLut;
    const sizeFrom = p.sizeFrom * sizeScale;
    const sizeTo = p.sizeTo * sizeScale;
    const sizeMoves = sizeFrom !== sizeTo;
    const cf = p.colorFrom;
    const ct = p.colorTo;
    const sheet = this.sheet;
    const steps = this.steps;
    // the colour ease is needed for the tint step and for the ramp's own alpha
    const colorMoves = (sheet !== null && steps > 1) || cf[3] !== ct[3];
    const alphaMoves = p.alphaFrom !== p.alphaTo;
    const rampMoves = p.rotFrom !== p.rotTo;
    const startMoves = p.rotStart[0] !== p.rotStart[1];
    const spins = p.spin[0] !== 0 || p.spin[1] !== 0;
    const rotates =
      !this.symmetric &&
      (spins || p.rotStart[0] !== 0 || p.rotStart[1] !== 0 || p.rotFrom !== 0 || p.rotTo !== 0);

    const grid = this.grid;
    const oneFrame = this.frames === 1;
    const pitchW = this.frameW + this.pad;
    const pitchH = this.frameH + this.pad;
    const stepRgb = this.stepRgb;
    const cells = this.cells;
    const tick = sheet !== null ? sheet.beginDraw() : 0;
    // a copy drawn for this frame earlier in the draw: stands in when the sheet is full
    let spare = -1;

    const prevAlpha = ctx.globalAlpha;
    const prevOp = ctx.globalCompositeOperation;
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.globalCompositeOperation = CANVAS_BLEND[p.blend] ?? 'source-over';
    ctx.imageSmoothingEnabled = true;
    if (!rotates) ctx.setTransform(A, B, C, D, TX, TY);
    let alphaSet = -1;
    let drawn = 0;
    let skipped = 0;

    for (let i = 0; i < n; i++) {
      const o = i * CPU_DRAW_FLOATS;
      const seed = data[o + 4]!;
      if (keep < 1 && rHash(seed * 17.31 + 2.9) >= keep) {
        skipped++;
        continue;
      }
      const px = data[o]!;
      const py = data[o + 1]!;
      const age = data[o + 2]!;
      const life = data[o + 3]!;
      let tN = age / (life > 1e-4 ? life : 1e-4);
      tN = tN < 0 ? 0 : tN > 1 ? 1 : tN;

      const size = sizeMoves
        ? sizeFrom + (sizeTo - sizeFrom) * easeCh(p.sizeEase, EASE_CH_SIZE, tN, lut)
        : sizeFrom;
      if (size === 0) continue;

      const ec = colorMoves ? easeCh(p.colorEase, EASE_CH_COLOR, tN, lut) : 0;
      let alpha = cf[3] + (ct[3] - cf[3]) * ec;
      alpha *= alphaMoves
        ? p.alphaFrom + (p.alphaTo - p.alphaFrom) * easeCh(p.alphaEase, EASE_CH_ALPHA, tN, lut)
        : p.alphaFrom;
      // under half an 8-bit level: nothing would reach the canvas
      if (!(alpha > 0.002)) continue;
      if (alpha > 1) alpha = 1;

      // canvas pixel of the particle's centre, and a cull against the target
      const dx = A * px + C * py + TX;
      const dy = B * px + D * py + TY;
      const r = (size < 0 ? -size : size) * reach;
      if (dx + r < 0 || dy + r < 0 || dx - r > viewW || dy - r > viewH) continue;

      const frame = oneFrame ? 0 : frameIndex(grid, seed, age, tN);
      let src: CanvasImageSource;
      let sx: number;
      let sy: number;
      let sw: number;
      let sh: number;
      if (sheet === null) {
        src = this.image;
        sx = (frame % grid.cols) * pitchW;
        sy = Math.floor(frame / grid.cols) * pitchH;
        sw = this.frameW;
        sh = this.frameH;
      } else {
        let step = 0;
        if (steps > 1) {
          step = (ec * (steps - 1) + 0.5) | 0;
          step = step < 0 ? 0 : step > steps - 1 ? steps - 1 : step;
        }
        const rgb = stepRgb[step]!;
        const ci = frame * steps + step;
        let cell = cells[ci]!;
        // the sheet may have given the cell to another copy since
        if (cell < 0 || sheet.keys[cell] !== frame * 0x1000000 + rgb) {
          cell = sheet.cell(frame, rgb);
          cells[ci] = cell;
        }
        if (cell < 0) {
          // sheet full of copies in use: draw the last copy of any tint instead
          if (spare < 0) continue;
          cell = spare;
        } else {
          sheet.stamps[cell] = tick;
          spare = cell;
        }
        src = sheet.canvas as unknown as CanvasImageSource;
        sx = sheet.xs[cell]!;
        sy = sheet.ys[cell]!;
        sw = sheet.cellW;
        sh = sheet.cellH;
      }

      if (alpha !== alphaSet) {
        ctx.globalAlpha = alpha;
        alphaSet = alpha;
      }
      const half = size * 0.5;
      if (rotates) {
        let rot = startMoves
          ? p.rotStart[0] + (p.rotStart[1] - p.rotStart[0]) * rHash(seed * 41.17 + 3.7)
          : p.rotStart[0];
        if (spins) rot += (p.spin[0] + (p.spin[1] - p.spin[0]) * rHash(seed * 91.53 + 7.1)) * age;
        rot += rampMoves
          ? p.rotFrom + (p.rotTo - p.rotFrom) * easeCh(p.rotEase, EASE_CH_ROT, tN, lut)
          : p.rotFrom;
        const rc = Math.cos(rot);
        const rs = Math.sin(rot);
        ctx.setTransform(
          A * rc + C * rs,
          B * rc + D * rs,
          C * rc - A * rs,
          D * rc - B * rs,
          dx,
          dy,
        );
        ctx.drawImage(src, sx, sy, sw, sh, -half, -half, size, size);
      } else {
        ctx.drawImage(src, sx, sy, sw, sh, px - half, py - half, size, size);
      }
      drawn++;
    }

    ctx.globalAlpha = prevAlpha;
    ctx.globalCompositeOperation = prevOp;
    ctx.imageSmoothingEnabled = prevSmooth;
    this.drawn = drawn;
    this.skipped = skipped;
    return drawn;
  }

  destroy(): void {
    this.sheet?.release();
    this.sheet = null;
    this.rampKey = '';
  }
}
