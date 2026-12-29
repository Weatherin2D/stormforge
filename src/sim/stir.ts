/**
 * Hand-made disturbances: a user picks a place and the air there is changed, once.
 * The solver then does with it whatever the physics says. Both solvers edit the
 * same CPU fields here (the graphics one reads them back and sends them up again),
 * so a tool behaves the same on either.
 */
import type { Grid3D } from "./Grid3D";
import type { MapSpot, SimFields } from "./InitFromSounding";
import { CRYSTAL_MASS, LF } from "./coldMicrophysics";
import { CP, exnerFromP, qsat } from "./thermo";

export type StirKind = "cold" | "moist" | "dry" | "wind" | "spin" | "seed" | "clear";

export interface StirAction {
  kind: StirKind;
  /** 0..1 from the west and south of the whole map. */
  at: MapSpot;
  /** Radius of the disturbance, m. */
  radiusM: number;
  /** cold: K colder. moist, dry, seed, clear: share 0..1. wind, spin: m/s. */
  strength: number;
  /** wind: compass direction it blows from, degrees. */
  fromDeg?: number;
  /** spin: 1 anticlockwise seen from above, -1 clockwise. */
  spin?: 1 | -1;
}

/** A spin has to span a few cells to turn at all, the others only need to reach one. */
export function stirRadius(grid: Grid3D, kind: StirKind, radiusM: number): number {
  const cell = Math.max(grid.dx, grid.dy);
  return Math.max(radiusM, (kind === "spin" ? 3 : 1.5) * cell);
}

/** 1 up to `full` metres above the ground, fading to 0 at `top`. */
function below(z: number, full: number, top: number): number {
  if (z <= full) return 1;
  if (z >= top) return 0;
  return 0.5 + 0.5 * Math.cos((Math.PI * (z - full)) / (top - full));
}

/** Coldest a cloud must be for seeding to freeze it, K. */
const SEED_TEMP = 268.15;
/** Crystals a full-strength seeding adds per kg of air. */
const SEED_CRYSTALS = 1e6;

/**
 * Change the air at a place. `ground` is the height of the painted land per column.
 * `centre` places it in metres on this grid, for a nest whose corner is elsewhere.
 * Returns false when there was nothing there for the tool to work on.
 */
