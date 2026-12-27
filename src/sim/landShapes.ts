/**
 * Ready-made landscapes for the land and water map.
 *
 * Everything is worked out on the editor grid, so the simulation and the 3D
 * view get exactly the hills that are drawn on the map.
 */
import { COVER_LAKE, COVER_LAND, COVER_OCEAN, SURFACE_N } from "./surface";

export interface LandFields {
  terrain: Float32Array;
  water: Float32Array;
  kind: Float32Array;
  waterTemp: Float32Array;
  soil: Float32Array;
  veg: Float32Array;
}

export type LandscapeId = "range" | "peak" | "hills" | "valley" | "coast" | "island" | "lakes" | "forest";

export interface LandscapeOptions {
  /** Changes the details, so the same landscape can be drawn again differently. */
  seed: number;
  /** Highest ground allowed, m. */
  ceiling: number;
  /** Width of one map cell, m. */
  cellM: number;
  /** Temperature for new water, deg C. */
  waterC: number;
}

/** Steepest ground a landscape may have, rise over run. */
const MAX_SLOPE = 0.5;

export function latticeHash(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth noise, 0 to 1, one feature per unit. */
export function smoothNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = latticeHash(ix, iy, seed);
  const b = latticeHash(ix + 1, iy, seed);
  const c = latticeHash(ix, iy + 1, seed);
  const d = latticeHash(ix + 1, iy + 1, seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}

/** Layered noise, 0 to 1. */
export function layeredNoise(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let total = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * smoothNoise(x, y, seed + o * 101);
    total += amp;
    amp *= 0.5;
    // Turned a little each time, so the grid of the noise never shows.
    const nx = 1.6 * x - 1.2 * y + 5.2;
    y = 1.2 * x + 1.6 * y + 1.3;
    x = nx;
  }
  return sum / total;
}

/** Layered noise with sharp crests, 0 to 1: mountain ridges and the valleys between them. */
export function ridgedNoise(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let total = 0;
  let carry = 1;
  for (let o = 0; o < octaves; o++) {
    let r = 1 - Math.abs(2 * smoothNoise(x, y, seed + o * 101) - 1);
    r *= r;
    sum += amp * r * carry;
    total += amp;
    carry = Math.min(1, r * 1.6);
    amp *= 0.5;
    const nx = 1.6 * x - 1.2 * y + 5.2;
    y = 1.2 * x + 1.6 * y + 1.3;
    x = nx;
  }
  return sum / total;
}

function ease(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Lets ground that is too steep slide down until no slope is above the limit. */
export function limitSlope(height: Float32Array, cellM: number, limit = MAX_SLOPE): void {
  const n = SURFACE_N;
  const drop = limit * cellM;
  for (let pass = 0; pass < 60; pass++) {
    let moved = false;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const s = i + n * j;
        for (const q of [i + 1 < n ? s + 1 : -1, j + 1 < n ? s + n : -1]) {
          if (q < 0) continue;
          const d = height[s] - height[q];
          const over = Math.abs(d) - drop;
          if (over <= 1) continue;
          const shift = 0.5 * over * Math.sign(d);
          height[s] -= shift;
          height[q] += shift;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
}

export function clearLand(f: LandFields, waterC: number): void {
  f.terrain.fill(0);
  f.water.fill(0);
  f.kind.fill(COVER_LAND);
  f.soil.fill(0);
  f.veg.fill(0);
  f.waterTemp.fill(waterC);
}

/** Replaces the whole map with a landscape. */
export function drawLandscape(id: LandscapeId, f: LandFields, o: LandscapeOptions): void {
  const n = SURFACE_N;
  clearLand(f, o.waterC);
  const seed = o.seed * 977 + 13;
  const top = Math.min(o.ceiling * 0.6, 2800);
  const turn = (latticeHash(1, 2, seed) - 0.5) * 0.9;
  const ct = Math.cos(turn);
  const st = Math.sin(turn);
  const flood = (s: number, kind: number) => {
    f.kind[s] = kind;
    f.water[s] = 1;
  };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const s = i + n * j;
      const x = i / (n - 1) - 0.5;
      const y = j / (n - 1) - 0.5;
      // Bent coordinates, so nothing runs in a ruler-straight line.
      const bx = x + 0.12 * (layeredNoise(x * 3 + 7, y * 3, seed + 1, 3) - 0.5);
      const by = y + 0.12 * (layeredNoise(x * 3, y * 3 + 7, seed + 2, 3) - 0.5);
      const across = bx * ct + by * st;
      const along = -bx * st + by * ct;
      const ridges = ridgedNoise(bx * 7, by * 7, seed + 3, 4);
      const rough = layeredNoise(bx * 8, by * 8, seed + 4, 4);
      let h = 0;
      if (id === "range") {
        const spine = Math.exp(-(across * across) / (2 * 0.1 * 0.1));
        const pass = 0.72 + 0.28 * layeredNoise(along * 6, 3, seed + 5, 2);
        h = top * spine * pass * (0.45 + 0.75 * ridges) + 260 * Math.exp(-Math.abs(across) / 0.16) * rough;
      } else if (id === "peak") {
        const r = Math.hypot(bx, by);
        h = top * 1.15 * Math.exp(-r / 0.11) * (0.75 + 0.45 * ridges);
      } else if (id === "hills") {
        h = Math.min(top, 750) * Math.pow(rough, 1.8) * 1.5;
      } else if (id === "valley") {
        const wall = ease(0.07, 0.26, Math.abs(across));
        h = top * 0.75 * wall * (0.5 + 0.7 * ridges) + 40 * rough;
      } else if (id === "coast") {
        const land = -across + 0.08 + 0.1 * (rough - 0.5);
        if (land < 0) flood(s, COVER_OCEAN);
        else h = Math.min(top, 1500) * ease(0.1, 0.45, land) * (0.35 + 0.8 * ridges) + 90 * ease(0, 0.08, land) * rough;
      } else if (id === "island") {
        const land = 0.27 + 0.2 * (rough - 0.5) - Math.hypot(bx, by);
        if (land < 0) flood(s, COVER_OCEAN);
        else h = Math.min(top, 1700) * ease(0.02, 0.27, land) * (0.45 + 0.7 * ridges);
      } else if (id === "lakes") {
        const basin = layeredNoise(bx * 5 + 3, by * 5, seed + 6, 3);
        if (basin < 0.4) flood(s, COVER_LAKE);
        else h = Math.min(top, 420) * ease(0.4, 0.75, basin) * (0.4 + 0.9 * rough);
      }
      f.terrain[s] = Math.min(o.ceiling, Math.max(0, h));
      if (f.kind[s] !== COVER_LAND) continue;
      // Forest in patches, thinning out above the tree line; wetter soil on low ground.
      const patch = layeredNoise(bx * 6 + 11, by * 6 + 4, seed + 7, 4);
      const share = id === "forest" ? ease(0.36, 0.56, patch) : ease(0.5, 0.66, patch);
      f.veg[s] = share * 0.95 * (1 - ease(1500, 2100, f.terrain[s]));
      f.soil[s] = Math.min(1, Math.max(0, 0.22 + 0.5 * (patch - 0.35) + 0.3 * f.veg[s]));
    }
  }
  limitSlope(f.terrain, o.cellM);
  for (let s = 0; s < n * n; s++) if (f.kind[s] !== COVER_LAND) f.terrain[s] = 0;
}
