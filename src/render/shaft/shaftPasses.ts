import * as THREE from "three";
import { RAIN_LOOK, shaftVertexShader, unpackFragment } from "./shaftShader";

/** Entries of the erosion table (cloud value 0..1 → mean density after erosion). */
const ERODE_N = 17;

const passCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

/** One fullscreen pass: a triangle, its shader and its uniforms. */
class Pass {
  readonly uniforms: Record<string, THREE.IUniform>;
  private readonly scene = new THREE.Scene();
  private readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;

  constructor(fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
    this.uniforms = uniforms;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: shaftVertexShader,
      fragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms,
    });
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  /** Starts building the shader without waiting for it. */
  compile(renderer: THREE.WebGLRenderer): Set<THREE.Material> {
    return renderer.compile(this.scene, passCam);
  }

  /** Draws into whatever render target is bound. */
  draw(renderer: THREE.WebGLRenderer): void {
    this.mesh.material.uniformsNeedUpdate = true;
    renderer.render(this.scene, passCam);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

function hash(x: number, y: number, z: number, q: number): number {
  const v = Math.sin(x * 127.1 + y * 311.7 + z * 74.7 + q * 19.19) * 43758.5453;
  return v - Math.floor(v);
}

type Noise = (x: number, y: number, z: number) => number;

/** How much larger the largest bulges are than the smallest, how wide their creases are rounded, and how crooked they are. */
const SIZES = 0.35;
const ROUND = 0.25;
const CROOKED = 0.25;

/**
 * Tileable bulges, f cells per tile, high on top of each. They grow into one another as the heads of a real cloud do:
 * every place belongs to some bulge, and the creases are soft valleys. With a radius for each there would be empty gaps
 * between them, and the cloud would look like a heap of boulders.
 */
function bulges(f: number, q: number): Noise {
  const pts = new Float32Array(f * f * f * 4);
  let n = 0;
  for (let z = 0; z < f; z++) {
    for (let y = 0; y < f; y++) {
      for (let x = 0; x < f; x++) {
        pts[n++] = hash(x, y, z, q);
        pts[n++] = hash(y, z, x, q + 1);
        pts[n++] = hash(z, x, y, q + 2);
        pts[n++] = SIZES * hash(x + 5, y + 3, z + 1, q + 7) ** 1.3;
      }
    }
  }
  const bendX = valueNoise(f, q + 11);
  const bendY = valueNoise(f, q + 12);
  const bendZ = valueNoise(f, q + 13);
  return (px, py, pz) => {
    const x = px * f + (bendX(px, py, pz) - 0.5) * CROOKED;
    const y = py * f + (bendY(px, py, pz) - 0.5) * CROOKED;
    const z = pz * f + (bendZ(px, py, pz) - 0.5) * CROOKED;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    let first = 9;
    let second = 9;
    for (let k = -1; k <= 1; k++) {
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const o = ((((iz + k + f) % f) * f + ((iy + j + f) % f)) * f + ((ix + i + f) % f)) * 4;
          const dx = ix + i + pts[o] - x;
          const dy = iy + j + pts[o + 1] - y;
          const dz = iz + k + pts[o + 2] - z;
          const m = dx * dx + dy * dy + dz * dz - pts[o + 3];
          if (m < first) {
            second = first;
            first = m;
          } else if (m < second) second = m;
        }
      }
    }
    const near = Math.max(ROUND - (second - first), 0) / ROUND;
    return near * near * ROUND * 0.25 - first;
  };
}

/**
 * The values of a channel from lowest to highest, as shares of all: what the shaders' thresholds for rain, ice and
 * sheets are tuned to. Any pattern is brought to the same spread.
 */
const SPREAD = [0.03, 0.15, 0.24, 0.33, 0.41, 0.49, 0.56, 0.65, 0.76, 0.99];

/** Brings a field to that spread without changing what is higher than what. */
function levelled(field: Float32Array): Float32Array {
  const order = Float32Array.from(field).sort();
  const last = SPREAD.length - 1;
  const at = [0, 0.1, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 0.95, 1].map((p) => order[Math.min(order.length - 1, Math.floor(p * order.length))]);
  return field.map((v) => {
    let k = 0;
    while (k < last - 1 && v > at[k + 1]) k++;
    return SPREAD[k] + (SPREAD[k + 1] - SPREAD[k]) * Math.min(1, (v - at[k]) / Math.max(1e-6, at[k + 1] - at[k]));
  });
}

