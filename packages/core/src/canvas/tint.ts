/**
 * Tinted sprite copies for the Canvas 2D drawer.
 *
 * Canvas 2D cannot multiply an image by a colour as it draws it, and a
 * particle's colour changes over its life. So the drawer rounds the colour ramp
 * to a few steps and keeps one tinted copy of each atlas frame per step it has
 * actually drawn. All copies of one image live in a single canvas (a "tint
 * sheet"), so every particle of a system is one `drawImage` from one source.
 *
 * The other two ways to tint were measured and lost (Apple M4, headless Chrome,
 * 12,000 additive 8-48 px particles, ms per frame, GPU canvas / CPU throttled
 * 4x / no GPU):
 *
 * - tint sheet (this file): 9.1 / 35.9 / 43.3, the same as untinted sprites
 * - three draws per particle from red, green and blue copies: 26.5 / 107.9 / 125.6
 * - one screen-size layer per colour step: 7.4 / 29.5 / 89.5, and it reorders
 *   particles of different colours, which is wrong for normal blending
 *
 * A copy is made from the frame's pixels (`getImageData`), each multiplied by
 * the tint, which is exactly what the WebGL shader computes. An image the page
 * may not read (another origin without CORS) is tinted with compositing
 * instead: `multiply`, then `destination-in`. That is exact for white sprites
 * and brightens the soft edges of dark ones.
 *
 * Memory is bounded. A sheet starts as small as the system needs and grows by
 * rows up to `maxPixels`. When it is full, the copy that was drawn longest ago
 * is replaced. Copies are at most `maxCell` px on a side: a larger frame is
 * tinted at reduced size and scaled up when drawn.
 */

export type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** The part of a canvas the drawer needs; a DOM canvas or an OffscreenCanvas. */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(type: '2d', options?: { willReadFrequently?: boolean }): Canvas2D | null;
}

export type CanvasFactory = (width: number, height: number) => CanvasLike;

/** A DOM canvas where there is a document, an OffscreenCanvas in a worker. */
export const defaultCanvasFactory: CanvasFactory = (width, height) => {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c as unknown as CanvasLike;
  }
  return new OffscreenCanvas(width, height) as unknown as CanvasLike;
};

/** Defaults of the tint cache. */
export const TINT_DEFAULTS = {
  /** Most colour steps a ramp is rounded to. */
  maxSteps: 64,
  /** Largest colour difference between two neighbouring steps, in 8-bit levels. */
  levelsPerStep: 4,
  /** Longest side of one tinted copy, px. */
  maxCell: 256,
  /** Longest side of a sheet, px. Every phone GPU takes a 2048 px texture. */
  maxSide: 2048,
  /** Most pixels in one sheet: 4 million is 16 MB. */
  maxPixels: 4_000_000,
} as const;

/**
 * How many steps a colour ramp needs so that two neighbours differ by at most
 * `levelsPerStep` levels in any channel. A constant colour needs one.
 */
export function rampSteps(
  from: readonly number[],
  to: readonly number[],
  maxSteps: number = TINT_DEFAULTS.maxSteps,
  levelsPerStep: number = TINT_DEFAULTS.levelsPerStep,
): number {
  let delta = 0;
  for (let i = 0; i < 3; i++)
    delta = Math.max(delta, Math.abs((to[i] ?? 0) - (from[i] ?? 0)) * 255);
  if (delta < 0.5) return 1;
  return Math.max(2, Math.min(maxSteps, Math.ceil(delta / levelsPerStep) + 1));
}

/** One channel of a 0..1 colour as an 8-bit level. */
const level = (v: number): number => {
  const x = Math.round(v * 255);
  return x < 0 ? 0 : x > 255 ? 255 : x;
};

/** The colour of ramp step `k` of `steps`, as 0xRRGGBB. */
export function stepColor(
  from: readonly number[],
  to: readonly number[],
  k: number,
  steps: number,
): number {
  const t = steps > 1 ? k / (steps - 1) : 0;
  const ch = (i: number): number => level((from[i] ?? 0) + ((to[i] ?? 0) - (from[i] ?? 0)) * t);
  return (ch(0) << 16) | (ch(1) << 8) | ch(2);
}

