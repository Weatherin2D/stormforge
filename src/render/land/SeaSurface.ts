/** Turns the state of the sea into the two moving wave patches the land pass draws from. */
import * as THREE from "three";
import { latticeHash } from "../../sim/landShapes";
import { SEA_BINS, SEA_DIRS, SEA_FREQS, SEA_N, SeaState, describeSea, windAt10 } from "../../sim/SeaState";
import type { LandMap } from "./LandMap";
import { TILE_WAVES, seaTileFragment } from "./seaShader";

const G = 9.81;
const TEXELS = 256;
/** Waves longer than this go in the large patch, m. */
const SPLIT = 20;
/** Patch sizes, m. Unrelated numbers, so their repeats never line up. */
const SIZES = [1130, 71];
/** Share of the breaking crests each patch carries. */
const FOAM_SHARE = [0.7, 0.3];

interface Wave {
  bin: number;
  kx: number;
  kz: number;
  omega: number;
  phase: number;
}

/** How many standard deviations the top share p of a bell curve lies above the mean. */
function above(p: number): number {
  const t = Math.sqrt(-2 * Math.log(Math.min(0.5, Math.max(1e-9, p))));
  return t - (2.515517 + t * (0.802853 + t * 0.010328)) / (1 + t * (1.432788 + t * (0.189269 + t * 0.001308)));
}

/** Both patches, one layer each. */
function target(): THREE.WebGLArrayRenderTarget {
  const t = new THREE.WebGLArrayRenderTarget(TEXELS, TEXELS, SIZES.length, { depthBuffer: false });
  // An array target makes its own texture and leaves out the options, so they are set on it here.
  const x = t.texture;
  x.type = THREE.HalfFloatType;
  x.minFilter = THREE.LinearMipmapLinearFilter;
  x.magFilter = THREE.LinearFilter;
  x.wrapS = x.wrapT = THREE.RepeatWrapping;
  x.generateMipmaps = true;
  x.anisotropy = 4;
  return t;
}

class Patch {
  readonly waves: Wave[] = [];
  private readonly list = Array.from({ length: TILE_WAVES }, () => new THREE.Vector4());
  readonly material: THREE.ShaderMaterial;

  constructor(readonly size: number, private readonly foamShare: number, private readonly layer: number, vertexShader: string) {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader: seaTileFragment,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uW: { value: this.list },
        uCount: { value: 0 },
        uTile: { value: new THREE.Vector2(size, TEXELS) },
        uBreak: { value: new THREE.Vector2(1, 0) },
        uOld: { value: null },
        uLayer: { value: layer },
      },
    });
  }

  set(bins: Float32Array, white: number, dt: number, fade: number): void {
    let count = 0;
    let sharp = 0;
    for (const w of this.waves) {
      w.phase = (w.phase - w.omega * dt) % (2 * Math.PI);
      const a = Math.sqrt(2 * bins[w.bin]);
      if (a < 5e-4 || count >= TILE_WAVES) continue;
      this.list[count++].set(w.kx, w.kz, a, w.phase);
      const k2 = w.kx * w.kx + w.kz * w.kz;
      sharp += 0.5 * a * a * k2 * k2;
    }
    const u = this.material.uniforms;
    u.uCount.value = count;
    // Foam outlives the crest that made it, so fewer crests break than there is foam. Never without real steepness.
    const line = Math.sqrt(sharp) * above(Math.max(1e-7, (white * this.foamShare) / 3));
    u.uBreak.value.set(white > 2e-4 ? Math.max(line, 1e-4) : 1e6, Math.exp(-dt / fade));
  }

  draw(renderer: THREE.WebGLRenderer, now: THREE.WebGLArrayRenderTarget, old: THREE.Texture, scene: THREE.Scene, mesh: THREE.Mesh, cam: THREE.Camera): void {
    this.material.uniforms.uOld.value = old;
    this.material.uniformsNeedUpdate = true;
    mesh.material = this.material;
    renderer.setRenderTarget(now, this.layer);
    renderer.render(scene, cam);
  }

  dispose(): void {
    this.material.dispose();
  }
}

export class SeaSurface {
  readonly mapTexture: THREE.DataTexture;
  /** See uSeaK in the shader. */
  readonly k = new THREE.Vector4();
  readonly sizes = new THREE.Vector2(SIZES[0], SIZES[1]);
  /** Wave height at the viewer, m. */
  height = 0;
  private state: SeaState | null = null;
  private land: LandMap | null = null;
  private spanX = 1;
  private spanZ = 1;
  private readonly patches: Patch[];
  private now = target();
  private old = target();
  private readonly bins = new Float32Array(SEA_BINS);
  private readonly eased = new Float32Array(SEA_BINS);
  private snap = true;
  private readonly scene = new THREE.Scene();
  private readonly mesh: THREE.Mesh;
  private owed = 0;
  private frame = 0;