/** Tileable value noise, f cells per tile. */
function valueNoise(f: number, q: number): Noise {
  const lattice = new Float32Array(f * f * f);
  let n = 0;
  for (let z = 0; z < f; z++) {
    for (let y = 0; y < f; y++) {
      for (let x = 0; x < f; x++) lattice[n++] = hash(x, y, z, q);
    }
  }
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const fade = (t: number) => t * t * (3 - 2 * t);
  return (px, py, pz) => {
    const ix = Math.floor(px * f);
    const iy = Math.floor(py * f);
    const iz = Math.floor(pz * f);
    const u = fade(px * f - ix);
    const v = fade(py * f - iy);
    const w = fade(pz * f - iz);
    const g = (a: number, b: number, c: number) =>
      lattice[(((iz + c) % f) * f + ((iy + b) % f)) * f + ((ix + a) % f)];
    return mix(
      mix(mix(g(0, 0, 0), g(1, 0, 0), u), mix(g(0, 1, 0), g(1, 1, 0), u), v),
      mix(mix(g(0, 0, 1), g(1, 0, 1), u), mix(g(0, 1, 1), g(1, 1, 1), u), v),
      w,
    );
  };
}

/**
 * Tileable detail noise the shaft shader's constants are tuned to:
 * R broad lumps, G/B/A bulges at 3, 6 and 12 cells per tile. Mipmapped.
 */
export function createShaftDetail(n = 48): {
  texture: THREE.Data3DTexture;
  erosion: Float32Array;
} {
  // Always the same numbers, and slow to work out: keep them for the next run.
  const { data, erosion } = (detailCache ??= shaftDetailData(n));
  const texture = new THREE.Data3DTexture(data, n, n, n);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return { texture, erosion };
}

let detailCache: ReturnType<typeof shaftDetailData> | null = null;

export function shaftDetailData(n: number): { data: Uint8Array<ArrayBuffer>; erosion: Float32Array } {
  const v3 = valueNoise(3, 1);
  const v6 = valueNoise(6, 2);
  const v12 = valueNoise(12, 3);
  const data = new Uint8Array(new ArrayBuffer(n * n * n * 4));
  const sets = [bulges(3, 20), bulges(6, 30), bulges(12, 40)].map((noise) => {
    const field = new Float32Array(n * n * n);
    let o = 0;
    for (let k = 0; k < n; k++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) field[o++] = noise(i / n, j / n, k / n);
    return levelled(field);
  });
  let o = 0;
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const at = o / 4;
        const x = i / n;
        const y = j / n;
        const z = k / n;
        const pn = 0.55 * v3(x, y, z) + 0.3 * v6(x, y, z) + 0.15 * v12(x, y, z);
        const cut = (1 - sets[0][at]) * 0.55;
        data[o++] = 255 * Math.min(1, Math.max(0, (pn - cut) / (1 - cut)));
        for (const set of sets) data[o++] = 255 * set[at];
      }
    }
  }
  return { data, erosion: erosionTable(data) };
}

/**
 * Mean density left of each packed cloud value once puffs are carved out of it, for the light that reaches into a
 * cloud. Softer than the puffs that are drawn: light scatters around those, so a cloud shades less than it covers.
 */
function erosionTable(detail: Uint8Array): Float32Array {
  const table = new Float32Array(ERODE_N);
  for (let k = 0; k < ERODE_N; k++) {
    const x = k / (ERODE_N - 1);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < detail.length; i += 28) {
      const dn = 0.75 + 0.6 * (detail[i] / 255 - 0.5);
      const billow = (detail[i + 1] * 0.6 + detail[i + 2] * 0.28 + detail[i + 3] * 0.12) / 255;
      const e = (1 - billow) * 0.95 * 0.62;
      const c = Math.min(1, Math.max(0, (x * dn - e) / (1 - e)));
      sum += c + (c * c * (3 - 2 * c) - c) * 0.8;
      count++;
    }
    table[k] = sum / count;
  }
  return table;
}

const lightFragment = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler3D uTex;
/** Light volume size, texels. */
uniform vec3 uSize;
/** Box size, storm units. */
uniform vec3 uSpan;
uniform vec3 uSun;
uniform float uDens;
uniform float uRain;
uniform float uFieldGain;
uniform float uErode[${ERODE_N}];
uniform float uLayer;
out vec4 o;

const float SC = 4.5;
const float SR = 2.4;

float erode(float x) {
  float f = clamp(x, 0.0, 1.0) * ${(ERODE_N - 1).toFixed(1)};
  int i = int(min(f, ${(ERODE_N - 2).toFixed(1)}));
  return mix(uErode[i], uErode[i + 1], f - float(i));
}

${RAIN_LOOK}
bool outside(vec3 uv) {
  return any(lessThan(uv, vec3(0.0))) || any(greaterThan(uv, vec3(1.0)));
}

float cloudAt(vec3 p) {
  vec3 uv = p / uSpan;
  if (outside(uv)) return 0.0;
  vec4 t = textureLod(uTex, uv, 0.0);
  t.g *= 1.0 - snowPart(t, p.y);
  return erode(max(t.r, t.g) * uFieldGain);
}

float extinction(vec3 p) {
  vec3 uv = p / uSpan;
  if (outside(uv)) return 0.0;
  vec4 t = textureLod(uTex, uv, 0.0);
  float sp = snowPart(t, p.y);
  float snow = snowOf(t.g * sp);
  t.g *= 1.0 - sp;
  float rain = rainOf(t.b, max(t.r, t.g) * uFieldGain);
  return erode(max(t.r, t.g) * uFieldGain) * SC * uDens * mix(1.0, 0.3, smoothstep(11.7, 12.1, p.y))
    + rain * uRain * (0.6 + 0.45 * exp(-p.y * 1.5)) * SR + snow * uRain * SR;
}

