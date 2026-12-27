/**
 * The painted land as the 3D view draws it: one texture with height, plants,
 * soil moisture and water, and the same heights for the camera and lightning.
 *
 * Heights are those the simulation uses. Below the size of an editor cell,
 * where the simulation knows nothing, slopes get some natural roughness that
 * averages to zero, so hills do not look like polished plastic.
 */
import * as THREE from "three";
import { SURFACE_N, heightCap, resolveEditorCover, type NestRect, type SurfaceSpec } from "../../sim/surface";
import { layeredNoise, ridgedNoise } from "../../sim/landShapes";

const SIZE = 512;
/** Beyond the edge of the map hills run out over this share of its width. */
const RUN_OUT = 0.22;

export interface LandBox {
  spanX: number;
  spanZ: number;
  zTop: number;
  dz: number;
  nz: number;
}

/** Smooth curve through four points. */
function curve(a: number, b: number, c: number, d: number, t: number): number {
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

export class LandMap {
  readonly texture: THREE.DataTexture;
  /** Highest ground, m. */
  readonly top: number;
  /** How far hills reach past the edge of the map, m. */
  readonly runOut: number;
  /** Size of one texel, m. */
  readonly texel: number;
  private readonly data: Float32Array<ArrayBuffer>;

  constructor(spec: SurfaceSpec, box: LandBox, part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null) {
    const S = SIZE;
    const n = SURFACE_N;
    const cover = resolveEditorCover(spec);
    const raw = spec.terrain && spec.terrain.length >= n * n ? spec.terrain : null;
    const cap = heightCap(box.zTop, box.dz, box.nz);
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
    this.top = top;
    this.box = box;
    this.runOut = RUN_OUT * Math.min(box.spanX, box.spanZ);
    this.texel = Math.max(box.spanX, box.spanZ) / S;
    const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    this.texture = t;
  }

  private readonly box: LandBox;

  private sample(x: number, z: number, channel: number): number {
    const S = SIZE;
    const clip = (v: number) => Math.min(S - 1.001, Math.max(0, v));
    const fx = clip((x / this.box.spanX + 0.5) * S - 0.5);
    const fz = clip((z / this.box.spanZ + 0.5) * S - 0.5);
    const i = Math.floor(fx);
    const l = Math.floor(fz);
    const u = fx - i;
    const v = fz - l;
    const at = (a: number, b: number) => this.data[(a + S * b) * 4 + channel];
    return (at(i, l) * (1 - u) + at(i + 1, l) * u) * (1 - v) + (at(i, l + 1) * (1 - u) + at(i + 1, l + 1) * u) * v;
  }

  /** Height of the ground at a world point (x east, z south), m. */
  heightAt(x: number, z: number): number {
    return this.sample(x, z, 0);
  }

  isWater(x: number, z: number): boolean {
    return this.sample(x, z, 3) > 0.5;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

/** Anything in the spec that the 3D view should draw. */
export function hasLand(spec: SurfaceSpec | null | undefined): spec is SurfaceSpec {
  const any = (a: ArrayLike<number> | null | undefined, min: number) => {
    if (a) for (let i = 0; i < a.length; i++) if (a[i] > min) return true;
    return false;
  };
  return !!spec && (any(spec.terrain, 1) || any(spec.kind, 0.5) || any(spec.water, 0.02) || any(spec.soil, 0.02) || any(spec.veg, 0.02));
}
