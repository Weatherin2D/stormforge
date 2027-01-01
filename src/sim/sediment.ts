import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";

/**
 * Let one species fall for `dt`. Mass is conserved: the ratio thins as it
 * reaches denser air, and only the part that passes the ground lands. Landed
 * mass goes to `accum` in mm liquid equivalent.
 */
export function sediment(
  grid: Grid3D,
  f: SimFields,
  field: Float32Array,
  scratch: Float32Array,
  dt: number,
  accum: Float32Array | null,
  speed: (value: number, rho: number) => number,
  /** `share` is the fraction of the cell that landed. */
  onGround?: (ij: number, q: number, rho: number, mm: number, share: number) => void,
  /** Lowest open layer of each column over painted hills. What falls lands on it. */
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dz } = grid;
  const nxny = nx * ny;
  const { rho0 } = f;
  // Most of the time some kinds are nowhere at all.
  let none = true;
  for (let id = 0, end = nxny * nz; id < end; id++) {
    if (field[id] !== 0) {
      none = false;
      break;
    }
  }
  if (none) return;
  if (!grid.lv.even) {
    fallThrough(grid, f, field, dt, accum, speed, onGround, openK);
    return;
  }
  scratch.fill(0);
  for (let k = 0; k < nz; k++) {
    const rho = rho0[k];
    for (let ij = 0; ij < nxny; ij++) {
      const q = field[ij + k * nxny];
      if (q <= 0) continue;
      const floor = openK ? openK[ij] : 0;
      if (k < floor) continue;
      const cells = Math.min(48, (speed(q, rho) * dt) / Math.max(dz, 1));
      if (cells <= 0) {
        scratch[ij + k * nxny] += q;
        continue;
      }
      const kDest = k - cells;
      const k0 = Math.floor(kDest);
      const upper = kDest - k0;
      let share = 0;
      if (k0 >= floor) scratch[ij + k0 * nxny] += (q * (1 - upper) * rho) / rho0[k0];
      else share += 1 - upper;
      if (k0 >= floor - 1) {
        if (upper > 0) scratch[ij + (k0 + 1) * nxny] += (q * upper * rho) / rho0[k0 + 1];
      } else share += upper;
      if (share > 0 && accum) {
        const mm = q * share * rho * dz;
        accum[ij] += mm;
        if (dt > 0) f.precipRate[ij] += (mm / dt) * 3600;
        onGround?.(ij, q, rho, mm, share);
      }
    }
  }
  field.set(scratch);
}

/**
 * The same through layers of unequal thickness. In one step a drop can pass a dozen of the thin layers at the
 * ground but not half a layer aloft, so each layer hands on what falls out of it, from the top down, and
 * keeps no more than fits the speed it falls at (implicit upwind). Nothing is lost or made.
 */
function fallThrough(
  grid: Grid3D,
  f: SimFields,
  field: Float32Array,
  dt: number,
  accum: Float32Array | null,
  speed: (value: number, rho: number) => number,
  onGround?: (ij: number, q: number, rho: number, mm: number, share: number) => void,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  const { rho0 } = f;
  for (let ij = 0; ij < nxny; ij++) {
    const floor = openK ? openK[ij] : 0;
    /** Mass coming down from the layer above in this step (kg/m²), and what it is thinned to there (kg/m³). */
    let coming = 0;
    let above = 0;
    for (let k = nz - 1; k >= floor; k--) {
      const id = ij + k * nxny;
      const q = field[id];
      if (q <= 0 && coming <= 0) continue;
      const rho = rho0[k];
      const v = speed(Math.max(q, above / rho), rho);
      const all = q * rho * lv.h[k] + coming;
      const left = all / (1 + (v * dt) / lv.h[k]);
      field[id] = left / (rho * lv.h[k]);
      coming = all - left;
      above = left / lv.h[k];
    }
    if (coming > 0 && accum) {
      accum[ij] += coming;
      if (dt > 0) f.precipRate[ij] += (coming / dt) * 3600;
      const q = field[ij + floor * nxny];
      onGround?.(ij, q, rho0[floor], coming, coming / Math.max(1e-12, q * rho0[floor] * lv.h[floor]));
    }
  }
}
