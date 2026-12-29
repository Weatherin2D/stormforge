/** Paint a grid of scale positions as a smooth or cell-by-cell image, for cross-sections and where charts lack WebGL. */
import { LUT_SIZE, NO_DATA } from "./palette";

/** Longest side of the smooth image. More is wasted: the grid has no finer detail. */
const MAX_SIDE = 900;

/** Integer upsampling that lands near a comfortable display size. */
export function smoothFactor(nx: number, ny: number): number {
  return Math.max(1, Math.min(16, Math.floor(MAX_SIDE / Math.max(nx, ny))));
}

/**
 * Cubic upsampling of the scale positions, coloured afterwards. Each sample is
 * held between its two nearest cells, so no peak or hole appears that the
 * simulation did not produce, and a cell centre keeps its exact value. `fill` holds
 * RGBA for the positions 0..1.
 */
export function paintSmooth(
  field: Float32Array,
  nx: number,
  ny: number,
  fill: Uint8Array,
  factor: number,
  out: Uint8ClampedArray,
): void {
  const w = nx * factor;
  const h = ny * factor;
  const wide = new Float32Array(w * ny);
  const at = kernel(nx, factor);
  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    for (let x = 0; x < w; x++) {
      const o = x * 5;
      const i1 = at.index[x * 4 + 1];
      const i2 = at.index[x * 4 + 2];
      wide[y * w + x] = cubic(
        field[row + at.index[x * 4]],
        field[row + i1],
        field[row + i2],
        field[row + at.index[x * 4 + 3]],
        at.weight,
        o,
      );
    }
  }
  const down = kernel(ny, factor);
  for (let y = 0; y < h; y++) {
    const r0 = down.index[y * 4] * w;
    const r1 = down.index[y * 4 + 1] * w;
    const r2 = down.index[y * 4 + 2] * w;
    const r3 = down.index[y * 4 + 3] * w;
    const k = y * 5;
    for (let x = 0; x < w; x++) {
      const t = cubic(wide[r0 + x], wide[r1 + x], wide[r2 + x], wide[r3 + x], down.weight, k);
      putColour(t, fill, out, (y * w + x) * 4);
    }
  }
}

/** One flat colour per grid cell. */
export function paintCells(
  field: Float32Array,
  fill: Uint8Array,
  out: Uint8ClampedArray,
): void {
  for (let i = 0; i < field.length; i++) putColour(field[i], fill, out, i * 4);
}

function putColour(t: number, fill: Uint8Array, out: Uint8ClampedArray, o: number): void {
  if (t < 0) {
    out[o + 3] = 0;
    return;
  }
  const n = Math.min(LUT_SIZE - 1, Math.round(t * (LUT_SIZE - 1))) * 4;
  out[o] = fill[n];
  out[o + 1] = fill[n + 1];
  out[o + 2] = fill[n + 2];
  out[o + 3] = fill[n + 3];
}

function cubic(
  a: number,
  b: number,
  c: number,
  d: number,
  w: Float32Array,
  o: number,
): number {
  // Next to an empty cell the outer samples would drag the edge around.
  const v =
    b === NO_DATA || c === NO_DATA
      ? b + (c - b) * w[o + 4]
      : a * w[o] + b * w[o + 1] + c * w[o + 2] + d * w[o + 3];
  const lo = b < c ? b : c;
  const hi = b < c ? c : b;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Catmull-Rom indices and weights (plus the linear fraction) per output sample. */
function kernel(n: number, factor: number): { index: Int32Array; weight: Float32Array } {
  const len = n * factor;
  const index = new Int32Array(len * 4);
  const weight = new Float32Array(len * 5);
  for (let x = 0; x < len; x++) {
    const s = (x + 0.5) / factor - 0.5;
    const i = Math.floor(s);
    const f = s - i;
    for (let k = 0; k < 4; k++) {
      index[x * 4 + k] = Math.min(n - 1, Math.max(0, i - 1 + k));
    }
    const f2 = f * f;
    const f3 = f2 * f;
    weight[x * 5] = -0.5 * f3 + f2 - 0.5 * f;
    weight[x * 5 + 1] = 1.5 * f3 - 2.5 * f2 + 1;
    weight[x * 5 + 2] = -1.5 * f3 + 2 * f2 + 0.5 * f;
    weight[x * 5 + 3] = 0.5 * f3 - 0.5 * f2;
    weight[x * 5 + 4] = f;
  }
  return { index, weight };
}
