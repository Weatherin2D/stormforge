import { getAdvanced } from "./AdvancedSettings";
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { CD, RHO_H } from "./coldMicrophysics";
import { exnerFromP } from "./thermo";

/** Largest stone ever shown, m. The record is about 20 cm. */
const D_LIMIT = 0.2;
/** Size of the frozen drop or graupel a stone grows from, m. */
const EMBRYO = 0.005;
/** Updraft that can carry an embryo, m/s. */
const W_MIN = 8;
/** How much a 1 km cell flattens the peak of the updraft inside it. */
const HIDDEN_PEAK = 0.2;
/** Hail water that counts as part of a hail shaft, kg/m³. */
const TRACE = 2e-5;

/** Fall speed squared of a stone per metre of diameter, at air density 1 kg/m³. */
const FALL2 = (4 * 9.81 * RHO_H) / (3 * CD);

/**
 * Largest stone one updraft column can grow, m.
 *
 * A growing stone hovers where the updraft just holds it, sweeping up all the
 * supercooled droplets the air carries past. It stops growing when it is too
 * heavy for the strongest updraft in the growth layer (-5 to -35 C), or after
 * `seconds`, when it has drifted out of the core.
 */
function growStone(grid: Grid3D, f: SimFields, exner: Float64Array, ij: number, seconds: number): number {
  const { nx, ny, nz } = grid;
  const nxy = nx * ny;
  const peak = 1 + HIDDEN_PEAK * Math.min(1, Math.max(grid.dx, grid.dy) / 1000);
  let held = 0;
  let water = 0;
  let layers = 0;
  let air = 0;
  for (let k = 1; k < nz - 1; k++) {
    const id = ij + nxy * k;
    const tc = f.theta[id] * exner[k] - 273.15;
    if (tc > -5) continue;
    if (tc < -35) break;
    const w = 0.5 * (f.w[id] + f.w[id + nxy]);
    if (w < W_MIN) continue;
    const rho = Math.max(0.2, f.rho0[k]);
    held = Math.max(held, ((w * peak) ** 2 * rho) / FALL2);
    water += rho * (f.qc[id] + f.qr[id]);
    air += rho;
    layers++;
  }
  if (!layers) return 0;
  // dD/dt = water · fall speed / (2 · ice density), and the fall speed grows with √D.
  const rate = ((water / layers) * Math.sqrt(FALL2 / (air / layers))) / (2 * RHO_H);
  const grown = (Math.sqrt(EMBRYO) + 0.5 * rate * seconds) ** 2;
  return Math.min(D_LIMIT, held, grown);
}

/** Diameter lost between the freezing level and the ground, m. Big stones fall fast and lose little. */
function meltLoss(d: number, freezing: number): number {
  return (0.007 * (Math.max(0, freezing) / 3500)) / (1 + d / 0.03);
}

/**
 * Largest hailstone (mm) in every column that holds hail.
 *
 * Bulk hail water cannot tell pea hail from giant hail: the same mass can be
 * either. The stones are grown in each storm's own updraft instead, which sets
 * the largest size, and the size at a column follows how much of the storm's
 * hail falls there. `rotation` is the 2 to 5 km updraft helicity: a rotating
 * updraft holds its stones far longer than an ordinary one.
 */
export function largestHail(
  grid: Grid3D,
  f: SimFields,
  rotation?: Float32Array | null,
): Float32Array {
  const { nx, ny, nz, lv } = grid;
  const nxy = nx * ny;
  const out = new Float32Array(nxy);
  const column = new Float32Array(nxy);
  const exner = Float64Array.from({ length: nz }, (_, k) => exnerFromP(f.p0[k]));
  const limit = 10 * getAdvanced().hailLimitCm;
  for (let k = 0; k < nz; k++) {
    for (let ij = 0; ij < nxy; ij++) {
      const q = f.qh[ij + nxy * k] * f.rho0[k];
      if (q > column[ij]) column[ij] = q;
    }
  }

  const seen = new Uint8Array(nxy);
  for (let start = 0; start < nxy; start++) {
    if (seen[start] || column[start] <= TRACE) continue;
    const cells = [start];
    seen[start] = 1;
    // Hail that has outlived its updraft is what is left of the small stones.
    let biggest = EMBRYO;
    let peak = 0;
    for (let n = 0; n < cells.length; n++) {
      const ij = cells[n];
      const ci = ij % nx;
      const cj = (ij / nx) | 0;
      peak = Math.max(peak, column[ij]);
      const spin = rotation ? Math.min(1, Math.abs(rotation[ij]) / 600) : 0;
      biggest = Math.max(biggest, growStone(grid, f, exner, ij, 900 + 1500 * spin));
      for (let nj = Math.max(0, cj - 1); nj <= Math.min(ny - 1, cj + 1); nj++) {
        for (let ni = Math.max(0, ci - 1); ni <= Math.min(nx - 1, ci + 1); ni++) {
          const nij = ni + nj * nx;
          if (seen[nij] || column[nij] <= TRACE) continue;
          seen[nij] = 1;
          cells.push(nij);
        }
      }
    }
    for (const ij of cells) {
      let k0 = 0;
      while (k0 < nz - 1 && f.theta[ij + nxy * k0] * exner[k0] > 273.15) k0++;
      const d = biggest * Math.pow(column[ij] / peak, 0.3);
      out[ij] = Math.min(limit, 1000 * Math.max(0, d - meltLoss(d, lv.zf[k0])));
    }
  }
  return out;
}
