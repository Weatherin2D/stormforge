/**
 * The painted land as the 3D view draws it: one texture with height, plants,
 * soil moisture and water, and the same heights for the camera and lightning.
 *
 * Heights are those the simulation uses. Below the size of an editor cell,
 * where the simulation knows nothing, slopes get some natural roughness that
 * averages to zero, so hills do not look like polished plastic.
 */
import type { Levels } from "../../sim/levels";
import * as THREE from "three";
import { SURFACE_N, heightCap, resolveEditorCover, type NestRect, type SurfaceSpec } from "../../sim/surface";
import { layeredNoise, ridgedNoise } from "../../sim/landShapes";
import { grainAt } from "./grain";

const SIZE = 512;
/** Distances to the shore are kept up to this far, m. */
const SHORE_REACH = 4000;
/** Beyond the edge of the map hills run out over this share of its width. */
const RUN_OUT = 0.22;

/** The air over the land when the run starts. */
export interface LandClimate {
  /** Air temperature at the lowest ground, deg C. */
  tempC: number;
  /** Relative humidity there, 0 to 1. */
  humidity: number;
}

export const MILD: LandClimate = { tempC: 20, humidity: 0.65 };

/** Air cools by this much per metre up a mountain, deg C. */
export const COOLING = 0.0065;

/** How green the ground is, 0 desert to 1 soaked: damp soil and plants count most, humid air helps. */
export function greenness(soil: number, veg: number, climate: LandClimate): number {
  const air = Math.min(1, Math.max(0, (climate.humidity - 0.25) / 0.5));
  return Math.min(1, 0.34 * air + 0.75 * soil + 0.3 * veg);
}

const ease = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Share of the ground under trees for painted plants, ground this high and air this warm. */
export function treeShare(veg: number, height: number, climate: LandClimate): number {
  const warm = climate.tempC - COOLING * height;
  return ease(0.12, 0.85, veg) * ease(-1, 5, warm);
}

export interface LandBox {
  spanX: number;
  spanZ: number;
  lv: Levels;
}

