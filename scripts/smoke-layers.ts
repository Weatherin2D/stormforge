/**
 * Multi resolution: the layers of every ready-made choice, heights and back, the picture on slices of equal
 * height, and a storm on thin surface layers beside one on equal layers.
 */
import "./even-air";
import { setToggles } from "../src/sim/AdvancedSettings";
import { DEFAULT_CLEAR_AIR } from "../src/sim/clearAir";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D, sliceSource, volumeDisplaySize } from "../src/sim/Grid3D";
import { Levels, planOverLand } from "../src/sim/levels";
import { MAX_GPU_LAYERS } from "../src/sim/levelsWgsl";
import { drawLandscape, type LandFields } from "../src/sim/landShapes";
import { heightCap, SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";
import { LAYER_PRESETS } from "../src/setup/DetailControls";

let bad = 0;
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? "ok " : "BAD"} ${text}`);
  if (!ok) bad++;
};

for (const [name, { nz, ...plan }] of Object.entries(LAYER_PRESETS)) {
  for (const zTop of [12000, 18000]) {
    const lv = new Levels(nz, zTop, plan);
    const sum = lv.h.reduce((a, b) => a + b, 0);
    let grows = true;
    for (let k = 1; k < nz; k++) grows &&= lv.h[k] >= lv.h[k - 1] - 1e-9;
    check(!lv.even && Math.abs(sum - zTop) < 1e-6 && grows && nz <= MAX_GPU_LAYERS && lv.h[0] < 1.05 * plan.surfaceM + 1,
      `${name}, ${zTop / 1000} km: ${nz} layers from ${lv.h[0].toFixed(0)} m to ${lv.h[nz - 1].toFixed(0)} m, never thinner upwards`);
    let off = 0;
    for (let z = 0; z <= zTop; z += 37) off = Math.max(off, Math.abs(lv.faceHeight(lv.faceOf(z)) - z), Math.abs(lv.heightAt(lv.levelOf(z)) - z));
    check(off < 1e-6, `${name}: height to layer and back, ${off.toExponential(1)} m off at most`);
    const d = volumeDisplaySize(64, 64, nz, lv);
    let miss = 0;
    const seen = new Uint8Array(nz);
    for (let row = 0; row < d.nz; row++) {
      const s = sliceSource(lv, d.nz, row);
      const z = ((row + 0.5) * zTop) / d.nz;
      const shown = lv.zc[s.lo] + s.up * (lv.zc[Math.min(nz - 1, s.lo + 1)] - lv.zc[s.lo]);
      if (z > lv.zc[0] && z < lv.zc[nz - 1]) miss = Math.max(miss, Math.abs(shown - z));
      for (let k = s.from; k < s.to; k++) seen[k] = 1;
      seen[s.lo] = 1;
      if (s.up > 0) seen[Math.min(nz - 1, s.lo + 1)] = 1;
    }
    check(miss < 1e-3 && seen.every((x) => x === 1), `${name}: ${d.nz} slices in the picture show every layer at its own height`);
  }
}
check(new Levels(40, 12000, { surfaceM: 400, fineM: 0, shape: 1, maxM: 1000, rounds: 8 }).even, "a surface layer thicker than the mean leaves the layers equal");
const hill = new Levels(40, 16000, planOverLand({ ...LAYER_PRESETS.balanced }, 1500));
check(hill.h[Math.floor(hill.faceOf(1500))] < 1.05 * hill.h[0], `over 1500 m hills the layers are still ${hill.h[Math.floor(hill.faceOf(1500))].toFixed(0)} m thick at the summit`);

setToggles({ enableRadiation: false });
const { nz: _nz, ...plan } = LAYER_PRESETS.balanced;
const run = (layers: typeof plan | null) => {
  const g = new Grid3D({ nx: 24, ny: 24, nz: 32, zTop: 16000, xExtent: 24000, yExtent: 24000, layers });
  const s = new FluidSolver(g);
  s.setRadiation({ enabled: false, latitudeDeg: 35, month: 6, solarHour: 13, diurnalSpeed: 1 });
  s.rebuild(g, defaultSounding(16000, 65), { bubbleStrength: 4 });
  for (let t = 0; t < 70; t++) s.step(6);
  const f = s.fields;
  const n = g.nx * g.ny;
  let water = 0;
  let up = 0;
  let low = 0;
  for (let k = 0; k < g.nz; k++) for (let id = k * n; id < (k + 1) * n; id++) {
    water += ((f.rho0[k] * g.lv.h[k]) / n) * (f.qv[id] + f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id]);
    up = Math.max(up, f.w[id]);
    if (g.lv.zf[k] < 700) low = Math.max(low, f.w[id]);
  }
  return { water, up, low, layersLow: Math.floor(g.lv.faceOf(1000)) };
};
const even = run(null);
const fine = run(plan);
console.log(`equal layers: water ${even.water.toFixed(2)}, updraft ${even.up.toFixed(1)}, below 700 m ${even.low.toFixed(1)}, ${even.layersLow} layers in the lowest km`);
console.log(`thin at the ground: water ${fine.water.toFixed(2)}, updraft ${fine.up.toFixed(1)}, below 700 m ${fine.low.toFixed(1)}, ${fine.layersLow} layers in the lowest km`);
check(Math.abs(fine.water / even.water - 1) < 0.02, "the same water on both");
check(even.up > 15 && Math.abs(fine.up / even.up - 1) < 0.25, "a storm of the same strength on both");
check(fine.low > even.low && fine.layersLow >= 3 * even.layersLow, "more of the draft near the ground is seen on thin layers");

// Calm, dry air over a mountain, with both switches on, and a coarse map in hydrostatic balance.
for (const [name, cell, id] of [["a mountain", 2000, "peak"], ["cells of 12 km", 12000, "hills"]] as const) {
  const zTop = 14000;
  const n = 28;
  const g = new Grid3D({ nx: n, ny: n, nz: 36, zTop, xExtent: n * cell, yExtent: n * cell, layers: planOverLand(plan, cell < 4000 ? 2000 : 600), clearAir: DEFAULT_CLEAR_AIR });
  const many = SURFACE_N * SURFACE_N;
  const blank = () => new Float32Array(many);
  const land: LandFields = { terrain: blank(), water: blank(), kind: blank(), waterTemp: blank(), soil: blank(), veg: blank() };
  drawLandscape(id, land, { seed: 1, ceiling: Math.min(heightCap(g.lv), cell < 4000 ? 2000 : 600), cellM: g.xExtent / SURFACE_N, waterC: 20 });
  const s = new FluidSolver(g);
  s.setRadiation({ enabled: true, latitudeDeg: 35, month: 6, solarHour: 12, diurnalSpeed: 1 });
  s.rebuild(g, defaultSounding(zTop, 57).map((l) => ({ ...l, Td: l.T - 35 })), {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
    surface: { ...land, sstC: 20 },
  });
  const most = (a: Float32Array) => a.reduce((m, x) => (Number.isFinite(x) ? Math.max(m, Math.abs(x)) : Infinity), 0);
  const u0 = most(s.fields.u);
  for (let t = 0; t < 60; t++) s.step(cell < 4000 ? 10 : 60);
  const w = most(s.fields.w);
  const u = most(s.fields.u);
  check(w < 15 && u < u0 + 25, `${name}: the air stays calm, w ${w.toFixed(2)}, u ${u0.toFixed(1)} -> ${u.toFixed(1)} m/s over ground up to ${most(land.terrain).toFixed(0)} m`);
}
console.log(bad ? `FAIL: ${bad} of the checks` : "OK");
if (bad) throw new Error(`${bad} of the checks failed`);