void main() {
  vec3 p = vec3(gl_FragCoord.xy, uLayer + 0.5) / uSize * uSpan;
  // Full optical depth toward the sun (13 km), not a few point samples.
  float sun = 0.0;
  for (int i = 0; i < 30; i++) sun += extinction(p + uSun * (0.15 + 0.45 * float(i))) * 0.45;
  // Cloud straight overhead, and along four 45 deg directions.
  float up = 0.0;
  for (int i = 0; i < 16; i++) up += cloudAt(p + vec3(0.0, 0.4 + 0.8 * float(i), 0.0)) * 0.8;
  float slant = 0.0;
  for (int k = 0; k < 4; k++) {
    float a = 1.5708 * float(k);
    vec3 d = vec3(cos(a) * 0.7071, 0.7071, sin(a) * 0.7071);
    for (int i = 0; i < 8; i++) slant += cloudAt(p + d * (0.4 + 0.75 * float(i))) * 0.75;
  }
  slant *= 0.25;
  o = vec4(sqrt(clamp(vec3(sun / 24.0, up / 12.0, slant / 12.0), 0.0, 1.0)), 1.0);
}
`;

export interface LightInputs {
  volume: THREE.Texture;
  /** Box size in storm units. */
  span: THREE.Vector3;
  sun: THREE.Vector3;
  dens: number;
  rain: number;
  fieldGain: number;
  freeze: number;
  base: number;
}

/**
 * Coarse light volume of a cloud pack: optical depth toward the sun and cloud
 * depth overhead. One bake per pack replaces most of the per-step light probes.
 */
export class ShaftLight {
  private readonly pass: Pass;

  constructor(erosion: Float32Array) {
    this.pass = new Pass(lightFragment, {
      uTex: { value: null },
      uSize: { value: new THREE.Vector3() },
      uSpan: { value: new THREE.Vector3() },
      uSun: { value: new THREE.Vector3() },
      uDens: { value: 1 },
      uRain: { value: 1 },
      uFieldGain: { value: 1 },
      uFreeze: { value: 99 },
      uBase: { value: 1.35 },
      uErode: { value: erosion },
      uLayer: { value: 0 },
    });
  }

  compile(renderer: THREE.WebGLRenderer): Set<THREE.Material> {
    return this.pass.compile(renderer);
  }

  /** One throwaway slice, so the graphics driver finishes the shader before it is needed. */
  prime(renderer: THREE.WebGLRenderer, target: THREE.WebGL3DRenderTarget, volume: THREE.Texture): void {
    const u = this.pass.uniforms;
    u.uTex.value = volume;
    u.uSize.value.set(target.width, target.height, target.depth);
    u.uSpan.value.set(1, 1, 1);
    renderer.setRenderTarget(target, 0);
    this.pass.draw(renderer);
    renderer.setRenderTarget(null);
  }

  static createTarget(): THREE.WebGL3DRenderTarget {
    const target = new THREE.WebGL3DRenderTarget(48, 32, 48, {
      depthBuffer: false,
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
    });
    const t = target.texture;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    return target;
  }

  /** Layers `from` up to `to`, or all of them. */
  bake(renderer: THREE.WebGLRenderer, target: THREE.WebGL3DRenderTarget, l: LightInputs, from = 0, to = target.depth): void {
    const u = this.pass.uniforms;
    u.uTex.value = l.volume;
    u.uSize.value.set(target.width, target.height, target.depth);
    u.uSpan.value.copy(l.span);
    u.uSun.value.copy(l.sun);
    u.uDens.value = l.dens;
    u.uRain.value = l.rain;
    u.uFieldGain.value = l.fieldGain;
    u.uFreeze.value = l.freeze;
    u.uBase.value = l.base;
    for (let k = from; k < to; k++) {
      u.uLayer.value = k;
      renderer.setRenderTarget(target, k);
      this.pass.draw(renderer);
    }
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.pass.dispose();
  }
}

const bloomHead = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform vec2 uTexel;
out vec4 o;
`;

const brightFragment = /* glsl */ `${bloomHead}
void main() {
  vec3 s = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) s += texture(uSrc, (gl_FragCoord.xy + (vec2(i, j) - 1.5) * 0.25) * uTexel).rgb;
  }
  s /= 16.0;
  float m = max(max(s.r, s.g), s.b);
  o = vec4(s * max(m - 0.86, 0.0) * 7.0 / max(m, 0.001), 1.0);
}
`;

/** Shrinks the lightning picture for its glow. */
const shrinkFragment = /* glsl */ `${bloomHead}
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel;
  vec3 s = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) s += min(texture(uSrc, uv + (vec2(i, j) - 1.5) * 0.25 * uTexel).rgb, 3.0);
  }
  o = vec4(s / 16.0 * 0.34, 1.0);
}
`;

