/**
 * Rain against published numbers: fall speed, evaporation rate
 * (Klemp–Wilhelmson 1978, as in WRF's Kessler scheme), and conserved water.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { stepMicrophysics, rainFallSpeed } from "../src/sim/Microphysics";
import { defaultSounding, esatFast, exnerFromP, mixingRatio } from "../src/sim/thermo";

let failed = false;
function near(name: string, got: number, want: number, tol: number): void {
  const ok = Math.abs(got / want - 1) <= tol;
  if (!ok) failed = true;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got.toFixed(3)}, expected ${want.toFixed(3)}`);
}

// 1 g/m³ of rain near the ground falls at 5.5 m/s.
near("fall speed m/s", rainFallSpeed(1e-3 / 1.2, 1.2), 36.34 * 1e-6 ** 0.1364, 0.01);

const g = new Grid3D({ nx: 8, ny: 8, nz: 24, zTop: 12000 });
const s = new FluidSolver(g);
s.rebuild(g, defaultSounding(12000, 25), { bubbleStrength: 0 } as any);
const f = s.fields;
const cols = g.nx * g.ny;
const exner = Float32Array.from(f.p0, (p) => exnerFromP(p));
const scratch = new Float32Array(g.n);
const setHumidity = (rh: number) => {
  for (let n = 0; n < g.n; n++) {
    const k = Math.floor(n / cols);
    f.qv[n] = rh * mixingRatio(esatFast(f.theta[n] * exner[k]), f.p0[k]);
  }
};

// Evaporation of 1 g/kg of rain at 60 % humidity, level 2.
setHumidity(0.6);
f.qc.fill(0);
f.qr.fill(1e-3);
const id = 2 * cols + 9;
const rc = 1e-3 * f.rho0[2];
const qs = f.qv[id] / 0.6;
const want =
  (0.4 * (1.6 + 124.9 * (rc * 1e-3) ** 0.2046) * (rc * 1e-3) ** 0.525) /
  (rc * (5.4e5 + 2.55e8 / (f.p0[2] * qs)));
const before = f.qv[id];
stepMicrophysics(g, f, 1, scratch, exner);
near("evaporation g/kg/h", (f.qv[id] - before) * 3.6e6, want * 3.6e6, 0.02);

// In saturated air every drop aloft must reach the ground, no more and no less.
setHumidity(1.001);
f.qr.fill(0);
f.rainAccum.fill(0);
for (let c = 0; c < cols; c++) f.qr[c + 12 * cols] = 2e-3;
const water = 2e-3 * f.rho0[12] * g.dz;
let lowest = 0;
for (let n = 0; n < 400; n++) {
  stepMicrophysics(g, f, 8, scratch, exner);
  lowest = Math.max(lowest, f.qr[9]);
}
near("rain landed mm", f.rainAccum[9], water, 0.01);
if (!(lowest > 1e-5)) {
  failed = true;
  console.log("FAIL no rain was ever present in the lowest cell");
}
if (failed) process.exit(1);
console.log("OK");
