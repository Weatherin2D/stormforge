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
): void {
  const { nx, ny, nz, dz } = grid;
  const nxny = nx * ny;
  const { rho0 } = f;
  scratch.fill(0);
  for (let k = 0; k < nz; k++) {
    const rho = rho0[k];
    for (let ij = 0; ij < nxny; ij++) {
      const q = field[ij + k * nxny];
      if (q <= 0) continue;
      const cells = Math.min(48, (speed(q, rho) * dt) / Math.max(dz, 1));
      if (cells <= 0) {
        scratch[ij + k * nxny] += q;
        continue;
      }
      const kDest = k - cells;
      const k0 = Math.floor(kDest);
      const upper = kDest - k0;
      let share = 0;
      if (k0 >= 0) scratch[ij + k0 * nxny] += (q * (1 - upper) * rho) / rho0[k0];
      else share += 1 - upper;
      if (k0 >= -1) {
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
