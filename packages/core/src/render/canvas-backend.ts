/**
 * The Canvas SimBackend: the CPU simulation (webgl1/sim.ts) drawn with Canvas
 * 2D into pixi's canvas context, for a pixi `CanvasRenderer`
 * (`preference: 'canvas'`, or a device where neither WebGPU nor WebGL starts).
 *
 * It shares everything but the draw with the WebGL1 backend (cpu-backend.ts):
 * the same nodes run, the same nodes are skipped. The draw is one `drawImage`
 * per particle (canvas/renderer.ts) where WebGL1 has one instanced call, so the
 * particle count is what a frame costs. A budget per renderer keeps that
 * bounded: see `CANVAS_DEFAULT_MAX_PARTICLES`.
 *
 * Kept out of backends.ts so that only a canvas host loads it:
 * `ensureSimBackend('canvas')` imports this module.
 */
import { CanvasParticleRenderer, type CanvasMatrix } from '../canvas/renderer.js';
import type { Canvas2D } from '../canvas/tint.js';
import { atlasConfig, CpuSimBackend, warnOnce } from './cpu-backend.js';
import type { Affine, SimBackendDeps } from './sim.js';

/**
 * Particles a canvas renderer draws per frame before it starts to leave some
 * out, summed over every Pylinka view on that renderer.
 *
 * Measured with small soft sprites (apps/site `bench:canvas`, Apple M4, Chrome
 * 158, 640x400): 2000 particles cost about 1.5 ms a frame on the desktop,
 * 5 ms with the CPU throttled 4x (a mid-range phone), and 10 ms with the CPU
 * throttled and no GPU behind the canvas. So the default leaves a phone most of
 * its frame, and no recipe on the site reaches it alone (the largest holds
 * about 1600). Large sprites without a GPU cost by the pixel and need a lower
 * limit: see the README. `CreateOptions.canvasMaxParticles` changes it.
 */
export const CANVAS_DEFAULT_MAX_PARTICLES = 2000;

/** The part of pixi's CanvasRenderer this backend reads. */
interface CanvasHost {
  canvasContext?: {
    activeContext?: Canvas2D | null;
    activeResolution?: number;
  };
}

/** A view counts toward the budget while it was drawn this recently, ms. */
const ACTIVE_MS = 250;

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One frame budget per renderer. Every canvas backend on the renderer is a
 * member; the particles they have alive, summed, decide what share each draws.
 */
class CanvasBudget {
  limit = CANVAS_DEFAULT_MAX_PARTICLES;
  readonly members = new Set<CanvasSimBackend>();

  /** The share of its particles a backend should draw now, 0..1. */
  keep(t: number): number {
    if (!(this.limit > 0) || this.limit === Infinity) return 1;
    let total = 0;
    for (const m of this.members) if (t - m.lastDraw < ACTIVE_MS) total += m.sim.drawCount;
    return total > this.limit ? this.limit / total : 1;
  }
}

const budgets = new WeakMap<object, CanvasBudget>();

function budgetOf(renderer: object): CanvasBudget {
  let b = budgets.get(renderer);
  if (b === undefined) {
    b = new CanvasBudget();
    budgets.set(renderer, b);
  }
  return b;
}

export class CanvasSimBackend extends CpuSimBackend {
  private readonly drawer: CanvasParticleRenderer;
  private readonly budget: CanvasBudget;
  private readonly m: CanvasMatrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  /** When this backend last drew, for the budget. */
  lastDraw = -Infinity;

  constructor(deps: SimBackendDeps) {
    super(deps, 'Canvas');
    this.drawer = new CanvasParticleRenderer(atlasConfig(deps));
    this.budget = budgetOf(deps.renderer as object);
    // the option belongs to the renderer: the last value given is the one in force
    if (deps.canvasMaxParticles !== undefined) this.budget.limit = deps.canvasMaxParticles;
    this.budget.members.add(this);
    this._stats.culledCount = 0;
  }

  /**
   * `transform` maps the view's particles to the render target in CSS px: on
   * canvas the pipe hands over pixi's group transform under the global one, the
   * matrix pixi's own canvas pipes draw with.
   */
  draw(transform: Affine): void {
    const alive = this.sim.drawCount;
    this._stats.aliveCount = alive;
    const cs = (this.renderer as unknown as CanvasHost).canvasContext;
    const ctx = cs?.activeContext;
    if (ctx === undefined || ctx === null) return;
    const t = now();
    this.lastDraw = t;
    if (alive === 0) {
      this._stats.culledCount = 0;
      return;
    }
    const res = cs?.activeResolution || 1;
    const m = this.m;
    m.a = transform.a * res;
    m.b = transform.b * res;
    m.c = transform.c * res;
    m.d = transform.d * res;
    m.tx = transform.tx * res;
    m.ty = transform.ty * res;
    const keep = this.budget.keep(t);
    this.drawer.draw(ctx, this.sim.drawData, alive, this.params, 1, m, keep);
    this._stats.culledCount = this.drawer.skipped;
    if (keep < 1) {
      warnOnce(
        'canvas-budget',
        `Pylinka (Canvas): more than ${this.budget.limit} particles are alive on this renderer, so some are ` +
          'not drawn (stats.culledCount). Lower the emission for canvas, or raise canvasMaxParticles.',
      );
    }
    if (this.drawer.tintSheet?.overflowed === true) {
      warnOnce(
        `canvas-tint:${this.system.id}`,
        `Pylinka (Canvas): system '${this.system.name}' needs more tinted sprite copies than fit in 16 MB. ` +
          'Some particles draw in a neighbouring colour. Use a smaller texture or fewer atlas frames.',
      );
    }
  }

  destroy(): void {
    this.budget.members.delete(this);
    this.drawer.destroy();
  }
}
