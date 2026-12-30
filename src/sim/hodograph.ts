/** Shear and storm-relative helicity of every column, and the motion a supercell would have. */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { getActiveSynoptic } from "./synoptic";

/** Supercells favour the right of the wind north of the equator and the left south of it. */
export function favouredTurn(): 1 | -1 {
  return getActiveSynoptic().latitudeDeg < 0 ? -1 : 1;
}

/** Level index (with a fraction) of a height above the ground. */
function levelAt(grid: Grid3D, k0: number, height: number): number {
  return Math.min(grid.nz - 1, Math.max(k0, grid.lv.levelOf(grid.lv.zf[k0] + height)));
}

/**
 * Bunkers et al. (2000): the mean wind of the lowest 6 km, plus 7.5 m/s across
 * the shear toward the side supercells favour. Uses the wind the storms formed in.
 */
export function stormMotion(grid: Grid3D, f: SimFields): { u: number; v: number } {
  const k6 = Math.max(1, Math.round(levelAt(grid, 0, 6000)));
  let u = 0;
  let v = 0;
  let sum = 0;
  for (let k = 0; k <= k6; k++) {
    const part = grid.lv.h[k] / grid.dz;
    u += part * f.u0[k];
    v += part * f.v0[k];
    sum += part;
  }
  const su = f.u0[k6] - f.u0[0];
  const sv = f.v0[k6] - f.v0[0];
  const mag = Math.hypot(su, sv);
  const side = mag > 0.1 ? (favouredTurn() * 7.5) / mag : 0;
  return { u: u / sum + side * sv, v: v / sum - side * su };
}

/** Wind difference between the lowest level and `height` above the ground, m/s. */
export function columnShear(grid: Grid3D, f: SimFields, i: number, j: number, k0: number, height: number): number {
  const at = levelAt(grid, k0, height);
  const a = Math.floor(at);
  const b = Math.min(grid.nz - 1, a + 1);
  const t = at - a;
  const u = grid.uCenter(f.u, i, j, a) * (1 - t) + grid.uCenter(f.u, i, j, b) * t;
  const v = grid.vCenter(f.v, i, j, a) * (1 - t) + grid.vCenter(f.v, i, j, b) * t;
  return Math.hypot(u - grid.uCenter(f.u, i, j, k0), v - grid.vCenter(f.v, i, j, k0));
}

/** Storm-relative helicity of the lowest `height` metres, m²/s². Positive where the wind veers. */
export function columnSrh(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  k0: number,
  height: number,
  motion: { u: number; v: number },
): number {
  const top = levelAt(grid, k0, height);
  let u0 = grid.uCenter(f.u, i, j, k0) - motion.u;
  let v0 = grid.vCenter(f.v, i, j, k0) - motion.v;
  let srh = 0;
  for (let k = k0 + 1; k < grid.nz && k - 1 < top; k++) {
    const part = Math.min(1, top - (k - 1));
    const u1 = u0 + part * (grid.uCenter(f.u, i, j, k) - motion.u - u0);
    const v1 = v0 + part * (grid.vCenter(f.v, i, j, k) - motion.v - v0);
    srh += u1 * v0 - u0 * v1;
    u0 = u1;
    v0 = v1;
  }
  return srh;
}
