/**
 * How outside air comes into a run. It is uneven, as real air is, and goes on from the air the
 * run started with. A new sounding comes in gradually and in no straight line, and the
 * surroundings follow it. Storms can draw in air through every side.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { changeTime, defaultBoundarySoundings, edgeAir, advanceBoundaries, type DomainEdge } from "../src/sim/boundarySoundings";
import { setAdvanced, getAdvanced, setToggles } from "../src/sim/AdvancedSettings";
import { weismanKlemp } from "./weisman-klemp";
import type { SimBackend } from "../src/sim/SimBackend";

const N = 32;
const NZ = 20;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
const synoptic = { marine: false, latitudeDeg: 35, enabled: false, move: false, jetstream: false, fronts: [], centers: [] };

setToggles({ enableRadiation: false });
const g = new Grid3D({ nx: N, ny: N, nz: NZ, zTop: 14000, xExtent: N * 1000, yExtent: N * 1000 });
const gpu = onGpu ? new WebGPUBackend() : null;
await gpu?.whenReady();
const sim: SimBackend = gpu ?? new FluidSolver(g);
const moist = weismanKlemp(14000, 10);
const other = weismanKlemp(14000, 20, 81, { ground: 296, vapour: 0.009 });
sim.rebuild(g, moist, { bubbleStrength: 0, synoptic });
await gpu?.whenShadersReady();

const EDGES: DomainEdge[] = ["west", "east", "south", "north"];
const rim = (read: (edge: DomainEdge, along: number) => number) =>
  EDGES.map((edge) => Array.from({ length: N }, (_, a) => read(edge, a / (N - 1))));
const cell = (edge: DomainEdge, a: number) =>
  edge === "west" ? a * N : edge === "east" ? N - 1 + a * N : edge === "south" ? a : a + (N - 1) * N;
const mean = (x: ArrayLike<number>) => Array.from(x).reduce((a, b) => a + b, 0) / x.length;
const spread = (x: number[]) => { const m = mean(x); return Math.sqrt(mean(x.map((v) => (v - m) ** 2))); };

// The air a run starts with.
const qv = sim.fields.qv;
const ground = Array.from(qv.subarray(0, N * N), (x) => x * 1000);
console.log(`vapour near the ground: ${mean(ground).toFixed(2)} g/kg, differing by ${spread(ground).toFixed(2)}`);
check(spread(ground) > 0.15 && spread(ground) < 1, "the starting air is a little uneven");
const before = rim((edge, a) => edgeAir(edge, a, 0).qv * 1000);
const seam = Math.max(...EDGES.flatMap((edge, e) => before[e].map((q, a) => Math.abs(q - qv[cell(edge, a)] * 1000))));
check(seam < 0.5 * spread(ground) + 0.05, `the air outside goes on from it (largest step ${seam.toFixed(2)} g/kg)`);

/** Share of the differences of a layer that is the same along a whole row or column: near 1 for a straight line. */
function lines(field: Float32Array, k: number): number {
  const rows = new Float64Array(N);
  const cols = new Float64Array(N);
  let m = 0;
  for (let c = 0; c < N * N; c++) m += field[c + k * N * N] / (N * N);
  let all = 0;
  for (let c = 0; c < N * N; c++) {
    const d = field[c + k * N * N] - m;
    all += (d * d) / (N * N);
    rows[(c / N) | 0] += d / N;
    cols[c % N] += d / N;
  }
  return Math.max(mean(rows.map((x) => x * x)), mean(cols.map((x) => x * x))) / Math.max(1e-12, all);
}

// A new sounding while the run goes on.
await sim.step(60);
const base = { theta: sim.fields.theta0[0], qv: sim.fields.qv0[0] };
sim.setBoundarySoundings(defaultBoundarySoundings(other));
const now = rim((edge, a) => edgeAir(edge, a, 0).qv * 1000);
const jump = Math.max(...now.flatMap((row, e) => row.map((q, a) => Math.abs(q - before[e][a]))));
check(jump < 1, `the edges do not switch at once (largest step ${jump.toFixed(2)} g/kg)`);
const kLow = Math.round(g.lv.faceOf(1000));
let straight = 0;
const minutes = onGpu ? 30 : 16;
for (let t = 0; t < minutes * 6; t++) {
  await sim.step(10);
  if (t % 12 !== 11) continue;
  await gpu?.syncFields();
  const level = sim.fields.w.subarray(kLow * N * N, (kLow + 1) * N * N);
  const size = spread(Array.from(level));
  const now = lines(sim.fields.w, kLow);
  console.log(`${(t + 1) / 6} min: draughts of ${size.toFixed(2)} m/s, ${now.toFixed(2)} of it in straight lines`);
  straight += now / Math.floor((minutes * 6) / 12);
}
console.log(`straight lines in the draughts: ${straight.toFixed(2)} on average`);
check(straight < 0.35, "the new air sets off no straight line");

// On with the outside air alone.
const time = changeTime(g.xExtent, g.yExtent);
for (let s = minutes * 60; s < 0.8 * time; s += 60) advanceBoundaries(60);
const half = rim((edge, a) => edgeAir(edge, a, 0).theta);
check(Math.max(...half.map(spread)) > 0.5, "the change comes sooner at some places than at others");
const corner = [[0, 0, 2, 0], [0, N - 1, 3, 0], [1, 0, 2, N - 1], [1, N - 1, 3, N - 1]];
check(corner.every(([e, a, f, b]) => Math.abs(half[e][a] - half[f][b]) < 0.05), "the sides agree at the corners");
for (let s = 0; s < 1.8 * time; s += 60) advanceBoundaries(60);
const late = rim((edge, a) => edgeAir(edge, a, 0).theta);
const want = other[0].thetaK ?? NaN;
console.log(`air outside ${mean(late.flat()).toFixed(1)} K in the end`);
check(!Number.isFinite(want) || Math.abs(mean(late.flat()) - want) < 1, "in the end all of it is the new air");
for (let t = 0; t < 6; t++) await sim.step(10);
const f = sim.fields;
console.log(`surroundings: ${base.theta.toFixed(2)} to ${f.theta0[0].toFixed(2)} K, ${(base.qv * 1000).toFixed(2)} to ${(f.qv0[0] * 1000).toFixed(2)} g/kg`);
check(f.theta0[0] < base.theta - 0.3 && f.qv0[0] < base.qv - 2e-4, "the surroundings follow the new sounding");

// Even air is still to be had.
const was = getAdvanced().unevenAir;
setAdvanced({ unevenAir: 0 });
sim.rebuild(g, moist, { bubbleStrength: 0, synoptic });
const even = Array.from(sim.fields.qv.subarray(0, N * N), (x) => x * 1000);
check(spread(even) < 0.02, "without uneven air the run starts even");
setAdvanced({ unevenAir: was });

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
