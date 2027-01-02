/**
 * Multi resolution on the graphics card: with thin layers at the ground and thick ones aloft a storm must grow
 * as it does on the processor, with the same rain, heat and picture. Runs in Electron.
 */
import "./even-air";
import { setToggles } from "../src/sim/AdvancedSettings";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D, volumeDisplaySize } from "../src/sim/Grid3D";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";

const bad: string[] = [];
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? "ok " : "BAD"} ${text}`);
  if (!ok) bad.push(text);
};
const near = (name: string, a: number, b: number, share: number, floor = 0) =>
  check(Math.abs(a - b) <= share * Math.max(Math.abs(a), Math.abs(b)) + floor, `${name}: processor ${a.toFixed(4)} graphics card ${b.toFixed(4)}`);

const STEP = 6;
const STEPS = 100;
for (const wrap of [false, true]) {
  setToggles({ enableRadiation: wrap });
  const g = new Grid3D({
    nx: 32, ny: 32, nz: 32, zTop: 16000, xExtent: 32000, yExtent: 32000, wrap,
    layers: { surfaceM: 80, fineM: 600, shape: 1.5, maxM: 1500, rounds: 8 },
  });
  const sounding = defaultSounding(16000, 65);
  const opts = { bubbleStrength: 4 };
  const cpu = new FluidSolver(g);
  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  for (const s of [cpu, gpu]) {
    s.setRadiation({ enabled: wrap, latitudeDeg: 35, month: 6, solarHour: 13, diurnalSpeed: 1 });
    s.rebuild(g, sounding, opts);
  }
  await gpu.whenShadersReady();
  if (!gpu.available) check(false, `graphics card: ${gpu.initFailure}`);
  const n = g.nx * g.ny;
  const sums = (f: typeof cpu.fields) => {
    const out = { water: 0, rain: 0, theta: 0, wMax: 0, low: 0, cloud: 0, div: 0 };
    for (let k = 0; k < g.nz; k++) {
      const m = (f.rho0[k] * g.lv.h[k]) / n;
      for (let id = k * n; id < (k + 1) * n; id++) {
        const cloud = f.qc[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
        out.water += m * (f.qv[id] + f.qr[id] + cloud);
        out.cloud += m * cloud;
        out.theta += (f.theta[id] * m) / 10000;
        out.wMax = Math.max(out.wMax, f.w[id]);
        if (g.lv.zc[k] < 1000) out.low = Math.max(out.low, f.w[id]);
      }
    }
    for (const x of f.rainAccum) out.rain += x / n;
    for (let k = 0; k < g.nz; k++) for (let j = 2; j < g.ny - 2; j++) for (let i = 2; i < g.nx - 2; i++) {
      out.div = Math.max(out.div, Math.abs(
        (f.u[g.uIdx(i + 1, j, k)] - f.u[g.uIdx(i, j, k)]) / g.dx + (f.v[g.vIdx(i, j + 1, k)] - f.v[g.vIdx(i, j, k)]) / g.dy
        + (f.rho0w[k + 1] * f.w[g.wIdx(i, j, k + 1)] - f.rho0w[k] * f.w[g.wIdx(i, j, k)]) / g.lv.h[k] / f.rho0[k],
      ));
    }
    return out;
  };
  const start = sums(cpu.fields);
  let cpuMs = 0;
  let gpuMs = 0;
  for (let s = 1; s <= STEPS; s++) {
    const t0 = performance.now();
    cpu.step(STEP);
    const t1 = performance.now();
    await gpu.step(STEP);
    cpuMs += t1 - t0;
    gpuMs += performance.now() - t1;
    if (s % 25 && s !== 1) continue;
    await gpu.syncFields();
    const a = sums(cpu.fields);
    const b = sums(gpu.fields);
    const at = `${wrap ? "joined" : "open"} edges, ${((s * STEP) / 60).toFixed(1)} min,`;
    near(`${at} water`, a.water + a.rain, b.water + b.rain, 0.02);
    near(`${at} rain`, a.rain, b.rain, 0.25, 0.02);
    near(`${at} heat`, a.theta, b.theta, 0.0005);
    near(`${at} strongest updraft`, a.wMax, b.wMax, 0.2, 0.3);
    near(`${at} strongest updraft below 1 km`, a.low, b.low, 0.3, 0.3);
    near(`${at} cloud`, a.cloud, b.cloud, 0.12, 0.01);
    console.log(`    divergence ${a.div.toExponential(1)} ${b.div.toExponential(1)}, water at the start ${start.water.toFixed(3)}`);
  }
  console.log(`time per step: processor ${(cpuMs / STEPS).toFixed(1)} ms, graphics card ${(gpuMs / STEPS).toFixed(1)} ms`);
  // The picture has slices of equal height, whatever the layers are.
  await gpu.syncDisplay();
  const d = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
  const size = d.nx * d.ny * d.nz * 4;
  const pics = [new Uint8Array(size), new Uint8Array(size)];
  // The same storm drawn by both.
  await gpu.syncFields();
  for (const q of ["qc", "qr", "qi", "qs", "qg", "qh"] as const) cpu.fields[q].set(gpu.fields[q]);
  cpu.packVolumeRGBA(pics[0]);
  gpu.packVolumeRGBA(pics[1]);
  const slab = (p: Uint8Array, from: number, to: number) => {
    let sum = 0;
    for (let z = 0; z < d.ny; z++) for (let y = from; y < to; y++) for (let x = 0; x < d.nx; x++) {
      const o = (x + d.nx * (y + d.nz * z)) * 4;
      sum += (p[o] + p[o + 1]) / 255;
    }
    return sum / 100;
  };
  for (let q = 0; q < 4; q++) {
    const [from, to] = [Math.floor((q * d.nz) / 4), Math.floor(((q + 1) * d.nz) / 4)];
    near(`cloud in the picture, quarter ${q + 1} of the height`, slab(pics[0], from, to), slab(pics[1], from, to), 0.01, 0.05);
  }
  let off = 0;
  for (let o = 0; o < size; o++) off = Math.max(off, Math.abs(pics[0][o] - pics[1][o]));
  check(off <= 2, `no spot in the picture differs by more than 2 of 255 (${off})`);
  const air = gpu.packAir();
  check(!!air && air.nz === d.nz && air.edge.length === size, `air history on ${air?.nz} slices for a picture of ${d.nz}`);
  const errs = gpu.validationErrors();
  check(errs.length === 0, `no errors from the graphics card ${errs[0] ?? ""}`);
}
console.log(bad.length ? `FAIL: ${bad.length} of the checks, first: ${bad[0]}` : "OK");
