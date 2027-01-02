/**
 * Clear air at a lower resolution: which blocks keep full detail, and a storm that must grow as it does with
 * full detail everywhere, with the same heat and water.
 */
import "./even-air";
import { setToggles } from "../src/sim/AdvancedSettings";
import { ClearAirMask, clampClearAir, DEFAULT_CLEAR_AIR, type ClearAirPlan } from "../src/sim/clearAir";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { createFields } from "../src/sim/InitFromSounding";
import { defaultSounding } from "../src/sim/thermo";

let bad = 0;
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? "ok " : "BAD"} ${text}`);
  if (!ok) bad++;
};

{
  const g = new Grid3D({ nx: 64, ny: 64, nz: 32, zTop: 16000, xExtent: 64000, yExtent: 64000 });
  const f = createFields(g);
  f.theta.fill(300);
  // One cloudy cell at 6 km.
  f.qc[g.idx(33, 33, 12)] = 1e-3;
  const plan: ClearAirPlan = { ...DEFAULT_CLEAR_AIR, block: 4, marginM: 4000, depthM: 1000 };
  const at = (m: ClearAirMask, i: number, j: number, k: number) => m.on[(i >> 2) + m.bx * ((j >> 2) + m.by * k)];
  const m = new ClearAirMask(g, plan);
  m.look(f);
  check(at(m, 33, 33, 12) === 1 && at(m, 38, 33, 12) === 1 && at(m, 45, 33, 12) === 0, "full detail in the cloud and 4 km around it, not 12 km away");
  check(at(m, 33, 33, 14) === 1 && at(m, 33, 33, 16) === 0, "and 1 km above it, not 2 km");
  check(at(m, 33, 33, 0) === 1, "and down to the ground under it");
  const open = new ClearAirMask(g, { ...plan, under: false });
  open.look(f);
  check(at(open, 33, 33, 0) === 0, "but not when that is switched off");
  const low = new ClearAirMask(g, { ...plan, topM: 5000 });
  low.look(f);
  check(at(low, 33, 33, 12) === 0 && at(low, 33, 33, 5) === 1, "low detail above 5 km holds for the cloud too");
  f.qc.fill(0);
  f.w[g.wIdx(5, 5, 4)] = 5;
  for (let i = 40; i < 64; i++) for (let j = 0; j < 64; j++) f.theta[g.idx(i + (i < 42 ? 2 : 0), j, 1)] = 297;
  m.look(f);
  check(at(m, 5, 5, 4) === 1 && at(m, 41, 50, 1) === 1 && at(m, 5, 60, 20) === 0, "a draft and the edge of cold air get full detail, calm air does not");
}
{
  const odd = clampClearAir({ block: 99, marginM: Number.NaN, cloud: -1, under: undefined });
  check(odd.block === 8 && odd.marginM === DEFAULT_CLEAR_AIR.marginM && odd.cloud > 0 && odd.under, "nonsense in a save is brought within limits");
}

setToggles({ enableRadiation: false });
const run = (wrap: boolean, clearAir: ClearAirPlan | null) => {
  // 50 is no multiple of the block.
  const g = new Grid3D({ nx: 50, ny: 50, nz: 24, zTop: 15000, xExtent: 50000, yExtent: 50000, wrap, clearAir });
  const s = new FluidSolver(g);
  s.setRadiation({ enabled: false, latitudeDeg: 35, month: 6, solarHour: 13, diurnalSpeed: 1 });
  s.rebuild(g, defaultSounding(15000, 61), { bubbleStrength: 4 });
  const t0 = performance.now();
  for (let t = 0; t < 40; t++) s.step(10);
  const ms = performance.now() - t0;
  const f = s.fields;
  const n = g.nx * g.ny;
  const out = { water: 0, heat: 0, up: 0, cloud: 0, ms, u: f.u };
  for (let k = 0; k < g.nz; k++) for (let id = k * n; id < (k + 1) * n; id++) {
    const m = f.rho0[k] / n;
    const c = f.qc[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
    out.water += m * (f.qv[id] + f.qr[id] + c);
    out.cloud += m * c;
    out.heat += m * f.theta[id];
    out.up = Math.max(out.up, f.w[id]);
  }
  return out;
};
for (const wrap of [false, true]) {
  const full = run(wrap, null);
  const less = run(wrap, DEFAULT_CLEAR_AIR);
  let sum = 0;
  for (let i = 0; i < full.u.length; i++) sum += (full.u[i] - less.u[i]) ** 2;
  const rms = Math.sqrt(sum / full.u.length);
  const name = wrap ? "joined edges" : "open edges";
  console.log(`${name}: updraft ${full.up.toFixed(2)} and ${less.up.toFixed(2)} m/s, cloud ${full.cloud.toExponential(3)} and ${less.cloud.toExponential(3)}, ${(full.ms / 1000).toFixed(1)} and ${(less.ms / 1000).toFixed(1)} s`);
  check(full.up > 10 && Math.abs(less.up / full.up - 1) < 0.05, `${name}: the same updraft`);
  check(Math.abs(less.cloud / full.cloud - 1) < 0.05, `${name}: the same cloud`);
  check(Math.abs(less.water / full.water - 1) < 0.001 && Math.abs(less.heat / full.heat - 1) < 0.0002, `${name}: the same water and heat`);
  check(rms < 0.25, `${name}: wind ${rms.toFixed(3)} m/s apart`);
}
console.log(bad ? `FAIL: ${bad} of the checks` : "OK");
if (bad) throw new Error(`${bad} of the checks failed`);
