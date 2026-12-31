/**
 * What a satellite picture is drawn from: two layers of cloud (high ice cloud and
 * whatever lies below it), the ground, and where the sun stands. The satellite maps
 * carry this behind their painted colours, so a replayed map can be lit again.
 *
 * Layout: SCENE_PLANES pictures of nx*ny RGBA, row 0 in the north, then SCENE_TAIL
 * floats. Plane 0 is the ordinary painted map.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import type { MapProductId } from "./mapProducts";
import { visibleDepth } from "./cloudOptics";
import { drawnGround, waterShare } from "./surface";
import type { SunVector } from "./SurfaceRadiation";
import { EARTH_RADIUS } from "./SurfaceRadiation";
import { TFromTheta, qsat } from "./thermo";

export const SCENE_PLANES = 5;
export const SCENE_TAIL = 20;
/** Optical depth at the top of its byte, which counts ln(1 + depth). */
export const DEPTH_FULL = Math.log(1 + 600);
/** Metres per step of the cloud-base byte. */
export const BASE_STEP = 100;
/** Updraft at the top of its byte, m/s. */
export const LIFT_FULL = 40;

export interface SkyState {
  /** Simulation seconds. */
  time: number;
  /** The sun over the middle of the whole map. */
  sun: SunVector;
  /** Of a nest: its middle, in metres from there. */
  middle?: { x: number; y: number };
  /** Distance the map has travelled over the ground, m. */
  frame: { east: number; north: number };
}

export function isSatellite(id: MapProductId): boolean {
  return id === "vis" || id === "ir";
}

/** Bytes of one map as the simulation hands it over. */
export function mapBytes(id: MapProductId, nx: number, ny: number): number {
  const plain = nx * ny * 4;
  return isSatellite(id) ? plain * SCENE_PLANES + SCENE_TAIL * 4 : plain;
}

/**
 * How far the air has carried the fine texture of each cloud layer over the ground,
 * km. Summed up while the run goes on, so a wind that changes does not make it jump.
 */
const drift = { time: 0, highE: 0, highN: 0, lowE: 0, lowN: 0, streakE: 1, streakN: 0 };

function follow(grid: Grid3D, f: SimFields, split: number, time: number): void {
  const at = (z: number) => Math.min(grid.nz - 1, Math.max(0, Math.round(grid.lv.levelOf(z))));
  const high = at(split + 3000);
  const low = at(2500);
  let dt = time - drift.time;
  const fresh = dt < 0 || time <= 0;
  if (fresh) {
    drift.highE = drift.highN = drift.lowE = drift.lowN = 0;
    dt = time;
  }
  drift.time = time;
  const km = dt / 1000;
  drift.highE += f.u0[high] * km;
  drift.highN += f.v0[high] * km;
  drift.lowE += f.u0[low] * km;
  drift.lowN += f.v0[low] * km;
  // Anvils stretch along the wind up there as the storm below feels it.
  const e = f.u0[high] - f.u0[low];
  const n = f.v0[high] - f.v0[low];
  const speed = Math.hypot(e, n);
  if (speed < 1) return;
  // Turning the streaks would swing the whole texture round, so small changes wait.
  if (fresh || (e * drift.streakE + n * drift.streakN) / speed < 0.85) {
    drift.streakE = e / speed;
    drift.streakN = n / speed;
  }
}

