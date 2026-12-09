/**
 * The WebGL1 SimBackend: CPU simulation (webgl1/sim.ts) plus one instanced
 * WebGL1 draw in pixi's GL context. Kept out of backends.ts so that only a
 * WebGL1 host loads it: `ensureSimBackend('webgl1')` imports this module. The
 * simulation half is shared with the Canvas backend (cpu-backend.ts).
 */
import { CpuRenderer, NoInstancingError } from '../webgl1/renderer.js';
import { glScaleOffset, resyncPixiGl } from './backends.js';
import { atlasConfig, CpuSimBackend, warnOnce } from './cpu-backend.js';
import type { Affine, SimBackendDeps } from './sim.js';

export class WebGL1SimBackend extends CpuSimBackend {
  /** null when the context cannot instance (no ANGLE_instanced_arrays): the effect simulates but draws nothing. */
  private readonly draw1: CpuRenderer | null;
  private readonly gl: WebGLRenderingContext;
  private needsRebuild = false;
  private readonly canvas: HTMLCanvasElement | OffscreenCanvas | undefined;
  private readonly onRestored = (): void => {
    // pixi restores its own objects on this event; ours are rebuilt lazily in
    // draw(), inside pixi's pass, where a resync follows
    this.needsRebuild = true;
  };

  constructor(deps: SimBackendDeps) {
    super(deps, 'WebGL1');
    this.gl = deps.device as WebGLRenderingContext;
    this.draw1 = this.makeRenderer(deps);
    // creating GL objects moved pixi's VAO, element-buffer and texture-unit
    // bindings behind its back: drop its caches before it draws again
    resyncPixiGl(this.renderer);
    this.canvas = (this.gl as { canvas?: HTMLCanvasElement | OffscreenCanvas }).canvas;
    this.canvas?.addEventListener?.('webglcontextrestored', this.onRestored as EventListener);
  }

  private makeRenderer(deps: SimBackendDeps): CpuRenderer | null {
    try {
      return new CpuRenderer(this.gl, this.sim.capacity, atlasConfig(deps));
    } catch (e) {
      if (!(e instanceof NoInstancingError)) throw e;
      warnOnce('instancing', `${e.message} Pylinka effects will not draw on this device.`);
      return null;
    }
  }

  draw(worldTransform: Affine): void {
    this._stats.aliveCount = this.sim.drawCount;
    const r = this.draw1;
    if (r === null || this.gl.isContextLost()) return;
    if (this.needsRebuild) {
      // the restored context has none of the old objects; the particle state
      // lives on the CPU, so the effect carries on where it was
      this.needsRebuild = false;
      r.createResources();
    }
    const [sx, sy, ox, oy] = glScaleOffset(this.renderer, worldTransform);
    r.draw(this.sim.drawData, this.sim.drawCount, this.params, 1, sx, sy, ox, oy);
    resyncPixiGl(this.renderer);
  }

  destroy(): void {
    this.canvas?.removeEventListener?.('webglcontextrestored', this.onRestored as EventListener);
    this.draw1?.destroy();
  }
}
