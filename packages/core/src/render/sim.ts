/**
 * The GPU simulation boundary (REQUIREMENTS.md §7, §11.5, §13). This is the
 * seam between the pixi-facing render integration and the GPU backends. Both
 * compiled backends implement it (see backends.ts): 'webgpu' runs the §13
 * compute kernels on the host renderer's device; 'webgl2' runs the compiled
 * transform-feedback step in the host's GL context.
 *
 * Per-frame split: `prepare(dt)` runs on the app tick (CPU scheduling +
 * uniform staging, §13.11 steps 1–4); `simulate()` + `draw()` run inside the
 * pixi render pass via PylinkaRenderPipe.execute (§13.11 step 5). simulate()
 * is a no-op unless a prepare() is pending, so extra renders never
 * double-integrate.
 */
import type { ParamDef, PylinkaProject, System } from '@pylinka/graph';
import type { KnobStore } from '../knobs.js';
import type { CompiledAtlasOptions } from '../compiled/sprite.js';
import type { MaskTable } from '../compiled/mask.js';

/**
 * Which simulation runs a system. 'webgpu' and 'webgl2' run the compiled graph
 * on the GPU. 'webgl1' and 'canvas' simulate on the CPU from the interpreted
 * node patterns (webgl/support.ts lists them); 'webgl1' draws with a WebGL1
 * program, 'canvas' with Canvas 2D `drawImage` into pixi's CanvasRenderer.
 */
export type SimBackendKind = 'webgpu' | 'webgl2' | 'webgl1' | 'canvas';

/** A 2×3 affine (pixi worldTransform: a, b, c, d, tx, ty). */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export interface SimStats {
  aliveCount: number;
  overflowCount: number;
  gpuMs: number | null;
  /**
   * Canvas only: particles alive but left out of the last frame because the
   * renderer was over its particle budget (`CreateOptions.canvasMaxParticles`).
   * 0 while under budget; undefined on the other backends, which draw all.
   */
  culledCount?: number;
}

/**
 * Per-system GPU simulation, owned by a ParticleView. All methods run inside
 * the host renderer's frame. Steady-state methods allocate nothing (§7.4).
 */
export interface SimBackend {
  /** Advance the CPU scheduler and stage uniforms for this frame. */
  prepare(dtSeconds: number): void;
  /** Move where new particles are born (view-local px). */
  setEmitter(x: number, y: number): void;
  /** Queue extra spawns for the next frame. */
  spawnBurst(count: number): void;
  /** Emit + update GPU work for the pending prepare (§13.11 step 5). */
  simulate(): void;
  /**
   * Draw into the host's open pass with the view's transform: one instanced
   * draw on the GPU backends, one `drawImage` per particle on canvas.
   */
  draw(worldTransform: Affine): void;
  /**
   * Re-read an edited project (§7.5): value edits are zero-recompile; a graph
   * hash change swaps pipelines + resets the pool. False = needs re-create.
   */
  apply(project: PylinkaProject): boolean;
  /** Reset the pool + scheduler. */
  restart(): void;
  readonly stats: SimStats;
  destroy(): void;
}

/** Everything a backend factory needs to build a SimBackend for one system. */
export interface SimBackendDeps {
  backend: SimBackendKind;
  /**
   * 'webgpu' → GPUDevice; 'webgl2' → WebGL2RenderingContext; 'webgl1' →
   * WebGLRenderingContext; 'canvas' → pixi's CanvasContextSystem. Opaque here.
   */
  device: unknown;
  /** The host pixi Renderer — draw() records into its pass / restores state. */
  renderer: unknown;
  system: System;
  params: ParamDef[];
  /** Project-wide knob store shared across systems (KnobBus fan-out). */
  knobs: KnobStore;
  seed?: number;
  /** resolved texture/atlas for this system (single sprite or animated sheet);
   *  the backend resolves it to sprite + anim. Absent → the soft-disc sprite. */
  atlas?: CompiledAtlasOptions;
  /** rasterised emission mask: opaque texels of a painted image become spawn
   *  positions, replacing the graph's analytic shape. Absent → the shape. */
  mask?: MaskTable;
  /**
   * The SimBackend of this system's sub-emitter PARENT: this system's
   * particles are born from that one's, at the event its `output.deathBurst`
   * names. The backends read each other's GPU buffers directly, so a parent
   * must be built — and stepped — before its children.
   */
  subParent?: SimBackend;
  /**
   * Read `stats.aliveCount` / `overflowCount` back from the GPU (default true).
   * WebGL2 has no async readback, so this is a synchronous `getBufferSubData`
   * that stalls the pipeline every 30 frames; WebGPU uses an async map. Set it
   * false in production: the stats then stay at 0. The WebGL1 and Canvas CPU
   * backends count for free and ignore this.
   */
  stats?: boolean;
  /**
   * Canvas only: particles the renderer draws per frame, over all Pylinka
   * views on it, before some are left out. See `CreateOptions.canvasMaxParticles`.
   */
  canvasMaxParticles?: number;
}

export type SimBackendFactory = (deps: SimBackendDeps) => SimBackend;

const factories = new Map<SimBackendKind, SimBackendFactory>();

/** Register a GPU backend factory (the built-ins self-register on import). */
export function registerSimBackend(kind: SimBackendKind, factory: SimBackendFactory): void {
  factories.set(kind, factory);
}

export function getSimBackendFactory(kind: SimBackendKind): SimBackendFactory | undefined {
  return factories.get(kind);
}
