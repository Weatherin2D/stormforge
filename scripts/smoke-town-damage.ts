/** Storms in a city: what breaks, which suburbs go dark, and how all of it is mended. */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields } from "../src/sim/InitFromSounding";
import { StormMemory, pathLines, type StormMarks } from "../src/sim/damage";
import { PART, buildCell, emptyBuilt } from "../src/town/buildings";
import { layDebris } from "../src/town/debris";
import { HOLD, LIMITS, TownHarm, mended } from "../src/town/harm";
import { FLAT, planRoads } from "../src/town/plan";
import { newTown } from "../src/town/specs";

let bad = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad++;
};

const W = 12000;
const towns = [newTown(1, 0.5, 0.5, 1300)];
const plan = planRoads(towns, [], W, W);
const fresh = () => new TownHarm(towns, plan.cells);
const track = (wind: number, y: number, t0 = 200) => ({ id: 1, spin: 1, onGround: false, points: Array.from({ length: 61 }, (_, i) => ({ x: 4300 + 55 * i, y, t: t0 + 4 * i, wind, width: 400 })) }) as never;
const storm = (tracks: never[], marks: StormMarks | null = null) => ({ lines: pathLines(tracks, 0, 0, W, W), marks, spanX: W, spanZ: W });
const ALL = 1e6;
const darkAt = (h: TownHarm, t: number) => h.circuits.filter((_, k) => h.power(k, t) < 0.5).length;

const h = fresh();
const n = h.circuits.length;
check(n >= 5 && h.circuits.every((c) => c.count > 50), `${n} circuits: the suburbs and the sides of the city between them`);
check(h.state(towns, 0).length === 0 && darkAt(h, 0) === 0, "before the storm all is whole and lit");
h.update(storm([track(70, 5850)]), 500, ALL);
const dark = darkAt(h, 500);
check(dark > 0 && dark < n, `a tornado blacks out ${dark} of ${n} suburbs, the rest stays lit`);
check(darkAt(h, 150) === 0 && h.at(0, 150, 150).gust === 0, "and nothing is broken before it came, when a run is played back");
const hit = h.at(0, 150, 445);
check(hit.gust > 50 && h.at(0, 1100, 445).gust === 0, `${hit.gust.toFixed(0)} m/s in its path, none a kilometre away`);
const s = h.state(towns, 500)[0];
check(s.broken > 0.01 && s.broken < 0.4 && s.dark.length === dark, `${(100 * s.broken).toFixed(0)}% of the city is damaged`);

const until = (f: (t: number) => boolean) => {
  let t = 500;
  while (!f(t) && t < 1e5) t += 30;
  return t;
};
const lit = until((t) => darkAt(h, t) === 0);
const whole = until((t) => h.state(towns, t).length === 0);
check(lit < whole && lit > 800 && whole < 500 + 3700, `power is back after ${((lit - 500) / 60).toFixed(0)} min, the last building after ${((whole - 500) / 60).toFixed(0)} min`);
const steps = [600, 1200, 1800, 2400, 3000].map((t) => h.at(0, 150, t).gust);
check(steps.every((g, k) => !k || g <= steps[k - 1]) && steps[4] < steps[0], "every repair only goes forward");
h.update(storm([track(70, 5850), { ...(track(70, 5850, 6000) as object), id: 2 } as never]), 6300, ALL);
check(darkAt(h, 6300) > 0 && h.at(0, 150, 6300).gust > 50, "a second storm as strong as the first breaks it again");
h.clear();
check(!h.hurt && h.state(towns, 6300).length === 0 && h.data.every((v) => v === 0), "the switch makes everything whole");

const never = fresh();
never.setPace("never", 0);
never.update(storm([track(70, 5850)]), 500, ALL);
check(darkAt(never, 1e8) === dark && never.at(0, 150, 1e8).gust === never.at(0, 150, 500).gust, "without repairs it stays as it is");
const slow = fresh();
slow.update(storm([track(70, 5850)]), 500, ALL);
const before = slow.at(0, 150, 2000).gust;
slow.setPace("real", 2000);
check(Math.abs(slow.at(0, 150, 2000).gust - before) < 0.01 && slow.at(0, 150, 90000).gust > before * 0.9, "another pace keeps what is mended and goes on from there");

// Wind and hail from the grid, on its way through the worker's memory.
const grid = new Grid3D({ nx: 24, ny: 24, nz: 8, zTop: 8000, xExtent: W, yExtent: W });
const f = createFields(grid);
const memory = new StormMemory();
const gale = (speed: number, t: number) => {
  f.u.fill(speed);
  memory.observe(grid, f, t, null);
  return memory.take();
};
const g = fresh();
check(gale(20, 10) === null, "a stiff breeze is no news");
g.update(storm([], gale(26, 20)), 20, ALL);
check(darkAt(g, 20) === 0, "26 m/s cuts no power");
g.update(storm([], gale(36, 90)), 90, ALL);
const some = darkAt(g, 90);
check(some > 0 && some < n, `gusts of 36 m/s black out ${some} of ${n} suburbs`);
check(gale(36, 100) === null && gale(36, 200) !== null, "a storm that goes on is told once a minute");
const again = until((t) => darkAt(g, t) === 0 && g.state(towns, t).length === 0);
g.update(storm([], gale(36, again + 60)), again + 60, ALL);
check(darkAt(g, again + 60) > 0, "the same wind after the repairs cuts the power again");
const ice = new Float32Array(576).fill(70);
f.u.fill(0);
const icy = new StormMemory();
icy.observe(grid, f, 10, ice);
const k = fresh();
k.update(storm([], icy.take()), 10, ALL);
check(k.at(0, 0, 10).hail > 60 && k.state(towns, 10)[0].dark.length === 0, "hail breaks windows and roofs but no power lines");

// Repairs, buildings, debris.
check(mended(80, 0, 1e4, 1e5) < mended(40, 0, 1e4, 1e5) && mended(80, 0, 1e5, 1e5) === 1, "a ruin takes longer than a few tiles");
const order = [LIMITS.house, LIMITS.light, LIMITS.block, LIMITS.tower];
check(order.slice(0, 3).every((l) => l.glass[0] < l.roof && l.cover[0] < l.roof && l.roof < l.walls[0] + 1) && LIMITS.block.roof > LIMITS.house.roof, "windows and tiles go before roofs, roofs before walls");
const built = emptyBuilt();
for (const c of plan.cells) buildCell(c, { town: towns[0], clear: plan.clear }, built);
const parts = Object.values(built.parts).flatMap((p) => Array.from({ length: p.length / PART }, (_, q) => p.slice(q * PART, (q + 1) * PART)));
check(parts.every((p) => p.length === PART && Number.isFinite(p[12]) && Math.hypot(p[12] - p[0], p[13] - p[2]) < 90), `all ${parts.length} solids know what they belong to`);
check([HOLD.house, HOLD.light, HOLD.block, HOLD.car, HOLD.fence].every((v) => parts.some((p) => p[14] === v)), "houses, sheds, blocks, cars and fences are told apart");
const at = (gust: number) => layDebris(built.footprints, () => ({ gust, way: 0 }), FLAT).parts.box.length;
check(at(35) === 0 && at(50) > 0 && at(80) > at(50), "stronger wind leaves more debris");

const start = performance.now();
const fast = fresh();
const made = performance.now();
fast.update(storm([track(85, 5850)]), 500, ALL);
console.log(`     map made in ${(made - start).toFixed(0)} ms, a whole tornado in ${(performance.now() - made).toFixed(0)} ms`);

if (bad) {
  console.error(`${bad} failed`);
  process.exitCode = 1;
}