/** Fill planes 1 and up, and the tail. `out` must hold mapBytes(). */
export function packScene(grid: Grid3D, f: SimFields, sky: SkyState, out: Uint8Array): void {
  const { nx, ny, nz, lv } = grid;
  const n = nx * ny;
  // Ice cloud above about -25 °C, everything warmer below.
  let ks = 1;
  while (ks < nz - 1 && TFromTheta(f.theta0[ks], f.p0[ks]) > 248) ks++;
  const split = lv.zf[ks];
  follow(grid, f, split, sky.time);

  const layers = [cloudLayer(grid, f, ks, nz), cloudLayer(grid, f, 0, ks)];
  const lift = new Float32Array(n);
  for (let k = 1; k < nz; k++) {
    for (let c = 0, id = k * n; c < n; c++, id++) if (f.w[id] > lift[c]) lift[c] = f.w[id];
  }

  const tempC = TFromTheta(f.theta0[0], f.p0[0]) - 273.15;
  const humidity = Math.min(1, f.qv0[0] / qsat(tempC + 273.15, f.p0[0]));
  const air = 0.34 * clamp01((humidity - 0.25) / 0.5);
  const land = drawnGround(n);
  const water = waterShare(grid);
  let highest = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      const p = (i + (ny - 1 - j) * nx) * 4;
      for (let l = 0; l < 2; l++) {
        const { depth, top, base } = layers[l];
        const o = p + n * 4 * (1 + l);
        if (top[c] > highest) highest = top[c];
        const m = Math.round(top[c]);
        out[o] = m >> 8;
        out[o + 1] = m & 255;
        out[o + 2] = Math.round(base[c] / BASE_STEP);
        out[o + 3] = Math.min(255, Math.round((Math.log(1 + depth[c]) / DEPTH_FULL) * 255));
      }
      const height = Math.max(0, Math.round(land.height?.[c] ?? 0));
      const soil = land.soil?.[c] ?? 0;
      const veg = land.veg?.[c] ?? 0;
      const g = p + n * 12;
      out[g] = byte(water ? water[c] : 0);
      // The same rule as greenness() in LandMap.ts, which draws the land in 3D.
      out[g + 1] = byte(air + 0.75 * soil + 0.3 * veg);
      out[g + 2] = byte(veg);
      out[g + 3] = byte(1 - Math.exp(-Math.max(0, f.snowDepth[c] || 0) / 0.015));
      const h = p + n * 16;
      out[h] = height >> 8;
      out[h + 1] = height & 255;
      out[h + 2] = byte(1 - Math.exp(-Math.max(0, f.rainAccum[c] || 0) / 8));
      out[h + 3] = byte(lift[c] / LIFT_FULL);
    }
  }

  const tail = new Float32Array(SCENE_TAIL);
  tail.set([
    sky.sun.east, sky.sun.north, sky.sun.up,
    drift.highE, drift.highN, drift.lowE, drift.lowN,
    drift.streakE, drift.streakN,
    sky.time,
    sky.frame.east / 1000, sky.frame.north / 1000,
    tempC, humidity,
    grid.wrap ? 1 : 0,
    highest,
    // How far the sun shifts per km from the middle, radians; a map with joined edges has one sun.
    grid.wrap ? 0 : 1000 / EARTH_RADIUS,
    (sky.middle?.x ?? 0) / 1000, (sky.middle?.y ?? 0) / 1000,
  ]);
  out.set(new Uint8Array(tail.buffer), n * 4 * SCENE_PLANES);
}

/** Optical depth, top and base (m) of the cloud between two levels. */
function cloudLayer(
  grid: Grid3D,
  f: SimFields,
  from: number,
  to: number,
): { depth: Float32Array; top: Float32Array; base: Float32Array } {
  const { nx, ny, lv } = grid;
  const n = nx * ny;
  const depth = new Float32Array(n);
  const top = new Float32Array(n);
  const base = new Float32Array(n);
  for (let k = from; k < to; k++) {
    const grams = f.rho0[k] * lv.h[k] * 1000;
    for (let c = 0, id = k * n; c < n; c++, id++) depth[c] += visibleDepth(f, id, grams);
  }
  const above = new Float32Array(n);
  for (let k = to - 1; k >= from; k--) {
    const grams = f.rho0[k] * lv.h[k] * 1000;
    for (let c = 0, id = k * n; c < n; c++, id++) {
      if (depth[c] < 0.02) continue;
      const tau = visibleDepth(f, id, grams);
      if (!(tau > 0)) continue;
      const next = above[c] + tau;
      // The eye settles one optical depth in, or halfway into thin cloud.
      const seen = Math.min(1, depth[c] * 0.5);
      if (above[c] < seen && next >= seen) top[c] = lv.faceHeight(k + 1 - (seen - above[c]) / tau);
      const most = depth[c] * 0.95;
      if (above[c] < most && next >= most) base[c] = lv.faceHeight(k + 1 - (most - above[c]) / tau);
      above[c] = next;
    }
  }
  return { depth, top, base };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function byte(share: number): number {
  return Math.round(clamp01(share) * 255);
}