const blurFragment = /* glsl */ `${bloomHead}
uniform vec2 uDir;
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel;
  vec3 s = vec3(0.0);
  float ws = 0.0;
  for (int i = -6; i <= 6; i++) {
    float w = exp(-float(i * i) / 18.0);
    s += texture(uSrc, uv + uDir * uTexel * float(i) * 2.6).rgb * w;
    ws += w;
  }
  o = vec4(s / ws, 1.0);
}
`;

const composeFragment = /* glsl */ `${bloomHead}
uniform sampler2D uBloom;
uniform float uAmount;
uniform float uSmooth;
uniform sampler2D uBolts;
uniform float uBoltOn;
uniform sampler2D uBoltGlow;
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel;
  vec4 c4 = texture(uSrc, uv);
  vec3 c = c4.rgb;
  // Only pixels without enough history still need the spatial filter.
  float sm = uSmooth * (1.0 - smoothstep(3.0, 14.0, c4.a * 32.0));
  if (sm > 0.001) {
    // The cloud march jitters each ray by a pixel pattern; on thin cloud that shows as a checker mesh
    // that reads as foil. Where a pixel differs only a little from its 3x3 neighbourhood the grain is
    // averaged away; real edges (bolts, rims, the horizon) differ a lot and stay sharp.
    vec2 tx = uTexel;
    vec3 n1 = texture(uSrc, uv + vec2(tx.x, 0.0)).rgb + texture(uSrc, uv - vec2(tx.x, 0.0)).rgb
      + texture(uSrc, uv + vec2(0.0, tx.y)).rgb + texture(uSrc, uv - vec2(0.0, tx.y)).rgb;
    vec3 n2 = texture(uSrc, uv + tx).rgb + texture(uSrc, uv - tx).rgb
      + texture(uSrc, uv + vec2(tx.x, -tx.y)).rgb + texture(uSrc, uv + vec2(-tx.x, tx.y)).rgb;
    vec3 m = (4.0 * c + 2.0 * n1 + n2) * 0.0625;
    vec3 dv = abs(c - m);
    float d = max(dv.r, max(dv.g, dv.b));
    // Near-white pixels (lightning channels, bright rims) are left alone.
    float prot = smoothstep(0.88, 0.98, min(c.r, min(c.g, c.b)));
    c = mix(c, m, sm * (1.0 - smoothstep(0.08, 0.3, d)) * (1.0 - prot));
  }
  // Settled picture: a touch of local contrast, held inside the neighbours' range so nothing rings.
  float sh = 0.45 * smoothstep(6.0, 20.0, c4.a * 32.0);
  if (sh > 0.0) {
    vec3 l = texture(uSrc, uv - vec2(uTexel.x, 0.0)).rgb;
    vec3 r = texture(uSrc, uv + vec2(uTexel.x, 0.0)).rgb;
    vec3 d = texture(uSrc, uv - vec2(0.0, uTexel.y)).rgb;
    vec3 u = texture(uSrc, uv + vec2(0.0, uTexel.y)).rgb;
    vec3 lo = min(c, min(min(l, r), min(d, u)));
    vec3 hi = max(c, max(max(l, r), max(d, u)));
    // Flat areas have nothing to sharpen; blend any leftover grain away there instead.
    vec3 rg = hi - lo;
    float edge = smoothstep(0.012, 0.045, max(rg.r, max(rg.g, rg.b)));
    c = mix(0.2 * (c + l + r + d + u), c, edge);
    sh *= edge;
    c = clamp(c + (c - 0.25 * (l + r + d + u)) * sh, lo - 0.01, hi + 0.01);
  }
  vec3 glare = texture(uBloom, uv).rgb * uAmount;
  if (uBoltOn > 0.5) {
    // Film exposure: light adds up and burns out softly, so the core goes white while its edges
    // keep their colour.
    vec3 B = texture(uBolts, uv).rgb + texture(uBoltGlow, uv).rgb;
    vec3 lin = pow(clamp(c, 0.0, 1.0), vec3(2.2));
    c = pow(1.0 - (1.0 - lin) * exp(-B), vec3(1.0 / 2.2));
  }
  o = vec4(c + glare, 1.0);
}
`;

/**
 * Temporal upscale. The march runs at a reduced resolution with its rays shifted by a different
 * sub-pixel amount each frame. This pass keeps a full-resolution picture, moves it with the camera
 * (using each pixel's distance) and blends the new rays in where they fell. Colours the new frame
 * could not contain are pulled back into its local range, so nothing smears or ghosts.
 */
