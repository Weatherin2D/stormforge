import { Grid3D, joinFaces, nearIdx } from "./Grid3D";
import { BalancedEnvironment } from "./balancedEnvironment";
import type { SimBackend, SolverKind, HydrostaticMode } from "./SimBackend";
import {
  SimFields,
  createFields,
  initFromSounding,
  bubbleGeometry,
  spawnInitBubble,
  shiftBalancedWind,
  InitOptions,
} from "./InitFromSounding";
import { applyStir, type StirAction } from "./stir";
import { stepMicrophysics } from "./Microphysics";
import { SoundingLevel, G, TFromTheta, belowSaturation, exnerFromP, interpolateProfile, qsat } from "./thermo";
import { domainMotionFromProfile } from "./sounding";
import {
  advanceBoundaries,
  defaultBoundarySoundings,
  followEdges,
  setBoundaryMap,
  setActiveBoundarySoundings,
  vapourCeiling,
  setBoundaryFrameShift,
  type BoundarySoundingSetup,
} from "./boundarySoundings";
import {
  getActiveSynoptic,
  advanceSynoptic,
  setActiveSynoptic,
  setPatternScale,
  followFronts,
  frontsToFollow,
  LOOK_EVERY,
} from "./synoptic";
import { groundAir } from "./fronts";
import type { SynopticSetup } from "./synoptic";
import type { TornadoState } from "./tornado";
import { prepareVortices, stepVortexForce } from "./vortexForce";
import { applySynopticPattern } from "./synopticForcing";
import {
  MapProductId,
  packLightning,
  packMapProduct as packMapProductRGBA,
} from "./mapProducts";
import { isPlannedProduct, packChargeProduct, packPlannedProduct } from "./mapPlanned";
import {
  assignStormLightning,
  rollStormFlashes,
  thunderstormFlashRates,
  type StormLightningMemory,
} from "./lightningStorms";
import { holdBoltInCloud, stepBoltAway } from "./boltScale";
import { restack, volumeDisplaySize } from "./Grid3D";
import { pressureColumn, pressureRounds } from "./levels";
import {
  RadiationOptions,
  DEFAULT_RADIATION,
  advanceSolarHour,
  solarStatus,
  SolarStatus,
  buildLandMask,
  reseedLandMask,
  columnPlace,
  sunHeights,
  sunOverCentre,
  type ColumnPlace,
} from "./SurfaceRadiation";
import { mixGridScale } from "./stepDynamics";
import { graupelFallSpeed, stepColdMicrophysics } from "./coldMicrophysics";
import {
  bindColumnFloor,
  bindSurfaceDraw,
  nestGrid,
  normalizeNest,
  orographicW,
  relaxFactor,
  oceanMaskOf,
  oceanTempOf,
  sampleLand,
  setActiveWater,
  TERRAIN_TAU,
  type NestRect,
  type SurfaceSpec,
} from "./surface";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { musclFace, clampIdx } from "./advection";
import { stepSaturationAdjustment } from "./saturation";
import { applyCoriolis, applySmagorinsky } from "./turbulence";
import { stepSlowColumnPhysics } from "./boundaryLayer";
import { ClearAirMask } from "./clearAir";
import { calmCells, calmEdges } from "./edgeCalm";
import { forgetEdgeAims, inflowThermals, openEdges } from "./openEdges";
import { restoreProfile } from "./profileRestore";
import { addUnevenAir, drawUnevenAir } from "./unevenAir";
import { UpstreamAir } from "./upstreamAir";
import { clearLargeScale, LargeScaleFollower, startLargeScale, updateLargeScale } from "./largeScale";
import { exchangeAir, freshAirTable } from "./freshAir";
import { overGround } from "./groundWinds";
import { clearUpperCloud } from "./clearing";
import { SingleStorm, holdToOneStorm, type StormRoom } from "./singleCell";
import { StormFollower, startingFrame } from "./stormFollow";
import { bubbleOverLand, bubbleWaitsForLand, fillHillAir, fillHillWind, slopeWindPush } from "./terrain";
import { stirThermals } from "./thermals";
import {
  initSurfaceState,
  type SurfaceContext,
  type SurfaceState,
} from "./surfaceEnergy";
import { stepCumulusMassFlux } from "./cumulus";
import { stepHydrostaticDynamics } from "./hydrostaticStep";
import { musclAdvectVelocity, musclAdvectScalars } from "./musclAdvection";
import {
  NEST_DEFAULT_FRAC,
  NEST_IDLE_SECONDS,
  NEST_IDLE_THRESH,
  NEST_SPAWN_THRESH,
  NEST_TRACK_CADENCE,
  emaCentroid,
  findStormCentroid,
  nestBoxAround,
  nestNeedsMove,
  shiftNestTo,
} from "./nestTrack";

export type LightningKind =
  | "negcg"
  | "poscg"
  | "spider"
  | "ic"
  | "sprite"
  | "anvil"
  | "ca"
  | "ribbon"
  | "bead";

export interface LightningStrike {
  i: number;
  j: number;
  k: number;
  kind: LightningKind;
  polarity: 1 | -1;
  endI: number;
  endJ: number;
  endK: number;
  /** Deep inside the cloud: it lights the cloud up without a channel to be seen. */
  inside?: boolean;
  /** A crawler that runs on across the storm: how many stretches it has in all. */
  chain?: number;
  /** How powerful, 0 upward: above 1 is brighter and thicker than an ordinary flash. Left out: by chance. */
  power?: number;
  /** How many strokes a ground strike has, next to the usual number. */
  strokes?: number;
  /** A small, quick flash high up in the tower, as violent storms make without pause. */
  flicker?: boolean;
}

/** Column that can flash, with a wall-clock rate in flashes per minute. */
export interface LightningCandidate extends LightningStrike {
  rate: number;
  score: number;
  /** Shared id for every column in the same storm. */
  stormId: number;
  /** Local lightning-product response, flashes/min. */
  product: number;
}

export function isCgKind(kind: LightningKind): boolean {
  return kind === "negcg" || kind === "poscg" || kind === "anvil" || kind === "bead" || kind === "ribbon";
}

/** One xy-coarsened level of the anelastic pressure V-cycle. */
interface MgLevel {
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  dy: number;
  n: number;
  /** Coarse correction. Fine level uses fields.p. */
  p: Float32Array | null;
  /** Coarse right-hand side. Fine level uses div. */
  rhs: Float32Array | null;
  resid: Float32Array;
}

/**
 * CM1-like anelastic core on an Arakawa C-grid:
 * buoyancy → face-wind advection → density-weighted projection → scalar advection
 * → surface radiation → Kessler microphysics → sponges.
 */
export class FluidSolver implements SimBackend {
  grid: Grid3D;
  fields: SimFields;
  private tmp: Float32Array;
  private tmpQv: Float32Array;
  private tmpQc: Float32Array;
  private tmpQr: Float32Array;
  private tmpQi: Float32Array = new Float32Array(0);
  private tmpQs: Float32Array = new Float32Array(0);
  private tmpQg: Float32Array = new Float32Array(0);
  private tmpQh: Float32Array = new Float32Array(0);
  private tmpNi: Float32Array = new Float32Array(0);
  private tmpU: Float32Array;
  private tmpV: Float32Array;
  private tmpW: Float32Array;
  private div: Float32Array;
  private qrScratch: Float32Array;
  private samp4 = new Float32Array(4);
  private exner: Float32Array;
  /** Synoptic pattern, so buoyancy is the departure from that balance. */
  private balanced = new BalancedEnvironment();
  private landMask: Float32Array;
  /** Ground temperature and moisture. Built on the first slow pass. */
  private ground: SurfaceState | null = null;
  private plumeCooldown: Float32Array;
  /** Recent flash rate, flashes per minute, decaying over ~5 minutes. */
  private flash: Float32Array;
  /** Lightning-product activity used by the map and storm flash rates. */
  private lightningActivity: Float32Array;
  private stormLightningMemory: StormLightningMemory[] = [];
  /** Persistent net charge density (nC/m³), cell-centred. */
  private charge: Float32Array;
  private tmpCharge: Float32Array;
  /** Column-max |charge|, used to skip empty columns when rolling flashes. */
  private chargeCol: Float32Array;
  readonly kind: SolverKind = "cpu";
  /** Vorticity confinement strength. 0 = off, ~1-5 = noticeable rotation enhancement. */
  vorticityStrength = 0;
  /** Hydrostatic balance mode. "auto" uses hydrostatic balance above ~5 km dx. */
  hydrostatic: HydrostaticMode = "auto";
  radiation: RadiationOptions = { ...DEFAULT_RADIATION };
  /** When true, solar hour stays fixed while physics still advances. */
  clockPaused = false;
  /** Of a nest: its parent's clock is paused. (A nest never runs the clock itself.) */
  private sunHeld = false;
  /** Of a nest: its middle, in metres from the middle of the parent. */
  private midX = 0;
  private midY = 0;
  private placed: { grid: Grid3D; midX: number; midY: number; place: ColumnPlace } | null = null;

  /** Where the columns lie on the Earth. */
  private get place(): ColumnPlace {
    const { grid, midX, midY } = this;
    const had = this.placed;
    if (had && had.grid === grid && had.midX === midX && had.midY === midY) return had.place;
    const place = columnPlace(grid, midX, midY);
    this.placed = { grid, midX, midY, place };
    return place;
  }
  time = 0;
  stepCount = 0;
  private vortScratch: Float32Array = new Float32Array(0);
  private iceScratch: Float32Array = new Float32Array(0);
  private mgLevels: MgLevel[] = [];
  private lineTmp = new Float64Array(0);
  private lastBubbleOpts: InitOptions = { bubbleStrength: 3 };
  /** Domain follows the storm (Galilean frame). */
  private followStorm = false;
  private follower = new StormFollower();
  private single = new SingleStorm();
  /** The storm that may grow (singleCell.ts), on this grid. A nest gets it from its parent. */
  private stormRoom: StormRoom | null = null;
  /** Frame velocity over the ground (u east, v north), m/s. */
  private frameU = 0;
  private frameV = 0;
  /** Integrated domain travel over the ground, metres. */
  private groundEast = 0;
  private groundNorth = 0;
  /** Column terrain height (m) and sea fraction, both nx·ny. */
  private heightGrid: Float32Array | null = null;
  private waterGrid: Float32Array | null = null;
  private kindGrid: Float32Array | null = null;
  private tempGrid: Float32Array | null = null;
  private soilGrid: Float32Array | null = null;
  private vegGrid: Float32Array | null = null;
  private openK: Uint16Array | null = null;
  private sstC = 22;
  private nestRect: NestRect | null = null;
  private child: FluidSolver | null = null;
  /** This solver is the one-way nest; it does not advance the parent clock. */
  private nestChild = false;
  private vortices: TornadoState[] = [];
  private mapDomain: "parent" | "nest" = "parent";
  /** Surface / sounding kept so the nest can move or auto-spawn mid-run. */
  private nestSurface: SurfaceSpec | null = null;
  private nestSounding: SoundingLevel[] | null = null;
  /** EMA storm centroid in parent [0..1]^2. */
  private nestCx = 0.5;
  private nestCy = 0.5;
  private nestHasTrack = false;
  private nestTrackClock = 0;
  private nestQuietClock = 0;
  /** Nest was created by auto-spawn (may idle-clear when quiet). */
  private nestAutoSpawned = false;
  /** Runtime override for nest follow; null → Advanced + NestRect.follow. */
  private nestFollowOverride: boolean | null = null;
  /** Accumulated simulated time since the last slow-physics pass (s). */
  /** Air that will blow in through each edge. */
  private upstream: UpstreamAir | null = null;
  private readonly largeScale = new LargeScaleFollower();
  private thermalTick = 0;
  /** Storm time since the surroundings last followed the edges (s). */
  private edgeClock = 0;
  private slowClock = 0;
  /** Slow physics cadence (surface / PBL / longwave / cumulus), seconds. */
  private static readonly SLOW_DT = 120;

  constructor(grid: Grid3D) {
    this.grid = grid;
    this.detail = null;
    this.fields = createFields(grid);
    this.tmp = new Float32Array(0);
    this.tmpQv = this.tmp;
    this.tmpQc = this.tmp;
    this.tmpQr = this.tmp;
    this.tmpU = this.tmp;
    this.tmpV = this.tmp;
    this.tmpW = this.tmp;
    this.div = this.tmp;
    this.qrScratch = this.tmp;
    this.exner = this.tmp;
    this.landMask = this.tmp;
    this.plumeCooldown = this.tmp;
    this.flash = this.tmp;
    this.lightningActivity = this.tmp;
    this.charge = this.tmp;
    this.tmpCharge = this.tmp;
    this.chargeCol = this.tmp;
    this.allocWork();
  }

  /** Scratch buffers, land mask, and multigrid levels for the current grid. */
  private allocWork(): void {
    const g = this.grid;
    const n = g.n;
    this.tmp = new Float32Array(n);
    this.tmpQv = new Float32Array(n);
    this.tmpQc = new Float32Array(n);
    this.tmpQr = new Float32Array(n);
    this.tmpQi = new Float32Array(n);
    this.tmpQs = new Float32Array(n);
    this.tmpQg = new Float32Array(n);
    this.tmpQh = new Float32Array(n);
    this.tmpNi = new Float32Array(n);
    this.tmpU = new Float32Array(g.nu);
    this.tmpV = new Float32Array(g.nv);
    this.tmpW = new Float32Array(g.nw);
    this.div = new Float32Array(n);
    this.qrScratch = new Float32Array(n);
    this.exner = new Float32Array(g.nz);
    this.exner.fill(1);
    this.landMask = buildLandMask(g.nx, g.ny);
    this.ground = null;
    this.plumeCooldown = new Float32Array(g.nx * g.ny);
    this.flash = new Float32Array(g.nx * g.ny);
    this.lightningActivity = new Float32Array(g.nx * g.ny);
    this.charge = new Float32Array(n);
    this.tmpCharge = new Float32Array(n);
    this.chargeCol = new Float32Array(g.nx * g.ny);
    this.vortScratch = new Float32Array(g.n * 3);
    this.iceScratch = new Float32Array(g.n);
    this.buildMg();
  }

  private refreshLandMask(): void {
    // New mottling pattern each rebuild so heating seeds discrete Cu.
    reseedLandMask();
    this.landMask = buildLandMask(
      this.grid.nx,
      this.grid.ny,
      getActiveSynoptic().marine,
      this.waterGrid,
    );
  }

  /** Grid the 3D view draws. The nest, when one is running. */
  get displayGrid(): Grid3D {
    return this.child ? this.child.grid : this.grid;
  }

  get displayFields(): SimFields {
    return this.child ? this.child.fields : this.fields;
  }

  /** Grid the current map product is packed from. */
  get viewGrid(): Grid3D {
    return this.viewSolver.grid;
  }

  get viewFields(): SimFields {
    return this.viewSolver.fields;
  }

  private get viewSolver(): FluidSolver {
    return this.mapDomain === "nest" && this.child ? this.child : this;
  }

  setMapDomain(domain: "parent" | "nest"): void {
    this.mapDomain = domain;
  }

  /** Lowest open level of each column over painted land, in the 3D area and in the mapped area. */
  get displayOpenK(): Uint16Array | null {
    return (this.child ?? this).openK;
  }
  get viewOpenK(): Uint16Array | null {
    return this.viewSolver.openK;
  }

  /** Point map and column products at the grid the user is looking at. */
  prepareView(): void {
    const s = this.viewSolver;
    bindColumnFloor(s.openK, s.grid.nx);
    bindSurfaceDraw(s.heightGrid, s.waterGrid, s.sstC, {
      kind: s.kindGrid,
      temp: s.tempGrid,
      soil: s.soilGrid,
      veg: s.vegGrid,
    });
  }

  private refreshExner(): void {
    const nz = this.grid.nz;
    const p0 = this.fields.p0;
    for (let k = 0; k < nz; k++) this.exner[k] = exnerFromP(p0[k]);
  }

