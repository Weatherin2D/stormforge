/**
 * Only real thunderstorms flash. Built clouds check the rule on both lightning
 * paths: warm cumulus, a weak shower with a little graupel, and a leftover
 * anvil stay quiet, a strong storm flashes at a realistic rate, a violent one
 * several hundred times a minute. The flashes that are really fired must keep
 * that rate at any frame length, without a cap, and spread over the storm.
 * Strong storms also send crawlers on in chains: how many and how long grow
 * with the storm, with no upper limit.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import type { LightningCandidate } from "../src/sim/FluidSolver";
import { brightness, course } from "../src/render/lightning";
import { drawStrength, newCharacter, stormPower, strengthRange, surge } from "../src/sim/stormCharacter";
import { FlashSpawner, chainLength, insideShare } from "../src/sim/flashSpawn";
import { assignStormLightning, thinnedOut } from "../src/sim/lightningStorms";
import { sampleProxyLightning } from "../src/sim/proxyLightning";
import { TFromTheta, defaultSounding } from "../src/sim/thermo";

const N = 32;
const g = new Grid3D({ nx: N, ny: N, nz: 40, zTop: 14000, xExtent: 32000, yExtent: 32000 });

interface Cloud { w: number; radius: number; qc?: number; qr?: number; qi?: number; qg?: number; top: number }

/** Flashes per minute on the charge-field path and on the graphics path. */
function flashes(cloud: Cloud): [number, number] {
  const s = new FluidSolver(g);
  s.rebuild(g, defaultSounding(14000, 41), { bubbleStrength: 0 });
  const f = s.fields;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        if (Math.hypot(i - 16, j - 16) > cloud.radius) continue;
        const id = i + N * (j + N * k);
        const tc = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
        if (tc < cloud.top || tc > 18) continue;
        f.w[g.wIdx(i, j, k)] = cloud.w;
        f.qc[id] = cloud.qc ?? 0;
        f.qr[id] = tc > 0 ? cloud.qr ?? 0 : 0;
        f.qi[id] = tc < -10 ? cloud.qi ?? 0 : 0;
        f.qg[id] = tc < 0 ? cloud.qg ?? 0 : 0;
      }
    }
  }
  // Give every column plenty of charge, so only the thunderstorm rule can say no.
  const raw = s as unknown as { charge: Float32Array; chargeCol: Float32Array };
  raw.chargeCol.fill(20);
  for (let id = 0; id < raw.charge.length; id++) raw.charge[id] = ((id / (N * N)) | 0) % 8 < 4 ? 10 : -10;
  const rate = (list: { rate: number }[]) => list.reduce((m, c) => Math.max(m, c.rate), 0);
  return [rate(s.sampleDisplayLightning()), rate(sampleProxyLightning(g, f).candidates)];
}

