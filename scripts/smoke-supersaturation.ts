/**
 * A sounding whose dewpoint lies above its temperature must reach the simulation
 * as drawn, and the surplus must become cloud and heat without losing water.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultBoundarySoundings, edgeAir } from "../src/sim/boundarySoundings";
import { sampleColumn } from "../src/sim/inspect";
import { condensedTemp, defaultSounding, exnerFromP, qsat, soundingVapour, type SoundingLevel } from "../src/sim/thermo";
import { calcDiagnostics } from "../src/skewt/creator/creatorPhysics";
import { fromSoundingLevels } from "../src/skewt/creator/soundingBridge";

let bad = 0;
const check = (name: string, ok: boolean, detail: string) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}: ${detail}`);
  if (!ok) bad++;
};

const SURPLUS = 3;
const plain = defaultSounding(12000, 41);
const wet = (l: SoundingLevel): SoundingLevel => (l.z > 900 && l.z < 2700 ? { ...l, Td: l.T + SURPLUS } : l);
const moist = plain.map(wet);

for (const wrap of [true, false]) {
  const name = wrap ? "wrapped" : "open";
  const g = new Grid3D({ nx: 20, ny: 20, nz: 40, zTop: 12000, wrap });
  const s = new FluidSolver(g);
  s.rebuild(g, moist, { bubbleStrength: 0, synoptic: { enabled: true, marine: false, latitudeDeg: 35, jetstream: false, fronts: [], centers: [] } });
  const f = s.fields;
  const k = 5;
  const at = g.idx(10, 10, k);
  const start = sampleColumn(g, f, 10, 10, 0)!.levels;
  const gap = start[k * 6 + 3] - start[k * 6 + 2];
  check(`${name}, dewpoint at the start`, Math.abs(gap - SURPLUS) < 0.1, `${gap.toFixed(2)} K above temperature`);
  const water = () => {
    let sum = 0;
    for (let id = 0; id < g.n; id++) {
      const kk = Math.floor(id / (g.nx * g.ny));
      sum += f.rho0[kk] * (f.qv[id] + f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id]);
    }
    for (const mm of f.rainAccum) sum += mm / g.dz;
    return sum;
  };
  const before = water();
  const theta = f.theta[at];
  s.step(2);
  check(`${name}, cloud after one step`, f.qc[at] > 1e-5, `${(f.qc[at] * 1000).toFixed(2)} g/kg`);
  for (let n = 0; n < 60; n++) s.step(2);
  let cloud = 0;
  let rh = 0;
  let fine = true;
  for (let id = 0; id < g.n; id++) {
    const kk = Math.floor(id / (g.nx * g.ny));
    fine &&= Number.isFinite(f.theta[id]) && f.theta[id] > 200 && f.theta[id] < 700;
    cloud = Math.max(cloud, f.qc[id]);
    // Fresh air with its surplus keeps coming in along open edges.
    const i = id % g.nx;
    const j = Math.floor(id / g.nx) % g.ny;
    const rim = !wrap && Math.min(i, j, g.nx - 1 - i, g.ny - 1 - j) < 4;
    if (!rim && f.qc[id] > 1e-4) rh = Math.max(rh, f.qv[id] / qsat(f.theta[id] * exnerFromP(f.p0[kk]), f.p0[kk]));
  }
  check(`${name}, fields stay sound`, fine, "temperatures in range");
  check(`${name}, cloud after two minutes`, cloud > 5e-4, `${(cloud * 1000).toFixed(2)} g/kg`);
  check(`${name}, cloud settles at saturation`, rh < 1.02, `at most ${(rh * 100).toFixed(1)} %`);
  check(`${name}, the cloud warmed the air`, f.theta[at] > theta + 1, `${(f.theta[at] - theta).toFixed(2)} K`);
  if (wrap) {
    const lost = water() / before - 1;
    check("wrapped, water is kept", Math.abs(lost) < 0.01, `${(lost * 100).toFixed(2)} %`);
  } else {
    const edge = edgeAir("west", 0.5, k);
    check("open, edges feed the same air", Math.abs(edge.qv / f.qv0[k] - 1) < 1e-4, `${(edge.qv * 1000).toFixed(2)} g/kg`);
    // Only one edge is wetter than the start of the run.
    s.rebuild(g, plain, { bubbleStrength: 0, boundaries: { ...defaultBoundarySoundings(plain), west: moist } });
    s.step(2);
    const want = edgeAir("west", 0.5, k).qv;
    const id = g.idx(0, 10, k);
    check("open, one wet edge", f.qv[id] + f.qc[id] > 0.98 * want, `${((f.qv[id] + f.qc[id]) * 1000).toFixed(2)} of ${(want * 1000).toFixed(2)} g/kg`);
  }
}

for (const l of plain) if (soundingVapour(l) > qsat(l.T, l.p) * 0.98) check("ordinary sounding", false, `z ${l.z}`);
const extreme = soundingVapour({ z: 16000, p: 5000, T: 213, Td: 313, u: 0, v: 0 });
check("absurd dewpoint aloft", extreme > 0 && extreme < 0.1, `${(extreme * 1000).toFixed(1)} g/kg`);
const t = condensedTemp(293.15, 0.02, 95000);
check("condensed air is saturated", Math.abs(0.02 - ((t - 293.15) * 1004) / 2.5e6 - qsat(t, 95000)) < 1e-4, `${(t - 273.15).toFixed(2)} °C`);

// The Skew-T must rate the surface air warmer once its surplus has condensed.
const cape = (levels: SoundingLevel[]) => calcDiagnostics(fromSoundingLevels(levels), "S" as never).P.SB.cape;
const sfc = (dTd: number) => cape(plain.map((l, i) => (i ? l : { ...l, Td: l.T + dTd })));
check("CAPE goes up with the surplus", sfc(2) > sfc(0) && Number.isFinite(sfc(2)), `${sfc(0).toFixed(0)} to ${sfc(2).toFixed(0)} J/kg`);

if (bad) throw new Error(`${bad} checks failed`);
console.log("OK");
