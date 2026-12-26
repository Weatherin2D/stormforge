import * as THREE from "three";
import { boltResolutionScale } from "../sim/boltScale";
import { Grid3D, volumeDisplaySize } from "../sim/Grid3D";
import { isCgKind, type LightningKind } from "../sim/FluidSolver";
import type { SurfaceWindSample } from "../sim/surfaceWinds";
import type { DrawnFront } from "../sim/synoptic";
import type { VortexLevel } from "../sim/fieldPack";
import type { OverlayField } from "./fields";
import { brightness, course, type LightningCourse } from "./lightning";
import { shaftFragmentShader, shaftVertexShader } from "./shaft/shaftShader";
import { createShaftDetail, ShaftBloom, ShaftLight } from "./shaft/shaftPasses";
import {
  BETA_KM,
  BOLT_SEGS_PER_SLOT,
  BOLT_SLOTS,
  BOLT_TEX_W,
  genBoltTree,
  strikeColor,
  type BoltTree,
} from "./shaft/boltTree";

const FLASH_SLOTS = BOLT_SLOTS;
/** Furthest the crossfade may run past the latest pack (1 = the pack itself). */
const VOLUME_EXTRAP_MAX = 1.5;
const VOLUME_FADE_MIN_MS = 90;
const VOLUME_FADE_MAX_MS = 700;
/** Bloom / glare strength. */
const BLOOM = 0.3;
/** Cloud base height (storm units) assumed until a pack shows a real one. */
const DEFAULT_BASE = 1.35;

interface LiveBolt {
  i: number;
  j: number;
  kind: LightningKind;
  polarity: 1 | -1;
  x: number;
  y: number;
  z: number;
  endX: number;
  endY: number;
  endZ: number;
  age: number;
  life: number;
  seed: number;
  brightness: number;
  course: LightningCourse;
  isCg: boolean;
  tree: BoltTree;
}

/**
 * Fullscreen cloud & rain-shaft view (ported from the Cloud & Rain Shaft Renderer demo).
 * Keeps the App-facing CloudRainRenderer API; overlay/particle methods are no-ops.
 */
export class CloudRainRenderer {
  readonly renderer: THREE.WebGLRenderer;
  /** Kept for App compatibility; not used as a scene graph. */
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;

  private volumeTex: THREE.Data3DTexture | null = null;
  private volumeTexPrev: THREE.Data3DTexture | null = null;
  private volumeData: Uint8Array | null = null;
  private volumeDataPrev: Uint8Array | null = null;
  private volumeClear = false;
  /** A pack that arrived mid-fade waits here (CPU only) and starts the instant the fade ends. */
  private volumeDataNext: Uint8Array | null = null;
  private nextPending = false;
  private nextEmpty = false;
  /**
   * Crossfade length in ms. A small control loop keeps it just long enough that
   * the next pack lands slightly before the fade ends, so motion never pauses.
   */
  private volumeIntervalMs = 180;
  /** Allow carrying the motion a little past the latest pack if the next one is late. */
  private volumeExtrapolate = true;
  /** The latest pack was forced, so there is no motion to carry on. */
  private holdAtPack = true;
  /**
   * 0 = showing the previous pack, 1 = fully on the latest pack, up to
   * VOLUME_EXTRAP_MAX while the next pack is late (motion keeps going).
   */
  private volumeMix = 1;
  private warnedEmpty = false;
  private volNx = 0;
  private volNy = 0;
  private volNz = 0;

  private spanX = 1000;
  private spanZ = 1000;
  private spanY = 1000;
  private groundY = -500;
  private eyeM = 2;
  private domainSpan = 2;

  private boxMin = new THREE.Vector3(-500, -500, -500);
  private boxMax = new THREE.Vector3(500, 500, 500);
  private unit = 1000 / 14;
  private boltUnit = 1000 / 14;
  private boltWidthScale = 1;
  private surfH: Float32Array | null = null;
  private surfNx = 0;
  private surfNy = 0;

  private draggingLook = false;
  private lookX = 0;
  private lookY = 0;
  private yaw = 0;
  private pitch = -0.22;
  private readonly fovWide = 80;
  private readonly fovTight = 18;
  private unbindLook: (() => void) | null = null;
  private readonly moveKeys = {
    forward: false,
    back: false,
    left: false,
    right: false,
  };
  private moveLastMs = 0;
  private readonly moveFwd = new THREE.Vector3();
  private readonly moveRight = new THREE.Vector3();
  private readonly walkSpeed = 280;
  private moveFast = false;

  private sunFrac = 0;
  private sunDir = new THREE.Vector3(0.25, 0.75, 0.2);
  private cloudsOn = true;
  private timeSeconds = 0;
  private lastFrameMs = performance.now();
  private animateRain = true;
  /** How fast the rain streaks fall on screen, m/s (0 holds them still). */
  private rainFallMps = 9;
  /** Height the streaks have fallen so far, in scene units. */
  private rainFallUnits = 0;
  /** Phase of the close-up rain streaks, seconds. */
  private streakPhase = 0;

