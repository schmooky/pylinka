/**
 * PylinkaRenderPipe — the custom render pass (docs/SPIKE-RESULTS "S2", §13.8,
 * §13.11). Registered for the WebGL, WebGPU and Canvas renderers; `execute()`
 * runs the per-frame emit/update dispatch and the draw (one instanced draw on
 * the GPU renderers, one `drawImage` per particle on Canvas), using the view's
 * world transform. The GPU work is delegated to the view's SimBackend, which is
 * gated on the M1.0 spike — until one is registered, execute is a no-op.
 *
 * Unlike the Neutrino reference (which batches CPU quads), pylinka does its own
 * instanced draw straight from the sim buffers — no batcher.
 */
import { ExtensionType, Matrix, type InstructionSet, type Renderer, type RenderPipe } from 'pixi.js';
import { isCanvasRenderer } from './backend.js';
import { ParticleView } from './particle-view.js';

/**
 * `ExtensionType.CanvasPipes` exists from pixi 8.16. On an older pixi 8 the
 * member is undefined and the pipe registers for the two GPU renderers only.
 */
const CANVAS_PIPES = (ExtensionType as { CanvasPipes?: ExtensionType }).CanvasPipes;

export class PylinkaRenderPipe implements RenderPipe<ParticleView> {
  public static extension = {
    type: [
      ExtensionType.WebGLPipes,
      ExtensionType.WebGPUPipes,
      ...(CANVAS_PIPES !== undefined ? [CANVAS_PIPES] : []),
    ],
    name: 'pylinka',
  };

  /** Held for the GPU implementation (command encoder / GL context). */
  private readonly renderer: Renderer;
  /** True on pixi's Canvas 2D renderer: the draw takes pixi's canvas transform. */
  private readonly canvas: boolean;
  private readonly matrix = new Matrix();

  constructor(renderer: Renderer) {
    this.renderer = renderer;
    this.canvas = isCanvasRenderer(renderer);
  }

  /** Build phase: enqueue this view as an instruction so execute() runs for it.
   *  A non-batched (direct-draw) renderable MUST break pixi's open batch first —
   *  otherwise batchable siblings on either side merge into one batch that is
   *  emitted AFTER this instruction and paints over the particles, regardless of
   *  true scene order (and across the whole RenderGroup). Mirrors pixi's own
   *  MeshPipe.addRenderable for direct-draw meshes. */
  addRenderable(view: ParticleView, instructionSet: InstructionSet): void {
    this.renderer.renderPipes.batch.break(instructionSet);
    instructionSet.add(view);
  }

  /** Values are uniform-driven, so a reused instruction needs no rebuild. */
  updateRenderable(): void {
    // no-op: uniforms are flushed in execute()
  }

  destroyRenderable(view: ParticleView): void {
    view.sim?.destroy();
  }

  /** Reuse the instruction set across frames (structure is stable per graph hash). */
  validateRenderable(): boolean {
    return false;
  }

  /** Draw phase (InstructionPipe.execute): dispatch + instanced draw. */
  execute(view: ParticleView): void {
    const sim = view.sim;
    if (sim === undefined) return; // GPU backend not registered (M1.0 spike pending)
    void this.renderer; // the backend uses the renderer's encoder/context
    sim.simulate();
    if (!this.canvas) {
      sim.draw(view.worldTransform);
      return;
    }
    // Canvas: the matrix pixi's own canvas pipes draw with, the view's group
    // transform under the global one. It is also right inside a render texture
    // (`generateTexture`, `renderer.render({ target })`), where the global
    // transform carries the offset of the target.
    const global = (
      this.renderer as unknown as {
        globalUniforms?: { globalUniformData?: { worldTransformMatrix?: Matrix } };
      }
    ).globalUniforms?.globalUniformData?.worldTransformMatrix;
    const m = this.matrix;
    if (global !== undefined) m.copyFrom(global).append(view.groupTransform);
    else m.copyFrom(view.groupTransform);
    sim.draw(m);
  }
}