export function applyStir(
  grid: Grid3D,
  f: SimFields,
  action: StirAction,
  ground?: Float32Array | null,
  centre?: { x: number; y: number },
): boolean {
  const { nx, ny, nz, dx, dy, dz } = grid;
  const { kind, strength } = action;
  const R = stirRadius(grid, kind, action.radiusM);
  const cx = centre?.x ?? Math.min(1, Math.max(0, action.at.x)) * grid.xExtent;
  const cy = centre?.y ?? Math.min(1, Math.max(0, action.at.y)) * grid.yExtent;
  /** Shortest way to the centre, which on a wrapped map can lead over the edge. */
  const across = (d: number, span: number) => (grid.wrap ? d - span * Math.round(d / span) : d);
  const offX = (x: number) => across(x - cx, grid.xExtent);
  const offY = (y: number) => across(y - cy, grid.yExtent);
  const groundAt = (i: number, j: number) => (ground ? ground[i + nx * j] : 0);
  /** Full in the middle, nothing at the rim. */
  const round = (ex: number, ey: number) => {
    const r = Math.hypot(ex, ey) / R;
    return r >= 1 ? 0 : Math.cos(0.5 * Math.PI * r) ** 2;
  };
  let changed = false;

  if (kind === "wind" || kind === "spin") {
    const from = ((action.fromDeg ?? 270) * Math.PI) / 180;
    const du = -Math.sin(from) * strength;
    const dv = -Math.cos(from) * strength;
    const turn = action.spin ?? 1;
    // Strongest swirl half-way out from the middle.
    const swirl = (ex: number, ey: number) => {
      const s = (2 * Math.hypot(ex, ey)) / R;
      return (turn * strength * (2 / R) * Math.exp(0.5 * (1 - s * s))) * below(Math.hypot(ex, ey), 0.8 * R, 1.4 * R);
    };
    const height = (z: number) => (kind === "wind" ? below(z, 2500, 4500) : below(z, 5000, 8000));
    // u sits on the west and east faces of a cell, v on its south and north faces.
    for (const axis of ["u", "v"] as const) {
      const alongX = axis === "u";
      const wide = alongX ? nx + 1 : nx;
      const deep = alongX ? ny : ny + 1;
      for (let j = 0; j < deep; j++) {
        for (let i = 0; i < wide; i++) {
          const ex = offX((i + (alongX ? 0 : 0.5)) * dx);
          const ey = offY((j + (alongX ? 0.5 : 0)) * dy);
          const flat = kind === "wind" ? round(ex, ey) * (alongX ? du : dv) : swirl(ex, ey) * (alongX ? -ey : ex);
          if (flat === 0) continue;
          const h = groundAt(Math.min(nx - 1, i), Math.min(ny - 1, j));
          for (let k = 0; k < nz; k++) {
            const z = (k + 0.5) * dz - h;
            if (z < 0) continue;
            const add = flat * height(z);
            if (add === 0) continue;
            f[axis][i + wide * (j + deep * k)] += add;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const ex = offX((i + 0.5) * dx);
      const ey = offY((j + 0.5) * dy);
      // Clearing wipes the whole circle, soft only at its rim.
      const a = kind === "clear" ? below(Math.hypot(ex, ey), 0.7 * R, R) : round(ex, ey);
      if (a <= 0) continue;
      const h = groundAt(i, j);
      for (let k = 0; k < nz; k++) {
        const z = (k + 0.5) * dz - h;
        if (z < 0) continue;
        const id = grid.idx(i, j, k);
        const p = f.p0[k];
        const exner = exnerFromP(p);
        const tk = f.theta[id] * exner;
        if (kind === "cold") {
          const w = a * below(z, 1500, 3500);
          if (w <= 0) continue;
          f.theta[id] -= strength * w;
          // Start it sinking; what hits the ground spreads out as a gust front.
          if (k > 0) {
            const face = grid.wIdx(i, j, k);
            const zf = k * dz - h;
            if (zf > 0 && zf < 3000) f.w[face] = Math.min(f.w[face], -0.6 * strength * a * Math.sin((Math.PI * zf) / 3000));
          }
          changed = true;
        } else if (kind === "moist") {
          const w = a * below(z, 2000, 3500) * strength;
          const room = 0.97 * qsat(tk, p) - f.qv[id];
          if (w <= 0 || room <= 0) continue;
          f.qv[id] += room * w;
          changed = true;
        } else if (kind === "dry") {
          const w = a * below(z, 6000, 8000) * strength;
          if (w <= 0) continue;
          f.qv[id] *= 1 - 0.85 * w;
          // Cloud in the dried air evaporates and cools it.
          const gone = f.qc[id] * w;
          f.qc[id] -= gone;
          f.theta[id] -= (gone * 2.5e6) / (CP * exner);
          changed = true;
        } else if (kind === "seed") {
          const cloud = f.qc[id];
          if (tk > SEED_TEMP || cloud < 1e-5) continue;
          const w = a * strength;
          const frozen = cloud * 0.8 * w;
          f.qc[id] -= frozen;
          f.qi[id] += frozen;
          f.theta[id] += (frozen * LF) / (CP * exner);
          f.ni[id] += Math.min(SEED_CRYSTALS * w, f.qi[id] / CRYSTAL_MASS);
          changed = true;
        } else {
          const w = a * strength;
          const water = f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
          if (water < 1e-6) continue;
          const keep = 1 - w;
          f.qc[id] *= keep;
          f.qr[id] *= keep;
          f.qi[id] *= keep;
          f.qs[id] *= keep;
          f.qg[id] *= keep;
          f.qh[id] *= keep;
          f.ni[id] *= keep;
          // Leave the air a little short of saturation, or the cloud is back at once.
          const limit = 0.9 * qsat(tk, p);
          if (f.qv[id] > limit) f.qv[id] += (limit - f.qv[id]) * w;
          changed = true;
        }
      }
    }
  }
  return changed;
}
