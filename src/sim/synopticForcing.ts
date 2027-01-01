import { Grid3D } from "./Grid3D";
import { type SimFields } from "./InitFromSounding";
import { TFromTheta, humidityLimit, qsat } from "./thermo";
import { PatternSampler, SynopticSetup, patternColumn, windOnFaces } from "./synoptic";

/**
 * Re-impose a changed pattern on the running simulation.
 *
 * Only the difference between the old and the new pattern is applied, so the
 * weather that has already developed is left alone: a front drawn while the
 * simulation runs brings its cold air and its wind without
 * wiping out the storms that are already going.
 *
 * The balanced wind is not touched here. BalancedEnvironment moves it with the pattern.
 */
export function applySynopticPattern(
  grid: Grid3D,
  f: SimFields,
  oldSetup: SynopticSetup,
  newSetup: SynopticSetup,
): void {
  const { nx, ny, nz, lv } = grid;
  const xDen = Math.max(1, nx - 1);
  const yDen = Math.max(1, ny - 1);
  const before = new PatternSampler(oldSetup);
  const after = new PatternSampler(newSetup);
  const was = patternColumn(nz);
  const is = patternColumn(nz);
  const most = Array.from({ length: nz }, (_, k) => humidityLimit(f.theta0[k], f.qv0[k], f.p0[k]));
  const du = new Float32Array(grid.n);
  const dv = new Float32Array(grid.n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      before.column(i / xDen, j / yDen, lv, was);
      after.column(i / xDen, j / yDen, lv, is);
      for (let k = 0; k < nz; k++) {
        const id = i + j * nx + k * nx * ny;
        const warmer = is.dTheta[k] - was.dTheta[k];
        du[id] = is.du[k] - was.du[k];
        dv[id] = is.dv[k] - was.dv[k];
        const ratio = was.qScale[k] > 1e-6 ? is.qScale[k] / was.qScale[k] : 1;
        if (warmer === 0 && ratio === 1) continue;
        f.theta[id] += Math.max(-9, Math.min(9, warmer));
        const p = f.p0[k];
        const cap = qsat(TFromTheta(f.theta[id], p), p) * most[k];
        f.qv[id] = Math.min(cap, Math.max(0, f.qv[id] * ratio));
      }
    }
  }
  const faceU = new Float32Array(grid.nu);
  const faceV = new Float32Array(grid.nv);
  windOnFaces(grid, du, dv, faceU, faceV);
  for (let c = 0; c < grid.nu; c++) f.u[c] += faceU[c];
  for (let c = 0; c < grid.nv; c++) f.v[c] += faceV[c];
}
