/**
 * Tornadoes and hail size, on hand-made storms.
 *
 *  - A rotating storm with a swirl of inflow at the ground makes one tornado
 *    that turns the right way, moves with the storm and leaves a path.
 *  - It dies when its inflow is cut off.
 *  - No tornado without the swirl, without rotation aloft, or with a high base.
 *  - Hail grows with the updraft: well past 5 cm in a violent storm, small in a
 *    weak one, and never past the limit in the settings.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields, type SimFields } from "../src/sim/InitFromSounding";
import { setAdvanced } from "../src/sim/AdvancedSettings";
import { largestHail } from "../src/sim/hailSize";
import { TornadoSystem, efClass, updraftHelicity, vortexWind } from "../src/sim/tornado";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

const grid = new Grid3D({ nx: 40, ny: 40, nz: 32, zTop: 16000, xExtent: 40000, yExtent: 40000 });

interface Storm {
  x: number;
  y: number;
  /** Peak updraft, m/s. */
  w: number;
  /** Swirling wind at 2 km from the centre near the ground, and at 2 to 6 km up, m/s. */
  low: number;
  mid: number;
  base: number;
  inflow?: number;
  cold?: number;
}

/** A column of rising, turning air in a calm, dry atmosphere. */
function storm(s: Storm): SimFields {
  const f = createFields(grid);
  const { nx, ny, nz, dx, dy, dz } = grid;
  const swirl = (r: number, peak: number) => (peak * 2 * r * 2000) / (r * r + 2000 * 2000);
  for (let k = 0; k < nz; k++) {
    const z = (k + 0.5) * dz;
    f.theta0[k] = 300 + 3.5e-3 * z;
    f.p0[k] = 1e5 * Math.exp(-z / 8200);
    f.rho0[k] = 1.15 * Math.exp(-z / 9500);
    const turn = z < 1000 ? s.low : z < 6500 ? s.mid : 0;
    const pull = z < 1000 ? (s.inflow ?? 3) : 0;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = grid.idx(i, j, k);
        const cx = (i + 0.5) * dx - s.x;
        const cy = (j + 0.5) * dy - s.y;
        const r = Math.hypot(cx, cy);
        f.theta[id] = f.theta0[k] + (z < 600 ? (s.cold ?? 0) : 0);
        const core = Math.exp(-((r / 2500) ** 2));
        if (z > s.base && z < 11000) {
          f.qc[id] = 0.004 * core;
          f.qh[id] = z > 3000 ? 0.006 * core : 0.002 * core;
        }
        // u and v sit on the west and south faces.
        const ex = i * dx - s.x;
        const ny0 = j * dy - s.y;
        const ru = Math.max(1, Math.hypot(ex, cy));
        const rv = Math.max(1, Math.hypot(cx, ny0));
        f.u[grid.uIdx(i, j, k)] = (-cy / ru) * swirl(ru, turn) - (ex / ru) * swirl(ru, pull);
        f.v[grid.vIdx(i, j, k)] = (cx / rv) * swirl(rv, turn) - (ny0 / rv) * swirl(rv, pull);
        const zw = k * dz;
        const shape = Math.sin(Math.PI * Math.min(1, Math.max(0, zw / 12000)));
        f.w[grid.wIdx(i, j, k)] = s.w * shape * core;
      }
    }
  }
  return f;
}

const classic: Storm = { x: 15000, y: 20000, w: 45, low: 7, mid: 12, base: 900 };

