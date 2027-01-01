/**
 * Trees for the plain farmland of a run without painted land: woods where the ground shader paints
 * them (landAlbedo in shaftShader.ts), windbreaks along some paddocks, and a few lone trees.
 */
import { greenness, type LandClimate } from "./LandMap";
import type { Growth } from "./plantShapes";

const f32 = Math.fround;
const fract = (v: number) => f32(v - Math.floor(v));

/** hash() of the shaders, with the graphics card's own precision. */
function hash(x: number, y: number, z: number): number {
  const p = f32(fract(f32(f32(x * 0.3183099) + 0.1)) * 17);
  const q = f32(fract(f32(f32(y * 0.3183099) + 0.1)) * 17);
  const r = f32(fract(f32(f32(z * 0.3183099) + 0.1)) * 17);
  return fract(f32(f32(f32(p * q) * r) * f32(f32(p + q) + r)));
}

/** nz() of the shaders at a whole third coordinate. */
export function shaderNoise(x: number, y: number, z: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = x - i;
  const v = y - j;
  const a = u * u * (3 - 2 * u);
  const b = v * v * (3 - 2 * v);
  return (
    (hash(i, j, z) * (1 - a) + hash(i + 1, j, z) * a) * (1 - b) +
    (hash(i, j + 1, z) * (1 - a) + hash(i + 1, j + 1, z) * a) * b
  );
}

const ease = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export class Farmland implements Growth {
  readonly texel = 100;
  /** Set while towns or roads stand on it. */
  taken?: (x: number, z: number) => boolean;
  planted?: (x: number, z: number, side: number) => { x: number; z: number; h: number; seed: number }[];
  private readonly green: number;

  /** `unit`: metres in one storm unit. */
  constructor(private readonly unit: number, private readonly climate: LandClimate) {
    this.green = Math.max(0.42, greenness(0.35, 0.4, climate));
  }

  /** The bent paddock coordinates of landAlbedo. */
  private paddock(x: number, z: number): [number, number] {
    const px = x / this.unit;
    const pz = z / this.unit;
    const qx = 0.92 * px + 0.39 * pz;
    const qz = -0.39 * px + 0.92 * pz;
    return [
      qx + 0.3 * shaderNoise(qx * 0.9, qz * 0.9, 21) - 0.15,
      qz + 0.3 * shaderNoise(qx * 0.9, qz * 0.9, 22) - 0.15,
    ];
  }

  inside(): boolean {
    return true;
  }
  shoreAt(): number {
    return -4000;
  }
  heightAt(): number {
    return 0;
  }
  warmthAt(): number {
    return this.climate.tempC;
  }
  greenAt(): number {
    return this.green;
  }

  woodAt(x: number, z: number): number {
    const [a, b] = this.paddock(x, z);
    const wood = ease(0.6, 0.78, shaderNoise(a * 1.6, b * 1.6, 7) * 0.6 + shaderNoise(a * 6, b * 6, 8) * 0.4);
    if (wood > 0.5) return wood;
    // Rows of trees along the edges of some paddocks.
    const u = a * 2.2;
    const v = b * 2.2;
    const wide = 6 * (2.2 / this.unit);
    const i = Math.round(u);
    const j = Math.round(v);
    if (Math.abs(u - i) < wide && hash(i, Math.floor(v), 31) < 0.3) return Math.max(wood, 0.8);
    if (Math.abs(v - j) < wide && hash(Math.floor(u), j, 32) < 0.3) return Math.max(wood, 0.8);
    return wood;
  }
}