const resolveFragment = /* glsl */ `${bloomHead}
uniform sampler2D uHist;
uniform vec2 uLow;
uniform vec2 uJit;
uniform mat3 uB;
uniform mat3 uPB;
uniform vec2 uTan;
uniform vec2 uPTan;
/** Camera movement since the last frame, storm units. */
uniform vec3 uMove;
/** 1 = history may be used. */
uniform float uKeep;
/** 1 while lightning lights the scene: follow it at once. */
uniform float uFlash;
/** Each frame brings one ray of every uGrid x uGrid block. */
uniform float uGrid;
/** Sub-pixel shift the rays of the whole picture share now, in its own pixels. */
uniform vec2 uShift;

/** Catmull-Rom history lookup (5 taps): stays sharp while the camera moves. */
vec4 histAt(vec2 uv) {
  vec2 res = 1.0 / uTexel;
  vec2 pos = uv * res;
  vec2 c = floor(pos - 0.5) + 0.5;
  vec2 f = pos - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 p0 = (c - 1.0) * uTexel;
  vec2 p3 = (c + 2.0) * uTexel;
  vec2 p12 = (c + w2 / w12) * uTexel;
  vec4 s = texture(uHist, vec2(p12.x, p0.y)) * w12.x * w0.y
    + texture(uHist, vec2(p0.x, p12.y)) * w0.x * w12.y
    + texture(uHist, p12) * w12.x * w12.y
    + texture(uHist, vec2(p3.x, p12.y)) * w3.x * w12.y
    + texture(uHist, vec2(p12.x, p3.y)) * w12.x * w3.y;
  float w = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max(s / w, 0.0);
}

/** Weight of a ray d rays away; the nine around a spot add up to 1, without a jump from spot to spot. */
float spread(vec2 d) {
  vec2 a = abs(d);
  vec2 far = max(1.5 - a, 0.0);
  vec2 w = mix(0.5 * far * far, 0.75 - a * a, step(a, vec2(0.5)));
  return w.x * w.y;
}

void main() {
  vec2 suv = gl_FragCoord.xy * uTexel;
  // Where this pixel sits among the new frame's rays.
  vec2 q = suv * uLow - uJit;
  ivec2 ic = ivec2(floor(q));
  ivec2 hi = ivec2(uLow) - 1;
  vec3 m1 = vec3(0.0);
  vec3 m2 = vec3(0.0);
  vec3 mT = vec3(0.0);
  vec3 cs = vec3(0.0);
  float ws = 0.0;
  vec3 csW = vec3(0.0);
  float wsW = 0.0;
  float depth = 3e4;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      ivec2 at = ic + ivec2(i, j);
      vec4 s = texelFetch(uSrc, clamp(at, ivec2(0), hi), 0);
      vec2 d = vec2(at) + 0.5 - q;
      float w = exp(-dot(d, d) * 2.6);
      csW += s.rgb * w;
      wsW += w;
      // The same by distance in pixels of the whole picture: only rays that fell on this spot count.
      w = exp(-dot(d, d) * uGrid * uGrid * 2.6);
      cs += s.rgb * w;
      ws += w;
      m1 += s.rgb;
      mT += s.rgb * spread(d);
      m2 += s.rgb * s.rgb;
      if (i == 0 && j == 0) depth = s.a;
    }
  }
  vec3 cur = csW / wsW;
  // Waves near by move too far between frames to average.
  float waves = depth < 0.0 ? 1.0 - smoothstep(0.3, 3.0, -depth) : 0.0;
  depth = abs(depth);
  m1 /= 9.0;
  vec3 sig = sqrt(max(m2 / 9.0 - m1 * m1, 0.0));

  // Where was this point last frame?
  vec3 dir = normalize(uB * vec3((suv * 2.0 - 1.0) * uTan, 1.0));
  vec3 pv = (dir * depth + uMove) * uPB;
  vec2 puv = pv.xy / max(pv.z, 1e-4) / uPTan * 0.5 + 0.5;
  bool ok = uKeep > 0.5 && pv.z > 0.0 && all(greaterThan(puv, vec2(0.0))) && all(lessThan(puv, vec2(1.0)));
  if (!ok) {
    cur = mix(cur, m1, 0.9 * (1.0 - smoothstep(0.015, 0.06, max(sig.r, max(sig.g, sig.b)))));
    o = vec4(cur, (uGrid > 1.5 ? 0.3 / (uGrid * uGrid) : 1.0) / 32.0);
    return;
  }
  float px = length((puv - suv) / uTexel);
  vec4 h = px < 0.02 ? texelFetch(uHist, ivec2(gl_FragCoord.xy), 0) : histAt(puv);
  float n = min(h.a * 32.0, 31.0);
  float flash = uFlash;
  if (uGrid > 1.5 && uFlash > 0.0) {
    // Few rays arrive per frame, too few to redraw the picture at every flicker. So the old one takes
    // on the change of light around each spot at once, and keeps its detail. Both means fade out
    // smoothly with distance: with nine equal weights fine stripes come out reversed, and frequent
    // lightning made them grow all over the cloud.
    vec3 was = vec3(0.0);
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 d = vec2(ic + ivec2(i, j)) + 0.5 - q;
        was += texture(uHist, puv + d / uLow).rgb * spread(d);
      }
    }
    vec3 change = mT - was;
    vec3 size = abs(change);
    // Nine rays cannot tell a small change from their own grain.
    float grain = 0.006 + 0.4 * max(sig.r, max(sig.g, sig.b));
    h.rgb = max(h.rgb + change * smoothstep(grain, 2.0 * grain, max(size.r, max(size.g, size.b))), 0.0);
    flash = 0.0;
  }
  // In flat areas (rain curtains, veils) anything that varies between neighbouring rays is march
  // grain, so the local mean is the better sample; most of all while there is little history.
  float flatK = (1.0 - smoothstep(0.015, 0.06, max(sig.r, max(sig.g, sig.b)))) * (1.0 - 0.85 * waves);
  // How much of a whole frame's rays this spot got now; the frames of one round add up to 1.
  float got = 1.0;
  vec3 mean = m1;
  if (uGrid > 1.5) {
    // The nine rays lie further apart here: weighed by distance they average over the same area.
    mean = csW / wsW;
    // Until every spot has had rays of its own, those further off help out.
    float help = 0.06 * (1.0 - smoothstep(0.5, 2.0, n));
    ws += wsW * help;
    cur = (cs + csW * help) / max(ws, 1e-6);
    got = ws / 1.2083;
  }
  cur = mix(cur, mean, flatK * mix(0.9, 0.45, smoothstep(2.0, 12.0, n)));
  // Neighbouring spots get their rays at different times, and moving waves would show that as dots.
  if (uGrid > 1.5) cur = mix(cur, mean, waves);
  sig += flatK * 0.01;
  // Local range of the new frame; looser while the view is still, so the average can settle.
  float gam = mix(mix(1.1, 2.6, exp(-px * 1.5)), 0.8, flash);
  vec3 lim = sig * gam + 0.004;
  vec3 hc = clamp(h.rgb, m1 - lim, m1 + lim);
  vec3 dv = abs(hc - h.rgb);
  n *= pow(1.0 - 0.85 * smoothstep(0.02, 0.16, max(dv.r, max(dv.g, dv.b))), 1.0 / (uGrid * uGrid));
  // Distance to the nearest ray of the whole picture.
  vec2 near = fract(suv * uLow * uGrid - uShift) - 0.5;
  // A round takes longer than one whole frame would, and each frame of a moving view softens the old
  // picture a little, so a round counts for more: the picture then looks back over the same time.
  float quick = uGrid > 1.5 ? 1.5 + 1.5 * smoothstep(0.02, 0.6, px) : 1.0;
  // While it flickers the picture also looks back less far, so what the change of light left behind goes.
  if (uGrid > 1.5) quick *= 1.0 + 2.0 * uFlash;
  float a = max(got / (n + got), got * mix(mix(0.055, 0.035, flatK) * quick, 0.28, flash));
  float follow = mix(0.30, 0.65, smoothstep(0.08, 0.01, depth));
  if (uGrid < 1.5) a = max(a, follow * waves);
  a *= mix(1.0, mix(0.35, 1.0, exp(-dot(near, near) * 2.6)), smoothstep(1.0, 5.0, n));
  // Then every spot of the water follows the waves at the same pace.
  if (uGrid > 1.5) a = mix(a, max(follow * 0.6, 1.0 / (n + 1.0)), waves);
  o = vec4(mix(hc, cur, min(a, 1.0)), min(n + got, 31.0) / 32.0);
}
`;

