/**
 * Drawn fronts have to behave like fronts: cold air in a wedge that gets deeper behind the line, warm
 * air climbing over it, a speed of their own for each kind, and a line that follows the simulated air.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { chartFronts, groundAir, type DrawnFront, type FrontKind, type MapPoint } from "../src/sim/fronts";
import {
  advanceSynoptic, generateSynopticSystems, getActiveSynoptic, PatternSampler, setActiveSynoptic, setPatternScale,
  surfacePressureBiasHpa, type SynopticSetup,
} from "../src/sim/synoptic";
import { setToggles } from "../src/sim/AdvancedSettings";

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const setup = (fronts: DrawnFront[], more: Partial<SynopticSetup> = {}): SynopticSetup => ({
  marine: false, latitudeDeg: 40, enabled: true, jetstream: false, move: true, moveSpeed: 36, fronts, centers: [], ...more,
});
/** A front from south to north across the whole map. */
const line = (kind: FrontKind, x: number): DrawnFront => ({
  id: kind, kind, enabled: true, points: [{ x, y: -0.5 }, { x, y: 0.5 }, { x, y: 1.5 }],
});

// ── The shape of the air masses ─────────────────────────────────────────
{
  setPatternScale(400e3, 400e3, 300, 1e5, 2000);
  /** Height up to which the air is clearly colder than the sounding. */
  const depth = (s: PatternSampler, x: number) => {
    let z = 0;
    while (z < 6000 && s.sample(x / 400, 0.5, z).dTheta < -1) z += 50;
    return z;
  };
  const cold = new PatternSampler(setup([line("cold", 0.5)]));
  const warm = new PatternSampler(setup([line("warm", 0.5)]));
  const c = [190, 170, 120].map((x) => depth(cold, x));
  const w = [210, 230, 280].map((x) => depth(warm, x));
  check(c[0] > 500 && c[1] > c[0] + 200 && c[2] > c[1] + 200, `cold air gets deeper behind a cold front (${c.join(", ")} m at 10, 30 and 80 km)`);
  check(w[0] < w[1] && w[1] < w[2] && w[2] < 0.6 * c[2], `and far more slowly ahead of a warm front (${w.join(", ")} m)`);
  check(depth(cold, 210) === 0 && depth(warm, 190) === 0, "the warm air is the sounding");
  const two = new PatternSampler(setup([line("cold", 0.5), { ...line("cold", 0.48), id: "b" }]));
  check(two.sample(0.2, 0.5, 200).dTheta > -7.6, "two cold fronts do not make the air twice as cold");
  // A front that ends on the map: no wall of cold air may stand on past its end.
  const short = new PatternSampler(setup([{ ...line("cold", 0.5), points: [{ x: 0.5, y: 0.1 }, { x: 0.5, y: 0.3 }] }]));
  let jump = 0;
  for (let x = 0; x < 200; x++) {
    jump = Math.max(jump, Math.abs(short.sample(x / 200, 0.4, 200).dTheta - short.sample((x + 1) / 200, 0.4, 200).dTheta));
  }
  check(jump < 0.5, `a front fades out past its end (at most ${jump.toFixed(2)} K between neighbours)`);
  setActiveSynoptic(setup([line("cold", 0.5)]));
  const rise = surfacePressureBiasHpa(0.2, 0.5) - surfacePressureBiasHpa(0.6, 0.5);
  check(rise > 1.5 && rise < 9, `pressure rises behind a cold front (${rise.toFixed(1)} hPa)`);
}

// ── How fast each kind goes ─────────────────────────────────────────────
{
  const went = (kind: FrontKind) => {
    setActiveSynoptic(setup([line(kind, 0.3)]));
    const at = () => getActiveSynoptic().fronts[0].points.reduce((s, p) => s + p.x, 0) / getActiveSynoptic().fronts[0].points.length;
    const from = at();
    advanceSynoptic(3600);
    return (at() - from) * 400;
  };
  const v = { cold: went("cold"), warm: went("warm"), occluded: went("occluded"), dryline: went("dryline"), stationary: went("stationary") };
  check(Math.abs(v.cold - 36) < 1 && v.warm > 15 && v.warm < 25 && v.occluded < v.cold && v.occluded > v.warm && Math.abs(v.stationary) < 0.1,
    `a warm front is slower than a cold one and a stationary one stays (km in an hour: ${Object.entries(v).map(([k, d]) => `${k} ${d.toFixed(0)}`).join(", ")})`);
  const south = (lat: number) => {
    setActiveSynoptic(setup([], { latitudeDeg: lat }));
    let good = 0;
    let all = 0;
    for (let n = 0; n < 40; n++) {
      const s = generateSynopticSystems({ count: 1, latitudeDeg: lat });
      const low = s.centers[0];
      const front = s.fronts.find((f) => f.kind === "cold");
      if (!front) continue;
      const air = new PatternSampler({ ...s, centers: [], marine: false, jetstream: false });
      const pole = Math.sign(lat);
      all++;
      // Well west of the low on the side of the equator it is cold, just east of the front it is not.
      const mid = front.points[2];
      if (air.sample(mid.x - 0.12, mid.y + 0.02 * pole, 200).dTheta < -4 && air.sample(mid.x + 0.06, mid.y - 0.03 * pole, 200).dTheta > -2 && (low.y - mid.y) * pole > 0) good++;
    }
    return `${good}/${all}`;
  };
  const [north, down] = [south(45), south(-35)];
  check([north, down].every((r) => r.split("/")[0] === r.split("/")[1]), `generated lows trail a cold front with the cold air to its west, north (${north}) and south (${down}) of the equator`);
}

