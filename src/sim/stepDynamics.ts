/**
 * Grid-scale helper for the hydrostatic core:
 *   - Horizontal spike broadening (mixGridScale)
 *
 * Painted “slow physics” writers (cloud-top cooling, synoptic omega forcing,
 * marine stratus seeding, BL mixing writers) intentionally do not live here.
 */

import { Grid3D, nearIdx } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { getAdvanced } from "./AdvancedSettings";

/**
 * Spread a one-column spike sideways, then stop.
 *
 * Advection does not mix across the wind, so an updraft and its rain stay
 * one column wide and stretch into a ribbon. A ribbon is a line of spikes:
 * each column is much stronger than the air on either side. That excess is
 * handed to the neighboring columns until the line is a few cells wide.
 * A storm that already spans several columns is not a spike, so its core
 * stays put. The balanced front (the part in thetaEnv / qvEnv) is not touched.
 */
let mixPlane: Float32Array = new Float32Array(0);
let mixOut: Float32Array = new Float32Array(0);
const mixLow = new Int32Array(8);

export function mixGridScale(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  thetaEnv: Float32Array,
  qvEnv: Float32Array,
  openK: Uint16Array | null,
): void {
  const mix = getAdvanced().horizMixing;
  if (mix <= 0 || dt <= 0) return;
  // Rate form so coarse hydrostatic steps and fine storm steps spread
  // spikes at the same physical pace (old bite was per-substep).
  const biteRate = 0.07 + 0.05 * mix; // 1/s of excess handed outward
  const bite = Math.min(0.55, 1 - Math.exp(-biteRate * dt));
  const { nx, ny, nz } = grid;
  broadenCells(grid.wrap, f.theta, thetaEnv, nx, ny, nz, bite, 0.35, openK, false);
  broadenCells(grid.wrap, f.qv, qvEnv, nx, ny, nz, bite, 2e-5, openK, true);
  broadenCells(grid.wrap, f.qc, null, nx, ny, nz, bite, 1e-5, openK, true);
  broadenCells(grid.wrap, f.qr, null, nx, ny, nz, bite, 1e-5, openK, true);
  broadenCells(grid.wrap, f.qi, null, nx, ny, nz, bite, 1e-6, openK, true);
  broadenCells(grid.wrap, f.qs, null, nx, ny, nz, bite, 1e-6, openK, true);
  broadenCells(grid.wrap, f.qg, null, nx, ny, nz, bite, 1e-6, openK, true);
  broadenCells(grid.wrap, f.qh, null, nx, ny, nz, bite, 1e-6, openK, true);
  broadenCells(grid.wrap, f.ni, null, nx, ny, nz, bite, 1, openK, true);
  broadenCells(grid.wrap, f.w, null, nx, ny, nz + 1, bite, 0.3, openK, false, true);
}

function planePair(n: number): [Float32Array, Float32Array] {
  if (mixPlane.length < n) mixPlane = new Float32Array(n);
  if (mixOut.length < n) mixOut = new Float32Array(n);
  return [mixPlane, mixOut];
}

/**
 * Hand the excess of a one-column extremum to the weaker cells around it.
 * `wFaces` indexes the staggered vertical velocity (an extra level, lids skipped).
 */
function broadenCells(
  wrap: boolean,
  field: Float32Array,
  env: Float32Array | null,
  nx: number,
  ny: number,
  nz: number,
  bite: number,
  eps: number,
  openK: Uint16Array | null,
  nonNeg: boolean,
  wFaces = false,
): void {
  const nxy = nx * ny;
  const [src, out] = planePair(nxy);
  const k0 = wFaces ? 1 : 0;
  const k1 = wFaces ? nz - 1 : nz;
  for (let k = k0; k < k1; k++) {
    const base = k * nxy;
    if (!openK && !env) {
      // A level without any excess to hand on stays as it is.
      let calm = true;
      for (let id = base, end = base + nxy; id < end; id++) {
        const v = field[id];
        if (v >= eps || v < 0) {
          calm = false;
          break;
        }
      }
      if (calm) continue;
    }
    for (let s = 0; s < nxy; s++) {
      const buried = openK
        ? wFaces
          ? k <= openK[s]
          : k < openK[s]
        : false;
      if (buried) {
        src[s] = 0;
        continue;
      }
      src[s] = env ? field[base + s] - env[base + s] : field[base + s];
    }
    out.set(src);
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      for (let i = 0; i < nx; i++) {
        const s = row + i;
        const buried = openK
          ? wFaces
            ? k <= openK[s]
            : k < openK[s]
          : false;
        if (buried) continue;
        const c = src[s];
        if (Math.abs(c) < eps) continue;
        let sum = 0;
        let count = 0;
        let lowN = 0;
        let extremum = true;
        if (!openK && i > 0 && i < nx - 1 && j > 0 && j < ny - 1) {
          // Nearly every cell has a stronger neighbour, and most show it at once.
          const a = src[s - nx - 1], b = src[s - nx], d = src[s - nx + 1], e = src[s - 1];
          const g = src[s + 1], h = src[s + nx - 1], l = src[s + nx], m = src[s + nx + 1];
          if (c > 0 ? a > c || b > c || d > c || e > c || g > c || h > c || l > c || m > c
            : a < c || b < c || d < c || e < c || g < c || h < c || l < c || m < c) continue;
        }
        for (let dj = -1; dj <= 1; dj++) {
          const jj = wrap ? nearIdx(j + dj, ny, true) : j + dj;
          if (jj < 0 || jj >= ny) continue;
          for (let di = -1; di <= 1; di++) {
            if (di === 0 && dj === 0) continue;
            const ii = wrap ? nearIdx(i + di, nx, true) : i + di;
            if (ii < 0 || ii >= nx) continue;
            const ns = jj * nx + ii;
            const nb = openK
              ? wFaces
                ? k <= openK[ns]
                : k < openK[ns]
              : false;
            if (nb) continue;
            const v = src[ns];
            sum += v;
            count++;
            if (c > 0 ? v > c : v < c) extremum = false;
            if (Math.abs(v) < Math.abs(c)) mixLow[lowN++] = ns;
          }
        }
        if (!extremum || count < 3 || lowN === 0) continue;
        const avg = sum / count;
        if (Math.abs(c) <= 1.22 * Math.abs(avg)) continue;
        const move = bite * (c - avg);
        out[s] -= move;
        const share = move / lowN;
        for (let n = 0; n < lowN; n++) out[mixLow[n]] += share;
      }
    }
    for (let s = 0; s < nxy; s++) {
      const buried = openK
        ? wFaces
          ? k <= openK[s]
          : k < openK[s]
        : false;
      if (buried) continue;
      let next = out[s];
      if (nonNeg && !env && next < 0) next = 0;
      const id = base + s;
      if (env) {
        const v = env[id] + next;
        field[id] = nonNeg && v < 0 ? 0 : v;
      } else {
        field[id] = next;
      }
    }
  }
}
