import type { Grid3D } from "./Grid3D";
import type { Levels } from "./levels";
import type { SimFields } from "./InitFromSounding";

/** Rain water that fills the rain channel of the packed volume, and the same for hail and snow, kg/kg. */
export const RAIN_FULL = 0.0015;
export const HAIL_FULL = 0.0008;
export const SNOW_FULL = 0.0003;
/** Bend of the packed channels: byte = (water / full) ^ PACK_POW. */
export const PACK_POW = 0.65;
/** The air at a viewer's feet: the lowest this many metres count as falling on them. */
export const LOW_M = 1050;

/** How many levels make up the air at a viewer's feet. */
export function lowLevels(lv: Levels): number {
  if (!lv.even) return Math.max(1, Math.min(lv.nz, Math.round(lv.faceOf(LOW_M))));
  const { dz, nz } = lv;
  return Math.max(1, Math.min(10, Math.min(nz, Math.round(LOW_M / Math.max(1, dz)))));
}

/** What a level counts for in the air at a viewer's feet: the higher ones a little less. */
export function lowWeight(level: number, n: number): number {
  return n > 1 ? 1 - 0.35 * (level / (n - 1)) : 1;
}

/**
 * How hard it rains, hails and snows in every column, with no ceiling.
 *
 * The packed volume the clouds are drawn from has one byte for each, which is full at 1.5 g/kg of rain. The core
 * of a violent storm holds many times that, and the drops, stones and flakes around a viewer should show it.
 * Same scale as the bytes (1 = a full byte), three numbers per column: rain, hail, snow. South row first.
 */
export interface PrecipLoad {
  nx: number;
  ny: number;
  /** The heaviest in the lowest kilometre: what falls on someone standing there. */
  low: Float32Array;
  /** The heaviest anywhere in the column. */
  top: Float32Array;
}

export function precipLoad(grid: Grid3D, f: SimFields, openK: ArrayLike<number> | null = null): PrecipLoad {
  const { nx, ny, nz } = grid;
  const nxy = nx * ny;
  const low = new Float32Array(nxy * 3);
  const top = new Float32Array(nxy * 3);
  const n = lowLevels(grid.lv);
  // Work with the plain water until the end: a power for every cell would take longer than all the rest.
  const w = Float32Array.from({ length: n }, (_, k) => lowWeight(k, n) ** (1 / PACK_POW));
  const w2 = Float32Array.from({ length: n }, (_, k) => lowWeight(k, n) ** 2);
  const q = [f.qr, f.qh, f.qs];
  for (let c = 0; c < 3; c++) {
    const a = q[c];
    const part = c === 2 ? w2 : w;
    for (let k = 0; k < nz; k++) {
      const row = nxy * k;
      for (let ij = 0; ij < nxy; ij++) {
        const v = a[row + ij];
        if (!(v > 1e-7)) continue;
        const o = ij * 3 + c;
        if (v > top[o]) top[o] = v;
        const up = k - (openK ? openK[ij] : 0);
        if (up >= 0 && up < n && v * part[up] > low[o]) low[o] = v * part[up];
      }
    }
  }
  for (const m of [low, top]) {
    for (let o = 0; o < m.length; o += 3) {
      if (m[o] > 0) m[o] = (m[o] / RAIN_FULL) ** PACK_POW;
      if (m[o + 1] > 0) m[o + 1] = (m[o + 1] / HAIL_FULL) ** PACK_POW;
      if (m[o + 2] > 0) m[o + 2] = Math.sqrt(m[o + 2] / SNOW_FULL);
    }
  }
  return { nx, ny, low, top };
}