// ── Each front has its own strength ─────────────────────────────────────
{
  const two = (a?: number, b?: number, kind: FrontKind = "cold") =>
    new PatternSampler(setup([{ ...line(kind, 0.3), force: a }, { ...line("warm", 0.7), force: b }]));
  const cold = (s: PatternSampler) => s.sample(0.1, 0.5, 200).dTheta;
  const ahead = (s: PatternSampler) => s.sample(0.9, 0.5, 200).dTheta;
  const [plain, one, weak, strong] = [two(), two(1, 1), two(0.25, 1), two(2, 1)];
  check(cold(plain) === cold(one) && Math.abs(cold(strong) / cold(one) - 2) < 0.05 && Math.abs(cold(weak) / cold(one) - 0.25) < 0.05,
    `the slider of a front scales its cold air (${[weak, one, strong].map((s) => cold(s).toFixed(1)).join(", ")} K at 25, 100 and 200 %)`);
  check(Math.abs(ahead(weak) - ahead(strong)) < 0.05, "and leaves the other front alone");
  const dry = two(2, 1, "dryline").sample(0.2, 0.5, 200).qScale;
  check(dry > 0.05 && dry < two(1, 1, "dryline").sample(0.2, 0.5, 200).qScale, `the strongest dryline still has some vapour (${dry.toFixed(2)})`);
}

// ── In the running simulation ───────────────────────────────────────────
const g = new Grid3D({ nx: 60, ny: 24, nz: 20, zTop: 12000, xExtent: 120e3, yExtent: 48e3 });
setToggles({ enableRadiation: false });
function start(s: SynopticSetup): FluidSolver {
  const solver = new FluidSolver(g);
  const dry = defaultSounding(12000, 25).map((l) => ({ ...l, Td: l.Td - 12 }));
  solver.rebuild(g, dry, { bubbleStrength: 0, synoptic: s });
  return solver;
}
const run = (s: FluidSolver, seconds: number) => {
  for (const end = s.time + seconds; s.time < end - 1;) s.step(20);
};
const lineAt = (j: number): number => {
  const y = j / (g.ny - 1);
  let best: MapPoint = { x: 0, y: 9 };
  for (const p of getActiveSynoptic().fronts[0].points) if (Math.abs(p.y - y) < Math.abs(best.y - y)) best = p;
  return best.x * 120;
};
/** Where the near-ground air is halfway between cold and warm (km), from the warm side. */
const airAt = (s: FluidSolver, j: number, half: number): number => {
  const a = groundAir(g, s.fields);
  let i = g.nx - 1;
  while (i > 0 && a.theta[i + j * g.nx] - s.fields.theta0[0] > half) i--;
  return ((i + 0.5) / (g.nx - 1)) * 120;
};

