/**
 * A sea breeze must form from the ground and sea fluxes alone. West half warm
 * land, east half cool sea, no wind to start: by mid-afternoon surface air must
 * blow from sea to land at a few m/s with a return flow above, and the land must
 * be warmer. The same map without sun must stay nearly calm.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";
import { resetAdvanced } from "../src/sim/AdvancedSettings";

resetAdvanced();
const levels = defaultSounding(4800, 24).map((l) => ({
  ...l, u: 0, v: 0, T: 293 - 0.0055 * l.z, Td: 280 - 0.008 * l.z,
}));
const n = SURFACE_N * SURFACE_N;
const half = (land: number, sea: number) =>
  Float32Array.from({ length: n }, (_, s) => ((s % SURFACE_N) + 0.5 < SURFACE_N / 2 ? land : sea));

function run(solarHour: number, hours: number) {
  const g = new Grid3D({ nx: 40, ny: 4, nz: 24, zTop: 4800, xExtent: 80000, yExtent: 8000 });
  const s = new FluidSolver(g);
  s.setRadiation({ enabled: true, latitudeDeg: 35, month: 6, solarHour, diurnalSpeed: 1 });
  s.rebuild(g, levels, {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
    surface: { water: half(0, 1), kind: half(0, 2), waterTemp: half(18, 18), sstC: 18 },
  });
  for (let t = 0; t < hours * 60; t++) s.step(60);
  const f = s.fields;
  const at = (i0: number, i1: number, k0: number, k1: number) => {
    let a = 0, c = 0;
    for (let k = k0; k < k1; k++) for (let i = i0; i < i1; i++) { a += g.uCenter(f.u, i, 2, k); c++; }
    return a / c;
  };
  let onshore = 0, back = 0;
  for (let i = 12; i < 25; i++) {
    onshore = Math.min(onshore, at(i, i + 2, 0, 1));
    for (let k = 3; k < 14; k++) back = Math.max(back, at(i, i + 2, k, k + 1));
  }
  const land = f.theta[7 + 2 * 40], sea = f.theta[32 + 2 * 40];
  console.log(`from ${solarHour}h for ${hours} h: onshore ${(-onshore).toFixed(1)} m/s, return flow ${back.toFixed(1)} m/s, land minus sea ${(land - sea).toFixed(1)} K`);
  return { onshore: -onshore, back, gap: land - sea };
}
const day = run(8, 7);
const night = run(21, 4);
const problems: string[] = [];
if (!(day.onshore > 2 && day.onshore < 12)) problems.push("no believable sea breeze by mid-afternoon");
if (!(day.back > 0.4)) problems.push("no return flow above the sea breeze");
if (!(day.gap > 0.5)) problems.push("land is not warmer than the sea");
if (!(night.onshore < 0.5 * day.onshore)) problems.push("the breeze blows onshore at night too");
for (const p of problems) console.error(`FAIL: ${p}`);
if (problems.length) process.exit(1);
console.log("OK");
