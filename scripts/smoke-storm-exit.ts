/**
 * A storm has to leave the map freely. The same storm runs on a 40 km map and
 * on an 80 km map with the same cells. The larger map still holds the storm
 * after it has left the smaller one, so anything the edge throws back shows up
 * as a difference between the two. Runs on the CPU, or on the GPU in Electron.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { weismanKlemp } from "./weisman-klemp";
import type { SimBackend } from "../src/sim/SimBackend";

const N = 40;
const NZ = 32;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
setToggles({ enableRadiation: false });

interface Row { t: number; west: number; east: number; x: number; wWest: number; wEast: number; back: number }

/** Totals over the 40 km box in the middle of the map. */
async function run(n: number): Promise<Row[]> {
  const g = new Grid3D({ nx: n, ny: n, nz: NZ, zTop: 16000, xExtent: n * 1000, yExtent: n * 1000 });
  const gpu = onGpu ? new WebGPUBackend() : null;
  await gpu?.whenReady();
  const sim: SimBackend = gpu ?? new FluidSolver(g);
  // The wind carries this storm out through the east edge within the run.
  sim.rebuild(g, weismanKlemp(16000, 0), {
    bubbleStrength: 4,
    bubbleRadiusFrac: 0.12,
    synoptic: {
      marine: false, latitudeDeg: 35, enabled: false, move: false,
      jetstream: false, fronts: [], centers: [],
    },
  });
  await gpu?.whenShadersReady();
  const o = (n - N) / 2;
  const rows: Row[] = [];
  for (let s = 1; s <= 700; s++) {
    await sim.step(6);
    if (s % 50) continue;
    await gpu?.syncFields();
    const f = sim.fields;
    const r: Row = { t: s / 10, west: 0, east: 0, x: 0, wWest: 0, wEast: 0, back: 0 };
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const id = g.idx(i + o, j + o, k);
          const m = (f.rho0[k] * (f.qc[id] + f.qr[id]) * g.dx * g.dy * g.dz) / 1e9;
          const w = f.w[g.wIdx(i + o, j + o, k)];
          r.x += m * i;
          if (i < N / 2) { r.west += m; r.wWest = Math.max(r.wWest, w); }
          else { r.east += m; r.wEast = Math.max(r.wEast, w); }
        }
      }
    }
    r.x /= Math.max(1e-9, r.west + r.east);
    // Ground wind blowing back in through the exit edge, as a mean.
    for (let j = 0; j < N; j++) r.back += Math.max(0, -f.u[g.uIdx(N + o, j + o, 0)]) / N;
    rows.push(r);
  }
  return rows;
}

const [small, large] = [await run(N), await run(2 * N)];
const show = (r: Row) =>
  `water W ${r.west.toFixed(2)} E ${r.east.toFixed(2)} Mt at x ${r.x.toFixed(0)} km, updraft W ${r.wWest.toFixed(1)} E ${r.wEast.toFixed(1)}, back ${r.back.toFixed(1)}`;
small.forEach((r, i) => console.log(`${r.t} min\n   40 km map: ${show(r)}\n   80 km map: ${show(large[i])}`));

const total = (r: Row) => r.west + r.east;
const peak = Math.max(...small.map(total));
const last = small[small.length - 1];
const lastLarge = large[large.length - 1];
check(Math.max(...small.map((r) => r.wEast)) > 20, "a storm forms");
check(total(last) < Math.max(0.15 * peak, 1.5 * total(lastLarge)), "its cloud and rain leave the map");
check(small.every((r, i) => r.west < large[i].west + 0.1 * peak), "nothing comes back into the upwind half");
check(small.every((r, i) => r.wWest < large[i].wWest + 5), "no new updrafts start from the edge");

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
