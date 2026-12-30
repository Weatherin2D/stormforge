import { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";

/**
 * Conservation and health diagnostics for the C-grid anelastic solver.
 * These routines are read-only: they never repair or clamp model state.
 *
 * The anelastic constraint is div(rho0 * u) = 0.  rho0 is cell-centred
 * horizontally and rho0w is defined on vertical faces, matching SimFields.
 */
export interface DynamicsDiagnostics {
  /** Maximum |div(rho0 u)|, kg m^-3 s^-1. */
  maxAbsMassDivergence: number;
  /** RMS div(rho0 u), kg m^-3 s^-1. */
  rmsMassDivergence: number;
  /** Maximum |div(rho0 u)| / rho0, s^-1. */
  maxAbsAnelasticDivergence: number;
  /** Domain-integrated kinetic energy, J. */
  kineticEnergy: number;
  /** Domain-integrated vapour + condensate mass, kg. */
  totalWaterMass: number;
  /** Number of non-finite values across prognostic 3-D fields. */
  nonFiniteValues: number;
  /** Minimum value across water mixing-ratio fields, kg kg^-1. */
  minimumWaterMixingRatio: number;
}

const WATER_FIELDS = ["qv", "qc", "qr", "qi", "qs", "qg", "qh"] as const;

/** Compute diagnostics without mutating the simulation state. */
export function diagnoseDynamics(
  grid: Grid3D,
  fields: SimFields,
): DynamicsDiagnostics {
  const { nx, ny, nz, dx, dy, lv } = grid;
  let maxAbsMassDivergence = 0;
  let sumDivergenceSquared = 0;
  let divergenceCount = 0;
  let kineticEnergy = 0;
  let totalWaterMass = 0;
  let nonFiniteValues = 0;
  let minimumWaterMixingRatio = Number.POSITIVE_INFINITY;
  let minimumBaseDensity = Number.POSITIVE_INFINITY;

  for (let k = 0; k < nz; k++) {
    const cellVolume = dx * dy * lv.h[k];
    const rho = Math.max(1e-8, fields.rho0[k] || 1e-8);
    const rhoWBottom = Math.max(1e-8, fields.rho0w[k] || rho);
    const rhoWTop = Math.max(1e-8, fields.rho0w[k + 1] || rho);
    minimumBaseDensity = Math.min(minimumBaseDensity, rho);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = grid.idx(i, j, k);
        const du = (fields.u[grid.uIdx(i + 1, j, k)] - fields.u[grid.uIdx(i, j, k)]) / dx;
        const dv = (fields.v[grid.vIdx(i, j + 1, k)] - fields.v[grid.vIdx(i, j, k)]) / dy;
        const dw = (
          rhoWTop * fields.w[grid.wIdx(i, j, k + 1)] -
          rhoWBottom * fields.w[grid.wIdx(i, j, k)]
        ) / lv.h[k];
        const massDivergence = rho * (du + dv) + dw;
        const absDivergence = Math.abs(massDivergence);
        if (Number.isFinite(massDivergence)) {
          maxAbsMassDivergence = Math.max(maxAbsMassDivergence, absDivergence);
          sumDivergenceSquared += massDivergence * massDivergence;
          divergenceCount++;
        } else {
          nonFiniteValues++;
        }

        const uc = 0.5 * (fields.u[grid.uIdx(i, j, k)] + fields.u[grid.uIdx(i + 1, j, k)]);
        const vc = 0.5 * (fields.v[grid.vIdx(i, j, k)] + fields.v[grid.vIdx(i, j + 1, k)]);
        const wc = 0.5 * (fields.w[grid.wIdx(i, j, k)] + fields.w[grid.wIdx(i, j, k + 1)]);
        const speedSquared = uc * uc + vc * vc + wc * wc;
        if (Number.isFinite(speedSquared)) kineticEnergy += 0.5 * rho * speedSquared * cellVolume;
        else nonFiniteValues++;

        for (const key of WATER_FIELDS) {
          const value = fields[key][c];
          if (!Number.isFinite(value)) {
            nonFiniteValues++;
            continue;
          }
          minimumWaterMixingRatio = Math.min(minimumWaterMixingRatio, value);
          totalWaterMass += rho * value * cellVolume;
        }
      }
    }
  }

  if (!Number.isFinite(minimumWaterMixingRatio)) minimumWaterMixingRatio = 0;
  return {
    maxAbsMassDivergence,
    rmsMassDivergence: divergenceCount ? Math.sqrt(sumDivergenceSquared / divergenceCount) : 0,
    maxAbsAnelasticDivergence: maxAbsMassDivergence / Math.max(1e-8, minimumBaseDensity),
    kineticEnergy,
    totalWaterMass,
    nonFiniteValues,
    minimumWaterMixingRatio,
  };
}