  rebuild(grid: Grid3D, sounding: SoundingLevel[], opts: InitOptions): void {
    this.grid = grid;
    this.detail = null;
    this.fields = createFields(grid);
    this.time = 0;
    this.stepCount = 0;
    this.groundEast = 0;
    this.groundNorth = 0;
    this.thermalTick = 0;
    this.lastBubbleOpts = { ...opts };
    this.allocWork();
    this.prepareSurface(opts.surface, sounding);
    initFromSounding(grid, sounding, this.fields, bubbleWaitsForLand(opts) ? { ...opts, bubbleStrength: 0 } : opts);
    this.meetLargeScale(opts);
    this.installBoundarySoundings(sounding, opts);
    this.finishSurface(opts.surface, sounding, opts);
    this.startUnevenAir();
    this.refreshLandMask();
    this.refreshExner();
    if (this.followStorm) this.enterFrame();
  }

  reset(sounding: SoundingLevel[], opts: InitOptions): void {
    this.time = 0;
    this.stepCount = 0;
    this.groundEast = 0;
    this.groundNorth = 0;
    this.thermalTick = 0;
    this.ground = null;
    this.slowClock = 0;
    const synoptic = opts.synoptic ?? this.lastBubbleOpts.synoptic;
    this.lastBubbleOpts = { ...opts, synoptic };
    this.prepareSurface(this.lastBubbleOpts.surface, sounding);
    initFromSounding(
      this.grid,
      sounding,
      this.fields,
      bubbleWaitsForLand(opts) ? { ...this.lastBubbleOpts, bubbleStrength: 0 } : this.lastBubbleOpts,
    );
    this.meetLargeScale(opts);
    this.installBoundarySoundings(sounding, this.lastBubbleOpts);
    this.finishSurface(this.lastBubbleOpts.surface, sounding, this.lastBubbleOpts);
    this.startUnevenAir();
    this.refreshLandMask();
    this.plumeCooldown.fill(0);
    this.flash.fill(0);
    this.lightningActivity.fill(0);
    this.stormLightningMemory = [];
    this.charge.fill(0);
    this.chargeCol.fill(0);
    this.refreshExner();
    if (this.followStorm) this.enterFrame();
  }

  /** Start with the synoptic model, or without it. */
  private meetLargeScale(opts: InitOptions): void {
    if (this.nestChild) return;
    if (opts.largeScale && !this.grid.wrap) startLargeScale(opts.largeScale, true);
    else clearLargeScale();
    this.largeScale.begin(this.grid, this.fields);
  }

  /** The patches in the air of a new run. They go on in the air that blows in. */
  private startUnevenAir(): void {
    if (this.nestChild) return;
    drawUnevenAir(this.grid);
    addUnevenAir(this.grid, this.fields, this.openK);
    this.fillHills();
  }

  /** Let the synoptic model move the surrounding air on. */
  followLargeScale(): void {
    updateLargeScale(this.time);
    this.largeScale.follow(this.grid, this.fields);
  }

  setFollowStorm(on: boolean): void {
    if (on === this.followStorm) return;
    if (on) {
      this.enterFrame();
      this.followStorm = true;
    } else {
      this.applyFrameToWinds(false);
      this.frameU = 0;
      this.frameV = 0;
      if (this.child) this.child.frameU = this.child.frameV = 0;
      this.followStorm = false;
    }
  }

  /** Set the map moving at the speed the wind profile suggests. */
  private enterFrame(): void {
    const m = startingFrame(this.fields.u0, this.fields.v0, this.grid.lv);
    this.frameU = m.u;
    this.frameV = m.v;
    this.follower.reset(m);
    this.applyFrameToWinds(true);
  }

  /** Change the speed of the map. The air keeps its speed over the ground. */
  moveFrame(du: number, dv: number): void {
    if (du === 0 && dv === 0) return;
    this.frameU += du;
    this.frameV += dv;
    this.shiftWinds(-du, -dv);
    setBoundaryFrameShift(-this.frameU, -this.frameV);
  }

  /** Strongest updraft of every column, m/s. */
  private columnLift(): Float32Array {
    const { nx, ny, nz } = this.grid;
    const w = this.fields.w;
    const nxny = nx * ny;
    const lift = new Float32Array(nxny);
    for (let k = 1; k < nz; k++) {
      const base = k * nxny;
      for (let ij = 0; ij < nxny; ij++) if (w[base + ij] > lift[ij]) lift[ij] = w[base + ij];
    }
    return lift;
  }

  /** Single-cell mode: find the storm that may grow. */
  private findStorm(hydrostatic: boolean): void {
    if (this.nestChild) return;
    const s = this.single;
    this.stormRoom = null;
    if (!s.works(this.grid, hydrostatic)) return;
    if (s.due(this.time)) {
      const lift = this.columnLift();
      s.look(this.time, this.grid, (ij) => lift[ij], this.frameOffset());
    }
    this.stormRoom = s.room(this.time, this.grid, this.frameOffset());
  }

  /** The storm found by the solver that runs the whole map, when this one only runs its nest. */
  setStormRoom(room: StormRoom | null): void {
    this.stormRoom = room;
  }

  private steerFrame(): void {
    if (!this.follower.due(this.time)) return;
    const lift = this.columnLift();
    const d = this.follower.steer(this.time, this.grid, (ij) => lift[ij], this.frameVelocity(), this.frameOffset());
    this.moveFrame(d.u, d.v);
  }

  /** The finest grid gets them: a nest when there is one. */
  setVortices(list: TornadoState[]): void {
    const nest = this.nestRect;
    if (!this.child || !nest) {
      this.vortices = list;
      return;
    }
    this.vortices = [];
    const east = Math.min(nest.x0, nest.x1) * this.grid.xExtent;
    const north = Math.min(nest.y0, nest.y1) * this.grid.yExtent;
    this.child.vortices = list.map((s) => ({
      ...s, x: s.x - east, y: s.y - north, topX: s.topX - east, topY: s.topY - north,
    }));
  }

  /** Speed of the map over the ground, m/s. */
  frameVelocity(): { u: number; v: number } {
    return { u: this.frameU, v: this.frameV };
  }

  getFollowStorm(): boolean {
    return this.followStorm;
  }

  frameOffset(): { east: number; north: number } {
    return { east: this.groundEast, north: this.groundNorth };
  }

  /** Earth shift for the grid the 3D ground is packed from. */
  groundCoverOffset(): { east: number; north: number } {
    return (this.child ?? this).frameOffset();
  }

  /** Subtract (enter) or restore (leave) frame velocity on profile + 3D winds. */
  private applyFrameToWinds(enter: boolean): void {
    const s = enter ? -1 : 1;
    const du = s * this.frameU;
    const dv = s * this.frameV;
    if (du === 0 && dv === 0) return;
    this.shiftWinds(du, dv);
    if (!this.nestChild) {
      setBoundaryFrameShift(enter ? -this.frameU : 0, enter ? -this.frameV : 0);
    }
  }

  private shiftWinds(du: number, dv: number): void {
    const f = this.fields;
    forgetEdgeAims(f);
    const nz = this.grid.nz;
    for (let k = 0; k < nz; k++) {
      f.u0[k] += du;
      f.v0[k] += dv;
    }
    for (let i = 0; i < f.u.length; i++) f.u[i] += du;
    for (let i = 0; i < f.v.length; i++) f.v[i] += dv;
    shiftBalancedWind(f, du, dv);
    if (!this.child) return;
    this.child.shiftWinds(du, dv);
    this.child.frameU = this.frameU;
    this.child.frameV = this.frameV;
  }

  /**
   * Seed lateral inflow from the init sounding, or from explicit edge profiles.
   * Nest children do not own the parent boundary feed.
   */
  private installBoundarySoundings(
    sounding: SoundingLevel[],
    opts: InitOptions,
  ): void {
    if (this.nestChild) return;
    setActiveBoundarySoundings(
      opts.boundaries ?? defaultBoundarySoundings(sounding),
      this.grid.lv,
      sounding,
    );
    if (this.followStorm) {
      setBoundaryFrameShift(-this.frameU, -this.frameV);
    } else {
      setBoundaryFrameShift(0, 0);
    }
    forgetEdgeAims(this.fields);
    setBoundaryMap(this.grid);
    this.upstream = new UpstreamAir(this.grid, this.fields);
  }

  /**
   * Change the soundings that feed the domain edges.
   * Interior fields, time, and the init base state stay as they are.
   */
  setBoundarySoundings(setup: BoundarySoundingSetup): void {
    if (this.nestChild) return;
    const fallback =
      this.nestSounding ??
      setup.west ??
      defaultBoundarySoundings([]).west;
    setActiveBoundarySoundings(
      setup,
      this.grid.lv,
      fallback.length ? fallback : setup.west,
      this.upstream,
    );
    this.lastBubbleOpts = { ...this.lastBubbleOpts, boundaries: setup };
    if (this.followStorm) {
      setBoundaryFrameShift(-this.frameU, -this.frameV);
    }
  }

  /** Swap the synoptic pattern of the running simulation. */
  setSynoptic(setup: SynopticSetup): void {
    const previous = getActiveSynoptic();
    setActiveSynoptic(setup);
    // Put the new pattern on the fields that are already running: only the
    // difference is applied, so the weather that has developed so far stays.
    applySynopticPattern(this.grid, this.fields, previous, getActiveSynoptic());
    this.lastBubbleOpts = { ...this.lastBubbleOpts, synoptic: setup };
    this.refreshLandMask();
  }

  setRadiation(partial: Partial<RadiationOptions>): void {
    this.radiation = { ...this.radiation, ...partial };
    if (this.radiation.month < 1) this.radiation.month = 1;
    if (this.radiation.month > 12) this.radiation.month = 12;
    this.radiation.latitudeDeg = Math.max(
      -90,
      Math.min(90, this.radiation.latitudeDeg),
    );
    this.radiation.solarHour =
      ((this.radiation.solarHour % 24) + 24) % 24;
    if (this.child) this.child.setRadiation(this.radiation);
  }

  setSolarHour(hour: number): void {
    const next = ((hour % 24) + 24) % 24;
    const gap = Math.abs(next - this.radiation.solarHour);
    // Jumping the clock puts the ground where that hour would have it.
    if (Math.min(gap, 24 - gap) > 0.5) this.ground = null;
    this.radiation.solarHour = next;
  }

  getSolarStatus(): SolarStatus {
    return solarStatus(this.radiation);
  }

  /** Inject a new near-surface initiation bubble into the running sim. */
  respawnBubble(opts?: Partial<InitOptions>): void {
    const S = getAdvanced();
    const scaleOn = getToggles().enableBubbleScale;
    const strength =
      (opts?.bubbleStrength ?? this.lastBubbleOpts.bubbleStrength ?? 3) *
      (scaleOn ? S.bubbleStrengthScale : 1);
    const radius =
      (opts?.bubbleRadiusFrac ?? this.lastBubbleOpts.bubbleRadiusFrac ?? 0.18) *
      (scaleOn ? S.bubbleRadiusScale : 1);
    const merged: InitOptions = {
      ...this.lastBubbleOpts,
      ...opts,
      // Without a place it goes to the middle, not to where the last one was put.
      bubbleAt: opts?.bubbleAt,
      bubbleStrength: Math.max(0.5, strength),
      bubbleRadiusFrac: Math.max(0.05, Math.min(0.45, radius)),
    };
    this.lastBubbleOpts = merged;
    this.releaseBubble(merged);
  }

  /** A hand-made disturbance (stir.ts), here and in the nest. */
  stir(action: StirAction): boolean {
    const g = this.grid;
    let changed = applyStir(g, this.fields, action, this.heightGrid);
    this.fillHills();
    const child = this.child;
    const nest = this.nestRect;
    if (!child || !nest) return changed;
    changed =
      applyStir(child.grid, child.fields, action, child.heightGrid, {
        x: (action.at.x - nest.x0) * g.xExtent,
        y: (action.at.y - nest.y0) * g.yExtent,
      }) || changed;
    child.fillHills();
    return changed;
  }

  /** Warm the air at the chosen spot, above the painted ground, here and in the nest. */
  private releaseBubble(opts: InitOptions): void {
    const g = this.grid;
    const shape = bubbleOverLand(g, opts, this.heightGrid);
    spawnInitBubble(g, this.fields, opts, shape);
    this.fillHills();
    const child = this.child;
    const nest = this.nestRect;
    if (!child || !nest) return;
    // The nest only takes air from its parent at its rim, so it needs the bubble too.
    spawnInitBubble(child.grid, child.fields, opts, {
      ...shape,
      cx: shape.cx - nest.x0 * g.xExtent,
      cy: shape.cy - nest.y0 * g.yExtent,
    });
    child.fillHills();
  }

