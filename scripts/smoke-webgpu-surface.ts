/**
 * The GPU surface energy balance must match the CPU one: same ground
 * temperature, heat and vapour flux, drag, and boundary-layer depth, by
 * day and by night. Runs in Electron (npm run
 * smoke-webgpu-surface).
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import type { SimFields } from "../src/sim/types";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { GROUND_STRIDE } from "../src/sim/surfaceEnergyWgsl";
import { defaultSounding } from "../src/sim/thermo";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
}

const near = new Grid3D({
  nx: 16, ny: 16, nz: 40, zTop: 12000, xExtent: 32000, yExtent: 32000,
});
// Wide enough for morning at one end and noon at the other. Far wider cells than the card gets in the app.
const wide = new Grid3D({
  nx: 16, ny: 16, nz: 40, zTop: 12000, xExtent: 5000000, yExtent: 5000000,
});
let g = near;
const opts = {
  bubbleStrength: 0,
  synoptic: {
    marine: true, latitudeDeg: 35, enabled: true, jetstream: false,
    fronts: [], centers: [],
  },
};

const wind = (f: SimFields, s: number) => {
  const i = s % g.nx;
  const j = (s - i) / g.nx;
  return Math.hypot(
    0.5 * (f.u[g.uIdx(i, j, 0)] + f.u[g.uIdx(i + 1, j, 0)]),
    0.5 * (f.v[g.vIdx(i, j, 0)] + f.v[g.vIdx(i, j + 1, 0)]),
  );
};

const gpu = new WebGPUBackend();
await gpu.whenReady();
if (!gpu.available) fail(`WebGPU unavailable (${gpu.initFailure ?? "unknown"})`);

const bad: string[] = [];
// The third case is a two hour day, where the ground has to keep up with a fast sun. Its steps
// are as long as the GPU then waits between two updates of the ground.
for (const [hour, diurnalSpeed, dt] of [[12, 1, 120], [23, 1, 120], [15, 12, 30], [8, 1, 120]]) {
  const far = hour === 8;
  g = far ? wide : near;
  // The CPU rebuild reseeds the ground mottling; the GPU then reuses it.
  const cpu = new FluidSolver(g);
  const rad = { latitudeDeg: 35, month: 7, solarHour: hour, diurnalSpeed };
  cpu.hydrostatic = gpu.hydrostatic = "off";
  cpu.rebuild(g, defaultSounding(12000, 41), opts);
  cpu.setRadiation(rad);
  gpu.rebuild(g, defaultSounding(12000, 41), opts);
  await gpu.whenShadersReady();
  gpu.setRadiation(rad);
  // One step from identical air isolates the ground code. After half an hour
  // small differences in the wind solvers add up, so the limits are wider.
  // On the short day the sun sets after 20 minutes, and storms rise that are never quite alike: stop while it is afternoon.
  let done = 0;
  for (const [steps, slack] of far ? [[1, 1]] : [[120 / dt, 1], [(diurnalSpeed > 1 ? 300 : 1800) / dt, 1.5]]) {
    for (; done < steps; done++) {
      cpu.step(dt);
      await gpu.step(dt);
    }
  const errs = gpu.validationErrors();
  if (errs.length) fail(errs[0]);
  const G = await gpu.readGround();
  await gpu.syncFields();
  const st = cpu.surfaceState!;
  const cols = g.nx * g.ny;
  const rows: [string, (s: number) => number, (s: number) => number, number][] = [
    ["skin temperature K", (s) => st.ts[s], (s) => G[s * GROUND_STRIDE], 0.3],
    ["sensible heat W/m2", (s) => st.sh[s], (s) => G[s * GROUND_STRIDE + 4], 6],
    ["latent heat W/m2", (s) => st.lh[s], (s) => G[s * GROUND_STRIDE + 7], 6],
    ["drag mm/s", (s) => st.cdU[s] * 1000, (s) => G[s * GROUND_STRIDE + 6] * 1000, 1],
    ["mixed layer m", (s) => st.zi[s], (s) => G[s * GROUND_STRIDE + 5], 60],
    ["surface vapour g/kg", (s) => cpu.fields.qv[s] * 1000, (s) => gpu.fields.qv[s] * 1000, 0.25],
    ["surface wind m/s", (s) => wind(cpu.fields, s), (s) => wind(gpu.fields, s), 0.3],
    ["surface air theta K", (s) => cpu.fields.theta[s], (s) => gpu.fields.theta[s], 0.12],
  ];
  if (far) {
    let least = Infinity;
    let most = 0;
    for (let s = 0; s < cols; s++) {
      least = Math.min(least, G[s * GROUND_STRIDE]);
      most = Math.max(most, G[s * GROUND_STRIDE]);
    }
    if (most - least < 8) bad.push(`the ground of a wide map is the same everywhere (${least.toFixed(1)} to ${most.toFixed(1)} K)`);
  }
  for (const [name, a, b, tol] of rows) {
    let err = 0;
    let ma = 0;
    let mb = 0;
    for (let s = 0; s < cols; s++) {
      if (!Number.isFinite(b(s))) fail(`${name} is not finite`);
      err += Math.abs(a(s) - b(s)) / cols;
      ma += a(s) / cols;
      mb += b(s) / cols;
    }
    console.log(
      `${hour}h +${(steps * dt) / 60}min ${name}: CPU ${ma.toFixed(2)} GPU ${mb.toFixed(2)} mean error ${err.toFixed(2)} (limit ${(tol * slack).toFixed(2)})`,
    );
    if (err > tol * slack) bad.push(`${hour}h +${(steps * dt) / 60}min ${name} differs by ${err.toFixed(2)}`);
  }
  }
}
if (bad.length) fail(bad.join("; "));
console.log("OK");