/** Multiply straight-alpha RGBA pixels by a tint (0xRRGGBB). Alpha is copied. */
export function tintPixels(src: Uint8ClampedArray, rgb: number, out: Uint8ClampedArray): void {
  const r = ((rgb >> 16) & 255) / 255;
  const g = ((rgb >> 8) & 255) / 255;
  const b = (rgb & 255) / 255;
  for (let i = 0; i < src.length; i += 4) {
    // a clamped array rounds to the nearest integer on write
    out[i] = src[i]! * r;
    out[i + 1] = src[i + 1]! * g;
    out[i + 2] = src[i + 2]! * b;
    out[i + 3] = src[i + 3]!;
  }
}

export interface TintPlanInput {
  frameW: number;
  frameH: number;
  cols: number;
  rows: number;
  /** atlas playback: 0 stretches the columns over the lifetime */
  play: number;
  /** 1 = every particle shows the same row */
  pick: number;
  /** colour steps the ramp asks for (see `rampSteps`) */
  steps: number;
  maxCell?: number;
  maxSide?: number;
  maxPixels?: number;
}

export interface TintPlan {
  /** size of one tinted copy, px */
  cellW: number;
  cellH: number;
  /** colour steps to round the ramp to; at most `steps` asked for */
  steps: number;
  /** cells per sheet row */
  columns: number;
  /** rows the sheet starts with and may grow to */
  rows: number;
  maxRows: number;
}

/**
 * Size a tint sheet for one system: copy size, colour steps, and how many
 * cells. Colour steps are cut before resolution, down to 8; below that the
 * copies are halved in size instead, down to 32 px.
 */
export function planTint(o: TintPlanInput): TintPlan {
  const maxCell = o.maxCell ?? TINT_DEFAULTS.maxCell;
  const maxSide = o.maxSide ?? TINT_DEFAULTS.maxSide;
  const maxPixels = o.maxPixels ?? TINT_DEFAULTS.maxPixels;
  const rowsUsed = o.pick > 0.5 ? 1 : Math.max(1, o.rows);
  const cols = Math.max(1, o.cols);
  const want = Math.max(1, Math.floor(o.steps));
  /**
   * Copies alive at once. When the columns follow the lifetime, so does the
   * colour, and a frame only ever meets the few steps around its own age. With
   * playback by time, any frame can meet any step.
   */
  const need = (k: number): number => (o.play < 0.5 ? rowsUsed * (cols + k) : rowsUsed * cols * k);

  let scale = Math.min(1, maxCell / Math.max(o.frameW, o.frameH, 1));
  for (;;) {
    const cellW = Math.max(1, Math.round(o.frameW * scale));
    const cellH = Math.max(1, Math.round(o.frameH * scale));
    // one transparent pixel between cells, so a smoothed draw cannot pick up a neighbour
    const pitchW = cellW + 1;
    const pitchH = cellH + 1;
    const side = Math.min(maxSide, Math.floor(Math.sqrt(maxPixels)));
    const fit = Math.max(1, Math.floor(side / pitchW)) * Math.max(1, Math.floor(side / pitchH));
    const room =
      o.play < 0.5 ? Math.floor(fit / rowsUsed) - cols : Math.floor(fit / (rowsUsed * cols));
    const steps = Math.max(1, Math.min(want, room));
    const small = Math.max(cellW, cellH) <= 32;
    if (steps >= Math.min(want, 8) || small) {
      const cells = Math.min(fit, need(steps));
      // The layout depends on the copy size alone, never on the ramp, so two
      // systems on one image get the same sheet whatever their colours are.
      const columns = Math.max(1, Math.floor(side / pitchW));
      const maxRows = Math.max(1, Math.floor(side / pitchH));
      const rows = Math.max(1, Math.min(maxRows, Math.ceil(cells / columns)));
      return { cellW, cellH, steps, columns, rows, maxRows };
    }
    scale /= 2;
  }
}

export interface TintSheetOptions {
  image: CanvasImageSource;
  cols: number;
  frameW: number;
  frameH: number;
  pad: number;
  plan: TintPlan;
  createCanvas?: CanvasFactory;
}

/** A frame index and a tint as one number: the key of a tinted copy. */
const keyOf = (frame: number, rgb: number): number => frame * 0x1000000 + rgb;

export class TintSheet {
  readonly cellW: number;
  readonly cellH: number;
  readonly columns: number;
  /** x and y of each cell in the sheet canvas, by cell index. */
  readonly xs: Int32Array;
  readonly ys: Int32Array;
  /** Key of the copy each cell holds (`frame * 2^24 + rgb`), -1 while free. */
  readonly keys: Float64Array;
  /** The draw each cell was last used in, to find the least recently drawn. */
  readonly stamps: Int32Array;
  /** Advanced by `beginDraw()`. */
  tick = 0;
  /** True after a copy was asked for with every cell in use. Never reset. */
  overflowed = false;
  /** True when the image cannot be read and copies are tinted by compositing. */
  tainted = false;
  /** Systems sharing this sheet. */
  refs = 0;

