/**
 * Tornadoes and hail size, on hand-made storms.
 *
 *  - A rotating storm with a swirl of inflow at the ground makes one tornado
 *    that turns the right way, moves with the storm and leaves a path.
 *  - It dies when its inflow is cut off.
 *  - It always hangs from low cloud, even when the cloud is off to one side, and
 *    it dies when that cloud is gone.
 *  - No tornado without the swirl, without rotation aloft, or with a high base.
 *  - No tornado from a swirl that does not last, and the storm needs time before
 *    it makes the next one.
 *  - Hail grows with the updraft: well past 5 cm in a violent storm, small in a
 *    weak one, and never past the limit in the settings.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields, type SimFields } from "../src/sim/InitFromSounding";
import { setAdvanced, setToggles } from "../src/sim/AdvancedSettings";
import { largestHail } from "../src/sim/hailSize";
import { MAX_ROOF, cloudRoof } from "../src/sim/cloudRoof";
import { TornadoSystem, efClass, lowClouds, updraftHelicity, vortexWind } from "../src/sim/tornado";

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
  let kink = 0;
  for (let n = 2; n < path.length; n++) {
    const a = Math.atan2(path[n - 1].y - path[n - 2].y, path[n - 1].x - path[n - 2].x);
    const b = Math.atan2(path[n].y - path[n - 1].y, path[n].x - path[n - 1].x);
    kink = Math.max(kink, Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a))));
  }
  check(path.length > 5 && kink < 0.6, `the path has no sharp corners (${((kink * 180) / Math.PI).toFixed(0)} degrees at most)`);
  check(!!tracks[0] && Math.abs(tracks[0].length - run) < 0.2 * run && tracks[0].maxWidth >= (s?.width ?? 0) * 0.99 && tracks[0].onGround,
    "its length, width and state are kept with the path");

  // Cold outflow under the same updraft: no more warm inflow.
  const at = classic.x + move * 1500 * 0.5;
  let gone = -1;
  for (let t = 1520; t <= 3600 && gone < 0; t += 20) {
    tor.observe(grid, storm({ ...classic, x: at, low: 0.5, inflow: -3, cold: -12 }), t);
    if (!tor.report().active.length) gone = t - 1500;
  }
  check(gone > 120 && gone < 1500, `it ropes out once its inflow is cut off (${gone} s)`);
  check(tor.report().tracks.length === 1, "its path stays on the map");
  check(!tor.report().tracks[0].onGround && tor.report().tracks[0].points.at(-1)?.width === 0, "and is closed where it lifted");
}

{
  const tor = new TornadoSystem();
  for (let t = 0; t <= 1500; t += 20) tor.observe(grid, storm({ ...classic, low: -7, mid: -12 }), t);
  check(tor.report().active[0]?.spin === -1, "a storm that turns clockwise makes a clockwise tornado");
  const turned = (s: Storm, usual: 1 | -1, spin?: 1 | -1) => {
    const t = new TornadoSystem();
    const f = storm(s);
    t.force(grid, f, 60, undefined, usual, spin);
    t.advance(300);
    return t.report().active[0]?.spin;
  };
  check(turned({ ...classic, mid: -12 }, 1) === -1, "a test tornado turns with a clockwise storm");
  check(turned({ ...classic, mid: 0 }, -1) === -1, "and as usual for the hemisphere when the storm does not turn");
  check(turned({ ...classic, mid: -12 }, -1, 1) === 1, "or the way the user picks");
}

for (const [text, s] of [
  ["without a swirl at the ground", { ...classic, low: 1 }],
  ["without rotation aloft", { ...classic, mid: 0.3 }],
  ["under a cloud base at 3 km", { ...classic, base: 3000 }],
  ["under a cloud base at 2 km", { ...classic, base: 2000 }],
  ["in air 8 K too cold", { ...classic, cold: -8 }],
  ["with a weak swirl", { ...classic, low: 2.5 }],
  ["with air flowing out at the ground", { ...classic, inflow: -4 }],
] as [string, Storm][]) {
  const tor = new TornadoSystem();
  for (let t = 0; t <= 1500; t += 20) tor.observe(grid, storm(s), t);
  check(tor.report().tracks.length === 0, `no tornado ${text}`);
}

{
  const off = new TornadoSystem();
  let t = 0;
  for (; t <= 2400 && !off.report().active.some((s) => s.onGround); t += 20) off.observe(grid, storm(classic), t);
  check(off.force(grid, storm(classic), 82) && off.report().tracks[0].onGround, "a tornado and a test tornado are there before the switch");
  setToggles({ enableTornadoes: false });
  t += 5;
  off.advance(t);
  const r = off.report();
  check(r.active.length === 0, "switched off, both are gone at once");
  check(r.tracks.length > 0 && r.tracks.every((k) => !k.onGround), "and their paths are closed");
  check(!off.force(grid, storm(classic), 82), "no test tornado while it is off");
  for (const end = t + 1800; t <= end; t += 20) off.observe(grid, storm(classic), t);
  check(off.report().active.length === 0 && off.report().tracks.length === r.tracks.length, "a rotating storm makes none while it is off");
  setToggles({ enableTornadoes: true });
  for (const end = t + 1800; t <= end; t += 20) off.observe(grid, storm(classic), t);
  check(off.report().tracks.length > r.tracks.length, "and can again once it is on");
}

{
  // Three minutes of good conditions at a time, with three minutes between.
  const brief = new TornadoSystem();
  for (let t = 0; t <= 2400; t += 20) brief.observe(grid, storm({ ...classic, low: t % 360 < 180 ? classic.low : 1 }), t);
  check(brief.report().tracks.length === 0, "no tornado from a swirl that comes and goes");

  const again = new TornadoSystem();
  const starts: number[] = [];
  let ended = 0;
  for (let t = 0; t <= 5400 && starts.length < 2; t += 20) {
    // The inflow is cut off for ten minutes and then comes back.
    const cut = t > 1200 && t < 1800;
    again.observe(grid, storm(cut ? { ...classic, low: 0.5, inflow: -3, cold: -12 } : classic), t);
    const r = again.report();
    if (r.tracks.length > starts.length) starts.push(t);
    if (starts.length === 1 && !ended && !r.tracks[0].onGround) ended = t;
  }
  const wait = starts[1] - ended;
  check(starts.length === 2 && wait > 900, `the same storm needs time before its next tornado (${(wait / 60).toFixed(0)} min)`);
}

{
  /** Keep only cloud between two distances east of the storm. */
  const cloudFrom = (f: SimFields, east: number, to = 9000): SimFields => {
    for (let k = 0; k < grid.nz; k++) {
      for (let j = 0; j < grid.ny; j++) {
        for (let i = 0; i < grid.nx; i++) {
          const off = (i + 0.5) * grid.dx - classic.x;
          if (off < east || off > to) f.qc[grid.idx(i, j, k)] = 0;
          else if ((k + 0.5) * grid.dz > classic.base && Math.abs((j + 0.5) * grid.dy - classic.y) < 4000) f.qc[grid.idx(i, j, k)] = 0.002;
        }
      }
    }
    return f;
  };
  /** How far the top is from cloud over the vortex, and how far it leans, m. */
  const hangs = (tor: TornadoSystem, f: SimFields): { gap: number; lean: number; base: number } => {
    const s = tor.report().active[0];
    if (!s) return { gap: NaN, lean: NaN, base: NaN };
    const m = lowClouds(grid, f);
    let gap = Infinity;
    for (let c = 0; c < m.nx * m.ny; c++) {
      if (m.base[c] < 0 || m.base[c] > MAX_ROOF) continue;
      const x = Math.max(0, Math.abs(((c % m.nx) + 0.5) * m.dx - s.topX) - m.dx / 2);
      const y = Math.max(0, Math.abs((Math.floor(c / m.nx) + 0.5) * m.dy - s.topY) - m.dy / 2);
      gap = Math.min(gap, Math.hypot(x, y));
    }
    return { gap, lean: Math.hypot(s.topX - s.x, s.topY - s.y), base: s.base };
  };
  const tor = new TornadoSystem();
  const aside = cloudFrom(storm(classic), 2000);
  let worst = 0;
  let seen = 0;
  let lean = 0;
  for (let t = 0; t <= 1500; t += 20) {
    tor.observe(grid, aside, t);
    if (!tor.report().active.length) continue;
    const h = hangs(tor, aside);
    seen++;
    worst = Math.max(worst, h.gap);
    lean = Math.max(lean, h.lean / h.base);
  }
  check(seen > 20 && worst < 1, `with the cloud 2 km to the side, its top is always in that cloud (${worst.toFixed(0)} m off)`);
  check(lean < 1, `and it stands close under it (leans ${lean.toFixed(2)} of its height at most)`);

  const bare = storm(classic);
  bare.qc.fill(0);
  let gone = -1;
  for (let t = 1520; t <= 3000 && gone < 0; t += 20) {
    tor.observe(grid, bare, t);
    if (!tor.report().active.length) gone = t - 1500;
  }
  check(gone > 0 && gone < 900, `it dies when its cloud is gone (${gone} s)`);

  const clear = new TornadoSystem();
  check(!clear.force(grid, bare, 60) && !clear.report().active.length, "a test tornado is refused under a clear sky");
  const test = new TornadoSystem();
  const made = test.force(grid, aside, 60);
  let off = 0;
  for (let t = 0; t <= 600; t += 20) {
    const f = cloudFrom(storm(classic), 2000 + 4 * t);
    test.observe(grid, f, t);
    if (t > 100) off = Math.max(off, hangs(test, f).gap || 0);
  }
  check(made && test.report().active.length === 1 && off < 700, `and follows a cloud that moves away (${off.toFixed(0)} m behind)`);

  // A storm without a swirl to lead it, that moves faster than the wind in it.
  const quick = new TornadoSystem();
  const still = { ...classic, low: 0, mid: 0 };
  quick.force(grid, storm(still), 60);
  let tilt = 0;
  let behind = 0;
  for (let t = 0; t <= 800; t += 20) {
    const x = classic.x + 12 * t;
    quick.observe(grid, storm({ ...still, x }), t);
    for (const s of quick.report().active) {
      tilt = Math.max(tilt, Math.hypot(s.topX - s.x, s.topY - s.y) / s.base);
      behind = Math.max(behind, Math.abs(s.x - x));
    }
  }
  check(tilt > 0 && tilt < 1.2, `a test tornado keeps up with a fast storm (leans ${tilt.toFixed(2)} of its height, ${behind.toFixed(0)} m from its middle at most)`);

  const base = new Float32Array(400).fill(-1);
  base[19 + 20 * 10] = 900;
  const map = { nx: 20, ny: 20, dx: 500, dy: 500, base };
  const round = cloudRoof({ ...map, wrap: true }, 100, 5250);
  check(!!round && round.x < 0 && round.x > -500, "on a wrapped map it finds cloud across the edge");
  check(cloudRoof(map, 100, 5250) === null, "but not on a map with real edges");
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
