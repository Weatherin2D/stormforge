/**
 * Single-cell mode: one storm at a time.
 *
 * The first updraft to grow into a storm has the map to itself. It is tracked over the
 * ground, and inside a circle round it nothing is changed. Outside, drafts that are
 * growing into a storm are slowed, and rising air there is mixed with the surrounding
 * air, as happens to the clouds that stay small in nature. Small clouds, the anvil, the
 * outflow and the wind go on as before. When the storm splits, the half that is followed
 * lives on. When it has died, the next one may grow, again alone.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { findCells } from "./stormFollow";

/** Wider cells do not hold single storms, m. */
const MAX_DX = 4000;
/** Seconds between two looks at the storms. */
const INTERVAL = 20;
/** Free to grow up to here from the storm: this many times its updraft, but at least so many m and cells. */
const ROOM_SHARE = 1.5;
const ROOM = 4000;
const ROOM_CELLS = 3;
/** The slowing is full this many times further out. */
const FULL_AT = 1.5;
/** Time in which a draft is slowed, and rising air is mixed, s. */
const SLOW_TIME = 15;
const MIX_TIME = 120;
/** Drafts up to the first speed are left alone, from the second on they are slowed in full, m/s. */
const GROWING = [0.5, 2] as const;
/** The storm is looked for this far from where it should be, m, or this many cells. */
const REACH = 4000;
const REACH_CELLS = 2.5;
/** A storm not seen for this long is dead, s. */
const PATIENCE = 300;

let on = false;
/** One switch for all solvers of this thread. */
export function setSingleCell(to: boolean): void {
  on = to;
}
export function singleCellOn(): boolean {
  return on;
}

/** Whether a map has cells fine enough to hold single storms. */
export function singleCellFits(grid: Grid3D, hydrostatic: boolean): boolean {
  return !hydrostatic && Math.min(grid.dx, grid.dy) <= MAX_DX;
}

/** Where the storm is: metres from the south-west corner of the grid, and how much room it has, m. */
export interface StormRoom {
  x: number;
  y: number;
  room: number;
}

interface Offset {
  east: number;
  north: number;
}

export class SingleStorm {
  /** The storm, m over the ground, and its motion, m/s. */
  private storm: { x: number; y: number; u: number; v: number; radius: number; at: number; born: number } | null = null;
  private looked = -Infinity;

  reset(): void {
    this.storm = null;
    this.looked = -Infinity;
  }

  /** Whether this grid can be held to one storm, and the switch is on. */
  works(grid: Grid3D, hydrostatic: boolean): boolean {
    const can = on && singleCellFits(grid, hydrostatic);
    if (!can) this.reset();
    return can;
  }

  due(time: number): boolean {
    if (time < this.looked) this.reset();
    return time - this.looked >= INTERVAL;
  }

  /** `lift` is the strongest updraft of a column, `gone` how far the map has travelled, m. */
  look(time: number, grid: Grid3D, lift: (column: number) => number, gone: Offset): void {
    this.looked = time;
    const cells = findCells(grid, lift);
    const s = this.storm;
    if (!s) {
      const first = cells[0];
      if (first) this.storm = { x: first.x + gone.east, y: first.y + gone.north, u: 0, v: 0, radius: first.radius, at: time, born: time };
      return;
    }
    const dt = time - s.at;
    const px = s.x + s.u * dt;
    const py = s.y + s.v * dt;
    const reach = Math.max(REACH, REACH_CELLS * Math.max(grid.dx, grid.dy));
    let best: { dx: number; dy: number; radius: number; worth: number } | null = null;
    for (const c of cells) {
      const dx = apart(c.x + gone.east - px, grid.xExtent, grid.wrap);
      const dy = apart(c.y + gone.north - py, grid.yExtent, grid.wrap);
      const d = Math.hypot(dx, dy) / reach;
      const worth = c.strength * Math.exp(-2 * d * d);
      if (d < 1 && (!best || worth > best.worth)) best = { dx, dy, radius: c.radius, worth };
    }
    if (!best) {
      if (dt > PATIENCE) this.storm = null;
      return;
    }
    // Trust the first sightings most: the motion is not known yet.
    const age = (time - s.born) / INTERVAL;
    const near = Math.max(0.3, 2 / (age + 2));
    const turn = Math.max(0.04, 1 / (age + 2));
    s.x = px + near * best.dx;
    s.y = py + near * best.dy;
    s.u += (turn * best.dx) / dt;
    s.v += (turn * best.dy) / dt;
    s.radius += 0.2 * (best.radius - s.radius);
    s.at = time;
  }

