/**
 * The per-particle maths of the CPU render program (webgl1/shaders.ts
 * `CPU_RENDER_VS`), in TypeScript, for the Canvas 2D drawer.
 *
 * The WebGL1 backend uploads `pos, age, life, seed` per particle and lets the
 * vertex shader derive size, rotation, colour, alpha and the atlas cell. Canvas
 * has no shader, so the drawer calls these instead. They follow the GLSL line
 * by line, with `Math.fround` where the shader's float32 would round, so a
 * particle gets the same size, angle and frame on both backends.
 */
import { EASE_LUT_N } from '../webgl/shaders.js';

const HALF_PI = 1.5707963;
const PI = 3.1415926;
const f32 = Math.fround;

/** GLSL `easeSel`: the preset curves, by index. */
export function easeSel(e: number, t: number): number {
  switch (e) {
    case 1:
      return t * t;
    case 2: {
      const u = 1 - t;
      return 1 - u * u;
    }
    case 3:
      return t * t * t;
    case 4: {
      const u = 1 - t;
      return 1 - u * u * u;
    }
    case 5:
      return 1 - Math.cos(t * HALF_PI);
    case 6:
      return Math.sin(t * HALF_PI);
    case 7:
      return 0.5 - 0.5 * Math.cos(t * PI);
    case 8:
      return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
    default:
      return t;
  }
}

/**
 * GLSL `easeCh`: a preset when `e >= 0`, else channel `ch` of the baked LUT
 * (`EngineParams.easeLut`, channel-major) with linear interpolation.
 */
export function easeCh(e: number, ch: number, t: number, lut: readonly number[]): number {
  if (e >= 0) return easeSel(e, t);
  const last = EASE_LUT_N - 1;
  const f = (t < 0 ? 0 : t > 1 ? 1 : t) * last;
  const i0 = Math.floor(f);
  const i1 = i0 + 1 > last ? last : i0 + 1;
  const base = ch * EASE_LUT_N;
  const a = lut[base + i0] ?? 0;
  const b = lut[base + i1] ?? 0;
  return a + (b - a) * (f - i0);
}

/** GLSL `rHash` from the render shader, rounded like its float32. */
export function rHash(p: number): number {
  p = f32(p * 0.1031);
  p = f32(p - Math.floor(p));
  p = f32(p * f32(p + 33.33));
  p = f32(p * f32(p + p));
  return p - Math.floor(p);
}

/** Atlas grid and playback, as the render shader reads them. */
export interface FrameGrid {
  cols: number;
  rows: number;
  fps: number;
  /** 0 stretch over life, 1 loop at fps, 2 play once at fps then hold */
  play: number;
  /** 0 a row per particle (from its seed), 1 one fixed row */
  pick: number;
  row: number;
}

/** The atlas cell a particle shows, as `row * cols + col`. Same branches as the shader. */
export function frameIndex(g: FrameGrid, seed: number, age: number, tN: number): number {
  let row = g.pick > 0.5 ? g.row : Math.floor(seed * g.rows);
  row = row < 0 ? 0 : row > g.rows - 1 ? g.rows - 1 : row;
  let col: number;
  if (g.play > 1.5) {
    col = Math.floor(age * g.fps);
    col = col < 0 ? 0 : col > g.cols - 1 ? g.cols - 1 : col;
  } else if (g.play > 0.5) {
    const f = Math.floor(age * g.fps);
    // GLSL mod(): the result takes the sign of the divisor
    col = f - g.cols * Math.floor(f / g.cols);
  } else {
    col = Math.floor(tN * g.cols);
    col = col < 0 ? 0 : col > g.cols - 1 ? g.cols - 1 : col;
  }
  return row * g.cols + col;
}