const cases: [string, Cloud, number, number][] = [
  ["fair-weather cumulus", { w: 6, radius: 2, qc: 1e-3, top: 0 }, 0, 0],
  ["warm rain shower", { w: 10, radius: 3, qc: 2e-3, qr: 3e-3, top: -5 }, 0, 0],
  ["icy cumulus, little graupel", { w: 8, radius: 2, qc: 1e-3, qr: 5e-4, qi: 1e-4, qg: 1e-4, top: -18 }, 0, 0],
  ["leftover anvil", { w: 0, radius: 10, qi: 1.5e-3, top: -55 }, 0, 0],
  ["ordinary thunderstorm", { w: 12, radius: 2, qc: 1e-3, qr: 2e-3, qi: 3e-4, qg: 2e-3, top: -45 }, 0.5, 15],
  ["severe thunderstorm", { w: 30, radius: 4, qc: 2e-3, qr: 4e-3, qi: 1e-3, qg: 6e-3, top: -55 }, 30, 90],
  ["violent supercell", { w: 60, radius: 6, qc: 3e-3, qr: 6e-3, qi: 2e-3, qg: 1e-2, top: -65 }, 400, 2500],
];
let bad = 0;
for (const [name, cloud, lo, hi] of cases) {
  const [cpu, gpu] = flashes(cloud);
  const ok = [cpu, gpu].every((r) => r >= lo && r <= hi) && Math.abs(cpu - gpu) < 0.01;
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${name}: ${cpu.toFixed(1)} and ${gpu.toFixed(1)} flashes/min, expected ${lo} to ${hi}`);
}

/** A round storm of the given rate, as columns that can flash. */
function round(rate: number): LightningCandidate[] {
  const cells: LightningCandidate[] = [];
  for (let j = 0; j < 9; j++) {
    for (let i = 0; i < 9; i++) {
      const product = rate * Math.exp(-((i - 4) ** 2 + (j - 4) ** 2) / 4);
      cells.push({ i, j, k: 12, endI: i, endJ: j, endK: 1, kind: "negcg", polarity: -1, rate, score: 5, stormId: 1, product });
    }
  }
  return cells;
}

/** Fires such a storm for some minutes, in steps of `dt` seconds, and counts its flashes. */
function fire(rate: number, minutes: number, dt: number) {
  const spawner = new FlashSpawner(Math.random, false);
  spawner.setCandidates(round(rate));
  let n = 0;
  let inside = 0;
  let near = 0;
  let pairs = 0;
  let last: { i: number; j: number } | null = null;
  for (let t = 0; t < minutes * 60; t += dt) {
    for (const hit of spawner.spawn(dt, 1000, 1000)) {
      n++;
      if (hit.inside) inside++;
      if (last) {
        pairs++;
        if (Math.hypot(hit.i - last.i, hit.j - last.j) < 1.1) near++;
      }
      last = hit;
    }
  }
  return { perMin: n / minutes, inside: inside / Math.max(1, n), near: near / Math.max(1, pairs) };
}
for (const [rate, minutes] of [[3, 400], [60, 60], [400, 15], [3000, 2]]) {
  for (const dt of [1 / 120, 0.05]) {
    const got = fire(rate, minutes, dt);
    // Five standard deviations of chance.
    const off = 5 * Math.sqrt(rate / minutes);
    const share = insideShare(rate);
    const ok = Math.abs(got.perMin - rate) < off && Math.abs(got.inside - share) < 0.05;
    if (!ok) bad++;
    console.log(`${ok ? "ok " : "BAD"} ${rate}/min in steps of ${(dt * 1000).toFixed(0)} ms: ${got.perMin.toFixed(1)}/min, ${(got.inside * 100).toFixed(0)}% inside the cloud`);
  }
}
const calm = fire(3, 400, 0.05).near;
const busy = fire(400, 15, 0.05).near;
if (!(busy < calm * 0.75)) bad++;
console.log(`${busy < calm * 0.75 ? "ok " : "BAD"} next flash on the same spot: ${(calm * 100).toFixed(0)}% in a calm storm, ${(busy * 100).toFixed(0)}% in a busy one`);
function check(ok: boolean, what: string): void {
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${what}`);
}

const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
const crawlers = (rate: number) => Array.from({ length: 4000 }, () => chainLength(rate));
const single = (rate: number) => crawlers(rate).filter((n) => n === 1).length / 4000;
const links = (rate: number) => mean(crawlers(rate).filter((n) => n > 1));
check(single(5) === 1 && single(30) > 0.6 && single(400) > 0.6, `most crawlers stay ordinary: ${(100 * single(30)).toFixed(0)}% at 30/min, ${(100 * single(400)).toFixed(0)}% at 400/min`);
check(links(30) > 2 && links(400) > 3 * links(30) && links(1e6) > 300, `the rest run on in chains: ${links(30).toFixed(1)} stretches at 30/min, ${links(400).toFixed(1)} at 400/min`);

// The stronger the storm, the stronger its flashes, and the wider the range between the weakest and the strongest.
const strengths = [3, 60, 2500].map((rate) => {
  const spawner = new FlashSpawner();
  spawner.setCandidates(round(rate));
  const got: number[] = [];
  let small = 0;
  while (got.length < 3000) for (const h of spawner.spawn(20 / rate, 1000, 1000)) {
    got.push(h.power ?? NaN);
    if (h.flicker) small++;
  }
  got.sort((a, b) => a - b);
  return { rate, low: got[150], mid: got[1500], high: got[2850], all: got.every((p) => p > 0), small };
});
check(strengths.every((s) => s.all), "every flash has a strength");
check(
  strengths.every((s, n) => !n || (s.mid > 1.12 * strengths[n - 1].mid && s.high - s.low > 1.3 * (strengths[n - 1].high - strengths[n - 1].low))),
  `strength and its range grow with the storm: ${strengths.map((s) => `${s.low.toFixed(2)} to ${s.high.toFixed(2)} at ${s.rate}/min`).join(", ")}`,
);
check(strengths[0].small === 0 && strengths[2].small > 900, `only violent storms flicker in their tops: ${strengths.map((s) => s.small).join(", ")} of 3000`);
check(strengthRange(stormPower(1e7)).strongest > 2 * strengthRange(stormPower(400)).strongest, "no ceiling on how strong");
const plus = Array.from({ length: 4000 }, () => drawStrength(1, "poscg")).sort((a, b) => a - b)[2000];
const minus = Array.from({ length: 4000 }, () => drawStrength(1, "negcg")).sort((a, b) => a - b)[2000];
check(plus > 1.25 * minus, `positive strikes are stronger: ${plus.toFixed(2)} against ${minus.toFixed(2)}`);

