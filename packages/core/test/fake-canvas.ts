/**
 * A Canvas 2D stand-in for the canvas tests: it records every call and state
 * change in order, and keeps real pixels for the few operations the tint cache
 * needs (`putImageData`, `getImageData`, and an unscaled or nearest-neighbour
 * `drawImage` from another fake canvas). Compositing modes are recorded, not
 * computed.
 */
import type { Canvas2D, CanvasFactory, CanvasLike } from '../src/canvas/tint.js';

export interface Call {
  name: string;
  args: unknown[];
}

/** An image the page may draw but not read, like a cross-origin one without CORS. */
export class TaintedImage {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
}

export class FakeContext {
  readonly calls: Call[] = [];
  imageSmoothingQuality = 'low';
  fillStyle = '#000000';
  private alpha = 1;
  private op = 'source-over';
  private smooth = true;

  constructor(readonly canvas: FakeCanvas) {}

  private rec(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }

  get globalAlpha(): number {
    return this.alpha;
  }
  set globalAlpha(v: number) {
    this.alpha = v;
    this.rec('globalAlpha', v);
  }
  get globalCompositeOperation(): string {
    return this.op;
  }
  set globalCompositeOperation(v: string) {
    this.op = v;
    this.rec('globalCompositeOperation', v);
  }
  get imageSmoothingEnabled(): boolean {
    return this.smooth;
  }
  set imageSmoothingEnabled(v: boolean) {
    this.smooth = v;
    this.rec('imageSmoothingEnabled', v);
  }

  setTransform(...m: number[]): void {
    this.rec('setTransform', ...m);
  }
  save(): void {
    this.rec('save');
  }
  restore(): void {
    this.rec('restore');
  }
  fillRect(...r: number[]): void {
    this.rec('fillRect', ...r);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.rec('clearRect', x, y, w, h);
    const c = this.canvas;
    for (let j = Math.max(0, y); j < Math.min(c.height, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(c.width, x + w); i++) {
        c.data.fill(0, (j * c.width + i) * 4, (j * c.width + i) * 4 + 4);
      }
    }
  }

  createImageData(w: number, h: number): ImageData {
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) } as ImageData;
  }

  getImageData(x: number, y: number, w: number, h: number): ImageData {
    if (this.canvas.tainted) throw new Error('SecurityError: the canvas has been tainted');
    const out = this.createImageData(w, h);
    const c = this.canvas;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const s = ((y + j) * c.width + x + i) * 4;
        out.data.set(c.data.subarray(s, s + 4), (j * w + i) * 4);
      }
    }
    return out;
  }

  putImageData(img: ImageData, x: number, y: number): void {
    this.rec('putImageData', img, x, y);
    const c = this.canvas;
    for (let j = 0; j < img.height; j++) {
      for (let i = 0; i < img.width; i++) {
        const s = (j * img.width + i) * 4;
        c.data.set(img.data.subarray(s, s + 4), ((y + j) * c.width + x + i) * 4);
      }
    }
  }

  /** Copies pixels (nearest neighbour, replacing) from a fake canvas; records any source. */
  drawImage(src: unknown, ...a: number[]): void {
    this.rec('drawImage', src, ...a);
    if (src instanceof TaintedImage) {
      this.canvas.tainted = true;
      return;
    }
    if (!(src instanceof FakeCanvas)) return;
    if (src.tainted) this.canvas.tainted = true;
    // drawImage(src, dx, dy) | (src, dx, dy, dw, dh) | (src, sx, sy, sw, sh, dx, dy, dw, dh)
    const full = a.length === 8;
    const sx = full ? a[0]! : 0;
    const sy = full ? a[1]! : 0;
    const sw = full ? a[2]! : src.width;
    const sh = full ? a[3]! : src.height;
    const dx = full ? a[4]! : a[0]!;
    const dy = full ? a[5]! : a[1]!;
    const dw = full ? a[6]! : (a[2] ?? src.width);
    const dh = full ? a[7]! : (a[3] ?? src.height);
    const c = this.canvas;
    for (let j = 0; j < dh; j++) {
      for (let i = 0; i < dw; i++) {
        const tx = Math.floor(dx + i);
        const ty = Math.floor(dy + j);
        if (tx < 0 || ty < 0 || tx >= c.width || ty >= c.height) continue;
        const px = Math.min(src.width - 1, Math.floor(sx + ((i + 0.5) * sw) / dw));
        const py = Math.min(src.height - 1, Math.floor(sy + ((j + 0.5) * sh) / dh));
        const s = (py * src.width + px) * 4;
        c.data.set(src.data.subarray(s, s + 4), (ty * c.width + tx) * 4);
      }
    }
  }

  /** The calls with this name, in order. */
  named(name: string): Call[] {
    return this.calls.filter((c) => c.name === name);
  }
}

export class FakeCanvas implements CanvasLike {
  data: Uint8ClampedArray;
  tainted = false;
  readonly ctx: FakeContext;
  private w: number;
  private h: number;

  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    this.ctx = new FakeContext(this);
  }

  get width(): number {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    this.data = new Uint8ClampedArray(this.w * this.h * 4);
  }
  get height(): number {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
    this.data = new Uint8ClampedArray(this.w * this.h * 4);
  }

  getContext(): Canvas2D {
    return this.ctx as unknown as Canvas2D;
  }

  /** Fill a rectangle with one RGBA colour. */
  fill(x: number, y: number, w: number, h: number, rgba: [number, number, number, number]): this {
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) this.data.set(rgba, (j * this.w + i) * 4);
    }
    return this;
  }

  /** The RGBA of one pixel. */
  at(x: number, y: number): number[] {
    const o = (y * this.w + x) * 4;
    return Array.from(this.data.subarray(o, o + 4));
  }
}

/** A factory that makes fake canvases and remembers them, newest last. */
export function fakeFactory(): { make: CanvasFactory; made: FakeCanvas[] } {
  const made: FakeCanvas[] = [];
  return {
    made,
    make: (w, h) => {
      const c = new FakeCanvas(w, h);
      made.push(c);
      return c;
    },
  };
}
