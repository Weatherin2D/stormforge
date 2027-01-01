/**
 * What the storm's wind and hail do to trees and ground.
 *
 * Tornado paths are kept as lines with the wind along them, so the harm at a
 * place is worked out for that very place, however coarse the grid is. All
 * other wind comes from the strongest gust every column of the grid has had.
 * The wind that breaks a tree follows the tree indicators of the enhanced
 * Fujita scale (3 s gusts: large limbs 33 m/s, uprooted 40, snapped 48, bark
 * gone and only stubs left 60 to 65).
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { shiftMap } from "./groundHail";
import { coreOf, swathFactor, vortexWind, type TornadoTrack } from "./tornado";

/** Weaker gusts than this harm nothing, m/s. */
export const HARMLESS_WIND = 25;
/** Smaller hail than this harms no tree, mm. */
export const HARMLESS_HAIL = 25;

export interface PathPoint {
  /** World metres in the 3D view: x east, z south. */
  x: number;
  z: number;
  t: number;
  wind: number;
  core: number;
  /** Distance along the path, m. */
  along: number;
}

export interface PathLine {
  /** Stays the same while the path grows. */
  key: string;
  spin: 1 | -1;
  points: PathPoint[];
}

/** Tornado paths in the metres of the 3D view. `east` and `north` are where its south-west corner is over the ground. */
export function pathLines(tracks: TornadoTrack[], east: number, north: number, spanX: number, spanZ: number): PathLine[] {
  const out: PathLine[] = [];
  for (const track of tracks) {
    if (track.points.length < 2) continue;
    let along = 0;
    let core = 0;
    const points: PathPoint[] = [];
    for (const p of track.points) {
      const x = p.x - east - spanX / 2;
      const z = spanZ / 2 - (p.y - north);
      const last = points[points.length - 1];
      if (last) along += Math.hypot(x - last.x, z - last.z);
      // The point where it lifts off has no width of its own.
      core = p.width > 0 ? coreOf(p.wind, p.width) : core * 0.5;
      points.push({ x, z, t: p.t, wind: p.wind, core: Math.max(8, core), along });
    }
    out.push({ key: `${track.id}:${track.points[0].t}`, spin: track.spin, points });
  }
  return out;
}

/** How far from its centre line the stretch before point `k` does harm, m. */
export function pathReach(line: PathLine, k: number): number {
  const a = line.points[k - 1];
  const b = line.points[k];
  return Math.max(a.core, b.core) * swathFactor(Math.max(a.wind, b.wind), HARMLESS_WIND);
}

export interface Gust {
  speed: number;
  /** Where it blows to, east and south. */
  e: number;
  s: number;
}

/** Moments at which the passing vortex is looked at, in core radii before and after its closest point. */
const MOMENTS = [-1, -0.5, 0, 0.5, 1];

/** Puts the strongest wind that a stretch of a path brought to x, z in `best`, when that beats what is there. */
export function pathGust(line: PathLine, k: number, x: number, z: number, best: Gust): void {
  const a = line.points[k - 1];
  const b = line.points[k];
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  const near = len > 0 ? ((x - a.x) * dx + (z - a.z) * dz) / (len * len) : 0;
  const time = Math.max(1, b.t - a.t);
  // Its own motion adds to the wind on one side and takes from it on the other.
  const moveE = (0.5 * dx) / time;
  const moveS = (0.5 * dz) / time;
  const move = Math.hypot(moveE, moveS);
  for (const m of MOMENTS) {
    const h = Math.min(1, Math.max(0, near + (len > 0 ? (m * a.core) / len : 0)));
    const wind = a.wind + (b.wind - a.wind) * h;
    const core = a.core + (b.core - a.core) * h;
    const w = vortexWind({ wind, core, spin: line.spin }, x - a.x - dx * h, a.z + dz * h - z);
    // The class of a tornado is the strongest wind in it, motion and all.
    const scale = wind / (wind + move);
    const share = Math.min(1, Math.hypot(w.u, w.v) / Math.max(1, wind));
    let e = (w.u + moveE * share) * scale;
    let s = (-w.v + moveS * share) * scale;
    let speed = Math.hypot(e, s);
    if (speed > wind) {
      e *= wind / speed;
      s *= wind / speed;
      speed = wind;
    }
    if (speed > best.speed) {
      best.speed = speed;
      best.e = e;
      best.s = s;
    }
  }
}

/** The strongest gust and largest hail every column has had, south row first. */
export interface StormMarks {
  nx: number;
  ny: number;
  /** East and north, m/s. */
  u: Float32Array;
  v: Float32Array;
  /** Largest stone that came down, mm. */
  hail: Float32Array;
  /** The same since these were last told, for what is mended and can be broken again. */
  recent?: { u: Float32Array; v: Float32Array; hail: Float32Array };
}

/** How often a storm that goes on, no worse than before, is news, s. */
const AGAIN = 60;

/** Remembers the worst that every place on the ground went through. */
export class StormMemory {
  private marks: StormMarks | null = null;
  private time = NaN;
  private cornerI = 0;
  private cornerJ = 0;
  private changed = false;
  /** Strong wind or large hail came down since the last telling, and when that was. */
  private stormy = false;
  private told = -Infinity;

