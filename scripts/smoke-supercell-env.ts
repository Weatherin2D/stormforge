/**
 * A supercell environment with well-documented results. Over 40 minutes the
 * storm must grow a strong but not absurd updraft, rain out, and spread a cold
 * pool. Run through electron-gpu-smoke it checks the GPU solver instead.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { weismanKlemp } from "./weisman-klemp";

const g = new Grid3D({ nx: 40, ny: 40, nz: 32, zTop: 16000, xExtent: 40000, yExtent: 40000 });
setToggles({ enableRadiation: false });
const gpu = (globalThis as any).navigator?.gpu ? new WebGPUBackend() : null;
await gpu?.whenReady();
const s = gpu ?? new FluidSolver(g);
s.rebuild(g, weismanKlemp(16000), {
  bubbleStrength: 4,
  bubbleRadiusFrac: 0.12,
  synoptic: {
    marine: false, latitudeDeg: 35, enabled: false, jetstream: false,
    fronts: [], centers: [],
  },
});
await gpu?.whenShadersReady();

let peak = 0;
let cold = 0;
let area = 0;
let rain = 0;
for (let n = 1; n <= 400; n++) {
  await s.step(6);
  if (n % 50) continue;
  await gpu?.syncFields();
  const f = s.fields;
  const cols = g.nx * g.ny;
  const w = f.w.reduce((a, b) => Math.max(a, b), 0);
  peak = Math.max(peak, w);
  const low = Float32Array.from(f.theta.subarray(0, cols)).sort();
  const base = low[cols >> 1];
  cold = low[0] - base;
  area = (low.filter((t) => t < base - 1).length * g.dx * g.dy) / 1e6;
  rain = f.rainAccum.reduce((a, b) => Math.max(a, b), 0);
  const q = (a: Float32Array) => (1000 * a.reduce((x, y) => Math.max(x, y), 0)).toFixed(1);
  console.log(
    `run ${n / 10} min: updraft ${w.toFixed(1)} m/s, cold pool ${cold.toFixed(2)} K over ${area.toFixed(0)} km2, ` +
      `rain ${rain.toFixed(1)} mm, g/kg cloud ${q(f.qc)} rain ${q(f.qr)} snow ${q(f.qs)} graupel ${q(f.qg)} hail ${q(f.qh)}`,
  );
}

const problems: string[] = [];
if (!(peak > 20 && peak < 70)) problems.push(`updraft peak ${peak.toFixed(0)} m/s is outside 20 to 70`);
if (!(cold < -1.5 && cold > -12)) problems.push(`cold pool ${cold.toFixed(2)} K is outside -1.5 to -12`);
if (!(area > 40)) problems.push(`cold pool covers only ${area.toFixed(0)} km2`);
if (!(rain > 5)) problems.push(`only ${rain.toFixed(1)} mm of rain`);
if (problems.length) {
  console.error("FAIL: " + problems.join("; "));
  process.exit(1);
}
console.log("OK");
