/**
 * In very unstable air the edges of the map must not start storms of their own, beyond those that form anywhere.
 * One warm bubble makes a storm in the middle. Its outflow and waves reach the
 * edges, and used to set off a line of new storms there. Runs on the CPU, or on
 * the GPU in Electron. Where storms form is chance, so the graphics card does three runs.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { weismanKlemp } from "./weisman-klemp";
import type { SimBackend } from "../src/sim/SimBackend";

const N = 32;
const NZ = 22;
/** Cells from the edge that count as beside it: 4 km. */
const BESIDE = 4;
const MINUTES = 100;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;

setToggles({ enableRadiation: false });
const g = new Grid3D({ nx: N, ny: N, nz: NZ, zTop: 16000, xExtent: N * 1000, yExtent: N * 1000 });
const gpu = onGpu ? new WebGPUBackend() : null;
await gpu?.whenReady();
const sim: SimBackend = gpu ?? new FluidSolver(g);
const born: { t: number; i: number; j: number; edge: number }[] = [];
const RUNS = onGpu ? 3 : 1;
for (let run = 0; run < RUNS; run++) {
// 18 g/kg over 30 °C ground: CAPE near 3900 J/kg. The wind enters from the east below 1.6 km and from the west above.
sim.rebuild(g, weismanKlemp(16000, 12, 81, { ground: 303, vapour: 0.018 }), {
  bubbleStrength: 3,
  bubbleRadiusFrac: 0.18,
  synoptic: {
    marine: false, latitudeDeg: 35, enabled: false, move: false,
    jetstream: false, fronts: [], centers: [],
  },
});
await gpu?.whenShadersReady();

/** Strongest updraft of each column above 8 m/s is a storm; one that touches no storm of a minute ago is new. */
let before = new Uint8Array(N * N);
for (let s = 1; s <= (MINUTES * 60) / 10; s++) {
  await sim.step(10);
  if (s % 6) continue;
  await gpu?.syncFields();
  const w = sim.fields.w;
  const now = new Uint8Array(N * N);
  for (let k = 1; k < NZ; k++) for (let c = 0; c < N * N; c++) if (w[c + k * N * N] > 8) now[c] = 1;
  const seen = new Uint8Array(N * N);
  for (let c = 0; c < N * N; c++) {
    if (!now[c] || seen[c]) continue;
    const todo = [c];
    seen[c] = 1;
    let old = false;
    let x = 0;
    let y = 0;
    let n = 0;
    while (todo.length) {
      const e = todo.pop()!;
      const i = e % N;
      const j = (e - i) / N;
      x += i;
      y += j;
      n++;
      for (let b = Math.max(0, j - 3); b <= Math.min(N - 1, j + 3); b++) {
        for (let a = Math.max(0, i - 3); a <= Math.min(N - 1, i + 3); a++) {
          const z = a + b * N;
          if (before[z]) old = true;
          if (now[z] && !seen[z] && Math.abs(a - i) < 2 && Math.abs(b - j) < 2) {
            seen[z] = 1;
            todo.push(z);
          }
        }
      }
    }
    if (old) continue;
    const i = Math.round(x / n);
    const j = Math.round(y / n);
    born.push({ t: s / 6, i, j, edge: Math.min(i, j, N - 1 - i, N - 1 - j) });
  }
  before = now;
}
}
const beside = born.filter((b) => b.edge < BESIDE);
const show = (l: typeof born) => l.map((b) => `${b.t} min at ${b.i},${b.j}`).join("; ") || "none";
console.log(`new storms in the middle: ${show(born.filter((b) => b.edge >= BESIDE))}`);
console.log(`new storms beside an edge: ${show(beside)}`);
/** New storms per 1000 cells, as the strip beside the edges is smaller than the middle. */
const inner = (N - 2 * BESIDE) ** 2;
const middle = (1000 * (born.length - beside.length)) / inner / RUNS;
const edge = (1000 * beside.length) / (N * N - inner) / RUNS;
console.log(`per 1000 cells: ${middle.toFixed(1)} in the middle, ${edge.toFixed(1)} beside an edge`);
check(born.length - beside.length >= 3 * RUNS, "storms start in the middle of the map");
check(edge < (RUNS > 1 ? 1.6 : 2.5) * middle, "about as many start beside an edge as elsewhere");

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