  /** Advance simulation by dt seconds (CFL-split, never capped). */
  step(dt: number): void {
    if (dt <= 0) return;
    const { dx, dy, dz, lv } = this.grid;
    const f = this.fields;
    const horiz = Math.min(dx, dy);
    // Synoptic / hydrostatic regime at ≥ 4 km (or forced on).
    const isHydrostatic =
      this.hydrostatic === "on" ||
      (this.hydrostatic === "auto" && horiz > 4000);
    const adv = getAdvanced();
    const tog = getToggles();
    const cflLen = isHydrostatic ? horiz : Math.min(horiz, dz);
    const cflSafe = 0.5 * Math.max(0.5, Math.min(1.5, adv.cflSafety));

    let maxHorz = peakSpeed(f.u, 1e9);
    const vPeak = peakSpeed(f.v, 1e9);
    if (vPeak > maxHorz) maxHorz = vPeak;
    let maxVert = 1;
    if (!isHydrostatic) maxVert = peakSpeed(f.w, 1e9);
    // Cap the speed used for CFL so a transient spike cannot request millions
    // of substeps. Substeps themselves stay at Courant ≤ cflSafe.
    const wind = Math.min(
      120,
      isHydrostatic ? Math.max(maxHorz, 1) : Math.max(maxHorz, maxVert, 1),
    );
    let hMax = Math.max(1e-3, (cflSafe * cflLen) / wind);
    // In thin layers the air may not skip a layer either.
    if (!lv.even && !isHydrostatic) hMax = Math.max(1e-3, Math.min(hMax, cflSafe / peakClimb(this.grid, f.w)));
    let sub = Math.max(1, Math.ceil(dt / hMax));
    // Soft budget: never take an unstable step; may advance less than dt.
    if (sub > 400) sub = 400;
    const h = Math.min(hMax, dt / sub);
    this.refreshBalancedEnvironment();
    this.stillHills = isHydrostatic;
    const vortices = isHydrostatic ? null : prepareVortices(this.grid, f, this.vortices);

    this.findStorm(isHydrostatic);

    for (let s = 0; s < sub; s++) {
      if (isHydrostatic) {
        stepHydrostaticDynamics(
          this.grid,
          this.fields,
          h,
          this.tmpU,
          this.tmpV,
          this.radiation.latitudeDeg,
          this.openK,
          this.balanced.theta,
          this.balanced.qv,
        );
        this.applyTerrainKinematics(h);
        this.applyTerrain(h);
        mixGridScale(
          this.grid,
          this.fields,
          h,
          this.balanced.theta,
          this.balanced.qv,
          this.openK,
        );
        if (!this.grid.wrap) openEdges(this.grid, this.fields, h, this.openK);
        this.advectScalars(h);
      } else {
        if (tog.enableBuoyancy) this.applyBuoyancy(h);
        applyCoriolis(
          this.grid,
          this.fields,
          h,
          this.radiation.latitudeDeg,
          this.openK,
        );
        if (vortices) stepVortexForce(this.grid, f, vortices, h);
        this.advectVelocity(h);
        this.applyTerrainKinematics(h);
        this.project(h);
        this.applyTerrain(h);
        // SADE core: do not impose vertical drafts or post-projection wind
        // corrections. Vertical motion must result from the momentum equation,
        // buoyancy, pressure projection and resolved transport. The former
        // frontal-upglide / stable-draft / grid-broadening corrections masked
        // errors in those processes and could create non-physical circulation.
        this.advectScalars(h);
        if (!this.nestChild && !this.grid.wrap) {
          inflowThermals(this.grid, this.fields, this.upstream?.thermalSwing ?? 0, this.openK);
        }
        fillHillAir(this.grid, this.fields, this.openK);
        applySmagorinsky(this.grid, this.fields, h, this.openK);
      }

      // Microphysics / saturation must not ride a multi-minute hydrostatic
      // dynamics step — that sheets ice and rain on continental grids.
      const MICRO_MAX = 8;
      let microLeft = h;
      const sunFrac = sunHeights(this.radiation, this.place);
      while (microLeft > 1e-6) {
        const mh = microLeft > MICRO_MAX ? MICRO_MAX : microLeft;
        stepSaturationAdjustment(
          this.grid,
          this.fields,
          this.exner,
          this.openK,
          mh,
        );
        if (tog.enableWarmRain) {
          stepMicrophysics(
            this.grid,
            this.fields,
            mh,
            this.qrScratch,
            this.exner,
            this.openK,
          );
        }
        if (tog.enableColdMicro) {
          stepColdMicrophysics(
            this.grid,
            this.fields,
            mh,
            this.exner,
            this.iceScratch,
            sunFrac,
            this.openK,
          );
        }
        microLeft -= mh;
      }

      this.slowClock += h;
      if (this.slowClock >= FluidSolver.SLOW_DT || s === sub - 1) {
        const slowDt = this.slowClock;
        this.slowClock = 0;
        if (tog.enableRadiation) {
          const ctx = this.surfaceContext();
          this.ground ??= initSurfaceState(this.grid, this.fields, ctx);
          stepSlowColumnPhysics(
            this.grid,
            this.fields,
            slowDt,
            ctx,
            this.ground,
          );
          this.upstream?.step(slowDt, ctx, tog.enableProfileNudge);
          if (this.grid.wrap && !this.nestChild && tog.enableProfileNudge) {
            const table = freshAirTable(this.grid, this.fields, this.upstream?.mean ?? null, slowDt);
            exchangeAir(this.grid, this.fields, table, this.openK);
          }
          if (!isHydrostatic) {
            stirThermals(
              this.grid, this.fields, slowDt, this.ground.sh, this.ground.zi,
              this.thermalTick++, this.openK,
            );
          }
        }
        if (isHydrostatic && !this.nestChild) {
          stepCumulusMassFlux(
            this.grid,
            this.fields,
            slowDt,
            this.openK,
            this.balanced.lift,
          );
        }
        if (!this.nestChild && tog.enableSynoptic) {
          advanceSynoptic(slowDt);
          this.lookForFronts(slowDt);
        }
        if (!this.nestChild) this.followLargeScale();
        if (tog.enableCharge) this.updateCharge(slowDt);
      }

      this.enforceMoistureBounds();
      if (tog.enableProfileNudge) restoreProfile(this.grid, this.fields, h);
      if (tog.enableSponge) {
        this.applySponge(h);
        if (!this.nestChild) {
          calmEdges(this.grid, f.w, h, calmCells(this.grid, isHydrostatic), adv.spongeStrength);
        }
      }
      clearUpperCloud(this.grid, f, h, this.heightGrid, this.openK);
      if (this.stormRoom) holdToOneStorm(this.grid, f, this.stormRoom, h, this.openK);
      this.applyTerrain(h);
      if (!this.nestChild && !this.clockPaused) {
        this.radiation.solarHour = advanceSolarHour(
          this.radiation.solarHour,
          h,
          this.radiation.diurnalSpeed,
        );
      }
      if (!this.nestChild && !this.grid.wrap) {
        this.edgeClock += h;
        if (advanceBoundaries(h)) {
          followEdges(this.fields, this.edgeClock);
          this.edgeClock = 0;
        }
      }
      this.time += h;
      this.stepCount++;
      if (this.followStorm) {
        this.groundEast += this.frameU * h;
        this.groundNorth += this.frameV * h;
      }
    }
    if (this.followStorm) this.steerFrame();
    // Nest always runs storm-mode inside the parent.
    if (!this.nestChild) this.updateStormNest(dt);
    this.stepNest(dt);
  }

  private surfaceContext(): SurfaceContext {
    return {
      landMask: this.landMask,
      height: this.heightGrid,
      openK: this.openK,
      soil: this.soilGrid,
      veg: this.vegGrid,
      kind: this.kindGrid,
      waterTemp: this.tempGrid,
      radiation: this.radiation,
      place: this.place,
      sunHeld: this.nestChild ? this.sunHeld : this.clockPaused,
      frameU: this.frameU,
      frameV: this.frameV,
    };
  }

  /** Ground temperature, soil wetness, and surface fluxes, once running. */
  get surfaceState(): SurfaceState | null {
    return this.ground;
  }

  /** Current nest footprint in parent [0..1]^2, or null. */
  getNestRect(): NestRect | null {
    return this.nestRect ? { ...this.nestRect } : null;
  }

  /** Nest box + child grid extents for map outline / domain switch. */
  getNestInfo(): {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    refinement: number;
    nx: number;
    ny: number;
    xExtent: number;
    yExtent: number;
  } | null {
    const nest = this.nestRect;
    const child = this.child;
    if (!nest || !child) return null;
    return {
      x0: nest.x0,
      y0: nest.y0,
      x1: nest.x1,
      y1: nest.y1,
      refinement: nest.refinement,
      nx: child.grid.nx,
      ny: child.grid.ny,
      xExtent: child.grid.xExtent,
      yExtent: child.grid.yExtent,
    };
  }

  /** Whether the nest box is tracking the storm centroid. */
  getNestFollow(): boolean {
    return this.nestFollowEnabled();
  }

  /** Override nest follow (null restores Advanced / NestRect default). */
  setNestFollow(on: boolean | null): void {
    this.nestFollowOverride = on;
  }

  /** Virtual θ of the level below, of the air and of its surroundings. */
  private thvBelow = new Float64Array(0);
  private thvBelow0 = new Float64Array(0);

  /** Virtual-θ buoyancy + condensate loading on interior w-faces. */
  private applyBuoyancy(dt: number): void {
    const { nx, ny, nz } = this.grid;
    const f = this.fields;
    const open = this.openK;
    const g = G * getAdvanced().buoyancyScale;
    const coldPool = getToggles().enableColdPool
      ? getAdvanced().coldPoolStrength
      : 0;

    const envTh = this.balanced.theta;
    const envQ = this.balanced.qv;
    const { theta, qv, qc: cloud, qr: rain, qi, qs, qg, qh, w } = f;
    const nxny = nx * ny;
    if (this.thvBelow.length !== nxny) {
      this.thvBelow = new Float64Array(nxny);
      this.thvBelow0 = new Float64Array(nxny);
    }
    const below = this.thvBelow;
    const below0 = this.thvBelow0;
    for (let s = 0; s < nxny; s++) {
      below[s] = theta[s] * (1 + 0.608 * qv[s]);
      below0[s] = envTh[s] * (1 + 0.608 * envQ[s]);
    }
    for (let k = 1; k < nz; k++) {
      const up = k * nxny;
      for (let s = 0; s < nxny; s++) {
        const idb = up + s;
        const here = theta[idb] * (1 + 0.608 * qv[idb]);
        const here0 = envTh[idb] * (1 + 0.608 * envQ[idb]);
        const thv0 = 0.5 * (below0[s] + here0);
        const thv = 0.5 * (below[s] + here);
        below[s] = here;
        below0[s] = here0;
        // Face k sits between cells k-1 and k; skip until both are free air.
        if (open && k <= open[s]) continue;
        const ida = idb - nxny;
        const qc = 0.5 * (cloud[ida] + cloud[idb]);
        const qr = 0.5 * (rain[ida] + rain[idb]);
        const cold =
          0.5 *
          (qi[ida] + qi[idb] + qs[ida] + qs[idb] + qg[ida] + qg[idb] + qh[ida] + qh[idb]);
        const buoy =
          g * ((thv - thv0) / Math.max(1, thv0) - qc - qr * coldPool - cold * coldPool);
        // Face k lies at the same place as cell k.
        w[idb] += buoy * dt;
      }
    }
  }

  /** Time since the fronts were last looked for in the air (s). */
  private lookClock = 0;

  /** The simulated air moves the drawn fronts. */
  private lookForFronts(dt: number): void {
    this.lookClock += dt;
    if (this.lookClock < LOOK_EVERY || !frontsToFollow()) return;
    followFronts(groundAir(this.grid, this.fields, this.openK), this.lookClock);
    this.lookClock = 0;
  }

  /**
   * The drawn fronts and pressure centers are a balanced environment.
   * Buoyancy is the departure from that pattern, and from the share of a front
   * that no balanced wind holds up (FrontShape.loose).
   */
  private refreshBalancedEnvironment(): void {
    const tog = getToggles();
    this.balanced.refresh(
      this.grid,
      this.fields,
      !this.nestChild && (tog.enableSynoptic || tog.enableFronts),
      this.nestChild,
    );
    // Front geometry remains part of the balanced thermodynamic/synoptic
    // environment. It no longer creates a prescribed vertical velocity:
    // frontal ascent must emerge from the resolved momentum and pressure
    // equations rather than being written directly into w.

  }

  /**
   * Trilinear sample of four cell-centered fields into samp4.
   * Weights are shared so θ, qv, qc, and qr backtrace once.
   */
  private sampleQuad(
    a: Float32Array,
    b: Float32Array,
    c: Float32Array,
    d: Float32Array,
    x: number,
    y: number,
    z: number,
  ): void {
    const { nx, ny, nz } = this.grid;
    const xx = x < 0 ? 0 : x > nx - 1.001 ? nx - 1.001 : x;
    const yy = y < 0 ? 0 : y > ny - 1.001 ? ny - 1.001 : y;
    const zz = z < 0 ? 0 : z > nz - 1.001 ? nz - 1.001 : z;
    const i0 = xx | 0;
    const j0 = yy | 0;
    const k0 = zz | 0;
    const i1 = i0 + 1 < nx ? i0 + 1 : nx - 1;
    const j1 = j0 + 1 < ny ? j0 + 1 : ny - 1;
    const k1 = k0 + 1 < nz ? k0 + 1 : nz - 1;
    const fx = xx - i0;
    const fy = yy - j0;
    const fz = zz - k0;
    const nxny = nx * ny;
    const row0 = j0 * nx;
    const row1 = j1 * nx;
    const kBase0 = k0 * nxny;
    const kBase1 = k1 * nxny;
    const i00 = kBase0 + row0 + i0;
    const i10 = kBase0 + row0 + i1;
    const i01 = kBase0 + row1 + i0;
    const i11 = kBase0 + row1 + i1;
    const j00 = kBase1 + row0 + i0;
    const j10 = kBase1 + row0 + i1;
    const j01 = kBase1 + row1 + i0;
    const j11 = kBase1 + row1 + i1;
    const omx = 1 - fx;
    const omy = 1 - fy;
    const omz = 1 - fz;
    const out = this.samp4;
    const a00 = a[i00] * omx + a[i10] * fx;
    const a10 = a[i01] * omx + a[i11] * fx;
    const a01 = a[j00] * omx + a[j10] * fx;
    const a11 = a[j01] * omx + a[j11] * fx;
    out[0] = (a00 * omy + a10 * fy) * omz + (a01 * omy + a11 * fy) * fz;
    const b00 = b[i00] * omx + b[i10] * fx;
    const b10 = b[i01] * omx + b[i11] * fx;
    const b01 = b[j00] * omx + b[j10] * fx;
    const b11 = b[j01] * omx + b[j11] * fx;
    out[1] = (b00 * omy + b10 * fy) * omz + (b01 * omy + b11 * fy) * fz;
    const c00 = c[i00] * omx + c[i10] * fx;
    const c10 = c[i01] * omx + c[i11] * fx;
    const c01 = c[j00] * omx + c[j10] * fx;
    const c11 = c[j01] * omx + c[j11] * fx;
    out[2] = (c00 * omy + c10 * fy) * omz + (c01 * omy + c11 * fy) * fz;
    const d00 = d[i00] * omx + d[i10] * fx;
    const d10 = d[i01] * omx + d[i11] * fx;
    const d01 = d[j00] * omx + d[j10] * fx;
    const d11 = d[j01] * omx + d[j11] * fx;
    out[3] = (d00 * omy + d10 * fy) * omz + (d01 * omy + d11 * fy) * fz;
  }

  /** Trilinear sample of a single cell-centred field. */
  private sampleField(
    arr: Float32Array,
    x: number,
    y: number,
    z: number,
  ): number {
    const { nx, ny, nz, wrap } = this.grid;
    const xx = wrap ? x - nx * Math.floor(x / nx) : x < 0 ? 0 : x > nx - 1.001 ? nx - 1.001 : x;
    const yy = wrap ? y - ny * Math.floor(y / ny) : y < 0 ? 0 : y > ny - 1.001 ? ny - 1.001 : y;
    const zz = z < 0 ? 0 : z > nz - 1.001 ? nz - 1.001 : z;
    const i0 = Math.min(nx - 1, xx | 0);
    const j0 = Math.min(ny - 1, yy | 0);
    const k0 = zz | 0;
    const i1 = nearIdx(i0 + 1, nx, wrap);
    const j1 = nearIdx(j0 + 1, ny, wrap);
    const k1 = k0 + 1 < nz ? k0 + 1 : nz - 1;
    const fx = xx - i0;
    const fy = yy - j0;
    const fz = zz - k0;
    const nxny = nx * ny;
    const row0 = j0 * nx;
    const row1 = j1 * nx;
    const kBase0 = k0 * nxny;
    const kBase1 = k1 * nxny;
    const c000 = arr[kBase0 + row0 + i0];
    const c100 = arr[kBase0 + row0 + i1];
    const c010 = arr[kBase0 + row1 + i0];
    const c110 = arr[kBase0 + row1 + i1];
    const c001 = arr[kBase1 + row0 + i0];
    const c101 = arr[kBase1 + row0 + i1];
    const c011 = arr[kBase1 + row1 + i0];
    const c111 = arr[kBase1 + row1 + i1];
    const c00 = c000 * (1 - fx) + c100 * fx;
    const c10 = c010 * (1 - fx) + c110 * fx;
    const c01 = c001 * (1 - fx) + c101 * fx;
    const c11 = c011 * (1 - fx) + c111 * fx;
    return (
      (c00 * (1 - fy) + c10 * fy) * (1 - fz) +
      (c01 * (1 - fy) + c11 * fy) * fz
    );
  }

  /** Sample u on its native face grid (coords in face-index space). */
  private sampleU(x: number, y: number, z: number): number {
    const g = this.grid;
    const nxu = g.nx + 1;
    const xx = Math.min(nxu - 1.001, Math.max(0, x));
    const yy = Math.min(g.ny - 1.001, Math.max(0, y));
    const zz = Math.min(g.nz - 1.001, Math.max(0, z));
    const i0 = Math.floor(xx);
    const j0 = Math.floor(yy);
    const k0 = Math.floor(zz);
    const i1 = Math.min(nxu - 1, i0 + 1);
    const j1 = Math.min(g.ny - 1, j0 + 1);
    const k1 = Math.min(g.nz - 1, k0 + 1);
    const fx = xx - i0;
    const fy = yy - j0;
    const fz = zz - k0;
    const arr = this.fields.u;
    const row0 = j0 * nxu;
    const row1 = j1 * nxu;
    const k0b = k0 * nxu * g.ny;
    const k1b = k1 * nxu * g.ny;
    const c000 = arr[k0b + row0 + i0];
    const c100 = arr[k0b + row0 + i1];
    const c010 = arr[k0b + row1 + i0];
    const c110 = arr[k0b + row1 + i1];
    const c001 = arr[k1b + row0 + i0];
    const c101 = arr[k1b + row0 + i1];
    const c011 = arr[k1b + row1 + i0];
    const c111 = arr[k1b + row1 + i1];
    const c00 = c000 * (1 - fx) + c100 * fx;
    const c10 = c010 * (1 - fx) + c110 * fx;
    const c01 = c001 * (1 - fx) + c101 * fx;
    const c11 = c011 * (1 - fx) + c111 * fx;
    const c0 = c00 * (1 - fy) + c10 * fy;
    const c1 = c01 * (1 - fy) + c11 * fy;
    return c0 * (1 - fz) + c1 * fz;
  }

