/**
 * canvas-bench — how many particles each pixi backend draws at 60 fps.
 *
 * The `/canvas-lab` page plays a recipe with its emission scaled by a factor
 * and reports the median time from one animation frame to the next. This
 * script raises the factor until a frame takes longer than 16.7 ms and reads
 * the particle count at that point off the two measurements around it.
 *
 * Conditions:
 *   desktop        this machine, GPU on
 *   cpu4x          the same with Chrome's CPU throttled 4x, roughly a mid-range phone
 *   software       no GPU at all: Canvas 2D rasters on the CPU (canvas only)
 *   software+cpu4x both: a phone whose GPU the browser refuses (canvas only)
 *
 * The browser runs with the frame rate limit off, so a frame is as long as the
 * work in it and not the display's interval. On the WebGL renderers the page
 * reads one pixel back after each render, which makes the frame wait for the GPU. The stage is 640x400 CSS px at
 * resolution 1 unless `--resolution` says otherwise; large sprites cost by the
 * pixel, so a bigger canvas lowers their numbers.
 *
 * Usage (from apps/site, with a dev or preview server running):
 *   CAPTURE_BASE=http://localhost:5212 pnpm bench:canvas
 *   ... -- --kinds=canvas,webgl1,webgl2 --recipes=coin-spark-trail,soft-smoke
 *   ... -- --conditions=desktop,cpu4x --resolution=2 --json=out.json
 *   ... -- --max-alive=3000000      look further before answering "more than" (default 250000)
 */
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';

const BASE = process.env.CAPTURE_BASE || 'http://localhost:4321';
const BUDGET_MS = 1000 / 60;
/** Stop raising the factor here: past it the answer is "more than this". */
const MAX_ALIVE = Number(
  process.argv.find((a) => a.startsWith('--max-alive='))?.slice(12) ?? 250_000,
);

const argv = process.argv.slice(2);
const list = (name, fallback) =>
  (argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback)
    .split(',')
    .filter(Boolean);
const kinds = list('kinds', 'canvas,webgl1,webgl2');
const recipes = list('recipes', 'coin-spark-trail,soft-smoke,coin-shower');
const conditions = list('conditions', 'desktop,cpu4x,software,software+cpu4x');
const resolution = Number(list('resolution', '1')[0]);
const json = argv.find((a) => a.startsWith('--json='))?.slice(7);

const FAST = ['--disable-frame-rate-limit', '--disable-gpu-vsync'];
const GPU = ['--ignore-gpu-blocklist', '--enable-webgl'];
const SOFTWARE = ['--disable-gpu'];

async function open(software) {
  const browser = await chromium.launch({
    ...(process.env.PW_CHANNEL === '' ? {} : { channel: process.env.PW_CHANNEL || 'chrome' }),
    args: [...FAST, ...(software ? SOFTWARE : GPU)],
  });
  const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
  await page.goto(`${BASE}/canvas-lab?idle`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(() => window.__lab?.ready === true, null, { timeout: 30000 });
  const cdp = await page.context().newCDPSession(page);
  return { browser, page, cdp };
}

/** Particles at 16.7 ms for one backend and recipe, by raising the emission. */
async function sweep(page, kind, slug) {
  const run = (factor) =>
    page.evaluate(
      ([k, s, f, r]) => window.__lab.bench(k, s, f, 60, 120, r),
      [kind, slug, factor, resolution],
    );
  let lo = await run(1);
  const points0 = lo;
  if (lo.frameMs > BUDGET_MS) {
    // already over at the recipe's own emission: go down instead
    let hi = lo;
    let factor = 1;
    while (hi.frameMs > BUDGET_MS && factor > 1 / 64) {
      factor /= 2;
      lo = await run(factor);
      if (lo.frameMs > BUDGET_MS) hi = lo;
      else {
        const first = points0;
        return { ...between(lo, hi), points: [first, lo, hi] };
      }
    }
    return { at60: lo.alive, bound: '<', points: [points0, lo] };
  }
  const points = [lo];
  let factor = 1;
  for (;;) {
    // aim a little past the budget, but never more than 4x in one step
    const guess = Math.min(4, Math.max(1.4, (BUDGET_MS / Math.max(lo.frameMs, 0.5)) * 1.15));
    factor *= guess;
    const hi = await run(factor);
    points.push(hi);
    if (hi.frameMs > BUDGET_MS) {
      // narrow the bracket: frame time is not linear in the count near the limit
      let top = hi;
      for (let i = 0; i < 3 && top.alive > lo.alive * 1.2; i++) {
        const mid = await run(Math.sqrt(lo.factor * top.factor));
        points.push(mid);
        if (mid.frameMs > BUDGET_MS) top = mid;
        else lo = mid;
      }
      return { ...between(lo, top), points };
    }
    lo = hi;
    if (hi.alive > MAX_ALIVE) return { at60: hi.alive, bound: '>', points };
  }
}

/** Linear in the particle count between a run under the budget and one over it. */
function between(lo, hi) {
  const t = (BUDGET_MS - lo.frameMs) / Math.max(hi.frameMs - lo.frameMs, 1e-6);
  return { at60: Math.round(lo.alive + (hi.alive - lo.alive) * t), bound: '', points: [lo, hi] };
}

const results = [];
for (const condition of conditions) {
  const software = condition.startsWith('software');
  const throttle = condition.endsWith('cpu4x') ? 4 : 1;
  const { browser, page, cdp } = await open(software);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  for (const kind of kinds) {
    // without a GPU, WebGL is a software rasteriser no device ships: not a useful number
    if (software && kind !== 'canvas') continue;
    for (const slug of recipes) {
      try {
        const r = await sweep(page, kind, slug);
        const base = r.points[0];
        results.push({
          condition,
          kind,
          slug,
          at60: r.at60,
          bound: r.bound,
          baseAlive: base.alive,
          baseMs: base.frameMs,
          points: r.points,
        });
        console.log(
          `${condition.padEnd(15)} ${kind.padEnd(7)} ${slug.padEnd(18)} ` +
            `${(r.bound + r.at60).padStart(9)} particles at 60 fps   ` +
            `(as authored: ${base.alive} particles, ${base.frameMs.toFixed(2)} ms)`,
        );
      } catch (e) {
        console.log(
          `${condition.padEnd(15)} ${kind.padEnd(7)} ${slug.padEnd(18)} failed: ${String(e).split('\n')[0]}`,
        );
      }
    }
  }
  await browser.close();
}

if (json) writeFileSync(json, JSON.stringify({ resolution, results }, null, 2));
