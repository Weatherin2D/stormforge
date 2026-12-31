import * as THREE from "three";
import { RAIN_LOOK, shaftVertexShader } from "./shaftShader";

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

/** Tileable Worley billows, f cells per tile, 1 at the feature points. */
function worley(f: number, q: number): Noise {
  const pts = new Float32Array(f * f * f * 3);
  let n = 0;
  for (let z = 0; z < f; z++) {
    for (let y = 0; y < f; y++) {
      for (let x = 0; x < f; x++) {
        pts[n++] = hash(x, y, z, q);
        pts[n++] = hash(y, z, x, q + 1);
        pts[n++] = hash(z, x, y, q + 2);
      }
    }
  }
  return (px, py, pz) => {
    const x = px * f;
    const y = py * f;
    const z = pz * f;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    let m = 9;
    for (let k = -1; k <= 1; k++) {
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const o = (((iz + k + f) % f) * f + ((iy + j + f) % f)) * f + ((ix + i + f) % f);
          const dx = ix + i + pts[o * 3] - x;
          const dy = iy + j + pts[o * 3 + 1] - y;
          const dz = iz + k + pts[o * 3 + 2] - z;
          m = Math.min(m, dx * dx + dy * dy + dz * dz);
        }
      }
    }
    return 1 - Math.min(1, Math.sqrt(m) * 1.15);
  };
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
 * R Perlin-Worley, G/B/A Worley at 3, 6 and 12 cells per tile. Mipmapped.
 */
export function createShaftDetail(n = 48): {
  texture: THREE.Data3DTexture;
  erosion: Float32Array;
} {
  const v3 = valueNoise(3, 1);
  const v6 = valueNoise(6, 2);
  const v12 = valueNoise(12, 3);
  const w3 = worley(3, 20);
  const w6 = worley(6, 30);
  const w12 = worley(12, 40);
  const data = new Uint8Array(new ArrayBuffer(n * n * n * 4));
  let o = 0;
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = i / n;
        const y = j / n;
        const z = k / n;
        const pn = 0.55 * v3(x, y, z) + 0.3 * v6(x, y, z) + 0.15 * v12(x, y, z);
        const w1 = w3(x, y, z);
        const cut = (1 - w1) * 0.55;
        data[o++] = 255 * Math.min(1, Math.max(0, (pn - cut) / (1 - cut)));
        data[o++] = 255 * w1;
        data[o++] = 255 * w6(x, y, z);
        data[o++] = 255 * w12(x, y, z);
      }
    }
  }

  const texture = new THREE.Data3DTexture(data, n, n, n);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return { texture, erosion: erosionTable(data) };
}

/** Mean density the shader's coarse erosion leaves for each packed cloud value. */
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
  return erode(max(t.r, t.g) * uFieldGain);
}

float extinction(vec3 p) {
  vec3 uv = p / uSpan;
  if (outside(uv)) return 0.0;
  vec4 t = textureLod(uTex, uv, 0.0);
  float rain = rainOf(t.b, max(t.r, t.g) * uFieldGain);
  return erode(max(t.r, t.g) * uFieldGain) * SC * uDens * mix(1.0, 0.3, smoothstep(11.7, 12.1, p.y))
    + rain * uRain * (0.6 + 0.45 * exp(-p.y * 1.5)) * SR;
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
      uErode: { value: erosion },
      uLayer: { value: 0 },
    });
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

  bake(renderer: THREE.WebGLRenderer, target: THREE.WebGL3DRenderTarget, l: LightInputs): void {
    const u = this.pass.uniforms;
    u.uTex.value = l.volume;
    u.uSize.value.set(target.width, target.height, target.depth);
    u.uSpan.value.copy(l.span);
    u.uSun.value.copy(l.sun);
    u.uDens.value = l.dens;
    u.uRain.value = l.rain;
    u.uFieldGain.value = l.fieldGain;
    for (let k = 0; k < target.depth; k++) {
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
  ivec2 at = ivec2(gl_FragCoord.xy) * 4;
  vec3 s = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) s += texelFetch(uSrc, at + ivec2(i, j), 0).rgb;
  }
  s /= 16.0;
  float m = max(max(s.r, s.g), s.b);
  o = vec4(s * max(m - 0.86, 0.0) * 7.0 / max(m, 0.001), 1.0);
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
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel;
  vec3 c = texture(uSrc, uv).rgb;
  if (uSmooth > 0.001) {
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
    c = mix(c, m, uSmooth * (1.0 - smoothstep(0.08, 0.3, d)) * (1.0 - prot));
  }
  o = vec4(c + texture(uBloom, uv).rgb * uAmount, 1.0);
}
`;

function colorTarget(): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(4, 4, {
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
}

/** Bloom / glare: bright rims, the sun and lightning bleed into a soft halo. */
export class ShaftBloom {
  /** The full-size picture, before the glare is added. */
  readonly scene = colorTarget();
  private readonly a = colorTarget();
  private readonly b = colorTarget();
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
  });

  setSize(w: number, h: number): void {
    const qw = Math.max(1, w >> 2);
    const qh = Math.max(1, h >> 2);
    this.scene.setSize(w, h);
    this.a.setSize(qw, qh);
    this.b.setSize(qw, qh);
    this.blur.uniforms.uTexel.value.set(1 / qw, 1 / qh);
    this.compose.uniforms.uTexel.value.set(1 / w, 1 / h);
  }

  /** 0..1: how much of the march's pixel grain is averaged away (0 = off). */
  setSmooth(v: number): void {
    this.compose.uniforms.uSmooth.value = Math.min(1, Math.max(0, v));
  }

  /** Blurs the bright parts of the scene picture and draws both to the canvas. */
  present(renderer: THREE.WebGLRenderer, amount: number): void {
    renderer.setRenderTarget(this.a);
    this.bright.draw(renderer);
    this.blur.uniforms.uSrc.value = this.a.texture;
    this.blur.uniforms.uDir.value.set(1, 0);
    renderer.setRenderTarget(this.b);
    this.blur.draw(renderer);
    this.blur.uniforms.uSrc.value = this.b.texture;
    this.blur.uniforms.uDir.value.set(0, 1);
    renderer.setRenderTarget(this.a);
    this.blur.draw(renderer);
    this.compose.uniforms.uAmount.value = amount * 1.6;
    renderer.setRenderTarget(null);
    this.compose.draw(renderer);
  }

  dispose(): void {
    for (const t of [this.scene, this.a, this.b]) t.dispose();
    for (const p of [this.bright, this.blur, this.compose]) p.dispose();
  }
}
