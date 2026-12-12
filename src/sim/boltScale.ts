/**
 * Lightning offsets were tuned as cell counts on a ~1 km sandbox grid.
 * Keep those distances in metres so coarse cells do not stretch the channel.
 */
export const BOLT_REF_CELL_M = 1000;

/** Walk a reference-cell bolt offset, converted to the current grid. */
export function stepBoltAway(
  i: number,
  j: number,
  nx: number,
  ny: number,
  dx: number,
  dy: number,
  minCells: number,
  extra: number,
): { i: number; j: number } {
  const distM =
    (minCells + Math.floor(Math.random() * Math.max(1, extra))) * BOLT_REF_CELL_M;
  const ang = Math.random() * Math.PI * 2;
  const clampI = (v: number) => Math.max(0, Math.min(nx - 1, v));
  const clampJ = (v: number) => Math.max(0, Math.min(ny - 1, v));
  return {
    i: clampI(i + Math.round((Math.cos(ang) * distM) / Math.max(dx, 1))),
    j: clampJ(j + Math.round((Math.sin(ang) * distM) / Math.max(dy, 1))),
  };
}

/**
 * Ornament / fork scale. Reference look at 1 km cells; coarser grids shrink
 * the tree so a low-resolution thunderstorm does not wear a domain-sized bolt.
 */
export function boltResolutionScale(dx: number, dy: number): number {
  const cell = Math.max(1, Math.min(dx, dy));
  return Math.min(1.2, Math.max(0.32, BOLT_REF_CELL_M / cell));
}

/** Walk an endpoint back toward the origin until its column is inside cloud. */
export function holdBoltInCloud(
  i: number,
  j: number,
  endI: number,
  endJ: number,
  cloudy: (i: number, j: number) => boolean,
): { i: number; j: number } {
  let x = endI;
  let y = endJ;
  const guard = Math.abs(endI - i) + Math.abs(endJ - j) + 2;
  for (let n = 0; n < guard; n++) {
    if (cloudy(x, y)) return { i: x, j: y };
    if (x === i && y === j) break;
    if (x !== i) x += x < i ? 1 : -1;
    if (y !== j) y += y < j ? 1 : -1;
  }
  return { i, j };
}
