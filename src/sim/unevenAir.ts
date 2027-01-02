/**
 * Uneven air.
 *
 * Air is never the same everywhere. Aircraft and field campaigns find moisture that differs by
 * half a gram to a gram per kilogram over 10 to 30 km, temperature by a few tenths of a degree,
 * and gentle lines along which the wind flows together (Weckwerth et al. 1996, Crook 1996). That
 * is what decides where the first storms form. A sounding holds none of it: air made from
 * a sounding alone is the same along a whole edge, so whatever it sets off comes in straight lines.
 *
 * This is one pattern in the moving air. A run starts with the part of it that lies over the map, and
 * the edges go on with the part that the wind brings next, so there is no seam between the two.
 * It is a sum of waves in every direction, with lengths a grid can carry.
 */
import { getAdvanced } from "./AdvancedSettings";
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { qsat, TFromTheta } from "./thermo";

const WAVES = 40;
/** Shortest and longest waves, m. They are also at least so many cells long. */
const SHORTEST = 7000;
const LONGEST = 32000;
const SHORTEST_CELLS = 6;
/** Typical size: share of the vapour, potential temperature (K), wind (m/s). */
const MOIST = 0.035;
const WARM = 0.2;
const WIND = 0.7;
/** The pattern is full up to the first height and gone at the second, m. */
const FULL = 1300;
const GONE = 2600;
/** The pattern changes as it travels: a wave keeps its phase for about this long, s. */
const LASTS = 7200;
/** Wider cells average over all of it, m. */
const MAX_DX = 5000;
/** Largest relative humidity the pattern may bring air to, so it makes no fog by itself. */
const NO_FOG = 0.97;

/** What the pattern adds at one place near the ground. */
export interface Uneven {
  /** Share of the vapour. */
  moist: number;
  /** Potential temperature, K. */
  warm: number;
  /** Wind, m/s. */
  u: number;
  v: number;
}

let waves = new Float64Array(0);
/** How far the air has travelled over the map, m, and for how long, s. */
let east = 0;
let north = 0;
let age = 0;
let strength = 0;

/** Draw a new pattern for a run. `random` gives numbers from 0 to 1. */
export function drawUnevenAir(grid: Grid3D, random: () => number = Math.random): void {
  east = north = age = 0;
  const cell = Math.max(grid.dx, grid.dy);
  strength = cell > MAX_DX ? 0 : Math.max(0, getAdvanced().unevenAir);
  const short = Math.max(SHORTEST, SHORTEST_CELLS * cell);
  const long = Math.max(LONGEST, 2.5 * short);
  waves = new Float64Array(6 * WAVES);
  for (let n = 0; n < WAVES; n++) {
    const length = short * (long / short) ** ((n + random()) / WAVES);
    const way = 2 * Math.PI * ((n * 0.618034 + 0.3 * random()) % 1);
    let kx = (2 * Math.PI * Math.cos(way)) / length;
    let ky = (2 * Math.PI * Math.sin(way)) / length;
    if (grid.wrap) {
      // What leaves on one side comes in on the other, so whole waves must fit.
      const fit = (k: number, side: number) => (2 * Math.PI * Math.round((k * side) / (2 * Math.PI))) / side;
      kx = fit(kx, grid.xExtent);
      ky = fit(ky, grid.yExtent);
    }
    waves.set([kx, ky, 2 * Math.PI * random(), 2 * Math.PI * random(), (2 * random() - 1) / LASTS, (2 * random() - 1) / LASTS], 6 * n);
  }
}

/** Let the pattern travel with the air, which moves over the map at (u, v) m/s. */
export function moveUnevenAir(u: number, v: number, dt: number): void {
  east += u * dt;
  north += v * dt;
  age += dt;
}

export const unevenStrength = (): number => strength;

/** The pattern at a place, metres from the south-west corner of the map. */
export function unevenAt(x: number, y: number, out: Uneven): Uneven {
  out.moist = out.warm = out.u = out.v = 0;
  if (strength <= 0) return out;
  const px = x - east;
  const py = y - north;
  let moist = 0;
  let other = 0;
  for (let n = 0; n < waves.length; n += 6) {
    const kx = waves[n];
    const ky = waves[n + 1];
    const at = kx * px + ky * py;
    const a = at + waves[n + 2] + waves[n + 4] * age;
    moist += Math.cos(a);
    other += Math.cos(at + waves[n + 3] + waves[n + 5] * age);
    // The wind flows together where the air is moist: that is what has gathered the moisture there.
    const s = Math.sin(a) / (Math.hypot(kx, ky) || 1);
    out.u -= kx * s;
    out.v -= ky * s;
  }
  const size = strength * Math.sqrt(2 / WAVES);
  // Moist spots are a little cooler, dry ones warmer, and part of the warmth has nothing to do with moisture.
  out.warm = WARM * size * (0.85 * other - 0.5 * moist);
  out.moist = MOIST * size * moist;
  out.u *= WIND * size * Math.SQRT2;
  out.v *= WIND * size * Math.SQRT2;
  return out;
}

/** Share of the pattern at a height above the ground. */
export function unevenShare(z: number): number {
  const t = Math.min(1, Math.max(0, (z - FULL) / (GONE - FULL)));
  return 1 - t * t * (3 - 2 * t);
}

/** Vapour of air at θ and p once the pattern has changed it. */
export function unevenVapour(qv: number, share: number, theta: number, p: number): number {
  const next = qv * (1 + share);
  if (share <= 0) return next;
  return Math.max(qv, Math.min(next, NO_FOG * qsat(TFromTheta(theta, p), p)));
}

/** Put the pattern on the air a run starts with. */
export function addUnevenAir(grid: Grid3D, f: SimFields, openK?: Uint16Array | null): void {
  if (strength <= 0) return;
  const { nx, ny, nz, dx, dy, lv } = grid;
  const here: Uneven = { moist: 0, warm: 0, u: 0, v: 0 };
  const nxny = nx * ny;
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const s = Math.min(i, nx - 1) + nx * Math.min(j, ny - 1);
      const k0 = openK ? openK[s] : 0;
      const ground = lv.zf[k0];
      const levels = (fn: (k: number, share: number) => void) => {
        for (let k = k0; k < nz; k++) {
          const share = unevenShare(lv.zc[k] - ground);
          if (share <= 0) break;
          fn(k, share);
        }
      };
      if (i < nx && j < ny) {
        unevenAt((i + 0.5) * dx, (j + 0.5) * dy, here);
        levels((k, share) => {
          const id = s + k * nxny;
          f.theta[id] += here.warm * share;
          f.qv[id] = unevenVapour(f.qv[id], here.moist * share, f.theta[id], f.p0[k]);
        });
      }
      if (j < ny) {
        unevenAt(i * dx, (j + 0.5) * dy, here);
        levels((k, share) => { f.u[grid.uIdx(i, j, k)] += here.u * share; });
      }
      if (i < nx) {
        unevenAt((i + 0.5) * dx, j * dy, here);
        levels((k, share) => { f.v[grid.vIdx(i, j, k)] += here.v * share; });
      }
    }
  }
}

