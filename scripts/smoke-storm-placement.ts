/**
 * Storms must be able to start anywhere on the map, not only where the wind
 * leaves it. Uniform land, a sunny afternoon, no fronts, and the default
 * system motion. Runs on the CPU, or on the GPU inside Electron.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { defaultSounding } from "../src/sim/thermo";
import type { SimBackend } from "../src/sim/SimBackend";

const N = 32;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

const g = new Grid3D({ nx: N, ny: N, nz: 24, zTop: 12000, xExtent: 64000, yExtent: 64000 });
setToggles({ enableRadiation: true });
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
const gpu = onGpu ? new WebGPUBackend() : null;
await gpu?.whenReady();
const sim: SimBackend = gpu ?? new FluidSolver(g);
sim.setRadiation({ enabled: true, latitudeDeg: 35, month: 6, solarHour: 13, diurnalSpeed: 1 });
sim.rebuild(g, defaultSounding(12000, 41), {
  bubbleStrength: 0,
  synoptic: {
    marine: false, latitudeDeg: 35, enabled: true, move: true, moveSpeed: 35,
    jetstream: false, fronts: [], centers: [],
  },
});
await gpu?.whenShadersReady();

/** Means over quarters of the map, from the west (upwind) to the east. */
const quarters = (fn: (i: number, j: number) => number) => {
  const a = [0, 0, 0, 0];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) a[Math.floor((4 * i) / N)] += (4 * fn(i, j)) / (N * N);
  return a;
};
const spread = (a: number[]) => Math.max(...a) - Math.min(...a);
const show = (a: number[], d = 2) => a.map((x) => x.toFixed(d)).join(" ");

/** First time (min) each quarter has an updraft above 10 m/s. */
const start = [Infinity, Infinity, Infinity, Infinity];
for (let n = 1; n <= 450; n++) {
  await sim.step(10);
  if (n % 30) continue;
  await gpu?.syncFields();
  const f = sim.fields;
  for (let k = 1; k < g.nz; k++) {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const q = Math.floor((4 * i) / N);
        if (f.w[g.wIdx(i, j, k)] > 10) start[q] = Math.min(start[q], n / 6);
      }
    }
  }
  // Before the first storms, which bring cold air of their own.
  if (n === 60) {
    const th = quarters((i, j) => f.theta[i + j * N] - f.theta0[0]);
    const qv = quarters((i, j) => 1000 * (f.qv[i + j * N] - f.qv0[0]));
    const u = quarters((i, j) => f.u[g.uIdx(i, j, 0)]);
    console.log(`10 min: warming ${show(th)} K, vapour ${show(qv)} g/kg, wind ${show(u, 1)} m/s`);
    check(th[0] > 0.3, "the sun warms the ground air");
    check(spread(th) < 0.5, "the upwind side warms as much as the rest");
    check(spread(qv) < 1, "moisture is much the same across the map");
    check(Math.abs(u[0] - f.u0[0]) < 3, "system motion is not added to the wind");
  }
}
console.log(`first strong updraft by quarter: ${start.map((x) => x.toFixed(0)).join(" ")} min`);
check(start.every(Number.isFinite), "storms start in every quarter of the map");
check(spread(start.map((x) => Math.min(x, 1e3))) <= 15, "they start within 15 minutes of each other");

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
