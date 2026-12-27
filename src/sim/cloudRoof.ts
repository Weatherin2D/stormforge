/**
 * Finds the cloud a tornado hangs from. The solver uses it to keep a vortex under its
 * storm, and the 3D view uses it on the cloud that is drawn, so a funnel never ends in clear air.
 */

/** Cloud base above which a funnel cannot hang, m. */
export const MAX_ROOF = 2300;
/** How far from a vortex its cloud may be, m. */
export const ROOF_REACH = 4000;

/** `dip` of cloudRoof for a funnel that already hangs from a cloud. */
export const HOLD_ON = 0.3;

export interface CloudRoof {
  /** Where the funnel meets the cloud, in the units and frame of the search point. */
  x: number;
  y: number;
  /** Cloud base there, m above the ground. */
  base: number;
}

export interface RoofMap {
  nx: number;
  ny: number;
  /** Cell size, m. */
  dx: number;
  dy: number;
  /** Cloud base of every column (x runs fastest), m above the ground. Below 0 where there is no cloud. */
  base: ArrayLike<number>;
  /** Opposite sides are joined. */
  wrap?: boolean;
}

/**
 * The low, solid cloud nearest to a point (m from the corner of the map), or null when there is
 * none within reach. A lower base counts as nearer by `dip` times its height, so a new vortex
 * finds the wall cloud under an updraft before the higher base around it. Use a small `dip`
 * to hold on to the cloud a funnel already hangs from.
 */
export function cloudRoof(m: RoofMap, x: number, y: number, reach = ROOF_REACH, dip = 2): CloudRoof | null {
  const { nx, ny, dx, dy, base, wrap } = m;
  const at = (i: number, j: number): number => {
    if (wrap) return base[(((i % nx) + nx) % nx) + nx * (((j % ny) + ny) % ny)];
    return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : base[i + nx * j];
  };
  const low = (b: number) => b >= 0 && b <= MAX_ROOF;
  const found: { x: number; y: number; base: number; cost: number }[] = [];
  let best: (typeof found)[number] | null = null;
  const ri = Math.ceil(reach / dx);
  const rj = Math.ceil(reach / dy);
  const ci = Math.floor(x / dx);
  const cj = Math.floor(y / dy);
  for (let j = cj - rj; j <= cj + rj; j++) {
    for (let i = ci - ri; i <= ci + ri; i++) {
      const b = at(i, j);
      if (!low(b)) continue;
      // The nearest point of the cell, kept off its sides.
      const px = Math.min((i + 0.8) * dx, Math.max((i + 0.2) * dx, x));
      const py = Math.min((j + 0.8) * dy, Math.max((j + 0.2) * dy, y));
      const far = Math.hypot(px - x, py - y);
      if (far > reach) continue;
      // The rim of a cloud is thin and frayed: hang from further in where that is close by.
      const open = [at(i - 1, j), at(i + 1, j), at(i, j - 1), at(i, j + 1)].filter((q) => !low(q)).length;
      const c = { x: px, y: py, base: b, cost: far + dip * b + 500 * open };
      found.push(c);
      if (!best || c.cost < best.cost) best = c;
    }
  }
  if (!best) return null;
  // Nearly equal neighbours share, so the spot glides instead of hopping from cell to cell.
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sb = 0;
  for (const c of found) {
    if (Math.abs(c.x - best.x) > 1.5 * dx || Math.abs(c.y - best.y) > 1.5 * dy) continue;
    const w = Math.exp((best.cost - c.cost) / 250);
    sw += w;
    sx += w * c.x;
    sy += w * c.y;
    sb += w * c.base;
  }
  const spot = { x: sx / sw, y: sy / sw, base: sb / sw };
  return low(at(Math.floor(spot.x / dx), Math.floor(spot.y / dy))) ? spot : best;
}
