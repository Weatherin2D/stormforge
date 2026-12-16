import { Grid3D } from "../src/sim/Grid3D";
import { createFields } from "../src/sim/InitFromSounding";
import { diagnoseDynamics } from "../src/sim/dynamicsDiagnostics";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const grid = new Grid3D({ nx: 8, ny: 8, nz: 8, zTop: 8000, xExtent: 8000, yExtent: 8000 });
const fields = createFields(grid);
fields.rho0.fill(1);
fields.rho0w.fill(1);

// Uniform translation is divergence-free on the C-grid.
fields.u.fill(12);
fields.v.fill(-4);
fields.w.fill(0);
let d = diagnoseDynamics(grid, fields);
assert(d.maxAbsMassDivergence < 1e-7, "uniform translation must have zero mass divergence");
assert(d.nonFiniteValues === 0, "initialised fields must be finite");

// A linear u field has a known constant divergence: du/dx = 2 / 1000 s^-1.
fields.u.fill(0);
for (let k = 0; k < grid.nz; k++) {
  for (let j = 0; j < grid.ny; j++) {
    for (let i = 0; i <= grid.nx; i++) fields.u[grid.uIdx(i, j, k)] = 2 * i;
  }
}
d = diagnoseDynamics(grid, fields);
assert(Math.abs(d.maxAbsMassDivergence - 2 / grid.dx) < 1e-7, "linear face wind divergence must match analytic value");

// Water mass is integrated using rho0 * mixing ratio * cell volume.
fields.u.fill(0);
fields.qv.fill(0.01);
d = diagnoseDynamics(grid, fields);
const expectedWaterMass = grid.n * 0.01 * grid.dx * grid.dy * grid.dz;
assert(Math.abs(d.totalWaterMass - expectedWaterMass) / expectedWaterMass < 1e-6, "water mass integral must match analytic value");

// Diagnostics must report, not silently repair, invalid state.
fields.qc[0] = Number.NaN;
d = diagnoseDynamics(grid, fields);
assert(d.nonFiniteValues === 1, "non-finite prognostic values must be counted");

console.log("PASS: dynamics diagnostics analytic smoke tests");
