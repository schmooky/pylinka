/**
 * The pixi-side Canvas backend, against a fake canvas context system: how the
 * host is recognised, what the pipe hands the backend on canvas, the
 * resolution, the per-renderer particle budget and its stats, and what it
 * shares with the WebGL1 backend (warnings, sub-emitters).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ExtensionType, Matrix, RendererType, type Renderer } from 'pixi.js';
import type { System } from '@pylinka/graph';
import { KnobStore } from '../src/knobs.js';
import {
  getSimBackendFactory,
  isCanvasRenderer,
  resolveBackend,
  type SimBackend,
  type SimBackendDeps,
} from '../src/render/index.js';
import { ensureSimBackend } from '../src/render/backends.js';
import { PylinkaRenderPipe } from '../src/render/pipe.js';
import type { ParticleView } from '../src/render/particle-view.js';
import type { CpuSim } from '../src/webgl1/sim.js';
import { FakeCanvas } from './fake-canvas.js';

const CANVAS = (RendererType as { CANVAS?: number }).CANVAS ?? 4;
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function system(over: Partial<System> = {}): System {
  return {
    id: 'sys-1',
    name: 'sparks',
    capacity: 8,
    blendMode: 'add',
    enabled: true,
    space: 'world',
    emitter: { mode: 'flow', rate: 1000 },
    graph: { nodes: [], edges: [] },
    ...over,
  };
}

/** What the backend reads of pixi's CanvasRenderer. */
function host(resolution = 1) {
  const target = new FakeCanvas(400, 300);
  const canvasContext: { activeContext: unknown; activeResolution: number } = {
    activeContext: target.ctx,
    activeResolution: resolution,
  };
  return { target, ctx: target.ctx, canvasContext, renderer: { type: CANVAS, canvasContext } };
}

beforeAll(async () => {
  // node has no canvas: the drawer makes its soft disc and tint sheets from these
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  await ensureSimBackend('canvas');
});

function backend(over: Partial<SimBackendDeps> & { host?: ReturnType<typeof host> } = {}) {
  const h = over.host ?? host();
  const deps: SimBackendDeps = {
    backend: 'canvas',
    device: h.canvasContext,
    renderer: h.renderer,
    system: system(),
    params: [],
    knobs: new KnobStore([]),
    ...over,
  };
  const b = getSimBackendFactory('canvas')!(deps) as SimBackend & { sim: CpuSim };
  return { b, h };
}

/** One host frame: tick, simulate, draw. */
function frame(b: SimBackend, transform = IDENTITY): void {
  b.prepare(0.1);
  b.simulate();
  b.draw(transform);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Canvas host', () => {
  it('is recognised by renderer type, and gets the canvas backend', () => {
    const h = host();
    expect(isCanvasRenderer(h.renderer)).toBe(true);
    expect(isCanvasRenderer({ type: RendererType.WEBGL })).toBe(false);
    const b = resolveBackend(h.renderer as unknown as Renderer);
    expect(b.kind).toBe('canvas');
    expect(b.device).toBe(h.canvasContext);
  });

  it('loads the canvas backend only on demand, so GPU hosts never pull it in', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/render/backends.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/^import[^;]*canvas/m);
    expect(src).toContain("import('./canvas-backend.js')");
    expect(getSimBackendFactory('canvas')).toBeDefined();
  });

  it('registers the pipe for the canvas renderer too', () => {
    const canvasPipes = (ExtensionType as { CanvasPipes?: ExtensionType }).CanvasPipes;
    expect(canvasPipes).toBeDefined();
    expect(PylinkaRenderPipe.extension.type).toEqual([
      ExtensionType.WebGLPipes,
      ExtensionType.WebGPUPipes,
      canvasPipes,
    ]);
  });
});

describe('PylinkaRenderPipe — the transform it hands the backend', () => {
  const view = () => {
    const draws: Matrix[] = [];
    const sim = { simulate: vi.fn(), draw: (m: Matrix) => void draws.push(m.clone()) };
    const v = {
      sim,
      worldTransform: new Matrix(3, 0, 0, 3, 100, 200),
      groupTransform: new Matrix(2, 0, 0, 2, 3, 4),
    } as unknown as ParticleView;
    return { v, sim, draws };
  };

  it('is the group transform under the global one on canvas', () => {
    const renderer = {
      type: CANVAS,
      globalUniforms: {
        globalUniformData: { worldTransformMatrix: new Matrix(1, 0, 0, 1, 10, 20) },
      },
    } as unknown as Renderer;
    const { v, sim, draws } = view();
    new PylinkaRenderPipe(renderer).execute(v);
    expect(sim.simulate).toHaveBeenCalledOnce();
    expect(draws[0]!.toArray(false)).toEqual(new Matrix(2, 0, 0, 2, 13, 24).toArray(false));
  });

  it('falls back to the group transform alone without global uniforms', () => {
    const { v, draws } = view();
    new PylinkaRenderPipe({ type: CANVAS } as unknown as Renderer).execute(v);
    expect(draws[0]!.toArray(false)).toEqual(new Matrix(2, 0, 0, 2, 3, 4).toArray(false));
  });

  it('stays the world transform on the GPU renderers', () => {
    const { v, draws } = view();
    new PylinkaRenderPipe({ type: RendererType.WEBGL } as unknown as Renderer).execute(v);
    expect(draws[0]!.toArray(false)).toEqual(new Matrix(3, 0, 0, 3, 100, 200).toArray(false));
  });
});