{
  const tor = new TornadoSystem();
  const move = 10;
  let landed = -1;
  let worst = 0;
  for (let t = 0; t <= 1500; t += 20) {
    const x = classic.x + move * t * 0.5;
    tor.observe(grid, storm({ ...classic, x }), t);
    const s = tor.report().active.find((a) => a.onGround);
    if (s && landed < 0) landed = t;
    if (s) worst = Math.max(worst, Math.hypot(s.x - x, s.y - classic.y));
  }
  const { active, tracks } = tor.report();
  const s = active[0];
  check(active.length === 1 && tracks.length === 1, `one rotating storm makes one tornado (${active.length})`);
  check(landed >= 100 && landed <= 1200, `it takes minutes to reach the ground (${landed} s)`);
  check(!!s && s.spin === 1, "it turns the way the storm turns");
  check(!!s && efClass(s.wind) >= 0 && s.wind < 110, `its wind is believable (${s?.wind.toFixed(0)} m/s, EF${efClass(s?.wind ?? 0)})`);
  check(!!s && s.width > 80 && s.width < 2500, `so is its width (${s?.width.toFixed(0)} m)`);
  check(worst < 1200, `it stays under its storm (${worst.toFixed(0)} m off at most)`);
  const path = tracks[0]?.points ?? [];
  const run = path.length ? path[path.length - 1].x - path[0].x : 0;
  check(run > 1000, `it leaves a path (${run.toFixed(0)} m)`);

  // Cold outflow under the same updraft: no more warm inflow.
  const at = classic.x + move * 1500 * 0.5;
  let gone = -1;
  for (let t = 1520; t <= 3600 && gone < 0; t += 20) {
    tor.observe(grid, storm({ ...classic, x: at, low: 0.5, inflow: -3, cold: -12 }), t);
    if (!tor.report().active.length) gone = t - 1500;
  }
  check(gone > 120 && gone < 1500, `it ropes out once its inflow is cut off (${gone} s)`);
  check(tor.report().tracks.length === 1, "its path stays on the map");
}

{
  const tor = new TornadoSystem();
  for (let t = 0; t <= 1500; t += 20) tor.observe(grid, storm({ ...classic, low: -7, mid: -12 }), t);
  check(tor.report().active[0]?.spin === -1, "a storm that turns clockwise makes a clockwise tornado");
}

for (const [text, s] of [
  ["without a swirl at the ground", { ...classic, low: 1 }],
  ["without rotation aloft", { ...classic, mid: 0.3 }],
  ["under a cloud base at 3 km", { ...classic, base: 3000 }],
  ["with air flowing out at the ground", { ...classic, inflow: -4 }],
] as [string, Storm][]) {
  const tor = new TornadoSystem();
  for (let t = 0; t <= 1500; t += 20) tor.observe(grid, storm(s), t);
  check(tor.report().tracks.length === 0, `no tornado ${text}`);
}

{
  const tor = new TornadoSystem();
  const f = storm({ ...classic, low: 0, mid: 0 });
  tor.force(grid, f, 82);
  for (let t = 0; t <= 600; t += 20) tor.observe(grid, f, t);
  const s = tor.report().active[0];
  check(!!s && efClass(s.wind) === 4, `a test tornado has the strength asked for (${s?.wind.toFixed(0)} m/s)`);
  for (let t = 620; t <= 3000; t += 20) tor.observe(grid, f, t);
  check(!tor.report().active.length, "and it ends by itself");
}

{
  check([28, 29, 38, 50, 61, 75, 90].map(efClass).join() === "-1,0,1,2,3,4,5", "EF classes");
  const east = vortexWind({ wind: 50, core: 100, spin: 1 }, 100, 0);
  check(Math.abs(east.v - 50) < 0.1 && Math.abs(east.u) < 20, "wind on the east side blows north");
}

{
  const size = (w: number, mid: number): number => {
    const f = storm({ ...classic, w, mid });
    return largestHail(grid, f, updraftHelicity(grid, f)).reduce((a, b) => Math.max(a, b), 0);
  };
  const weak = size(15, 0);
  const strong = size(35, 6);
  const violent = size(65, 14);
  console.log(`hail: ${weak.toFixed(0)}, ${strong.toFixed(0)} and ${violent.toFixed(0)} mm for 15, 35 and 65 m/s`);
  check(weak < 20, "a weak storm drops small hail");
  check(strong > weak * 1.5, "a stronger one drops bigger hail");
  check(violent > 80 && violent <= 200, "a violent supercell drops giant hail");
  setAdvanced({ hailLimitCm: 4 });
  check(Math.abs(size(65, 14) - 40) < 0.5, "the hail size limit holds");
}

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("OK");
