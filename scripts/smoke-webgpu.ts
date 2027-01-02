/**
 * WebGPU smoke: device init, CFL + cold micro path, pack parity vs CPU presence.
 * When STORMFORGE_REQUIRE_WEBGPU=1 (Electron / browser host), a missing device
 * is a failure rather than a skip.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";
import { volumeDisplaySize } from "../src/sim/Grid3D";

const requireGpu =
  typeof window !== "undefined" ||
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.STORMFORGE_REQUIRE_WEBGPU === "1";

function fail(code: number, msg: string): never {
  console.error(`FAIL: ${msg}`);
  const proc = (globalThis as { process?: { exit?: (n: number) => void } }).process;
  if (proc?.exit) proc.exit(code);
  throw new Error(msg);
}

function finiteFields(label: string, values: ArrayLike<number>): void {
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) fail(5, `${label} NaN/Inf at ${i}`);
  }
}

function dump(label: string, stats: unknown, extra: unknown): void {
  console.log(`${label} ${JSON.stringify(stats)} ${JSON.stringify(extra)}`);
}

async function runCase(nx: number, ny: number, nz: number, steps: number, dt: number) {
  const g = new Grid3D({ nx, ny, nz, zTop: 12000 });
  const sounding = defaultSounding(12000, 25);
  const opts = { bubbleStrength: 4 };

  console.log(`Stormforge WebGPU smoke: starting CPU ${nx}x${ny}x${nz}`);
  const cpu = new FluidSolver(g);
  cpu.rebuild(g, sounding, opts);
  const tCpu0 = performance.now();
  for (let i = 0; i < steps; i++) cpu.step(dt);
  const cpuMs = performance.now() - tCpu0;
  const cpuStats = cpu.cloudRainStats();
  dump(`Stormforge WebGPU smoke (CPU ${nx}³-class):`, cpuStats, {
    ms: cpuMs.toFixed(1),
  });
  if (cpuStats.cloudMax <= 0 && cpuStats.rainMax <= 0) {
    fail(2, "CPU produced no cloud/rain");
  }

  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  if (!gpu.available) {
    if (requireGpu) fail(10, `WebGPU unavailable (${gpu.initFailure ?? "unknown"})`);
    console.log(
      `WebGPU unavailable (${gpu.initFailure ?? "unknown"}) — CPU is the solver.`,
    );
    return { skipped: true, cpuMs, gpuMs: 0 };
  }

  gpu.rebuild(g, sounding, opts);
  await gpu.whenShadersReady();
  if (!gpu.available) {
    fail(11, `WebGPU rebuild failed (${gpu.initFailure ?? "unknown"})`);
  }
  const shaderErrs = gpu.validationErrors();
  if (shaderErrs.length) {
    fail(12, `WebGPU validation: ${shaderErrs[0]}`);
  }

  console.log(`Stormforge WebGPU smoke: starting GPU ${nx}x${ny}x${nz}`);
  const tGpu0 = performance.now();
  for (let i = 0; i < steps; i++) await gpu.step(dt);
  await gpu.syncDisplay();
  const gpuMs = performance.now() - tGpu0;
  const runErrs = gpu.validationErrors();
  if (runErrs.length) {
    fail(13, `WebGPU run validation: ${runErrs[0]}`);
  }
  if (!gpu.didGpuStep()) fail(14, "GPU step never completed");
  if (!gpu.hasDisplayPack()) fail(15, "GPU display pack was not read back from device");

  const stats = gpu.cloudRainStats();
  const disp = volumeDisplaySize(g.nx, g.ny, g.nz);
  const pack = new Uint8Array(disp.nx * disp.ny * disp.nz * 4);
  gpu.packVolumeRGBA(pack);
  let nonzero = 0;
  let packMax = 0;
  let coldBytes = 0;
  let rainBytes = 0;
  for (let i = 0; i < pack.length; i += 4) {
    const m = Math.max(pack[i], pack[i + 1], pack[i + 2], pack[i + 3]);
    if (m > packMax) packMax = m;
    if (m) nonzero++;
    coldBytes += pack[i + 1];
    rainBytes += pack[i + 2];
  }
  dump(`Stormforge WebGPU smoke (GPU ${nx}x${ny}x${nz}):`, stats, {
    packBytes: pack.length,
    nonzero,
    packMax,
    coldBytes,
    rainBytes,
    ms: gpuMs.toFixed(1),
  });
  if (nonzero <= 0) {
    fail(3, "GPU display pack empty after steps");
  }
  if (stats.cloudMax > 2.5e-5 && packMax < 8) {
    fail(18, `GPU display pack stayed faint (max byte ${packMax}) while cloudMax=${stats.cloudMax}`);
  }
  if (stats.cloudMax <= 0 && stats.rainMax <= 0) {
    fail(4, "GPU cloud/rain stats zero while CPU had weather");
  }

  await gpu.syncFields();
  const fieldErrs = gpu.validationErrors();
  if (fieldErrs.length) {
    fail(16, `WebGPU readback validation: ${fieldErrs[0]}`);
  }
  finiteFields("theta", gpu.fields.theta);
  finiteFields("qc", gpu.fields.qc);
  finiteFields("w", gpu.fields.w);
  let gpuW = 0;
  let cpuW = 0;
  let gpuQc = 0;
  for (let i = 0; i < g.n; i++) {
    gpuW = Math.max(gpuW, Math.abs(gpu.fields.w[i]));
    cpuW = Math.max(cpuW, Math.abs(cpu.fields.w[i]));
    gpuQc = Math.max(gpuQc, gpu.fields.qc[i]);
  }
  if (gpuW < 0.05 && cpuW > 0.4) {
    fail(6, `GPU updraft stayed tiny (max|w|=${gpuW.toFixed(3)}) while CPU drafted`);
  }
  if (gpuQc <= 0 && cpuStats.cloudMax > 0) {
    fail(7, "GPU qc stayed zero after the bubble run");
  }
  let gpuWUp = 0;
  const nxy = g.nx * g.ny;
  for (let k = 1; k < g.nz; k++) {
    for (let s = 0; s < nxy; s++) {
      gpuWUp = Math.max(gpuWUp, Math.abs(gpu.fields.w[s + nxy * k]));
    }
  }
  if (gpuWUp < 0.05 && cpuW > 0.4) {
    fail(17, `GPU interior updraft stayed tiny (max|w|=${gpuWUp.toFixed(3)})`);
  }
  return { skipped: false, cpuMs, gpuMs };
}

const small = await runCase(32, 32, 24, 60, 2);
if (!small.skipped) {
  await runCase(64, 64, 40, 40, 2);
  const mid = await runCase(128, 128, 40, 20, 2);
  if (!mid.skipped && mid.gpuMs > mid.cpuMs * 1.15) {
    console.warn(
      `GPU 128-class step+display ${mid.gpuMs.toFixed(1)} ms vs CPU ${mid.cpuMs.toFixed(1)} ms`,
    );
    if (requireGpu) fail(8, "GPU 128-class step+pack was not faster than CPU");
  }
}
console.log("OK");