  private sampleV(x: number, y: number, z: number): number {
    const g = this.grid;
    const nyv = g.ny + 1;
    const xx = Math.min(g.nx - 1.001, Math.max(0, x));
    const yy = Math.min(nyv - 1.001, Math.max(0, y));
    const zz = Math.min(g.nz - 1.001, Math.max(0, z));
    const i0 = Math.floor(xx);
    const j0 = Math.floor(yy);
    const k0 = Math.floor(zz);
    const i1 = Math.min(g.nx - 1, i0 + 1);
    const j1 = Math.min(nyv - 1, j0 + 1);
    const k1 = Math.min(g.nz - 1, k0 + 1);
    const fx = xx - i0;
    const fy = yy - j0;
    const fz = zz - k0;
    const arr = this.fields.v;
    const nx = g.nx;
    const row0 = j0 * nx;
    const row1 = j1 * nx;
    const kStride = nx * nyv;
    const k0b = k0 * kStride;
    const k1b = k1 * kStride;
    const c000 = arr[k0b + row0 + i0];
    const c100 = arr[k0b + row0 + i1];
    const c010 = arr[k0b + row1 + i0];
    const c110 = arr[k0b + row1 + i1];
    const c001 = arr[k1b + row0 + i0];
    const c101 = arr[k1b + row0 + i1];
    const c011 = arr[k1b + row1 + i0];
    const c111 = arr[k1b + row1 + i1];
    const c00 = c000 * (1 - fx) + c100 * fx;
    const c10 = c010 * (1 - fx) + c110 * fx;
    const c01 = c001 * (1 - fx) + c101 * fx;
    const c11 = c011 * (1 - fx) + c111 * fx;
    const c0 = c00 * (1 - fy) + c10 * fy;
    const c1 = c01 * (1 - fy) + c11 * fy;
    return c0 * (1 - fz) + c1 * fz;
  }

  private sampleW(x: number, y: number, z: number): number {
    const g = this.grid;
    const nzw = g.nz + 1;
    const xx = Math.min(g.nx - 1.001, Math.max(0, x));
    const yy = Math.min(g.ny - 1.001, Math.max(0, y));
    const zz = Math.min(nzw - 1.001, Math.max(0, z));
    const i0 = Math.floor(xx);
    const j0 = Math.floor(yy);
    const k0 = Math.floor(zz);
    const i1 = Math.min(g.nx - 1, i0 + 1);
    const j1 = Math.min(g.ny - 1, j0 + 1);
    const k1 = Math.min(nzw - 1, k0 + 1);
    const fx = xx - i0;
    const fy = yy - j0;
    const fz = zz - k0;
    const arr = this.fields.w;
    const nx = g.nx;
    const row0 = j0 * nx;
    const row1 = j1 * nx;
    const kStride = nx * g.ny;
    const k0b = k0 * kStride;
    const k1b = k1 * kStride;
    const c000 = arr[k0b + row0 + i0];
    const c100 = arr[k0b + row0 + i1];
    const c010 = arr[k0b + row1 + i0];
    const c110 = arr[k0b + row1 + i1];
    const c001 = arr[k1b + row0 + i0];
    const c101 = arr[k1b + row0 + i1];
    const c011 = arr[k1b + row1 + i0];
    const c111 = arr[k1b + row1 + i1];
    const c00 = c000 * (1 - fx) + c100 * fx;
    const c10 = c010 * (1 - fx) + c110 * fx;
    const c01 = c001 * (1 - fx) + c101 * fx;
    const c11 = c011 * (1 - fx) + c111 * fx;
    const c0 = c00 * (1 - fy) + c10 * fy;
    const c1 = c01 * (1 - fy) + c11 * fy;
    return c0 * (1 - fz) + c1 * fz;
  }

  private detail: ClearAirMask | null = null;

  /** Where the air needs full detail, when clear air is to have less. */
  private clearMask(): ClearAirMask | null {
    const plan = this.grid.clearAir;
    if (!plan) return null;
    this.detail ??= new ClearAirMask(this.grid, plan);
    this.detail.follow(this.fields, this.openK);
    return this.detail;
  }

  /** MUSCL velocity advection on the staggered C-grid. */
  private advectVelocity(dt: number): void {
    musclAdvectVelocity(
      this.grid,
      this.fields,
      dt,
      this.tmpU,
      this.tmpV,
      this.tmpW,
      this.openK,
      !this.nestChild,
      this.clearMask(),
    );
    if (!this.nestChild && !this.grid.wrap) openEdges(this.grid, this.fields, dt, this.openK);
    // No interior wind nudging is applied here. Relaxing quiet cells toward
    // the initial hodograph is a momentum source unrelated to resolved
    // pressure-gradient, Coriolis, friction or boundary forces. Lateral
    // inflow is already prescribed by musclAdvectVelocity().

  }

  /** Flux-form MUSCL scalar advection (θ, qv, condensate). */
  private advectScalars(dt: number): void {
    musclAdvectScalars(
      this.grid,
      this.fields,
      dt,
      {
        th: this.tmp,
        qv: this.tmpQv,
        qc: this.tmpQc,
        qr: this.tmpQr,
        qi: this.tmpQi,
        qs: this.tmpQs,
        qg: this.tmpQg,
        qh: this.tmpQh,
        ni: this.tmpNi,
      },
      this.openK,
      !this.nestChild,
    );
  }

  /**
   * Halve x and y until the coarse grid is at most 16 cells on a side.
   * Density varies only in z, so every level keeps the full column.
   */
  private buildMg(): void {
    const levels: MgLevel[] = [];
    let nx = this.grid.nx;
    let ny = this.grid.ny;
    const nz = this.grid.nz;
    const xExtent = this.grid.xExtent;
    const yExtent = this.grid.yExtent;
    let dx = this.grid.dx;
    let dy = this.grid.dy;
    while (true) {
      const n = nx * ny * nz;
      const fine = levels.length === 0;
      levels.push({
        nx,
        ny,
        nz,
        dx,
        dy,
        n,
        p: fine ? null : new Float32Array(n),
        rhs: fine ? null : new Float32Array(n),
        resid: new Float32Array(n),
      });
      if (Math.min(nx, ny) <= 16) break;
      const nx2 = nx >> 1;
      const ny2 = ny >> 1;
      if (nx2 < 8 || ny2 < 8) break;
      nx = nx2;
      ny = ny2;
      dx = xExtent / nx;
      dy = yExtent / ny;
    }
    this.mgLevels = levels;
  }

