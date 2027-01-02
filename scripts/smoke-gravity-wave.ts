/**
 * Buoyancy and pressure against theory: a gentle temperature wave in dry,
 * stable, still air must swing back at the internal gravity wave period
 * 2π / [N k / sqrt(k² + m² + 1/4H²)]. Run through electron-gpu-smoke it also
 * checks the GPU solver.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setAdvanced, setToggles } from "../src/sim/AdvancedSettings";
import type { SoundingLevel } from "../src/sim/thermo";

const G = 9.81, CP = 1004, RD = 287, P0 = 1e5;
const N = 0.01, L = 24000, H = 10000;
// Three waves long; only the middle one is measured, away from the open edges.
const g = new Grid3D({ nx: 72, ny: 24, nz: 24, zTop: H, xExtent: 3 * L, yExtent: L });

setToggles({
  enableRadiation: false, enableSponge: false, enableProfileNudge: false,
  enableWarmRain: false, enableColdMicro: false,
});
setAdvanced({ coriolisScale: 0, viscosityScale: 0.05 });

// Constant-N atmosphere with its exact hydrostatic pressure.
const levels: SoundingLevel[] = [];
for (let n = 0; n <= 80; n++) {
  const z = (n / 80) * H;
  const th = 300 * Math.exp((N * N * z) / G);
  const ex = 1 - ((G * G) / (CP * N * N * 300)) * (1 - Math.exp((-N * N * z) / G));
  levels.push({ z, p: P0 * ex ** (CP / RD), T: th * ex, Td: 150, u: 0, v: 0 });
}
const options = {
  bubbleStrength: 0,
  synoptic: { enabled: false, marine: false, latitudeDeg: 0, jetstream: false, fronts: [], centers: [] },
} as any;
const k = (2 * Math.PI) / L, m = Math.PI / H;
const mode = (i: number, kk: number) =>
  Math.cos(k * (i + 0.5) * g.dx) * Math.sin(m * (kk + 0.5) * g.dz);
const amp = (theta: Float32Array, base: Float32Array) => {
  let a = 0, b = 0;
  for (let kk = 0; kk < g.nz; kk++)
    for (let i = g.nx / 3; i < (2 * g.nx) / 3; i++) {
      const c = g.idx(i, g.ny / 2, kk);
      const q = mode(i, kk);
      a += (theta[c] - base[c]) * q;
      b += q * q;
    }
  return a / b;
};

const rho0 = levels[0].p / (RD * levels[0].T);
const top = levels[levels.length - 1];
const Hs = H / Math.log(rho0 / (top.p / (RD * top.T)));
const omega = (N * k) / Math.sqrt(k * k + m * m + 1 / (4 * Hs * Hs));
const period = (2 * Math.PI) / omega;
const dt = 8;
let failed = false;

async function check(name: string, s: FluidSolver | WebGPUBackend): Promise<void> {
  const gpu = s instanceof WebGPUBackend ? s : null;
  s.rebuild(g, levels, options);
  await gpu?.whenShadersReady();
  const base = Float32Array.from(s.fields.theta);
  for (let kk = 0; kk < g.nz; kk++)
    for (let j = 0; j < g.ny; j++)
      for (let i = 0; i < g.nx; i++)
        s.fields.theta[g.idx(i, j, kk)] += 0.2 * mode(i, kk);
  if (gpu) (gpu as any).uploadFields(gpu.fields, g, (gpu as any).b);
  const a0 = amp(s.fields.theta, base);
  let prev = a0, cross = 0, low = a0;
  const trace: string[] = [];
  for (let n = 1; n * dt <= 0.62 * period; n++) {
    await s.step(dt);
    await gpu?.syncFields();
    const a = amp(s.fields.theta, base);
    if (!cross && a <= 0) cross = (n - 1 + prev / (prev - a)) * dt;
    low = Math.min(low, a);
    prev = a;
    if (n % 8 === 0) trace.push(`${n * dt}s ${a.toFixed(3)}`);
  }
  console.log(name, "wave", trace.join("  "));
  const got = 4 * cross;
  const back = -low / a0;
  const ok = Math.abs(got / period - 1) < 0.05 && back > 0.8 && back < 1.05;
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}: period ${got.toFixed(0)} s, theory ${period.toFixed(0)} s; ` +
      `swings back to ${(100 * back).toFixed(0)} %`,
  );
}

await check("CPU", new FluidSolver(g));
if ((globalThis as any).navigator?.gpu) {
  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  await check("GPU", gpu);
}
if (failed) process.exit(1);
console.log("OK");
