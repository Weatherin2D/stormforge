/**
 * The clearing slider: middle and high cloud goes slowly and stays away, low cloud stays, and a storm lives on
 * without its anvil. Runs on the CPU, or on the GPU in Electron.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { clearUpperCloud, setClearing } from "../src/sim/clearing";
import { defaultSounding, exnerFromP, qsat } from "../src/sim/thermo";
import { weismanKlemp } from "./weisman-klemp";
import type { SimBackend } from "../src/sim/SimBackend";
import type { SimFields } from "../src/sim/InitFromSounding";

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
setToggles({ enableRadiation: false });
const synoptic = { marine: false, latitudeDeg: 35, enabled: false, move: false, jetstream: false, fronts: [], centers: [] };

/** Cloud water, ice and snow between two heights, kg per kg times layers, and that in air which hardly rises. */
function cloud(g: Grid3D, f: SimFields, from: number, to: number): { all: number; calm: number; cover: number } {
  let all = 0;
  let calm = 0;
  const n2 = g.nx * g.ny;
  const thick = new Float32Array(n2);
  for (let k = 0; k < g.nz; k++) {
    if (g.lv.zc[k] < from || g.lv.zc[k] >= to) continue;
    for (let c = 0; c < n2; c++) {
      const id = c + n2 * k;
      const q = f.qc[id] + f.qi[id] + f.qs[id];
      all += q;
      thick[c] = Math.max(thick[c], q);
      if (0.5 * (f.w[id] + f.w[id + n2]) < 1) calm += q;
    }
  }
  return { all, calm, cover: thick.filter((q) => q > 5e-5).length / n2 };
}

{
  // One pass over air at rest: how much goes, where.
  const g = new Grid3D({ nx: 8, ny: 8, nz: 24, zTop: 12000, xExtent: 8000, yExtent: 8000 });
  const s = new FluidSolver(g);
  s.rebuild(g, defaultSounding(12000, 41), { bubbleStrength: 0, synoptic });
  const f = s.fields;
  const fill = () => {
    f.qc.fill(1e-3);
    f.qr.fill(1e-3);
    f.w.fill(0);
  };
  const at = (k: number, c = 0) => f.qc[c + 64 * k] / 1e-3;
  const low = g.lv.zc.findIndex((z) => z > 1500);
  const high = g.lv.zc.findIndex((z) => z > 6000);
  fill();
  setClearing(0);
  clearUpperCloud(g, f, 120);
  check(f.qc.every((q) => q === Math.fround(1e-3)), "off changes nothing");
  setClearing(1);
  f.w[1 + 64 * high] = f.w[1 + 64 * (high + 1)] = 10;
  clearUpperCloud(g, f, 120);
  check(Math.abs(at(high) - Math.exp(-1)) < 1e-3, `at full strength ${(at(high) * 100).toFixed(0)}% is left at 6 km after 2 minutes`);
  check(at(low) === Math.fround(1e-3) / 1e-3, "low cloud stays");
  check(f.qr.every((q) => q === Math.fround(1e-3)), "rain stays");
  check(at(high, 1) > 0.999, "cloud in an updraft stays");
  fill();
  setClearing(0.5);
  clearUpperCloud(g, f, 120);
  check(Math.abs(at(high) - Math.exp(-0.5)) < 1e-3, "half strength takes twice as long");
  fill();
  const ground = new Float32Array(64).fill(5000);
  setClearing(1);
  clearUpperCloud(g, f, 120, ground);
  check(at(high) > 0.999, "over a mountain the height counts from the ground");
}

async function start(g: Grid3D, sounding: ReturnType<typeof weismanKlemp>, bubbleStrength: number) {
  const gpu = onGpu ? new WebGPUBackend() : null;
  await gpu?.whenReady();
  const sim: SimBackend = gpu ?? new FluidSolver(g);
  sim.rebuild(g, sounding, { bubbleStrength, bubbleRadiusFrac: 5 / g.nx, bubbleAt: { x: 0.4, y: 0.5 }, synoptic });
  await gpu?.whenShadersReady();
  return { sim, gpu };
}
const percent = (a: number, b: number) => `${((100 * a) / b).toFixed(0)}%`;

