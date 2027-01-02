import type { Grid3D } from "./Grid3D";

/**
 * Calm strip along the open edges.
 *
 * The edges let waves and cold outflow pass (openEdges.ts), but not perfectly: what is left
 * lifts the air beside the edge a little, and in very unstable air that can start
 * a line of new storms along it. The strip is narrow, because storms do form
 * beside the edge where the wind brings in fresh, moist air, and must be free to.
 *
 * Drafts that are growing into a storm are slowed in this strip. A storm that
 * comes in from the middle has a far stronger draft and leaves the map as
 * before, and the weak drafts of ordinary cloud are left alone. Rising and
 * sinking air are slowed alike: slowing only one pumps air round the whole map.
 */
/** Width of the strip, m. It is at least 2 cells and at most an eighth of the map. */
const WIDTH = 2000;
/** Time in which a draft is slowed right at the edge, s. */
const TIME = 20;
/** Speeds of a growing draft, m/s: slowing sets in over the first pair and ends over the second. */
const GROWING = [0.5, 2] as const;
const STORM = [6, 14] as const;
/** Wider cells do not hold single storms, m. */
const MAX_DX = 4000;

/** Width of the strip in cells, 0 for a map without one. */
export function calmCells(grid: Grid3D, hydrostatic: boolean): number {
  const cell = Math.min(grid.dx, grid.dy);
  if (grid.wrap || hydrostatic || cell > MAX_DX) return 0;
  return Math.max(2, Math.min(Math.round(WIDTH / cell), Math.floor(Math.min(grid.nx, grid.ny) / 8)));
}

function smooth([a, b]: readonly [number, number], x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

export function calmEdges(grid: Grid3D, w: Float32Array, dt: number, cells: number, strength: number): void {
  if (cells < 1) return;
  const { nx, ny, nz } = grid;
  for (let k = 1; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const dj = Math.min(j, ny - 1 - j);
      for (let i = 0; i < nx; i++) {
        // On to the strip on the other side.
        if (dj >= cells && i === cells) i = Math.max(i, nx - cells);
        const near = (Math.min(i, nx - 1 - i, dj) + 0.5) / cells;
        const at = grid.wIdx(i, j, k);
        const speed = Math.abs(w[at]);
        if (near >= 1 || speed <= GROWING[0]) continue;
        const growing = smooth(GROWING, speed) * (1 - smooth(STORM, speed));
        w[at] /= 1 + ((dt * strength) / TIME) * (1 - near) * growing;
      }
    }
  }
}

/** The same for one face of w in a kernel: `ww` its speed, `dEdge` its cells from the edge. */
export const calmEdgeWgsl = /* wgsl */ `
fn calmEdge(ww: f32, dEdge: i32) -> f32 {
  let near = (f32(dEdge) + 0.5) / max(par.calm, 1.0);
  if (par.calm < 1.0 || near >= 1.0) { return ww; }
  let speed = abs(ww);
  let growing = smoothstep(${GROWING[0].toFixed(1)}, ${GROWING[1].toFixed(1)}, speed) *
    (1.0 - smoothstep(${STORM[0].toFixed(1)}, ${STORM[1].toFixed(1)}, speed));
  return ww / (1.0 + par.dt * max(par.sponge, 0.0) / ${TIME.toFixed(1)} * (1.0 - near) * growing);
}
`;
