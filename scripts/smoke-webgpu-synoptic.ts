/**
 * Air that changes strongly around the map must reach both solvers alike: the base air, the wind at
 * the edges, and the air inside. Runs in a window with a graphics card (npm run smoke-all -- --gpu synoptic).
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import type { SimFields } from "../src/sim/InitFromSounding";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { addLargeScaleFrame, FIELDS, type LargeScaleFrame } from "../src/sim/largeScale";
import { defaultSounding } from "../src/sim/thermo";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
}

const g = new Grid3D({ nx: 16, ny: 16, nz: 24, zTop: 12000, xExtent: 64000, yExtent: 64000 });
const DT = 30;
const END = 3600;
/** The change ends a little before the run, since the solvers look at the model at moments of their own. */
const CHANGED = 3000;

/** After 50 minutes 4 K warmer in the west and 2 K in the east, 1 g/kg moister and with 8 m/s more west wind. `wet`: with cloud and rain, too. */
function frame(time: number, wet = false): LargeScaleFrame {
  const n = 5;
  const data = new Float32Array(FIELDS * g.nz * n * n);
  const w = Math.min(1, time / CHANGED);
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const at = (f: number) => (f * g.nz + k) * n * n + j * n + i;
        data[at(0)] = 300 + 4 * k + w * (4 - i / 2);
        data[at(1)] = 0.004 + w * 0.001;
        if (wet && k > 3 && k < 10) data[at(6)] = 3e-4;
        if (wet && k < 8) data[at(7)] = 1e-4;
        data[at(2)] = data[at(4)] = 5 + 8 * w;
      }
    }
  }
  return { time, n, nz: g.nz, data };
}

const opts = () => ({ bubbleStrength: 0, largeScale: frame(0) });
const sounding = defaultSounding(12000, 41);

const cpu = new FluidSolver(g);
cpu.rebuild(g, sounding, opts());
const start = { theta0: cpu.fields.theta0.slice(), theta: cpu.fields.theta.slice(), u0: cpu.fields.u0.slice() };
for (const t of [CHANGED, END]) addLargeScaleFrame(frame(t));
for (let t = 0; t < END; t += DT) cpu.step(DT);

const gpu = new WebGPUBackend();
await gpu.whenReady();
if (!gpu.available) fail(`WebGPU unavailable (${gpu.initFailure ?? "unknown"})`);
gpu.rebuild(g, sounding, opts());
await gpu.whenShadersReady();
for (const t of [CHANGED, END]) addLargeScaleFrame(frame(t));
for (let t = 0; t < END; t += DT) await gpu.step(DT);
const errs = gpu.validationErrors();
if (errs.length) fail(errs[0]);
await gpu.syncFields();

const bad: string[] = [];
const say = (name: string, a: number, b: number, tol: number) => {
  const ok = Math.abs(a - b) <= tol;
  console.log(`${ok ? "ok  " : "BAD "} ${name}: ${a.toFixed(3)} and ${b.toFixed(3)} (limit ${tol})`);
  if (!ok) bad.push(name);
};
const mean = (a: Float32Array, k: number) => {
  let sum = 0;
  for (let i = k * g.nx * g.ny; i < (k + 1) * g.nx * g.ny; i++) sum += a[i];
  return sum / (g.nx * g.ny);
};
const wind = (f: SimFields, k: number) => {
  let sum = 0;
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) sum += f.u[g.uIdx(i, j, k)];
  return sum / (g.nx * g.ny);
};
say("base air warmed by, wanted and got", 3, cpu.fields.theta0[10] - start.theta0[10], 0.3);
say("base wind rose by, wanted and got", 8, cpu.fields.u0[10] - start.u0[10], 0.8);
if (!(mean(cpu.fields.theta, 10) - mean(start.theta, 10) > 0.3)) fail("warmer air did not come in");
// An hour of storm time apart, the two solvers differ by up to 0.2 K, 0.3 g/kg and 1 m/s without the model too.
for (const k of [2, 10, 18]) {
  say(`level ${k}, base temperature, processor and graphics card`, cpu.fields.theta0[k], gpu.fields.theta0[k], 0.01);
  say(`level ${k}, temperature inside`, mean(cpu.fields.theta, k), mean(gpu.fields.theta, k), 0.4);
  say(`level ${k}, vapour inside, g/kg`, 1000 * mean(cpu.fields.qv, k), 1000 * mean(gpu.fields.qv, k), 0.35);
  // At 30 minutes the winds are 0.1 to 0.3 m/s apart. Then cloud forms, and as the edges let the wind inside change freely, its chance differences show.
  say(`level ${k}, west wind inside`, wind(cpu.fields, k), wind(gpu.fields, k), 2);
}
const column = (f: SimFields) => {
  let sum = 0;
  for (let i = 0; i < g.nx * g.ny * 12; i++) sum += f.qc[i] + f.qi[i];
  return (1000 * sum) / (g.nx * g.ny);
};
const rain = (f: SimFields) => f.rainAccum.reduce((a, x) => a + x, 0) / f.rainAccum.length;

// Clouds and rain that drift in, and cloud that forms inside. Ten minutes: later on, storms of their own go their own ways.
const damp = sounding.map((l) => ({ ...l, Td: l.T - 0.5 }));
const cloudy = { bubbleStrength: 0, largeScale: frame(0, true) };
cpu.rebuild(g, damp, cloudy);
addLargeScaleFrame(frame(CHANGED, true));
for (let t = 0; t < 600; t += DT) cpu.step(DT);
gpu.rebuild(g, damp, cloudy);
await gpu.whenShadersReady();
addLargeScaleFrame(frame(CHANGED, true));
for (let t = 0; t < 600; t += DT) await gpu.step(DT);
await gpu.syncFields();
const rim = (f: SimFields, a: "qr") => {
  let sum = 0;
  for (let k = 0; k < 12; k++) for (let j = 1; j < g.ny - 1; j++) sum += f[a][g.idx(0, j, k)];
  return (1000 * sum) / (g.ny - 2);
};
if (!(rim(gpu.fields, "qr") > 0.01 && column(gpu.fields) > 0.2)) fail("no cloud or rain came in on the graphics card");
say("rain at the west edge, g/kg summed", rim(cpu.fields, "qr"), rim(gpu.fields, "qr"), 0.15 * rim(cpu.fields, "qr"));
say("cloud over the area, g/kg summed", column(cpu.fields), column(gpu.fields), 0.35 * column(cpu.fields) + 0.05);
say("rain, mm", rain(cpu.fields), rain(gpu.fields), 0.35 * rain(cpu.fields) + 0.02);
if (bad.length) fail(bad.join("; "));
console.log("OK");