  private sheet: CanvasLike;
  private ctx: Canvas2D;
  private rows: number;
  private readonly maxRows: number;
  private used = 0;
  private readonly index = new Map<number, number>();
  private readonly o: TintSheetOptions;
  private readonly make: CanvasFactory;
  /** Reads frame pixels. Kept apart from the sheet: reading a canvas moves it off the GPU. */
  private reader: { canvas: CanvasLike; ctx: Canvas2D } | null = null;
  private stage: { canvas: CanvasLike; ctx: Canvas2D } | null = null;
  private readonly pixels = new Map<number, Uint8ClampedArray>();
  private out: ImageData | null = null;
  private onEmpty: (() => void) | undefined;

  constructor(o: TintSheetOptions, onEmpty?: () => void) {
    this.o = o;
    this.onEmpty = onEmpty;
    this.make = o.createCanvas ?? defaultCanvasFactory;
    const p = o.plan;
    this.cellW = p.cellW;
    this.cellH = p.cellH;
    this.columns = p.columns;
    this.rows = p.rows;
    this.maxRows = Math.max(p.rows, p.maxRows);
    const cap = this.columns * this.maxRows;
    this.xs = new Int32Array(cap);
    this.ys = new Int32Array(cap);
    for (let i = 0; i < cap; i++) {
      this.xs[i] = (i % this.columns) * (this.cellW + 1);
      this.ys[i] = Math.floor(i / this.columns) * (this.cellH + 1);
    }
    this.keys = new Float64Array(cap).fill(-1);
    this.stamps = new Int32Array(cap);
    this.sheet = this.make(this.columns * (this.cellW + 1), this.rows * (this.cellH + 1));
    this.ctx = context(this.sheet);
  }

  /** The canvas to draw copies from. It is replaced when the sheet grows. */
  get canvas(): CanvasLike {
    return this.sheet;
  }

  /** Cells the sheet holds now, and at its largest. */
  get capacity(): number {
    return this.columns * this.rows;
  }
  get maxCapacity(): number {
    return this.columns * this.maxRows;
  }
  /** Copies made so far and still held. */
  get size(): number {
    return this.index.size;
  }

  /** Call once per draw of a system, before asking for cells. */
  beginDraw(): number {
    return ++this.tick;
  }

  /**
   * The cell holding `frame` tinted with `rgb`, made now if it is not there.
   * Returns -1 when the sheet is at its largest and every copy in it was drawn
   * in the last draws: the caller draws something else for this particle.
   */
  cell(frame: number, rgb: number): number {
    const key = keyOf(frame, rgb);
    const hit = this.index.get(key);
    if (hit !== undefined) return hit;
    let cell = -1;
    if (this.used < this.capacity) cell = this.used++;
    else if (this.rows < this.maxRows) {
      this.grow();
      cell = this.used++;
    } else cell = this.oldest();
    if (cell < 0) {
      this.overflowed = true;
      return -1;
    }
    const old = this.keys[cell]!;
    if (old >= 0) this.index.delete(old);
    this.keys[cell] = key;
    this.index.set(key, cell);
    this.stamps[cell] = this.tick;
    this.paint(cell, frame, rgb);
    return cell;
  }

  /**
   * The least recently drawn cell, or -1 when all were drawn recently. With
   * several systems on one sheet the tick advances once per system and frame,
   * so "recently" spans two rounds of them.
   */
  private oldest(): number {
    const limit = this.tick - 2 * Math.max(1, this.refs);
    let best = -1;
    let bestStamp = limit;
    const n = this.capacity;
    for (let i = 0; i < n; i++) {
      const s = this.stamps[i]!;
      if (s < bestStamp) {
        bestStamp = s;
        best = i;
      }
    }
    return best;
  }

  /** Double the rows, keeping every copy where it is. */
  private grow(): void {
    const rows = Math.min(this.maxRows, this.rows * 2);
    const next = this.make(this.columns * (this.cellW + 1), rows * (this.cellH + 1));
    const ctx = context(next);
    ctx.drawImage(this.sheet as unknown as CanvasImageSource, 0, 0);
    this.sheet.width = 0; // let go of the old pixels now
    this.sheet = next;
    this.ctx = ctx;
    this.rows = rows;
  }