  private setLids(): void {
    const { nx, ny, nz } = this.grid;
    const w = this.fields.w;
    const open = this.openK;
    const height = this.heightGrid;
    const nxny = nx * ny;
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      const top = nz * nxny + row;
      for (let i = 0; i < nx; i++) {
        const s = row + i;
        // Preserve kinematic floor flux over unresolved terrain slopes.
        if (!open || !height || height[s] <= 1e-3) {
          w[row + i] = 0;
        }
        w[top + i] = 0;
      }
    }
  }

  /** Write ∇·(ρ₀ u)/Δt into div. Returns max |∇·u| in 1/s. */
  private fillDivergence(invDt: number): number {
    const g = this.grid;
    const { nx, ny, nz, dx, dy, lv } = g;
    const f = this.fields;
    const div = this.div;
    const open = this.openK;
    const nxny = nx * ny;
    const nu = nx + 1;
    const nv = ny + 1;
    const invDx = 1 / dx;
    const invDy = 1 / dy;
    let maxKin = 0;
    for (let k = 0; k < nz; k++) {
      const invDz = 1 / lv.h[k];
      const rho = f.rho0[k];
      const rhowB = f.rho0w[k];
      const rhowT = f.rho0w[k + 1];
      const kBase = k * nxny;
      const ku = k * nu * ny;
      const kv = k * nx * nv;
      const kw = k * nxny;
      const kw1 = (k + 1) * nxny;
      for (let j = 0; j < ny; j++) {
        const ju = ku + j * nu;
        const jv = kv + j * nx;
        const jv1 = kv + (j + 1) * nx;
        const jw = kw + j * nx;
        const jw1 = kw1 + j * nx;
        const row = kBase + j * nx;
        for (let i = 0; i < nx; i++) {
          if (open && k < open[i + j * nx]) {
            div[row + i] = 0;
            continue;
          }
          const du = rho * (f.u[ju + i + 1] - f.u[ju + i]) * invDx;
          const dv = rho * (f.v[jv1 + i] - f.v[jv + i]) * invDy;
          const dw = (rhowT * f.w[jw1 + i] - rhowB * f.w[jw + i]) * invDz;
          const kin = du + dv + dw;
          const ak = kin < 0 ? -kin : kin;
          if (ak > maxKin) maxKin = ak;
          div[row + i] = kin * invDt;
        }
      }
    }
    return maxKin;
  }

  private smoothLevel(
    level: MgLevel,
    p: Float32Array,
    rhs: Float32Array,
    iters: number,
  ): void {
    if (!this.grid.lv.even) {
      this.smoothColumns(level, p, rhs, iters);
      return;
    }
    const { nx, ny, nz, dx, dy } = level;
    const wrap = this.grid.wrap;
    const dx2 = dx * dx;
    const dy2 = dy * dy;
    const dz2 = this.grid.dz * this.grid.dz;
    const rho0 = this.fields.rho0;
    const rho0w = this.fields.rho0w;
    const nxny = nx * ny;

    for (let it = 0; it < iters; it++) {
      for (let k = 0; k < nz; k++) {
        const rho = rho0[k];
        const rhowB = rho0w[k];
        const rhowT = rho0w[k + 1];
        const diag =
          (2 * rho) / dx2 + (2 * rho) / dy2 + rhowT / dz2 + rhowB / dz2;
        const invDiag = 1 / diag;
        const rhoDx = rho / dx2;
        const rhoDy = rho / dy2;
        const rT = rhowT / dz2;
        const rB = rhowB / dz2;
        const kOff = k * nxny;
        const kpOff = k < nz - 1 ? (k + 1) * nxny : kOff;
        const kmOff = k > 0 ? (k - 1) * nxny : kOff;

        if (nx > 2 && ny > 2) {
          for (let j = 1; j < ny - 1; j++) {
            const jOff = kOff + j * nx;
            const jpOff = jOff + nx;
            const jmOff = jOff - nx;
            const jpk = kpOff + j * nx;
            const jmk = kmOff + j * nx;
            for (let i = 1; i < nx - 1; i++) {
              const id = jOff + i;
              const sum =
                rhoDx * (p[id + 1] + p[id - 1]) +
                rhoDy * (p[jpOff + i] + p[jmOff + i]) +
                rT * p[jpk + i] +
                rB * p[jmk + i];
              p[id] = (sum - rhs[id]) * invDiag;
            }
          }
        }

        const relax = (i: number, j: number): void => {
          const ip = nearIdx(i + 1, nx, wrap);
          const im = nearIdx(i - 1, nx, wrap);
          const jp = nearIdx(j + 1, ny, wrap);
          const jm = nearIdx(j - 1, ny, wrap);
          const id = kOff + j * nx + i;
          const sum =
            rhoDx * (p[kOff + j * nx + ip] + p[kOff + j * nx + im]) +
            rhoDy * (p[kOff + jp * nx + i] + p[kOff + jm * nx + i]) +
            rT * p[kpOff + j * nx + i] +
            rB * p[kmOff + j * nx + i];
          p[id] = (sum - rhs[id]) * invDiag;
        };
        for (let i = 0; i < nx; i++) {
          relax(i, 0);
          if (ny > 1) relax(i, ny - 1);
        }
        for (let j = 1; j < ny - 1; j++) {
          relax(0, j);
          if (nx > 1) relax(nx - 1, j);
        }
      }
    }
  }

  /**
   * The same for layers of unequal thickness. Where layers are thin next to the cells' width the pressure is
   * tied together up and down far more tightly than sideways, and passes over single cells would take
   * hundreds of rounds. So every column is solved in one go, every other column first, then the rest.
   */
  private smoothColumns(level: MgLevel, p: Float32Array, rhs: Float32Array, iters: number): void {
    const { nx, ny, nz, dx, dy } = level;
    const wrap = this.grid.wrap;
    const nxny = nx * ny;
    const c = pressureColumn(this.grid.lv, this.fields.rho0, this.fields.rho0w, dx, dy);
    if (this.lineTmp.length < nx * nz) this.lineTmp = new Float64Array(nx * nz);
    const d = this.lineTmp;
    for (let it = 0; it < iters; it++) {
      for (let j = 0; j < ny; j++) {
        const row = j * nx;
        const north = nearIdx(j + 1, ny, wrap) * nx;
        const south = nearIdx(j - 1, ny, wrap) * nx;
        for (let turn = 0; turn < 2; turn++) {
          for (let k = 0; k < nz; k++) {
            const at = k * nxny + row;
            const kn = k * nxny + north;
            const ks = k * nxny + south;
            const { ax, ay, below, inv } = c;
            const line = k * nx;
            for (let i = (j + turn) & 1; i < nx; i += 2) {
              const e = i + 1 < nx ? i + 1 : wrap ? 0 : i;
              const w = i > 0 ? i - 1 : wrap ? nx - 1 : i;
              const s = ax[k] * (p[at + e] + p[at + w]) + ay[k] * (p[kn + i] + p[ks + i]) - rhs[at + i];
              d[line + i] = (k > 0 ? s + below[k] * d[line - nx + i] : s) * inv[k];
            }
          }
          for (let k = nz - 1; k >= 0; k--) {
            const at = k * nxny + row;
            const pull = c.up[k];
            for (let i = (j + turn) & 1; i < nx; i += 2) {
              p[at + i] = k < nz - 1 ? d[k * nx + i] + pull * p[at + nxny + i] : d[k * nx + i];
            }
          }
        }
      }
    }
  }

  private residualLevel(
    level: MgLevel,
    p: Float32Array,
    rhs: Float32Array,
    resid: Float32Array,
  ): void {
    const { nx, ny, nz, dx, dy } = level;
    const { wrap, lv } = this.grid;
    const dx2 = dx * dx;
    const dy2 = dy * dy;
    const rho0 = this.fields.rho0;
    const rho0w = this.fields.rho0w;
    const nxny = nx * ny;
    for (let k = 0; k < nz; k++) {
      const rho = rho0[k];
      const rhowB = rho0w[k];
      const rhowT = rho0w[k + 1];
      const rT = rhowT / (lv.h[k] * lv.hw[k + 1]);
      const rB = rhowB / (lv.h[k] * lv.hw[k]);
      const diag = (2 * rho) / dx2 + (2 * rho) / dy2 + rT + rB;
      const rhoDx = rho / dx2;
      const rhoDy = rho / dy2;
      const kOff = k * nxny;
      const kpOff = k < nz - 1 ? (k + 1) * nxny : kOff;
      const kmOff = k > 0 ? (k - 1) * nxny : kOff;
      for (let j = 0; j < ny; j++) {
        const jp = nearIdx(j + 1, ny, wrap);
        const jm = nearIdx(j - 1, ny, wrap);
        for (let i = 0; i < nx; i++) {
          const ip = nearIdx(i + 1, nx, wrap);
          const im = nearIdx(i - 1, nx, wrap);
          const id = kOff + j * nx + i;
          const sum =
            rhoDx * (p[kOff + j * nx + ip] + p[kOff + j * nx + im]) +
            rhoDy * (p[kOff + jp * nx + i] + p[kOff + jm * nx + i]) +
            rT * p[kpOff + j * nx + i] +
            rB * p[kmOff + j * nx + i];
          resid[id] = rhs[id] - sum + diag * p[id];
        }
      }
    }
  }

  /** Average each 2×2 (or edge) block of residual onto the coarse cell. */
  private restrictResidual(fine: MgLevel, coarse: MgLevel): void {
    const acc = coarse.rhs!;
    const wgt = coarse.resid;
    acc.fill(0);
    wgt.fill(0);
    const { nx, ny, nz } = fine;
    const nxc = coarse.nx;
    const nyc = coarse.ny;
    const nxny = nx * ny;
    const cnxny = nxc * nyc;
    const src = fine.resid;
    for (let k = 0; k < nz; k++) {
      const fBase = k * nxny;
      const cBase = k * cnxny;
      for (let j = 0; j < ny; j++) {
        const jc = j >> 1 < nyc ? j >> 1 : nyc - 1;
        const row = fBase + j * nx;
        const cRow = cBase + jc * nxc;
        for (let i = 0; i < nx; i++) {
          const ic = i >> 1 < nxc ? i >> 1 : nxc - 1;
          const idc = cRow + ic;
          acc[idc] += src[row + i];
          wgt[idc] += 1;
        }
      }
    }
    for (let id = 0; id < coarse.n; id++) {
      acc[id] = wgt[id] > 0 ? acc[id] / wgt[id] : 0;
    }
  }

  private prolongAdd(coarse: MgLevel, fineP: Float32Array, fine: MgLevel): void {
    const cp = coarse.p!;
    const wrap = this.grid.wrap;
    const { nx, ny, nz } = fine;
    const nxc = coarse.nx;
    const nyc = coarse.ny;
    const nxny = nx * ny;
    const cnxny = nxc * nyc;
    for (let k = 0; k < nz; k++) {
      const fBase = k * nxny;
      const cBase = k * cnxny;
      for (let j = 0; j < ny; j++) {
        const y = j * 0.5;
        let jc0 = y | 0;
        let fy = y - jc0;
        if (jc0 >= nyc - 1) {
          jc0 = nyc - 1;
          if (!wrap) fy = 0;
        }
        const jc1 = nearIdx(jc0 + 1, nyc, wrap);
        const row0 = cBase + jc0 * nxc;
        const row1 = cBase + jc1 * nxc;
        const fRow = fBase + j * nx;
        const omfy = 1 - fy;
        for (let i = 0; i < nx; i++) {
          const x = i * 0.5;
          let ic0 = x | 0;
          let fx = x - ic0;
          if (ic0 >= nxc - 1) {
            ic0 = nxc - 1;
            if (!wrap) fx = 0;
          }
          const ic1 = nearIdx(ic0 + 1, nxc, wrap);
          const omx = 1 - fx;
          fineP[fRow + i] +=
            cp[row0 + ic0] * omx * omfy +
            cp[row0 + ic1] * fx * omfy +
            cp[row1 + ic0] * omx * fy +
            cp[row1 + ic1] * fx * fy;
        }
      }
    }
  }

  private vcycle(levelIndex: number): void {
    const level = this.mgLevels[levelIndex];
    const p = levelIndex === 0 ? this.fields.p : level.p!;
    const rhs = levelIndex === 0 ? this.div : level.rhs!;
    const coarsest = levelIndex === this.mgLevels.length - 1;
    if (coarsest) {
      if (levelIndex > 0) p.fill(0);
      this.smoothLevel(level, p, rhs, 8);
      return;
    }
    // Two is what 8 rounds on the graphics card are worth here.
    const rounds = Math.max(1, Math.round(pressureRounds(this.grid.lv.plan) / 4));
    this.smoothLevel(level, p, rhs, rounds);
    this.residualLevel(level, p, rhs, level.resid);
    const coarse = this.mgLevels[levelIndex + 1];
    this.restrictResidual(level, coarse);
    coarse.p!.fill(0);
    this.vcycle(levelIndex + 1);
    this.prolongAdd(coarse, p, level);
    this.smoothLevel(level, p, rhs, rounds);
  }

  private correctVelocity(dt: number): void {
    const g = this.grid;
    const { nx, ny, nz, dx, dy, lv } = g;
    const f = this.fields;
    const p = f.p;
    const open = this.openK;
    const nxny = nx * ny;
    const nu = nx + 1;
    const nv = ny + 1;
    const invDx = dt / dx;
    const invDy = dt / dy;
    for (let k = 0; k < nz; k++) {
      const kBase = k * nxny;
      const ku = k * nu * ny;
      const kv = k * nx * nv;
      for (let j = 0; j < ny; j++) {
        const row = kBase + j * nx;
        const ju = ku + j * nu;
        for (let i = g.wrap ? 0 : 1; i < nx; i++) {
          const iW = g.nearI(i - 1);
          if (open && (k < open[i + j * nx] || k < open[iW + j * nx])) {
            f.u[ju + i] = 0;
            continue;
          }
          f.u[ju + i] -= (p[row + i] - p[row + iW]) * invDx;
        }
      }
      for (let j = g.wrap ? 0 : 1; j < ny; j++) {
        const jS = g.nearJ(j - 1);
        const row = kBase + j * nx;
        const rowB = kBase + jS * nx;
        const jv = kv + j * nx;
        for (let i = 0; i < nx; i++) {
          if (open && (k < open[i + j * nx] || k < open[i + jS * nx])) {
            f.v[jv + i] = 0;
            continue;
          }
          f.v[jv + i] -= (p[row + i] - p[rowB + i]) * invDy;
        }
      }
    }
    for (let k = 1; k < nz; k++) {
      const invDz = dt / lv.hw[k];
      const rowK = k * nxny;
      const rowB = (k - 1) * nxny;
      const kw = k * nxny;
      for (let j = 0; j < ny; j++) {
        const rj = rowK + j * nx;
        const rb = rowB + j * nx;
        const wj = kw + j * nx;
        for (let i = 0; i < nx; i++) {
          // Face at openK is the terrain surface — leave its kinematic value.
          if (open && k <= open[i + j * nx]) {
            if (k < open[i + j * nx]) f.w[wj + i] = 0;
            continue;
          }
          f.w[wj + i] -= (p[rj + i] - p[rb + i]) * invDz;
        }
      }
    }
    joinFaces(g, f.u, f.v);
    fillHillWind(this.grid, this.fields, this.openK, this.stillHills);
  }

  /**
   * Anelastic projection: ∇·(ρ₀ ∇π) = ∇·(ρ₀ u*)/Δt, then u -= Δt ∇π.
   * One xy multigrid V-cycle, warm-started from the previous π.
   * A second cycle runs when the divergence is still large.
   */
  /** Divergence on the 2x-coarser grid, sampled from the fine winds. */
  private fillCoarseDivergence(coarse: MgLevel, invDt: number): void {
    const f = this.fields;
    const fineNx = this.grid.nx;
    const fineNy = this.grid.ny;
    const { nx, ny, nz, dx, dy } = coarse;
    const rhs = coarse.rhs!;
    const nu = fineNx + 1;
    const nv = fineNy + 1;
    const nxnyF = fineNx * fineNy;
    const u = f.u;
    const v = f.v;
    const w = f.w;
    const invDx = 1 / dx;
    const invDy = 1 / dy;
    const uSj = nu;
    const vSj = fineNx;
    const vSk = fineNx * nv;
    for (let k = 0; k < nz; k++) {
      const invDz = 1 / this.grid.lv.h[k];
      const rho = f.rho0[k];
      const rhowB = f.rho0w[k];
      const rhowT = f.rho0w[k + 1];
      const uK = k * uSj * fineNy;
      const vK = k * vSk;
      const wK = k * nxnyF;
      const wK1 = (k + 1) * nxnyF;
      const cBase = k * nx * ny;
      for (let J = 0; J < ny; J++) {
        const j0 = J * 2;
        const j1 = j0 + 1 < fineNy ? j0 + 1 : j0;
        const jTop = j0 + 2 <= fineNy ? j0 + 2 : fineNy;
        const row = cBase + J * nx;
        const u0 = uK + j0 * uSj;
        const u1 = uK + j1 * uSj;
        const v0 = vK + j0 * vSj;
        const v1 = vK + jTop * vSj;
        const wb = wK + j0 * fineNx;
        const wb1 = wK + j1 * fineNx;
        const wt = wK1 + j0 * fineNx;
        const wt1 = wK1 + j1 * fineNx;
        for (let I = 0; I < nx; I++) {
          const i0 = I * 2;
          const i1 = i0 + 1 < fineNx ? i0 + 1 : i0;
          const uL = 0.5 * (u[u0 + i0] + u[u1 + i0]);
          const uR = 0.5 * (u[u0 + i0 + 2] + u[u1 + i0 + 2]);
          const vB = 0.5 * (v[v0 + i0] + v[v0 + i1]);
          const vT = 0.5 * (v[v1 + i0] + v[v1 + i1]);
          const wB = 0.25 * (w[wb + i0] + w[wb + i1] + w[wb1 + i0] + w[wb1 + i1]);
          const wT = 0.25 * (w[wt + i0] + w[wt + i1] + w[wt1 + i0] + w[wt1 + i1]);
          rhs[row + I] =
            (rho * (uR - uL) * invDx +
              rho * (vT - vB) * invDy +
              (rhowT * wT - rhowB * wB) * invDz) *
            invDt;
        }
      }
    }
  }

  private project(dt: number): void {
    const invDt = 1 / Math.max(1e-6, dt);
    this.setLids();
    const levels = this.mgLevels;
    // Coarse V-cycle is a warm start for π only — never correct velocity
    // with it first. Correcting before the fine solve applied ∇π twice and
    // crushed buoyant updrafts.
    if (
      levels.length > 1 &&
      levels[0].nx >= 48 &&
      levels[0].ny >= 48 &&
      (levels[0].nx & 1) === 0 &&
      (levels[0].ny & 1) === 0
    ) {
      const coarse = levels[1];
      this.fillCoarseDivergence(coarse, invDt);
      coarse.p!.fill(0);
      this.vcycle(1);
      this.fields.p.fill(0);
      this.prolongAdd(coarse, this.fields.p, levels[0]);
    }
    // RHS from the still-uncorrected u*; refine π then correct once.
    const max0 = this.fillDivergence(invDt);
    this.vcycle(0);
    this.correctVelocity(dt);
    this.setLids();
    if (max0 > 0.05) {
      const max1 = this.fillDivergence(invDt);
      if (max1 > 0.05 && max1 > 0.5 * max0) {
        // Residual correction δπ only — do not re-apply the first π.
        const saved = this.tmp;
        saved.set(this.fields.p);
        this.fields.p.fill(0);
        this.vcycle(0);
        this.correctVelocity(dt);
        const p = this.fields.p;
        for (let i = 0; i < p.length; i++) p[i] += saved[i];
        this.setLids();
      }
    }
  }

  /**
   * Keep vapor from raining the sounding dry or going supersaturated forever.
   * Low-level floors only — mid/upper dry slots between towers must survive.
   */
  private enforceMoistureBounds(): void {
    const g = this.grid;
    const f = this.fields;
    const { nx, ny, nz, lv } = g;
    const floorFrac = Math.max(0.05, Math.min(0.6, getAdvanced().qvFloorFrac));
    const kFloorMax = Math.min(nz - 1, Math.ceil(lv.faceOf(3500)));
    const ceiling = vapourCeiling(f);
    for (let k = 0; k < nz; k++) {
      const qFloor =
        k <= kFloorMax ? Math.max(1e-6, f.qv0[k] * floorFrac) : 0;
      const p = f.p0[k];
      const exner = exnerFromP(p);
      for (let id = k * nx * ny, end = id + nx * ny; id < end; id++) {
        // Ceiling vs local T — never use sounding qs or warm bubbles cannot
        // hold the moisture they need to condense into towers.
        const T = f.theta[id] * exner;
        if (!belowSaturation(f.qv[id], T, p, 1)) {
          const qsLoc = Math.max(1e-6, qsat(T, p));
          if (f.qv[id] > qsLoc * ceiling) f.qv[id] = qsLoc * ceiling;
        }
        if (qFloor > 0 && f.qv[id] < qFloor) {
          const hydro =
            f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
          if (hydro < 5e-4) f.qv[id] = qFloor;
        }
        if (f.qv[id] < 0) f.qv[id] = 0;
      }
    }
  }

  private applySponge(dt: number): void {
    const g = this.grid;
    const { nx, ny, nz } = g;
    const f = this.fields;

    const sponge = getAdvanced().spongeStrength;
    // Upper lid sponge (cell centers for θ/qv; faces for wind)
    const kSponge = g.lv.rung(0.75);
    for (let k = kSponge; k < nz; k++) {
      const t = g.lv.underLid(k);
      // A long coarse-grid step must relax toward the base state. The old
      // rate*dt form goes past 1 and flips the wind.
      const damp = 1 - Math.exp(-0.05 * t * t * dt * sponge);
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const id = g.idx(i, j, k);
          f.theta[id] += (f.theta0[k] - f.theta[id]) * damp * 0.5;
          // Moisture must restore too — otherwise the top of the sounding
          // rains out and never recovers.
          f.qv[id] += (f.qv0[k] - f.qv[id]) * damp * 0.5;
          if (f.qv[id] < 0) f.qv[id] = 0;
        }
        for (let i = 0; i <= nx; i++) {
          const id = g.uIdx(i, j, k);
          f.u[id] += (f.u0[k] - f.u[id]) * damp;
        }
      }
      for (let j = 0; j <= ny; j++) {
        for (let i = 0; i < nx; i++) {
          const id = g.vIdx(i, j, k);
          f.v[id] += (f.v0[k] - f.v[id]) * damp;
        }
      }
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          f.w[g.wIdx(i, j, k)] *= 1 - damp;
          f.w[g.wIdx(i, j, k + 1)] *= 1 - damp;
        }
      }
    }

    // Lateral rim: damp only normal winds / w so reflections stay quiet.
    // Do NOT wipe hydrometeors or θ/qv — the old 4-cell condensate sponge
    // carved an empty weather-free frame (~50–70 km) around the whole domain.
    const rim = g.wrap ? 0 : Math.min(2, Math.max(1, Math.floor(Math.min(nx, ny) / 32)));
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const di = Math.min(i, nx - 1 - i);
        const dj = Math.min(j, ny - 1 - j);
        const dEdge = Math.min(di, dj);
        if (dEdge >= rim) continue;
        const t = 1 - dEdge / rim;
        const damp = Math.min(0.45, 0.06 * t * t * dt * sponge);
        if (damp <= 0) continue;
        for (let k = 0; k < nz; k++) {
          f.w[g.wIdx(i, j, k)] *= 1 - damp;
          f.w[g.wIdx(i, j, k + 1)] *= 1 - damp;
          // openEdges() owns the outer wind faces, except in a nest.
          if (!this.nestChild) continue;
          if (di <= dj) {
            const iu = i === 0 ? 0 : i === nx - 1 ? nx : i;
            if (i === 0 || i === nx - 1) {
              const target = f.u0[k];
              f.u[g.uIdx(iu, j, k)] +=
                (target - f.u[g.uIdx(iu, j, k)]) * damp;
            }
          } else {
            const jv = j === 0 ? 0 : j === ny - 1 ? ny : j;
            if (j === 0 || j === ny - 1) {
              const target = f.v0[k];
              f.v[g.vIdx(i, jv, k)] +=
                (target - f.v[g.vIdx(i, jv, k)]) * damp;
            }
          }
        }
      }
    }

    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        f.w[g.wIdx(i, j, 0)] = 0;
        f.w[g.wIdx(i, j, nz)] = 0;
      }
    }
  }

  /**
   * Pack the volumetric-cloud field.
   * Axes match the world box: X = east, Y = up, Z = south (north is −Z,
   * so grid j = ny−1 is texture Z = 0).
   * R = cloud liquid opacity (MeteoLAB cloudOpacity of qc),
   * G = cold opacity (ice cloud, plus a snow curtain that shows at a few 0.01 g/kg),
   * B = rain ((qr/0.0015)^0.65 → 1.0 so drizzle still curtains).
   * A = hail core (qh / 2 g kg⁻¹, compressed). Particles and the cloud shader
   * read A on its own so hail is not smeared into the ice anvil.
   */
  packVolumeRGBA(out: Uint8Array): void {
    if (this.child) {
      this.child.packVolumeRGBA(out);
      return;
    }
    const f = this.fields;
    const { nx, ny, nz, n, lv } = this.grid;
    // Between stock MeteoLAB (too binary) and over-soft (invisible thin decks).
    const cloudOpacity = (c: number): number =>
      c > 2.5e-5 ? 1 - Math.exp(-(c - 2.5e-5) / 6e-4) : 0;
    // Ice/snow/graupel/hail extinction weights vs liquid (MeteoLAB ICE/SNOW/RIMER).
    const coldOpacity = (id: number): number => {
      const iceCloud = cloudOpacity(0.25 * f.qi[id]);
      const qs = f.qs[id];
      const snow = qs > 1e-8 ? Math.min(1, Math.pow(qs / 0.00015, 0.55)) : 0;
      const graupel = cloudOpacity(0.2 * f.qg[id]);
      return Math.min(1, iceCloud + snow * 0.85 + graupel);
    };
    // Rain channel saturates near 1.5 g/kg. M^0.65 boosts drizzle so a few-dBZ
    // shaft still packs a transparent curtain instead of vanishing to 0.
    const rainUnit = 0.0015;
    const byte01 = (v: number): number => {
      if (v <= 0) return 0;
      const x = v * 255;
      return x >= 255 ? 255 : x | 0;
    };
    const rainByte = (qr: number): number => {
      if (qr <= 0) return 0;
      const x = Math.pow(qr / rainUnit, 0.65) * 255;
      return x >= 255 ? 255 : x | 0;
    };
    // Hail core. 2 g/kg reads as a solid core; lighter hail stays translucent.
    const hailByte = (qh: number): number => {
      if (qh <= 1e-7) return 0;
      const x = Math.pow(qh / 0.0008, 0.65) * 255;
      return x >= 255 ? 255 : x | 0;
    };
    const write = (id: number, _k: number, o: number): void => {
      out[o] = byte01(cloudOpacity(f.qc[id]));
      out[o + 1] = byte01(coldOpacity(id));
      out[o + 2] = rainByte(f.qr[id]);
      out[o + 3] = hailByte(f.qh[id]);
    };
    // Cells inside a hill repeat the lowest open one, so the picture does not fade out at the slope.
    const open = this.openK;
    if (lv.even && out.length >= n * 4) {
      for (let k = 0; k < nz; k++) {
        for (let j = 0; j < ny; j++) {
          const row = k + nz * (ny - 1 - j);
          for (let i = 0; i < nx; i++) {
            const ko = open ? Math.max(k, open[i + nx * j]) : k;
            write(i + nx * (j + ny * ko), k, (i + nx * row) * 4);
          }
        }
      }
      return;
    }
    const d = volumeDisplaySize(nx, ny, nz, lv);
    if (!lv.even) {
      restack(lv, d, out, (o, i, j, k) => {
        const is = Math.min(nx - 1, i * d.sx);
        const js = Math.min(ny - 1, j * d.sy);
        write(is + nx * (js + ny * (open ? Math.max(k, open[is + nx * js]) : k)), k, o);
      }, (tmp) => (out = tmp));
      return;
    }
    for (let k = 0; k < d.nz; k++) {
      const ks = Math.min(nz - 1, k * d.sz);
      for (let j = 0; j < d.ny; j++) {
        const js = Math.min(ny - 1, j * d.sy);
        const row = k + d.nz * (d.ny - 1 - j);
        for (let i = 0; i < d.nx; i++) {
          const is = Math.min(nx - 1, i * d.sx);
          const ko = open ? Math.max(ks, open[is + nx * js]) : ks;
          write(is + nx * (js + ny * ko), ks, (i + d.nx * row) * 4);
        }
      }
    }
  }

  /**
   * Persistent charge: non-inductive graupel–ice charging, slow advection,
   * graupel sedimentation, and weak recombination. The 2D flash field is
   * only a recent-discharge diagnostic (updated when a flash fires).
   */
  private updateCharge(dt: number): void {
    if (dt <= 0) return;
    const { nx, ny, nz, dx, dy, lv } = this.grid;
    const f = this.fields;
    const nxny = nx * ny;
    const q = this.charge;
    const dest = this.tmpCharge;
    const S = getAdvanced();
    const recomb = Math.exp(-dt / (600 / Math.max(0.3, S.recombination)));
    const T_REV = 258.15;
    const T_MELT = 273.15;
    const CAP = S.chargeCap;
    let charged = false;

    for (let k = 0; k < nz; k++) {
      const p = f.p0[k];
      const kBase = k * nxny;
      for (let j = 0; j < ny; j++) {
        const row = kBase + j * nx;
        for (let i = 0; i < nx; i++) {
          const id = row + i;
          let c = q[id] * recomb;
          const rimer = f.qg[id] + f.qh[id];
          const ice = f.qi[id] + 0.7 * f.qs[id];
          if (rimer > 1e-6 && ice > 5e-8) {
            const T = TFromTheta(f.theta[id], p);
            if (T < T_MELT) {
              const rimerN = Math.min(1, rimer / 2e-3);
              const iceN = Math.min(1, ice / 4e-4);
              const lwcN = Math.min(1, f.qc[id] / 5e-4);
              const mag =
                1.1 *
                S.chargeRate *
                rimerN *
                iceN *
                (0.25 + 0.75 * lwcN) *
                dt;
              if (T < T_REV) {
                c -= mag * 0.58;
                if (k + 1 < nz) q[id + nxny] += mag * 0.48;
                else c += mag * 0.2;
              } else {
                c += mag * 0.58;
                if (k + 1 < nz) q[id + nxny] -= mag * 0.48;
              }
            }
          }
          q[id] = c;
          if (c !== 0) charged = true;
        }
      }
    }
    if (!charged) {
      // No charge anywhere, so there is none to carry about.
      const fade = Math.exp(-dt / Math.max(60, S.flashDecay));
      this.chargeCol.fill(0);
      for (let ij = 0; ij < nx * ny; ij++) this.flash[ij] *= fade;
      return;
    }

    const u = f.u;
    const v = f.v;
    const w = f.w;
    const nu = nx + 1;
    const nv = ny + 1;
    const invDx = dt / dx;
    const invDy = dt / dy;
    const xMax = nx - 1;
    const yMax = ny - 1;
    for (let k = 0; k < nz; k++) {
      const invDz = dt / lv.h[k];
      const kBase = k * nxny;
      const ku = k * nu * ny;
      const kv = k * nx * nv;
      for (let j = 0; j < ny; j++) {
        const row = kBase + j * nx;
        const ju = ku + j * nu;
        const jv = kv + j * nx;
        const jv1 = kv + (j + 1) * nx;
        const jw = kBase + j * nx;
        const jw1 = kBase + nxny + j * nx;
        for (let i = 0; i < nx; i++) {
          const uu = 0.5 * (u[ju + i] + u[ju + i + 1]);
          const vv = 0.5 * (v[jv + i] + v[jv1 + i]);
          const ww = 0.5 * (w[jw + i] + w[jw1 + i]);
          const x = i - uu * invDx;
          const y = j - vv * invDy;
          const z = k - ww * invDz;
          dest[row + i] =
            !this.grid.wrap && (x < 0 || x > xMax || y < 0 || y > yMax)
              ? 0
              : this.sampleField(q, x, y, z);
        }
      }
    }
    q.set(dest);

    dest.set(q);
    for (let k = 1; k < nz; k++) {
      const rho = f.rho0[k];
      const kBase = k * nxny;
      const kDown = (k - 1) * nxny;
      for (let j = 0; j < ny; j++) {
        const row = kBase + j * nx;
        const down = kDown + j * nx;
        for (let i = 0; i < nx; i++) {
          const id = row + i;
          const rimer = f.qg[id] + f.qh[id];
          if (rimer < 1e-7) continue;
          const vt = graupelFallSpeed(rimer, rho);
          if (vt <= 0) continue;
          const ice = f.qi[id] + f.qs[id];
          const fracG = rimer / (rimer + ice + 1e-9);
          const moved = q[id] * Math.min(0.9, (vt * dt) / lv.h[k]) * fracG;
          dest[id] -= moved;
          dest[down + i] += moved;
        }
      }
    }
    q.set(dest);

    const flashDecay = Math.exp(-dt / Math.max(60, getAdvanced().flashDecay));
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const ij = i + j * nx;
        let peak = 0;
        for (let k = 0; k < nz; k++) {
          const c = q[ij + k * nxny];
          if (c > CAP) q[ij + k * nxny] = CAP;
          else if (c < -CAP) q[ij + k * nxny] = -CAP;
          const a = Math.abs(q[ij + k * nxny]);
          if (a > peak) peak = a;
        }
        this.chargeCol[ij] = peak;
        this.flash[ij] *= flashDecay;
      }
    }
  }

  /**
   * Discrete flashes from the charge field.
   * `dt` is wall seconds, so bolts appear at every sim speed.
   * A strong +CG can also carry a sprite.
   */
  /** Flashes for the grid the 3D view is showing. */
  rollDisplayLightning(dt: number): LightningStrike[] {
    return (this.child ?? this).rollLightning(dt);
  }

  /** Storm columns that can flash, for wall-clock spawning on the display thread. */
  sampleDisplayLightning(): LightningCandidate[] {
    return (this.child ?? this).assignStormCandidates();
  }

  private assignStormCandidates(): LightningCandidate[] {
    const assigned = assignStormLightning(
      this.grid,
      this.collectLightningCandidates(),
      this.stormLightningMemory,
    );
    this.stormLightningMemory = assigned.memory;
    this.lightningActivity = assigned.product;
    return assigned.candidates;
  }

  rollLightning(dt: number): LightningStrike[] {
    if (dt <= 0) return [];
    const hits = rollStormFlashes(
      assignStormLightning(this.grid, this.collectLightningCandidates(), []).candidates,
      dt,
    );
    return this.commitLightningHits(hits);
  }

  private collectLightningCandidates(): LightningCandidate[] {
    const lightningTog = getToggles();
    if (!lightningTog.enableLightning) return [];
    const { nx, ny, nz, dx, dy, lv } = this.grid;
    const f = this.fields;
    const nxny = nx * ny;
    const q = this.charge;
    const hits: LightningCandidate[] = [];
    const flashRate = thunderstormFlashRates(this.grid, f);

    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const ij = i + j * nx;
        const rate = flashRate[ij];
        if (rate < 0.4) continue;
        if (this.chargeCol[ij] < getAdvanced().flashThreshold) continue;

        let qLower = 0;
        let qMid = 0;
        let qUpper = 0;
        let kNeg = 0;
        let minQ = 0;
        let kPosU = 0;
        let maxQu = 0;
        let kPosL = 0;
        let maxQl = 0;
        let topK = 1;
        let wMax = 0;
        let shaft = 0;
        for (let k = 1; k < nz - 1; k++) {
          const id = ij + k * nxny;
          const T = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
          const c = q[id];
          const cond =
            f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
          if (cond > 1e-4) topK = k;
          const ww = 0.5 * (f.w[id] + f.w[id + nxny]);
          if (ww > wMax) wMax = ww;
          if (T > -8) {
            qLower += c;
            if (c > maxQl) {
              maxQl = c;
              kPosL = k;
            }
            shaft += f.qr[id] + f.qg[id] + f.qh[id];
          } else if (T > -28) {
            qMid += c;
            if (c < minQ) {
              minQ = c;
              kNeg = k;
            }
          } else {
            qUpper += c;
            if (c > maxQu) {
              maxQu = c;
              kPosU = k;
            }
          }
        }
        if (!kNeg) kNeg = Math.max(1, lv.rung(0.4));
        if (!kPosU) kPosU = Math.max(kNeg + 1, Math.min(nz - 2, topK));
        if (!kPosL) kPosL = Math.max(1, lv.even ? Math.floor(kNeg * 0.45) : Math.floor(lv.faceOf(0.45 * lv.zc[kNeg])));

        let anvil = 0;
        const anvilGate = lightningTog.enableAnvilLightning
          ? 0.3 / Math.max(0.25, getAdvanced().anvilBias)
          : 1e9;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (!di && !dj) continue;
            const ni = i + di;
            const nj = j + dj;
            if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
            if (this.chargeCol[ni + nj * nx] > anvilGate) anvil++;
          }
        }

        const H = Math.max(800, Math.abs(lv.zc[kPosU] - lv.zc[kNeg]));
        const zMid = Math.max(800, lv.zc[kNeg]);
        const zAnvil = Math.max(1200, lv.zc[kPosU]);
        const eIc = (Math.abs(qUpper - qMid) / (H * H)) * 4e6;
        const eNeg =
          minQ < -1 && shaft > 2e-4
            ? (Math.abs(qMid) / (zMid * zMid)) * 3e6
            : 0;
        let ePos = 0;
        if (maxQu > 1.2 && (wMax < 14 || anvil >= 2 || maxQl > 2)) {
          ePos = (Math.abs(qUpper) / (zAnvil * zAnvil)) * 2.2e6;
        }
        if (maxQl > 3 && minQ > -2) {
          ePos = Math.max(ePos, (maxQl / (zMid * zMid)) * 2e6);
        }
        const eSpi =
          qUpper > 1.2 && anvil >= 2 && wMax < 16 ? qUpper * anvil * 0.2 : 0;
        const eBest = Math.max(eIc, eNeg, ePos, eSpi);
        if (eBest < 0.6) continue;

        const cg = Math.max(0.2, getAdvanced().cgFraction);
        const wIc = lightningTog.enableIC ? (eIc * 0.22) / cg : 0;
        const wNeg = lightningTog.enableCG ? eNeg * 2.15 * cg : 0;
        const wPos = lightningTog.enableCG ? ePos * 1.4 * cg : 0;
        const wSpi = lightningTog.enableSpider
          ? eSpi * 1.7 * getAdvanced().anvilBias
          : 0;
        if (wIc + wNeg + wPos + wSpi <= 0) continue;
        const tot = wIc + wNeg + wPos + wSpi;
        let r = Math.random() * Math.max(1e-6, tot);
        let kind: LightningKind = "ic";
        let polarity: 1 | -1 = qUpper >= -qMid ? 1 : -1;
        let k = kNeg;
        let endI = i;
        let endJ = j;
        let endK = Math.max(kNeg + 4, kPosU, Math.min(nz - 2, topK));
        const clampI = (v: number) => Math.max(0, Math.min(nx - 1, v));
        const clampJ = (v: number) => Math.max(0, Math.min(ny - 1, v));
        const stepAway = (minCells: number, extra: number) =>
          stepBoltAway(i, j, nx, ny, dx, dy, minCells, extra);
        const cloudyCell = (ii: number, jj: number, kk: number) => {
          const id = ii + nx * (jj + ny * kk);
          return (
            f.qc[id] > 2.5e-5 ||
            f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id] > 3e-5 ||
            f.qr[id] > 2e-5
          );
        };
        const cloudyCol = (ii: number, jj: number) => {
          for (let kk = 1; kk < nz - 1; kk++) {
            if (cloudyCell(ii, jj, kk)) return true;
          }
          return false;
        };
        const cloudLevel = (ii: number, jj: number, prefer: number) => {
          let best = prefer;
          let bestD = 1e9;
          for (let kk = 1; kk < nz - 1; kk++) {
            if (!cloudyCell(ii, jj, kk)) continue;
            const d = Math.abs(kk - prefer);
            if (d < bestD) {
              best = kk;
              bestD = d;
            }
          }
          return best;
        };
        r -= wIc;
        if (r > 0) {
          r -= wNeg;
          if (r <= 0) {
            // Both are rare: a strike that breaks up into beads, or that the wind blows sideways between its strokes.
            const rare = Math.random();
            kind = rare < 0.03 ? "bead" : rare < 0.08 ? "ribbon" : "negcg";
            polarity = -1;
            k = kNeg;
            endK = 1;
          } else {
            r -= wPos;
            if (r <= 0) {
              polarity = 1;
              k = Math.max(kPosU, Math.min(nz - 2, topK), kNeg + 5);
              endK = 1;
              if ((anvil >= 1 || wMax < 12) && Math.random() < 0.82) {
                kind = "anvil";
                const far = stepAway(3, 4);
                endI = far.i;
                endJ = far.j;
              } else {
                kind = "poscg";
                const ground = stepAway(1, 2);
                endI = ground.i;
                endJ = ground.j;
              }
            } else {
              kind = "spider";
              polarity = 1;
              k = Math.max(kPosU, Math.min(nz - 2, topK));
              endK = k;
              const crawl = stepAway(4, 5);
              let ci = i;
              let cj = j;
              const di = Math.sign(crawl.i - i) || (Math.random() < 0.5 ? -1 : 1);
              const dj = Math.sign(crawl.j - j) || (Math.random() < 0.5 ? -1 : 1);
              const steps = Math.max(
                3,
                Math.round(Math.hypot(crawl.i - i, crawl.j - j)),
              );
              for (let s = 0; s < steps; s++) {
                let bestI = ci;
                let bestJ = cj;
                let bestC = -1e9;
                for (let oj = -1; oj <= 1; oj++) {
                  for (let oi = -1; oi <= 1; oi++) {
                    const ni = clampI(ci + di + oi);
                    const nj = clampJ(cj + dj + oj);
                    if (ni === ci && nj === cj) continue;
                    if (!cloudyCol(ni, nj)) continue;
                    const cq = q[ni + nx * (nj + ny * k)];
                    if (cq > bestC) {
                      bestC = cq;
                      bestI = ni;
                      bestJ = nj;
                    }
                  }
                }
                if (bestI === ci && bestJ === cj) break;
                ci = bestI;
                cj = bestJ;
              }
              endI = ci;
              endJ = cj;
            }
          }
        } else if (wMax > 10 && topK > kNeg + 2 && Math.random() < 0.08) {
          kind = "ca";
          polarity = qUpper >= -qMid ? 1 : -1;
          k = Math.max(kNeg, Math.min(nz - 3, topK));
          endK = Math.min(nz - 2, k + 3 + Math.floor(Math.random() * 3));
          const air = stepAway(1, 1);
          endI = air.i;
          endJ = air.j;
        } else {
          const icEnd = Math.random() < 0.62 ? stepAway(2, 3) : stepAway(1, 3);
          endI = icEnd.i;
          endJ = icEnd.j;
        }

        const held = holdBoltInCloud(i, j, endI, endJ, cloudyCol);
        endI = held.i;
        endJ = held.j;
        k = cloudLevel(i, j, k);
        if (!isCgKind(kind)) endK = cloudLevel(endI, endJ, endK);

        hits.push({
          i,
          j,
          k,
          endI,
          endJ,
          endK,
          kind,
          polarity,
          score: eBest,
          rate,
          stormId: 0,
          product: rate,
        });
      }
    }

    return hits;
  }

  private commitLightningHits(
    hits: {
      i: number;
      j: number;
      k: number;
      endI: number;
      endJ: number;
      endK: number;
      kind: LightningKind;
      polarity: 1 | -1;
      score: number;
    }[],
  ): LightningStrike[] {
    const lightningTog = getToggles();
    const { nx, nz } = this.grid;
    const out: LightningStrike[] = [];
    for (const hit of hits) {
      const frac =
        hit.kind === "ic"
          ? 0.45
          : hit.kind === "ca"
            ? 0.35
            : hit.kind === "negcg" || hit.kind === "bead" || hit.kind === "ribbon"
              ? 0.55
              : hit.kind === "poscg" || hit.kind === "anvil"
                ? 0.5
                : 0.4;
      this.neutralizeCharge(
        hit.i,
        hit.j,
        hit.k,
        hit.endI,
        hit.endJ,
        hit.endK,
        frac,
      );
      const ij = hit.i + hit.j * nx;
      this.flash[ij] += Math.min(18, 5 + hit.score);
      out.push({
        i: hit.i,
        j: hit.j,
        k: hit.k,
        kind: hit.kind,
        polarity: hit.polarity,
        endI: hit.endI,
        endJ: hit.endJ,
        endK: hit.endK,
      });
      if (
        lightningTog.enableSprites &&
        (hit.kind === "poscg" || hit.kind === "anvil") &&
        hit.score > 8 &&
        Math.random() < 0.08
      ) {
        out.push({
          i: hit.i,
          j: hit.j,
          k: Math.min(nz - 2, hit.k),
          kind: "sprite",
          polarity: 1,
          endI: hit.i,
          endJ: hit.j,
          endK: nz - 2,
        });
      }
    }
    return out;
  }

  /** Reduce |charge| in a Gaussian neighborhood along a channel path. */
  private neutralizeCharge(
    i0: number,
    j0: number,
    k0: number,
    i1: number,
    j1: number,
    k1: number,
    fraction: number,
  ): void {
    const { nx, ny, nz } = this.grid;
    const nxny = nx * ny;
    const steps = Math.max(
      8,
      Math.abs(k1 - k0) + Math.abs(i1 - i0) + Math.abs(j1 - j0),
    );
    const frac = Math.min(0.85, Math.max(0.1, fraction));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const ic = Math.round(i0 + (i1 - i0) * t);
      const jc = Math.round(j0 + (j1 - j0) * t);
      const kc = Math.round(k0 + (k1 - k0) * t);
      for (let dk = -1; dk <= 1; dk++) {
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            const i = ic + di;
            const j = jc + dj;
            const k = kc + dk;
            if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) {
              continue;
            }
            const w = Math.exp(-0.5 * (di * di + dj * dj + dk * dk));
            this.charge[i + nx * (j + ny * k)] *= 1 - frac * w;
          }
        }
      }
    }
    for (let j = Math.max(0, j0 - 1); j <= Math.min(ny - 1, j0 + 1); j++) {
      for (let i = Math.max(0, i0 - 1); i <= Math.min(nx - 1, i0 + 1); i++) {
        let peak = 0;
        const ij = i + j * nx;
        for (let k = 0; k < nz; k++) {
          const a = Math.abs(this.charge[ij + k * nxny]);
          if (a > peak) peak = a;
        }
        this.chargeCol[ij] = peak;
      }
    }
  }

  /** Column-max reflectivity (legacy name for 3D radar plane). */
  private prepareSurface(
    spec: SurfaceSpec | null | undefined,
    sounding: SoundingLevel[],
  ): void {
    if (this.nestChild) return;
    setActiveWater(oceanMaskOf(spec), oceanTempOf(spec));
    const sfc = interpolateProfile(sounding, 0);
    setPatternScale(this.grid.nx * this.grid.dx, this.grid.ny * this.grid.dy, sfc.T, sfc.p, Math.max(this.grid.dx, this.grid.dy));
  }

  private finishSurface(
    spec: SurfaceSpec | null | undefined,
    sounding: SoundingLevel[],
    opts: InitOptions,
  ): void {
    this.child = null;
    this.nestRect = null;
    this.nestAutoSpawned = false;
    this.nestHasTrack = false;
    this.nestTrackClock = 0;
    this.nestQuietClock = 0;
    this.heightGrid = null;
    this.waterGrid = null;
    this.kindGrid = null;
    this.tempGrid = null;
    this.soilGrid = null;
    this.vegGrid = null;
    this.openK = null;
    if (this.nestChild) return;
    this.nestSurface = spec ? { ...spec } : null;
    this.nestSounding = sounding;
    if (!spec) return;
    this.installHeights(spec, 0, 0, 1, 1);
    if (bubbleWaitsForLand(opts)) this.releaseBubble(opts);
    if (!spec.nest) return;
    this.mountNest(normalizeNest(spec.nest), sounding, opts, false);
  }

  private nestFollowEnabled(): boolean {
    if (this.nestFollowOverride != null) return this.nestFollowOverride;
    if (!getToggles().enableNestFollow) return false;
    if (this.nestRect?.follow === false) return false;
    return true;
  }

  /**
   * Track / auto-spawn / idle the nest on a slow cadence so the fine box
   * stays locked on convection without rebuilding every step.
   */
  private updateStormNest(dt: number): void {
    if (this.nestChild || dt <= 0) return;
    this.nestTrackClock += dt;
    if (this.nestTrackClock < NEST_TRACK_CADENCE) return;
    this.nestTrackClock = 0;

    const hit = findStormCentroid(this.grid, this.fields);
    const smoothed = emaCentroid(
      this.nestCx,
      this.nestCy,
      hit,
      this.nestHasTrack,
    );
    this.nestCx = smoothed.x;
    this.nestCy = smoothed.y;
    this.nestHasTrack = true;

    const tog = getToggles();
    const follow = this.nestFollowEnabled();

    if (!this.nestRect) {
      if (
        tog.enableNestAutoSpawn &&
        hit.intensity >= NEST_SPAWN_THRESH &&
        this.nestSounding
      ) {
        const frac = Math.max(
          0.18,
          Math.min(0.4, getAdvanced().nestAutoFrac || NEST_DEFAULT_FRAC),
        );
        const box = nestBoxAround(this.nestCx, this.nestCy, frac, 2);
        box.follow = true;
        this.mountNest(box, this.nestSounding, this.lastBubbleOpts, true);
      }
      return;
    }

    if (hit.intensity < NEST_IDLE_THRESH) {
      this.nestQuietClock += NEST_TRACK_CADENCE;
      if (
        this.nestAutoSpawned &&
        this.nestQuietClock >= NEST_IDLE_SECONDS
      ) {
        this.clearNest();
      }
      return;
    }
    this.nestQuietClock = 0;

    if (!follow) return;
    if (!nestNeedsMove(this.nestRect, this.nestCx, this.nestCy)) return;
    const next = shiftNestTo(this.nestRect, this.nestCx, this.nestCy);
    if (this.nestRect.follow !== false) next.follow = this.nestRect.follow;
    this.relocateNest(next);
  }

  private mountNest(
    nest: NestRect,
    sounding: SoundingLevel[],
    opts: InitOptions,
    auto: boolean,
  ): void {
    const spec = this.nestSurface;
    if (!spec) return;
    const n = normalizeNest(nest);
    this.nestRect = n;
    this.nestAutoSpawned = auto;
    this.nestQuietClock = 0;
    const cg = nestGrid(this.grid, n);
    const child = new FluidSolver(cg);
    child.nestChild = true;
    child.rebuild(cg, sounding, {
      bubbleStrength: opts.bubbleStrength,
      // As the pattern is now: the nest shares it with the map around it.
      synoptic: getActiveSynoptic(),
    });
    child.hydrostatic = "off";
    child.setRadiation(this.radiation);
    child.installHeights(spec, n.x0, n.y0, n.x1, n.y1);
    this.child = child;
    this.blendChild(true);
    if (this.mapDomain !== "nest") this.mapDomain = "parent";
  }

  private clearNest(): void {
    this.child = null;
    this.nestRect = null;
    this.nestAutoSpawned = false;
    this.nestQuietClock = 0;
  }

  /** Rebuild the child footprint and remap fields from parent + old child. */
  private relocateNest(next: NestRect): void {
    const oldChild = this.child;
    const oldNest = this.nestRect;
    const sounding = this.nestSounding;
    const spec = this.nestSurface;
    if (!sounding || !spec || !oldNest) return;
    const n = normalizeNest(next);
    const cg = nestGrid(this.grid, n);
    const child = new FluidSolver(cg);
    child.nestChild = true;
    child.rebuild(cg, sounding, {
      bubbleStrength: this.lastBubbleOpts.bubbleStrength,
      synoptic: getActiveSynoptic(),
    });
    child.hydrostatic = "off";
    child.setRadiation(this.radiation);
    child.installHeights(spec, n.x0, n.y0, n.x1, n.y1);
    this.child = child;
    this.nestRect = n;
    this.blendChild(true);
    if (oldChild) this.remapChildFromOld(oldChild, oldNest, child, n);
  }

  /** Prefer fine old-child samples where the footprints overlap. */
  private remapChildFromOld(
    oldChild: FluidSolver,
    oldNest: NestRect,
    neu: FluidSolver,
    nest: NestRect,
  ): void {
    const og = oldChild.grid;
    const of = oldChild.fields;
    const cg = neu.grid;
    const cf = neu.fields;
    const keys = ["theta", "qv", "qc", "qr", "qi", "qs", "qg", "qh", "ni", "p"] as const;
    const ofx = oldNest.x1 - oldNest.x0;
    const ofy = oldNest.y1 - oldNest.y0;
    const nfx = nest.x1 - nest.x0;
    const nfy = nest.y1 - nest.y0;
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * nfx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * nfy;
        if (xn < oldNest.x0 || xn > oldNest.x1 || yn < oldNest.y0 || yn > oldNest.y1) {
          continue;
        }
        const ox = ((xn - oldNest.x0) / Math.max(1e-6, ofx)) * og.nx - 0.5;
        const oy = ((yn - oldNest.y0) / Math.max(1e-6, ofy)) * og.ny - 0.5;
        for (let k = 0; k < cg.nz; k++) {
          for (const key of keys) {
            cf[key][cg.idx(i, j, k)] = bilerpPlane(of[key], og.nx, og.ny, ox, oy, k);
          }
        }
      }
    }
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i <= cg.nx; i++) {
        const ic = i >= cg.nx ? cg.nx - 1 : i;
        const xn = nest.x0 + (i / cg.nx) * nfx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * nfy;
        if (xn < oldNest.x0 || xn > oldNest.x1 || yn < oldNest.y0 || yn > oldNest.y1) {
          continue;
        }
        const ox = ((xn - oldNest.x0) / Math.max(1e-6, ofx)) * og.nx;
        const oy = ((yn - oldNest.y0) / Math.max(1e-6, ofy)) * og.ny - 0.5;
        for (let k = 0; k < cg.nz; k++) {
          const id = cg.uIdx(i, j, k);
          cf.u[id] = bilerpPlane(of.u, og.nx + 1, og.ny, ox, oy, k);
          void ic;
        }
      }
    }
    for (let j = 0; j <= cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * nfx;
        const yn = nest.y0 + (j / cg.ny) * nfy;
        if (xn < oldNest.x0 || xn > oldNest.x1 || yn < oldNest.y0 || yn > oldNest.y1) {
          continue;
        }
        const ox = ((xn - oldNest.x0) / Math.max(1e-6, ofx)) * og.nx - 0.5;
        const oy = ((yn - oldNest.y0) / Math.max(1e-6, ofy)) * og.ny;
        for (let k = 0; k < cg.nz; k++) {
          cf.v[cg.vIdx(i, j, k)] = bilerpPlane(of.v, og.nx, og.ny + 1, ox, oy, k);
        }
      }
    }
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * nfx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * nfy;
        if (xn < oldNest.x0 || xn > oldNest.x1 || yn < oldNest.y0 || yn > oldNest.y1) {
          continue;
        }
        const ox = ((xn - oldNest.x0) / Math.max(1e-6, ofx)) * og.nx - 0.5;
        const oy = ((yn - oldNest.y0) / Math.max(1e-6, ofy)) * og.ny - 0.5;
        for (let k = 0; k <= cg.nz; k++) {
          cf.w[cg.wIdx(i, j, k)] = bilerpPlane(of.w, og.nx, og.ny, ox, oy, k);
        }
      }
    }
  }

  private installHeights(
    spec: SurfaceSpec,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): void {
    this.sstC = spec.sstC ?? 22;
    const land = sampleLand(spec, this.grid, x0, y0, x1, y1);
    this.kindGrid = land.kind;
    this.tempGrid = land.temp;
    this.soilGrid = land.soil;
    this.vegGrid = land.veg;
    this.waterGrid = land.water;
    this.heightGrid = land.height;
    this.openK = land.openK;
    this.ground = null;
    this.refreshLandMask();
    this.fillHills();
  }

  /** Coarse maps in hydrostatic balance keep the air inside the hills at rest. */
  private stillHills = false;

  private fillHills(): void {
    fillHillWind(this.grid, this.fields, this.openK, this.stillHills);
    fillHillAir(this.grid, this.fields, this.openK, this.stillHills);
  }

  /**
   * Hard kinematic terrain BC applied before projection:
   * seal buried faces and set surface w = u·∇h (plus a short lee-wave stack).
   */
  private applyTerrainKinematics(dt: number): void {
    const height = this.heightGrid;
    const open = this.openK;
    if (!height || !open) return;
    const g = this.grid;
    const f = this.fields;
    const { nx, ny, nz, dx, dy } = g;
    const S = getAdvanced();
    const T = getToggles();
    fillHillWind(this.grid, this.fields, this.openK, this.stillHills);
    if (!T.enableOrographic && !T.enableLeeWaves) return;
    const aw = relaxFactor(dt, TERRAIN_TAU / Math.max(0.3, S.terrainTau));
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const kOpen = open[i + j * nx];
        if (kOpen >= nz) continue;
        const uSurf = g.uCenter(f.u, i, j, kOpen);
        const vSurf = g.vCenter(f.v, i, j, kOpen);
        const target0 = T.enableOrographic
          ? orographicW(height, nx, ny, i, j, dx, dy, uSurf, vSurf, g.wrap) *
            S.orographicLift
          : 0;
        const waveLayers = T.enableLeeWaves
          ? Math.max(1, Math.min(6, Math.round(4 * S.leeWaveDepth)))
          : target0 !== 0
            ? 1
            : 0;
        for (let dk = 0; dk < waveLayers && kOpen + dk < nz; dk++) {
          const k = kOpen + dk;
          const face = g.wIdx(i, j, k);
          const decay = Math.exp(-dk * (0.85 / Math.max(0.5, S.leeWaveDepth)));
          const tgt = target0 * decay;
          // Surface face is a hard BC; aloft uses the usual terrain relax.
          if (dk === 0) f.w[face] = tgt;
          else f.w[face] += (tgt - f.w[face]) * aw * 0.55 * decay;
        }
        for (let k = 0; k < kOpen; k++) f.w[g.wIdx(i, j, k)] = this.stillHills ? 0 : f.w[g.wIdx(i, j, kOpen)];
      }
    }
  }

  /**
   * How painted hills act on the air after the pressure:
   *  - slope winds are made stronger or weaker than they come by themselves, if the settings ask for it
   *  - the wind through the sloping ground follows the painted height
   *  - cells inside the hills are made to fit the air above them (terrain.ts)
   * Friction, heat, and moisture exchange with the ground live in surfaceEnergy.ts.
   * The graphics card's version is in terrain.ts.
   */
  private applyTerrain(dt: number): void {
    const height = this.heightGrid;
    const open = this.openK;
    if (!height || !open) return;
    const g = this.grid;
    const f = this.fields;
    const { nx, ny, dx, dy } = g;
    const S = getAdvanced();
    const T = getToggles();
    const push = slopeWindPush(dt);
    const at = (i: number, j: number) => g.nearI(i) + nx * g.nearJ(j);
    const east = (i: number, j: number) => (height[at(i + 1, j)] - height[at(i - 1, j)]) / (2 * dx);
    const north = (i: number, j: number) => (height[at(i, j + 1)] - height[at(i, j - 1)]) / (2 * dy);
    const warmth = (s: number) => Math.max(-20, Math.min(20, f.theta[s + nx * ny * open[s]] - f.theta0[open[s]]));

    for (let j = 0; push !== 0 && j < ny; j++) {
      const jN = g.wrap ? g.nearJ(j + 1) : j + 1;
      for (let i = 0; i < nx; i++) {
        const iE = g.wrap ? g.nearI(i + 1) : i + 1;
        const s = i + j * nx;
        const k = open[s];
        const hx = east(i, j);
        const hy = north(i, j);
        if (Math.hypot(hx, hy) <= 1e-4) continue;
        // Warmer than the surroundings: uphill. Cold pools drain downhill. Half for each face.
        const force = (warmth(s) / f.theta0[k]) * push * 0.5;
        // Not into a neighbour that stands higher.
        const free = (ii: number, jj: number) => k >= open[at(ii, jj)];
        if (free(i - 1, j)) f.u[g.uIdx(i, j, k)] += hx * force;
        if (free(i + 1, j)) f.u[g.uIdx(iE, j, k)] += hx * force;
        if (free(i, j - 1)) f.v[g.vIdx(i, j, k)] += hy * force;
        if (free(i, j + 1)) f.v[g.vIdx(i, jN, k)] += hy * force;
      }
    }
    fillHillWind(g, f, open, this.stillHills);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const s = i + j * nx;
        const k = open[s];
        if (k === 0 && height[s] <= 1e-3) continue;
        const hx = east(i, j);
        const hy = north(i, j);
        const lift = T.enableOrographic
          ? (g.uCenter(f.u, i, j, k) * hx + g.vCenter(f.v, i, j, k) * hy) * S.orographicLift
          : 0;
        f.w[s + nx * ny * k] = lift;
        for (let q = 0; q < k; q++) f.w[s + nx * ny * q] = this.stillHills ? 0 : lift;
      }
    }
    fillHillAir(g, f, open, this.stillHills);
  }

  /**
   * Advance nest tracking + child only (parent already stepped elsewhere).
   * Used by the hybrid GPU-parent / CPU-nest path.
   */
  advanceNestOnly(dt: number): void {
    if (this.nestChild || dt <= 0) return;
    this.updateStormNest(dt);
    this.stepNest(dt);
  }

  /** Copy parent dynamical fields from an external mirror (GPU readback). */
  ingestParentFields(src: SimFields): void {
    if (this.nestChild) return;
    const keys = [
      "theta", "qv", "qc", "qr", "qi", "qs", "qg", "qh", "ni", "p",
      "u", "v", "w",
    ] as const;
    for (const key of keys) {
      const dst = this.fields[key];
      const from = src[key];
      if (dst.length === from.length) dst.set(from);
    }
  }

  private stepNest(dt: number): void {
    const child = this.child;
    const nest = this.nestRect;
    if (!child || !nest || this.nestChild || dt <= 0) return;
    // Nest is always storm-mode (nonhydrostatic), even if the parent is synoptic.
    child.hydrostatic = "off";
    child.clockPaused = true;
    child.sunHeld = this.clockPaused;
    Object.assign(child.radiation, this.radiation);
    child.placeIn(this.grid, nest);
    child.frameU = this.frameU;
    child.frameV = this.frameV;
    child.stormRoom = this.stormRoom && {
      ...this.stormRoom,
      x: this.stormRoom.x - Math.min(nest.x0, nest.x1) * this.grid.xExtent,
      y: this.stormRoom.y - Math.min(nest.y0, nest.y1) * this.grid.yExtent,
    };
    const n = nest.refinement >= 3 ? 3 : 2;
    const h = dt / n;
    for (let s = 0; s < n; s++) {
      this.blendChild(false);
      child.step(h);
    }
    this.blendChild(false);
  }

  private placeIn(parent: Grid3D, nest: NestRect): void {
    this.midX = ((nest.x0 + nest.x1) / 2 - 0.5) * parent.xExtent;
    this.midY = ((nest.y0 + nest.y1) / 2 - 0.5) * parent.yExtent;
  }

  /** One-way sponge: the child's outer cells follow the parent. */
  private blendChild(full: boolean): void {
    const child = this.child;
    const nest = this.nestRect;
    if (!child || !nest) return;
    const pg = this.grid;
    const cg = child.grid;
    const pf = this.fields;
    const cf = child.fields;
    const fx = nest.x1 - nest.x0;
    const fy = nest.y1 - nest.y0;
    const keys = ["theta", "qv", "qc", "qr", "qi", "qs", "qg", "qh", "ni", "p"] as const;
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const a = haloWeight(i, j, cg.nx, cg.ny, full);
        if (a <= 0) continue;
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * fx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * fy;
        const px = xn * pg.nx - 0.5;
        const py = yn * pg.ny - 0.5;
        for (let k = 0; k < cg.nz; k++) {
          for (const key of keys) {
            const sample = bilerpPlane(pf[key], pg.nx, pg.ny, px, py, k);
            const id = cg.idx(i, j, k);
            cf[key][id] = a >= 1 ? sample : cf[key][id] * (1 - a) + sample * a;
          }
        }
      }
    }
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i <= cg.nx; i++) {
        const ic = i >= cg.nx ? cg.nx - 1 : i;
        const a = haloWeight(ic, j, cg.nx, cg.ny, full);
        if (a <= 0) continue;
        const xn = nest.x0 + (i / cg.nx) * fx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * fy;
        for (let k = 0; k < cg.nz; k++) {
          const sample = bilerpPlane(pf.u, pg.nx + 1, pg.ny, xn * pg.nx, yn * pg.ny - 0.5, k);
          const id = cg.uIdx(i, j, k);
          cf.u[id] = a >= 1 ? sample : cf.u[id] * (1 - a) + sample * a;
        }
      }
    }
    for (let j = 0; j <= cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const jc = j >= cg.ny ? cg.ny - 1 : j;
        const a = haloWeight(i, jc, cg.nx, cg.ny, full);
        if (a <= 0) continue;
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * fx;
        const yn = nest.y0 + (j / cg.ny) * fy;
        for (let k = 0; k < cg.nz; k++) {
          const sample = bilerpPlane(pf.v, pg.nx, pg.ny + 1, xn * pg.nx - 0.5, yn * pg.ny, k);
          const id = cg.vIdx(i, j, k);
          cf.v[id] = a >= 1 ? sample : cf.v[id] * (1 - a) + sample * a;
        }
      }
    }
    for (let j = 0; j < cg.ny; j++) {
      for (let i = 0; i < cg.nx; i++) {
        const a = haloWeight(i, j, cg.nx, cg.ny, full);
        if (a <= 0) continue;
        const xn = nest.x0 + ((i + 0.5) / cg.nx) * fx;
        const yn = nest.y0 + ((j + 0.5) / cg.ny) * fy;
        const px = xn * pg.nx - 0.5;
        const py = yn * pg.ny - 0.5;
        for (let k = 0; k <= cg.nz; k++) {
          const sample = bilerpPlane(pf.w, pg.nx, pg.ny, px, py, k);
          const id = cg.wIdx(i, j, k);
          cf.w[id] = a >= 1 ? sample : cf.w[id] * (1 - a) + sample * a;
        }
      }
    }
  }

  packRadarComposite(out: Uint8Array): void {
    this.packMapProduct("refl", out);
  }

  /** Pack a 2D map product into RGBA (nx×ny of the selected domain). */
  packMapProduct(id: MapProductId, out: Uint8Array): void {
    const view = this.viewSolver;
    if (view !== this) {
      view.packMapProduct(id, out);
      return;
    }
    const need = this.grid.nx * this.grid.ny * 4;
    if (out.length < need) return;
    this.prepareView();
    if (id === "ltg") {
      const activity =
        this.lightningActivity.length === this.grid.nx * this.grid.ny
          ? this.lightningActivity
          : this.flash;
      packLightning(this.grid, activity, out);
      return;
    }
    if (id === "charge") {
      packChargeProduct(this.grid, this.charge, this.chargeCol, out, "abs");
      return;
    }
    if (id === "chargepos") {
      packChargeProduct(this.grid, this.charge, this.chargeCol, out, "pos");
      return;
    }
    if (id === "chargeneg") {
      packChargeProduct(this.grid, this.charge, this.chargeCol, out, "neg");
      return;
    }
    if (isPlannedProduct(id)) {
      packPlannedProduct(id, this.grid, overGround(this.fields, this.frameVelocity()), out, {
        sunFrac: sunHeights(this.radiation, this.place),
        flash: this.flash,
      });
      return;
    }
    packMapProductRGBA(id, this.grid, overGround(this.fields, this.frameVelocity()), out, {
      time: this.time,
      sun: sunOverCentre(this.radiation),
      middle: { x: this.midX, y: this.midY },
      frame: this.frameOffset(),
    });
  }

  cloudRainStats(): { cloudMax: number; rainMax: number; cloudMass: number } {
    const f = this.fields;
    let cloudMax = 0;
    let rainMax = 0;
    let cloudMass = 0;
    for (let i = 0; i < f.qc.length; i++) {
      const cold = f.qi[i] + f.qs[i] + f.qg[i] + f.qh[i];
      const cloud = f.qc[i] + cold;
      if (cloud > cloudMax) cloudMax = cloud;
      if (f.qr[i] > rainMax) rainMax = f.qr[i];
      cloudMass += cloud + f.qr[i];
    }
    return { cloudMax, rainMax, cloudMass };
  }
}

