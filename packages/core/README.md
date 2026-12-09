# @pylinka/core

The runtime of [Pylinka](https://pylinka.schmooky.dev), a GPU-driven node-based particle system for
PixiJS, built for slot games running on phones.

Design an effect in the [node editor](https://pylinka.schmooky.dev/editor), or start from one of the
69 recipes, export the project JSON, and play it back in your game:

```ts
import { createCompiledParticles } from '@pylinka/core/gpu';

const fx = await createCompiledParticles(canvas, project); // WebGPU compute, else WebGL2
fx.setEmitter(x, y);
app.ticker.add(() => fx.update(1 / 60)); // or your own rAF loop
fx.setKnob('windPower', 40); // live uniform, no recompile
fx.setKnob('cursor', pointerX, pointerY); // vec2 knobs take a second component
```

To run it inside a **pixi.js v8** stage instead, the backend follows the host renderer. A WebGPU
renderer shares its device, a WebGL renderer shares its GL context, and the particles interleave
with the rest of your scene. On a device where pixi falls back to WebGL1 or to its Canvas renderer
the effect still plays, with limits: see [WebGL1](#webgl1) and [Canvas](#canvas).

```ts
import { registerPylinka, createPylinka } from '@pylinka/core/pixi';

registerPylinka();
const app = new Application();
await app.init({ preference: 'webgpu' });
const fx = await createPylinka(project, { renderer: app.renderer });
app.stage.addChild(fx.systems['sparks'].view);
app.ticker.add((t) => fx.update(t.deltaMS / 1000));
```

## Entry points

`@pylinka/core/gpu` gives you `createCompiledParticles`, which runs your graph as generated GPU code
on the best backend available (`'auto'`, `'webgpu'` or `'webgl2'`). Start here.

`@pylinka/core/webgpu` and `@pylinka/core/webgl2` are those two backends on their own, if you want
to pin one. The first dispatches compute kernels, the second runs a fused transform-feedback step
shader.

`@pylinka/core/pixi` is the scene integration: `createPylinka`, the render pipe, `follow()`. Pixi is
an optional peer dependency.

`@pylinka/core/webgl` is the interpreted engine. It carries the editor extras that the compiled
backends do not have yet: textured atlas sequences, emission masks, sub-emitters and spline
trajectories.

The base `@pylinka/core` entry holds the CPU scheduler, the knob bus and the timing helpers that
every backend shares.

## WebGL1

WebGL1 has no transform feedback, so neither WebGL backend can simulate there. When pixi runs
WebGL1 (`preferWebGLVersion: 1`, or a device without WebGL2), `createPylinka` uses a third backend
on its own: the simulation runs on the CPU and the particles are drawn with one instanced WebGL1
draw in pixi's context, so masks, filters and z-order still work. `createParticles` from
`@pylinka/core/webgl` falls back the same way, and `simulation: 'cpu'` forces it on any context so
you can see what a WebGL1 device will show.

The CPU path reads the interpreted node set (`INTERPRETED_KINDS` in `@pylinka/core/webgl`). Nodes
that only the compiled backends implement do nothing there, and `createPylinka` prints one
`console.warn` per system that uses them. Its cost is CPU time per particle; it draws only the
particles that are alive.

### WebGL1: downsides and caveats

- **Fewer nodes.** Compiled-only nodes are skipped (with a warning). Check an effect on WebGL1 with
  `simulation: 'cpu'` before shipping it to devices that may run it.
- **CPU cost.** Every particle is stepped in JavaScript on the main thread. As a rough guide, on a
  desktop CPU 10k particles with no forces step in about 0.15 ms per frame. Turbulence, point
  fields and colliders raise that to about 2 ms. A low-end phone is several times slower. Keep
  pools in the low thousands, and treat turbulence as the expensive node.
- **Not bit-identical to the GPU.** The CPU runs the same formulas in float64, and the GPU runs
  them in float32. An effect looks the same, but no single particle lands in exactly the same place.
- **Seeds.** Under `createPylinka`, each view draws its own random particles. Pass `seed` for a
  repeatable result. Standalone `createParticles` takes no seed and uses the GPU's unseeded hashes,
  so two effects that start on the same frame match.
- **Knobs.** Only `f32` and `vec2` knobs reach the CPU simulation. Other knob types print a warning
  and have no effect.
- **Stats.** `stats.aliveCount` is exact and free. `overflowCount` is always 0, and `gpuMs` is
  `null`.
- **Context loss.** Particle state lives on the CPU, so it survives a lost context, both under pixi
  and standalone. Only the GL objects are rebuilt.
- **Bundle size.** Under `@pylinka/core/pixi`, the WebGL1 backend is loaded on demand: about 17 KB
  minified and gzipped, counting the CPU simulation chunk it shares with the Canvas backend.
  `createPylinka` loads it only when pixi runs WebGL1, so WebGPU and WebGL2 apps never fetch it. Standalone `@pylinka/core/webgl` has a synchronous `createParticles`, so the CPU path
  ships inside that entry, which costs about 4.9 KB gzipped more. A custom pipeline that calls
  `getSimBackendFactory('webgl1')` itself should `await ensureSimBackend('webgl1')` first.
- **Instancing required.** WebGL1 needs `ANGLE_instanced_arrays`, which every WebGL1 browser in use
  exposes. Without it, an effect under `createPylinka` warns once and simulates but draws nothing.
  Standalone `createParticles` throws.
- **Sub-emitters.** A child fires only on parent steps it has not seen yet. While its parent is
  hidden, a visible child stops emitting instead of repeating the last event. The GPU backends do
  not have this guard yet.

## Canvas

PixiJS 8.16 brought back a Canvas 2D renderer: `preference: 'canvas'`, and what
`autoDetectRenderer` ends on when neither WebGPU nor WebGL starts. `createPylinka` plays there too,
with a fourth backend it picks on its own. The simulation is the CPU one of the WebGL1 backend,
unchanged. The draw is one `drawImage` per particle into pixi's 2D context, in scene order, so the
particles still sit between your other layers and pixi's `Graphics` masks still clip them.

It is the last tier. It is there so an effect does not vanish on a phone whose GPU the browser
refuses, not to carry a big effect. Nothing to set up: the peer range stays `pixi.js ^8`, the
renderer is detected when the effect is created, and the canvas code is a chunk that only a canvas
host downloads.

```ts
const app = new Application();
await app.init({ preference: 'canvas' }); // or let pixi fall back to it
const fx = await createPylinka(project, { renderer: app.renderer, canvasMaxParticles: 2000 });
```

### Canvas: what works, what degrades, what is off

| | Canvas |
| --- | --- |
| The interpreted node set (`INTERPRETED_KINDS`): forces, fields, turbulence, colliders, ramps and eases, spin | works, same simulation as WebGL1 |
| Soft sprite, textures, atlases (`once`, `loop`, `hold`, a row per particle) | works |
| Emission masks, sub-emitters (death and birth bursts), trails | works |
| Blend modes `add`, `screen`, `multiply`, `normal` | works on an opaque backdrop (`lighter`, `screen`, `multiply`, `source-over`) |
| `f32` and `vec2` knobs, `apply()`, `follow()`, `spawnBurst`, `restart`, `seed`, `fixedStep` | works |
| Scene order, pixi `Graphics` masks, render textures, `resolution` | works |
| `stats.aliveCount` | works, exact and free; `overflowCount` is 0, `gpuMs` is `null` |
| Colour over life | degrades: rounded to at most 64 steps, 4 levels of 255 apart or less. Alpha is not rounded |
| Large effects | degrades: above the particle budget some particles are not drawn (`stats.culledCount`) |
| Frames larger than 256 px with a colour | degrades: tinted at 256 px and scaled up |
| A texture from another origin without CORS, with a colour | degrades: tinted by compositing, which brightens the soft edges of dark sprites |
| Blend modes on a transparent canvas | degrades: `add`, `screen` and `multiply` differ from WebGL where the backdrop is transparent |
| Compiled-only nodes | off: they do nothing, and one `console.warn` per system names them |
| Other knob types | off, with a warning |
| Pixi filters over the view | off: pixi's canvas renderer skips the filters it cannot express in Canvas 2D (`BlurFilter` among them) and says so itself |
| Container alpha and tint on the view | off, as on every backend |
| `@pylinka/revoltfx` effects | off: their graphs need the compiled backends |
| Standalone `@pylinka/core/gpu` and `@pylinka/core/webgl` | off: they need a GPU context and throw without one. Use pixi's Canvas renderer |

### Canvas: how many particles

Every particle is a call into the browser, where WebGL draws them all in one. Particles held at
60 fps with nothing else in the frame, 640 x 400 px stage, Apple M4, Chrome 158
(`pnpm --filter @pylinka/site bench:canvas`):

| Particles at 60 fps | small soft sprites, additive, colour ramp (`coin-spark-trail`) | large tinted smoke texture (`soft-smoke`) | atlas coins, most of them falling off screen (`coin-shower`) |
| --- | ---: | ---: | ---: |
| **Canvas**, desktop | 22,000 | 16,000 | 57,000 |
| **Canvas**, CPU throttled 4x | 6,100 | 6,000 | 15,000 |
| **Canvas**, no GPU | 14,000 | 1,000 | 8,800 |
| **Canvas**, no GPU, CPU throttled 4x | 3,400 | 260 | 2,300 |
| WebGL1 (CPU simulation), desktop | 216,000 | 38,000 | 130,000 |
| WebGL1, CPU throttled 4x | 56,000 | 23,000 | 58,000 |
| WebGL2 (GPU simulation), desktop | 176,000 | 47,000 | 152,000 |
| WebGL2, CPU throttled 4x | 145,000 | 35,000 | 110,000 |

How to read it:

- "CPU throttled 4x" is Chrome's own throttle and stands for a mid-range phone. "No GPU" is Chrome
  with the GPU off, so Canvas 2D rasters on the CPU. That is the likely state of a phone that
  landed on the Canvas renderer in the first place, so the last Canvas row is the one to plan for.
- Canvas draws about a tenth of what WebGL1 draws with the same simulation, and on a slow CPU a
  twentieth or less of what WebGL2 draws.
- With a GPU behind the canvas the cost is per particle: 2,000 small particles are about 1.5 ms of
  a desktop frame and 5 ms of a throttled one.
- Without a GPU the cost is per pixel. Small sprites still do well (2,000 are about 10 ms
  throttled), but a few hundred screen-filling smoke puffs fill the frame. Keep sprites small on
  canvas, or keep them few.
- An effect as authored is far below all of this: the recipes on the site hold at most about
  1,600 particles.

So a canvas renderer has a particle budget: `canvasMaxParticles`, default 2000, counted over
every Pylinka view the renderer drew in the last quarter second. Above it each view draws the same
share of its particles, picked by seed so the same ones stay from frame to frame, and
`stats.culledCount` says how many were left out. The simulation is not thinned, so nothing changes
when the budget is raised. `createPylinka` warns once when it first cuts. Set it per game:
`Infinity` or `0` turns it off. Lower the emission for canvas instead when you can, because a
particle that is simulated and not drawn still costs CPU.

### Canvas: downsides and caveats

- **Everything in the WebGL1 list** about nodes, CPU cost, seeds, knobs and sub-emitters applies:
  it is the same simulation.
- **Colour needs copies.** Canvas 2D cannot multiply an image by a colour as it draws it. The
  drawer keeps tinted copies of the frames it has drawn, one per colour step, in one canvas per
  image of at most 4 million pixels (16 MB), least recently drawn replaced first. White particles
  need none. A colour ramp over a large atlas played by time is the expensive case. If the copies
  do not fit, a particle draws in a neighbouring colour and a warning says so.
- **Edges are smoother than on WebGL1.** A sprite drawn much smaller than its frame is filtered by
  the browser, where WebGL1 samples it without mipmaps. Otherwise the two match: the site's
  `check:canvas` renders every recipe on both with one seed and compares the frames.
- **Not through pixi Sprites.** The backend draws into the context itself. Pixi's own canvas tint
  keeps a tinted texture per colour, and a particle changes colour every frame.
- **Bundle size.** The canvas backend is a chunk of its own: about 5 KB minified and gzipped for
  the drawer and the tint cache, 19 KB with the CPU simulation it shares with WebGL1. WebGPU and
  WebGL apps do not fetch it; their `@pylinka/core/pixi` entry grows by about 0.2 KB.

## When the GPU disappears

Phones take the GPU away: background the tab, reset the driver, let another page get greedy. Both
WebGL2 backends survive it. They pause while the context is gone, rebuild every GPU object when the
browser hands it back, and carry your knobs and emitter position across. The particles that were
alive do not come back, so the pool refills from the emitter.

```ts
const fx = await createCompiledParticles(canvas, project, {
  onContextLost: () => hud.showReconnecting(),
  onContextRestored: () => hud.hideReconnecting(),
});
```

On WebGPU the device is shared, and on the pixi path the renderer owns it, so a lost device is
reported through the same callback and left for you to replace.

```bash
npm i @pylinka/core
```

Docs, the node editor and the recipe gallery: **https://pylinka.schmooky.dev**

MIT © pylinka contributors