// No two storms of the same power flash alike, yet together they flash as often as their rate says.
const tempos = Array.from({ length: 300 }, () => {
  const spawner = new FlashSpawner();
  spawner.setCandidates(round(18));
  let n = 0;
  for (let t = 0; t < 600; t += 0.5) n += spawner.spawn(0.5, 1000, 1000).length;
  return n / 10;
}).sort((a, b) => a - b);
check(Math.abs(mean(tempos) - 18) < 1.5, `on average as often as they should: ${mean(tempos).toFixed(1)}/min for 18/min`);
check(tempos[270] > 1.6 * tempos[30], `storms differ: ${tempos[30].toFixed(0)} to ${tempos[270].toFixed(0)}/min at the same power`);

/** How far storms of this rate swing round their usual pace, over ten minutes. */
function swings(rate: number): number {
  let sum = 0;
  for (let n = 0; n < 400; n++) {
    const who = newCharacter(0, 0, 0, rate, Math.random);
    const pace = Array.from({ length: 300 }, (_, k) => surge(who, k * 2));
    if (pace.some((p) => p < 0)) return NaN;
    sum += mean(pace.map((p) => (p - 1) ** 2));
  }
  return Math.sqrt(sum / 400);
}
const weakSwing = swings(5);
const strongSwing = swings(1500);
check(weakSwing > 0.3 && strongSwing < 0.6 * weakSwing, `lulls and surges: ${(100 * weakSwing).toFixed(0)}% in a weak storm, ${(100 * strongSwing).toFixed(0)}% in a violent one`);
// And the flashes really follow it: far more of them in the surges than in the lulls.
{
  let high = 0;
  let low = 0;
  for (let n = 0; n < 60; n++) {
    const spawner = new FlashSpawner();
    spawner.setCandidates(round(19));
    const who = (spawner as unknown as { known: Parameters<typeof surge>[0][] }).known[0];
    for (let t = 0.5; t < 600; t += 0.5) {
      const count = spawner.spawn(0.5, 1000, 1000).length;
      const pace = surge(who, t);
      if (pace > 1.2) high += count / pace;
      else if (pace < 0.8) low += count;
    }
  }
  check(high > 1.3 * low && low > 0, "flashes come in the surges and hold off in the lulls");
}

// A storm keeps its character while it drifts, whatever number it gets.
{
  const spawner = new FlashSpawner();
  const seen = new Set<unknown>();
  for (let n = 0; n < 30; n++) {
    spawner.setCandidates(round(30).map((c) => ({ ...c, i: c.i + n, stormId: n + 1 })));
    spawner.spawn(1, 1000, 1000);
    for (const who of (spawner as unknown as { known: unknown[] }).known) seen.add(who);
  }
  check(seen.size === 1, "a drifting storm stays the same storm");
}

// Return strokes: the leader comes down, the light runs up, and before every later stroke a dart leader comes down.
{
  let rising = 0;
  let wrong = 0;
  let darts = 0;
  let many = 0;
  let few = 0;
  for (let n = 0; n < 400; n++) {
    const strike = { kind: "negcg", x: 0, y: 0, z: 5000, endX: 0, endY: 0, endZ: 0, seed: n } as unknown as Parameters<typeof course>[0];
    const c = course(strike, Math.random);
    // Nothing may still be lit when the flash is over, or it would go off like a lamp.
    if (brightness(c, true, c.end - 1).main > 0.01) wrong++;
    many += course(strike, Math.random, 0, 1.6).strokes.length;
    few += course(strike, Math.random, 0, 0.6).strokes.length;
    for (const [k, s] of c.strokes.entries()) {
      const at = (share: number) => brightness(c, true, s.at + share * (s.rise ?? 0));
      if (at(0.2).front < at(0.7).front && at(0.7).front < 1 && at(1.01).front === 1) rising++;
      else wrong++;
      if (k && s.dart && brightness(c, true, s.at - s.dart * 0.2).dart > brightness(c, true, s.at - s.dart * 0.8).dart) darts++;
      if (k && s.at - c.strokes[k - 1].at < 50) wrong++;
    }
  }
  check(wrong === 0 && rising > 400, `every stroke runs up from the ground: ${rising} of them`);
  check(darts > 300, `later strokes follow a dart leader: ${darts}`);
  check(many > 1.4 * few, `strikes of strong storms flicker longer: ${(many / 400).toFixed(1)} strokes against ${(few / 400).toFixed(1)}`);
}