/**
 * Sim seconds one dynamics pass can cover at a typical wind.
 * Storm-scale cells stay near a few seconds so updrafts and shafts stay
 * resolved. Mesoscale and continental cells (Δx of kilometres to hundreds
 * of kilometres) advance minutes per pass, which is the same CPU work as
 * the old 1 s step.
 */
export function stableOuterDt(
  dx: number,
  dy: number,
  dz: number,
  hydrostatic: boolean,
): number {
  const horiz = Math.min(Math.max(dx, 1), Math.max(dy, 1));
  const vertical = Math.max(dz, 1);
  // Hydrostatic columns are limited by the horizontal wind. Storm-scale
  // runs stay on the vertical Courant number so one pass is not a stack
  // of substeps.
  if (hydrostatic) {
    // Gravity-wave / Coriolis adjustment needs a tighter outer step than
    // pure horizontal advection; multi-minute passes were NaNing mesoscale.
    const advective = (0.4 * horiz) / 40;
    const rain = (48 * vertical) / 20;
    // Keep continental passes short enough that slow physics / sat adjust
    // stay on the same footing as mesoscale runs.
    const cap = horiz > 20000 ? 60 : 45;
    const dt = Math.min(advective, rain, cap);
    return dt < 1 ? 1 : dt;
  }
  const advective = (0.75 * Math.min(horiz, vertical)) / 25;
  const rain = (48 * vertical) / 16;
  const cap = horiz > 2000 ? 30 : 12;
  const dt = Math.min(advective, rain, cap);
  return dt < 1 ? 1 : dt;
}

