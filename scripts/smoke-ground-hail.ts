/**
 * Hail on the ground: only real stones pile up, they melt at a believable pace,
 * small ones first, and they stay behind when the map travels.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { GroundHail, hailCover } from "../src/sim/groundHail";
import { createFields } from "../src/sim/InitFromSounding";

let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
  if (!ok) failed++;
}

const grid = new Grid3D({ nx: 12, ny: 10, nz: 8, zTop: 8000, xExtent: 12000, yExtent: 10000 });
const n = grid.nx * grid.ny;
const at = 5 + 4 * grid.nx;

/** Still air of one temperature and humidity near the ground. */
function air(tC: number, humid: number) {
  const f = createFields(grid);
  const p = 1e5;
  f.p0.fill(p);
  f.rho0.fill(1.15);
  f.theta.fill(tC + 273.15);
  const e = humid * 611.2 * Math.exp((17.67 * tC) / (tC + 243.5));
  f.qv.fill((0.622 * e) / (p - e));
  return f;
}
const sizes = (mm: number) => new Float32Array(n).fill(mm);
const none = sizes(0);

/** Drop hail for `fall` seconds, then wait. Returns minutes until it is gone. */
function lifetime(mm: number, tC: number, opts: { sun?: number; rain?: number; fall?: number; humid?: number } = {}): number {
  const f = air(tC, opts.humid ?? 0.75);
  const g = new GroundHail();
  g.observe(grid, f, none, 0, 0);
  f.qh.fill(1e-3);
  let t = 0;
  for (; t < (opts.fall ?? 180); ) g.observe(grid, f, sizes(mm), (t += 10), 0);
  f.qh.fill(0);
  if (opts.rain) f.qr.fill(opts.rain);
  const start = t;
  while (g.mass[at] > 0 && t < start + 6 * 3600) g.observe(grid, f, none, (t += 10), opts.sun ?? 0);
  return (t - start) / 60;
}

// Rain, with the trace of ice that the scheme always leaves in it.
{
  const f = air(18, 0.8);
  f.qr.fill(3e-3);
  f.qh.fill(4e-6);
  const g = new GroundHail();
  for (let t = 0; t <= 3600; t += 10) g.observe(grid, f, sizes(3), t, 0);
  check("rain leaves no hail", Math.max(...g.mass) === 0, `${Math.max(...g.mass)} mm after an hour`);
}
// Hail piles up.
{
  const f = air(18, 0.8);
  f.qh.fill(1e-3);
  const g = new GroundHail();
  for (let t = 0; t <= 300; t += 10) g.observe(grid, f, sizes(20), t, 0);
  check("hail piles up", g.mass[at] > 1.5 && g.mass[at] < 8 && g.largest[at] > 18, `${g.mass[at].toFixed(1)} mm, ${g.largest[at].toFixed(1)} mm stones, ${(100 * hailCover(g.mass[at], g.typical[at])).toFixed(0)}% covered`);
  const out = new Uint8Array(n * 4);
  g.pack(out);
  check("cover is packed", out[at * 4 + 2] > 35 && out[at * 4 + 3] > 40, `size ${out[at * 4 + 2]}, cover ${out[at * 4 + 3]}`);
}
// Melting.
const pea = lifetime(8, 18);
const quarter = lifetime(25, 18);
const baseball = lifetime(70, 18);
console.log(`     gone after: 8 mm ${pea.toFixed(0)} min, 25 mm ${quarter.toFixed(0)} min, 70 mm ${baseball.toFixed(0)} min`);
check("pea hail melts within the hour", pea > 5 && pea < 60, `${pea.toFixed(0)} min`);
check("big stones last longer", quarter > 1.5 * pea && baseball > 1.5 * quarter && baseball < 300, "in order of size");
const warm = lifetime(25, 28);
const cool = lifetime(25, 6);
check("warmer is faster", warm < quarter && quarter < cool, `28 °C ${warm.toFixed(0)}, 18 °C ${quarter.toFixed(0)}, 6 °C ${cool.toFixed(0)} min`);
check("rain and sun melt it faster", lifetime(25, 18, { rain: 3e-3 }) < quarter && lifetime(25, 18, { sun: 1 }) < quarter, "both");
check("frost keeps it", lifetime(25, -4) >= 360, "still there after 6 hours");
const thin = lifetime(12, 18);
const thick = lifetime(12, 18, { fall: 1500 });
check("a thick layer lasts longer", thick > 1.3 * thin, `${thin.toFixed(0)} and ${thick.toFixed(0)} min`);
// The step length must not matter.
{
  const run = (dt: number) => {
    const f = air(18, 0.75);
    const g = new GroundHail();
    g.observe(grid, f, none, 0, 0);
    f.qh.fill(1e-3);
    for (let t = dt; t <= 120; t += dt) g.observe(grid, f, sizes(30), t, 0);
    f.qh.fill(0);
    for (let t = 120 + dt; t <= 720; t += dt) g.observe(grid, f, none, t, 0);
    return g.mass[at];
  };
  const a = run(5);
  const b = run(60);
  check("same at any step", Math.abs(a - b) < 0.1 * a, `${a.toFixed(3)} and ${b.toFixed(3)} mm`);
}
// The map travels, the hail stays.
for (const wrap of [false, true]) {
  const g2 = new Grid3D({ nx: 12, ny: 10, nz: 8, zTop: 8000, xExtent: 12000, yExtent: 10000, wrap });
  const f = air(-5, 0.8);
  const g = new GroundHail();
  g.observe(g2, f, none, 0, 0);
  f.qh[at] = 1e-3;
  g.observe(g2, f, sizes(30), 60, 0);
  const was = g.mass[at];
  f.qh.fill(0);
  g.observe(g2, f, none, 120, 0, 2300, -900);
  const to = 3 + 5 * g2.nx;
  check(`stays on the ground${wrap ? " (wrapped)" : ""}`, was > 0 && g.mass[to] === was && Math.abs(g.offI - 0.3) < 1e-6 && Math.abs(g.offJ - 0.1) < 1e-6, `moved to cell 3, 5, rest ${g.offI.toFixed(2)}, ${g.offJ.toFixed(2)}`);
  g.observe(g2, f, none, 180, 0, 7000, -900);
  const left = g.mass.reduce((s, m) => s + m, 0);
  check(`leaves the map${wrap ? " only when open" : ""}`, wrap ? left === was : left === 0, `${left.toFixed(2)} mm left`);
}
// Speed: a storm-scale map with a hail swath over a tenth of it.
{
  const big = new Grid3D({ nx: 160, ny: 160, nz: 48, zTop: 16000, xExtent: 80000, yExtent: 80000 });
  const f = createFields(big);
  f.p0.fill(1e5);
  f.rho0.fill(1.15);
  f.theta.fill(290);
  f.qh.fill(1e-3);
  const mm = new Float32Array(160 * 160).fill(20, 0, 2560);
  const g = new GroundHail();
  for (let t = 0; t < 20; t++) g.observe(big, f, mm, t * 5, 1);
  const t0 = performance.now();
  for (let t = 20; t < 60; t++) g.observe(big, f, mm, t * 5, 1);
  const ms = (performance.now() - t0) / 40;
  check("fast", ms < 20, `${ms.toFixed(1)} ms a look`);
}
if (failed) process.exitCode = 1;