{
  const s = start(setup([line("cold", 0.25)]));
  run(s, 2400);
  const j = 12;
  const x = lineAt(j);
  const air = airAt(s, j, -3.5);
  check(x > 46 && x < 66, `a cold front crosses the map at about its speed (30 to ${x.toFixed(0)} km in 40 minutes)`);
  check(Math.abs(x - air) < 5, `its line stays on the change in the air (${x.toFixed(1)} and ${air.toFixed(1)} km)`);
  let up = 0;
  let where = 0;
  for (let i = 3; i < g.nx - 3; i++) {
    for (let k = 1; k < 6; k++) {
      const w = s.fields.w[g.wIdx(i, j, k)];
      if (w > up) { up = w; where = (i / (g.nx - 1)) * 120; }
    }
  }
  check(up > 0.15 && up < 15 && Math.abs(where - x) < 10, `the warm air climbs over the cold air at the line (${up.toFixed(2)} m/s at ${where.toFixed(0)} km)`);
}
{
  // Half and double strength, then the slider moved while it runs.
  const lift = (s: FluidSolver) => s.fields.w.reduce((a, w) => Math.max(a, w), 0);
  const behind = (s: FluidSolver) => groundAir(g, s.fields).theta[3 + 12 * g.nx] - s.fields.theta0[0];
  const half = setup([{ ...line("cold", 0.4), force: 0.5 }], { moveSpeed: 20 });
  let s = start(half);
  run(s, 1200);
  const weak = { up: lift(s), cold: behind(s), seen: getActiveSynoptic().fronts[0].strength! };
  const now = getActiveSynoptic();
  s.setSynoptic({ ...now, fronts: now.fronts.map((f) => ({ ...f, force: 2 })) });
  const turned = behind(s);
  s = start(setup([{ ...line("cold", 0.4), force: 2 }], { moveSpeed: 20 }));
  run(s, 1200);
  const strong = { up: lift(s), cold: behind(s), seen: getActiveSynoptic().fronts[0].strength! };
  check(strong.up > 1.3 * weak.up && strong.cold < 3 * weak.cold && strong.up < 25,
    `a stronger front is colder and lifts more (${weak.cold.toFixed(1)} K and ${weak.up.toFixed(2)} m/s at 50 %, ${strong.cold.toFixed(1)} K and ${strong.up.toFixed(2)} m/s at 200 %)`);
  check(Math.abs(weak.seen - 1) < 0.3 && Math.abs(strong.seen - 1) < 0.3, `and both keep their own strength (${weak.seen.toFixed(2)} and ${strong.seen.toFixed(2)} of it)`);
  check(Math.abs(turned / weak.cold - 4) < 0.5, `moving the slider during a run acts at once (${weak.cold.toFixed(1)} to ${turned.toFixed(1)} K)`);
}
{
  const s = start(setup([line("stationary", 0.5)]));
  run(s, 2400);
  const x = lineAt(12);
  const air = airAt(s, 12, -2);
  check(Math.abs(x - 60) < 6 && Math.abs(air - x) < 6, `a stationary front stays put, and its air with it (line ${x.toFixed(1)}, air ${air.toFixed(1)} km)`);
}
{
  // A storm's pool of cold air reaches a little past the southern half of the front.
  const s = start(setup([line("cold", 0.25)]));
  for (let k = 0; k < 3; k++) {
    for (let j = 0; j < 10; j++) for (let i = 10; i < 18; i++) s.fields.theta[g.idx(i, j, k)] = s.fields.theta0[k] - 11;
  }
  run(s, 1800);
  const [south, north] = [lineAt(5), lineAt(19)];
  check(south > north + 3, `a pool of colder air pushes its part of the front ahead (${south.toFixed(0)} against ${north.toFixed(0)} km)`);
}
{
  // The front loses its contrast when the air behind it warms.
  const s = start(setup([line("cold", 0.5)], { moveSpeed: 10 }));
  for (let k = 0; k < g.nz; k++) for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
    const c = g.idx(i, j, k);
    s.fields.theta[c] += 0.7 * (s.fields.theta0[k] - s.fields.theta[c]);
  }
  run(s, 1800);
  const left = getActiveSynoptic().fronts[0].strength!;
  check(left < 0.8 && left > 0.2, `a front whose cold air has warmed weakens (${left.toFixed(2)} of its strength after half an hour)`);
}

// ── A cold front that catches up ────────────────────────────────────────
{
  const cold: DrawnFront = { id: "c", kind: "cold", enabled: true, points: [{ x: 0.3, y: 0.1 }, { x: 0.45, y: 0.4 }, { x: 0.58, y: 0.8 }] };
  const warm: DrawnFront = { id: "w", kind: "warm", enabled: true, points: [{ x: 0.9, y: 0.4 }, { x: 0.7, y: 0.5 }, { x: 0.45, y: 0.8 }] };
  const drawn = chartFronts([cold, warm]);
  const part = drawn.filter((f) => f.kind === "occluded");
  check(part.length === 1 && part[0].points.every((p) => p.y > 0.5) && drawn.some((f) => f.kind === "cold") && drawn.some((f) => f.kind === "warm"),
    `where a cold front has passed a warm front the chart shows an occluded front (${drawn.map((f) => f.kind).join(", ")})`);
}

{
  const apart = chartFronts([line("cold", 0.2), { ...line("warm", 0), points: [{ x: 0.9, y: 0.4 }, { x: 0.5, y: 0.5 }] }]);
  check(!apart.some((f) => f.kind === "occluded"), "and none before they have met");
}

// ── Generated systems, for two days ─────────────────────────────────────
{
  setPatternScale(200e3, 200e3, 300, 1e5, 2000);
  // The same systems every time the test runs.
  let seed = 1;
  Math.random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  setActiveSynoptic(generateSynopticSystems({ count: 2, latitudeDeg: 40 }));
  let most = 0;
  let step = 0;
  let last = new PatternSampler(getActiveSynoptic()).sample(0.5, 0.5, 200).dTheta;
  const seen = new Set<string>();
  for (let t = 0; t < 2 * 86400; t += 60) {
    advanceSynoptic(60);
    const s = getActiveSynoptic();
    for (const f of s.fronts) if (f.points.some((p) => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1)) seen.add(f.id);
    most = Math.max(most, s.fronts.length);
    const now = new PatternSampler(s).sample(0.5, 0.5, 200).dTheta;
    const passing = s.fronts.some((f) => f.points.some((p) => Math.hypot(p.x - 0.5, p.y - 0.5) < 0.2));
    if (!passing) step = Math.max(step, Math.abs(now - last));
    last = now;
  }
  check(seen.size >= 4 && most <= 12, `generated systems keep coming (${seen.size} fronts crossed the map, at most ${most} at once)`);
  check(step < 0.4, `and none of them comes or goes with a jump (at most ${step.toFixed(2)} K in a minute)`);
}

if (failures.length) {
  console.error(`FAIL: ${failures.length} check(s) failed`);
  process.exitCode = 2;
} else console.log("OK");