// A crawler never hangs in the sky unchanged: every tenth of a second its light differs, until it is gone.
{
  let stuck = 0;
  for (let n = 0; n < 200; n++) {
    const c = course({ kind: "SPIDER" } as unknown as Parameters<typeof course>[0], Math.random, 12);
    for (let t = c.leader; t < c.end - 100; t += 20) {
      const { main: now, front } = brightness(c, false, t);
      // A pulse on its way along it is change enough.
      if (now > 0.02 && front === 1 && [25, 50, 75, 100].every((d) => Math.abs(brightness(c, false, t + d).main - now) < 0.01 * now && brightness(c, false, t + d).front === 1)) stuck++;
    }
  }
  check(stuck === 0, `crawlers keep changing until they are gone (${stuck} standstills)`);
}
// A large map looks at every second column only. One cloud must still be one storm there, and a sky full of storms
// must not hold up the page.
{
  const n = 256;
  const big = new Grid3D({ nx: n, ny: n, nz: 8, zTop: 14000, xExtent: 200000, yExtent: 200000 });
  const sky = (apart: number, cloudy: (i: number, j: number) => boolean): LightningCandidate[] => {
    const out: LightningCandidate[] = [];
    for (let j = 0; j < n; j += apart) {
      for (let i = 0; i < n; i += apart) if (cloudy(i, j)) out.push({ ...round(600, 1)[0], i, j, endI: i, endJ: j, product: 600, score: 600, stormId: 0 });
    }
    return out;
  };
  const storms = (list: LightningCandidate[]) => new Set(list.map((c) => c.stormId)).size;
  const two = (i: number, j: number) => Math.hypot(i - 60, j - 60) < 20 || Math.hypot(i - 180, j - 180) < 30;
  for (const apart of [1, 2]) {
    const found = storms(assignStormLightning(big, sky(apart, two), [], apart).candidates);
    check(found === 2, `two clouds are two storms with every ${apart === 1 ? "" : "second "}column looked at (${found})`);
  }
  for (const [name, cloudy] of [
    ["one cloud over the whole map", () => true],
    ["a thousand small storms", (i: number, j: number) => i % 8 < 3 && j % 8 < 3],
  ] as [string, (i: number, j: number) => boolean][]) {
    const all = assignStormLightning(big, sky(2, cloudy), [], 2).candidates;
    const few = thinnedOut(all, 1000);
    check(storms(few) === storms(all) && few.length <= 1000 + storms(all), `${name}: every storm stays in the sample (${few.length} of ${all.length} columns)`);
    const spawner = new FlashSpawner();
    const began = performance.now();
    let fired = 0;
    for (let round = 0; round < 3; round++) {
      spawner.setCandidates(thinnedOut(all, 4000));
      for (let frame = 0; frame < 30; frame++) fired += spawner.spawn(1 / 30, big.dx, big.dy).length;
    }
    const ms = performance.now() - began;
    // It was over a minute.
    check(ms < 8000, `${name}: ${fired} flashes in 3 s take ${ms.toFixed(0)} ms`);
  }
}

// Where a cloud has just flashed the next flash is less likely, as if every column had been weighed up.
{
  const spawner = new FlashSpawner();
  const row = Array.from({ length: 40 }, (_, i) => ({ ...round(600, 1)[0], i, j: 0, product: 100, score: 100, stormId: 1 }));
  spawner.setCandidates(row);
  const inner = spawner as unknown as { storms: unknown[]; recent: Map<number, unknown>; drain(x: number, y: number): void; pick(s: unknown, dx: number, dy: number): LightningCandidate };
  let close = 0;
  for (let k = 0; k < 20000; k++) {
    inner.recent.clear();
    inner.drain(10e6, 0);
    if (inner.pick(inner.storms[0], 1e6, 1e6).i === 10) close++;
  }
  // A tenth of the charge is left: 0.1 of 39.1.
  check(Math.abs(close / 20000 - 0.1 / 39.1) < 0.0015, `a drained column flashes as rarely as it should (${close} of 20000)`);
}
if (bad) {
  console.log("FAIL: lightning");
  process.exit(1);
}
console.log("OK");