/** Smooth curve through four points. */
function curve(a: number, b: number, c: number, d: number, t: number): number {
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

export class LandMap {
  /** Two layers, see uLand in the shader. */
  readonly texture: THREE.DataArrayTexture;
  /** Set while towns or roads stand on it. */
  taken?: (x: number, z: number) => boolean;
  planted?: (x: number, z: number, side: number) => { x: number; z: number; h: number; seed: number }[];
  readonly hasWater: boolean;
  /** Highest ground, m. */
  readonly top: number;
  /** How far hills reach past the edge of the map, m. */
  readonly runOut: number;
  /** Size of one texel, m. */
  readonly texel: number;
  private readonly data: Float32Array<ArrayBuffer>;
  private readonly extra: Float32Array<ArrayBuffer>;

  constructor(
    spec: SurfaceSpec,
    box: LandBox,
    part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null,
    readonly climate: LandClimate = MILD,
  ) {
    const S = SIZE;
    const n = SURFACE_N;
    const cover = resolveEditorCover(spec);
    const raw = spec.terrain && spec.terrain.length >= n * n ? spec.terrain : null;
    const cap = heightCap(box.lv);
    const { x0, y0, x1, y1 } = part ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
    const data = new Float32Array(new ArrayBuffer(S * S * 16));
    const clip = (i: number) => (i < 0 ? 0 : i > n - 1 ? n - 1 : i);
    const H = (i: number, j: number) => {
      const s = clip(i) + n * clip(j);
      return cover.ocean[s] > 0.5 || !raw ? 0 : Math.min(cap, Math.max(0, raw[s]));
    };
    let top = 0;
    for (let l = 0; l < S; l++) {
      // Row 0 is the north edge, like the ground cover texture.
      const yn = y0 + (1 - (l + 0.5) / S) * (y1 - y0);
      const fy = yn * (n - 1);
      const j = Math.min(n - 2, Math.floor(fy));
      const v = fy - j;
      for (let c = 0; c < S; c++) {
        const fx = (x0 + ((c + 0.5) / S) * (x1 - x0)) * (n - 1);
        const i = Math.min(n - 2, Math.floor(fx));
        const u = fx - i;
        const s = i + n * j;
        const at = (a: Float32Array) =>
          (a[s] * (1 - u) + a[s + 1] * u) * (1 - v) + (a[s + n] * (1 - u) + a[s + n + 1] * u) * v;
        const wet = at(cover.water);
        const o = (c + S * l) * 4;
        // Bends the shore a little, so it does not follow the square cells of the map.
        const shore = wet > 0.02 && wet < 0.98 ? wet + (layeredNoise(fx * 1.3, fy * 1.3, 31, 3) - 0.5) * 0.7 : wet;
        let h = 0;
        if (raw) {
          const row = (q: number) => curve(H(i - 1, q), H(i, q), H(i + 1, q), H(i + 2, q), u);
          h = curve(row(j - 1), row(j), row(j + 1), row(j + 2), v);
          const h00 = H(i, j);
          const h10 = H(i + 1, j);
          const h01 = H(i, j + 1);
          const h11 = H(i + 1, j + 1);
          // Rougher where the ground is steeper; water and plains stay flat.
          const relief = Math.max(h00, h10, h01, h11) - Math.min(h00, h10, h01, h11);
          const rough = Math.min(relief * 0.55 + h * 0.035, 320) * Math.max(0, 1 - wet * 2);
          if (rough > 0.5) {
            h += rough * ((ridgedNoise(fx * 0.62, fy * 0.62, 11, 4) - 0.36) + 0.5 * (layeredNoise(fx * 1.9, fy * 1.9, 19, 3) - 0.5));
          }
          h = Math.min(cap, Math.max(0, h));
        }
        if (h > top) top = h;
        data[o] = h;
        data[o + 1] = at(cover.veg);
        data[o + 2] = at(cover.soil);
        data[o + 3] = Math.min(1, Math.max(0, shore));
      }
    }
    this.data = data;
    this.extra = new Float32Array(new ArrayBuffer(S * S * 16));
    const shore = shoreDistance(data, S, box.spanX / S, box.spanZ / S);
    let wetAny = false;
    for (let q = 0; q < S * S; q++) {
      this.extra[q * 4] = shore[q];
      this.extra[q * 4 + 1] = greenness(data[q * 4 + 2], data[q * 4 + 1], climate);
      this.extra[q * 4 + 2] = treeShare(data[q * 4 + 1], data[q * 4], climate);
      if (shore[q] > 0) wetAny = true;
    }
    this.hasWater = wetAny;
    this.top = top;
    this.box = box;
    this.runOut = RUN_OUT * Math.min(box.spanX, box.spanZ);
    this.texel = Math.max(box.spanX, box.spanZ) / S;
    // Two layers of one texture: the land pass has no room for another one.
    const both = new Float32Array(data.length * 2);
    both.set(data);
    both.set(this.extra, data.length);
    const t = new THREE.DataArrayTexture(both, S, S, 2);
    t.format = THREE.RGBAFormat;
    t.type = THREE.FloatType;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    this.texture = t;
  }

  private readonly box: LandBox;

  private sample(x: number, z: number, channel: number, from = this.data): number {
    const S = SIZE;
    const clip = (v: number) => Math.min(S - 1.001, Math.max(0, v));
    const fx = clip((x / this.box.spanX + 0.5) * S - 0.5);
    const fz = clip((z / this.box.spanZ + 0.5) * S - 0.5);
    const i = Math.floor(fx);
    const l = Math.floor(fz);
    const u = fx - i;
    const v = fz - l;
    const at = (a: number, b: number) => from[(a + S * b) * 4 + channel];
    return (at(i, l) * (1 - u) + at(i + 1, l) * u) * (1 - v) + (at(i, l + 1) * (1 - u) + at(i + 1, l + 1) * u) * v;
  }

  /** Height of the ground at a world point (x east, z south), m. */
  heightAt(x: number, z: number): number {
    return this.sample(x, z, 0);
  }

  inside(x: number, z: number): boolean {
    return Math.abs(x) < this.box.spanX / 2 && Math.abs(z) < this.box.spanZ / 2;
  }

  /** Distance to the shore, m: above 0 in water, below 0 on land. */
  shoreAt(x: number, z: number): number {
    const d = this.sample(x, z, 0, this.extra);
    // The line wanders a little between the texels, as in the shader.
    return Math.abs(d) > 400 ? d : d + (grainAt(x / 640, z / 640, 0) - 0.5) * 60 + (grainAt(x / 90, z / 90, 1) - 0.5) * 7;
  }

  isWater(x: number, z: number): boolean {
    return this.shoreAt(x, z) > 0;
  }

  /** How green the ground is, 0 to 1. */
  greenAt(x: number, z: number): number {
    return this.sample(x, z, 1, this.extra);
  }

  /** 1 in a wood, 0 in the open: the same rule the ground shader draws woodland by. */
  woodAt(x: number, z: number): number {
    const share = this.treesAt(x, z);
    if (share < 0.01) return 0;
    const n = 0.55 * grainAt(x / 2300, z / 2300, 0) + 0.45 * grainAt(x / 370, z / 370, 1);
    return ease(0.93 - share, 1.09 - share, n);
  }

  /** Share of the ground under trees, 0 to 1. */
  treesAt(x: number, z: number): number {
    return this.sample(x, z, 2, this.extra);
  }

  /** Air temperature at the ground, deg C. */
  warmthAt(x: number, z: number): number {
    return this.climate.tempC - COOLING * this.heightAt(x, z);
  }

  dispose(): void {
    this.texture.dispose();
  }
}

/** Distance in metres from every texel to the line where the water share passes one half. */
export function shoreDistance(data: Float32Array, S: number, dx: number, dz: number): Float32Array {
  const d = new Float32Array(S * S).fill(SHORE_REACH);
  const w = (i: number, l: number) => data[(Math.min(S - 1, Math.max(0, i)) + S * Math.min(S - 1, Math.max(0, l))) * 4 + 3] - 0.5;
  for (let l = 0; l < S; l++) {
    for (let i = 0; i < S; i++) {
      const v = w(i, l);
      const near = [w(i - 1, l), w(i + 1, l), w(i, l - 1), w(i, l + 1)];
      if (!near.some((q) => q > 0 !== v > 0)) continue;
      // Next to the shore: value over slope.
      const g = Math.hypot((near[1] - near[0]) / (2 * dx), (near[3] - near[2]) / (2 * dz));
      d[i + S * l] = Math.min(Math.abs(v) / Math.max(g, 1e-6), Math.hypot(dx, dz));
    }
  }
  // Spread outward: each texel is one step further than its neighbours, measured square to the shore.
  const relax = (i: number, l: number) => {
    const q = i + S * l;
    const a = Math.min(i > 0 ? d[q - 1] : SHORE_REACH, i < S - 1 ? d[q + 1] : SHORE_REACH);
    const b = Math.min(l > 0 ? d[q - S] : SHORE_REACH, l < S - 1 ? d[q + S] : SHORE_REACH);
    let v = Math.min(a + dx, b + dz);
    const sum = 1 / (dx * dx) + 1 / (dz * dz);
    const mean = (a / (dx * dx) + b / (dz * dz)) / sum;
    const root = mean * mean - ((a * a) / (dx * dx) + (b * b) / (dz * dz) - 1) / sum;
    if (root >= 0) {
      const t = mean + Math.sqrt(root);
      if (t >= Math.max(a, b)) v = Math.min(v, t);
    }
    if (v < d[q]) d[q] = v;
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let l = 0; l < S; l++) for (let i = 0; i < S; i++) relax(i, l);
    for (let l = 0; l < S; l++) for (let i = S - 1; i >= 0; i--) relax(i, l);
    for (let l = S - 1; l >= 0; l--) for (let i = 0; i < S; i++) relax(i, l);
    for (let l = S - 1; l >= 0; l--) for (let i = S - 1; i >= 0; i--) relax(i, l);
  }
  for (let l = 0; l < S; l++) for (let i = 0; i < S; i++) if (w(i, l) <= 0) d[i + S * l] *= -1;
  return d;
}

/** Anything in the spec that the 3D view should draw. */
export function hasLand(spec: SurfaceSpec | null | undefined): spec is SurfaceSpec {
  const any = (a: ArrayLike<number> | null | undefined, min: number) => {
    if (a) for (let i = 0; i < a.length; i++) if (a[i] > min) return true;
    return false;
  };
  return !!spec && (any(spec.terrain, 1) || any(spec.kind, 0.5) || any(spec.water, 0.02) || any(spec.soil, 0.02) || any(spec.veg, 0.02));
}