describe('CanvasSimBackend — draw', () => {
  it('draws every alive particle into the active context and counts them', () => {
    const { b, h } = backend();
    frame(b);
    expect(h.ctx.named('drawImage')).toHaveLength(8);
    expect(b.stats).toMatchObject({ aliveCount: 8, culledCount: 0, overflowCount: 0, gpuMs: null });
  });

  it('scales the transform by the resolution of the render target', () => {
    const { b, h } = backend({ host: host(2) });
    frame(b, { a: 1.5, b: 0, c: 0, d: 1.5, tx: 5, ty: 7 });
    expect(h.ctx.named('setTransform')[0]!.args).toEqual([3, 0, 0, 3, 10, 14]);
  });

  it('follows the context pixi has active, such as a render texture', () => {
    const { b, h } = backend();
    const other = new FakeCanvas(64, 64);
    h.canvasContext.activeContext = other.ctx;
    frame(b);
    expect(h.ctx.named('drawImage')).toHaveLength(0);
    expect(other.ctx.calls.length).toBeGreaterThan(0);
  });

  it('keeps simulating, and draws nothing, when there is no active context', () => {
    const { b, h } = backend();
    h.canvasContext.activeContext = null;
    expect(() => frame(b)).not.toThrow();
    expect(b.stats.aliveCount).toBe(8);
  });

  it('uses the blend mode of the system', () => {
    const { b, h } = backend({ system: system({ blendMode: 'multiply' }) });
    frame(b);
    expect(h.ctx.named('globalCompositeOperation')[0]!.args[0]).toBe('multiply');
  });
});

describe('CanvasSimBackend — the particle budget', () => {
  // a rate that fills the pool in the first frame
  const big = (id: string) =>
    system({ id, name: id, capacity: 400, emitter: { mode: 'flow', rate: 1e6 } });

  it('leaves particles out above the limit, reports them, and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { b, h } = backend({ system: big('a'), canvasMaxParticles: 100 });
    frame(b);
    frame(b);
    const alive = b.stats.aliveCount;
    const culled = b.stats.culledCount!;
    expect(alive).toBe(400);
    expect(culled).toBeGreaterThan(240);
    expect(culled).toBeLessThan(360);
    expect(h.ctx.named('drawImage')).toHaveLength(2 * (alive - culled)); // the same ones each frame
    const hits = warn.mock.calls.filter((c) => String(c[0]).includes('canvasMaxParticles'));
    expect(hits).toHaveLength(1);
  });

  it('is one budget for every view on the renderer', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = host();
    const one = backend({ host: h, system: big('a'), canvasMaxParticles: 400 }).b;
    frame(one);
    expect(one.stats.culledCount).toBe(0); // alone it fits
    const two = backend({ host: h, system: big('b') }).b;
    frame(two);
    frame(one);
    // 800 alive against 400: each draws about half
    for (const b of [one, two]) {
      expect(b.stats.culledCount).toBeGreaterThan(140);
      expect(b.stats.culledCount).toBeLessThan(260);
    }
  });

  it('stops counting a view that is no longer drawn, or was destroyed', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let t = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => t);
    const h = host();
    const one = backend({ host: h, system: big('a'), canvasMaxParticles: 400 }).b;
    const two = backend({ host: h, system: big('b') }).b;
    frame(one);
    frame(two);
    expect(two.stats.culledCount).toBeGreaterThan(0);
    t += 1000; // `one` went off screen: pixi stopped drawing it
    frame(two);
    expect(two.stats.culledCount).toBe(0);
    frame(one);
    frame(two);
    expect(two.stats.culledCount).toBeGreaterThan(0);
    one.destroy();
    frame(two);
    expect(two.stats.culledCount).toBe(0);
  });

  it('is off with Infinity or 0', () => {
    for (const limit of [Infinity, 0]) {
      const { b } = backend({ system: big('a'), canvasMaxParticles: limit });
      frame(b);
      expect(b.stats.culledCount).toBe(0);
    }
  });
});

describe('CanvasSimBackend — shared with the WebGL1 backend', () => {
  it('warns once, by name, about nodes the CPU simulation does not run', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sys = system({
      id: 'sys-canvas-unsupported',
      graph: { nodes: [{ id: 'n1', kind: 'compiled.onlyHere', inputs: {} } as never], edges: [] },
    });
    backend({ system: sys });
    backend({ system: sys });
    const hits = warn.mock.calls.filter((c) => String(c[0]).includes('n1'));
    expect(hits).toHaveLength(1);
    expect(String(hits[0]![0])).toContain('Pylinka (Canvas)');
  });

  it('repeats exactly with the same seed', () => {
    const one = backend({ seed: 42 });
    const two = backend({ seed: 42 });
    frame(one.b);
    frame(two.b);
    const args = (h: ReturnType<typeof host>) =>
      h.ctx.named('drawImage').map((c) => c.args.slice(1));
    expect(args(two.h)).toEqual(args(one.h));
  });

  it('runs a sub-emitter off a canvas parent, and refuses any other', () => {
    const h = host();
    const parent = backend({ host: h }).b;
    const child = backend({ host: h, subParent: parent, system: system({ id: 'c', name: 'c' }) }).b;
    child.prepare(0.1);
    child.simulate();
    expect(child.sim.aliveCount()).toBe(0); // the parent has not stepped: no events
    expect(() => backend({ subParent: {} as SimBackend })).toThrow(/Canvas backend too/);
  });
});