  constructor(vertexShader: string, private readonly cam: THREE.Camera) {
    this.mapTexture = new THREE.DataTexture(new Float32Array(SEA_N * SEA_N * 4), SEA_N, SEA_N, THREE.RGBAFormat, THREE.FloatType);
    this.mapTexture.minFilter = this.mapTexture.magFilter = THREE.LinearFilter;
    this.mapTexture.needsUpdate = true;
    this.patches = SIZES.map((s, i) => new Patch(s, FOAM_SHARE[i], i, vertexShader));
    const used = new Set<string>();
    for (let b = 0; b < SEA_BINS; b++) {
      const f0 = SEA_FREQS[Math.floor(b / SEA_DIRS)];
      const d = b % SEA_DIRS;
      const length = G / (2 * Math.PI * f0 * f0);
      const p = this.patches[length > SPLIT ? 0 : 1];
      const unit = (2 * Math.PI) / p.size;
      // A whole number of waves fits the patch each way, near the middle of the bin but not on a pattern.
      for (let go = 0; go < 12; go++) {
        const f = f0 * (1 + 0.2 * (latticeHash(b, go, 71) - 0.5));
        const a = ((d + 0.8 * (latticeHash(b, go, 72) - 0.5)) * 2 * Math.PI) / SEA_DIRS;
        const k = (4 * Math.PI * Math.PI * f * f) / G;
        const nx = Math.round((k * Math.cos(a)) / unit);
        const nz = Math.round((-k * Math.sin(a)) / unit);
        const key = `${p.size}:${nx}:${nz}`;
        if ((nx === 0 && nz === 0) || (used.has(key) && go < 11)) continue;
        used.add(key);
        const kx = nx * unit;
        const kz = nz * unit;
        p.waves.push({ bin: b, kx, kz, omega: Math.sqrt(G * Math.hypot(kx, kz)), phase: latticeHash(b, 5, 73) * 2 * Math.PI });
        break;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.mesh = new THREE.Mesh(geo, this.patches[0].material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  get texture(): THREE.Texture {
    return this.now.texture;
  }

  setLand(land: LandMap | null, spanX: number, spanZ: number): void {
    this.land = land;
    this.spanX = spanX;
    this.spanZ = spanZ;
    this.state = land?.hasWater
      ? new SeaState((x, y) => land.isWater((x - 0.5) * spanX, (0.5 - y) * spanZ), spanX, spanZ)
      : null;
    this.snap = true;
    this.owed = 0;
    if (!this.state?.anyWater) {
      this.state = null;
      this.k.set(0, 0, 1, 0);
      this.height = 0;
    }
  }

  get on(): boolean {
    return this.state !== null && this.land !== null;
  }

  /** The run started over: the sea starts again from its first wind. */
  restart(): void {
    this.state?.reset();
    this.snap = true;
  }

  /** The viewer jumped somewhere else. */
  cut(): void {
    this.snap = true;
  }

  /**
   * simDt: storm time that passed, s; dt: time on screen, s. `windAt` is the wind at height windZ
   * (east, north, m/s) at world x, z.
   */
  update(simDt: number, dt: number, windAt: (x: number, z: number) => { e: number; n: number }, windZ: number, x: number, z: number): void {
    const s = this.state;
    if (!s) return;
    const down = windAt10(windZ);
    this.owed += simDt;
    // An eighth of the map every third frame keeps it cheap.
    if (this.snap || (this.owed > 0 && this.frame++ % 3 === 0)) {
      s.step(this.owed, (xn, yn) => {
        const w = windAt((xn - 0.5) * this.spanX, (0.5 - yn) * this.spanZ);
        return { e: w.e * down, n: w.n * down };
      }, 8);
      this.owed = 0;
      (this.mapTexture.image.data as unknown as Float32Array).set(s.map);
      this.mapTexture.needsUpdate = true;
    }
    const xn = x / this.spanX + 0.5;
    const yn = 0.5 - z / this.spanZ;
    s.spectrumAt(xn, yn, this.bins);
    const ease = this.snap ? 1 : 1 - Math.exp(-dt / 0.7);
    for (let b = 0; b < SEA_BINS; b++) this.eased[b] += (this.bins[b] - this.eased[b]) * ease;
    const v = describeSea(this.eased);
    const w = windAt(x, z);
    const u10 = Math.hypot(w.e, w.n) * down;
    const white = Math.min(0.35, 3.84e-6 * Math.pow(u10, 3.41));
    const omega = (2 * Math.PI) / Math.max(2.5, v.period);
    this.k.z = this.snap ? omega : this.k.z + (omega - this.k.z) * (1 - Math.exp(-dt / 8));
    this.k.x = this.height = v.height;
    this.k.y = (this.k.y + this.k.z * dt) % (2 * Math.PI * 4096);
    this.k.w = white;
    for (const p of this.patches) p.set(this.eased, white, dt, 1.4 + 0.3 * v.period);
    this.snap = false;
  }

  draw(renderer: THREE.WebGLRenderer): void {
    if (!this.on) return;
    [this.now, this.old] = [this.old, this.now];
    for (const p of this.patches) p.draw(renderer, this.now, this.old.texture, this.scene, this.mesh, this.cam);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    for (const p of this.patches) p.dispose();
    this.now.dispose();
    this.old.dispose();
    this.mapTexture.dispose();
    this.mesh.geometry.dispose();
  }
}
