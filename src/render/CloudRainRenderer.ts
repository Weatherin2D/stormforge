import { Levels } from "../sim/levels";
import * as THREE from "three";
import { boltResolutionScale } from "../sim/boltScale";
import { GpuTimer } from "./gpuTimer";
import { ClearAir, CloudColumns, StormMarks2D, TopLayers, markSteepness, takeIdle, type PackSize } from "./packShapes";
import { VolumeUpload } from "./volumeUpload";
import { SKY_STOPS_ROUND, SKY_STOPS_UP, darkSky, skyColours, skyLight } from "./skyColours";
import { HOLD_ON, ROOF_REACH, cloudRoof } from "../sim/cloudRoof";
import { Grid3D, volumeDisplaySize } from "../sim/Grid3D";
import { isCgKind, type LightningKind } from "../sim/FluidSolver";
import {
  StormAudio,
  type AudioWeather,
  type ThunderEvent,
  type ThunderInfo,
  type ThunderType,
  type V3,
} from "../audio/StormAudio";
import { NearFieldFX, surplus } from "./fx/NearFieldFX";
import { Overlays3D } from "./Overlays3D";
import { plantMask } from "./fx/plantMask";
import { Curtains, sinkSpeed } from "./fx/curtains";
import { RainVeil, murk } from "./fx/RainVeil";
import { SceneTones } from "./fx/tones";
import type { PrecipLoad } from "../sim/precipLoad";
import { DRY, LocalWeather, type LocalWx } from "./fx/localWeather";
import { MILD, greenness, type LandClimate } from "./land/LandMap";
import { Plants, TREE_REACH } from "./land/Plants";
import { SeaSurface } from "./land/SeaSurface";
import { grainTexture } from "./land/grain";
import type { SurfaceWindSample } from "../sim/surfaceWinds";
import type { NestRect, SurfaceSpec } from "../sim/surface";
import { LandMap, hasLand } from "./land/LandMap";
import type { DrawnFront } from "../sim/synoptic";
import type { TornadoState, TornadoTrack } from "../sim/tornado";
import type { AirPack } from "../sim/SimBackend";
import { traceShareBetween } from "../sim/airTraceWgsl";
import { RainWrapView, type PlacedRain } from "./fx/rainWrapView";
import { TornadoView, type TornadoSight } from "./fx/tornadoView";
import { PathSlots } from "./fx/pathSlots";
import { Farmland } from "./land/Farmland";
import { TownView } from "./town/TownView";
import type { RepairPace, TownState } from "../town/harm";
import { pathLines, type PathLine, type StormMarks } from "../sim/damage";
import type { OverlayField } from "./fields";
import { brightness, course, type LightningCourse } from "./lightning";
import {
  shaftBackFragmentShader,
  shaftFragmentShader,
  shaftVertexShader,
  tornadoFragmentShader,
} from "./shaft/shaftShader";
import { HAIL_TILE } from "./shaft/hailShader";
import { createShaftDetail, ShaftBloom, ShaftLight, tornadoTarget, type LightInputs } from "./shaft/shaftPasses";
import { drawStrength } from "../sim/stormCharacter";
import { airLoss, strikeColour, throughAir, type Rgb } from "./shaft/boltColour";
import { BOLT_SLOTS, genBoltTree, SIDE, type BoltTree, type P3 } from "./shaft/boltTree";
import { BoltMesh, detailBolt, quickBolt, type BoltDetail, type BoltShow } from "./shaft/boltMesh";
import { sceneFar } from "./shaft/sceneFar";

const FLASH_SLOTS = BOLT_SLOTS;
/** Furthest the crossfade may run past the latest pack (1 = the pack itself). */
const VOLUME_EXTRAP_MAX = 1.5;
const VOLUME_FADE_MIN_MS = 90;
/** Large grids take a second or more from one pack to the next. A shorter fade would stand still in between. */
const VOLUME_FADE_MAX_MS = 2500;
/** Work on a new pack that fits into one frame; see `Staged`. Packs of small grids need less than this in all. */
const PACK_FRAME = 4;
/** Frames over which a pack that came late is got ready. */
const LATE_FRAMES = 6;
/** Most that is done in a frame for a pack of a large grid: that much work, and no longer than this, ms. */
const LARGE_FRAME = 10;
const LARGE_MS = 6;
/** No ray crosses more clear air than this in one step, storm units. */
const CLEAR_FAR = 12;
/** Bloom / glare strength. */
const BLOOM = 0.3;
/** Cloud base height (storm units) assumed until a pack shows a real one. */
const DEFAULT_BASE = 1.35;
/** Pace of "walk pace" mode, m/s (Shift = jog). */
const WALK_MPS = 1.7;
/** How far to each side the rain is compared, to see where it is thicker, m. */
const MURK_M = 450;
/** Fall speed rain is assumed to have when working out how far the wind leans it. */
const LEAN_FALL_MPS = 9;
/** A storm anvil has its underside above, and its top above, these heights over the ground (m). */
const ANVIL_UNDER = 4500;
const ANVIL_TOP = 7500;
/**
 * How far under the lowest full cell of the anvil a crawler runs, m. The cloud as drawn hangs about that much
 * lower, with its pouches, so the channel shows along the underside and dips into the cloud here and there.
 */
const CRAWL_DROP = 390;
/** Crawlers keep this far inside the edge of cloud that hides the sky, m, and dim and climb into it from CRAWL_FADE on. */
const CRAWL_EDGE = 500;
const CRAWL_FADE = 1900;
/** Straight up through a column of cloud, how much of it (optical depth) it takes to hide the sky behind a channel. */
const SKY_HIDDEN = 0.8;
/** How far inside the anvil a flash to the ground starts, m, so that it always comes out of cloud. */
const ANVIL_SINK = 60;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
/** Rain "rate" the sound engine should play for a visual rain intensity 0..1 (it takes mm/h-style input). */
const visRate = (vis: number): number => Math.pow(10, clamp01(vis) * 2.3) - 1;
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
type SoundPlace = Pick<AudioWeather, "wood" | "green" | "town" | "water" | "waterPan" | "waves">;

/** What the on-screen weather read-out shows. */
export interface WeatherHud {
  dbz: number;
  rate: number;
  hailCm: number;
  windMs: number;
  /** Direction the wind blows FROM, degrees clockwise from north. */
  windFromDeg: number;
  /** The same wind without its gusts, m/s toward east and north, and the share of it that a tornado makes. */
  windE: number;
  windN: number;
  twistE: number;
  twistN: number;
  aglM: number;
  speedMs: number;
  /** Particles are on screen right now. */
  particles: boolean;
  /** How much rain is falling on the viewer, 0..1 (what the drops and sound follow). */
  vis: number;
  /** Falling snow at the viewer, 0..1, and the depth lying there, cm (10 = 10 or more). */
  snow: number;
  snowCm: number;
  /** Nearest rain on the ground when it is dry here, as a distance and a compass bearing. */
  nearRain: { km: number; deg: number } | null;
  /** Last thunder, with its age in seconds since the flash, or null. */
  thunder: (ThunderInfo & { age: number }) | null;
}

/** Air history of one pack, on the graphics card. */
interface AirShown {
  air: THREE.Data3DTexture;
  edge: THREE.Data3DTexture;
  time: number;
  pack: AirPack;
  /** How far the high air as a whole has come, m: see highCarry. */
  carry: [number, number, number, number];
}

interface Anvils {
  /** Height of the underside per column (-1 = none), and of the top, m. */
  under: Float32Array;
  top: Float32Array;
  cells: number[];
  /** How far each column of anvil or tower lies inside the edge of cloud that hides the sky, m. */
  room: Float32Array;
  nx: number;
  nz: number;
}

/**
 * A pack on its way to the screen. Getting one of a large grid ready (looking for storms in it, a hundred
 * megabytes for the graphics card, its light) takes several frames' time. So it is done in small steps, as many
 * in each frame as it takes to be ready when the fade that is running ends.
 */
interface Staged {
  empty: boolean;
  bytes: Uint8Array;
  edge: Uint8Array | null;
  wrap: PlacedRain | null;
  air: AirShown | null;
  base: number | null;
  marks: StormMarks2D | null;
  clear: ClearAir | null;
  columns: CloudColumns | null;
  anvils: Anvils | null;
  /** The look settings its light was worked out for. */
  lookRev: number;
  /** What is left to do, and how much each counts: about a millisecond, or a megabyte to send. */
  steps: { cost: number; run: () => void }[];
  left: number;
  total: number;
}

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
  /** Deep inside the cloud: it lights the cloud up, and its channel is never seen. */
  inside?: boolean;
  /** A crawler in the anvil of a storm. */
  high?: boolean;
  tree: BoltTree;
  /** The finely crooked channels drawn on screen, made when the bolt first shows. */
  detail?: BoltDetail;
  /** Its channel drawn simply, once it has been shown without a flash slot of its own. */
  lite?: BoltDetail;
  /** 1 for an ordinary flash, more for one above full strength: no upper limit. */
  power: number;
  /** How strong it is: 0.4 is ordinary, 1 rare, more only in the fiercest storms. Decides its colour. */
  force: number;
  /** Height at which it comes out of the underside of the cloud, where it does, m. */
  outY?: number;
  /** Its own colour, before any air. */
  tint?: Rgb;
}

/** What it takes to fire one flash. */
interface FlashHit {
  i: number;
  j: number;
  kind: LightningKind;
  inside?: boolean;
  polarity?: 1 | -1;
  x: number;
  y: number;
  z: number;
  endX?: number;
  endY?: number;
  endZ?: number;
  /** 0..1: how powerful the flash is (colour, thickness, brightness); above 1 it is brighter and thicker still. Chosen at random when left out. */
  strength?: number;
  /** Places the channel passes on its way, and how many of them lie inside the cloud. */
  via?: P3[];
  hidden?: number;
  /** A crawler that runs on across the storm: how many stretches in all. */
  chain?: number;
  /** How many strokes a ground strike has, next to the usual number. */
  strokes?: number;
  /** Comes down where it can be seen, not in or behind the rain, if there is such a place. */
  open?: boolean;
  /** A small, quick flash high up in the tower. */
  flicker?: boolean;
  /** A later stretch of a chain: already in its place, in the anvil when `high`. */
  seated?: boolean;
  high?: boolean;
  /** Seconds until the whole chain has run, when it flashes once more. */
  hold?: number;
}

/** Share of the ground strikes that come down beside the rain, where they can be seen; those in and behind it only light it up. */
const OPEN_SHARE = 0.45;
/** Where the whole base rains, this share of those comes out of the side of the storm instead. */
const FLANK_SHARE = 0.35;
/** Share of the light of a strike that has to reach the eye for it to count as in the open. */
const IN_THE_OPEN = 0.75;
/** A small flash in the top of a tower in this share. */
const FLICKER_QUICK = 0.42;

/** The glow of flashes without a slot lies on a grid of this many cells a side (the shader reads the same). */
const GLOW_N = 16;
/** Up to this much light in one place the glow adds up in full; past it, ever more slowly. */
const GLOW_KNEE = 3;

/** A flash inside the cloud is mostly seen as the cloud itself lighting up. */
function cloudGlow(b: LiveBolt): number {
  return b.isCg || b.kind === "sprite" ? 1 : 2.4;
}

/** Height of the sun (sine) below which the moon lights the clouds, and how bright the full moon is. */
const MOON_TAKES_OVER = -0.085;
const MOON_LIGHT = 0.9;

/** Power of the storm that a strike set off by hand seems to come from, when there is no storm to ask. */
const ORDINARY_STORM = 0.8;
/** Steps in which the leader comes down below the cloud. */
const LEADER_STEPS = 22;

/**
 * Fullscreen cloud & rain-shaft view (ported from the Cloud & Rain Shaft Renderer demo).
 * Keeps the App-facing CloudRainRenderer API; overlay/particle methods are no-ops.
 */
export class CloudRainRenderer {
  readonly renderer: THREE.WebGLRenderer;
  private readonly upload: VolumeUpload;
  /** Kept for App compatibility; not used as a scene graph. */
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;

