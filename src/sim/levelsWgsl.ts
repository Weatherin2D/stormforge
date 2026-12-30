/**
 * The layer heights for the graphics card. Every kernel that turns a layer number into metres reads them from
 * its uniform block, so one set of kernels serves equal and unequal layers.
 */
import type { Grid3D } from "./Grid3D";
import { sliceSource, volumeDisplaySize } from "./Grid3D";
import { pressureColumn } from "./levels";

/** Rows of a table: one for each layer, and one for the top. */
export const LEVEL_ROWS = 130;
/** More layers than this do not fit the tables. */
export const MAX_GPU_LAYERS = LEVEL_ROWS - 2;

/** Thickness, 1 / thickness, 1 / distance down to the middle of the layer below, height of the middle. */
export function levelTable(g: Grid3D): Float32Array {
  const { nz, h, hw, zc } = g.lv;
  const out = new Float32Array(4 * LEVEL_ROWS);
  for (let k = 0; k <= nz; k++) {
    const own = Math.min(k, nz - 1);
    out.set([h[own], 1 / h[own], 1 / hw[k], k < nz ? zc[k] : g.zTop], 4 * k);
  }
  return out;
}

/** Column solve of the pressure (pressureColumn): fine map, then the map of half the resolution. */
export function pressureTable(g: Grid3D, rho0: Float32Array, rho0w: Float32Array): Float32Array {
  const fine = pressureColumn(g.lv, rho0, rho0w, g.dx, g.dy);
  const half = pressureColumn(g.lv, rho0, rho0w, 2 * g.dx, 2 * g.dy);
  const out = new Float32Array(4 * LEVEL_ROWS);
  for (let k = 0; k < g.nz; k++) out.set([fine.inv[k], fine.up[k], half.inv[k], half.up[k]], 4 * k);
  return out;
}

/** For each slice of the picture: the layer under its middle, the share of the one above, first and end of the layers inside. */
export function sliceTable(g: Grid3D): Float32Array {
  const d = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
  const out = new Float32Array(4 * LEVEL_ROWS);
  for (let row = 0; row < d.nz; row++) {
    if (g.lv.even) {
      const from = Math.min(g.nz - 1, row * d.sz);
      out.set([from, 0, from, Math.min(g.nz, from + d.sz)], 4 * row);
    } else {
      const s = sliceSource(g.lv, d.nz, row);
      out.set([s.lo, s.up, s.from, s.to], 4 * row);
    }
  }
  return out;
}
