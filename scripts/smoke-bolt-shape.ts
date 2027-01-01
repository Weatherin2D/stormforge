/**
 * Bolts must look like lightning. A strike starts where it is told to, passes
 * the place where it leaves the cloud, and reaches the ground without a gap.
 * Its side branches hang in the air, point down rather than up, and are far
 * dimmer than the main channel. Weak strikes are warm, strong ones blue, and
 * the more air lies in between, the redder each of them gets.
 */
import { airBetween, airLoss, strikeColour, throughAir } from "../src/render/shaft/boltColour";
import { FIRST_FOOT, SHARED, SIDE, genBoltTree, type BoltPlan } from "../src/render/shaft/boltTree";

let bad = 0;
const check = (ok: boolean, what: string): void => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

const hill = (x: number, z: number) => 120 + 60 * Math.sin(x / 900) * Math.cos(z / 700);
const strike = (seed: number, strength: number, more: Partial<BoltPlan> = {}) =>
  genBoltTree({
    kind: "negcg", from: [0, 5200, 0], via: [[700, 1300, 300]], hidden: 1, to: [1100, hill(1100, 200), 200],
    strength, seed, cg: true, ground: hill, ...more,
  });

let most = 0, start = 0, foot = 0, gap = 0, buried = 0, sideEnds = 0, sides = 0, down = 0, dim = 0, branchy = 0, passes = 0, rooted = 0;
const N = 200;
for (let n = 0; n < N; n++) {
  const t = strike(n / N, 0.1 + (0.9 * n) / N);
  most = Math.max(most, t.segs.length);
  const main = t.segs.filter((q) => q.path === SHARED || q.path === FIRST_FOOT);
  start = Math.max(start, Math.hypot(main[0].ax, main[0].ay - 5200, main[0].az));
  const last = main[main.length - 1];
  foot = Math.max(foot, Math.abs(last.by - hill(last.bx, last.bz)));
  for (let i = 1; i < main.length; i++) gap = Math.max(gap, Math.hypot(main[i].ax - main[i - 1].bx, main[i].ay - main[i - 1].by, main[i].az - main[i - 1].bz));
  passes = Math.max(passes, Math.min(...main.map((q) => Math.hypot(q.bx - 700, q.by - 1300, q.bz - 300))));
  const side = t.segs.filter((q) => q.path === SIDE);
  if (side.length > 20) branchy++;
  if (t.exit >= 0 && t.exit <= 0.9 && t.segs.every((q) => q.root >= 0 && q.root <= 1 && q.root <= q.grown + 1e-6)) rooted++;
  const channel = main.reduce((a, q) => a + q.bright, 0) / main.length;
  for (const q of side) {
    sides++;
    if (q.by < hill(q.bx, q.bz) + 5) buried++;
    if (q.by < q.ay) down++;
    if (q.bright < channel * 0.7) dim++;
    if (!Number.isFinite(q.bx + q.by + q.bz + q.bright + q.width)) sideEnds++;
  }
}
check(most <= 208, `at most ${most} pieces (room for 208)`);
check(start < 1, `starts where it should (off by ${start.toFixed(1)} m)`);
check(passes < 400, `leaves the cloud where it should (off by at most ${passes.toFixed(0)} m)`);
check(foot < 40, `reaches the ground (off by at most ${foot.toFixed(1)} m)`);
check(gap < 1, `no gap in the main channel (${gap.toFixed(2)} m)`);
check(buried / sides < 0.03, `side branches end in the air (${((100 * buried) / sides).toFixed(1)}% touch the ground)`);
check(rooted === N, "every branch knows where it left the main channel");
check(sideEnds === 0, "every piece has a place, a width and a brightness");
check(down / sides > 0.6, `side branches mostly reach down (${((100 * down) / sides).toFixed(0)}%)`);
check(dim / sides > 0.9, `side branches are dimmer than the channel (${((100 * dim) / sides).toFixed(0)}%)`);
check(branchy / N > 0.5, `most strikes branch richly (${((100 * branchy) / N).toFixed(0)}%)`);

const a = strike(0.3, 0.5), b = strike(0.3, 0.5), c = strike(0.31, 0.5);
check(JSON.stringify(a.segs) === JSON.stringify(b.segs), "the same seed gives the same bolt");
check(JSON.stringify(a.segs) !== JSON.stringify(c.segs), "another seed gives another bolt");

for (const kind of ["poscg", "ic", "ca", "spider", "anvil", "ribbon", "bead", "sprite"] as const) {
  const t = genBoltTree({ kind, from: [0, 7000, 0], to: [3000, kind === "ca" ? 11000 : kind === "sprite" ? 60000 : 6500, 500], strength: 0.6, seed: 0.4, cg: false, ground: hill });
  check(t.segs.length > 3 && t.segs.length <= 208 && t.segs.every((q) => Number.isFinite(q.bx + q.by + q.bz + q.bright + q.width + q.born)), `${kind} draws ${t.segs.length} pieces`);
}

const blue = (q: readonly number[]) => q[2] / q[0];
const strengths = [0.05, 0.25, 0.45, 0.7, 1, 1.5].map((v) => blue(strikeColour(v)));
check(strengths.every((v, i) => i === 0 || v >= strengths[i - 1] * 0.7) && strengths[0] < 0.7 && strengths[4] > 3, `bluer the stronger (${strengths.map((v) => v.toFixed(2)).join(" ")})`);
const fars = [1, 5, 15, 40, 90].map((km) => blue(strikeColour(0.7).map((v, i) => v * throughAir(km * 1000, 2, 1500, 1)[i])));
check(fars.every((v, i) => i === 0 || v < fars[i - 1]) && fars[0] > 1.5 && fars[4] < 0.5, `redder the further (${fars.map((v) => v.toFixed(2)).join(" ")})`);
check(airBetween(0, 12000) < airBetween(0, 500), "less air on the way to high flashes");
check(airLoss(3)[0] > airLoss(1)[0], "haze swallows more");

if (bad) {
  console.error(`${bad} check(s) failed`);
  process.exitCode = 1;
} else console.log("bolt shapes and colours ok");