/** Fastest the air moves up or down, in layers per second. */
function peakClimb(grid: Grid3D, w: Float32Array): number {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  let most = 1e-6;
  for (let k = 1; k < nz; k++) {
    let peak = 0;
    for (let id = k * nxny, end = id + nxny; id < end; id++) {
      const a = Math.abs(w[id]);
      if (a > peak) peak = a;
    }
    most = Math.max(most, Math.min(120, peak) / Math.min(lv.h[k - 1], lv.h[k]));
  }
  return most;
}

/**
 * Peak |component|. Long arrays are read every other entry and padded, and
 * the scan stops once the wind already forces the CFL substep cap.
 */
function peakSpeed(a: Float32Array, stopAt: number): number {
  const n = a.length;
  const stride = n > 32768 ? 2 : 1;
  let m = 0;
  for (let i = 0; i < n; i += stride) {
    const v = a[i] < 0 ? -a[i] : a[i];
    if (v > m) {
      m = v;
      if (m >= stopAt) break;
    }
  }
  return stride > 1 ? m * 1.12 : m;
}

function haloWeight(
  i: number,
  j: number,
  nx: number,
  ny: number,
  full: boolean,
): number {
  if (full) return 1;
  const d = Math.min(i, j, nx - 1 - i, ny - 1 - j);
  if (d >= 4) return 0;
  return (4 - d) / 4;
}

function bilerpPlane(
  src: Float32Array,
  xStride: number,
  yCount: number,
  x: number,
  y: number,
  k: number,
): number {
  const xMax = xStride - 1;
  const yMax = yCount - 1;
  const x0 = x < 0 ? 0 : x > xMax ? xMax : Math.floor(x);
  const y0 = y < 0 ? 0 : y > yMax ? yMax : Math.floor(y);
  const x1 = x0 < xMax ? x0 + 1 : x0;
  const y1 = y0 < yMax ? y0 + 1 : y0;
  const tx = x - x0 < 0 ? 0 : x - x0 > 1 ? 1 : x - x0;
  const ty = y - y0 < 0 ? 0 : y - y0 > 1 ? 1 : y - y0;
  const at = (ix: number, iy: number) => src[ix + xStride * (iy + yCount * k)];
  const a = at(x0, y0) * (1 - tx) + at(x1, y0) * tx;
  const b = at(x0, y1) * (1 - tx) + at(x1, y1) * tx;
  return a * (1 - ty) + b * ty;
}