  private volumeTex: THREE.Data3DTexture | null = null;
  private volumeTexPrev: THREE.Data3DTexture | null = null;
  /** Air history and cloud edge of the pack shown and the one before it, and of the staged pack. */
  private air: AirShown | null = null;
  private airPrev: AirShown | null = null;
  private readonly rainWrap = new RainWrapView();
  private volumeData: Uint8Array | null = null;
  private edgeData: Uint8Array | null = null;
  private volumeClear = false;
  /** Cloud base and top per column of the pack on screen; worked out when lightning first needs it. */
  private columns: CloudColumns | null = null;
  private stormTex: THREE.DataTexture | null = null;
  /** Distance to the nearest cloud of the packs on screen, and that of the newest alone. */
  private clearTex: THREE.Data3DTexture | null = null;
  private clearNow: Uint8Array | null = null;
  private highWindSet = false;
  /** Storm anvils in the pack on screen. */
  private anvils: Anvils | null = null;
  /** The pack that takes over when the running fade ends. */
  private next: Staged | null = null;
  /** Textures the next pack goes into: no frame reads them until it is shown. */
  private volumeTexSpare: THREE.Data3DTexture | null = null;
  private airSpare: AirShown | null = null;
  private bytesSpare: Uint8Array | null = null;
  /** Counts changes of the settings that light in the clouds depends on. */
  private lookRev = 0;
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
  /** Painted hills, water and plants of the run; null for the plain farmland. */
  private land: LandMap | null = null;
  private gridLv = new Levels(1, 250);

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
  /** The clear sky's colours for the sun at sine-of-elevation `skyFor`; null where the shaders have no room for them. */
  /** The clear sky's colours for the sun's height skyFor, and what that sky sheds on the clouds. */
  private readonly skyTable = new Float32Array(SKY_STOPS_UP * SKY_STOPS_ROUND * 3);
  private readonly skyShed = darkSky();
  private skyFor = Number.NaN;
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
  /** The most the resolution may be (the Cloud resolution setting); auto resolution works below it. */
  private resMax = 0.5;
  private autoRes = false;
  /** Each frame draws one ray of every grid x grid block; blended over that many frames they are the whole picture. */
  private grid = 2;
  /** Set by tests: keep the grid as it is. */
  gridFixed = false;
  private marchTimer: GpuTimer | null = null;
  /** Measurements in a row that call for the other grid. */
  private gridVotes = 0;
  private frameMsEma = 16;
  private frameCount = 0;
  private bloomAmt = BLOOM;
  private stepBudget = 72;
  private dens = 1;
  private rain = 1;
  private exposure = 1;
  private lightningOn = true;
  private boltBrightScale = 1;
  private boltLifeScale = 1;
  /** How long this frame took, as far as lightning is concerned, ms. */
  private boltOpen = 0;
  private liveBolts: LiveBolt[] = [];
  /** Stretches of crawler chains still to set off, with the seconds until each does. */
  private chainDue: { left: number; hit: FlashHit }[] = [];
  /** Cloud light of the flashes without a slot: two values (light, light x height) per grid cell. */
  private readonly glow = new Float32Array(GLOW_N * GLOW_N * 2);
  /** The brightest flash without a slot, and the brightest as felt where the viewer stands. */
  private crowdFI = 0;
  private crowdNear = 0;
  private gridDx = 1000;
  private gridDy = 1000;
  /** New channels that may still be drawn in full detail, and when that count was last filled. */
  private fineLeft = 0;
  private fineAt = 0;
  /** The crowd's light before it spreads, per grid cell, and how one cell's light spreads to the cells around. */
  private readonly glowFrom = new Float32Array(GLOW_N * GLOW_N * 2);
  private glowStamp: { key: string; rx: number; rz: number; weight: Float32Array } | null = null;
  /** The bolt in each shader slot. */
  private readonly slotBolts: (LiveBolt | null)[] = Array.from({ length: FLASH_SLOTS }, () => null);
  private readonly flashFI = new Float32Array(FLASH_SLOTS);
  /** How far off each flash is, m. */
  private readonly flashFar = new Float32Array(FLASH_SLOTS);
  private readonly flashBW = new Float32Array(FLASH_SLOTS);
  /** How much of a flash's light spreads far through the cloud. */
  private readonly flashFW = new Float32Array(FLASH_SLOTS);
  private readonly flashBC = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector3());
  /** Where the channel of each flash comes into view; it runs from there to flashFB, or nearly. */
  private readonly flashFA = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector3());
  private readonly flashFB = Array.from({ length: FLASH_SLOTS }, () => new THREE.Vector3());
  private readonly flashLP = Array.from({ length: FLASH_SLOTS * 6 }, () => new THREE.Vector4());
  private detailTex: THREE.Data3DTexture;

  private readonly light: ShaftLight;
  private readonly bloom = new ShaftBloom();
  private readonly far = sceneFar();
  private readonly bolts = new BoltMesh(this.bloom.boltOcclusion, this.far);
  private readonly boltShows: (BoltShow | null)[] = Array.from({ length: FLASH_SLOTS }, () => null);
  /** Light volumes of the latest and the previous pack; they swap with the packs. */
  private lightVol = ShaftLight.createTarget();
  private lightVolPrev = ShaftLight.createTarget();
  private lightVolSpare = ShaftLight.createTarget();
  private lightStale = true;
  private lightPrevStale = true;
  private readonly lightSun = new THREE.Vector3();
  private readonly litFrom = new THREE.Vector3();
  private readonly markedEdges = new WeakSet<Uint8Array>();
  /** Where the cold air of the pack being prepared has stopped rising. */
  private idleAir = new Uint32Array(0);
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
  /** Land and sky, drawn just before the clouds. */
  private readonly backScene = new THREE.Scene();
  private backMat: THREE.ShaderMaterial;
  private container: HTMLElement | null = null;
  /** False until every shader is built and has drawn once; drawing before that would freeze the page. */
  private ready = false;
  private disposed = false;
  private loadingNote: HTMLElement | null = null;
  private readonly tornadoScene = new THREE.Scene();
  private readonly tornadoTarget = tornadoTarget();
  private tornadoMat: THREE.ShaderMaterial | null = null;
  private tornadoReady = false;
  private readonly presentCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private presentMesh: THREE.Mesh;
  private presentMat: THREE.ShaderMaterial;

  /** Local weather read from the volume, near-field particles and sound. */
  private readonly lw = new LocalWeather();
  /** Lets the rain, hail and snow pass behind trees and grass. */
  private readonly mask = plantMask(this.far);
  /** The colours of the picture, which the rain, hail and snow in front of it take on. */
  private readonly tones = new SceneTones();
  private readonly curtains = new Curtains();
  private readonly fx = new NearFieldFX(this.mask, this.tones.uniforms, this.curtains.uniforms);
  private readonly veil = new RainVeil(this.mask, this.tones.uniforms, this.curtains.uniforms);
  /** How much rain, hail and snow hide per metre: here, its change per metre east / south, the most nearby. */
  private readonly murkNow = { ext: 0, gx: 0, gz: 0, max: 0, shade: 1, sun: 0 };
  private readonly tornadoes = new TornadoView();
  /** Storms harm trees and ground. */
  private damageOn = false;
  private readonly slots = new PathSlots();
  private paths: PathLine[] = [];
  private marks: StormMarks | null = null;
  /** Where the trees of the plain farmland stand; only there while there is damage to show. */
  private farm: Farmland | null = null;
  private climate: LandClimate = MILD;
  private readonly audio = new StormAudio({ medium: (a, b) => this.lw.medium(a, b) });
  private fxOn = true;
  /** Settings from the Precip (visual) group. */
  private precip = {
    snow: true,
    rain: true,
    hail: true,
    wind: true,
    density: 1,
    streak: 1,
    rainSize: 1,
    opacity: 1,
    windLean: 1,
  };
  private moveScale = 1;
  private boltThick = 1;
  private fovSetting = 68;
  /** Called when the mouse wheel changes the field of view, so the setting can follow. */
  onFovChange: ((fov: number) => void) | null = null;
  private look = { haze: 1, hazeOn: true, wisp: 1, cirrus: 1, rag: 0.5, turq: 0.5 };
  private dawn = 0;
  private dawnShown = 0;
  private walkPace = false;
  private soundVol = 0.75;
  /** Surface wind, m/s toward east and north (from the sounding). */
  private surfE = 0;
  private surfN = 0;
  /** The solver's own near-ground wind on a coarse grid (m/s east / north), or null before the first pack. */
  private wfU: Float32Array | null = null;
  private wfV: Float32Array | null = null;
  private wfCols = 0;
  private wfRows = 0;
  private wfI0 = 0;
  private wfJ0 = 0;
  private wfStride = 1;
  private gridNx = 1;
  private gridNy = 1;
  /** Wind at the viewer, eased so a new pack never jerks the rain sideways (east / north, m/s). */
  private locE = 0;
  private locN = 0;
  private locInit = false;
  /** Wind that carries rain, hail and snow, m/s east / south: steady, because a swinging one drags the whole picture sideways. */
  private readonly rainWind = new THREE.Vector2();
  private rainWindInit = false;
  private wx: LocalWx = DRY;
  private wxSmooth: LocalWx = { ...DRY };
  private prevCamX = NaN;
  private prevCamZ = NaN;
  private prevCamY = NaN;
  private camSpeed = 0;
  private gustPhase = 0;
  private stepDist = 0;
  private audioMs = 0;
  private lastThunderMs = 0;
  private thunderAtMs = 0;
  private fxShown = false;
  private fxPrevX = NaN;
  private fxPrevZ = NaN;
  private readonly leanNow = new THREE.Vector2(0.12, 0);

  private readonly camRight = new THREE.Vector3();
  private readonly camUp = new THREE.Vector3();
  private readonly camFwd = new THREE.Vector3();
  private readonly basis = new THREE.Matrix3();
  /** Size of the cloud march, pixels. */
  private readonly resVec = new THREE.Vector2(1, 1);
  /** Size of the finished picture, pixels. */
  private readonly outVec = new THREE.Vector2(0, 0);
  private temporal = true;
  private coverTex: THREE.DataTexture | null = null;
  private coverData = new Uint8Array(0);
  private roar = 0;
  /** Compass bearing of that rain, degrees. */
  private roarDeg = 0;
  private roarMs = -Infinity;
  private readonly noLand = (() => {
    const t = new THREE.DataArrayTexture(new Uint8Array(8), 1, 1, 2);
    t.needsUpdate = true;
    return t;
  })();
  /** What the plants read on plain farmland: level, moderately damp, and no grass, which the ground itself is drawn with. */
  private readonly farmLand = (() => {
    const t = new THREE.DataArrayTexture(new Float32Array([0, 0, 0, 0, 4000, 0.5, 0, 0]), 1, 1, 2);
    t.format = THREE.RGBAFormat;
    t.type = THREE.FloatType;
    t.needsUpdate = true;
    return t;
  })();
  private readonly noCover = (() => {
    const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    t.needsUpdate = true;
    return t;
  })();
  private readonly camUnits = new THREE.Vector3();
  private readonly grain = grainTexture();
  private readonly overlays = new Overlays3D();
  private readonly sea = new SeaSurface(shaftVertexShader, this.presentCam);
  /** Made with the land pass's uniforms, once there is painted land. */
  private plants: Plants | null = null;
  /** Made the first time there are towns or roads. */
  private town: TownView | null = null;
  /** Wind the plants and the water feel, m/s east and south, and how far it has carried the gusts, m. */
  private readonly windShown = new THREE.Vector4();
  /** Storm time, s, and how much of it the sea has not seen yet. NaN: nobody told. */
  private simTime = NaN;
  private simOwed = 0;
  /** How many of the next wind maps the sea still starts over from: the first ones of a run may be late or old. */
  private seaStarts = 2;

  /**
   * Sets everything up and starts building the shaders in the background. The view can be made well
   * before it is needed; attach() puts it on screen.
   */
  constructor() {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
    this.upload = new VolumeUpload(this.renderer);
    this.renderer.setPixelRatio(1);
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setClearColor(0xcfd8e3, 1);
    const canvas = this.renderer.domElement;
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.touchAction = "none";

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

    this.presentMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: shaftVertexShader,
      fragmentShader: shaftFragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uTex: { value: fallback },
        uClear: { value: fallback },
        uClearOn: { value: 0 },
        uClearBy: { value: new THREE.Vector3(1, 1, 1) },
        uTexPrev: { value: fallback },
        uVolumeMix: { value: 1 },
        uDet: { value: this.detailTex },
        uSkyTop: { value: this.skyShed.top },
        uSkyRound: { value: this.skyShed.round },
        uSkyToSun: { value: this.skyShed.toSun },
        uSkyUnder: { value: this.skyShed.under },
        uSkyFar: { value: this.skyShed.far },
        uSkyNear: { value: this.skyShed.near },
        uAir: { value: fallback },
        uAirPrev: { value: fallback },
        uEdge: { value: fallback },
        uEdgePrev: { value: fallback },
        uStorm: { value: null },
        uAirShare: { value: -1 },
        uLV: { value: this.lightVol.texture },
        uLVPrev: { value: this.lightVolPrev.texture },
        uRes: { value: this.resVec },
        uGrid: { value: 1 },
        uCell: { value: this.bloom.cell },
        uJit: { value: this.bloom.jitter },
        uDither: { value: 0 },
        uMoonK: { value: 1 },
        uBow: { value: 1 },
        uFreeze: { value: 99 },
        uCover: { value: this.noCover },
        uTaken: { value: this.noCover },
        uTakenAt: { value: new THREE.Vector3() },
        uHailAt: { value: new THREE.Vector4() },
        uLand: { value: this.noLand },
        uLandK: { value: new THREE.Vector4() },
        uLandN: { value: 200 },
        uGrain: { value: this.grain },
        uClim: { value: new THREE.Vector4(MILD.tempC, TREE_REACH, 0, 0) },
        uWind: { value: this.windShown },
        uSea: { value: this.sea.texture },
        uSeaMap: { value: this.sea.mapTexture },
        uSeaK: { value: this.sea.k },
        uSeaL: { value: this.sea.sizes },
        uSeaH: { value: this.sea.made },
        uMamma: { value: 1 },
        uCam: { value: new THREE.Vector3() },
        uSun: { value: this.sunDir.clone() },
        uMoon: { value: this.sunDir.clone().multiplyScalar(-1) },
        uLit: { value: new THREE.Vector4() },
        uFace: { value: new THREE.Vector3() },
        uB: { value: this.basis },
        uBoxMin: { value: this.boxMin },
        uBoxMax: { value: this.boxMax },
        uUnit: { value: this.unit },
        uTime: { value: 0 },
        uFall: { value: 0 },
        uStreak: { value: 0 },
        uLean: { value: new THREE.Vector2(0.12, 0) },
        uPaint: { value: 0 },
        uBase: { value: DEFAULT_BASE },
        uWisp: { value: 1 },
        uRag: { value: 0.5 },
        uTurq: { value: 0.5 },
        uDens: { value: this.dens },
        uRain: { value: this.rain },
        uExp: { value: this.exposure },
        uLtn: { value: 1 },
        uFieldGain: { value: 2.4 },
        uWrapTex: { value: this.rainWrap.texture },
        uWrapN: { value: 0 },
        uWrapAt: { value: this.rainWrap.at },
        uWrapOn: { value: this.rainWrap.on },
        uWrapSize: { value: this.rainWrap.size },
        uTorN: { value: 0 },
        uTorA: { value: this.tornadoes.a },
        uTorB: { value: this.tornadoes.b },
        uTorC: { value: this.tornadoes.c },
        uTorG: { value: this.tornadoes.ground },
        uPath: { value: this.slots.at },
        uPathS: { value: this.slots.along },
        uPathN: { value: 0 },
        uTorTurn: { value: this.tornadoes.turn },
        uTorTex: { value: this.tornadoTarget.textures[0] },
        uTorDist: { value: this.tornadoTarget.textures[1] },
        uTanHalfFov: { value: Math.tan((68 * Math.PI) / 360) },
        uSteps: { value: this.stepBudget },
        uGreen: { value: this.tune.greenHue },
        uHaze: { value: 1 },
        uCirrus: { value: 1 },
        uHigh: { value: new THREE.Vector2(1, 0) },
        uCarry: { value: new THREE.Vector4() },
        uDawn: { value: 0 },
        uFI: { value: this.flashFI },
        uBC: { value: this.flashBC },
        uFA: { value: this.flashFA },
        uFB: { value: this.flashFB },
        uFW: { value: this.flashFW },
        uLP: { value: this.flashLP },
        uGlow: { value: this.glow },
        uGlowOn: { value: 0 },
        uGlowHue: { value: new THREE.Vector3(1, 1, 1) },
        uFlashCap: { value: 0.6 },
        uN2: { value: 2 },
        uN3: { value: 3 },
        uN4: { value: 4 },
        uN5: { value: 5 },
        uN6: { value: 6 },
        uBack: { value: this.bloom.back.textures[0] },
        uHazeSky: { value: this.bloom.back.textures[1] },
      },
    });
    this.backMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: shaftVertexShader,
      fragmentShader: shaftBackFragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms: this.presentMat.uniforms,
    });
    // 35 colours as plain numbers. Every graphics chip of the last many years has room; a very small one keeps the simpler sky.
    const room = this.renderer.capabilities;
    if (room.maxFragmentUniforms >= 512 && room.maxVertexUniforms >= 512) {
      this.presentMat.uniforms.uSkyC = { value: this.skyTable };
      this.backMat.defines = { SKY_TABLE: "" };
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    this.presentMesh = new THREE.Mesh(geo, this.presentMat);
    this.presentMesh.frustumCulled = false;
    this.presentScene.add(this.presentMesh);
    const backMesh = new THREE.Mesh(geo, this.backMat);
    backMesh.frustumCulled = false;
    this.backScene.add(backMesh);

    this.spawnPlayer();
    this.audio.onThunder = () => {
      this.thunderAtMs = performance.now();
    };

    void this.prepare([
      ...this.renderer.compile(this.presentScene, this.presentCam),
      ...this.renderer.compile(this.backScene, this.presentCam),
      ...this.light.compile(this.renderer),
      ...this.bloom.compile(this.renderer),
      ...this.bolts.compile(this.renderer),
      ...this.renderer.compile(this.fx.scene, this.presentCam),
      ...this.tones.compile(this.renderer),
    ], fallback);
  }

  /** Puts the view on screen and starts listening to mouse and keys. */
  attach(container: HTMLElement): void {
    this.container = container;
    const canvas = this.renderer.domElement;
    container.appendChild(canvas);
    this.bindLook(canvas);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    if (!this.ready) {
      this.loadingNote = document.createElement("div");
      this.loadingNote.className = "sky-loading";
      this.loadingNote.setAttribute("role", "status");
      this.loadingNote.textContent = "Preparing the sky…";
      container.appendChild(this.loadingNote);
    }
  }

  /**
   * Waits, without holding up the page, until drawing is quick. The browser builds the shaders in the
   * background, but the graphics driver does its own share when a shader first draws, seconds for
   * the big ones. So each big pass draws once off screen, and only when the one before is through.
   */
  private async prepare(materials: THREE.Material[], volume: THREE.Texture): Promise<void> {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const props = this.renderer.properties as unknown as {
      get(m: THREE.Material): { currentProgram?: { isReady(): boolean; getUniforms(): unknown } };
    };
    const until = async (done: () => boolean) => {
      while (!this.disposed && !gl.isContextLost() && !done()) await new Promise((r) => setTimeout(r, 20));
    };
    const draw = (scene: THREE.Scene, target: THREE.WebGLRenderTarget) => {
      this.bloom.drawPacked(this.renderer, scene, this.presentCam, target);
      this.renderer.setRenderTarget(null);
    };
    try {
      await until(() => materials.every((m) => props.get(m).currentProgram?.isReady()));
      // The first use of a shader asks for its inputs and waits for the card: now, not when it starts to rain.
      for (const m of materials) props.get(m).currentProgram?.getUniforms();
      for (const step of [
        () => this.light.prime(this.renderer, this.lightVol, volume),
        () => draw(this.backScene, this.bloom.back),
        () => draw(this.presentScene, this.bloom.scene),
      ]) {
        if (this.disposed || gl.isContextLost()) break;
        step();
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        if (!fence) continue;
        await until(() => gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED);
        gl.deleteSync(fence);
      }
    } finally {
      this.ready = true;
      this.loadingNote?.remove();
      this.loadingNote = null;
      if (!this.disposed) this.resize();
    }
  }

  resize(): void {
    // Resizing the canvas waits for the graphics card, so not while that is still preparing.
    if (!this.container || !this.ready) return;
    const w = Math.max(2, this.container.clientWidth | 0);
    const h = Math.max(2, this.container.clientHeight | 0);
    const full = Math.min(window.devicePixelRatio || 1, 2);
    const dpr = full * this.resScale;
    const g = this.temporal ? this.grid : 1;
    const bw = Math.max(2, Math.round((w * dpr) / g));
    const bh = Math.max(2, Math.round((h * dpr) / g));
    // The clouds march at the reduced size; the finished picture is built up at screen resolution.
    const od = Math.max(dpr, Math.min(full, 1.5));
    const ow = Math.max(2, Math.floor(w * od));
    const oh = Math.max(2, Math.floor(h * od));
    this.renderer.setPixelRatio(1);
    if (this.outVec.x !== ow || this.outVec.y !== oh) this.renderer.setSize(ow, oh, false);
    this.outVec.set(ow, oh);
    this.bloom.setSize(bw, bh, ow, oh, g);
    this.presentMat.uniforms.uGrid.value = g;
    this.bolts.setSize(ow, oh);
    const canvas = this.renderer.domElement;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    this.resVec.set(bw, bh);
    this.tornadoTarget.setSize(bw, bh);
  }

  setVolumeVisible(on: boolean): void {
    this.cloudsOn = on;
  }

  /** "Rain and snow" layer: the near-field drops, hail and splashes. */
  setDropletsVisible(on: boolean): void {
    this.fxOn = on;
    if (!on) this.fx.clear();
  }

  /** Surface wind from the sounding, m/s toward east and north. Leans the rain and drives wind sound. */
  setSurfaceWind(east: number, north: number): void {
    this.surfE = Number.isFinite(east) ? east : 0;
    this.surfN = Number.isFinite(north) ? north : 0;
  }

  /** Slow, steady pace with footsteps instead of the fast fly pace. */
  setWalkMode(on: boolean): void {
    this.walkPace = on;
    this.stepDist = 0;
  }
  get walkMode(): boolean {
    return this.walkPace;
  }

  /** Must be called from a click or key press the first time (browser autoplay rule). */
  setSoundEnabled(on: boolean): boolean {
    return this.audio.toggle(on);
  }
  get soundEnabled(): boolean {
    return this.audio.on;
  }
  /** Removes deep bass small speakers cannot play and limits peaks. Turn off for headphones. */
  setSpeakerSafe(on: boolean): void {
    this.audio.setSafe(on);
  }
  get speakerSafe(): boolean {
    return this.audio.safe;
  }
  setSoundVolume(v: number): void {
    this.soundVol = clamp01(v);
  }
  /** Height of 0 deg C above the ground, m (null: nowhere). Decides where precipitation is snow. */
  setFreezingLevel(zAboveGround: number | null): void {
    const m = zAboveGround ?? 1e9;
    if (m === this.lw.freezeM) return;
    this.lw.freezeM = m;
    this.presentMat.uniforms.uFreeze.value = this.freezeUnits();
    this.lookRev++;
    this.lightStale = this.lightPrevStale = true;
  }

  private freezeUnits(): number {
    return Math.min(99, this.lw.freezeM / Math.max(this.unit, 1));
  }
  /** The radar map, lying on the ground. */
  setRadarVisible(on: boolean): void {
    this.overlays.show("radar", on);
  }
  /** Arrows for the wind just above the ground. */
  setWindsVisible(on: boolean): void {
    this.overlays.showArrows(on);
  }
  setGroundFrameOffset(_eastM: number, _northM: number): void {}
  setRadarDetail(_scale: number): void {}
  setFieldMode(mode: OverlayField): void {
    this.overlays.setField(mode);
  }
  getFieldMode(): OverlayField {
    return this.overlays.getField();
  }
  setShowSwath(on: boolean): void {
    this.overlays.show("swath", on);
  }
  setShowColdPool(on: boolean): void {
    this.overlays.show("cold", on);
  }
  setShowFronts(_on: boolean): void {}
  setShowTornadoes(on: boolean): void {
    this.tornadoes.visible = on;
  }

  /** Tornadoes now, in metres from the map's south-west corner. `west` and `south` are where the 3D area starts. */
  setTornadoes(list: TornadoState[], west = 0, south = 0): void {
    this.tornadoes.set(list, west, south, this.spanX, this.spanZ);
  }

  /** Damage paths over the ground. `east` and `north` are where the 3D area's corner is now, m. */
  setTornadoPaths(tracks: TornadoTrack[], east: number, north: number): void {
    if (!this.damageOn) return;
    this.paths = pathLines(tracks, east, north, this.spanX, this.spanZ);
    this.slots.set(this.paths, this.camera.position.x, this.camera.position.z, Math.max(this.unit, 1));
    this.tellPlants();
  }

  /** Whether storms harm trees and ground. Off, everything stands and grows as if nothing had happened. */
  setDamage(on: boolean): void {
    if (on === this.damageOn) return;
    this.damageOn = on;
    this.paths = [];
    this.marks = null;
    this.slots.clear();
    this.growLand();
    this.tellPlants();
  }

  /** The strongest gusts and largest hail so far, from the simulation. */
  updateStormMarks(marks: StormMarks): void {
    if (!this.damageOn) return;
    this.marks = marks;
    this.tellPlants();
  }

  /** What to ask the simulation for: everything so far, or only news. */
  wantsMarks(): "all" | "new" | null {
    return this.damageOn ? (this.marks ? "new" : "all") : null;
  }

  private tellPlants(): void {
    const storm = this.damageOn ? { lines: this.paths, marks: this.marks, spanX: this.spanX, spanZ: this.spanZ } : null;
    this.plants?.setDamage(storm);
    const town = this.town?.active ? this.town : null;
    this.plants?.setReplanted(town ? (x, z) => town.replanted(x, z) : null);
    this.town?.setStorm(storm);
  }

  /** How long the towns take to mend what storms broke. */
  setRepairs(pace: RepairPace): void {
    this.repairs = pace;
    this.town?.setPace(pace);
  }
  private repairs: RepairPace = "fast";

  /** What is broken and where the power is out, town by town. */
  townState(): TownState[] {
    return this.damageOn && this.town?.active ? this.town.state() : [];
  }

  /** Plants for the painted land, or trees on the farmland for a storm to break. */
  private growLand(): void {
    const u = this.presentMat.uniforms;
    const town = this.town?.active ? this.town : null;
    const farm = !this.land && (this.damageOn || town) ? new Farmland(Math.max(this.unit, 1), this.climate) : null;
    if (!this.land && !farm && !this.farm) return;
    this.farm = farm;
    for (const g of [this.land, farm]) {
      if (!g) continue;
      g.taken = town ? (x, z) => town.taken(x, z) : undefined;
      g.planted = town ? (x, z, side) => town.treesIn(x, z, side) : undefined;
    }
    u.uLand.value = this.land?.texture ?? (farm ? this.farmLand : this.noLand);
    if ((this.land || farm) && !this.plants) this.plants = new Plants(u, this.mask);
    if (this.plants && this.grown !== (this.land ?? farm)) this.plants.setLand((this.grown = this.land ?? farm));
  }
  private grown: LandMap | Farmland | null = null;

  /** New land, with every tree on it whole again. */
  private growAgain(): void {
    this.grown = this.farm = null;
    this.plants?.setLand(null);
    this.growLand();
    this.tellPlants();
  }

  clearTornadoes(): void {
    this.tornadoes.clear();
    this.paths = [];
    this.marks = null;
    this.slots.clear();
    this.town?.calm();
    this.growAgain();
    this.rainWrap.clear();
    if (this.next) this.next.wrap = null;
    this.presentMat.uniforms.uWrapN.value = 0;
  }

  /** The strongest tornado as seen from the viewer. */
  tornadoSight(): TornadoSight | null {
    return this.tornadoes.strongest(this.camera.position.x, this.camera.position.z);
  }

  /** Stand on the ground at a safe distance from the strongest tornado, facing it. */
  goToTornado(): boolean {
    const t = this.tornadoes.strongest(this.camera.position.x, this.camera.position.z);
    if (!t) return false;
    const dist = Math.max(1800, 1.5 * t.state.width);
    // The south-east side is usually clear of the storm's rain.
    const side = t.state.y > dist && t.x < this.spanX * 0.4 ? 1 : -1;
    const x = t.x + dist * 0.6 * side;
    const z = t.z + dist * 0.8 * side;
    this.teleportTo(x / this.spanX + 0.5, 0.5 - z / this.spanZ, this.eyeM);
    const p = this.camera.position;
    this.yaw = Math.atan2(p.x - t.x, p.z - t.z);
    this.pitch = 0.14;
    this.camera.rotation.set(this.pitch, this.yaw, 0);
    return true;
  }

  /** Stand in a street near the edge of the largest city on the map, looking at its middle. */
  goToTown(): void {
    const at = this.town?.active ? this.town.outskirts(this.spanX, this.spanZ) : null;
    if (!at) return;
    this.teleportTo(at.x / this.spanX + 0.5, 0.5 - at.z / this.spanZ, this.eyeM);
    const p = this.camera.position;
    this.yaw = Math.atan2(p.x - at.midX, p.z - at.midZ);
    this.pitch = 0.1;
    this.camera.rotation.set(this.pitch, this.yaw, 0);
  }

  /** Largest hailstone per column, from the simulation. */
  updateHailSize(map: { nx: number; ny: number; mm: Float32Array } | null): void {
    this.lw.setHail(map);
  }

  /** How hard it rains, hails and snows in every column, with no ceiling. Null: only what the volume says. */
  updatePrecipLoad(load: PrecipLoad | null): void {
    this.lw.setLoad(load);
  }

  setEnvironmentWind(_east: number, _north: number): void {}
  setCloudLook(_name: string): void {}
  /** Land painted for this run, and the part of its map that the 3D area shows. Call after setGrid. */
  setLand(spec: SurfaceSpec | null, part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null, climate: LandClimate = MILD): void {
    const p = this.camera.position;
    const agl = p.y - this.surfaceYAt(p.x, p.z);
    this.land?.dispose();
    this.land = hasLand(spec)
      ? new LandMap(spec, { spanX: this.spanX, spanZ: this.spanZ, lv: this.gridLv }, part, climate)
      : null;
    const m = this.land;
    const u = this.presentMat.uniforms;
    this.overlays.setRelief(m ? this.landHeight : null);
    u.uLand.value = m?.texture ?? this.noLand;
    (u.uLandK.value as THREE.Vector4).set(m ? 1 : 0, m?.top ?? 0, m?.runOut ?? 1, m?.texel ?? 1);
    (u.uClim.value as THREE.Vector4).x = climate.tempC;
    this.sea.setLand(m, this.spanX, this.spanZ);
    this.seaStarts = 2;
    this.climate = climate;
    this.marks = null;
    this.town?.calm();
    this.setTowns(spec, part);
    this.growAgain();
    if (this.town?.active && agl < 60) [p.x, p.z] = this.town.outdoors(p.x, p.z);
    // The viewer stays as high over the ground as before.
    p.y = this.surfaceYAt(p.x, p.z) + Math.max(this.eyeM, agl);
    this.prevCamX = this.prevCamZ = this.prevCamY = NaN;
    this.bloom.cut();
  }

  /** Towns and roads of this run, on the land that was just set. */
  private setTowns(spec: SurfaceSpec | null, part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null): void {
    const towns = spec?.towns ?? [];
    const roads = spec?.roads ?? [];
    if (!towns.length && !roads.length) {
      this.town?.clear();
      return;
    }
    const u = this.presentMat.uniforms;
    if (!this.town) {
      this.town = new TownView(u, this.bloom.back);
      this.town.setPace(this.repairs);
      this.town.setTime(this.simTime);
      u.uTaken.value = this.town.mask.uTaken.value;
      u.uTakenAt.value = this.town.mask.uTakenAt.value;
    }
    const { x0, y0, x1, y1 } = part ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
    const mapW = this.spanX / Math.max(1e-3, x1 - x0);
    const mapH = this.spanZ / Math.max(1e-3, y1 - y0);
    // The same colours as grassColour() in the land shader, for a garden somebody waters.
    const green = THREE.MathUtils.smoothstep(greenness(0.3, 0.3, this.climate), 0.2, 0.62);
    const hot = THREE.MathUtils.smoothstep(this.climate.tempC, 17, 28);
    const mix = (a: number, b: number, k: number) => a + (b - a) * k;
    const turf = [0, 1, 2].map((k) => mix(mix([0.235, 0.2, 0.098][k], [0.29, 0.212, 0.09][k], hot), mix([0.082, 0.132, 0.036][k], [0.058, 0.122, 0.026][k], hot), green)) as [number, number, number];
    const land = this.land;
    this.town.set(towns, roads, {
      mapW,
      mapH,
      offX: ((x0 + x1) / 2 - 0.5) * mapW,
      offZ: (0.5 - (y0 + y1) / 2) * mapH,
      spanX: this.spanX,
      spanZ: this.spanZ,
      ground: { height: this.landHeight, wet: (x, z) => land?.isWater(x, z) ?? false },
      turf,
      shape: spec?.terrain ?? spec?.kind ?? null,
    });
  }

  /** What the land around the viewer is doing, for tests. */
  landLife(): { waveM: number; plants: number; down: number; stripped: number } {
    return { waveM: this.sea.on ? this.sea.height : 0, plants: this.plants?.drawn ?? 0, ...(this.plants?.damaged() ?? { down: 0, stripped: 0 }) };
  }

  /** Height of the painted land over the bottom of the model, m. */
  private readonly landHeight = (x: number, z: number): number => this.land?.heightAt(x, z) ?? 0;

  /** World Y of the ground, or of the wave tops on water. */
  private surfaceYAt(x: number, z: number): number {
    const waves = this.sea.on && this.land!.shoreAt(x, z) > 0 ? this.sea.height * 0.65 : 0;
    return this.groundY + this.landHeight(x, z) + waves;
  }

  /** Storm time, s. The waves grow and turn with it. */
  setSimTime(t: number): void {
    const step = t - this.simTime;
    this.simTime = t;
    this.town?.setTime(t);
    if (step < -1 || step > 3600) {
      this.sea.restart();
      this.seaStarts = 2;
    } else if (step > 0) this.simOwed += step;
  }

  private readonly seaWind = (x: number, z: number): { e: number; n: number } =>
    this.fieldWind(x, z) ?? { e: this.surfE, n: this.surfN };

  /** Moves the waves and the gusts on. */
  private updateLandWind(dt: number): void {
    if (!this.land && !this.farm) return;
    const still = this.rainFallMps <= 0;
    (this.presentMat.uniforms.uClim.value as THREE.Vector4).z = still ? 0 : 1;
    const t = still ? 0 : dt;
    const c = this.camera.position;
    const w = this.windShown;
    const e = this.wfU ? this.locE : this.surfE;
    const n = this.wfU ? this.locN : this.surfN;
    w.x += (e - w.x) * (1 - Math.exp(-dt / 1.5));
    w.y += (-n - w.y) * (1 - Math.exp(-dt / 1.5));
    // The noise sheet repeats, so the distance may wrap where every repeat length fits.
    w.z = (w.z + w.x * t) % 1e6;
    w.w = (w.w + w.y * t) % 1e6;
    if (!this.sea.on) return;
    const sim = Number.isFinite(this.simTime) ? this.simOwed : t;
    this.simOwed = 0;
    this.sea.update(sim, t, this.seaWind, Math.max(10, this.gridLv.zc[0]), c.x, c.z);
    this.sea.draw(this.renderer);
    const u = this.presentMat.uniforms;
    u.uSea.value = this.sea.texture;
    // Nobody stands under the waves.
    const least = this.surfaceYAt(c.x, c.z) + this.eyeM;
    if (c.y < least) c.y = Math.min(least, c.y + dt * 2);
  }

  /**
   * What the simulation has left on the ground (nx x ny RGBA, south row first): R wetness, G snow
   * depth (255 = 10 cm), B largest lying hailstone (255 = 12 cm), A share of the ground under hail.
   * The hail stays on the ground when the map moves: `east` and `north` say how far, in maps.
   */
  updateGroundCover(bytes: Uint8Array, east = 0, north = 0): void {
    const nx = this.gridNx;
    const ny = this.gridNy;
    if (bytes.length < nx * ny * 4) return;
    this.ensureCover();
    const out = this.coverData;
    for (let j = 0; j < ny; j++) {
      const from = j * nx * 4;
      const to = (ny - 1 - j) * nx * 4;
      out.set(bytes.subarray(from, from + nx * 4), to);
    }
    this.coverTex!.needsUpdate = true;
    const at = this.presentMat.uniforms.uHailAt.value as THREE.Vector4;
    at.x = east;
    at.y = -north;
  }

  private ensureCover(): void {
    const nx = this.gridNx;
    const ny = this.gridNy;
    if (this.coverTex && this.coverData.length === nx * ny * 4 && this.coverTex.image.width === nx) return;
    this.coverTex?.dispose();
    this.coverData = new Uint8Array(new ArrayBuffer(nx * ny * 4));
    const t = new THREE.DataTexture(this.coverData, nx, ny, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    this.coverTex = t;
    this.presentMat.uniforms.uCover.value = t;
  }

  /** Snow lying where the viewer stands, m. */
  private snowDepthHere(): number {
    if (!this.coverTex) return 0;
    const c = this.camera.position;
    const i = Math.floor((c.x / this.spanX + 0.5) * this.gridNx);
    const l = Math.floor((c.z / this.spanZ + 0.5) * this.gridNy);
    if (i < 0 || l < 0 || i >= this.gridNx || l >= this.gridNy) return 0;
    return (this.coverData[(l * this.gridNx + i) * 4 + 1] / 255) * 0.1;
  }
  updateSwath(bytes: Uint8Array): void {
    this.overlays.updatePicture("swath", bytes, this.gridNx, this.gridNy, false);
  }
  updateColdPool(bytes: Uint8Array): void {
    this.overlays.updatePicture("cold", bytes, this.gridNx, this.gridNy, false);
  }
  updateFronts(_fronts: DrawnFront[]): void {}
  updateField(pack: (out: Uint8Array) => void): void {
    this.overlays.updateField(pack);
  }
  /** The reflectivity map of a grid of nx by ny cells. `part` is what the 3D area shows of it, when that is less. */
  updateRadar(bytes: Uint8Array, nx: number, ny: number, part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null = null): void {
    this.overlays.updatePicture("radar", bytes, nx, ny, true, part);
  }
  /**
   * The simulation's wind just above the ground, sampled on a coarse grid. The rain, hail and wind
   * sound follow it where the viewer stands, so outflow, inflow and rotation push them the way the
   * storm does, instead of one steady wind everywhere.
   */
  updateWinds(samples: SurfaceWindSample[]): void {
    this.overlays.updateArrows(samples);
    const n = samples.length;
    if (n < 1) return;
    const j0 = samples[0].j;
    let cols = 0;
    while (cols < n && samples[cols].j === j0) cols++;
    const rows = Math.floor(n / Math.max(1, cols));
    if (cols < 1 || rows < 1) return;
    if (!this.wfU || this.wfU.length !== cols * rows) {
      this.wfU = new Float32Array(cols * rows);
      this.wfV = new Float32Array(cols * rows);
    }
    const U = this.wfU;
    const V = this.wfV as Float32Array;
    for (let k = 0; k < cols * rows; k++) {
      const sm = samples[k];
      U[k] = Number.isFinite(sm.u) ? sm.u : 0;
      V[k] = Number.isFinite(sm.v) ? sm.v : 0;
    }
    this.wfCols = cols;
    this.wfRows = rows;
    this.wfI0 = samples[0].i;
    this.wfJ0 = j0;
    this.wfStride = cols > 1 ? Math.max(1, samples[1].i - samples[0].i) : rows > 1 ? Math.max(1, samples[cols].j - j0) : 1;
    if (this.seaStarts > 0) {
      this.seaStarts--;
      this.sea.restart();
    }
  }

  /** The solver's wind (east, north) at world x, z, or null when none has arrived. */
  private fieldWind(x: number, z: number): { e: number; n: number } | null {
    const U = this.wfU;
    const V = this.wfV;
    if (!U || !V || this.wfCols < 1) return null;
    const fi = (x / this.spanX + 0.5) * this.gridNx - 0.5;
    const fj = (-z / this.spanZ + 0.5) * this.gridNy - 0.5;
    const a = Math.min(this.wfCols - 1, Math.max(0, (fi - this.wfI0) / this.wfStride));
    const b = Math.min(this.wfRows - 1, Math.max(0, (fj - this.wfJ0) / this.wfStride));
    const i0 = Math.floor(a);
    const j0 = Math.floor(b);
    const i1 = Math.min(this.wfCols - 1, i0 + 1);
    const j1 = Math.min(this.wfRows - 1, j0 + 1);
    const tx = a - i0;
    const ty = b - j0;
    const at = (F: Float32Array, i: number, j: number): number => F[j * this.wfCols + i];
    const mixF = (F: Float32Array): number =>
      (at(F, i0, j0) * (1 - tx) + at(F, i1, j0) * tx) * (1 - ty) + (at(F, i0, j1) * (1 - tx) + at(F, i1, j1) * tx) * ty;
    const twist = this.tornadoes.windAt(x, z);
    return { e: mixF(U) + twist.e, n: mixF(V) + twist.n };
  }

  teleportTo(xn: number, yn: number, altitudeM: number): void {
    let x = (Math.min(1, Math.max(0, xn)) - 0.5) * this.spanX;
    let z = -((Math.min(1, Math.max(0, yn)) - 0.5) * this.spanZ);
    const alt = Math.min(this.spanY - 2, Math.max(this.eyeM, altitudeM));
    // Not into the middle of a house.
    if (this.town?.active && alt < 60) [x, z] = this.town.outdoors(x, z);
    this.camera.position.set(x, Math.min(this.groundY + this.spanY - 2, this.surfaceYAt(x, z) + alt), z);
    this.sea.cut();
  }

  /** What the view shows now, as a PNG. */
  picture(): Promise<Blob | null> {
    // The browser clears the canvas once a frame is on screen, so draw and read in one go.
    this.render();
    return new Promise((done) => this.renderer.domElement.toBlob(done, "image/png"));
  }

  playerState(): {
    xn: number;
    yn: number;
    altitudeM: number;
    eastM: number;
    northM: number;
    /** Height of the ground here over the bottom of the model, m. */
    landM: number;
    /** Compass bearing the viewer faces, degrees. */
    facingDeg: number;
  } {
    const xn = this.spanX > 0 ? this.camera.position.x / this.spanX + 0.5 : 0.5;
    const yn = this.spanZ > 0 ? -this.camera.position.z / this.spanZ + 0.5 : 0.5;
    return {
      xn: Math.min(1, Math.max(0, xn)),
      yn: Math.min(1, Math.max(0, yn)),
      altitudeM: this.camera.position.y - this.surfaceYAt(this.camera.position.x, this.camera.position.z),
      eastM: this.camera.position.x,
      northM: -this.camera.position.z,
      landM: this.landHeight(this.camera.position.x, this.camera.position.z),
      facingDeg: ((((-this.yaw * 180) / Math.PI) % 360) + 360) % 360,
    };
  }

  /** The element the view is drawn on, for telling clicks on it from clicks on panels. */
  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /**
   * The place on the map that the pointer is on, 0..1 from the west and south: the ground under it,
   * or under the cloud base when it points at the sky. Null when that is outside the map.
   */
  aimSpot(clientX: number, clientY: number): { xn: number; yn: number } | null {
    const r = this.canvas.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    this.camera.updateMatrixWorld(true);
    const dir = new THREE.Vector3(((clientX - r.left) / r.width) * 2 - 1, 1 - ((clientY - r.top) / r.height) * 2, 0.5)
      .unproject(this.camera)
      .sub(this.camera.position)
      .normalize();
    const from = this.camera.position;
    const inside = (x: number, z: number) => Math.abs(x) <= this.spanX / 2 && Math.abs(z) <= this.spanZ / 2;
    const spot = (x: number, z: number) => (inside(x, z) ? { xn: x / this.spanX + 0.5, yn: 0.5 - z / this.spanZ } : null);
    if (dir.y >= -0.002) {
      const up = this.groundY + Math.max(800, this.baseShown * this.unit) - from.y;
      if (up <= 0 || dir.y < 0.01) return null;
      const t = up / dir.y;
      return spot(from.x + dir.x * t, from.z + dir.z * t);
    }
    // Walk down the ray until it is under the ground, in steps that grow with the distance.
    let last = 0;
    const far = Math.hypot(this.spanX, this.spanZ, this.spanY);
    for (let t = 2; t < far; last = t, t += Math.max(2, t * 0.02)) {
      const x = from.x + dir.x * t;
      const z = from.z + dir.z * t;
      if (from.y + dir.y * t <= this.surfaceYAt(x, z)) return spot(from.x + dir.x * last, from.z + dir.z * last);
    }
    return null;
  }

  /** Where a point above the ground of the map shows on the view, in its own pixels; null when behind. */
  screenOf(xn: number, yn: number, aboveM: number): { x: number; y: number } | null {
    const x = (xn - 0.5) * this.spanX;
    const z = -(yn - 0.5) * this.spanZ;
    this.camera.updateMatrixWorld(true);
    const at = new THREE.Vector3(x, this.surfaceYAt(x, z) + aboveM, z).applyMatrix4(this.camera.matrixWorldInverse);
    if (at.z > -this.camera.near) return null;
    at.applyMatrix4(this.camera.projectionMatrix);
    return { x: ((at.x + 1) / 2) * this.canvas.clientWidth, y: ((1 - at.y) / 2) * this.canvas.clientHeight };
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
      boltThickness?: number;
      fogStrength?: number;
      cloudSoftness?: number;
      cirrus?: number;
      raggedBase?: number;
      turquoise?: number;
      bloom?: number;
      cloudGrain?: number;
      moonlight?: number;
      rainbow?: number;
      mammatus?: number;
      fov?: number;
      moveSpeed?: number;
      precipSpawn?: number;
      precipStreak?: number;
      precipWindDrag?: number;
      rainSize?: number;
      dropletOpacity?: number;
    },
    t?: {
      enableLightning?: boolean;
      enableSkyHaze?: boolean;
      enableRainParticles?: boolean;
      enableHailParticles?: boolean;
      enableSnowParticles?: boolean;
      enablePrecipWind?: boolean;
      animateRain?: boolean;
      autoResolution?: boolean;
      temporalSmooth?: boolean;
    },
  ): void {
    // HTML demo: exp 0.4–2.5, res 0.35–1, steps 40–160, rain 0–2.
    this.exposure = Math.max(0.4, Math.min(2.5, s.exposure || 1));
    this.resMax = Math.max(0.35, Math.min(1, s.cloudResScale || 0.5));
    this.autoRes = t?.autoResolution === true;
    // Auto resolution may sit below the setting, never above it; off means exactly the setting.
    this.resScale = this.autoRes ? Math.min(this.resScale, this.resMax) : this.resMax;
    this.stepBudget = Math.max(40, Math.min(160, (s.cloudStepFloor | 0) || 72));
    if (s.shaftMax != null) {
      this.rain = Math.max(0, Math.min(2, s.shaftMax / 7));
    }
    if (s.boltBrightness != null) this.boltBrightScale = s.boltBrightness;
    if (s.boltDuration != null) this.boltLifeScale = s.boltDuration;
    // Bolt thickness 1.25 is the long-standing look, so it counts as 1.
    if (s.boltThickness != null) this.boltThick = s.boltThickness / 1.25;
    if (t && t.enableLightning === false) {
      this.lightningOn = false;
      this.liveBolts.length = 0;
      this.chainDue.length = 0;
    } else if (t && t.enableLightning === true) {
      this.lightningOn = true;
    }

    // Look: haze, wispy edges, cirrus, base texture, turquoise, bloom.
    const L = this.look;
    if (s.fogStrength != null) L.haze = s.fogStrength;
    if (t?.enableSkyHaze != null) L.hazeOn = t.enableSkyHaze;
    if (s.cloudSoftness != null) L.wisp = s.cloudSoftness;
    if (s.cirrus != null) L.cirrus = s.cirrus;
    if (s.raggedBase != null) L.rag = s.raggedBase;
    if (s.turquoise != null) L.turq = s.turquoise;
    if (s.bloom != null) this.bloomAmt = s.bloom;
    if (s.cloudGrain != null) this.bloom.setSmooth(s.cloudGrain);
    if (s.moonlight != null) this.presentMat.uniforms.uMoonK.value = s.moonlight;
    if (s.rainbow != null) this.presentMat.uniforms.uBow.value = s.rainbow;
    if (s.mammatus != null) this.presentMat.uniforms.uMamma.value = s.mammatus;
    if (t?.temporalSmooth != null) this.temporal = t.temporalSmooth;

    // Camera: the field of view only changes when its setting does, so the mouse wheel is not undone.
    if (s.fov != null && s.fov !== this.fovSetting) {
      this.fovSetting = s.fov;
      this.camera.fov = Math.min(this.fovWide, Math.max(this.fovTight, s.fov));
      this.camera.updateProjectionMatrix();
    }
    if (s.moveSpeed != null) this.moveScale = Math.max(0.05, s.moveSpeed);

    // Rain and hail up close.
    const P = this.precip;
    if (t?.enableRainParticles != null) P.rain = t.enableRainParticles;
    if (t?.enableSnowParticles != null) P.snow = t.enableSnowParticles;
    if (t?.enableHailParticles != null) P.hail = t.enableHailParticles;
    if (t?.enablePrecipWind != null) P.wind = t.enablePrecipWind;
    if (s.precipSpawn != null) P.density = s.precipSpawn;
    if (s.precipStreak != null) P.streak = s.precipStreak;
    if (s.precipWindDrag != null) P.windLean = s.precipWindDrag;
    if (s.rainSize != null) P.rainSize = s.rainSize;
    if (s.dropletOpacity != null) P.opacity = s.dropletOpacity;
    if (t?.animateRain != null) this.animateRain = t.animateRain;

    this.syncLookUniforms();
    this.resize();
  }

  /** True once the latest volume pack has finished crossfading in. */
  volumeSettled(): boolean {
    return this.volumeMix >= 0.995;
  }

  /**
   * Ask for the next pack about a third of the way through the current fade, so it is already
   * waiting when the fade ends. Large packs take a while to get ready, so those are asked for sooner.
   * Nothing is asked while one is already staged. With `soon`, the
   * simulation is waiting for this picture before it moves on, so it is asked for right away.
   */
  volumeWantsNext(soon = false): boolean {
    return !this.next && (soon || this.volumeMix >= (this.packIsLarge() ? 0.05 : 0.3));
  }

  /** These bytes are a whole pack at the size that is drawn. */
  packFits(bytes: Uint8Array): boolean {
    return bytes.length === this.volNx * this.volNy * this.volNz * 4;
  }

  private packIsLarge(): boolean {
    return this.volNx * this.volNy * this.volNz > 1_500_000;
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
    this.gridNx = Math.max(1, grid.nx);
    this.gridNy = Math.max(1, grid.ny);
    this.gridLv = grid.lv;
    this.overlays.setGrid(grid, sx, sz, -height / 2);
    this.setLand(null, null);
    this.coverTex?.dispose();
    this.coverTex = null;
    this.presentMat.uniforms.uCover.value = this.noCover;
    this.wfU = null;
    this.wfV = null;
    this.wfCols = 0;
    this.locInit = false;
    this.rainWindInit = false;
    this.highWindSet = false;
    this.groundY = -height / 2;
    this.domainSpan = Math.max(sx, sz);

    this.boxMin.set(-sx / 2, this.groundY, -sz / 2);
    this.boxMax.set(sx / 2, this.groundY + height, sz / 2);
    this.unit = height / 14;
    this.presentMat.uniforms.uFreeze.value = this.freezeUnits();
    this.boltWidthScale = boltResolutionScale(grid.dx, grid.dy);
    this.gridDx = grid.dx;
    this.gridDy = grid.dy;
    this.boltUnit = this.unit * this.boltWidthScale;
    this.lw.setDomain(sx, sz, height);
    this.lw.landHeight = this.landHeight;
    this.bloom.cut();
    this.fx.clear();
    this.prevCamX = this.prevCamZ = this.prevCamY = NaN;

    this.volumeTex?.dispose();
    this.volumeTexPrev?.dispose();
    this.volumeTexSpare?.dispose();
    this.volumeTex = null;
    this.volumeTexPrev = null;
    this.volumeTexSpare = null;
    this.next = null;
    this.dropAir();
    this.rainWrap.clear();
    this.presentMat.uniforms.uWrapN.value = 0;

    const disp = volumeDisplaySize(grid.nx, grid.ny, grid.nz, grid.lv);
    const bytes = disp.nx * disp.ny * disp.nz * 4;
    this.volumeData = new Uint8Array(new ArrayBuffer(bytes));
    this.bytesSpare = null;
    this.clearNow = null;
    this.presentMat.uniforms.uClearOn.value = 0;
    this.columns = null;
    this.anvils = null;
    this.volNx = disp.nx;
    this.volNy = disp.ny;
    this.volNz = disp.nz;
    this.lw.setPack(this.volumeData, disp.nx, disp.nz, disp.ny);
    this.ensureCover();
    // Texture axes: X east, Y up (nz), Z south (ny) — matches packVolumeRGBA layout.
    const room = () => this.upload.create(disp.nx, disp.nz, disp.ny, THREE.UnsignedByteType, true);
    this.volumeTex = room();
    this.volumeTexPrev = room();
    this.volumeTexSpare = room();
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
    this.chainDue.length = 0;
    this.uploadFlashes();
    this.spawnPlayer();
    this.syncLookUniforms();
  }

  /** pack: the bytes of the volume, which then belong to this view, or what fills them in. */
  updateVolume(
    pack: Uint8Array | ((out: Uint8Array) => void),
    cloudMax = 0,
    rainMax = 0,
    force = false,
    air: AirPack | null = null,
    wrap: PlacedRain | null = null,
  ): void {
    if (!this.volumeData || !this.volumeTex) return;
    const empty = cloudMax < 1e-6 && rainMax < 1e-6;
    if (force) {
      // Forced packs (reset, load, scrub) are a jump, not motion: show them as-is.
      this.holdAtPack = true;
      this.next = this.stage(pack, empty, air, wrap);
      this.workOnPack(Infinity);
      this.showNext(1);
    } else {
      this.holdAtPack = false;
      if (empty && this.volumeClear && !this.next) return;

      // Control loop: aim for each pack to land with ~25% of the fade still to run, half of it for
      // large ones. Landing earlier shortens the fade, later lengthens it, so the
      // fade length settles on the real arrival rhythm and motion never stalls.
      const fade = this.volumeFadeSec();
      const remaining = Math.max(-0.15 - 0.3 * fade, Math.min(0.5 + fade * 0.3, (1 - this.volumeMix) * fade));
      const err = remaining - (this.packIsLarge() ? 0.5 : 0.25) * fade;
      this.volumeIntervalMs = Math.min(
        VOLUME_FADE_MAX_MS,
        Math.max(VOLUME_FADE_MIN_MS, this.volumeIntervalMs - 350 * err),
      );

      this.next = this.stage(pack, empty, air, wrap);
      // Settled, or already carrying motion past the last pack: start at once if it can be ready at once.
      if (this.volumeMix >= 1 && this.next.left <= PACK_FRAME) {
        this.workOnPack(Infinity);
        this.showNext();
      }
    }

    if (!this.warnedEmpty && !empty) {
      const vol = this.next?.bytes ?? this.volumeData;
      if (vol.every((v) => v === 0)) {
        console.warn(
          "Stormforge: cloudMax > 0 but packed volume is empty — check pack gains.",
        );
      }
      this.warnedEmpty = true;
    }
  }

  private volumeFadeSec(): number {
    return this.volumeIntervalMs / 1000;
  }

  private stage(
    pack: Uint8Array | ((out: Uint8Array) => void),
    empty: boolean,
    air: AirPack | null,
    wrap: PlacedRain | null,
  ): Staged {
    const size: PackSize = { nx: this.volNx, nUp: this.volNz, nz: this.volNy };
    const { nx, nUp, nz } = size;
    const texels = nx * nUp * nz;
    let bytes: Uint8Array;
    if (!empty && pack instanceof Uint8Array && pack.length === texels * 4) bytes = pack;
    else {
      bytes = this.bytesSpare?.length === texels * 4 ? this.bytesSpare : new Uint8Array(texels * 4);
      this.bytesSpare = null;
      if (empty) bytes.fill(0);
      else if (pack instanceof Uint8Array) bytes.set(pack.subarray(0, bytes.length));
      else pack(bytes);
    }
    // One that was never shown makes room.
    if (this.next?.air) {
      this.dropSpareAir();
      this.airSpare = this.next.air;
    }
    const fits = !empty && air
      && air.edge.length === texels * 4
      && air.air.length === air.nx * air.ny * air.nz * 8;
    const steps: Staged["steps"] = [];
    const s: Staged = {
      empty, bytes, edge: fits ? air.edge : null, wrap: empty ? null : wrap, air: null, base: null, marks: null, clear: null, columns: null, anvils: null, lookRev: -1, steps, left: 0, total: 0,
    };
    const add = (cost: number, run: () => void) => {
      steps.push({ cost, run });
      s.left += cost;
    };
    /** In pieces of about 1 (a millisecond or a megabyte each). */
    const pieces = (n: number, cost: number, run: (from: number, to: number) => void) => {
      const parts = Math.min(n, Math.max(1, Math.ceil(cost)));
      for (let k = 0; k < parts; k++) add(cost / parts, () => run(Math.floor((k * n) / parts), Math.floor(((k + 1) * n) / parts)));
    };
    const u = this.presentMat.uniforms;
    if (!empty) {
      const dy = this.spanY / Math.max(1, nUp);
      const gain = u.uFieldGain.value as number;
      const marks = (s.marks = new StormMarks2D(size, dy, 80 / gain));
      add(0.1, () => {
        if (s.wrap) RainWrapView.intoPack(s.wrap, bytes, nx, nUp, nz, this.spanX, this.spanZ, this.spanY);
        s.base = this.findCloudBase(bytes);
      });
      pieces(nz, texels / 250_000, (a, b) => marks.measure(bytes, a, b));
      add(nx * nz / 60_000, () => marks.widen());
      const span = this.lightSpan;
      const clear = (s.clear = new ClearAir(size, [span.x / nx, span.y / nUp, span.z / nz], CLEAR_FAR));
      pieces(nz, texels / 400_000, (a, b) => clear.measure(bytes, a, b));
      add(texels / 1_500_000, () => clear.spread());
      // Only once for each: what this leaves behind takes the place of what it is read from.
      if (fits && !this.markedEdges.has(air.edge)) {
        this.markedEdges.add(air.edge);
        if (this.idleAir.length !== texels) this.idleAir = new Uint32Array(texels);
        const idle = this.idleAir;
        const cell = [span.x / nx, span.y / nUp, span.z / nz];
        pieces(nz, texels / 400_000, (a, b) => takeIdle(air.edge, bytes, idle, size, a, b));
        pieces(nz, texels / 250_000, (a, b) => marks.markTurning(air.edge, a, b));
        pieces(nz, texels / 100_000, (a, b) => markSteepness(air.edge, idle, size, cell, a, b));
      }
      // Lightning looks these up. Worked out here if it did so for the pack on screen, or else when it first asks.
      if (this.columns) {
        const columns = this.newColumns();
        pieces(nz, texels / 400_000, (a, b) => columns.measure(bytes, a, b));
        add(0, () => (s.columns = columns));
      }
      if (this.anvils) {
        const layers = this.newLayers();
        pieces(nz, texels / 400_000, (a, b) => layers.measure(bytes, s.edge, a, b));
        add(nx * nz / 30_000, () => (s.anvils = this.findAnvils(layers)));
      }
    }
    const MB = 1e6;
    pieces(nz, (texels * 4) / MB, (a, b) => this.upload.slices(this.volumeTexSpare!, bytes, a, b));
    add(0.2, () => this.upload.mips(this.volumeTexSpare!));
    if (fits) {
      const shown = (s.air = this.airRoom(air));
      pieces(nz, (texels * 4) / MB, (a, b) => this.upload.slices(shown.edge, air.edge, a, b));
      pieces(air.ny * 2, (air.air.length * 2) / MB, (a, b) => this.upload.slices(shown.air, air.air, a, b));
      add(0.1, () => (shown.carry = this.highCarry(air)));
    }
    pieces(this.lightVolSpare.depth, 2, (a, b) => {
      // While the shaders are still being built the light has to wait: drawing would hold up the page.
      if (!this.ready) return;
      if (a === 0) s.lookRev = this.lookRev;
      this.light.bake(this.renderer, this.lightVolSpare, this.lightInputs(this.volumeTexSpare!, s.base ?? this.baseTarget), a, b);
    });
    s.total = s.left;
    return s;
  }

  /** Does up to `most` of the work on the staged pack, and begins nothing new after `ms`. */
  private workOnPack(most: number, ms = Infinity): void {
    const s = this.next;
    if (!s) return;
    let done = 0;
    const began = performance.now();
    while (s.steps.length && done < most && performance.now() - began < ms) {
      const step = s.steps.shift()!;
      step.run();
      done += step.cost;
    }
    s.left = s.steps.length ? s.left - done : 0;
  }

  /** The staged pack is shown; the current one becomes the fade-from. startMix: where the fade begins. */
  private showNext(startMix?: number): void {
    const s = this.next;
    if (!s) return;
    this.next = null;
    // The fade that ends may have run over a little: the new one begins as much later.
    const from = startMix ?? Math.min(0.5, this.volumeMix - 1);

    const tex = this.volumeTexSpare;
    this.volumeTexSpare = this.volumeTexPrev;
    this.volumeTexPrev = this.volumeTex;
    this.volumeTex = tex;
    const light = this.lightVolSpare;
    this.lightVolSpare = this.lightVolPrev;
    this.lightVolPrev = this.lightVol;
    this.lightVol = light;
    this.lightPrevStale = this.lightStale;
    this.lightStale = s.lookRev !== this.lookRev;
    if (this.airPrev) {
      this.dropSpareAir();
      this.airSpare = this.airPrev;
    }
    this.airPrev = this.air;
    this.air = s.air;
    if (this.bytesSpare === null) this.bytesSpare = this.volumeData;
    this.volumeData = s.bytes;
    this.edgeData = s.edge;
    this.volumeClear = s.empty;
    if (!s.empty) {
      this.baseTarget = s.base ?? this.baseTarget;
      if (from >= 1) this.baseShown = this.baseTarget;
    }
    this.rainWrap.show(s.wrap, this.spanX, this.spanZ, this.spanY, from >= 1);
    this.columns = s.columns;
    this.anvils = s.anvils;
    this.lw.setPack(this.volumeData, this.volNx, this.volNz, this.volNy);
    this.showStorms(s.marks);
    this.showClear(s.clear);
    const u = this.presentMat.uniforms;
    u.uWrapN.value = this.rainWrap.count;
    u.uTex.value = this.volumeTex;
    u.uTexPrev.value = this.volumeTexPrev;
    u.uLV.value = this.lightVol.texture;
    u.uLVPrev.value = this.lightVolPrev.texture;
    this.volumeMix = from;
    u.uVolumeMix.value = from;
  }

  /** Marks where storms stand, now and before, for the picture: cloud kilometres deep, not a sheet. */
  private showStorms(marks: StormMarks2D | null): void {
    const nx = this.volNx;
    const nz = this.volNy;
    let tex = this.stormTex;
    if (!tex || tex.image.width !== nx || tex.image.height !== nz) {
      tex?.dispose();
      tex = new THREE.DataTexture(new Uint8Array(nx * nz * 2), nx, nz, THREE.RGFormat, THREE.UnsignedByteType);
      tex.minFilter = tex.magFilter = THREE.LinearFilter;
      tex.unpackAlignment = 1;
      this.stormTex = tex;
      this.presentMat.uniforms.uStorm.value = tex;
    }
    const out = tex.image.data as Uint8Array;
    for (let c = 0, o = 0; c < nx * nz; c++, o += 2) {
      out[o + 1] = out[o];
      out[o] = marks ? marks.near[c] : 0;
    }
    tex.needsUpdate = true;
  }

  /** Both packs of a fade are in the picture, so a ray may only cross what is clear in both. */
  private showClear(clear: ClearAir | null): void {
    const before = this.clearNow;
    this.clearNow = clear?.far ?? null;
    const u = this.presentMat.uniforms;
    // An empty pack: nothing marks the clear air, and the ray asks for itself.
    u.uClearOn.value = clear ? 1 : 0;
    if (!clear) return;
    let tex = this.clearTex;
    if (!tex || tex.image.width !== clear.nx || tex.image.height !== clear.nUp || tex.image.depth !== clear.nz) {
      tex?.dispose();
      tex = new THREE.Data3DTexture(new Uint8Array(clear.far.length), clear.nx, clear.nUp, clear.nz);
      tex.format = THREE.RedFormat;
      tex.type = THREE.UnsignedByteType;
      tex.minFilter = tex.magFilter = THREE.NearestFilter;
      tex.unpackAlignment = 1;
      this.clearTex = tex;
      u.uClear.value = tex;
      // The last block of a side may reach past the box.
      (u.uClearBy.value as THREE.Vector3).set(
        this.volNx / (4 * clear.nx), this.volNz / (4 * clear.nUp), this.volNy / (4 * clear.nz),
      );
    }
    const out = tex.image.data as Uint8Array;
    const both = before?.length === out.length;
    for (let o = 0; o < out.length; o++) out[o] = both ? Math.min(clear.far[o], before![o]) : clear.far[o];
    tex.needsUpdate = true;
  }

  /** Textures for the air of a staged pack: those no longer shown, if they are of the right size. */
  private airRoom(pack: AirPack): AirShown {
    const old = this.airSpare;
    this.airSpare = null;
    if (old && old.air.image.width === pack.nx && old.air.image.height === pack.nz && old.air.image.depth === pack.ny * 2) {
      return { ...old, time: pack.time, pack };
    }
    old?.air.dispose();
    old?.edge.dispose();
    return {
      air: this.upload.create(pack.nx, pack.nz, pack.ny * 2, THREE.HalfFloatType, false),
      edge: this.upload.create(this.volNx, this.volNz, this.volNy, THREE.UnsignedByteType, false),
      time: pack.time,
      pack,
      carry: [0, 0, 0, 0],
    };
  }

  private dropSpareAir(): void {
    this.airSpare?.air.dispose();
    this.airSpare?.edge.dispose();
    this.airSpare = null;
  }

  /**
   * How far the air up where the ice is has come on average, m: east and south for set A, then for set B.
   * The first one of a run with some way behind it also gives the direction the fibres lie along. That is then
   * kept: turning them later would swing them across the sky.
   */
  private highCarry(pack: AirPack): [number, number, number, number] {
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let set = 0; set < 2; set++) {
      let n = 0;
      // The volume is stored x, up, z: rows of height inside each slice.
      for (let l = 1; l < pack.ny; l += 4) {
        for (let j = Math.floor(pack.nz * 0.5); j < Math.floor(pack.nz * 0.8); j++) {
          for (let i = 1; i < pack.nx; i += 4) {
            const o = (((set * pack.ny + l) * pack.nz + j) * pack.nx + i) * 4;
            out[set * 2] += THREE.DataUtils.fromHalfFloat(pack.air[o]);
            out[set * 2 + 1] += THREE.DataUtils.fromHalfFloat(pack.air[o + 2]);
            n++;
          }
        }
      }
      out[set * 2] /= Math.max(1, n);
      out[set * 2 + 1] /= Math.max(1, n);
    }
    if (!this.highWindSet) {
      const far = Math.hypot(out[0], out[1]) > Math.hypot(out[2], out[3]) ? 0 : 2;
      if (Math.hypot(out[far], out[far + 1]) > 1500) {
        (this.presentMat.uniforms.uHigh.value as THREE.Vector2).set(out[far], out[far + 1]).normalize();
        this.highWindSet = true;
      }
    }
    return out;
  }

  private updateAirShare(): void {
    const u = this.presentMat.uniforms;
    const now = this.air;
    if (!now) {
      u.uAirShare.value = -1;
      return;
    }
    const from = this.airPrev ?? now;
    u.uAir.value = now.air;
    u.uAirPrev.value = from.air;
    u.uEdge.value = now.edge;
    u.uEdgePrev.value = from.edge;
    u.uAirShare.value = traceShareBetween(from.time, now.time, Math.min(this.volumeMix, 1));
    // Blended just as the picture blends the distances of the two packs.
    const m = Math.min(1.6, Math.max(0, this.volumeMix));
    const c = from.carry.map((v, k) => v + (now.carry[k] - v) * m);
    (u.uCarry.value as THREE.Vector4).fromArray(c).divideScalar(Math.max(this.unit, 1));
  }

  private dropAir(): void {
    for (const a of [this.air, this.airPrev, this.airSpare, this.next?.air]) {
      a?.air.dispose();
      a?.edge.dispose();
    }
    this.air = this.airPrev = this.airSpare = null;
  }

  /** The drawn cloud a funnel near a world point hangs from, m, or null when there is only clear air. */
  private cloudRoofAt(x: number, z: number): { x: number; z: number; base: number } | null {
    const m = this.cloudColumns();
    if (!m) return null;
    const dx = this.spanX / m.nx;
    const dy = this.spanZ / m.nz;
    const roof = cloudRoof({ nx: m.nx, ny: m.nz, dx, dy, base: m.base }, x + this.spanX / 2, z + this.spanZ / 2, ROOF_REACH, HOLD_ON);
    if (!roof) return null;
    const at = { x: roof.x - this.spanX / 2, z: roof.y - this.spanZ / 2 };
    return { ...at, base: this.cloudEdgeAt(at.x, at.z) ?? roof.base };
  }

  /** Height where the drawn cloud begins in the column over a world point, m. */
  private cloudEdgeAt(x: number, z: number): number | null {
    const edge = this.air?.pack.edge;
    if (!edge) return null;
    const nx = this.volNx;
    const nUp = this.volNz;
    const i = Math.min(nx - 1, Math.max(0, Math.floor((x / this.spanX + 0.5) * nx)));
    const k = Math.min(this.volNy - 1, Math.max(0, Math.floor((z / this.spanZ + 0.5) * this.volNy)));
    const at = (j: number) => edge[((k * nUp + j) * nx + i) * 4] / 127.5 - 1;
    const step = this.spanY / nUp;
    for (let j = 0; j < nUp && j * step < 3000; j++) {
      if (at(j) <= 0) continue;
      const below = j > 0 ? at(j - 1) : -1;
      return Math.max(120, (j + 0.5 - at(j) / Math.max(at(j) - below, 1e-3)) * step);
    }
    return null;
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
    const snowy = this.freezeUnits() < 1.5;
    const counts = new Uint32Array(nUp);
    let most = 0;
    for (let j = 0; j < nUp; j++) {
      let n = 0;
      for (let k = 0; k < nz; k += 4) {
        let o = (k * nUp + j) * nx * 4;
        for (let i = 0; i < nx; i += 2, o += 8) {
          // In freezing weather ice near the ground is falling snow, so only liquid marks the base.
          if (vol[o] > cloudy || (!snowy && vol[o + 1] > cloudy)) n++;
        }
      }
      counts[j] = n;
      if (n > most) most = n;
    }
    if (most === 0) return snowy ? DEFAULT_BASE : null;
    // Cover gained over two levels, the smear a flat base has in the packed volume.
    const gain = (j: number) => counts[j] - (j > 1 ? counts[j - 2] : 0);
    let sharpest = 0;
    for (let j = 0; j < nUp; j++) sharpest = Math.max(sharpest, gain(j));
    let j = 0;
    while (gain(j) < sharpest * 0.4) j++;
    return (Math.max(0, j - 0.5) / nUp) * this.lightSpan.y;
  }

  private lightInputs(volume: THREE.Data3DTexture, base: number): LightInputs {
    const u = this.presentMat.uniforms;
    return {
      volume,
      span: this.lightSpan,
      sun: this.lightSun,
      dens: this.dens,
      rain: this.rain,
      fieldGain: u.uFieldGain.value,
      freeze: u.uFreeze.value,
      base,
    };
  }

  /**
   * How bright the moon lights the clouds, 0 while the sun still does. It stands opposite the sun. The change comes when the
   * sun has left even the highest tops and before the moon counts for anything.
   */
  private moonlight(): number {
    const y = this.sunDir.y;
    if (y > MOON_TAKES_OVER) return 0;
    return Math.max(1e-4, MOON_LIGHT * (this.presentMat.uniforms.uMoonK.value as number) * smooth(-MOON_TAKES_OVER, 0.2, -y));
  }

  /** Re-bakes the light volumes whose pack, sun or look settings changed. */
  private updateLight(): void {
    // At night the moon takes the sun's place.
    // Fast sims move the sun every frame, so those re-bakes are spaced out.
    const now = performance.now();
    const lit = this.litFrom.copy(this.sunDir).multiplyScalar(this.moonlight() > 0 ? -1 : 1);
    if (
      now - this.lightSunMs > 150 &&
      this.lightSun.distanceToSquared(lit) > 4e-6
    ) {
      this.lightSunMs = now;
      this.lightSun.copy(lit);
      this.lightStale = this.lightPrevStale = true;
    }
    const bake = (target: THREE.WebGL3DRenderTarget, volume: THREE.Data3DTexture | null) => {
      if (volume) this.light.bake(this.renderer, target, this.lightInputs(volume, this.baseTarget));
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
    const frameMs = Math.min(200, Math.max(0, now - this.lastFrameMs));
    const dt = Math.min(0.1, Math.max(0, frameMs / 1000));
    this.lastFrameMs = now;
    this.autoResolution(frameMs);
    this.applyKeyboardMove();
    if (this.animateRain) {
      this.timeSeconds += dt;
      this.rainFallUnits += (this.rainFallMps * dt) / Math.max(this.unit, 1);
      // Drops right in front of the lens follow the rain's speed, capped so fast sims do not strobe.
      this.streakPhase = (this.streakPhase + dt * Math.min(1.5, this.rainFallMps / 9)) % 1000;
    }
    this.dawnShown += (this.dawn - this.dawnShown) * (1 - Math.exp(-dt / 2));
    this.baseShown += (this.baseTarget - this.baseShown) * (1 - Math.exp(-dt / 0.8));

    {
      // Constant-speed fade (no ease): easing would slow the motion to a stop at
      // every pack. If the next pack is late the motion carries on a little past
      // the last one instead of freezing.
      const fadeSec = this.volumeFadeSec();
      const maxMix =
        this.volumeExtrapolate && !this.holdAtPack ? VOLUME_EXTRAP_MAX : 1;
      this.volumeMix = Math.min(maxMix, this.volumeMix + dt / fadeSec);
      if (this.next && this.ready) {
        // Spread over the frames until this fade ends, less one to spare.
        const frames = ((1 - this.volumeMix) * fadeSec) / Math.max(dt, 1e-3) - 1;
        const due = this.volumeMix < 1 ? this.next.left / Math.max(1, frames) : Infinity;
        // Those of large grids come seconds apart. There a smooth picture counts for more than an early start.
        if (this.packIsLarge()) this.workOnPack(LARGE_FRAME, LARGE_MS);
        else this.workOnPack(Math.max(PACK_FRAME, Math.min(due, this.next.total / LATE_FRAMES)));
      }
      // The staged pack takes over exactly as this fade ends, keeping the overshoot.
      if (this.volumeMix >= 1 && this.next && !this.next.steps.length) this.showNext();
      this.updateAirShare();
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
    // Hailstones are millimetres across, too fine for 32-bit distances from the map's centre.
    const hailAt = u.uHailAt.value as THREE.Vector4;
    hailAt.z = THREE.MathUtils.euclideanModulo(this.camera.position.x, HAIL_TILE);
    hailAt.w = THREE.MathUtils.euclideanModulo(this.camera.position.z, HAIL_TILE);
    (u.uSun.value as THREE.Vector3).copy(this.sunDir);
    (u.uMoon.value as THREE.Vector3).copy(this.sunDir).multiplyScalar(-1);
    const moon = this.moonlight();
    const lit = moon > 0 ? -1 : 1;
    (u.uLit.value as THREE.Vector4).set(this.sunDir.x * lit, this.sunDir.y * lit, this.sunDir.z * lit, moon);
    (u.uFace.value as THREE.Vector3).copy(this.sunDir).multiplyScalar(lit * Math.min(1, Math.abs(this.sunDir.y - MOON_TAKES_OVER) / 0.05));
    // The sky's colours change fastest with the sun near the horizon.
    const y = this.sunDir.y;
    if (!(Math.abs(y - this.skyFor) < (Math.abs(y) < 0.2 ? 0.0012 : 0.008))) {
      skyColours((this.skyFor = y), this.skyTable);
    }
    skyLight(this.skyTable, y, this.dawnShown, this.skyShed);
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
    u.uDawn.value = this.dawnShown;
    // Blended frames fill in between steps, so each one can take fewer.
    // Nor do clouds need as many when a white-out hides them on every side.
    const M = this.murkNow;
    const thin = M.ext - MURK_M * Math.max(Math.abs(M.gx), Math.abs(M.gz));
    const hidden = this.fxOn ? smooth(0.01, 0.02, thin * Math.min(1, this.precip.opacity, this.precip.density)) : 0;
    u.uSteps.value = Math.max(36, Math.round(this.stepBudget * (this.temporal ? 0.75 : 1) * (1 - 0.4 * hidden)));
    u.uUnit.value = this.unit;
    u.uRes.value = this.resVec;
    if (!this.ready) return;
    this.bloom.nextFrame(this.temporal, u.uGrid.value as number);
    u.uDither.value = this.bloom.dither;
    this.uploadFlashes();
    this.tornadoes.update(dt, Math.max(this.unit, 1), (x, z) => this.cloudRoofAt(x, z), this.camera.position.x, this.camera.position.z, this.landHeight);
    u.uTorN.value = this.cloudsOn && this.tornadoPassReady() ? this.tornadoes.count : 0;

    u.uPathN.value = this.slots.count;

    this.updateLight();
    this.updateNearField(dt);
    this.updateLandWind(dt);
    this.bloom.drawPacked(this.renderer, this.backScene, this.presentCam, this.bloom.back);
    const built = this.drawTowns();
    u.uBack.value = built.textures[0];
    u.uHazeSky.value = built.textures[1];
    this.far.uFar.value = built.textures[1];
    this.far.uFarK.value.set(this.unit, this.bloom.jitter.x, this.bloom.jitter.y);
    if (u.uTorN.value > 0) {
      this.bloom.drawPacked(this.renderer, this.tornadoScene, this.presentCam, this.tornadoTarget, true);
    }
    this.marchTimer ??= new GpuTimer(this.renderer.getContext() as WebGL2RenderingContext, 20);
    this.marchTimer.begin();
    this.bloom.drawPacked(this.renderer, this.presentScene, this.presentCam, this.bloom.scene);
    const marchMs = this.marchTimer.end();
    if (marchMs !== null) this.chooseGrid(marchMs);
    let flash = 0;
    if (this.lightningOn) for (let i = 0; i < FLASH_SLOTS; i++) flash = Math.max(flash, this.flashFI[i]);
    if (this.lightningOn) flash = Math.max(flash, this.crowdFI);
    this.bloom.accumulate(this.renderer, {
      basis: this.basis,
      cam: this.camUnits.copy(this.camera.position).divideScalar(Math.max(this.unit, 1)),
      tanHalfFov: u.uTanHalfFov.value as number,
      aspect: this.outVec.x / Math.max(1, this.outVec.y),
      flash,
      on: this.temporal,
    });
    if (flash > 0.01 || this.bolts.crowd.count > 0) {
      this.bolts.draw(this.renderer, this.boltShows, {
        pos: this.camera.position,
        basis: this.basis,
        tanHalfFov: u.uTanHalfFov.value as number,
        w: this.outVec.x,
        h: this.outVec.y,
        eye: this.camera.position.y - this.groundY,
        loss: airLoss(this.hazeNow),
      });
    } else this.bolts.active = false;
    this.bloom.present(this.renderer, this.bloomAmt, this.bolts.active ? this.bolts.target.texture : null);
    const hide = this.town?.active ? (r: THREE.WebGLRenderer, cam: THREE.PerspectiveCamera) => this.town!.hide(r, cam, this.camera.position) : undefined;
    this.overlays.render(this.renderer, this.camera, hide);
    this.plants?.render(this.renderer, {
      camera: this.camera,
      fwd: this.camFwd,
      agl: this.camera.position.y - this.surfaceYAt(this.camera.position.x, this.camera.position.z),
      floor: this.groundY,
      width: this.outVec.x,
      height: this.outVec.y,
      flash: this.flashNear(),
      quality: this.autoRes ? this.resScale / this.resMax : 1,
      hide,
    });
    this.drawNearField(dt);
  }

  /** Colour of the light lightning throws on things round the viewer: that of the brightest flash, much paler. */
  private flashColour(): Rgb {
    let best = -1;
    for (let i = 0; i < FLASH_SLOTS; i++) if (this.flashFI[i] > 0 && (best < 0 || this.flashFI[i] > this.flashFI[best])) best = i;
    const c = best < 0 ? (this.presentMat.uniforms.uGlowHue.value as THREE.Vector3) : this.flashBC[best];
    const top = Math.max(1e-3, c.x, c.y, c.z);
    return [0.5 + (0.5 * c.x) / top, 0.5 + (0.5 * c.y) / top, 0.5 + (0.5 * c.z) / top];
  }

  /** Light that lightning near the viewer throws on what stands on the land. */
  private flashNear(): Rgb {
    if (!this.lightningOn) return [0, 0, 0];
    let near = this.crowdNear;
    for (let i = 0; i < FLASH_SLOTS; i++) near = Math.max(near, this.flashFI[i] / (1 + (this.flashFar[i] / 5000) ** 2));
    const k = Math.min(1, near) * 0.37;
    const c = this.flashColour();
    return [c[0] * k, c[1] * k, c[2] * k];
  }

  /** Draws towns and roads over the land; the picture the clouds go in front of. */
  private drawTowns(): THREE.WebGLRenderTarget {
    if (!this.town?.active) return this.bloom.back;
    const p = this.camera.position;
    const agl = p.y - this.surfaceYAt(p.x, p.z);
    const drawn = this.town.render(this.renderer, {
      camera: this.camera,
      right: this.camRight,
      up: this.camUp,
      sun: this.sunDir,
      floor: this.groundY,
      agl,
      jitter: this.bloom.jitter,
      size: this.resVec,
      flash: this.flashNear(),
      plants: this.plants?.shows(agl) ? TREE_REACH : 0,
    });
    return drawn ? this.town.target : this.bloom.back;
  }

  /**
   * A graphics card with room to spare traces every ray in every frame; others share them out over a
   * round of frames. The rays, and so the finished picture, are the same either way.
   */
  private chooseGrid(marchMs: number): void {
    if (this.gridFixed || !this.temporal) return;
    // The march over a whole picture's rays, ms, however many frames share them now.
    const whole = marchMs * this.grid * this.grid;
    let want = whole < (this.grid === 1 ? 9 : 6) ? 1 : 2;
    // Wide maps hold many times more cloud. Where that is still too much, it is shared out over nine frames.
    if (this.packIsLarge() && whole > (this.grid === 3 ? 40 : 56)) want = 3;
    this.gridVotes = want === this.grid ? 0 : this.gridVotes + 1;
    if (this.gridVotes < 4) return;
    this.gridVotes = 0;
    this.grid = want;
    this.resize();
  }

  /**
   * With "auto resolution" on, drops the render resolution when frames take too long and raises it
   * again when there is room, never past the Cloud resolution setting.
   */
  private autoResolution(frameMs: number): void {
    if (document.hidden || frameMs <= 0) return;
    this.frameMsEma = this.frameMsEma * 0.93 + frameMs * 0.07;
    this.frameCount++;
    if (!this.autoRes || this.frameCount % 25 !== 0) return;
    if (this.frameMsEma > 36 && this.resScale > 0.36) {
      this.resScale = Math.max(0.35, this.resScale * 0.88);
      this.frameMsEma = 24;
      this.resize();
    } else if (this.frameMsEma < 19 && this.resScale < this.resMax) {
      this.resScale = Math.min(this.resMax, this.resScale * 1.06);
      this.frameMsEma = 24;
      this.resize();
    }
  }

  /** Morning light has a slightly different warm tint than evening light. */
  setSunPhase(morning: boolean): void {
    this.dawn = morning ? 1 : 0;
  }

  /** Wind with gusts, m/s toward east and south (the world's +x and +z). */
  private windNow(): { x: number; z: number; speed: number; gust: number } {
    const t = this.gustPhase;
    const e = this.wfU ? this.locE : this.surfE;
    const n = this.wfU ? this.locN : this.surfN;
    const w = Math.hypot(e, n);
    const g =
      1 +
      (0.5 * Math.sin(0.63 * t + 1.1) + 0.3 * Math.sin(1.7 * t + 0.2) + 0.2 * Math.sin(4.3 * t + 2.2)) *
        (0.12 + 0.3 * clamp01(w / 25));
    return { x: e * g, z: -n * g, speed: w * g, gust: g };
  }

  /** The wind that pushes rain and hail: off when "wind leans the rain" is off, scaled by "wind lean". */
  private precipWind(): { x: number; z: number } {
    const k = this.precip.wind ? this.precip.windLean : 0;
    return { x: this.rainWind.x * k, z: this.rainWind.y * k };
  }

  /** Builds the tornado pass in the background the first time one shows up, so the picture never stops for it. */
  private tornadoPassReady(): boolean {
    if (!this.tornadoes.count) return false;
    if (!this.tornadoMat) {
      this.tornadoMat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: shaftVertexShader,
        fragmentShader: tornadoFragmentShader,
        depthTest: false,
        depthWrite: false,
        uniforms: this.presentMat.uniforms,
      });
      const mesh = new THREE.Mesh(this.presentMesh.geometry, this.tornadoMat);
      mesh.frustumCulled = false;
      this.tornadoScene.add(mesh);
      void this.renderer.compileAsync(this.tornadoScene, this.presentCam).then(() => {
        this.tornadoReady = true;
      });
    }
    return this.tornadoReady;
  }

  /** Samples the weather under the camera, eases the rain lean and keeps the sound going. */
  private updateNearField(dt: number): void {
    const cam = this.camera.position;
    const agl = Math.max(0, cam.y - this.surfaceYAt(cam.x, cam.z));
    this.gustPhase = (this.gustPhase + dt) % 4000;

    // How fast the viewer is moving (smoothed); teleports do not count.
    let speed = this.camSpeed;
    let jumped = false;
    if (Number.isFinite(this.prevCamX) && dt > 0) {
      const step = Math.hypot(cam.x - this.prevCamX, cam.y - this.prevCamY, cam.z - this.prevCamZ);
      const inst = step / dt;
      jumped = step > 400;
      speed = jumped ? 0 : speed + (inst - speed) * (1 - Math.exp(-dt / 0.12));
    }
    this.camSpeed = speed;

    // Weather under the viewer, eased so pack changes never make drops pop in and out.
    const raw = this.lw.sample(cam.x, cam.z, agl);
    const k = 1 - Math.exp(-dt / 0.3);
    const sm = this.wxSmooth;
    sm.rr += (raw.rr - sm.rr) * k;
    sm.dbz += (raw.dbz - sm.dbz) * k;
    sm.rate += (raw.rate - sm.rate) * k;
    sm.vis += (raw.vis - sm.vis) * k;
    sm.hs += (raw.hs - sm.hs) * k;
    sm.snow += (raw.snow - sm.snow) * k;
    sm.rainAll += (raw.rainAll - sm.rainAll) * k;
    sm.hailAll += (raw.hailAll - sm.hailAll) * k;
    sm.snowAll += (raw.snowAll - sm.snowAll) * k;
    sm.prox += (raw.prox - sm.prox) * k;
    sm.hail = raw.hail > 0 ? raw.hail : sm.hs > 0.02 ? sm.hail : 0;
    this.wx = sm;
    // Without the gusts: they would make the whole picture pulse.
    const mean = this.windNow();
    this.updateMurk(dt, agl, mean.speed / mean.gust);

    // The simulation's wind where the viewer stands, eased over about a second.
    const fw = this.fieldWind(cam.x, cam.z);
    if (fw) {
      if (!this.locInit) {
        this.locE = fw.e;
        this.locN = fw.n;
        this.locInit = true;
      } else {
        const kw = 1 - Math.exp(-dt / 0.9);
        this.locE += (fw.e - this.locE) * kw;
        this.locN += (fw.n - this.locN) * kw;
      }
    }

    // What falls follows the mean wind, slowly: gusts are heard, and seen as sheets of denser rain.
    const wind = this.windNow();
    const snap = !this.rainWindInit || jumped;
    const kr = snap ? 1 : 1 - Math.exp(-dt / 5);
    this.rainWind.x += (wind.x / wind.gust - this.rainWind.x) * kr;
    this.rainWind.y += (wind.z / wind.gust - this.rainWind.y) * kr;
    if (this.locInit || !this.wfU) this.rainWindInit = true;

    // Rain in the shafts leans with the wind: wind speed over fall speed.
    const pw = this.precipWind();
    const lx = Math.max(-1.7, Math.min(1.7, 0.12 + pw.x / LEAN_FALL_MPS));
    const lz = Math.max(-1.7, Math.min(1.7, pw.z / LEAN_FALL_MPS));
    // Kilometres up, a small change of lean moves the shaft a long way: at most 8 m/s per kilometre.
    const top = snap ? 9 : 0.008 * dt;
    this.leanNow.x += Math.max(-top, Math.min(top, lx - this.leanNow.x));
    this.leanNow.y += Math.max(-top, Math.min(top, lz - this.leanNow.y));
    const u = this.presentMat.uniforms;
    (u.uLean.value as THREE.Vector2).copy(this.leanNow);
    u.uPaint.value = 0;

    // Footsteps while walking on the ground.
    if (this.walkPace && agl < 4 && speed > 0.25 && speed < 12 && this.audio.on) {
      this.stepDist += speed * dt;
      const stride = speed > 4 ? 1.9 : 0.72;
      if (this.stepDist >= stride) {
        this.stepDist -= stride;
        this.audio.step(visRate(this.wx.vis), this.snowDepthHere());
      }
    } else if (speed < 0.25) {
      this.stepDist = 0;
    }

    // Ambient sound (rain, wind, hail) about 25 times a second.
    const now = performance.now();
    if (this.audio.on && now - this.audioMs > 40) {
      this.audioMs = now;
      const air = Math.exp(-agl / 60);
      const rt = this.camRight;
      const pan = -((wind.x / Math.max(wind.speed, 0.01)) * rt.x + (wind.z / Math.max(wind.speed, 0.01)) * rt.z) * 0.6;
      const tor = this.tornadoes.strongest(cam.x, cam.z);
      const w: AudioWeather = {
        rate: visRate(this.wx.vis) * air,
        hs: this.wx.hs * air,
        hailCm: this.wx.hail,
        hr: this.wx.prox * air,
        hailMax: this.wx.hail > 0 ? this.wx.hail : 3,
        wind: wind.speed * (0.35 + 0.65 * Math.exp(-agl / 400)),
        pan: wind.speed > 0.5 ? pan : 0,
        air,
        far: this.rainRoar(cam.x, cam.z) * air,
        farPan: this.sidePan(Math.sin((this.roarDeg * Math.PI) / 180), -Math.cos((this.roarDeg * Math.PI) / 180)),
        force: smooth(0.0012, 0.012, this.murkNow.ext) * air,
        snow: this.wx.snow * air,
        torDist: tor ? Math.hypot(tor.dist, agl) : Infinity,
        torWind: tor ? tor.state.wind : 0,
        torGround: !!tor?.state.onGround,
        torPan: tor ? this.sidePan(tor.x - cam.x, tor.z - cam.z) : 0,
        sun: this.sunDir.y,
        morning: this.dawn > 0.5,
        // The air cools about 6.5 deg C a kilometre, so the freezing level says how warm it is here.
        temp: Math.min(40, (this.lw.freezeM - this.landHeight(cam.x, cam.z) - agl) * 0.0065),
        ...this.soundPlace(cam.x, cam.z, agl),
        vol: this.soundVol,
        walk: this.walkPace,
      };
      this.audio.update(w);
    }
    this.prevCamX = cam.x;
    this.prevCamY = cam.y;
    this.prevCamZ = cam.z;
  }

  private place = { wood: 0, green: 0.6, town: 0, water: 0, waterPan: 0, waves: 0 };
  private placeMs = 0;

  /** What is round the listener that makes sounds of its own, looked up twice a second. */
  private soundPlace(x: number, z: number, agl: number): SoundPlace {
    const now = performance.now();
    if (now - this.placeMs > 500) {
      this.placeMs = now;
      const land = this.land;
      const ground = land ?? this.farm;
      const low = 1 - smooth(60, 500, agl);
      // The nearest water, by feeling out in eight directions.
      let water = 0;
      let wx = 0;
      let wz = 0;
      if (land?.hasWater) {
        for (const d of [0, 60, 150, 320, 600]) {
          for (let a = 0; a < 8; a++) {
            const dx = d * Math.cos((a * Math.PI) / 4);
            const dz = d * Math.sin((a * Math.PI) / 4);
            const near = 1 - d / 750;
            if (near <= water || !land.isWater(x + dx, z + dz) !== land.isWater(x, z)) continue;
            water = near;
            wx = dx;
            wz = dz;
          }
        }
      }
      this.place = {
        wood: ground ? ground.woodAt(x, z) * low : 0,
        green: land ? land.greenAt(x, z) : 0.6,
        town: this.town?.active ? this.town.builtAt(x, z) * low : 0,
        water: water * low,
        waterPan: wx || wz ? this.sidePan(wx, wz) : 0,
        waves: this.sea.on ? this.sea.height : 0,
      };
    }
    return this.place;
  }

  /** How far one can see through the rain, hail and snow here, and on which side it is thicker. */
  private updateMurk(dt: number, agl: number, windMs: number): void {
    const { x, z } = this.camera.position;
    const at = (dx: number, dz: number) => murk(this.lw.sample(x + dx, z + dz, agl), windMs, agl, this.precip);
    const c = at(0, 0);
    const e = at(MURK_M, 0);
    const w = at(-MURK_M, 0);
    const s = at(0, MURK_M);
    const n = at(0, -MURK_M);
    // Thicker air shuts out more light from above.
    const high = (agl + this.landHeight(x, z)) / 1000;
    const up = this.lw.medium([x / 1000, high, z / 1000], [x / 1000, high + 12, z / 1000]);
    const k = 1 - Math.exp(-dt / 0.5);
    const m = this.murkNow;
    m.ext += (c - m.ext) * k;
    m.gx += ((e - w) / (2 * MURK_M) - m.gx) * k;
    m.gz += ((s - n) / (2 * MURK_M) - m.gz) * k;
    m.max += (Math.max(c, e, w, s, n) - m.max) * k;
    m.shade += (0.7 + 0.3 * Math.exp(-up[0] * 0.12) - m.shade) * k;
    // Sunlight that finds its way to the viewer, under or past the cloud.
    const dir = this.sunDir;
    let sun = 0;
    if (dir.y > -0.06) {
      const path = this.lw.medium([x / 1000, high, z / 1000], [x / 1000 + dir.x * 40, high + Math.max(0.02, dir.y) * 40, z / 1000 + dir.z * 40]);
      sun = Math.exp(-0.9 * path[0] - 0.12 * path[1]) * smooth(-0.05, 0.06, dir.y);
    }
    m.sun += (sun - m.sun) * k;
  }

  /** Which ear something to the east / south is heard in: -1 left .. 1 right. */
  private sidePan(x: number, z: number): number {
    const d = Math.hypot(x, z);
    // Close by it is all around.
    return d < 1e-3 ? 0 : ((x * this.camRight.x + z * this.camRight.z) / d) * 0.8;
  }

  /** 0..1 roar of rain falling close by but not on the viewer: grows as a shaft walks toward them. */
  private rainRoar(x: number, z: number): number {
    const now = performance.now();
    if (now - this.roarMs > 500) {
      this.roarMs = now;
      const r = this.lw.nearestRain(x, z, 0.16);
      this.roar = r ? 1 - smooth(300, 6000, r.dist) : 0;
      if (r) this.roarDeg = r.deg;
    }
    return this.roar * (1 - 0.7 * clamp01(this.wx.vis * 2));
  }

  /** Draws the near-field drops and stones over the finished picture. */
  private drawNearField(dt: number): void {
    const cam = this.camera.position;
    const agl = Math.max(0, cam.y - this.surfaceYAt(cam.x, cam.z));
    const wind = this.precipWind();
    // Sun and flash light on the particles.
    const sy = this.sunDir.y;
    // By night the eye has got used to the dark, and rain still shows a little against the black.
    const amb = (0.17 + 0.63 * smooth(-0.14, 0.32, sy)) * 0.62;
    // A close strike lights up the drops and the whole white-out; a far one only glimmers through.
    let flash = 0;
    if (this.lightningOn) {
      for (let i = 0; i < FLASH_SLOTS; i++) flash = Math.max(flash, this.flashFI[i] / (1 + (this.flashFar[i] / 8000) ** 2));
      flash = Math.max(flash, this.crowdNear);
    }
    flash = Math.min(1, flash);
    const near = flash * 0.42;
    const c = this.flashColour();
    const lum: [number, number, number] = [
      amb * 1.0 + flash * 0.8 * c[0],
      amb * 1.03 + flash * 0.8 * c[1],
      amb * 1.1 + flash * 0.8 * c[2],
    ];
    const prevX = this.fxPrevX;
    const prevZ = this.fxPrevZ;
    const mx = Number.isFinite(prevX) ? cam.x - prevX : 0;
    const mz = Number.isFinite(prevZ) ? cam.z - prevZ : 0;
    this.fxPrevX = cam.x;
    this.fxPrevZ = cam.z;
    // Fades out while flying fast: the streaks only make sense at walking speed.
    const opacity = 1 - smooth(14, 55, this.camSpeed);
    const on = this.fxOn && this.cloudsOn && (this.precip.rain || this.precip.hail || this.precip.snow);
    this.fxShown = on && opacity > 0.01 && (this.wx.rr > 0.006 || this.wx.snow > 0.01);
    const doHail = (Dcm: number, vin: number, ox: number, oz: number) => {
      if (!this.audio.on) return;
      const r = this.camRight;
      const f = this.camFwd;
      this.audio.hail(Dcm, vin, ox * r.x + oz * r.z, ox * f.x + oz * f.z);
    };
    const fdt = this.rainFallMps > 0 ? dt : 0;
    const M = this.murkNow;
    const P = this.precip;
    // Under treetops there is less rain in the air.
    const wood = this.land && this.plants?.visible ? this.land : null;
    const shelter = wood ? wood.woodAt(cam.x, cam.z) * (1 - smooth(9, 18, agl)) : 0;
    const thick = P.density * (1 - 0.45 * shelter);
    const windX = Math.max(-120, Math.min(120, wind.x));
    const windZ = Math.max(-120, Math.min(120, wind.z));
    const tanY = Math.tan((this.camera.fov * Math.PI) / 360);
    const aspect = this.outVec.x / Math.max(1, this.outVec.y);
    const hard = Math.max(surplus.rain(this.wx.rainAll), surplus.hail(this.wx.hailAll) * this.wx.hs);
    // Light bounces about between the drops, so thick rain glows paler than the ground under it. The most
    // violent rain shuts out the daylight again; snow stays bright.
    const flaky = this.wx.snow / Math.max(0.02, this.wx.snow + this.wx.vis);
    const veilLum = M.shade * (1.2 + 0.3 * flaky + 0.4 * smooth(0.004, 0.03, M.ext) - (0.4 - 0.6 * flaky) * smooth(0.03, 0.25, M.ext));
    if (on && (this.fxShown || M.max > 1e-5)) {
      this.tones.read(this.renderer, this.bloom.picture, this.camRight, this.camUp, this.camFwd, tanY * aspect, tanY);
      const t = this.tones.uniforms;
      t.uLum.value.set(lum[0], lum[1], lum[2]);
      t.uVeil.value.set(amb * veilLum + near * 0.84, amb * 1.015 * veilLum + near * 0.92, amb * 1.04 * veilLum + near * 1.12);
      t.uMurk.value = (1 - Math.exp(-45 * M.ext * thick)) * Math.min(1, P.opacity);
      t.uIce.value = P.hail ? this.wx.hs * this.wx.prox * smooth(0.1, 1.2, this.wx.hailAll) : 0;
      t.uSunD.value.copy(this.sunDir);
      t.uDusk.value.set(1.1, 0.935, 1.065, Math.exp(-(((sy - 0.01) * 5) ** 2)) * smooth(-0.2, -0.08, sy));
      // Low sun is orange, high sun nearly white.
      const low = 1 - smooth(0.02, 0.42, sy);
      t.uSunL.value.set(1, 0.95 - 0.42 * low, 0.88 - 0.68 * low).multiplyScalar(0.62 * M.sun);
    }
    this.curtains.step(fdt, windX, windZ, mx, mz, sinkSpeed(flaky), on && this.wx.rainAll > 0);
    // Slope of the ground round the viewer, for what lies and blows along it.
    const here = this.surfaceYAt(cam.x, cam.z);
    const rise = this.land ? (dx: number, dz: number) => this.surfaceYAt(cam.x + dx, cam.z + dz) - here : null;
    this.veil.render(this.renderer, this.presentCam, {
      dt: fdt,
      agl,
      slopeX: rise ? (rise(20, 0) - rise(-20, 0)) / 40 : 0,
      slopeZ: rise ? (rise(0, 20) - rise(0, -20)) / 40 : 0,
      right: this.camRight,
      up: this.camUp,
      fwd: this.camFwd,
      tanHalfFov: Math.tan((this.camera.fov * Math.PI) / 360),
      aspect: this.outVec.x / Math.max(1, this.outVec.y),
      windX,
      windZ,
      ext: M.ext * thick,
      gradX: M.gx * thick,
      gradZ: M.gz * thick,
      extMax: M.max * thick,
      snow: flaky,
      mist: 0.42 * (1 + 0.35 * Math.log2(hard)) * (1 - 0.9 * shelter) * smooth(0.0012, 0.012, M.ext) * (0.55 + 0.45 * smooth(6, 24, Math.hypot(windX, windZ))),
      opacity: on ? P.opacity : 0,
    });
    this.fx.render(this.renderer, this.presentCam, {
      dt: fdt,
      moveX: mx,
      moveZ: mz,
      agl,
      right: this.camRight,
      up: this.camUp,
      fwd: this.camFwd,
      tanHalfFov: Math.tan((this.camera.fov * Math.PI) / 360),
      viewH: this.outVec.y,
      viewW: this.outVec.x,
      aspect: this.outVec.x / Math.max(1, this.outVec.y),
      windX,
      windZ,
      wx: this.wx,
      density: on ? this.precip.density : 0,
      force: smooth(0.0012, 0.012, M.ext),
      rainOn: this.precip.rain,
      hailOn: this.precip.hail,
      snowOn: this.precip.snow,
      snowLying: this.snowDepthHere(),
      rainSize: this.precip.rainSize,
      streak: this.precip.streak,
      opacity: opacity * this.precip.opacity,
      ext: M.ext * thick,
      riseAt: rise,
      woodAt: wood ? (dx, dz) => wood.woodAt(cam.x + dx, cam.z + dz) : null,
      onHail: doHail,
    });
  }

  /** Numbers for the weather read-out. */
  weatherHud(): WeatherHud {
    const wind = this.windNow();
    const from = (Math.atan2(-(this.wfU ? this.locE : this.surfE), -(this.wfU ? this.locN : this.surfN)) * 180) / Math.PI;
    const th = this.audio.lastThunder;
    const twist = this.tornadoes.windAt(this.camera.position.x, this.camera.position.z);
    return {
      dbz: this.wx.dbz,
      rate: this.wx.rate,
      hailCm: this.wx.hs > 0.05 ? this.wx.hail : 0,
      windMs: wind.speed,
      windFromDeg: (from + 360) % 360,
      windE: this.wfU ? this.locE : this.surfE,
      windN: this.wfU ? this.locN : this.surfN,
      twistE: twist.e,
      twistN: twist.n,
      aglM: Math.max(0, this.camera.position.y - this.surfaceYAt(this.camera.position.x, this.camera.position.z)),
      speedMs: this.camSpeed,
      particles: this.fxShown,
      vis: this.wx.vis,
      snow: this.wx.snow,
      snowCm: this.snowDepthHere() * 100,
      nearRain: this.wx.vis < 0.03 && this.wx.snow < 0.04 ? this.nearRainNow() : null,
      thunder: th && this.thunderAtMs ? { ...th, age: (performance.now() - this.thunderAtMs) / 1000 } : null,
    };
  }

  private nearRainNow(): { km: number; deg: number } | null {
    const c = this.camera.position;
    const r = this.lw.nearestRain(c.x, c.z);
    return r ? { km: r.dist / 1000, deg: r.deg } : null;
  }

  /** Where the strongest rain on the ground is, as normalised map position, or null when it is dry. */
  rainCoreNormalised(): { xn: number; yn: number } | null {
    const c = this.lw.findCore();
    if (!c) return null;
    return { xn: c[0] / this.spanX + 0.5, yn: -c[1] / this.spanZ + 0.5 };
  }

  clearLightning(): void {
    this.liveBolts.length = 0;
    this.chainDue.length = 0;
    this.uploadFlashes();
  }

  tickLightning(dt: number): void {
    this.boltOpen = Math.min(60, Math.max(0, dt * 1000));
    if (dt > 0) {
      for (const bolt of this.liveBolts) bolt.age += dt;
      this.liveBolts = this.liveBolts.filter((bolt) => bolt.age < bolt.life);
      if (this.chainDue.length) {
        const due: FlashHit[] = [];
        this.chainDue = this.chainDue.filter((c) => {
          c.left -= dt;
          if (c.left > 0) return true;
          due.push(c.hit);
          return false;
        });
        for (const hit of due) this.addLightning(hit);
      }
    }
  }

  addLightning(hit: FlashHit): boolean {
    if (!this.lightningOn) return false;

    const seat = hit.seated ? hit : this.seatInCloud(hit);
    if (!seat) return false;
    hit = seat;
    const kind = hit.kind;
    const isCg = isCgKind(kind);
    const polarity = hit.polarity ?? (kind === "negcg" || kind === "bead" || kind === "ribbon" ? -1 : 1);
    let seed = Math.random() * 20;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed >>> 0) / 0xffffffff;
    };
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
      extent / 1000,
      hit.strokes,
    );
    // The Bolt duration setting stretches the whole course, or it would only cut the end off.
    const quick = (hit.flicker ? FLICKER_QUICK : 1) * this.boltLifeScale;
    if (quick !== 1) {
      c.leader *= quick;
      c.end *= quick;
      for (const s of c.strokes) {
        s.at *= quick;
        s.ccLength *= quick;
        if (s.rise) s.rise *= quick;
        if (s.dart) s.dart *= quick;
      }
    }
    // A crawler that runs on sets off its further stretches; all of it flashes once more when it is complete.
    const hold = kind === "spider" && !hit.seated && (hit.chain ?? 1) > 1 ? this.chainOn(hit, seat.high === true, hit.chain!) : hit.hold ?? 0;
    if (hold > 0) {
      const at = c.leader + hold * 1000;
      // Until then pulses keep running back along it, each of them gone again at once: it must never just hang there.
      for (let t = c.end - 250 + 200 * Math.random(); t < at - 120; t += 130 + 330 * Math.random()) {
        c.strokes.push({ at: t, peak: 0.2 + 0.19 * Math.random(), cc: 0, ccLength: 0, path: 0, rise: 30 + 30 * Math.random() });
      }
      c.strokes.push({ at, peak: 0.75, cc: 0, ccLength: 0, path: 0, rise: 50 });
      c.strokes.sort((a, b) => a.at - b.at);
      c.end = Math.max(c.end, at + 330);
    }
    const force = Math.max(0, hit.strength ?? drawStrength(ORDINARY_STORM, kind));
    const power = Math.max(1, force);
    if (kind === "bead") c.end += 180 + rng() * 160;
    if (kind === "sprite") c.end += 220 + rng() * 280;
    const life = Math.max(0.12, c.end / 1000);
    const bright = (0.75 + 0.8 * Math.min(1, force)) * this.boltBrightScale * power * (kind === "sprite" ? 0.5 : 1);

    const high = seat.high === true && kind === "spider";
    this.liveBolts.push({
      high,
      power,
      force,
      outY: isCg && hit.hidden ? hit.via?.[0][1] : undefined,
      inside: hit.inside,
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
      tree: genBoltTree({
        kind,
        from: [hit.x, hit.y, hit.z],
        to: [endX, endY, endZ],
        via: hit.via,
        hidden: hit.hidden,
        strength: Math.min(1, force),
        seed: Math.random(),
        widthScale: this.boltWidthScale * this.boltThick * (0.68 + 0.5 * Math.min(1, force)) * Math.sqrt(power),
        forked: c.strokes.some((k) => k.path === 1),
        cg: isCg,
        ground: (x, z) => this.surfaceYAt(x, z),
      }),
    });
    if (high) this.hugAnvil(this.liveBolts[this.liveBolts.length - 1].tree, hit.y, endY, hit.x, hit.z, endX, endZ);
    this.fireThunder(this.liveBolts[this.liveBolts.length - 1]);
    return true;
  }

  /**
   * Plans the further stretches of a crawler chain, from the end of the first one on across the storm,
   * now and then splitting in two, and returns the seconds until the last of them sets off.
   */
  private chainOn(first: FlashHit, high: boolean, links: number): number {
    const ex = first.endX ?? first.x;
    const ez = first.endZ ?? first.z;
    const onward = Math.atan2(ez - first.z, ex - first.x);
    // Every point the chain has reached. Anvils are small and ragged: where one way ends at their edge, it
    // breaks out again from another point.
    const reached = [
      { x: first.x, z: first.z, heading: onward + Math.PI, at: 0 },
      { x: ex, z: ez, heading: onward, at: 0 },
    ];
    const tips = [reached[1]];
    // Quicker from stretch to stretch the longer the chain, so that a very long one still runs in a few seconds.
    const step = 0.04 + 0.16 * Math.min(1, 14 / links);
    const plan: { x: number; z: number; ex: number; ez: number; at: number }[] = [];
    let total = 0;
    for (let stuck = 0; plan.length < links - 1 && stuck < 8; ) {
      if (!tips.length) tips.push({ ...reached[Math.floor(Math.random() * reached.length)], heading: 2 * Math.PI * Math.random() });
      const fork = Math.random() < 0.22;
      const from = fork ? Math.floor(Math.random() * tips.length) : tips.length - 1;
      const tip = tips[from];
      const heading = fork ? tip.heading + (Math.random() < 0.5 ? -1 : 1) * (0.8 + 0.8 * Math.random()) : tip.heading;
      const hop = this.crawlHop(tip.x, tip.z, heading, high);
      if (!hop) {
        tips.splice(from, 1);
        stuck++;
        continue;
      }
      stuck = 0;
      const at = tip.at + step * (0.7 + 0.6 * Math.random());
      plan.push({ x: tip.x, z: tip.z, ex: hop.x, ez: hop.z, at });
      if (!fork) tips.splice(from, 1);
      const node = { x: hop.x, z: hop.z, heading: hop.heading, at };
      tips.push(node);
      reached.push(node);
      total = Math.max(total, at);
    }
    for (const link of plan) {
      this.chainDue.push({
        left: link.at,
        hit: {
          i: first.i + Math.round((link.x - first.x) / this.gridDx),
          j: first.j - Math.round((link.z - first.z) / this.gridDy),
          kind: "spider",
          polarity: 1,
          x: link.x,
          y: this.crawlY(link.x, link.z, high),
          z: link.z,
          endX: link.ex,
          endY: this.crawlY(link.ex, link.ez, high),
          endZ: link.ez,
          strength: first.strength,
          seated: true,
          high,
          hold: total - link.at,
        },
      });
    }
    return total;
  }

  /** Whether a crawler can run at x, z: under a storm anvil when `high`, else under any cloud. */
  private crawlFits(x: number, z: number, high: boolean): boolean {
    if (high) return this.anvilUnder(x, z) >= 0 && this.anvilRoom(x, z) >= CRAWL_EDGE;
    const m = this.cloudColumns();
    if (!m) return false;
    const i = Math.floor((x / this.spanX + 0.5) * m.nx);
    const l = Math.floor((z / this.spanZ + 0.5) * m.nz);
    return i >= 0 && l >= 0 && i < m.nx && l < m.nz && m.base[l * m.nx + i] >= 0;
  }

  private crawlY(x: number, z: number, high: boolean): number {
    if (high) return this.groundY + Math.max(0, this.anvilUnder(x, z)) - CRAWL_DROP;
    const m = this.cloudColumns();
    if (!m) return this.groundY + 1000;
    const i = Math.max(0, Math.min(m.nx - 1, Math.floor((x / this.spanX + 0.5) * m.nx)));
    const l = Math.max(0, Math.min(m.nz - 1, Math.floor((z / this.spanZ + 0.5) * m.nz)));
    return this.groundY + Math.max(0, m.base[l * m.nx + i]) + 60;
  }

  /** The next stretch of a chain: onward if the cloud allows. The longer it finds no way, the more it turns and the shorter it jumps. */
  private crawlHop(x: number, z: number, heading: number, high: boolean): { x: number; z: number; heading: number } | null {
    for (let t = 0; t < 24; t++) {
      const h = heading + (Math.random() - 0.5) * (0.9 + 0.25 * t);
      const far = (3500 + 6000 * Math.random()) * Math.max(0.2, 1 - t / 20);
      const ex = x + Math.cos(h) * far;
      const ez = z + Math.sin(h) * far;
      if (!this.crawlFits(ex, ez, high)) continue;
      let ok = 0;
      for (let k = 1; k <= 6; k++) if (this.crawlFits(x + ((ex - x) * k) / 6, z + ((ez - z) * k) / 6, high)) ok++;
      if (ok >= 5) return { x: ex, z: ez, heading: h };
    }
    return null;
  }

  /** Lowest and highest thick cloud of every column in the pack on screen, metres over the ground. */
  private cloudColumns(): CloudColumns | null {
    const vol = this.volumeData;
    if (!vol || this.volumeClear) return null;
    if (!this.columns) {
      this.columns = this.newColumns();
      this.columns.measure(vol, 0, this.volNy);
    }
    return this.columns;
  }

  private newColumns(): CloudColumns {
    // Thinner than this is worn away by the detail noise and does not show as cloud.
    const thick = 125 / this.presentMat.uniforms.uFieldGain.value;
    const size = { nx: this.volNx, nUp: this.volNz, nz: this.volNy };
    return new CloudColumns(size, this.spanY / Math.max(1, this.volNz), thick, this.freezeUnits() < 1.5);
  }

  /**
   * The anvils of real thunderstorms: high cloud hanging out over clear or thinner air that joins on
   * to a deep tower. A sheet of high cloud with no storm under or beside it does not count.
   */
  private stormAnvils(): Anvils | null {
    const vol = this.volumeData;
    if (!vol || this.volumeClear) return null;
    if (!this.anvils) {
      const layers = this.newLayers();
      layers.measure(vol, this.edgeData, 0, this.volNy);
      this.anvils = this.findAnvils(layers);
    }
    return this.anvils;
  }

  private newLayers(): TopLayers {
    const u = this.presentMat.uniforms;
    const dy = this.spanY / Math.max(1, this.volNz);
    // Optical depth of one layer at full density, as the picture draws it (SC in the shader).
    const full = (4.5 * u.uDens.value * dy) / Math.max(1, this.unit);
    const size = { nx: this.volNx, nUp: this.volNz, nz: this.volNy };
    return new TopLayers(size, dy, 80 / u.uFieldGain.value, u.uFieldGain.value / 255, full, u.uCirrus.value);
  }

  private findAnvils(layers: TopLayers): Anvils {
    const nx = this.volNx;
    const nz = this.volNy;
    const dy = this.spanY / Math.max(1, this.volNz);
    const under = new Float32Array(nx * nz).fill(-1);
    const top = new Float32Array(nx * nz);
    const queue: number[] = [];
    const joined = new Uint8Array(nx * nz);
    const room = new Float32Array(nx * nz);
    for (let c = 0; c < nx * nz; c++) {
      const hi = layers.hi[c];
      const lo = layers.lo[c];
      if (hi < 0 || (hi + 1) * dy < ANVIL_TOP) continue;
      room[c] = layers.hides[c] >= SKY_HIDDEN ? 1e6 : 0;
      if (lo * dy >= ANVIL_UNDER) {
        if ((hi + 1 - lo) * dy < 400) continue;
        // The thin veil that trails below is hardly seen, so the underside is where the cloud thickens.
        under[c] = (layers.base[c] < 0 ? lo : layers.base[c]) * dy;
        top[c] = (hi + 1) * dy;
      } else if ((hi + 1 - lo) * dy >= 5000) {
        joined[c] = 1;
        queue.push(c);
      }
    }
    // Outward from the towers through touching high cloud.
    const cells: number[] = [];
    for (let q = 0; q < queue.length; q++) {
      const c = queue[q];
      const i = c % nx;
      const l = (c - i) / nx;
      for (const [di, dl] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di;
        const nl = l + dl;
        if (ni < 0 || nl < 0 || ni >= nx || nl >= nz) continue;
        const n = nl * nx + ni;
        if (joined[n] || under[n] < 0) continue;
        joined[n] = 1;
        if (room[n] > 0) cells.push(n);
        queue.push(n);
      }
    }
    for (let c = 0; c < under.length; c++) if (!joined[c]) { under[c] = -1; room[c] = 0; }
    // Distance from every column to the nearest one the sky shows through, passed on from neighbour to neighbour.
    const cw = this.spanX / nx;
    const cd = this.spanZ / nz;
    const step = [[1, 0, cw], [0, 1, cd], [1, 1, Math.hypot(cw, cd)], [-1, 1, Math.hypot(cw, cd)]];
    for (const way of [-1, 1]) {
      for (let k = 0; k < nx * nz; k++) {
        const c = way < 0 ? k : nx * nz - 1 - k;
        const i = c % nx;
        const l = (c - i) / nx;
        for (const [di, dl, far] of step) {
          const p = i + way * di;
          const q = l + way * dl;
          const from = p < 0 || q < 0 || p >= nx || q >= nz ? 0 : room[q * nx + p];
          room[c] = Math.min(room[c], from + far);
        }
      }
    }
    const half = 0.5 * Math.min(cw, cd);
    for (let c = 0; c < room.length; c++) room[c] = Math.max(0, room[c] - half);
    // Where the underside climbs from one column to the next, the higher one counts: a channel then dips into
    // the cloud there instead of hanging under it.
    const low = under.slice();
    for (let l = 0; l < nz; l++) {
      for (let i = 0; i < nx; i++) {
        const c = l * nx + i;
        if (low[c] < 0) continue;
        for (let q = Math.max(l - 1, 0); q <= Math.min(l + 1, nz - 1); q++) {
          for (let p = Math.max(i - 1, 0); p <= Math.min(i + 1, nx - 1); p++) under[c] = Math.max(under[c], low[q * nx + p]);
        }
      }
    }
    return { under, top, cells: cells.filter((c) => room[c] >= CRAWL_EDGE), room, nx, nz };
  }

  /** Underside of the storm anvil over x, z, m over the ground, smoothed between columns; -1 where there is none. */
  private anvilUnder(x: number, z: number): number {
    const m = this.stormAnvils();
    if (!m) return -1;
    const fx = (x / this.spanX + 0.5) * m.nx - 0.5;
    const fz = (z / this.spanZ + 0.5) * m.nz - 0.5;
    const i0 = Math.floor(fx);
    const l0 = Math.floor(fz);
    let sum = 0;
    let share = 0;
    for (let k = 0; k < 4; k++) {
      const i = i0 + (k & 1);
      const l = l0 + (k >> 1);
      if (i < 0 || l < 0 || i >= m.nx || l >= m.nz) continue;
      const u = m.under[l * m.nx + i];
      if (u < 0) continue;
      const w = (k & 1 ? fx - i0 : 1 - fx + i0) * (k >> 1 ? fz - l0 : 1 - fz + l0);
      sum += u * w;
      share += w;
    }
    return share > 0.3 ? sum / share : -1;
  }

  /** A stretch of storm anvil for a crawler to run along, near x, z: start and end, or null when no storm has one. */
  private anvilRun(x: number, z: number): { x: number; z: number; ex: number; ez: number } | null {
    const m = this.stormAnvils();
    if (!m || m.cells.length < 4) return null;
    const cw = this.spanX / m.nx;
    const cd = this.spanZ / m.nz;
    const place = (c: number): [number, number] => {
      const i = c % m.nx;
      return [
        ((i + 0.2 + 0.6 * Math.random()) / m.nx - 0.5) * this.spanX,
        (((c - i) / m.nx + 0.2 + 0.6 * Math.random()) / m.nz - 0.5) * this.spanZ,
      ];
    };
    // From the storm that flashed: its nearest stretch of anvil, and any other within a few km of that.
    let near = Infinity;
    const away = m.cells.map((c) => {
      const i = c % m.nx;
      const d = Math.hypot(((i + 0.5) / m.nx - 0.5) * this.spanX - x, (((c - i) / m.nx + 0.5) / m.nz - 0.5) * this.spanZ - z);
      near = Math.min(near, d);
      return d;
    });
    const starts = m.cells.filter((_, k) => away[k] <= near + 6000);
    let best: { x: number; z: number; ex: number; ez: number } | null = null;
    let score = 0;
    for (let t = 0; t < 40; t++) {
      const [ax, az] = place(starts[Math.floor(Math.random() * starts.length)]);
      const [bx, bz] = place(m.cells[Math.floor(Math.random() * m.cells.length)]);
      const d = Math.hypot(bx - ax, bz - az);
      if (d < 1.5 * Math.min(cw, cd)) continue;
      // Long runs are cut short, and the whole way has to lie under the anvil.
      const f = Math.min(1, (9000 + 9000 * Math.random()) / d);
      const ex = ax + (bx - ax) * f;
      const ez = az + (bz - az) * f;
      let ok = 0;
      for (let k = 1; k <= 10; k++) {
        const x = ax + ((ex - ax) * k) / 10;
        const z = az + ((ez - az) * k) / 10;
        if (this.anvilUnder(x, z) >= 0 && this.anvilRoom(x, z) >= CRAWL_EDGE) ok++;
      }
      if (ok < 9) continue;
      const s = d * f * (0.5 + Math.random());
      if (s > score) {
        score = s;
        best = { x: ax, z: az, ex, ez };
      }
    }
    return best;
  }

  private readonly inAnvil = (x: number, y: number, z: number): boolean => {
    const u = this.anvilUnder(x, z);
    return u >= 0 && y - this.groundY >= u - 400;
  };

  private readonly sunkInAnvil = (x: number, y: number, z: number): number => {
    const u = this.anvilUnder(x, z);
    return u >= 0 ? Math.max(0, y - this.groundY - u) : 0;
  };

  /** How far x, z lies inside the edge of storm cloud, anvil or tower, that hides the sky, m. */
  private anvilRoom(x: number, z: number): number {
    const m = this.stormAnvils();
    if (!m) return 0;
    const fx = (x / this.spanX + 0.5) * m.nx - 0.5;
    const fz = (z / this.spanZ + 0.5) * m.nz - 0.5;
    const i0 = Math.floor(fx);
    const l0 = Math.floor(fz);
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const i = i0 + (k & 1);
      const l = l0 + (k >> 1);
      if (i < 0 || l < 0 || i >= m.nx || l >= m.nz) continue;
      sum += m.room[l * m.nx + i] * (k & 1 ? fx - i0 : 1 - fx + i0) * (k >> 1 ? fz - l0 : 1 - fz + l0);
    }
    return sum;
  }

  /** Bends a crawler's channel to the underside of the anvil, which is never quite level, and lets it fade up into the cloud before the cloud ends. */
  private hugAnvil(tree: BoltTree, y0: number, y1: number, ax: number, az: number, bx: number, bz: number): void {
    const dx = bx - ax;
    const dz = bz - az;
    const l2 = Math.max(1, dx * dx + dz * dz);
    const open = (x: number, z: number): number => clamp01((this.anvilRoom(x, z) - CRAWL_EDGE) / (CRAWL_FADE - CRAWL_EDGE));
    const lift = (x: number, y: number, z: number): number => {
      const u = this.anvilUnder(x, z);
      if (u < 0) return y;
      const t = clamp01(((x - ax) * dx + (z - az) * dz) / l2);
      // What the channel wanders up and down around its straight line is kept, but small.
      const off = Math.max(-150, Math.min(60, y - (y0 + (y1 - y0) * t)));
      return this.groundY + u + ANVIL_SINK - (CRAWL_DROP + ANVIL_SINK) * open(x, z) + off;
    };
    // Branches that wander past the edge of the cloud would hang in clear air.
    const ends = [0, 0, 0, 0] as BoltTree["kindEdges"];
    let kept = 0;
    tree.segs = tree.segs.filter((s, k) => {
      const keep = this.anvilRoom(s.ax, s.az) >= CRAWL_EDGE && this.anvilRoom(s.bx, s.bz) >= CRAWL_EDGE;
      if (keep) kept++;
      for (let e = 0; e < 4; e++) if (k < tree.kindEdges[e]) ends[e] = kept;
      return keep;
    });
    tree.kindEdges = ends;
    for (const s of tree.segs) {
      s.ay = lift(s.ax, s.ay, s.az);
      s.by = lift(s.bx, s.by, s.bz);
      s.bright *= 0.03 + 0.97 * open((s.ax + s.bx) / 2, (s.az + s.bz) / 2);
    }
    tree.mid[1] = lift(tree.mid[0], tree.mid[1], tree.mid[2]);
    for (let k = 0; k < tree.lights.length; k += 4) tree.lights[k + 1] = lift(tree.lights[k], tree.lights[k + 1], tree.lights[k + 2]);
  }

  /** The nearest column to x, z with cloud at least `deep` metres thick on all sides, or null. */
  private nearestCloud(x: number, z: number, deep: number, low = false): { x: number; z: number; base: number; top: number } | null {
    const m = this.cloudColumns();
    if (!m) return null;
    const { base, top, nx, nz } = m;
    const ok = (i: number, l: number): boolean => {
      if (i < 0 || l < 0 || i >= nx || l >= nz) return false;
      const c = l * nx + i;
      return base[c] >= 0 && base[c] <= ceiling && top[c] - base[c] >= deep;
    };
    // Ground strikes leave from the storm's low base, not from under its spreading anvil.
    let ceiling = Infinity;
    if (low) {
      let floor = m.floors.get(deep);
      if (floor === undefined) {
        floor = Infinity;
        for (let c = 0; c < base.length; c++) if (base[c] >= 0 && top[c] - base[c] >= deep) floor = Math.min(floor, base[c]);
        m.floors.set(deep, floor);
      }
      ceiling = floor + 1500;
    }
    let best = Infinity;
    let bi = -1;
    let bl = -1;
    const look = (i: number, l: number): void => {
      if (!ok(i, l) || !ok(i - 1, l) || !ok(i + 1, l) || !ok(i, l - 1) || !ok(i, l + 1)) return;
      const dx = ((i + 0.5) / nx - 0.5) * this.spanX - x;
      const dz = ((l + 0.5) / nz - 0.5) * this.spanZ - z;
      const d = dx * dx + dz * dz;
      if (d < best) {
        best = d;
        bi = i;
        bl = l;
      }
    };
    // Ring by ring outwards, until no further ring can hold anything nearer.
    const ci = Math.max(0, Math.min(nx - 1, Math.floor((x / this.spanX + 0.5) * nx)));
    const cl = Math.max(0, Math.min(nz - 1, Math.floor((z / this.spanZ + 0.5) * nz)));
    const near = Math.min(this.spanX / nx, this.spanZ / nz);
    for (let r = 0; r < Math.max(nx, nz); r++) {
      if (bi >= 0 && r > 1 && ((r - 1) * near) ** 2 > best) break;
      for (let i = ci - r; i <= ci + r; i++) {
        look(i, cl - r);
        if (r > 0) look(i, cl + r);
      }
      for (let l = cl - r + 1; l < cl + r; l++) {
        look(ci - r, l);
        look(ci + r, l);
      }
    }
    if (bi < 0) return null;
    const cw = this.spanX / nx;
    const cd = this.spanZ / nz;
    const c = bl * nx + bi;
    const px = ((bi + 0.5) / nx - 0.5) * this.spanX;
    const pz = ((bl + 0.5) / nz - 0.5) * this.spanZ;
    // Stay on the asked-for spot when it is inside this column, else take its near side.
    return {
      x: Math.max(px - cw * 0.45, Math.min(px + cw * 0.45, x)),
      z: Math.max(pz - cd * 0.45, Math.min(pz + cd * 0.45, z)),
      base: base[c],
      top: top[c],
    };
  }

  /** True where the pack on screen has thick cloud. World coordinates. */
  private readonly inCloud = (x: number, y: number, z: number): boolean => {
    const m = this.cloudColumns();
    if (!m) return false;
    const i = Math.floor((x / this.spanX + 0.5) * m.nx);
    const l = Math.floor((z / this.spanZ + 0.5) * m.nz);
    if (i < 0 || l < 0 || i >= m.nx || l >= m.nz) return false;
    const c = l * m.nx + i;
    const h = y - this.groundY;
    return m.base[c] >= 0 && h >= m.base[c] - 150 && h <= m.top[c];
  };

  /** How far above the underside of the cloud a point lies, m (0 outside cloud). */
  private readonly sunkInCloud = (x: number, y: number, z: number): number => {
    const m = this.cloudColumns();
    if (!m) return 0;
    const i = Math.floor((x / this.spanX + 0.5) * m.nx);
    const l = Math.floor((z / this.spanZ + 0.5) * m.nz);
    if (i < 0 || l < 0 || i >= m.nx || l >= m.nz) return 0;
    const c = l * m.nx + i;
    const h = y - this.groundY;
    return m.base[c] >= 0 && h <= m.top[c] ? Math.max(0, h - m.base[c]) : 0;
  };

  /** The same for the channel of one flash. Above the place where it came out of the cloud it stays hidden, whatever the coarse cloud map says. */
  private sunkFor(b: LiveBolt): (x: number, y: number, z: number) => number {
    if (b.high) return this.sunkInAnvil;
    const out = b.outY;
    return out === undefined ? this.sunkInCloud : (x, y, z) => Math.max(this.sunkInCloud(x, y, z), y - out);
  }

  /**
   * Where a strike from above this column comes out of the cloud: a place under the same low base, mostly close by, now
   * and then out at the edge of the rain or under the updraft, where it stands in the clear.
   */
  private wayOut(from: { x: number; z: number; base: number }, sunk: number, open: boolean): P3 {
    const m = this.cloudColumns();
    let first: P3 | null = null;
    // In the open: where neither rain nor cloud stands before it. It may take some looking, and lie further out.
    for (let t = 0; m && t < (open ? 48 : 8); t++) {
      const an = 2 * Math.PI * Math.random();
      const r = 300 + (open ? 6500 : 3200) * Math.random() ** 1.5;
      const x = from.x + Math.cos(an) * r;
      const z = from.z + Math.sin(an) * r;
      const i = Math.floor((x / this.spanX + 0.5) * m.nx);
      const l = Math.floor((z / this.spanZ + 0.5) * m.nz);
      if (i < 0 || l < 0 || i >= m.nx || l >= m.nz) continue;
      const base = m.base[l * m.nx + i];
      if (base < 0 || base > from.base + 700 || m.top[l * m.nx + i] - base < 900) continue;
      const y = Math.max(base + 120, this.landHeight(x, z) + 300);
      if (y >= sunk + 400) continue;
      const out: P3 = [x, this.groundY + y, z];
      if (!open || this.seeThrough(x, out[1] - 250, z) > IN_THE_OPEN) return out;
      first ??= out;
    }
    return first ?? [from.x, this.groundY + Math.max(from.base + 120, this.landHeight(from.x, from.z) + 300), from.z];
  }

  /** A bolt from the blue: out through the side of the storm at height y, and down a few km beyond it. Null where no side is near. */
  private outOfTheSide(x: number, z: number, y: number): { via: P3[]; hidden: number; endX: number; endZ: number } | null {
    const m = this.cloudColumns();
    if (!m) return null;
    for (let t = 0; t < 10; t++) {
      const an = 2 * Math.PI * Math.random();
      const at = (d: number): [number, number] => [x + Math.cos(an) * d, z + Math.sin(an) * d];
      let d = 400;
      while (d < 9000 && this.inCloud(at(d)[0], y, at(d)[1])) d += 400;
      if (d >= 9000) continue;
      const on = 1800 + 2600 * Math.random();
      const [ex, ez] = at(d + on);
      if (Math.abs(ex) > this.spanX * 0.49 || Math.abs(ez) > this.spanZ * 0.49) continue;
      // All the way down in clear air, or it would be one more strike in the rain.
      let clear = true;
      for (let k = 1; clear && k <= 4; k++) {
        const [px, pz] = at(d + (on * k) / 4);
        const c = Math.floor((pz / this.spanZ + 0.5) * m.nz) * m.nx + Math.floor((px / this.spanX + 0.5) * m.nx);
        clear = m.base[c] < 0 || m.base[c] > y - this.groundY;
      }
      if (!clear) continue;
      const up = y - this.groundY;
      const [ax, az] = at(d);
      const [bx, bz] = at(d + on * 0.6);
      return { via: [[ax, y - up * 0.04, az], [bx, y - up * 0.3, bz]], hidden: 1, endX: ex, endZ: ez };
    }
    return null;
  }

  /** Lightning takes the shortest way: where the land is uneven it strikes the highest place within a few hundred metres. */
  private tallestNear(x: number, z: number): [number, number] {
    let best: [number, number] = [x, z];
    let top = this.surfaceYAt(x, z) + 12;
    for (let t = 0; t < 10; t++) {
      const an = 2 * Math.PI * Math.random();
      const r = 450 * Math.sqrt(Math.random());
      const px = Math.max(-this.spanX * 0.49, Math.min(this.spanX * 0.49, x + Math.cos(an) * r));
      const pz = Math.max(-this.spanZ * 0.49, Math.min(this.spanZ * 0.49, z + Math.sin(an) * r));
      const y = this.surfaceYAt(px, pz);
      if (y > top) {
        top = y;
        best = [px, pz];
      }
    }
    return best;
  }

  /**
   * Every flash starts inside a storm cloud. The strike's place comes from the solver, a coarser and
   * slightly newer picture than the cloud on screen, so its start is moved into the nearest deep
   * cloud that is actually drawn: up where the charge is, where the cloud hides it, and the channel
   * comes out of the underside. Null when there is no such cloud: then nothing strikes.
   */
  private seatInCloud(hit: FlashHit): FlashHit | null {
    if (hit.kind === "spider" || hit.kind === "anvil") {
      // Crawlers belong to the anvil of the storm that made them, high up; only without one do they use other cloud.
      const run = this.anvilRun(hit.x, hit.z);
      if (run) {
        const off = hit.kind === "spider" ? -CRAWL_DROP : ANVIL_SINK;
        const y = (x: number, z: number) => this.groundY + Math.max(0, this.anvilUnder(x, z)) + off;
        const out = { ...hit, x: run.x, z: run.z, y: y(run.x, run.z), high: true };
        if (hit.kind === "spider") {
          out.endX = run.ex;
          out.endZ = run.ez;
          out.endY = y(run.ex, run.ez);
        } else {
          // Out of the anvil and down to the ground a few km on.
          const d = Math.max(1, Math.hypot(run.ex - run.x, run.ez - run.z));
          const reach = Math.min(d, (out.y - this.groundY) * 0.7);
          out.endX = run.x + ((run.ex - run.x) / d) * reach;
          out.endZ = run.z + ((run.ez - run.z) / d) * reach;
          // It runs out level at first, and only then turns down.
          const over = (t: number, drop: number): P3 => [run.x + (out.endX! - run.x) * t, out.y - (out.y - this.groundY) * drop, run.z + (out.endZ! - run.z) * t];
          out.via = [over(0.4, 0.07), over(0.8, 0.34)];
        }
        return out;
      }
    }
    const cgLow = isCgKind(hit.kind) && hit.kind !== "anvil";
    const from =
      (cgLow ? this.nearestCloud(hit.x, hit.z, 1800, true) ?? this.nearestCloud(hit.x, hit.z, 900, true) : null) ??
      this.nearestCloud(hit.x, hit.z, 1800) ??
      this.nearestCloud(hit.x, hit.z, 900);
    if (!from) return null;
    const g = this.groundY;
    const depth = from.top - from.base;
    // Cloud can sit on a mountain: the flash still has to start in the air.
    const sunk = Math.max(from.base + Math.min(700, depth * 0.35), this.landHeight(from.x, from.z) + 400);
    const out = { ...hit, x: from.x, z: from.z };
    const ex = hit.endX ?? hit.x;
    const ez = hit.endZ ?? hit.z;
    if (hit.kind === "sprite") {
      out.endX = ex + from.x - hit.x;
      out.endZ = ez + from.z - hit.z;
      return out;
    }
    if (isCgKind(hit.kind)) {
      const anvil = hit.kind === "anvil";
      // The charge that makes a strike sits where it is 10 to 20 degrees below zero: 2 to 3 km above the freezing level,
      // higher for a positive one. From there it runs down inside the cloud, and comes out of the base somewhere near.
      const charge = this.lw.freezeM + (hit.kind === "poscg" ? 4000 : 1700) + 1500 * Math.random();
      out.y = g + (anvil ? Math.max(sunk, Math.min(from.top - 400, hit.y - g)) : Math.max(sunk, Math.min(from.top - 600, charge)));
      if (anvil) {
        // Down from the base, not off to one side; only an anvil bolt reaches far out.
        const most = (out.y - g) * 1.1;
        const k = Math.min(1, most / Math.max(1, Math.hypot(ex - hit.x, ez - hit.z)));
        out.endX = from.x + (ex - hit.x) * k;
        out.endZ = from.z + (ez - hit.z) * k;
        return out;
      }
      // Now and then one leaves through the side of the storm instead, and strikes far off under clear sky.
      // The stronger the strike, the likelier.
      const side = hit.kind !== "bead" && Math.random() < 0.04 + 0.08 * Math.min(1.5, hit.strength ?? 0.5) ? this.outOfTheSide(from.x, from.z, out.y) : null;
      if (side) return { ...out, ...side };
      const open = hit.open || Math.random() < OPEN_SHARE;
      const exit = this.wayOut(from, sunk, open);
      // Rain all along the base: then it may leave through the flank instead and come down just beside the storm.
      if (open && hit.kind !== "bead" && this.seeThrough(exit[0], exit[1] - 250, exit[2]) < IN_THE_OPEN && (hit.open || Math.random() < FLANK_SHARE)) {
        for (let t = 0; t < 10; t++) {
          const way = this.outOfTheSide(from.x, from.z, out.y);
          if (way && this.seeThrough(way.endX, g + 600, way.endZ) > IN_THE_OPEN) return { ...out, ...way };
        }
      }
      let an = 2 * Math.PI * Math.random();
      const off = (exit[1] - g) * (0.08 + 0.5 * Math.random());
      // And then not back into the rain either.
      for (let t = 0; open && t < 8 && this.seeThrough(exit[0] + Math.cos(an) * off, g + 150, exit[2] + Math.sin(an) * off) < IN_THE_OPEN; t++) an = 2 * Math.PI * Math.random();
      out.via = [exit];
      out.hidden = 1;
      const foot = this.tallestNear(exit[0] + Math.cos(an) * off, exit[2] + Math.sin(an) * off);
      out.endX = foot[0];
      out.endZ = foot[1];
      return out;
    }
    if (hit.kind === "ca") {
      // Leaves the cloud into clear air, but always from inside it.
      out.y = g + Math.max(sunk, Math.min(from.top - 500, hit.y - g));
      out.endX = ex + from.x - hit.x;
      out.endZ = ez + from.z - hit.z;
      out.endY = hit.endY != null ? hit.endY + out.y - hit.y : hit.endY;
      return out;
    }
    // Crawlers follow the underside, in-cloud flashes stay within: both ends belong to cloud.
    const to = this.nearestCloud(ex + from.x - hit.x, ez + from.z - hit.z, 900) ?? from;
    const crawl = hit.kind === "spider";
    const seat = (c: typeof from, y: number): number =>
      g + (crawl ? c.base + 60 : Math.max(c.base + 250, Math.min(c.top - 400, y - g)));
    if (hit.flicker) {
      // In the top of the tower, where the updraft sweeps up small pockets of charge close together.
      out.y = g + Math.max(from.base + 250, from.top - 500 - 1500 * Math.random());
      out.endX = to.x;
      out.endZ = to.z;
      out.endY = g + Math.max(to.base + 250, to.top - 500 - 1200 * Math.random());
      return out;
    }
    out.y = seat(from, hit.y);
    out.endX = to.x;
    out.endZ = to.z;
    out.endY = seat(to, hit.endY ?? hit.y);
    return out;
  }

  /**
   * Hands the bolt to the sound engine: every segment of the real channel, where
   * it is, how high, and when it fired. The engine works out how long the sound
   * takes to arrive and what the cloud, rain and distance do to it.
   */
  private fireThunder(b: LiveBolt | undefined): void {
    if (!b || !this.audio.on) return;
    const nowMs = performance.now();
    // Very fast simulation speeds fire bolts faster than they can be heard; keep the loudest spacing.
    if (nowMs - this.lastThunderMs < 160) return;
    this.lastThunderMs = nowMs;

    const g = this.groundY;
    const km = (x: number, y: number, z: number): V3 => [x / 1000, Math.max(0, y - g) / 1000, z / 1000];
    const span = Math.hypot(b.endX - b.x, b.endZ - b.z);
    const rise = Math.abs(b.endY - b.y);
    let type: ThunderType;
    switch (b.kind) {
      case "negcg":
      case "bead":
        type = "CG-";
        break;
      case "poscg":
      case "anvil":
        type = "CG+";
        break;
      case "ribbon":
        type = "MCG";
        break;
      case "ca":
        type = "CA";
        break;
      case "spider":
        type = "CRAWL";
        break;
      case "sprite":
        type = "SHEET";
        break;
      default:
        type = span > 4000 && span > rise * 3 ? "CC" : "IC";
    }
    const ground = type === "CG-" || type === "CG+" || type === "MCG";
    const tree = b.tree;
    const [e0, e1, e2, e3] = tree.kindEdges;
    const leader = Math.max(0.05, b.course.leader / 1000);
    const o = tree.segs.length ? tree.segs[0] : null;
    const ox = o ? o.ax : b.x;
    const oy = o ? o.ay : b.y;
    const oz = o ? o.az : b.z;
    const segs: number[][] = [];
    for (let i = 0; i < tree.segs.length; i++) {
      const q = tree.segs[i];
      const kind = i < e0 ? 0 : i < e1 ? 1 : i < e2 ? 3 : i < e3 ? 4 : 0;
      const a = km(q.ax, q.ay, q.az);
      const c = km(q.bx, q.by, q.bz);
      // A ground strike sounds all at once, a spreading flash as it reaches each place.
      const birth = ground ? 0 : Math.min(1, q.born) * leader;
      segs.push([a[0], a[1], a[2], q.bright, c[0], c[1], c[2], q.width, birth, kind, (i * 7919) % 1000]);
    }
    const ev: ThunderEvent = {
      type,
      // Even a weak strike cracks loudly.
      s: Math.min(1, 0.6 + 0.5 * tree.strength),
      mid: km(tree.mid[0], tree.mid[1], tree.mid[2]),
      A: km(ox, oy, oz),
      segs,
      // The faint pulses along a waiting crawler are not heard.
      strokes: b.course.strokes.filter((k) => k.peak >= 0.4).map((k): [number, number] => [k.at / 1000, k.peak]),
    };
    const cam = this.camera.position;
    this.camera.updateMatrixWorld(true);
    this.camFwd.setFromMatrixColumn(this.camera.matrixWorld, 2).normalize().negate();
    this.audio.thunder(ev, {
      pos: [cam.x / 1000, Math.max(0, cam.y - g) / 1000, cam.z / 1000],
      // Angle of the viewing direction in the pan formula's frame (right = positive pan).
      yaw: Math.atan2(-this.camFwd.x, -this.camFwd.z),
    });
  }

  /**
   * A test flash of one kind at the storm: at the near edge of the heaviest rain (where the channel
   * is in the clear), or a few km ahead when it is dry. False when there is no storm cloud to strike from. Strength 0..1, or left out for a random one.
   */
  strikeNow(kind: LightningKind | "random" | "chain", strength?: number, near?: { xn: number; yn: number }, stormPower = ORDINARY_STORM): boolean {
    const kinds: LightningKind[] = ["negcg", "poscg", "ic", "ca", "spider", "anvil", "ribbon", "bead", "sprite"];
    const k = kind === "random" ? kinds[Math.floor(Math.random() * kinds.length)] : kind === "chain" ? "spider" : kind;
    const core = near ? null : this.lw.findCore();
    const cam = this.camera.position;
    this.camera.updateMatrixWorld(true);
    this.camFwd.setFromMatrixColumn(this.camera.matrixWorld, 2).normalize().negate();
    let cx: number;
    let cz: number;
    if (near) {
      cx = (near.xn - 0.5) * this.spanX;
      cz = -(near.yn - 0.5) * this.spanZ;
    } else if (core) {
      // The near edge of the rain, on the side facing the viewer, where the channel is not hidden behind the shaft.
      const dx = cam.x - core[0];
      const dz = cam.z - core[1];
      const dist = Math.hypot(dx, dz);
      let reach = 0;
      if (dist > 1) {
        for (let d = 0; d < dist - 800; d += 250) {
          const w = this.lw.sample(core[0] + (dx / dist) * d, core[1] + (dz / dist) * d);
          if (w.rr > 0.08) reach = d;
        }
      }
      const ux = dist > 1 ? dx / dist : 0;
      const uz = dist > 1 ? dz / dist : 1;
      cx = core[0] + ux * reach + (Math.random() * 2 - 1) * 500 - uz * (Math.random() * 2 - 1) * 900;
      cz = core[1] + uz * reach + (Math.random() * 2 - 1) * 500 + ux * (Math.random() * 2 - 1) * 900;
    } else {
      cx = cam.x + this.camFwd.x * 4000 + (Math.random() * 2 - 1) * 1500;
      cz = cam.z + this.camFwd.z * 4000 + (Math.random() * 2 - 1) * 1500;
    }
    const base = this.groundY + Math.max(400, this.baseShown * this.unit);
    const top = this.groundY + Math.min(this.spanY * 0.85, 11000);
    const at = (x: number, z: number) => ({
      x: Math.max(-this.spanX * 0.48, Math.min(this.spanX * 0.48, x)),
      z: Math.max(-this.spanZ * 0.48, Math.min(this.spanZ * 0.48, z)),
    });
    const a = at(cx, cz);
    const ang = Math.random() * Math.PI * 2;
    const run = (d: number) => at(a.x + Math.cos(ang) * d, a.z + Math.sin(ang) * d);
    let hit: FlashHit;
    if (k === "negcg" || k === "poscg" || k === "bead" || k === "ribbon") {
      const e = run(500 + Math.random() * 900);
      hit = { i: 0, j: 0, kind: k, x: a.x, y: base + Math.random() * 500, z: a.z, endX: e.x, endZ: e.z, endY: this.groundY };
    } else if (k === "anvil") {
      const e = run(2500 + Math.random() * 2500);
      hit = { i: 0, j: 0, kind: k, x: a.x, y: top - Math.random() * 1500, z: a.z, endX: e.x, endZ: e.z, endY: this.groundY };
    } else if (k === "spider") {
      const e = run(5000 + Math.random() * 7000);
      const y = top - Math.random() * 1200;
      hit = { i: 0, j: 0, kind: k, x: a.x, y, z: a.z, endX: e.x, endY: y + 200, endZ: e.z };
    } else if (k === "sprite") {
      const y = this.groundY + this.spanY * 0.8;
      hit = { i: 0, j: 0, kind: k, x: a.x, y, z: a.z };
    } else {
      // Intra-cloud and cloud-to-air: inside the tower, running sideways and up.
      const e = run(2500 + Math.random() * 3500);
      const y0 = base + 1500 + Math.random() * 4000;
      hit = { i: 0, j: 0, kind: k, x: a.x, y: y0, z: a.z, endX: e.x, endY: Math.min(top, y0 + 500 + Math.random() * 2500), endZ: e.z };
    }
    hit.strength = strength ?? drawStrength(stormPower, k);
    hit.strokes = 0.65 + 0.4 * stormPower;
    hit.open = true;
    if (kind === "chain") hit.chain = 8 + Math.floor(Math.random() * 9);
    return this.addLightning(hit);
  }

  lightningMarks(): { i: number; j: number; alpha: number; kind: LightningKind }[] {
    return this.liveBolts.map((b) => {
      const pulse = this.glowOf(b).main * b.brightness;
      return {
        i: b.i,
        j: b.j,
        alpha: Math.min(1, pulse),
        kind: b.kind,
      };
    });
  }

  /** Colour of a channel before any air: by how strong it is, give or take a little. */
  private boltColour(b: LiveBolt): Rgb {
    if (b.kind === "sprite") return [1, 0.1, 0.16];
    return (b.tint ??= strikeColour(b.force * (1 + 0.12 * Math.sin(b.seed * 12.9898))));
  }

  private get hazeNow(): number {
    return this.presentMat.uniforms.uHaze.value as number;
  }

  /** Colour of the cloud a flash lights up, as the eye sees it from where it is: paler than the channel, and warmer the further off. */
  private cloudColour(b: LiveBolt, far: number): Rgb {
    const c = this.boltColour(b);
    const grey = 0.3 * c[0] + 0.4 * c[1] + 0.3 * c[2];
    const air = throughAir(far, this.camera.position.y - this.groundY, (b.y + b.endY) / 2 - this.groundY, this.hazeNow);
    const out = c.map((v, i) => (grey + (v - grey) * 0.88) * air[i]) as Rgb;
    // The eye, or the camera, opens up for what is far and dim.
    const k = Math.max(1e-3, ...out) ** -0.6;
    return [out[0] * k, out[1] * k, out[2] * k];
  }

  /** How bright each part of a flash is now. */
  private glowOf(b: LiveBolt): ReturnType<typeof brightness> {
    const t = b.age * 1000;
    const br = brightness(b.course, b.isCg, t, false, this.boltOpen);
    if (b.isCg && br.reveal < 1) {
      // Little of its time goes into the part inside the cloud, which can hardly be seen. Below it, it comes down step by step.
      const out = b.tree.exit;
      // It speeds up as it nears the ground.
      const way = Math.sign(br.reveal - 0.2) * Math.abs((br.reveal - 0.2) / 0.8) ** 1.3;
      if (way < 0) br.reveal = (out * br.reveal) / 0.2;
      else {
        const step = Math.floor(way * LEADER_STEPS);
        br.reveal = Math.min(0.999, out + ((1 - out) * (step + Math.min(1, (way * LEADER_STEPS - step) * 2.5))) / LEADER_STEPS);
      }
    }
    if (b.kind === "bead" && br.reveal >= 1) {
      // The channel breaks up into beads, which go on glowing for a moment.
      const last = b.course.strokes[b.course.strokes.length - 1].at;
      if (t > last) br.main = br.old = Math.max(br.old, 0.34 * Math.exp((last - t) / 260));
    }
    return br;
  }

  /**
   * Push the strongest live bolts into the 4 shader flash slots. In a storm that flashes faster than
   * that, the others light the cloud through the slots' light points, so none of them is lost and the
   * march costs the same however many there are.
   */
  private uploadFlashes(): void {
    const ranked = this.liveBolts
      .map((b) => {
        const br = this.glowOf(b);
        // While the return stroke is still on its way up, the cloud is not fully lit yet.
        return { b, br, pulse: br.main * b.brightness, lit: br.before / Math.max(0.01, br.main) + (1 - br.before / Math.max(0.01, br.main)) * br.front };
      })
      .filter((x) => x.pulse > 0.004)
      // A bolt keeps its slot against slightly brighter ones, and channels go before mere glows.
      .map((x) => ({ ...x, rank: x.pulse * (this.slotBolts.includes(x.b) ? 1.6 : 1) * (x.b.inside ? 0.5 : 1) }))
      .sort((a, b) => b.rank - a.rank);
    // Saved up to one a slot, so a few flashes together are all drawn finely; 20 a second after that.
    const now = performance.now();
    const earned = Math.floor((now - this.fineAt) / 50);
    if (earned > 0) {
      this.fineAt = now;
      this.fineLeft = Math.min(FLASH_SLOTS, this.fineLeft + earned);
    }
    const slots: ((typeof ranked)[number] | undefined)[] = this.slotBolts.map((b) => ranked.find((x) => x.b === b && x.pulse > 0.02));
    for (const x of ranked) {
      // A bolt that has only ever been drawn simply stays so: changing over would make its channel jump.
      if (x.pulse <= 0.02 || (x.b.lite && !x.b.detail) || slots.includes(x)) continue;
      let at = slots.indexOf(undefined);
      if (at < 0) {
        for (let i = 0; i < FLASH_SLOTS; i++) if (slots[i]!.pulse < 0.35 && (at < 0 || slots[i]!.pulse < slots[at]!.pulse)) at = i;
        if (at < 0 || x.pulse < 2 * slots[at]!.pulse) continue;
      }
      if (!x.b.inside && !x.b.detail) {
        if (this.fineLeft <= 0) continue;
        this.fineLeft--;
      }
      slots[at] = x;
    }
    for (let i = 0; i < FLASH_SLOTS; i++) this.slotBolts[i] = slots[i]?.b ?? null;

    const cam = this.camera.position;
    for (let i = 0; i < FLASH_SLOTS; i++) {
      const slot = slots[i];
      if (!slot) {
        this.flashFI[i] = 0;
        this.boltShows[i] = null;
        this.flashBW[i] = 1;
        this.flashBC[i].set(1, 1, 1);
        this.flashFA[i].set(0, 0, 0);
        this.flashFB[i].set(0, 0, 0);
        for (let k = 0; k < 6; k++) this.flashLP[i * 6 + k].set(0, 0, 0, 0);
        continue;
      }
      const { b, br, pulse, lit } = slot;
      // The channel grows out from its start while the leader runs; the return stroke then lights the
      // whole main channel, while the side branches flare once and fade.
      const sideK = br.main > 1e-3 ? Math.min(1, br.branch / br.main) : 1;
      const gain = 0.55 + 0.9 * b.tree.strength;
      this.flashFI[i] = pulse * gain;
      this.flashFar[i] = Math.hypot(b.endX - cam.x, b.endZ - cam.z);
      const top = b.isCg ? b.tree.segs.find((q) => q.path !== SIDE && q.born >= b.tree.exit) : undefined;
      if (top) this.flashFA[i].set(top.ax, top.ay, top.az);
      else this.flashFA[i].set(b.x, b.y, b.z);
      this.flashFB[i].set(b.endX, b.endY, b.endZ);

      const far = Math.hypot((b.x + b.endX) / 2 - cam.x, (b.y + b.endY) / 2 - cam.y, (b.z + b.endZ) / 2 - cam.z);
      const distKm = far * 0.001;
      this.flashBC[i].set(...this.cloudColour(b, far));
      this.flashBW[i] =
        Math.min(1.3, Math.max(0.8, Math.sqrt(24 / Math.max(distKm, 0.4)))) *
        (0.9 + 0.2 * b.tree.strength) *
        Math.sqrt(b.power);

      const inside = cloudGlow(b);
      this.flashFW[i] = (b.isCg || b.kind === "sprite" ? 0.085 : b.kind === "ic" ? 0.23 : 0.14) * (0.65 + 0.7 * Math.min(1.6, b.force));
      // Every stroke brings in charge from another part of the cloud, so the glow jumps about in it.
      let stroke = 0;
      while (stroke < b.course.strokes.length && b.course.strokes[stroke].at <= b.age * 1000) stroke++;
      const jump = b.isCg ? 0.5 : 0.85;
      for (let k = 0; k < 6; k++) {
        const o = k * 4;
        const dice = Math.abs(Math.sin((b.seed + stroke * 7.31 + k * 3.77) * 12.9898));
        this.flashLP[i * 6 + k].set(
          b.tree.lights[o],
          b.tree.lights[o + 1],
          b.tree.lights[o + 2],
          b.tree.lights[o + 3] * inside * lit * (1 - jump + 1.5 * jump * dice),
        );
      }

      if (b.inside) {
        this.boltShows[i] = null;
        continue;
      }
      b.detail ??= detailBolt(b.tree, b.seed, {
        cg: b.isCg,
        flat: b.kind === "spider" || b.kind === "ic",
        ground: (x, z) => this.surfaceYAt(x, z),
        inCloud: b.high ? this.inAnvil : this.inCloud,
        sunk: this.sunkFor(b),
        blown: b.kind === "ribbon" ? [Math.cos(b.seed) * 13, Math.sin(b.seed) * 13] : undefined,
      });
      const show = (this.boltShows[i] ??= { detail: b.detail, fi: 0, reveal: 1, lit: [1, 1, 1, 1], hue: new THREE.Vector3(), cool: 0, bead: 0, width: 1, reach: 1, front: [2, 1], dart: [0, 0, 0] });
      show.detail = b.detail;
      show.fi = this.flashFI[i];
      show.reveal = br.reveal;
      const share = (v: number) => (br.main > 1e-3 ? Math.min(1, v / br.main) : 1);
      show.lit = [1, share(br.old), share(br.fork), Math.max(b.isCg ? 0.02 : 0.5, sideK)];
      show.hue.set(...this.boltColour(b));
      show.reach = b.tree.reach;
      show.bead = b.kind === "bead" && br.reveal >= 1 ? 1 - smooth(0.2, 0.5, br.main) : 0;
      // A stroke burns in wide and the channel thins as it dies, on film as in the eye.
      show.width = this.flashBW[i] * (0.62 + 0.6 * Math.min(1, br.main));
      show.cool = br.reveal < 1 ? 0 : (1 - smooth(0.12, 0.55, br.main)) * (br.dart >= 0 ? 0.4 : 1);
      // Most of the time it takes to run up goes into the part below the cloud; the branches light up after it.
      const open = 1 - b.tree.exit;
      show.front[0] = br.front >= 1 ? 2 : br.front < 0.75 ? (br.front / 0.75) * open : open + ((br.front - 0.75) / 0.25) * (1.7 - open);
      show.front[1] = Math.min(1, br.before / Math.max(0.02, br.main));
      const out = b.tree.exit;
      show.dart = br.dart < 0 ? [0, 0, 0] : [out + (1 - out) * Math.min(1, br.dart), br.trail * (1 - out), Math.min(12, 0.5 / Math.max(0.04, br.main))];
    }
    this.lightCrowd(ranked.filter((x) => !this.slotBolts.includes(x.b)));

    const u = this.presentMat.uniforms;
    // By day the picture is exposed for daylight, and a flash in the cloud hardly shows against it.
    const day = smooth(-0.12, 0.2, this.sunDir.y);
    u.uFlashCap.value = (0.8 - 0.5 * day) / Math.max(0.2, this.exposure);
    u.uFI.value = this.flashFI;
    u.uBC.value = this.flashBC;
    u.uFA.value = this.flashFA;
    u.uFB.value = this.flashFB;
    u.uLP.value = this.flashLP;
    this.presentMat.uniformsNeedUpdate = true;
    this.backMat.uniformsNeedUpdate = true;
  }

  /** Share of the light from x, y, z that comes through the cloud between it and the eye, 0..1. */
  private readonly seeThrough = (x: number, y: number, z: number): number => {
    const vol = this.volumeData;
    if (!vol || this.volumeClear) return 1;
    const cam = this.camera.position;
    const nx = this.volNx;
    const nz = this.volNy;
    const nUp = this.volNz;
    const dy = this.spanY / Math.max(1, nUp);
    const STEPS = 24;
    const step = Math.hypot(x - cam.x, y - cam.y, z - cam.z) / STEPS / Math.max(1, this.unit);
    const u = this.presentMat.uniforms;
    const gain = u.uFieldGain.value / 255;
    let tau = 0;
    // The last stretches are the cloud the channel itself is in.
    for (let k = 1; k < STEPS - 2; k++) {
      const px = cam.x + ((x - cam.x) * k) / STEPS;
      const py = cam.y + ((y - cam.y) * k) / STEPS;
      const pz = cam.z + ((z - cam.z) * k) / STEPS;
      const i = Math.floor((px / this.spanX + 0.5) * nx);
      const l = Math.floor((pz / this.spanZ + 0.5) * nz);
      const j = Math.floor((py - this.groundY) / dy);
      if (i < 0 || l < 0 || j < 0 || i >= nx || l >= nz || j >= nUp) continue;
      const o = ((l * nUp + j) * nx + i) * 4;
      const cloud = Math.min(1, Math.max(vol[o], vol[o + 1]) * gain);
      // As thick() in the shader has it: rain shows below the cloud, not in it.
      const wet = Math.min(1.4, 1.36 * Math.max(0, vol[o + 2] / 255 - 0.05) ** 1.15) * (1 - smooth(0.02, 0.3, cloud));
      tau += (cloud * 4.5 * u.uDens.value * 0.5 + wet * 2.4 * u.uRain.value * (0.6 + 0.45 * Math.exp((-1.5 * (py - this.groundY)) / this.unit))) * step;
    }
    return Math.exp(-tau);
  };

  /**
   * The flashes without a slot of their own, however many: each draws its channel with the crowd and
   * lights the cloud through the glow grid, so a storm that flashes all over shows all of it.
   */
  private lightCrowd(rest: { b: LiveBolt; br: ReturnType<typeof brightness>; pulse: number; lit: number }[]): void {
    const crowd = this.bolts.crowd;
    const cam = this.camera.position;
    const u = this.presentMat.uniforms;
    this.glowFrom.fill(0);
    this.crowdFI = 0;
    this.crowdNear = 0;
    const unit = Math.max(1, this.unit);
    const cellX = (this.boxMax.x - this.boxMin.x) / GLOW_N;
    const cellZ = (this.boxMax.z - this.boxMin.z) / GLOW_N;
    const from = this.glowFrom;
    const hue: Rgb = [0, 0, 0];
    let weight = 1e-6;
    crowd.begin();
    for (const { b, br, pulse, lit } of rest) {
      const FI = pulse * lit * (0.55 + 0.9 * b.tree.strength);
      this.crowdFI = Math.max(this.crowdFI, FI);
      const shine = this.cloudColour(b, Math.hypot((b.x + b.endX) / 2 - cam.x, (b.y + b.endY) / 2 - cam.y, (b.z + b.endZ) / 2 - cam.z));
      for (let c = 0; c < 3; c++) hue[c] += shine[c] * FI;
      weight += FI;
      this.crowdNear = Math.max(this.crowdNear, FI / (1 + (Math.hypot(b.endX - cam.x, b.endZ - cam.z) / 5000) ** 2));

      // Three of its six light points, carrying the light of all six, each shared among the four cells around it.
      const lights = b.tree.lights;
      const all = lights[3] + lights[7] + lights[11] + lights[15] + lights[19] + lights[23];
      const share = (FI * cloudGlow(b) * all) / Math.max(1e-6, lights[3] + lights[11] + lights[23]);
      for (let o = 0; o < 24; o += o === 8 ? 12 : 8) {
        const light = lights[o + 3] * share;
        const height = (lights[o + 1] - this.boxMin.y) / unit;
        const gx = Math.max(0, Math.min(GLOW_N - 1.001, (lights[o] - this.boxMin.x) / cellX - 0.5));
        const gz = Math.max(0, Math.min(GLOW_N - 1.001, (lights[o + 2] - this.boxMin.z) / cellZ - 0.5));
        const i = Math.floor(gx);
        const j = Math.floor(gz);
        for (let c = 0; c < 4; c++) {
          const k = light * (c & 1 ? gx - i : 1 - gx + i) * (c >> 1 ? gz - j : 1 - gz + j);
          const n = ((j + (c >> 1)) * GLOW_N + i + (c & 1)) * 2;
          from[n] += k;
          from[n + 1] += k * height;
        }
      }

      // A finely drawn one that has dimmed between its strokes only glows until it brightens again.
      if (b.inside || (b.detail && pulse <= 0.02)) continue;
      const colour = this.boltColour(b);
      const x = (b.x + b.endX) / 2;
      const y = (b.y + b.endY) / 2;
      const z = (b.z + b.endZ) / 2;
      const distKm = Math.hypot(x - cam.x, y - cam.y, z - cam.z) * 0.001;
      const sideK = br.main > 1e-3 ? Math.min(1, br.branch / br.main) : 1;
      crowd.show(
        b,
        () => (b.lite ??= quickBolt(b.tree, b.seed, this.sunkFor(b), this.seeThrough)),
        {
          fi: FI,
          reveal: br.reveal,
          side: Math.max(b.isCg ? 0.03 : 0.5, sideK),
          width: Math.min(1.3, Math.max(0.8, Math.sqrt(24 / Math.max(distKm, 0.4)))) * (0.9 + 0.2 * b.tree.strength) * Math.sqrt(b.power),
          hue: colour,
          cool: br.reveal < 1 ? 0 : 1 - smooth(0.12, 0.55, br.main),
        },
        cam,
      );
    }
    crowd.end();
    u.uGlowOn.value = this.crowdFI > 0 ? 1 : 0;
    (u.uGlowHue.value as THREE.Vector3).set(hue[0] / weight, hue[1] / weight, hue[2] / weight);
    this.spreadGlow(cellX, cellZ);
  }

  /** Lets each cell's light reach the cells around it, once however many flashes put light there. */
  private spreadGlow(cellX: number, cellZ: number): void {
    const glow = this.glow;
    glow.fill(0);
    if (this.crowdFI <= 0) return;
    const unit = Math.max(1, this.unit);
    const dens = this.presentMat.uniforms.uDens.value as number;
    const key = `${unit} ${cellX} ${cellZ} ${dens}`;
    if (this.glowStamp?.key !== key) {
      // Light falls off with distance as it does from the light points of the four slots.
      const rx = Math.min(GLOW_N - 1, Math.ceil((4 * unit) / cellX));
      const rz = Math.min(GLOW_N - 1, Math.ceil((4 * unit) / cellZ));
      const weight = new Float32Array((2 * rx + 1) * (2 * rz + 1));
      for (let j = -rz; j <= rz; j++) {
        for (let i = -rx; i <= rx; i++) {
          const d2 = ((i * cellX) ** 2 + (j * cellZ) ** 2) / (unit * unit);
          if (d2 >= 16) continue;
          const d = Math.sqrt(d2) * 4.5 * dens;
          weight[(j + rz) * (2 * rx + 1) + i + rx] = (1 - d2 / 16) * ((2.3 / (1 + d2 * 1.4)) * Math.exp(-d * 0.13) + (0.95 / (1 + d2 * 0.3)) * Math.exp(-d * 0.035));
        }
      }
      this.glowStamp = { key, rx, rz, weight };
    }
    const { rx, rz, weight } = this.glowStamp;
    for (let c = 0; c < GLOW_N * GLOW_N; c++) {
      const light = this.glowFrom[c * 2];
      if (light < 0.002) continue;
      const lit = this.glowFrom[c * 2 + 1];
      const ci = c % GLOW_N;
      const cj = (c - ci) / GLOW_N;
      for (let j = Math.max(0, cj - rz); j <= Math.min(GLOW_N - 1, cj + rz); j++) {
        for (let i = Math.max(0, ci - rx); i <= Math.min(GLOW_N - 1, ci + rx); i++) {
          const k = weight[(j - cj + rz) * (2 * rx + 1) + i - ci + rx];
          const n = (j * GLOW_N + i) * 2;
          glow[n] += light * k;
          glow[n + 1] += lit * k;
        }
      }
    }
    // A thousand flashes in one place look brighter than a hundred, not ten times brighter: the glow keeps
    // growing without a ceiling, but slowly enough that the cloud keeps its shape.
    for (let n = 0; n < glow.length; n += 2) {
      if (glow[n] <= GLOW_KNEE) continue;
      const k = (GLOW_KNEE * (1 + Math.log(glow[n] / GLOW_KNEE))) / glow[n];
      glow[n] *= k;
      glow[n + 1] *= k;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.fx.dispose();
    this.tones.dispose();
    this.veil.dispose();
    this.curtains.dispose();
    this.audio.dispose();
    this.ro?.disconnect();
    this.ro = null;
    this.unbindLook?.();
    this.unbindLook = null;
    this.volumeTex?.dispose();
    this.volumeTexPrev?.dispose();
    this.volumeTexSpare?.dispose();
    this.next = null;
    this.stormTex?.dispose();
    this.clearTex?.dispose();
    this.volumeTex = null;
    this.volumeTexPrev = null;
    this.dropAir();
    this.rainWrap.dispose();
    this.volumeData = null;
    this.edgeData = null;
    this.bytesSpare = null;
    this.sea.dispose();
    this.plants?.dispose();
    this.town?.dispose();
    this.grain.dispose();
    this.land?.dispose();
    this.detailTex.dispose();
    this.light.dispose();
    this.lightVol.dispose();
    this.lightVolPrev.dispose();
    this.lightVolSpare.dispose();
    this.bloom.dispose();
    this.overlays.dispose();
    this.bolts.dispose();
    this.presentMesh.geometry.dispose();
    this.presentMat.dispose();
    this.backMat.dispose();
    this.tornadoMat?.dispose();
    this.tornadoTarget.dispose();
    this.renderer.dispose();
    this.loadingNote?.remove();
    this.renderer.domElement.remove();
  }

  private syncLookUniforms(): void {
    // Map legacy tune knobs onto HTML dens/rain/exposure.
    this.dens = Math.max(0.4, Math.min(2, this.tune.gain * (this.tune.sigmaLiquid / 0.012)));
    this.rain = Math.max(0, Math.min(2, this.tune.sigmaRain / 0.0028));
    this.lightStale = this.lightPrevStale = true;
    this.lookRev++;
    this.lw.dens = this.dens;
    this.lw.rain = this.rain;
    this.presentMat.uniforms.uDens.value = this.dens;
    this.presentMat.uniforms.uRain.value = this.rain;
    this.presentMat.uniforms.uExp.value = this.exposure;
    this.presentMat.uniforms.uFieldGain.value = Math.max(
      1.4,
      Math.min(3.5, 2.4 * this.tune.gain),
    );
    this.presentMat.uniforms.uSteps.value = this.stepBudget;
    this.presentMat.uniforms.uGreen.value = this.tune.greenHue;
    const L = this.look;
    this.presentMat.uniforms.uHaze.value = L.hazeOn ? L.haze : 0;
    this.presentMat.uniforms.uWisp.value = L.wisp;
    this.presentMat.uniforms.uCirrus.value = L.cirrus;
    this.presentMat.uniforms.uRag.value = L.rag;
    this.presentMat.uniforms.uTurq.value = L.turq;
  }

  private spawnPlayer(): void {
    this.yaw = 0;
    this.pitch = -0.22;
    this.camera.position.set(0, this.surfaceYAt(0, 0) + this.eyeM, 0);
    this.camera.rotation.set(this.pitch, this.yaw, 0);
    this.camera.fov = Math.min(this.fovWide, Math.max(this.fovTight, this.fovSetting));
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
      // Keep the Field of view setting in step with the wheel.
      this.fovSetting = Math.round(this.camera.fov);
      this.onFovChange?.(this.fovSetting);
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
        case "KeyW":
        case "ArrowUp":
          this.moveKeys.forward = downKey;
          return true;
        case "KeyS":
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
      // Ctrl+S and the like belong to the browser.
      if (typingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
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
    if (k.forward) az += 1;
    if (k.back) az -= 1;
    if (k.left) ax -= 1;
    if (k.right) ax += 1;
    if (ax === 0 && az === 0) return;

    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    this.moveFwd.set(-sy, 0, -cy);
    this.moveRight.set(cy, 0, -sy);
    const len = Math.hypot(ax, az) || 1;
    const domainPace = Math.min(this.spanX, this.spanZ) * 0.005;
    const base = this.walkPace ? WALK_MPS : Math.max(this.walkSpeed, domainPace);
    const speed = base * this.moveScale * (this.moveFast ? 4.5 : 1) * dt;
    const dx = ((this.moveRight.x * ax + this.moveFwd.x * az) / len) * speed;
    const dz = ((this.moveRight.z * ax + this.moveFwd.z * az) / len) * speed;

    const halfX = this.spanX * 0.48;
    const halfZ = this.spanZ * 0.48;
    const p = this.camera.position;
    const agl = p.y - this.surfaceYAt(p.x, p.z);
    p.x = Math.min(halfX, Math.max(-halfX, p.x + dx));
    p.z = Math.min(halfZ, Math.max(-halfZ, p.z + dz));
    // Walls are solid. At flying pace a step is longer than a house, so there one only never stops inside.
    if (this.town?.active && agl < this.eyeM + 3) [p.x, p.z] = this.town.keepOut(p.x, p.z, 0.45);
    // On foot the way goes up and down the slopes; in the air it stays level and only clears the hills.
    const ground = this.surfaceYAt(p.x, p.z);
    p.y = agl < this.eyeM + 8 ? ground + Math.max(this.eyeM, agl) : Math.max(p.y, ground + this.eyeM);
  }
}