  /** Null while there is no storm: then every cloud may become it. */
  room(time: number, grid: Grid3D, gone: Offset): StormRoom | null {
    const s = this.storm;
    if (!s) return null;
    const dt = time - s.at;
    const inside = (a: number, side: number) => (grid.wrap ? a - side * Math.floor(a / side) : a);
    return {
      x: inside(s.x + s.u * dt - gone.east, grid.xExtent),
      y: inside(s.y + s.v * dt - gone.north, grid.yExtent),
      room: Math.max(ROOM, ROOM_SHARE * s.radius, ROOM_CELLS * Math.max(grid.dx, grid.dy)),
    };
  }
}

function apart(d: number, side: number, wrap: boolean): number {
  return wrap ? d - side * Math.round(d / side) : d;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Keep other storms from growing. `f` belongs to `grid`, and so does `at`. */
export function holdToOneStorm(grid: Grid3D, f: SimFields, at: StormRoom, dt: number, openK?: Uint16Array | null): void {
  const { nx, ny, nz, dx, dy } = grid;
  const n2 = nx * ny;
  for (let j = 0; j < ny; j++) {
    const ey = apart((j + 0.5) * dy - at.y, grid.yExtent, grid.wrap);
    for (let i = 0; i < nx; i++) {
      const ex = apart((i + 0.5) * dx - at.x, grid.xExtent, grid.wrap);
      const far = smooth(at.room, FULL_AT * at.room, Math.hypot(ex, ey));
      if (far <= 0) continue;
      const c = i + nx * j;
      for (let k = openK ? openK[c] : 0; k < nz; k++) {
        const id = c + n2 * k;
        const w = f.w[id];
        const growing = far * smooth(GROWING[0], GROWING[1], Math.abs(w));
        if (growing <= 0) continue;
        if (w > 0) {
          const part = 1 - 1 / (1 + (dt / MIX_TIME) * growing);
          f.theta[id] += (f.theta0[k] - f.theta[id]) * part;
          f.qv[id] += (f.qv0[k] - f.qv[id]) * part;
        }
        f.w[id] = w / (1 + (dt / SLOW_TIME) * growing);
      }
    }
  }
}

/** The same in a kernel, for the face of w under cell (i, j, k). Needs `warm` and `colThermo`. */
export const singleCellWgsl = /* wgsl */ `
/** Share in which a draft counts as another storm: 0 in the room of the one that is allowed. */
fn otherStorm(i: i32, j: i32, ww: f32) -> f32 {
  var e = vec2<f32>((f32(i) + 0.5) * par.dx, (f32(j) + 0.5) * par.dy) - vec2<f32>(par.stormX, par.stormY);
  let side = vec2<f32>(par.nx * par.dx, par.ny * par.dy);
  e = e - side * round(e / side) * par.wrap;
  let room = max(par.stormRoom, 1.0);
  return select(0.0, 1.0, par.stormRoom > 0.0) * smoothstep(room, ${FULL_AT.toFixed(2)} * room, length(e)) *
    smoothstep(${GROWING[0].toFixed(2)}, ${GROWING[1].toFixed(2)}, abs(ww));
}
const OTHER_SLOW = ${SLOW_TIME.toFixed(1)};
const OTHER_MIX = ${MIX_TIME.toFixed(1)};
`;
