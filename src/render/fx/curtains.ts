/**
 * Where the rain falls thick and where it falls thin.
 *
 * Wind gathers rain into sheets: wavy curtains some ten to a hundred metres apart that sweep past. Their pattern
 * lies fixed in the air and drifts with it, and everything that draws rain near the viewer looks it up here. So
 * a dark curtain seen coming is the same one the drops thicken in when it arrives.
 *
 * The wind carries a sheet along as a whole. However flat its drops fly past, the sheet itself hangs nearly upright:
 * only the slower air near the ground makes it lean. Drawn along the path of the drops instead, all sheets in a gale
 * would point at one spot, like the walls of a tunnel.
 */
import * as THREE from "three";

/** Texels along a side of the pattern, and the metres it covers before it repeats. */
const N = 256;
const TILE = 512;
/** The drift repeats after this many metres: a whole number of tiles at every scale it is looked up at. */
const WRAP = 8192;
/** The sheets' mean in the texture. Looked up, it counts as 1. */
const MEAN = 0.36;
/** How far a sheet leans: this share of the slant of its drops, and never flatter than this (metres along per metre up). */
const LEAN = 0.35;
const LEAN_MAX = 0.75;

/** How fast rain and snow fall, m/s. snow: 0..1 how much of it is snow. */
export const sinkSpeed = (snow: number): number => 9 - 7.4 * snow;

export const CURTAIN_GLSL = /* glsl */ `
uniform sampler2D uCurtain;uniform vec2 uDrift,uLean;uniform float uSunk;
/** The place on the ground under the sheet that hangs at w (metres from the viewer), h metres up. */
vec2 footAt(vec2 w,float h){
  // It billows on the way down. The numbers are whole waves in the distance after which the drift repeats.
  vec2 d=(w+uDrift)*${(Math.PI / WRAP).toFixed(8)};
  return w+uLean*h+vec2(sin(h*.031+d.y*34.),sin(h*.024+d.x*26.))*min(h*.05,5.);
}
/** How thick the rain is in the sheet with its foot at w: about 0 to 3, 1 on average. blur in m. */
float sheetAt(vec2 w,float blur){
  float l=log2(max(blur,1.)*${(N / TILE).toFixed(3)});vec2 q=(w+uDrift)/${TILE}.;
  float a=textureLod(uCurtain,q,max(l,0.)).r,b=textureLod(uCurtain,q.yx*.25+.37,max(l-2.,0.)).g;
  return a*${(1 / MEAN).toFixed(3)}*(.3+1.4*b);
}
`;

/** Value noise that repeats after f cells, 0..1. */
function noise(f: number, seed: number): (x: number, y: number) => number {
  const g = new Float32Array(f * f);
  for (let i = 0; i < g.length; i++) {
    const v = Math.sin((i + 1) * 12.9898 + seed * 78.233) * 43758.5453;
    g[i] = v - Math.floor(v);
  }
  return (px, py) => {
    const x = (px - Math.floor(px)) * f;
    const y = (py - Math.floor(py)) * f;
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = (x - i) * (x - i) * (3 - 2 * (x - i));
    const v = (y - j) * (y - j) * (3 - 2 * (y - j));
    const at = (a: number, b: number) => g[((j + b) % f) * f + ((i + a) % f)];
    const top = at(0, 0) + (at(1, 0) - at(0, 0)) * u;
    const low = at(0, 1) + (at(1, 1) - at(0, 1)) * u;
    return top + (low - top) * v;
  };
}

/** The pattern: R curtains, G broad gusts, B strands that hang down (across x, along y), A fine grain. */
export function curtainData(): Uint8Array {
  const bendX = noise(4, 1);
  const bendY = noise(4, 2);
  const bend2 = noise(11, 3);
  const wide = noise(7, 4);
  const thin = noise(15, 5);
  const patch = noise(5, 6);
  const gust = noise(4, 7);
  const gust2 = noise(9, 8);
  const gust3 = noise(23, 9);
  const hang = noise(32, 10);
  const hang2 = noise(64, 11);
  const fine = noise(64, 12);
  const sheet = new Float32Array(N * N);
  const data = new Uint8Array(N * N * 4);
  let sum = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = (i + 0.5) / N;
      const y = (j + 0.5) / N;
      const u = x + 0.13 * (bendX(x, y) - 0.5) + 0.04 * (bend2(x, y) - 0.5);
      const v = y + 0.13 * (bendY(x, y) - 0.5) + 0.04 * (bend2(y, x) - 0.5);
      // Along the lines where noise crosses its middle run long wavy ridges: the curtains.
      const a = 1 - Math.abs(2 * wide(u, v) - 1);
      const b = 1 - Math.abs(2 * thin(u, v) - 1);
      const p = patch(x, y);
      const s = (0.62 * a ** 3 + 0.34 * b ** 2.4) * (0.45 + 0.9 * p) + 0.12 * p;
      sheet[j * N + i] = s;
      sum += s;
      const o = (j * N + i) * 4;
      data[o + 1] = 255 * (0.5 * gust(x, y) + 0.32 * gust2(x, y) + 0.18 * gust3(x, y));
      // Six bends or so along the way down.
      data[o + 2] = 255 * (0.6 * hang(x, y * 0.1875 - Math.floor(y * 0.1875)) + 0.4 * hang2(x, y * 0.125));
      data[o + 3] = 255 * fine(x, y);
    }
  }
  const k = (MEAN * N * N) / sum;
  for (let i = 0; i < sheet.length; i++) data[i * 4] = Math.min(255, 255 * sheet[i] * k);
  // The strands were only noise over part of their height: blend the two ends so that they repeat too.
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < 32; j++) {
      const o = ((N - 32 + j) * N + i) * 4 + 2;
      const t = (j + 1) / 32;
      data[o] = data[o] * (1 - t) + data[i * 4 + 2] * t;
    }
  }
  return data;
}

export class Curtains {
  readonly uniforms: Record<string, THREE.IUniform>;
  private made = false;

  constructor() {
    this.uniforms = {
      uCurtain: { value: Curtains.texture(new Uint8Array([92, 128, 128, 128]), 1) },
      uDrift: { value: new THREE.Vector2() },
      uLean: { value: new THREE.Vector2() },
      uSunk: { value: 0 },
    };
  }

  private static texture(data: Uint8Array, n: number): THREE.DataTexture {
    const t = new THREE.DataTexture(data as unknown as BufferSource, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
    return t;
  }

  /** Carries the curtains on the wind (m/s, x east, z south) past a viewer who moved, sinking at so many m/s. on: rain can be seen. */
  step(dt: number, windX: number, windZ: number, moveX: number, moveZ: number, sink: number, on: boolean): void {
    const u = this.uniforms;
    if (on && !this.made) {
      this.made = true;
      u.uCurtain.value.dispose();
      u.uCurtain.value = Curtains.texture(curtainData(), N);
    }
    const d = u.uDrift.value as THREE.Vector2;
    const wrap = (v: number) => ((v % WRAP) + WRAP) % WRAP;
    d.set(wrap(d.x + moveX - windX * dt), wrap(d.y + moveZ - windZ * dt));
    u.uSunk.value = wrap(u.uSunk.value + sink * dt);
    const lean = Math.min(LEAN / sink, LEAN_MAX / Math.max(Math.hypot(windX, windZ), 0.01));
    (u.uLean.value as THREE.Vector2).set(windX * lean, windZ * lean);
  }

  dispose(): void {
    this.uniforms.uCurtain.value.dispose();
  }
}
