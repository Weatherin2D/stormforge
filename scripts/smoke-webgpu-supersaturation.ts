/**
 * A sounding with dewpoints above its temperature must give the same cloud and
 * heat on the graphics card as on the processor. Runs in Electron.
 */
import "./even-air";
import { setToggles } from "../src/sim/AdvancedSettings";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
}

// The graphics card updates the ground less often, and the mixing that comes with it. That is not tested here.
setToggles({ enableRadiation: false });
const g = new Grid3D({ nx: 16, ny: 16, nz: 40, zTop: 12000, xExtent: 32000, yExtent: 32000 });
const sounding = defaultSounding(12000, 41).map((l) => (l.z > 900 && l.z < 2700 ? { ...l, Td: l.T + 3 } : l));
const opts = {
  bubbleStrength: 0,
  synoptic: { marine: false, latitudeDeg: 35, enabled: true, jetstream: false, fronts: [], centers: [] },
};
const gpu = new WebGPUBackend();
await gpu.whenReady();
if (!gpu.available) fail(`WebGPU unavailable (${gpu.initFailure ?? "unknown"})`);
const cpu = new FluidSolver(g);
cpu.rebuild(g, sounding, opts);
gpu.rebuild(g, sounding, opts);
await gpu.whenShadersReady();
const bad: string[] = [];
let done = 0;
for (const steps of [1, 10]) {
  for (; done < steps; done++) {
    cpu.step(2);
    await gpu.step(2);
  }
  const errs = gpu.validationErrors();
  if (errs.length) fail(errs[0]);
  await gpu.syncFields();
  for (const k of [2, 5, 7, 12]) {
    const mean = (a: Float32Array) => {
      let sum = 0;
      for (let id = k * 256; id < (k + 1) * 256; id++) sum += a[id] / 256;
      return sum;
    };
    for (const [name, key, scale, tol] of [["theta K", "theta", 1, 0.15], ["vapour g/kg", "qv", 1000, 0.1], ["cloud g/kg", "qc", 1000, 0.1]] as const) {
      const a = mean(cpu.fields[key]) * scale;
      const b = mean(gpu.fields[key]) * scale;
      console.log(`step ${steps} level ${k} ${name}: CPU ${a.toFixed(3)} GPU ${b.toFixed(3)}`);
      if (!(Math.abs(a - b) < tol)) bad.push(`step ${steps} level ${k} ${name}: ${a.toFixed(3)} and ${b.toFixed(3)}`);
    }
  }
}
if (bad.length) fail(bad.join("; "));
console.log("OK");