  /** Match HTML demo defaults; applyAdvanced may raise these. */
  private resScale = 0.5;
  private stepBudget = 72;
  private dens = 1;
  private rain = 1;
  private exposure = 1;
  private lightningOn = true;
  private boltBrightScale = 1;
  private boltLifeScale = 1;
  private liveBolts: LiveBolt[] = [];
  private readonly flashFI = new Float32Array(FLASH_SLOTS);
  private readonly flashBW = new Float32Array(FLASH_SLOTS);
  private readonly flashBC = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector3());
  private readonly flashFB = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector3());
  private readonly flashLP = Array.from({ length: FLASH_SLOTS * 6 }, () => new THREE.Vector4());
  private readonly flashBox = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector4());
  private readonly flashNSeg = new Int32Array(FLASH_SLOTS);
  private readonly flashOff = new Int32Array(FLASH_SLOTS);
  private readonly boltPixels = new Float32Array(BOLT_TEX_W * 2 * 4);
  private boltTex: THREE.DataTexture;
  private detailTex: THREE.Data3DTexture;

  private readonly light: ShaftLight;
  private readonly bloom = new ShaftBloom();
  /** Light volumes of the latest and the previous pack; they swap with the packs. */
  private lightVol = ShaftLight.createTarget();
  private lightVolPrev = ShaftLight.createTarget();
  private lightStale = true;
  private lightPrevStale = true;
  private readonly lightSun = new THREE.Vector3();
  private lightSunMs = -Infinity;
  private readonly lightSpan = new THREE.Vector3();
  /** Main cloud base of the latest pack, storm units, and its eased display value. */
  private baseTarget = DEFAULT_BASE;
  private baseShown = DEFAULT_BASE;

  private tune = {
    gain: 1,
    sigmaLiquid: 0.012,
    sigmaRain: 0.0028,
    erosionLiquid: 1,
    erosionIce: 0.48,
    lodDistance: 28000,
    /** Extra storm green, on top of the turquoise tint of deep shade. */
    greenHue: 0,
  };

  private ro: ResizeObserver | null = null;
  private readonly presentScene = new THREE.Scene();
  private readonly presentCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private presentMesh: THREE.Mesh;
  private presentMat: THREE.ShaderMaterial;

  private readonly camRight = new THREE.Vector3();
  private readonly camUp = new THREE.Vector3();
  private readonly camFwd = new THREE.Vector3();
  private readonly basis = new THREE.Matrix3();
  private readonly resVec = new THREE.Vector2(1, 1);

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
    this.renderer.setPixelRatio(1);
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setClearColor(0xcfd8e3, 1);
    const canvas = this.renderer.domElement;
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.touchAction = "none";
    this.container.appendChild(canvas);

    this.camera = new THREE.PerspectiveCamera(68, 1, 0.4, 250000);
    this.camera.rotation.order = "YXZ";
    this.camera.position.set(0, this.eyeM, 0);

    const fallback = new THREE.Data3DTexture(new Uint8Array(4), 1, 1, 1);
    fallback.format = THREE.RGBAFormat;
    fallback.type = THREE.UnsignedByteType;
    fallback.minFilter = THREE.LinearFilter;
    fallback.magFilter = THREE.LinearFilter;
    fallback.wrapS = fallback.wrapT = fallback.wrapR = THREE.ClampToEdgeWrapping;
    fallback.needsUpdate = true;

    const detail = createShaftDetail();
    this.detailTex = detail.texture;
    this.light = new ShaftLight(detail.erosion);

    this.boltTex = new THREE.DataTexture(
      this.boltPixels,
      BOLT_TEX_W,
      2,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.boltTex.minFilter = THREE.NearestFilter;
    this.boltTex.magFilter = THREE.NearestFilter;
    this.boltTex.wrapS = THREE.ClampToEdgeWrapping;
    this.boltTex.wrapT = THREE.ClampToEdgeWrapping;
    this.boltTex.flipY = false;
    this.boltTex.needsUpdate = true;

    for (let i = 0; i < FLASH_SLOTS; i++) {
      this.flashOff[i] = i * BOLT_SEGS_PER_SLOT;
    }

    this.presentMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: shaftVertexShader,
      fragmentShader: shaftFragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uTex: { value: fallback },
        uTexPrev: { value: fallback },
        uVolumeMix: { value: 1 },
        uDet: { value: this.detailTex },
        uLV: { value: this.lightVol.texture },
        uLVPrev: { value: this.lightVolPrev.texture },
        uBolt: { value: this.boltTex },
        uRes: { value: this.resVec },
        uCam: { value: new THREE.Vector3() },
        uSun: { value: this.sunDir.clone() },
        uMoon: { value: this.sunDir.clone().multiplyScalar(-1) },
        uB: { value: this.basis },
        uBoxMin: { value: this.boxMin },
        uBoxMax: { value: this.boxMax },
        uUnit: { value: this.unit },
        uTime: { value: 0 },
        uFall: { value: 0 },
        uStreak: { value: 0 },
        uBase: { value: DEFAULT_BASE },
        uWisp: { value: 1 },
        uRag: { value: 0.5 },
        uTurq: { value: 0.5 },
        uDens: { value: this.dens },
        uRain: { value: this.rain },
        uExp: { value: this.exposure },
        uLtn: { value: 1 },
        uFieldGain: { value: 2.4 },
        uTanHalfFov: { value: Math.tan((68 * Math.PI) / 360) },
        uSteps: { value: this.stepBudget },
        uGreen: { value: this.tune.greenHue },
        uHaze: { value: 1 },
        uCirrus: { value: 1 },
        uDawn: { value: 0 },
        uFI: { value: this.flashFI },
        uBW: { value: this.flashBW },
        uBC: { value: this.flashBC },
        uFB: { value: this.flashFB },
        uLP: { value: this.flashLP },
        uBoltBox: { value: this.flashBox },
        uNSeg: { value: this.flashNSeg },
        uSegOff: { value: this.flashOff },
      },
    });

    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    this.presentMesh = new THREE.Mesh(geo, this.presentMat);
    this.presentMesh.frustumCulled = false;
    this.presentScene.add(this.presentMesh);

    this.bindLook(canvas);
    this.spawnPlayer();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.container);
    this.resize();
  }

  resize(): void {
    const w = Math.max(2, this.container.clientWidth | 0);
    const h = Math.max(2, this.container.clientHeight | 0);
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * this.resScale;
    const bw = Math.max(2, Math.floor(w * dpr));
    const bh = Math.max(2, Math.floor(h * dpr));
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(bw, bh, false);
    this.bloom.setSize(bw, bh);
    const canvas = this.renderer.domElement;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    this.resVec.set(bw, bh);
  }

  setVolumeVisible(on: boolean): void {
    this.cloudsOn = on;
  }

  setDropletsVisible(_on: boolean): void {}
  setFreezingLevel(_zAboveGround: number | null): void {}
  setRadarVisible(_on: boolean): void {}
  setWindsVisible(_on: boolean): void {}
  setGroundFrameOffset(_eastM: number, _northM: number): void {}
  setRadarDetail(_scale: number): void {}
  setFieldMode(_mode: OverlayField): void {}
  getFieldMode(): OverlayField {
    return "off";
  }
  setShowSwath(_on: boolean): void {}
  setShowColdPool(_on: boolean): void {}
  setShowFronts(_on: boolean): void {}
  setShowVortex(_on: boolean): void {}
  setEnvironmentWind(_east: number, _north: number): void {}
  setCloudLook(_name: string): void {}
  setSurface(
    height: Float32Array | null,
    _water: Float32Array | null,
    nx: number,
    ny: number,
    _cover?: { kind: Float32Array; soil: Float32Array; veg: Float32Array } | null,
  ): void {
    if (height && nx > 0 && ny > 0 && height.length >= nx * ny) {
      this.surfH = height;
      this.surfNx = nx;
      this.surfNy = ny;
    } else {
      this.surfH = null;
      this.surfNx = 0;
      this.surfNy = 0;
    }
  }

  /** World Y of the ground or terrain under a bolt. */
  private surfaceYAt(x: number, z: number): number {
    if (!this.surfH || this.surfNx < 1 || this.surfNy < 1) return this.groundY;
    const xn = this.spanX > 0 ? x / this.spanX + 0.5 : 0.5;
    const yn = this.spanZ > 0 ? -z / this.spanZ + 0.5 : 0.5;
    const i = Math.min(this.surfNx - 1, Math.max(0, Math.floor(xn * this.surfNx)));
    const j = Math.min(this.surfNy - 1, Math.max(0, Math.floor(yn * this.surfNy)));
    return this.groundY + Math.max(0, this.surfH[i + j * this.surfNx] ?? 0);
  }
  updateGroundCover(_bytes: Uint8Array): void {}
  updateSwath(_pack: (out: Uint8Array) => void): void {}
  updateColdPool(_pack: (out: Uint8Array) => void): void {}
  updateFronts(_fronts: DrawnFront[]): void {}
  updateVortex(_levels: VortexLevel[]): void {}
  updateField(_pack: (out: Uint8Array) => void): void {}
  updateRadar(_pack: (out: Uint8Array) => void): void {}
  updateWinds(_samples: SurfaceWindSample[]): void {}

  teleportTo(xn: number, yn: number, altitudeM: number): void {
    const x = (Math.min(1, Math.max(0, xn)) - 0.5) * this.spanX;
    const z = -((Math.min(1, Math.max(0, yn)) - 0.5) * this.spanZ);
    const alt = Math.min(this.spanY - 2, Math.max(this.eyeM, altitudeM));
    this.camera.position.set(x, this.groundY + alt, z);
  }

  playerState(): {
    xn: number;
    yn: number;
    altitudeM: number;
    eastM: number;
    northM: number;
  } {
    const xn = this.spanX > 0 ? this.camera.position.x / this.spanX + 0.5 : 0.5;
    const yn = this.spanZ > 0 ? -this.camera.position.z / this.spanZ + 0.5 : 0.5;
    return {
      xn: Math.min(1, Math.max(0, xn)),
      yn: Math.min(1, Math.max(0, yn)),
      altitudeM: this.camera.position.y - this.groundY,
      eastM: this.camera.position.x,
      northM: -this.camera.position.z,
    };
  }

  setSunFrac(frac: number): void {
    this.sunFrac = Math.min(1, Math.max(0, frac));
  }

  setSun(frac: number, dir: { x: number; y: number; z: number }): void {
    this.setSunFrac(frac);
    this.sunDir.set(dir.x, dir.y, dir.z).normalize();
    (this.presentMat.uniforms.uSun.value as THREE.Vector3).copy(this.sunDir);
  }

  cloudTune(): {
    gain: number;
    sigmaLiquid: number;
    sigmaRain: number;
    erosionLiquid: number;
    erosionIce: number;
    lodDistance: number;
    greenHue: number;
  } {
    return { ...this.tune };
  }

  setCloudTune(partial: {
    gain?: number;
    sigmaLiquid?: number;
    sigmaRain?: number;
    erosionLiquid?: number;
    erosionIce?: number;
    lodDistance?: number;
    greenHue?: number;
  }): void {
    if (partial.gain != null) this.tune.gain = partial.gain;
    if (partial.sigmaLiquid != null) {
      this.tune.sigmaLiquid =
        partial.sigmaLiquid > 0.01
          ? partial.sigmaLiquid * (0.007 / 0.08)
          : partial.sigmaLiquid;
    }
    if (partial.sigmaRain != null) {
      this.tune.sigmaRain =
        partial.sigmaRain > 0.02
          ? partial.sigmaRain * (0.0016 / 0.18)
          : partial.sigmaRain;
    }
    if (partial.erosionLiquid != null) this.tune.erosionLiquid = partial.erosionLiquid;
    if (partial.erosionIce != null) this.tune.erosionIce = partial.erosionIce;
    if (partial.lodDistance != null) {
      this.tune.lodDistance = Math.max(4000, partial.lodDistance);
    }
    if (partial.greenHue != null) {
      this.tune.greenHue = Math.min(1, Math.max(0, partial.greenHue));
    }
    this.syncLookUniforms();
  }

  applyAdvanced(
    s: {
      exposure: number;
      cloudResScale: number;
      cloudStepFloor: number;
      shaftMax: number;
      boltBrightness?: number;
      boltDuration?: number;
    },
    t?: { enableLightning?: boolean },
  ): void {
    // HTML demo: exp 0.4–2.5, res 0.35–1, steps 40–160, rain 0–2.
    this.exposure = Math.max(0.4, Math.min(2.5, s.exposure || 1));
    this.resScale = Math.max(0.35, Math.min(1, s.cloudResScale || 0.5));
    this.stepBudget = Math.max(40, Math.min(160, (s.cloudStepFloor | 0) || 72));
    if (s.shaftMax != null) {
      this.rain = Math.max(0, Math.min(2, s.shaftMax / 7));
    }
    if (s.boltBrightness != null) this.boltBrightScale = s.boltBrightness;
    if (s.boltDuration != null) this.boltLifeScale = s.boltDuration;
    if (t && t.enableLightning === false) {
      this.lightningOn = false;
      this.liveBolts.length = 0;
    } else if (t && t.enableLightning === true) {
      this.lightningOn = true;
    }
    this.syncLookUniforms();
    this.resize();
  }

  /** True once the latest volume pack has finished crossfading in. */
  volumeSettled(): boolean {
    return this.volumeMix >= 0.995;
  }

  /**
   * Ask for the next pack about a third of the way through the current fade, so it is already
   * waiting when the fade ends. Nothing is asked while one is already staged.
   */
  volumeWantsNext(): boolean {
    return !this.nextPending && this.volumeMix >= 0.3;
  }

  /**
   * Streak fall speed on screen in m/s. The app passes the rain's real fall
   * speed times the sim rate, so the streaks keep pace with the falling rain
   * in the volume, and 0 while paused.
   */
  setRainFallSpeed(mps: number): void {
    this.rainFallMps = Math.max(0, mps);
  }

  /** Off while paused: the picture must hold the true state, not run ahead of it. */
  setVolumeExtrapolation(on: boolean): void {
    this.volumeExtrapolate = on;
  }

  setGrid(grid: Grid3D): void {
    const height = Math.max(1, grid.zTop);
    const sx = Math.max(1, grid.xExtent);
    const sz = Math.max(1, grid.yExtent);
    this.spanX = sx;
    this.spanZ = sz;
    this.spanY = height;
    this.groundY = -height / 2;
    this.domainSpan = Math.max(sx, sz);

    this.boxMin.set(-sx / 2, this.groundY, -sz / 2);
    this.boxMax.set(sx / 2, this.groundY + height, sz / 2);
    this.unit = height / 14;
    this.boltWidthScale = boltResolutionScale(grid.dx, grid.dy);
    this.boltUnit = this.unit * this.boltWidthScale;

    this.volumeTex?.dispose();
    this.volumeTexPrev?.dispose();
    this.volumeTex = null;
    this.volumeTexPrev = null;

    const disp = volumeDisplaySize(grid.nx, grid.ny, grid.nz);
    const bytes = disp.nx * disp.ny * disp.nz * 4;
    this.volumeData = new Uint8Array(new ArrayBuffer(bytes));
    this.volumeDataPrev = new Uint8Array(new ArrayBuffer(bytes));
    this.volumeDataNext = new Uint8Array(new ArrayBuffer(bytes));
    this.nextPending = false;
    this.volNx = disp.nx;
    this.volNy = disp.ny;
    this.volNz = disp.nz;
    // Texture axes: X east, Y up (nz), Z south (ny) — matches packVolumeRGBA layout.
    this.volumeTex = this.makeVolumeTexture(this.volumeData, disp.nx, disp.nz, disp.ny);
    this.volumeTexPrev = this.makeVolumeTexture(
      this.volumeDataPrev,
      disp.nx,
      disp.nz,
      disp.ny,
    );
    this.presentMat.uniforms.uTex.value = this.volumeTex;
    this.presentMat.uniforms.uTexPrev.value = this.volumeTexPrev;
    this.presentMat.uniforms.uVolumeMix.value = 1;
    this.presentMat.uniforms.uBoxMin.value = this.boxMin;
    this.presentMat.uniforms.uBoxMax.value = this.boxMax;
    this.presentMat.uniforms.uUnit.value = this.unit;
    this.volumeClear = false;
    this.lightSpan.subVectors(this.boxMax, this.boxMin).divideScalar(this.unit);
    this.lightStale = this.lightPrevStale = true;
    this.baseTarget = this.baseShown = DEFAULT_BASE;
    this.volumeIntervalMs = 180;
    this.volumeMix = 1;
    this.warnedEmpty = false;
    this.liveBolts.length = 0;
    this.uploadFlashes();
    this.spawnPlayer();
    this.syncLookUniforms();
  }

  updateVolume(
    pack: (out: Uint8Array) => void,
    cloudMax = 0,
    rainMax = 0,
    force = false,
  ): void {
    if (
      !this.volumeData ||
      !this.volumeTex ||
      !this.volumeDataPrev ||
      !this.volumeTexPrev
    ) {
      return;
    }
    const empty = cloudMax < 1e-6 && rainMax < 1e-6;
    if (force) {
      // Forced packs (reset, load, scrub) are a jump, not motion: show them as-is.
      this.nextPending = false;
      this.holdAtPack = true;
      this.startFade(pack, empty, 1);
    } else {
      this.holdAtPack = false;
      if (empty && this.volumeClear && !this.nextPending) return;

      // Control loop: aim for each pack to land with ~25% of the fade still to
      // run. Landing earlier shortens the fade, later lengthens it, so the
      // fade length settles on the real arrival rhythm and motion never stalls.
      const fade = this.volumeFadeSec();
      const remaining = Math.max(-0.15, Math.min(0.5, (1 - this.volumeMix) * fade));
      const err = remaining - 0.25 * fade;
      this.volumeIntervalMs = Math.min(
        VOLUME_FADE_MAX_MS,
        Math.max(VOLUME_FADE_MIN_MS, this.volumeIntervalMs - 350 * err),
      );

      if (this.volumeMix < 1) {
        // Mid-fade: hold the pack (CPU only) and start it the moment this fade ends.
        if (empty) {
          this.nextEmpty = true;
        } else {
          pack(this.volumeDataNext!);
          this.nextEmpty = false;
        }
        this.nextPending = true;
        return;
      }
      // Settled, or already carrying motion past the last pack: start at once,
      // skipping ahead by however long we were already past it.
      const over = (this.volumeMix - 1) * fade;
      this.startFade(pack, empty, Math.min(0.5, over / this.volumeFadeSec()));
    }

    if (!this.warnedEmpty && !empty) {
      let maxA = 0;
      const vol = this.volumeData;
      for (let i = 0; i < vol.length; i += 4) {
        const m = Math.max(vol[i], vol[i + 1], vol[i + 2], vol[i + 3]);
        if (m > maxA) maxA = m;
      }
      if (maxA === 0) {
        console.warn(
          "Stormforge: cloudMax > 0 but packed volume is empty — check pack gains.",
        );
        this.warnedEmpty = true;
      }
    }
  }

  private volumeFadeSec(): number {
    return this.volumeIntervalMs / 1000;
  }

  /** The current pack becomes the fade-from; the new pack goes into the other buffer. */
  private startFade(
    fill: (out: Uint8Array) => void,
    empty: boolean,
    startMix: number,
  ): void {
    const prevData = this.volumeData!;
    const prevTex = this.volumeTex!;
    this.volumeData = this.volumeDataPrev;
    this.volumeTex = this.volumeTexPrev;
    this.volumeDataPrev = prevData;
    this.volumeTexPrev = prevTex;
    const prevLight = this.lightVol;
    this.lightVol = this.lightVolPrev;
    this.lightVolPrev = prevLight;
    this.lightPrevStale = this.lightStale;
    this.lightStale = true;

    if (empty) {
      this.volumeData!.fill(0);
      this.volumeClear = true;
    } else {
      fill(this.volumeData!);
      this.volumeClear = false;
      this.baseTarget = this.findCloudBase(this.volumeData!) ?? this.baseTarget;
      if (startMix >= 1) this.baseShown = this.baseTarget;
    }
    this.volumeTex!.needsUpdate = true;
    this.presentMat.uniforms.uTex.value = this.volumeTex;
    this.presentMat.uniforms.uTexPrev.value = this.volumeTexPrev;
    this.presentMat.uniforms.uLV.value = this.lightVol.texture;
    this.presentMat.uniforms.uLVPrev.value = this.lightVolPrev.texture;
    this.volumeMix = startMix;
    this.presentMat.uniforms.uVolumeMix.value = startMix;
  }

  /**
   * Height of the main cloud base in storm units: the lowest level where the
   * cloud cover jumps up, so stray scud does not count. Null when clear.
   */
  private findCloudBase(vol: Uint8Array): number | null {
    const nx = this.volNx;
    const nUp = this.volNz;
    const nz = this.volNy;
    const cloudy = 0.15 * 255 / this.presentMat.uniforms.uFieldGain.value;
    const counts = new Uint32Array(nUp);
    let most = 0;
    for (let j = 0; j < nUp; j++) {
      let n = 0;
      for (let k = 0; k < nz; k += 4) {
        let o = (k * nUp + j) * nx * 4;
        for (let i = 0; i < nx; i += 2, o += 8) {
          if (vol[o] > cloudy || vol[o + 1] > cloudy) n++;
        }
      }
      counts[j] = n;
      if (n > most) most = n;
    }
    if (most === 0) return null;
    // Cover gained over two levels, the smear a flat base has in the packed volume.
    const gain = (j: number) => counts[j] - (j > 1 ? counts[j - 2] : 0);
    let sharpest = 0;
    for (let j = 0; j < nUp; j++) sharpest = Math.max(sharpest, gain(j));
    let j = 0;
    while (gain(j) < sharpest * 0.4) j++;
    return (Math.max(0, j - 0.5) / nUp) * this.lightSpan.y;
  }

  /** Re-bakes the light volumes whose pack, sun or look settings changed. */
  private updateLight(): void {
    const u = this.presentMat.uniforms;
    // Below the horizon only the overhead cloud matters, and that ignores the sun.
    // Fast sims move the sun every frame, so those re-bakes are spaced out.
    const now = performance.now();
    if (
      this.sunDir.y > -0.1 &&
      now - this.lightSunMs > 150 &&
      this.lightSun.distanceToSquared(this.sunDir) > 4e-6
    ) {
      this.lightSunMs = now;
      this.lightSun.copy(this.sunDir);
      this.lightStale = this.lightPrevStale = true;
    }
    const bake = (target: THREE.WebGL3DRenderTarget, volume: THREE.Data3DTexture | null) => {
      if (!volume) return;
      this.light.bake(this.renderer, target, {
        volume,
        span: this.lightSpan,
        sun: this.lightSun,
        dens: this.dens,
        rain: this.rain,
        fieldGain: u.uFieldGain.value,
      });
    };
    if (this.lightStale) {
      bake(this.lightVol, this.volumeTex);
      this.lightStale = false;
    }
    // The previous pack only shows while a fade is running.
    if (this.lightPrevStale && this.volumeMix < 1) {
      bake(this.lightVolPrev, this.volumeTexPrev);
      this.lightPrevStale = false;
    }
  }

  render(): void {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrameMs) / 1000));
    this.lastFrameMs = now;
    this.applyKeyboardMove();
    if (this.animateRain) this.timeSeconds += dt;
    this.rainFallUnits += (this.rainFallMps * dt) / Math.max(this.unit, 1);
    // Drops right in front of the lens follow the rain's speed, capped so fast sims do not strobe.
    this.streakPhase = (this.streakPhase + dt * Math.min(1.5, this.rainFallMps / 9)) % 1000;
    this.baseShown += (this.baseTarget - this.baseShown) * (1 - Math.exp(-dt / 0.8));

    {
      // Constant-speed fade (no ease): easing would slow the motion to a stop at
      // every pack. If the next pack is late the motion carries on a little past
      // the last one instead of freezing.
      const fadeSec = this.volumeFadeSec();
      const maxMix =
        this.volumeExtrapolate && !this.holdAtPack ? VOLUME_EXTRAP_MAX : 1;
      this.volumeMix = Math.min(maxMix, this.volumeMix + dt / fadeSec);
      if (this.volumeMix >= 1 && this.nextPending) {
        // The staged pack takes over exactly as this fade ends, keeping the overshoot.
        const over = (this.volumeMix - 1) * fadeSec;
        this.nextPending = false;
        const next = this.volumeDataNext!;
        this.startFade(
          (out) => out.set(next),
          this.nextEmpty,
          Math.min(0.5, over / this.volumeFadeSec()),
        );
      }
      this.presentMat.uniforms.uVolumeMix.value = this.volumeMix;
    }

    this.camera.updateMatrixWorld(true);
    this.camRight.setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    this.camUp.setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    this.camFwd.setFromMatrixColumn(this.camera.matrixWorld, 2).normalize().negate();

    // Column-major mat3: columns = right, up, forward (matches HTML uB).
    this.basis.set(
      this.camRight.x,
      this.camUp.x,
      this.camFwd.x,
      this.camRight.y,
      this.camUp.y,
      this.camFwd.y,
      this.camRight.z,
      this.camUp.z,
      this.camFwd.z,
    );

    const u = this.presentMat.uniforms;
    (u.uCam.value as THREE.Vector3).copy(this.camera.position);
    (u.uSun.value as THREE.Vector3).copy(this.sunDir);
    (u.uMoon.value as THREE.Vector3).copy(this.sunDir).multiplyScalar(-1);
    u.uB.value = this.basis;
    u.uTime.value = this.timeSeconds;
    u.uFall.value = this.rainFallUnits;
    u.uStreak.value = this.streakPhase;
    u.uBase.value = this.baseShown;
    u.uDens.value = this.cloudsOn ? this.dens : 0;
    u.uRain.value = this.cloudsOn ? this.rain : 0;
    u.uExp.value = this.exposure;
    u.uLtn.value = this.lightningOn ? 1 : 0;
    u.uTanHalfFov.value = Math.tan((this.camera.fov * Math.PI) / 360);
    u.uSteps.value = this.stepBudget | 0;
    u.uUnit.value = this.unit;
    u.uRes.value = this.resVec;
    this.uploadFlashes();

    this.updateLight();
    this.renderer.setRenderTarget(this.bloom.scene);
    this.renderer.render(this.presentScene, this.presentCam);
    this.bloom.present(this.renderer, BLOOM);
  }

  clearLightning(): void {
    this.liveBolts.length = 0;
    this.uploadFlashes();
  }

  tickLightning(dt: number): void {
    if (dt > 0) {
      for (const bolt of this.liveBolts) bolt.age += dt;
      this.liveBolts = this.liveBolts.filter((bolt) => bolt.age < bolt.life);
    }
  }

  addLightning(hit: {
    i: number;
    j: number;
    kind: LightningKind;
    polarity?: 1 | -1;
    x: number;
    y: number;
    z: number;
    endX?: number;
    endY?: number;
    endZ?: number;
  }): void {
    if (!this.lightningOn) return;

    const kind = hit.kind;
    const polarity =
      hit.polarity ?? (kind === "negcg" || kind === "bead" ? -1 : 1);
    let seed = Math.random() * 20;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed >>> 0) / 0xffffffff;
    };
    const isCg = isCgKind(kind);
    const endX = hit.endX ?? hit.x;
    const endZ = hit.endZ ?? hit.z;
    const strikeY = this.surfaceYAt(endX, endZ);
    const endY = isCg
      ? strikeY + 1
      : (hit.endY ??
        (kind === "sprite"
          ? hit.y + Math.max(900, this.boltUnit * 8)
          : hit.y));
    const extent = Math.hypot(endX - hit.x, endY - hit.y, endZ - hit.z);
    const flashKind =
      kind === "spider" ? "SPIDER" : isCg ? "CG" : "IC";
    const c = course(
      {
        kind: flashKind,
        charge: polarity,
        time: 0,
        start: 0,
        nodes: [],
        parent: [],
        ground: isCg ? 1 : 0,
      },
      rng,
      extent,
    );
    if (kind === "bead") c.end += 180 + rng() * 160;
    if (kind === "sprite") c.end += 220 + rng() * 280;
    const life = Math.max(0.25, (c.end / 1000) * this.boltLifeScale);
    const bright =
      (kind === "poscg" || kind === "anvil"
        ? 1.2 + Math.random() * 0.4
        : kind === "spider" || kind === "ca" || kind === "ribbon"
          ? 1.1 + Math.random() * 0.35
          : kind === "negcg" || kind === "bead"
            ? 1.05 + Math.random() * 0.4
            : kind === "sprite"
              ? 0.45 + Math.random() * 0.25
              : 0.85 + Math.random() * 0.3) * this.boltBrightScale;

    this.liveBolts.push({
      i: hit.i,
      j: hit.j,
      kind,
      polarity,
      x: hit.x,
      y: hit.y,
      z: hit.z,
      endX,
      endY,
      endZ,
      age: 0,
      life,
      seed: rng() * 1000,
      brightness: bright,
      course: c,
      isCg,
      tree: genBoltTree(
        [hit.x, hit.y, hit.z],
        [endX, endY, endZ],
        Math.min(1, bright / 1.4),
        kind,
        this.boltUnit,
        isCg ? strikeY : this.groundY,
        rng(),
        this.boltWidthScale,
      ),
    });
    // Cap concurrent channels so the 4 GPU slots stay readable.
    if (this.liveBolts.length > 12) {
      this.liveBolts.splice(0, this.liveBolts.length - 12);
    }
  }

  lightningMarks(): { i: number; j: number; alpha: number; kind: LightningKind }[] {
    return this.liveBolts.map((b) => {
      const pulse = brightness(b.course, b.isCg, b.age * 1000).main * b.brightness;
      return {
        i: b.i,
        j: b.j,
        alpha: Math.min(1, pulse),
        kind: b.kind,
      };
    });
  }

  /** Push the strongest live bolts into the 4 shader flash slots. */
  private uploadFlashes(): void {
    const ranked = this.liveBolts
      .map((b) => {
        const pulse = brightness(b.course, b.isCg, b.age * 1000).main * b.brightness;
        return { b, pulse };
      })
      .filter((x) => x.pulse > 0.02)
      .sort((a, b) => b.pulse - a.pulse);

    this.boltPixels.fill(0);
    const cam = this.camera.position;
    const tanH = Math.tan((this.camera.fov * Math.PI) / 360);

    const project = (x: number, y: number, z: number): [number, number] | null => {
      const vx = x - cam.x;
      const vy = y - cam.y;
      const vz = z - cam.z;
      const depth = vx * this.camFwd.x + vy * this.camFwd.y + vz * this.camFwd.z;
      if (depth < 0.5) return null;
      const sx = (vx * this.camRight.x + vy * this.camRight.y + vz * this.camRight.z) / (depth * tanH);
      const sy = (vx * this.camUp.x + vy * this.camUp.y + vz * this.camUp.z) / (depth * tanH);
      return [sx, sy];
    };

    for (let i = 0; i < FLASH_SLOTS; i++) {
      const slot = ranked[i];
      this.flashOff[i] = i * BOLT_SEGS_PER_SLOT;
      if (!slot) {
        this.flashFI[i] = 0;
        this.flashBW[i] = 1;
        this.flashNSeg[i] = 0;
        this.flashBC[i].set(1, 1, 1);
        this.flashFB[i].set(0, 0, 0);
        this.flashBox[i].set(1, 1, -1, -1);
        for (let k = 0; k < 6; k++) this.flashLP[i * 6 + k].set(0, 0, 0, 0);
        continue;
      }
      const { b, pulse } = slot;
      const gain = 0.55 + 0.9 * b.tree.strength;
      this.flashFI[i] = pulse * gain;
      this.flashFB[i].set(b.tree.mid[0], b.tree.mid[1], b.tree.mid[2]);

      const distKm = cam.distanceTo(this.flashFB[i]) * 0.001;
      const base =
        b.kind === "sprite"
          ? ([1, 0.32, 0.42] as [number, number, number])
          : b.kind === "anvil"
            ? ([1, 0.92, 0.72] as [number, number, number])
            : strikeColor(b.tree.strength);
      this.flashBC[i].set(
        base[0] * Math.exp(-BETA_KM[0] * distKm),
        base[1] * Math.exp(-BETA_KM[1] * distKm),
        base[2] * Math.exp(-BETA_KM[2] * distKm),
      );
      this.flashBW[i] =
        Math.min(1.3, Math.max(0.8, Math.sqrt(24 / Math.max(distKm, 0.4)))) *
        (0.9 + 0.2 * b.tree.strength);

      for (let k = 0; k < 6; k++) {
        const o = k * 4;
        this.flashLP[i * 6 + k].set(
          b.tree.lights[o],
          b.tree.lights[o + 1],
          b.tree.lights[o + 2],
          b.tree.lights[o + 3],
        );
      }

      let x0 = 1e9;
      let y0 = 1e9;
      let x1 = -1e9;
      let y1 = -1e9;
      let n = 0;
      const off = this.flashOff[i];
      for (const seg of b.tree.segs) {
        if (n >= BOLT_SEGS_PER_SLOT) break;
        const a = project(seg.ax, seg.ay, seg.az);
        const c = project(seg.bx, seg.by, seg.bz);
        const pix = (off + n) * 4;
        const meta = (BOLT_TEX_W + off + n) * 4;
        if (a && c) {
          this.boltPixels[pix] = a[0];
          this.boltPixels[pix + 1] = a[1];
          this.boltPixels[pix + 2] = c[0];
          this.boltPixels[pix + 3] = c[1];
          this.boltPixels[meta] = seg.bright;
          this.boltPixels[meta + 1] = seg.width;
          x0 = Math.min(x0, a[0], c[0]);
          y0 = Math.min(y0, a[1], c[1]);
          x1 = Math.max(x1, a[0], c[0]);
          y1 = Math.max(y1, a[1], c[1]);
        }
        n++;
      }
      this.flashNSeg[i] = n;
      this.flashBox[i].set(x0 - 0.2, y0 - 0.2, x1 + 0.2, y1 + 0.2);
    }

    this.boltTex.needsUpdate = true;
    const u = this.presentMat.uniforms;
    u.uFI.value = this.flashFI;
    u.uBW.value = this.flashBW;
    u.uBC.value = this.flashBC;
    u.uFB.value = this.flashFB;
    u.uLP.value = this.flashLP;
    u.uBoltBox.value = this.flashBox;
    u.uNSeg.value = this.flashNSeg;
    u.uSegOff.value = this.flashOff;
    this.presentMat.uniformsNeedUpdate = true;
  }

  dispose(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.unbindLook?.();
    this.unbindLook = null;
    this.volumeTex?.dispose();
    this.volumeTexPrev?.dispose();
    this.volumeTex = null;
    this.volumeTexPrev = null;
    this.volumeData = null;
    this.volumeDataPrev = null;
    this.detailTex.dispose();
    this.light.dispose();
    this.lightVol.dispose();
    this.lightVolPrev.dispose();
    this.bloom.dispose();
    this.boltTex.dispose();
    this.presentMesh.geometry.dispose();
    this.presentMat.dispose();
    this.renderer.dispose();
    const canvas = this.renderer.domElement;
    if (canvas.parentElement === this.container) canvas.remove();
  }

  private syncLookUniforms(): void {
    // Map legacy tune knobs onto HTML dens/rain/exposure.
    this.dens = Math.max(0.4, Math.min(2, this.tune.gain * (this.tune.sigmaLiquid / 0.012)));
    this.rain = Math.max(0, Math.min(2, this.tune.sigmaRain / 0.0028));
    this.lightStale = this.lightPrevStale = true;
    this.presentMat.uniforms.uDens.value = this.dens;
    this.presentMat.uniforms.uRain.value = this.rain;
    this.presentMat.uniforms.uExp.value = this.exposure;
    this.presentMat.uniforms.uFieldGain.value = Math.max(
      1.4,
      Math.min(3.5, 2.4 * this.tune.gain),
    );
    this.presentMat.uniforms.uSteps.value = this.stepBudget;
    this.presentMat.uniforms.uGreen.value = this.tune.greenHue;
  }

  private spawnPlayer(): void {
    this.yaw = 0;
    this.pitch = -0.22;
    this.camera.position.set(0, this.groundY + this.eyeM, 0);
    this.camera.rotation.set(this.pitch, this.yaw, 0);
    this.camera.fov = 68;
    this.camera.updateProjectionMatrix();
  }

  private bindLook(canvas: HTMLCanvasElement): void {
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      this.draggingLook = true;
      this.lookX = e.clientX;
      this.lookY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = "grabbing";
    };
    const move = (e: PointerEvent) => {
      if (!this.draggingLook) return;
      const dx = e.clientX - this.lookX;
      const dy = e.clientY - this.lookY;
      this.lookX = e.clientX;
      this.lookY = e.clientY;
      const sens = 0.0022;
      this.yaw -= dx * sens;
      this.pitch += dy * sens;
      const limit = Math.PI / 2 - 0.04;
      if (this.pitch > limit) this.pitch = limit;
      if (this.pitch < -limit) this.pitch = -limit;
      this.camera.rotation.set(this.pitch, this.yaw, 0);
    };
    const up = (e: PointerEvent) => {
      if (!this.draggingLook) return;
      this.draggingLook = false;
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
      canvas.style.cursor = "grab";
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaY > 0 ? 3 : -3;
      this.camera.fov = Math.min(
        this.fovWide,
        Math.max(this.fovTight, this.camera.fov + step),
      );
      this.camera.updateProjectionMatrix();
    };
    const typingTarget = (t: EventTarget | null): boolean => {
      if (!(t instanceof HTMLElement)) return false;
      const tag = t.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        t.isContentEditable
      );
    };
    const setMoveKey = (code: string, downKey: boolean): boolean => {
      switch (code) {
        case "KeyS":
        case "ArrowUp":
          this.moveKeys.forward = downKey;
          return true;
        case "KeyW":
        case "ArrowDown":
          this.moveKeys.back = downKey;
          return true;
        case "KeyA":
        case "ArrowLeft":
          this.moveKeys.left = downKey;
          return true;
        case "KeyD":
        case "ArrowRight":
          this.moveKeys.right = downKey;
          return true;
        case "ShiftLeft":
        case "ShiftRight":
          this.moveFast = downKey;
          return false;
        default:
          return false;
      }
    };
    const keyDown = (e: KeyboardEvent) => {
      if (typingTarget(e.target)) return;
      if (setMoveKey(e.code, true)) e.preventDefault();
    };
    const keyUp = (e: KeyboardEvent) => {
      setMoveKey(e.code, false);
    };
    const blur = () => {
      this.moveKeys.forward = false;
      this.moveKeys.back = false;
      this.moveKeys.left = false;
      this.moveKeys.right = false;
      this.moveFast = false;
    };
    canvas.style.cursor = "grab";
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    this.unbindLook = () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      canvas.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
    };
  }

  private applyKeyboardMove(): void {
    const now = performance.now();
    const last = this.moveLastMs || now;
    this.moveLastMs = now;
    let dt = (now - last) / 1000;
    if (!(dt > 0) || dt > 0.1) dt = 0.016;

    const k = this.moveKeys;
    let ax = 0;
    let az = 0;
    if (k.forward) az -= 1;
    if (k.back) az += 1;
    if (k.left) ax -= 1;
    if (k.right) ax += 1;
    if (ax === 0 && az === 0) return;

    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    this.moveFwd.set(-sy, 0, -cy);
    this.moveRight.set(cy, 0, -sy);
    const len = Math.hypot(ax, az) || 1;
    const domainPace = Math.min(this.spanX, this.spanZ) * 0.005;
    const base = Math.max(this.walkSpeed, domainPace);
    const speed = base * (this.moveFast ? 4.5 : 1) * dt;
    const dx = ((this.moveRight.x * ax + this.moveFwd.x * az) / len) * speed;
    const dz = ((this.moveRight.z * ax + this.moveFwd.z * az) / len) * speed;

    const halfX = this.spanX * 0.48;
    const halfZ = this.spanZ * 0.48;
    const p = this.camera.position;
    p.x = Math.min(halfX, Math.max(-halfX, p.x + dx));
    p.z = Math.min(halfZ, Math.max(-halfZ, p.z + dz));
    const floor = this.groundY + this.eyeM;
    if (p.y < floor) p.y = floor;
  }

  private makeVolumeTexture(
    data: Uint8Array,
    nx: number,
    ny: number,
    nz: number,
  ): THREE.Data3DTexture {
    const tex = new THREE.Data3DTexture(
      data as unknown as BufferSource,
      nx,
      ny,
      nz,
    );
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    // Mips give the shader a coarse occupancy test for skipping empty air.
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
    tex.unpackAlignment = 1;
    tex.generateMipmaps = true;
    tex.flipY = false;
    if ("colorSpace" in tex) tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  }
}
