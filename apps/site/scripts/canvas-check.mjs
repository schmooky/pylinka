/**
 * canvas-check — the Canvas renderer against WebGL1, pixel by pixel.
 *
 * Both run the same CPU simulation, so with one seed and one fixed step they
 * hold the same particles and any difference is in how a particle is drawn.
 * The `/canvas-lab` page plays a recipe on a WebGL1 pixi renderer and on a
 * Canvas one, 640x400, and compares three frames. This script runs it for a
 * set of recipes and fails when one is outside the tolerance.
 *
 * Tolerance, per compared frame:
 *   - mean difference over the pixels the effect touches: at most MEAN_LIT levels
 *     of 255, or MEAN_LIT_ATLAS for a recipe that draws from a sprite sheet
 *   - pixels where a channel is off by more than 48 levels: at most OVER48 percent of the frame
 *   - both renderers hold the same number of particles
 *
 * Sheet recipes get the wider limit because their frames are drawn several
 * times smaller than they are stored (a 138 px coin at 25 px). WebGL1 samples
 * such a sprite without mipmaps and filters straight alpha, so its edge is
 * jagged with a dark fringe; Canvas filters the downscale and the edge is
 * smooth. The difference is a one-pixel ring around each sprite. Measured over
 * all 90 recipes: at most 0.67 without a sheet, at most 9.64 with one
 * (spinning-coins), and at most 0.23 % of a frame off by more than 48 levels.
 *
 * Usage (from apps/site, with a dev or preview server running):
 *   CAPTURE_BASE=http://localhost:5212 pnpm check:canvas                # one recipe per group and feature
 *   CAPTURE_BASE=... pnpm check:canvas -- --all                         # every recipe
 *   CAPTURE_BASE=... pnpm check:canvas -- coin-shower smoke-puff        # the ones named
 *   ... -- --out=dir                                                    # write WebGL1 | Canvas | difference x4 sheets
 *   ... -- --software                                                   # no GPU: SwiftShader WebGL, CPU canvas
 */
import { Buffer } from 'node:buffer';
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.CAPTURE_BASE || 'http://localhost:4321';
export const MEAN_LIT = 2;
export const MEAN_LIT_ATLAS = 12;
export const OVER48 = 0.5;

/** One or two recipes per group, picked to cover every draw feature between them. */
const REPRESENTATIVE = [
  'coin-spark-trail', // soft disc, additive, colour ramp, moving emitter
  'coin-shower', // animated atlas, a row per particle, normal blend
  'jackpot-burst', // atlas, burst emitter
  'heart-glow', // emission mask
  'firework', // sub-emitters
  'tumbling-shards', // textured sprites that rotate
  'soft-smoke', // tinted texture, normal blend
  'fire-plume-anim', // animated flipbook
];

const argv = process.argv.slice(2);
const all = argv.includes('--all');
const software = argv.includes('--software');
const out = argv.find((a) => a.startsWith('--out='))?.slice(6);
const named = argv.filter((a) => !a.startsWith('--'));

const browser = await chromium.launch({
  // the system Chrome: Playwright's own chromium is often not installed
  ...(process.env.PW_CHANNEL === '' ? {} : { channel: process.env.PW_CHANNEL || 'chrome' }),
  args: software
    ? [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--disable-gpu-rasterization',
      ]
    : ['--ignore-gpu-blocklist', '--enable-webgl'],
});
const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning')
    console.log(`  [page ${m.type()}] ${m.text()}`);
});
await page.goto(`${BASE}/canvas-lab?idle`, { waitUntil: 'load', timeout: 30000 });
await page.waitForFunction(() => window.__lab?.ready === true, null, { timeout: 30000 });
const { slugs, groups } = await page.evaluate(() => ({
  slugs: window.__lab.slugs,
  groups: window.__lab.groups,
}));

let todo;
if (named.length) todo = named;
else if (all) todo = slugs;
else {
  // the features above, plus the first recipe of every group not yet covered
  const seen = new Set();
  todo = REPRESENTATIVE.filter((s) => slugs.includes(s));
  for (const s of todo) seen.add(groups[s]);
  for (const s of slugs) {
    if (seen.has(groups[s])) continue;
    seen.add(groups[s]);
    todo.push(s);
  }
}
if (out) mkdirSync(out, { recursive: true });

console.log(
  `canvas-check: ${todo.length} recipes, WebGL1 against Canvas${software ? ' (no GPU)' : ''}`,
);
console.log(
  'recipe                     group     alive  lit%   mean  meanLit  over48%  block  result',
);
let failed = 0;
let worstLit = 0;
let worstAtlas = 0;
let worstOver = 0;
for (const slug of todo) {
  let r;
  try {
    r = await page.evaluate((s) => window.__lab.parity(s), slug);
  } catch (e) {
    failed++;
    console.log(`${slug.padEnd(26)} ERROR ${String(e).split('\n')[0]}`);
    continue;
  }
  const mean = Math.max(...r.diffs.map((d) => d.mean));
  const meanLit = Math.max(...r.diffs.map((d) => d.meanLit));
  const over48 = Math.max(...r.diffs.map((d) => d.over48));
  const block = Math.max(...r.diffs.map((d) => d.block));
  const lit = Math.max(...r.diffs.map((d) => d.lit));
  const limit = r.atlas ? MEAN_LIT_ATLAS : MEAN_LIT;
  const ok = r.sameCount && meanLit <= limit && over48 <= OVER48;
  if (!ok) failed++;
  if (r.atlas) worstAtlas = Math.max(worstAtlas, meanLit);
  else worstLit = Math.max(worstLit, meanLit);
  worstOver = Math.max(worstOver, over48);
  console.log(
    `${slug.padEnd(26)} ${r.group.padEnd(9)} ${String(r.alive).padStart(5)}  ${lit.toFixed(1).padStart(4)}  ${mean.toFixed(2).padStart(5)}  ` +
      `${meanLit.toFixed(2).padStart(7)}  ${over48.toFixed(2).padStart(7)}  ${block.toFixed(1).padStart(5)}  ` +
      `${ok ? 'ok' : r.sameCount ? 'FAIL' : 'FAIL (particle counts differ)'}${r.atlas ? '  (sheet)' : ''}`,
  );
  if (out && r.sheet)
    writeFileSync(join(out, `${slug}.png`), Buffer.from(r.sheet.split(',')[1], 'base64'));
}
await browser.close();
console.log(
  `worst: meanLit ${worstLit.toFixed(2)} (limit ${MEAN_LIT}), with a sheet ${worstAtlas.toFixed(2)} (limit ${MEAN_LIT_ATLAS}), ` +
    `over48 ${worstOver.toFixed(2)}% (limit ${OVER48}%). ` +
    (failed ? `${failed} of ${todo.length} FAILED` : `all ${todo.length} within tolerance`),
);
process.exit(failed ? 1 : 0);
