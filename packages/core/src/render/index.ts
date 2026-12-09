/**
 * @pylinka/core/pixi — pixi v8 render-graph integration (REQUIREMENTS.md §11.5,
 * docs/SPIKE-RESULTS "S2"). Depends on pixi.js (peer). Import from
 * '@pylinka/core/pixi'; the base '@pylinka/core' entry stays pixi-free.
 *
 * ```ts
 * import { registerPylinka, createPylinka } from '@pylinka/core/pixi';
 * registerPylinka();                       // once, before app init
 * const app = new Application();
 * await app.init({ ... });                 // WebGPU, WebGL or Canvas — backend follows
 * const fx = await createPylinka(project, { renderer: app.renderer });
 * app.stage.addChild(fx.systems['sparks'].view);
 * app.ticker.add((t) => fx.update(t.deltaMS / 1000));
 * fx.params.set('windPower', 40);          // live, zero recompile
 * ```
 */
export { ParticleView } from './particle-view.js';
export { PylinkaRenderPipe } from './pipe.js';
export { PylinkaApplicationPlugin } from './plugin.js';
export { registerPylinka, unregisterPylinka } from './register.js';
export { resolveBackend, isCanvasRenderer, type ResolvedBackend } from './backend.js';
export { ensureSimBackend, registerCompiledBackends } from './backends.js';
export {
  createPylinka,
  createParticleSystem,
  resolveAssetUrl,
  type CreateOptions,
  type ParticleSystemView,
  type PylinkaRuntime,
} from './runtime.js';
export {
  resolveTexture,
  loadImage,
  toTexImageSource,
  type TextureInput,
  type TextureImage,
} from './texture.js';
// the mask options CreateOptions takes, so a caller can name the type
export type { CompiledMaskOptions, MaskTable } from '../compiled/mask.js';
export {
  registerSimBackend,
  getSimBackendFactory,
  type Affine,
  type SimBackend,
  type SimBackendDeps,
  type SimBackendFactory,
  type SimBackendKind,
  type SimStats,
} from './sim.js';
