/**
 * Slow column physics: the surface energy balance and boundary layer, then a
 * weak clear-sky relaxation of the free troposphere.
 */

import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { getAdvanced } from "./AdvancedSettings";
import {
  stepSurfaceEnergy,
  type SurfaceContext,
  type SurfaceState,
} from "./surfaceEnergy";

/**
 * Newtonian cooling of clear air toward θ0, so free-troposphere temperature
 * cannot drift forever. It leaves the lowest 1.5 km and cloud alone, where the
 * energy balance and cloud radiation act.
 */
export function stepClearSkyRelaxation(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  openK?: Uint16Array | null,
): void {
  const rate = (Math.max(0, getAdvanced().clearSkyCooling) / 86400) * dt;
  if (!(rate > 0)) return;
  const { nx, ny, nz, dz } = grid;
  const nxny = nx * ny;
  const depth = Math.max(2, Math.ceil(1500 / Math.max(dz, 1)));
  for (let ij = 0; ij < nxny; ij++) {
    for (let k = (openK ? openK[ij] : 0) + depth; k < nz; k++) {
      const id = ij + k * nxny;
      if (f.qc[id] + f.qi[id] > 5e-5) continue;
      const d = f.theta0[k] - f.theta[id];
      const step = d < 0 ? Math.max(d, -rate) : Math.min(d, rate * 0.25);
      f.theta[id] += Math.max(-0.2, Math.min(0.2, step));
    }
  }
}

export function stepSlowColumnPhysics(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  ctx: SurfaceContext,
  state: SurfaceState,
): void {
  stepSurfaceEnergy(grid, f, dt, ctx, state);
  stepClearSkyRelaxation(grid, f, dt, ctx.openK);
}
