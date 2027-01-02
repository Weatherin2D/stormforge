import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";

function benchCpu(
  label: string,
  nx: number,
  ny: number,
  nz: number,
  steps: number,
  dt: number,
): void {
  const g = new Grid3D({ nx, ny, nz, zTop: 12000 });
  const s = new FluidSolver(g);
  s.rebuild(g, defaultSounding(12000, Math.max(20, nz + 1)), {
    bubbleStrength: 4,
  });

  for (let i = 0; i < 3; i++) s.step(dt);

  const t0 = performance.now();
  for (let i = 0; i < steps; i++) s.step(dt);
  const t1 = performance.now();

  const st = s.cloudRainStats();
  const msPerStep = (t1 - t0) / steps;
  const cells = g.cellCount();
  console.log(
    `Benchmark ${label}: ${nx}×${ny}×${nz} (${(cells / 1e6).toFixed(2)}M cells) · ${steps}×${dt}s · ${msPerStep.toFixed(2)} ms/step · cloudMax=${st.cloudMax.toExponential(2)} rainMax=${st.rainMax.toExponential(2)}`,
  );
}

async function benchGpu(
  label: string,
  nx: number,
  ny: number,
  nz: number,
  steps: number,
  dt: number,
): Promise<void> {
  const g = new Grid3D({ nx, ny, nz, zTop: 12000 });
  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  if (!gpu.available) {
    const requireGpu = process.env.STORMFORGE_REQUIRE_WEBGPU === "1";
    console.log(`Benchmark ${label}: WebGPU unavailable — skipped`);
    if (requireGpu) process.exit(10);
    return;
  }
  gpu.rebuild(g, defaultSounding(12000, Math.max(20, nz + 1)), {
    bubbleStrength: 4,
  });
  if (!gpu.available) {
    console.log(
      `Benchmark ${label}: WebGPU rebuild failed (${gpu.initFailure}) — skipped`,
    );
    return;
  }

  for (let i = 0; i < 2; i++) await gpu.step(dt);

  const t0 = performance.now();
  for (let i = 0; i < steps; i++) await gpu.step(dt);
  await gpu.syncDisplay();
  const t1 = performance.now();

  const st = gpu.cloudRainStats();
  const msPerStep = (t1 - t0) / steps;
  const cells = g.cellCount();
  console.log(
    `Benchmark ${label}: ${nx}×${ny}×${nz} (${(cells / 1e6).toFixed(2)}M cells) · ${steps}×${dt}s · ${msPerStep.toFixed(2)} ms/step · cloudMax=${st.cloudMax.toExponential(2)} rainMax=${st.rainMax.toExponential(2)}`,
  );
}

console.log("Stormforge smoke benchmark (CPU):");
benchCpu("continental-proxy", 256, 256, 24, 30, 2);
benchCpu("cpu-fallback", 32, 32, 24, 60, 2);

console.log("Stormforge smoke benchmark (GPU):");
await benchGpu("gpu-64", 64, 64, 40, 30, 2);
await benchGpu("gpu-128x40", 128, 128, 40, 20, 2);
console.log("OK");