  /** Where `frame` sits in the source image. */
  private frameRect(frame: number): [number, number] {
    const col = frame % this.o.cols;
    const row = Math.floor(frame / this.o.cols);
    return [col * (this.o.frameW + this.o.pad), row * (this.o.frameH + this.o.pad)];
  }

  /** Straight-alpha pixels of `frame` at copy size, or null when the image is unreadable. */
  private read(frame: number): Uint8ClampedArray | null {
    if (this.tainted) return null;
    const got = this.pixels.get(frame);
    if (got !== undefined) return got;
    if (this.reader === null) {
      const canvas = this.make(this.cellW, this.cellH);
      this.reader = { canvas, ctx: context(canvas, true) };
    }
    const { ctx } = this.reader;
    const [sx, sy] = this.frameRect(frame);
    ctx.clearRect(0, 0, this.cellW, this.cellH);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.o.image, sx, sy, this.o.frameW, this.o.frameH, 0, 0, this.cellW, this.cellH);
    try {
      const data = ctx.getImageData(0, 0, this.cellW, this.cellH).data;
      this.pixels.set(frame, data);
      return data;
    } catch {
      // a cross-origin image without CORS: the canvas is tainted and cannot be read
      this.tainted = true;
      this.reader.canvas.width = 0;
      this.reader = null;
      this.pixels.clear();
      return null;
    }
  }

  private paint(cell: number, frame: number, rgb: number): void {
    const x = this.xs[cell]!;
    const y = this.ys[cell]!;
    const src = this.read(frame);
    if (src !== null) {
      this.out ??= this.ctx.createImageData(this.cellW, this.cellH);
      tintPixels(src, rgb, this.out.data);
      this.ctx.putImageData(this.out, x, y);
      return;
    }
    // unreadable image: tint by compositing on a scratch canvas, then copy in
    if (this.stage === null) {
      const canvas = this.make(this.cellW, this.cellH);
      this.stage = { canvas, ctx: context(canvas) };
    }
    const s = this.stage.ctx;
    const [sx, sy] = this.frameRect(frame);
    const { frameW, frameH, image } = this.o;
    s.globalCompositeOperation = 'copy';
    s.drawImage(image, sx, sy, frameW, frameH, 0, 0, this.cellW, this.cellH);
    s.globalCompositeOperation = 'multiply';
    s.fillStyle = `#${rgb.toString(16).padStart(6, '0')}`;
    s.fillRect(0, 0, this.cellW, this.cellH);
    s.globalCompositeOperation = 'destination-in';
    s.drawImage(image, sx, sy, frameW, frameH, 0, 0, this.cellW, this.cellH);
    this.ctx.clearRect(x, y, this.cellW, this.cellH);
    this.ctx.drawImage(this.stage.canvas as unknown as CanvasImageSource, x, y);
  }

  /** One system stopped using the sheet. The last one frees its canvases. */
  release(): void {
    this.refs -= 1;
    if (this.refs > 0) return;
    this.onEmpty?.();
    this.onEmpty = undefined;
    this.sheet.width = 0;
    if (this.reader) this.reader.canvas.width = 0;
    if (this.stage) this.stage.canvas.width = 0;
    this.reader = null;
    this.stage = null;
    this.pixels.clear();
    this.index.clear();
  }
}

function context(canvas: CanvasLike, read = false): Canvas2D {
  const ctx = canvas.getContext('2d', read ? { willReadFrequently: true } : undefined);
  if (ctx === null)
    throw new Error('Pylinka (Canvas): could not get a 2D context for a tint sheet.');
  return ctx;
}

/** Sheets in use, by image and then by layout, so systems on one image share copies. */
const sheets = new WeakMap<object, Map<string, TintSheet>>();

/**
 * The tint sheet for an image and layout, shared by every system that asks for
 * the same one. Call `release()` on it when done.
 */
export function acquireTintSheet(o: TintSheetOptions): TintSheet {
  const p = o.plan;
  const key = [o.cols, o.frameW, o.frameH, o.pad, p.cellW, p.cellH, p.columns, p.maxRows].join(',');
  const holder = o.image as object;
  let byLayout = sheets.get(holder);
  if (byLayout === undefined) {
    byLayout = new Map();
    sheets.set(holder, byLayout);
  }
  let sheet = byLayout.get(key);
  if (sheet === undefined) {
    const map = byLayout;
    sheet = new TintSheet(o, () => map.delete(key));
    map.set(key, sheet);
  }
  sheet.refs += 1;
  return sheet;
}
