/**
 * Hills are steps of whole layers, but neither the wind nor the maps may show the steps: no wall for the wind,
 * no air that piles up in one cell, no storms set off along the contours, no jumps in the near-surface readings.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { drawLandscape, type LandFields } from "../src/sim/landShapes";
import { lowestAir, soundingAt } from "../src/sim/nearSurface";
import { SURFACE_N, heightCap } from "../src/sim/surface";
import { TFromTheta, defaultSounding } from "../src/sim/thermo";

const bad: string[] = [];
const N = 32;
const g = new Grid3D({ nx: N, ny: N, nz: 32, zTop: 14000, xExtent: N * 1000, yExtent: N * 1000 });
const blank = () => new Float32Array(SURFACE_N * SURFACE_N);
const land: LandFields = { terrain: blank(), water: blank(), kind: blank(), waterTemp: blank(), soil: blank(), veg: blank() };
drawLandscape("range", land, { seed: 1, ceiling: Math.min(2500, heightCap(g.lv)), cellM: g.xExtent / SURFACE_N, waterC: 20 });
const s = new FluidSolver(g);
s.hydrostatic = "off";
s.rebuild(g, defaultSounding(g.zTop, 57).map((l) => ({ ...l, Td: l.T - 35 })), {
  bubbleStrength: 0,
  synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
  surface: { ...land, sstC: 20 },
});
s.step(10);
s.prepareView();
const f = s.fields;
const open = s.viewOpenK!;
const n2 = N * N;
// At the start the air differs only by height. A step of whole layers would make neighbours differ by
// much more than their true heights do.
const low = lowestAir(g, f);
const height = (s as unknown as { heightGrid: Float32Array }).heightGrid;
const calm = (h: number) => {
  const at = soundingAt(g, f, g.lv.zc[0] + h);
  return TFromTheta(at.th, at.p);
};
let jump = 0;
let whole = 0;
// At 2 m patches of ground also differ, so compare neighbours across a step with neighbours on one level.
const at2m = [0, 0];
for (let j = 0; j < N; j++) for (let i = 1; i < N; i++) {
  const c = i + N * j;
  const air = low(i, j).T - low(i - 1, j).T;
  const t2 = f.t2m![c] - f.t2m![c - 1];
  const due = calm(height[c]) - calm(height[c - 1]);
  const step = open[c] !== open[c - 1] ? 1 : 0;
  at2m[step] = Math.max(at2m[step], Math.abs(t2 - due));
  if (!step) continue;
  const [a, b] = [c, c - 1].map((q) => TFromTheta(f.theta[q + n2 * open[q]], f.p0[open[q]]));
  whole = Math.max(whole, Math.abs(a - b - due));
  jump = Math.max(jump, Math.abs(air - due));
}

while (s.time < 299) s.step(10);
let hills = 0;
let piled = 0;
let wall = 0;
for (let c = 0; c < n2; c++) {
  const i = c % N;
  const j = (c - i) / N;
  if (open[c] > 0) hills++;
  const edge = Math.max(open[c], open[g.nearI(i - 1) + N * j]);
  for (let k = 0; k < edge; k++) wall = Math.max(wall, Math.abs(f.u[g.uIdx(i, j, k)] - f.u[g.uIdx(i, j, edge)]));
  for (let k = open[c]; k < g.nz; k++) {
    const p = c + n2 * k;
    piled = Math.max(piled, Math.abs(
      (f.u[g.uIdx(i + 1, j, k)] - f.u[g.uIdx(i, j, k)]) / g.dx + (f.v[g.vIdx(i, j + 1, k)] - f.v[g.vIdx(i, j, k)]) / g.dy +
      (f.rho0w[k + 1] * f.w[p + n2] - f.rho0w[k] * f.w[p]) / f.rho0[k] / g.lv.h[k],
    ));
  }
}
if (hills < 30) bad.push(`only ${hills} columns of hills`);
if (wall > 1e-4) bad.push(`the wind meets a wall at a step (${wall.toFixed(2)} m/s)`);

console.log(`hills ${hills} columns; air piled up ${piled.toExponential(1)} 1/s; temperature jump at a step ${jump.toFixed(2)} K (${whole.toFixed(2)} K between whole layers); at 2 m ${at2m[1].toFixed(2)} K, elsewhere ${at2m[0].toFixed(2)} K`);
if (piled > 1.2e-3) bad.push(`air piles up at the steps (${piled.toExponential(1)} 1/s)`);
if (at2m[1] > at2m[0] + 1) bad.push(`2 m temperature jumps ${at2m[1].toFixed(1)} K at a step`);
if (jump > 0.3) bad.push(`temperature jumps ${jump.toFixed(1)} K at a step`);
if (bad.length) throw new Error(`FAIL hills: ${bad.join("; ")}`);
console.log("OK hills");