  clear(): void {
    this.marks = null;
    this.time = NaN;
    this.changed = false;
    this.stormy = false;
    this.told = -Infinity;
  }

  /**
   * `east`, `north`: the map's corner over the ground, m; `move`: its speed, m/s; `hail`: largest stone
   * lying in each column, mm; `openK`: lowest open level over painted land.
   */
  observe(
    grid: Grid3D,
    f: SimFields,
    time: number,
    hail: Float32Array | null,
    east = 0,
    north = 0,
    move: { u: number; v: number } = { u: 0, v: 0 },
    openK: ArrayLike<number> | null = null,
  ): void {
    const { nx, ny, nz } = grid;
    const ci = Math.round(east / grid.dx);
    const cj = Math.round(north / grid.dy);
    let m = this.marks;
    if (!m || m.nx !== nx || m.ny !== ny || time < this.time) {
      const make = () => new Float32Array(nx * ny);
      m = this.marks = { nx, ny, u: make(), v: make(), hail: make(), recent: { u: make(), v: make(), hail: make() } };
      this.stormy = false;
      this.told = -Infinity;
      this.cornerI = ci;
      this.cornerJ = cj;
      this.changed = false;
    }
    this.time = time;
    const di = ci - this.cornerI;
    const dj = cj - this.cornerJ;
    if (di || dj) {
      for (const key of ["u", "v", "hail"] as const) {
        m[key] = shiftMap(m[key], nx, ny, di, dj, grid.wrap);
        m.recent![key] = shiftMap(m.recent![key], nx, ny, di, dj, grid.wrap);
      }
      this.cornerI = ci;
      this.cornerJ = cj;
      this.changed = true;
    }
    const recent = m.recent!;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const s = i + nx * j;
        // Gusts bring the wind of the lowest level, 75 to 200 m up, down to the ground.
        const k = openK ? Math.min(nz - 1, openK[s]) : 0;
        const u = grid.uCenter(f.u, i, j, k) + move.u;
        const v = grid.vCenter(f.v, i, j, k) + move.v;
        const now = u * u + v * v;
        if (now > m.u[s] * m.u[s] + m.v[s] * m.v[s]) {
          m.u[s] = u;
          m.v[s] = v;
          if (now > HARMLESS_WIND * HARMLESS_WIND) this.changed = true;
        }
        if (now > recent.u[s] * recent.u[s] + recent.v[s] * recent.v[s]) {
          recent.u[s] = u;
          recent.v[s] = v;
          if (now > HARMLESS_WIND * HARMLESS_WIND) this.stormy = true;
        }
        if (hail && hail[s] > recent.hail[s]) {
          recent.hail[s] = hail[s];
          if (hail[s] > HARMLESS_HAIL) this.stormy = true;
        }
        if (hail && hail[s] > m.hail[s]) {
          m.hail[s] = hail[s];
          if (hail[s] > HARMLESS_HAIL) this.changed = true;
        }
      }
    }
  }

  /** A copy to send away, or null when nothing worth telling has happened since the last one. `all`: the receiver has none yet. */
  take(all = false): StormMarks | null {
    const m = this.marks;
    if (!m || !(all || this.changed || (this.stormy && this.time - this.told >= AGAIN))) return null;
    this.changed = this.stormy = false;
    this.told = this.time;
    const copy = (a: { u: Float32Array; v: Float32Array; hail: Float32Array }) => ({ u: a.u.slice(), v: a.v.slice(), hail: a.hail.slice() });
    const r = m.recent!;
    const out: StormMarks = { nx: m.nx, ny: m.ny, ...copy(m), recent: copy(all ? m : r) };
    for (const a of [r.u, r.v, r.hail]) a.fill(0);
    return out;
  }
}

export type TreeSort = "conifer" | "broadleaf" | "jungle" | "palm" | "acacia" | "shrub";

/** How much more or less wind each kind stands than a broadleaf tree. Palms bend, conifers catch the wind high up. */
const TOUGH: Record<TreeSort, number> = { conifer: 0.95, broadleaf: 1, jungle: 0.97, palm: 1.18, acacia: 1.02, shrub: 1.25 };

export type Fate = "standing" | "uprooted" | "snapped" | "stub";

export interface TreeHarm {
  fate: Fate;
  /** Share of its leaves and twigs that is gone, 0 to 1. */
  stripped: number;
  /** Share of its bark that is gone, 0 to 1. */
  debarked: number;
}

const ease = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** What a gust (m/s) and hail (mm) do to one tree. `r1` and `r2` (0 to 1) make every tree different: how firm it stands, and how it breaks. */
export function treeHarm(kind: TreeSort, gust: number, hail: number, r1: number, r2: number): TreeHarm {
  const g = gust / (TOUGH[kind] * (0.86 + 0.32 * r1));
  const torn = Math.max(ease(26, 62, g), 0.75 * ease(30, 90, hail));
  const debarked = ease(56, 74, g);
  let fate: Fate = "standing";
  if (kind !== "shrub" && g >= 40) {
    fate = r2 < ease(40, 58, g) ? "snapped" : "uprooted";
    // The worst wind carries the broken tops away.
    if (fate === "snapped" && r2 < ease(56, 76, g)) fate = "stub";
  }
  return { fate, stripped: torn, debarked: kind === "shrub" ? 0 : debarked };
}
