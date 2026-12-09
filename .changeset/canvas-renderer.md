---
'@pylinka/core': minor
---

Pylinka now plays on PixiJS's Canvas renderer (`preference: 'canvas'`, pixi 8.16 or later, and what pixi falls back to when neither WebGPU nor WebGL starts). `createPylinka` picks a fourth backend on its own: the CPU simulation of the WebGL1 backend, drawn into pixi's 2D context with one `drawImage` per particle. The peer range is still `pixi.js ^8`; the canvas renderer is detected at run time, and the render pipe registers for it only where pixi has one.

What plays is what the WebGL1 tier plays: the interpreted node set, textures and atlases, emission masks, sub-emitters, trails, the four blend modes, `f32` and `vec2` knobs. Particles keep their place in the scene, pixi `Graphics` masks clip them and render textures work. Compiled-only nodes do nothing, with the same one warning per system.

Three things differ from the GPU tiers:

- **Colour is rounded.** Canvas 2D cannot multiply a sprite by a colour as it draws it, so a colour ramp is rounded to at most 64 steps and each step draws from a tinted copy of the frame. The copies live in one canvas per image, at most 16 MB, made on first use and reused least-recently-drawn first. Alpha is exact, and white particles need no copies.
- **There is a particle budget.** Cost is per particle, so a canvas renderer draws at most `canvasMaxParticles` particles per frame over all its Pylinka views (new option of `createPylinka`, default 2000). Above it each view draws a stable subset, the new `stats.culledCount` says how many were left out, and one warning names the limit. `Infinity` or `0` turns it off. Measured numbers are in the core README under "Canvas: how many particles".
- **No filters.** Pixi's canvas renderer skips the filters it cannot express.

The canvas backend is a chunk only a canvas host loads (about 19 KB minified and gzipped, most of it the CPU simulation it shares with WebGL1). WebGPU and WebGL2 apps download about 0.2 KB more for the detection. `isCanvasRenderer(renderer)` is exported from `@pylinka/core/pixi`, and `ensureSimBackend('canvas')` loads the backend for hosts that build systems through `getSimBackendFactory` themselves.

`@pylinka/core/gpu` and `@pylinka/core/webgl` do not fall back to Canvas 2D: they need a GPU context and still throw without one. Use pixi's Canvas renderer for that case.