/** What the resolve pass needs to know about this frame's camera. */
export interface ResolveInputs {
  basis: THREE.Matrix3;
  /** Camera position in storm units. */
  cam: THREE.Vector3;
  tanHalfFov: number;
  aspect: number;
  flash: number;
  /** False shows the plain frame (temporal smoothing off). */
  on: boolean;
}

/** Order in which the pixels of a block are drawn: each as far from the last as can be. */
const CELLS: Record<number, [number, number][]> = {
  1: [[0, 0]],
  2: [[0, 0], [1, 1], [1, 0], [0, 1]],
  3: [[0, 0], [1, 1], [2, 2], [1, 0], [2, 1], [0, 2], [2, 0], [0, 1], [1, 2]],
};

/** Radical inverse: an evenly spread sub-pixel sequence. */
function halton(i: number, b: number): number {
  let f = 1;
  let r = 0;
  for (let k = i; k > 0; k = Math.floor(k / b)) {
    f /= b;
    r += f * (k % b);
  }
  return r;
}

/** Light and see-through share of the tornadoes, and their distance in metres. */
export function tornadoTarget(): THREE.WebGLRenderTarget {
  const target = colorTarget(THREE.HalfFloatType, 2);
  // Half floats stop at 65 km; distances run further than that.
  target.textures[1].type = THREE.FloatType;
  target.textures[1].minFilter = target.textures[1].magFilter = THREE.NearestFilter;
  return target;
}