{
  // A deck of cloud between 4 and 7 km, without a storm.
  const run = async (share: number, minutes: number) => {
    const g = new Grid3D({ nx: 16, ny: 16, nz: 24, zTop: 12000, xExtent: 16000, yExtent: 16000, wrap: true });
    const { sim, gpu } = await start(g, defaultSounding(12000, 41), 0);
    await gpu?.prepareCpuEdit();
    const f = sim.fields;
    for (let id = 0; id < g.n; id++) {
      const z = g.lv.zc[Math.floor(id / 256)];
      if (z < 4000 || z > 7000) continue;
      const k = Math.floor(id / 256);
      f.qv[id] = qsat(f.theta[id] * exnerFromP(f.p0[k]), f.p0[k]);
      f.qc[id] = 5e-4;
    }
    // A breath of cold air in one corner, as using a tool sends the changed fields to the graphics card.
    sim.stir!({ kind: "cold", at: { x: 0, y: 0 }, radiusM: 1, strength: 0.01 });
    setClearing(share);
    for (let s = 0; s < minutes * 6; s++) await sim.step(10);
    setClearing(0);
    // Without clearing, does it come back?
    const left = async () => (await gpu?.syncFields(), cloud(g, sim.fields, 3500, 1e9).all);
    const after = await left();
    for (let s = 0; s < 60; s++) await sim.step(10);
    return { after, later: await left() };
  };
  const free = await run(0, 20);
  const clear = await run(1, 20);
  console.log(`     deck: ${free.after.toFixed(3)} without clearing, ${clear.after.toFixed(4)} with it, ${clear.later.toFixed(4)} ten minutes after it was switched off`);
  check(free.after > 0.1 && clear.after < 0.05 * free.after, `a deck of middle cloud goes (${percent(clear.after, free.after)} left after 20 minutes)`);
  check(clear.later < 0.05 * free.after, "and does not come back at once");
}

/** A storm that grows for 35 minutes, then 20 more with or without clearing. */
async function storm(share: number) {
  const n = 32;
  const g = new Grid3D({ nx: n, ny: n, nz: 22, zTop: 16000, xExtent: n * 1000, yExtent: n * 1000 });
  const { sim, gpu } = await start(g, weismanKlemp(16000, 12, 81, { ground: 303, vapour: 0.018 }), 3);
  for (let s = 0; s < 210; s++) await sim.step(10);
  setClearing(share);
  for (let s = 0; s < 120; s++) await sim.step(10);
  await gpu?.syncFields();
  setClearing(0);
  const f = sim.fields;
  let up = 0;
  for (const w of f.w) up = Math.max(up, w);
  const fine = [f.theta, f.qv, f.qc, f.qi, f.qs, f.w].every((a) => a.every(Number.isFinite));
  return { high: cloud(g, f, 3500, 1e9), low: cloud(g, f, 0, 2000).all, up, fine };
}
const free = await storm(0);
const clear = await storm(1);
const show = (r: typeof free) =>
  `high cloud ${r.high.all.toFixed(2)}, in calm air ${r.high.calm.toFixed(2)}, over ${percent(r.high.cover, 1)} of the map, low ${r.low.toFixed(3)}, updraft ${r.up.toFixed(0)} m/s`;
console.log(`     ${onGpu ? "graphics card" : "processor"}, without clearing: ${show(free)}; with it: ${show(clear)}`);
check(free.high.calm > 0.5 && clear.high.calm < 0.5 * free.high.calm, `a strong storm keeps little of its anvil (${percent(clear.high.calm, free.high.calm)} left)`);
check(clear.up > 0.5 * free.up, "but goes on");
check(clear.fine, "every value stays a number");

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