function colorTarget(type: THREE.TextureDataType = THREE.UnsignedByteType, count = 1): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(4, 4, {
    type,
    count,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
}

/** Bloom / glare: bright rims, the sun and lightning bleed into a soft halo. */
export class ShaftBloom {
  /** Land and sky behind the clouds, and the haze colour, for the march to read. */
  readonly back = colorTarget(THREE.HalfFloatType, 2);
  /** The full-size picture, before the glare is added. */
  readonly scene = colorTarget(THREE.HalfFloatType, 2);
  /** Full-resolution history; the two swap every frame. */
  private hist = colorTarget(THREE.HalfFloatType);
  private histPrev = colorTarget(THREE.HalfFloatType);
  private keep = false;
  private frame = 0;
  private flashHold = 0;
  private readonly prevBasis = new THREE.Matrix3();
  private readonly prevCam = new THREE.Vector3();
  private readonly prevTan = new THREE.Vector2(1, 1);
  /** This frame's sub-pixel ray offset, pixels of the march. */
  readonly jitter = new THREE.Vector2();
  /** Which pixel of each block this frame draws. */
  readonly cell = new THREE.Vector2();
  dither = 0;
  private readonly resolve = new Pass(resolveFragment, {
    uSrc: { value: this.scene.texture },
    uTexel: { value: new THREE.Vector2() },
    uHist: { value: null },
    uLow: { value: new THREE.Vector2(1, 1) },
    uJit: { value: this.jitter },
    uB: { value: new THREE.Matrix3() },
    uPB: { value: this.prevBasis },
    uTan: { value: new THREE.Vector2(1, 1) },
    uPTan: { value: this.prevTan },
    uMove: { value: new THREE.Vector3() },
    uKeep: { value: 0 },
    uFlash: { value: 0 },
    uGrid: { value: 1 },
    uShift: { value: new THREE.Vector2() },
  });
  /** What the land, tornado and cloud passes draw into, one after another; see packedMain() in shaftShader.ts. */
  private readonly packed = (() => {
    const t = colorTarget(THREE.UnsignedIntType);
    t.texture.format = THREE.RGBAIntegerFormat;
    t.texture.internalFormat = "RGBA32UI";
    t.texture.minFilter = t.texture.magFilter = THREE.NearestFilter;
    return t;
  })();
  private readonly unpack = new Pass(unpackFragment, { uPacked: { value: this.packed.texture }, uFar: { value: false } });
  private readonly a = colorTarget();
  private readonly b = colorTarget(THREE.HalfFloatType);
  private readonly g = colorTarget(THREE.HalfFloatType);
  private readonly shrink = new Pass(shrinkFragment, { uSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
  private readonly bright = new Pass(brightFragment, {
    uSrc: { value: this.scene.texture },
    uTexel: { value: new THREE.Vector2() },
  });
  private readonly blur = new Pass(blurFragment, {
    uSrc: { value: this.a.texture },
    uTexel: { value: new THREE.Vector2() },
    uDir: { value: new THREE.Vector2() },
  });
  private readonly compose = new Pass(composeFragment, {
    uSrc: { value: this.scene.texture },
    uBloom: { value: this.a.texture },
    uTexel: { value: new THREE.Vector2() },
    uAmount: { value: 0 },
    uSmooth: { value: 0.85 },
    uBolts: { value: null },
    uBoltGlow: { value: this.g.texture },
    uBoltOn: { value: 0 },
  });

  /** How much light gets through to each lightning slot, from the march. */
  get boltOcclusion(): THREE.Texture {
    return this.scene.textures[1];
  }

  /** The finished picture without glare, as it goes to the screen. */
  get picture(): THREE.Texture {
    return this.hist.texture;
  }

  /** w, h: size of the march; ow, oh: size of the finished picture; grid: the march draws one pixel of every grid x grid block. */
  setSize(w: number, h: number, ow = w, oh = h, grid = 1): void {
    const qw = Math.max(1, (w * grid) >> 2);
    const qh = Math.max(1, (h * grid) >> 2);
    this.back.setSize(w, h);
    this.scene.setSize(w, h);
    this.packed.setSize(w, h);
    this.a.setSize(qw, qh);
    this.b.setSize(qw, qh);
    this.g.setSize(qw, qh);
    this.shrink.uniforms.uTexel.value.set(1 / qw, 1 / qh);
    this.blur.uniforms.uTexel.value.set(1 / qw, 1 / qh);
    this.bright.uniforms.uTexel.value.set(1 / qw, 1 / qh);
    this.resolve.uniforms.uGrid.value = grid;
    this.compose.uniforms.uTexel.value.set(1 / ow, 1 / oh);
    this.resolve.uniforms.uTexel.value.set(1 / ow, 1 / oh);
    this.resolve.uniforms.uLow.value.set(w, h);
    if (this.hist.width !== ow || this.hist.height !== oh) {
      this.hist.setSize(ow, oh);
      this.histPrev.setSize(ow, oh);
      this.keep = false;
    }
  }

  compile(renderer: THREE.WebGLRenderer): THREE.Material[] {
    return [this.unpack, this.resolve, this.shrink, this.bright, this.blur, this.compose].flatMap((p) => [...p.compile(renderer)]);
  }

  /** Draws one of the big passes and takes its two pictures apart into `target`. far: the second one is a distance. */
  drawPacked(renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera, target: THREE.WebGLRenderTarget, far = false): void {
    renderer.setRenderTarget(this.packed);
    renderer.render(scene, cam);
    this.unpack.uniforms.uFar.value = far;
    renderer.setRenderTarget(target);
    this.unpack.draw(renderer);
  }

  /** Forget the accumulated picture (new grid, teleport). */
  cut(): void {
    this.keep = false;
  }

  /** Call before the march: picks this frame's ray offset. */
  nextFrame(on: boolean, grid = 1): void {
    this.frame = (this.frame + 1) % 36864;
    const shift = this.resolve.uniforms.uShift.value as THREE.Vector2;
    if (on) {
      // A round of grid x grid frames traces the rays of one whole picture, then the shift moves on.
      const round = Math.floor(this.frame / (grid * grid));
      const [cx, cy] = CELLS[grid][this.frame % (grid * grid)];
      const k = (round % 32) + 1;
      shift.set(halton(k, 2) - 0.5, halton(k, 3) - 0.5);
      this.cell.set(cx, cy);
      this.jitter.set((cx + 0.5 + shift.x) / grid - 0.5, (cy + 0.5 + shift.y) / grid - 0.5);
      this.dither = (round * 0.61803399) % 1;
    } else {
      shift.set(0, 0);
      this.cell.set(0, 0);
      this.jitter.set(0, 0);
      this.dither = 0;
    }
  }

  /** Blends the new march into the full-resolution picture. */
  accumulate(renderer: THREE.WebGLRenderer, r: ResolveInputs): void {
    const u = this.resolve.uniforms;
    // Keep following closely for a few frames after a flash, so no afterglow lingers.
    this.flashHold = Math.max(r.flash > 0.02 ? 1 : 0, this.flashHold - 0.12);
    const t = this.hist;
    this.hist = this.histPrev;
    this.histPrev = t;
    u.uHist.value = this.histPrev.texture;
    u.uB.value.copy(r.basis);
    u.uTan.value.set(r.tanHalfFov * r.aspect, r.tanHalfFov);
    u.uMove.value.copy(r.cam).sub(this.prevCam);
    u.uKeep.value = this.keep && r.on && u.uMove.value.length() < 1 ? 1 : 0;
    u.uFlash.value = this.flashHold;
    renderer.setRenderTarget(this.hist);
    this.resolve.draw(renderer);
    this.compose.uniforms.uSrc.value = this.hist.texture;
    this.prevBasis.copy(r.basis);
    this.prevCam.copy(r.cam);
    this.prevTan.copy(u.uTan.value);
    this.keep = r.on;
  }

  /** 0..1: how much of the march's pixel grain is averaged away (0 = off). */
  setSmooth(v: number): void {
    this.compose.uniforms.uSmooth.value = Math.min(1, Math.max(0, v));
  }

  /** Blurs the bright parts of the scene picture and draws both to the canvas. */
  present(renderer: THREE.WebGLRenderer, amount: number, bolts: THREE.Texture | null = null): void {
    renderer.setRenderTarget(this.a);
    this.bright.uniforms.uSrc.value = this.hist.texture;
    this.bright.draw(renderer);
    this.blur.uniforms.uSrc.value = this.a.texture;
    this.blur.uniforms.uDir.value.set(1, 0);
    renderer.setRenderTarget(this.b);
    this.blur.draw(renderer);
    this.blur.uniforms.uSrc.value = this.b.texture;
    this.blur.uniforms.uDir.value.set(0, 1);
    renderer.setRenderTarget(this.a);
    this.blur.draw(renderer);
    // A wide, faint glow of the lit air and lens around the lightning.
    this.compose.uniforms.uBoltOn.value = bolts ? 1 : 0;
    if (bolts) {
      this.compose.uniforms.uBolts.value = bolts;
      this.shrink.uniforms.uSrc.value = bolts;
      renderer.setRenderTarget(this.g);
      this.shrink.draw(renderer);
      for (const step of [0.8, 1.7]) {
        this.blur.uniforms.uSrc.value = this.g.texture;
        this.blur.uniforms.uDir.value.set(step, 0);
        renderer.setRenderTarget(this.b);
        this.blur.draw(renderer);
        this.blur.uniforms.uSrc.value = this.b.texture;
        this.blur.uniforms.uDir.value.set(0, step);
        renderer.setRenderTarget(this.g);
        this.blur.draw(renderer);
      }
    }
    this.compose.uniforms.uAmount.value = amount * 1.6;
    renderer.setRenderTarget(null);
    this.compose.draw(renderer);
  }

  dispose(): void {
    for (const t of [this.back, this.scene, this.packed, this.a, this.b, this.g, this.hist, this.histPrev]) t.dispose();
    for (const p of [this.unpack, this.resolve, this.shrink, this.bright, this.blur, this.compose]) p.dispose();
  }
}
