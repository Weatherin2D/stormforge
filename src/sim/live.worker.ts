import { Grid3D, volumeDisplaySize, setVolumeDisplayCaps } from "./Grid3D";
import type { LayerPlan } from "./levels";
import type { ClearAirPlan } from "./clearAir";
import { FluidSolver, type LightningCandidate, type LightningStrike } from "./FluidSolver";
import { thinnedOut } from "./lightningStorms";
import type { AirPack, HydrostaticMode, SimBackend } from "./SimBackend";
import { SoundingLevel } from "./thermo";
import { BUBBLE_RADIUS_FRAC, InitOptions, type MapSpot } from "./InitFromSounding";
import { columnPlace, sunHeights, type RadiationOptions } from "./SurfaceRadiation";
import { MapProductId } from "./mapProducts";
import { mapBytes } from "./satelliteScene";
import { sampleLevelWinds, sampleSurfaceWinds, windLevelOf, SurfaceWindSample } from "./surfaceWinds";
import { DrawnFront, getActiveSynoptic, surfacePressureBiasHpa } from "./synoptic";
import type { SynopticSetup } from "./synoptic";
import type { BoundarySoundingSetup } from "./boundarySoundings";
import { AreaRainWatch } from "./areaRain";
import { addLargeScaleFrame, startLargeScale, stopLargeScale, type LargeScaleFrame } from "./largeScale";
import { overGround } from "./groundWinds";
import type { OverlayField } from "../render/fields";
import {
  packRainSwath,
  packColdPoolMap,
  packFieldVolume,
  packGroundCover,
} from "./fieldPack";
import {
  sampleColumn,
  sampleSection,
  type ColumnProbe,
  type ProbeRequest,
  type SectionImage,
  type SectionRequest,
} from "./inspect";
import {
  preferHybridNestSolver,
  preferWebGpuSolver,
  WebGPUBackend,
} from "./WebGPUBackend";
import { HybridNestBackend } from "./HybridNestBackend";
import { withPatience } from "./WebGPUDevice";
import { runBatch } from "./BatchRunner";
import { setAdvanced, setToggles } from "./AdvancedSettings";
import { setClearing } from "./clearing";
import { setSingleCell } from "./singleCell";
import { GroundHail } from "./groundHail";
import { largestHail } from "./hailSize";
import { precipLoad, type PrecipLoad } from "./precipLoad";
import { StormMemory, type StormMarks } from "./damage";
import { RainWrap } from "./rainWrap";
import { sampleAir, type AirRequest, type AirSample } from "./pointAir";
import type { StirAction } from "./stir";
import { TornadoSystem, updraftHelicity, type MapFrame } from "./tornado";

/** Live physics: WebGPU on storm-scale, else CPU FluidSolver. */
type LiveSolver = SimBackend;

let lastSolverKind: "cpu" | "gpu" = "cpu";

let solver: LiveSolver | null = null;

/** Why this run is on the processor although there is a graphics card, if so. */
let cardFailure: string | null = null;

interface StepMsg {
  type: "step";
  dt: number;
  wall: number;
  /** The 3D picture is asked for right after this step. */
  viewNext?: boolean;
}

interface FlashMsg {
  type: "flash";
  wall: number;
}

interface ViewMsg {
  type: "view";
  wantVolume: boolean;
  map: MapProductId | null;
  /** A picture for the closed maps, sent only if it needs no extra read. */
  closedMap?: MapProductId | null;
  /** Send the wind at the height of that picture too, on this spacing. */
  closedWindStride?: number;
  winds: boolean;
  /** Cells between wind samples. Left out for the 3D arrows. */
  windStride?: number;
  /** Send the wind at the height of the map along with it. */
  mapWinds?: boolean;
  wantSwath?: boolean;
  wantColdPool?: boolean;
  fieldMode?: OverlayField;
  probe?: ProbeRequest | null;
  section?: SectionRequest | null;
  mapDomain?: "parent" | "nest";
  /** The strongest gusts and hail so far: "new" when there is more, "all" in any case. */
  marks?: "new" | "all" | null;
  /** Where the viewer is, for the conditions readout. */
  here?: AirRequest | null;
}

function surfaceDth(s: SimBackend): number {
  const gpu = s as SimBackend & { surfaceDth?: () => number };
  if (typeof gpu.surfaceDth === "function") return gpu.surfaceDth();
  const g = s.grid;
  const f = s.fields;
  const n = g.nx * g.ny;
  if (f.theta.length < n) return 0;
  let sum = 0;
  const th0 = f.theta0[0];
  for (let i = 0; i < n; i++) sum += f.theta[i] - th0;
  return n ? sum / n : 0;
}

/** Where the fronts are right now, so the map can follow them. */
function frontPositions(): DrawnFront[] {
  const active = getActiveSynoptic();
  if (active.enabled === false) return [];
  return active.fronts
    .filter((f) => f.enabled && f.points.length >= 2)
    .map((f) => ({
      id: f.id,
      kind: f.kind,
      enabled: f.enabled,
      points: f.points.map((p) => ({ x: p.x, y: p.y })),
      strength: f.strength,
      weight: f.weight,
      leaving: f.leaving,
      pull: f.pull && [...f.pull],
    }));
}

/** Last full hydrometeor scan — reused when the volume was not repacked. */
let cachedStats = { cloudMax: 0, rainMax: 0, cloudMass: 0 };
let statsAge = 0;
/** Wall clock of the last display-lightning roll. */
let lastLightningMs = 0;

/** Flash chance uses wall seconds since the previous roll, on any publish. */
function rollWallLightning(): LightningStrike[] {
  if (!solver) return [];
  const now = performance.now();
  const dt = lastLightningMs
    ? Math.min(0.3, Math.max(0, (now - lastLightningMs) / 1000))
    : 1 / 60;
  lastLightningMs = now;
  if (dt <= 0) return [];
  return asLive(solver).rollDisplayLightning(dt);
}

function asLive(s: LiveSolver): {
  prepareView(): void;
  displayFields: import("./InitFromSounding").SimFields;
  viewGrid: Grid3D;
  viewFields: import("./InitFromSounding").SimFields;
  displayOpenK?: Uint16Array | null;
  viewOpenK?: Uint16Array | null;
  groundCoverOffset(): { east: number; north: number };
  rollDisplayLightning(dt: number): LightningStrike[];
  getNestInfo(): ReturnType<FluidSolver["getNestInfo"]>;
  setMapDomain?(domain: "parent" | "nest"): void;
} {
  return s as unknown as {
    prepareView(): void;
    displayFields: import("./InitFromSounding").SimFields;
    viewGrid: Grid3D;
    viewFields: import("./InitFromSounding").SimFields;
    groundCoverOffset(): { east: number; north: number };
    rollDisplayLightning(dt: number): LightningStrike[];
    getNestInfo(): ReturnType<FluidSolver["getNestInfo"]>;
    setMapDomain?(domain: "parent" | "nest"): void;
  };
}

const tornadoes = new TornadoSystem();
const rainWrap = new RainWrap();
/** Rain for the synoptic model around the run, while there is one. */
const areaRain = new AreaRainWatch();
let inWorld = false;
/** The field copy and storm time the tornadoes were last checked against. */
let watchedSync = -1;
let watchedTime = -Infinity;
let hail: { nx: number; ny: number; mm: Float32Array } | null = null;
/** How hard it rains, hails and snows in every column, for the drops round the viewer. */
let load: PrecipLoad | null = null;
/** Hail on the ground of the 3D area, and of the whole map when that is another grid. */
const lying = new GroundHail();
const lyingAround = new GroundHail();
/** The strongest gust and largest hail of every place in the 3D area, for the damage there. */
const memory = new StormMemory();

function clearStormWatch(): void {
  tornadoes.clear(solver?.time ?? 0);
  areaRain.clear();
  rainWrap.clear();
  watchedSync = -1;
  watchedTime = -Infinity;
  fieldSyncTime = -1;
  hail = null;
  load = null;
  lying.clear();
  lyingAround.clear();
  memory.clear();
}

function shownFrame(s: LiveSolver): MapFrame {
  const nest = asLive(s).getNestInfo();
  const ground = s.frameOffset();
  return {
    east: nest ? Math.min(nest.x0, nest.x1) * s.grid.xExtent : 0,
    north: nest ? Math.min(nest.y0, nest.y1) * s.grid.yExtent : 0,
    groundEast: ground.east,
    groundNorth: ground.north,
    move: s.frameVelocity(),
    wrap: s.grid.wrap,
  };
}

/** A place on the whole map, as metres on the grid the tornadoes are made on. */
function tornadoSpot(at: MapSpot, frame: MapFrame, s: LiveSolver) {
  const cell = Math.max(s.displayGrid.dx, s.displayGrid.dy);
  return {
    x: at.x * s.grid.xExtent - frame.east,
    y: at.y * s.grid.yExtent - frame.north,
    reach: Math.max(4000, 2 * cell),
  };
}

/** Look for tornadoes and size the hail, once for every new copy of the fields. */
function watchStorms(): void {
  if (!solver) return;
  const onGpu = !!(solver as LiveSolver & { syncFields?: unknown }).syncFields;
  const elapsed = Math.abs(solver.time - watchedTime);
  if (onGpu ? lastFieldSyncMs === watchedSync : elapsed < 10) return;
  watchedSync = lastFieldSyncMs;
  watchedTime = solver.time;
  const grid = solver.displayGrid;
  const fields = asLive(solver).displayFields;
  const spin = updraftHelicity(grid, fields);
  tornadoes.observe(grid, fields, solver.time, spin, shownFrame(solver), {
    x: solver.grid.xExtent,
    y: solver.grid.yExtent,
  });
  rainWrap.observe(grid, fields, shownFrame(solver));
  hail = { nx: grid.nx, ny: grid.ny, mm: largestHail(grid, fields, spin) };
  const live = asLive(solver);
  load = precipLoad(grid, fields, live.displayOpenK);
  const frame = shownFrame(solver);
  const { xExtent, yExtent } = solver.grid;
  const sun = sunHeights(solver.radiation, columnPlace(
    grid,
    frame.east + (grid.xExtent - xExtent) / 2,
    frame.north + (grid.yExtent - yExtent) / 2,
  ));
  lying.observe(
    grid, fields, hail.mm, solver.time, sun,
    frame.east + frame.groundEast, frame.north + frame.groundNorth, live.displayOpenK,
  );
  fields.hailLying = lying.mass;
  memory.observe(
    grid, fields, solver.time, lying.largest,
    frame.east + frame.groundEast, frame.north + frame.groundNorth, frame.move, live.displayOpenK,
  );
  const around = live.viewFields;
  if (around === fields) return;
  const wide = live.viewGrid;
  lyingAround.observe(
    wide, around, largestHail(wide, around, updraftHelicity(wide, around)), solver.time,
    sunHeights(solver.radiation, columnPlace(wide)),
    frame.groundEast, frame.groundNorth, live.viewOpenK,
  );
  around.hailLying = lyingAround.mass;
}

function publish(extra: {
  volume: Uint8Array | null;
  air?: AirPack | null;
  map: Uint8Array | null;
  mapId: MapProductId | null;
  closedMap?: { id: MapProductId; rgba: Uint8Array; winds: SurfaceWindSample[] | null; ms: number } | null;
  winds: SurfaceWindSample[] | null;
  mapWinds?: SurfaceWindSample[] | null;
  strikes: LightningStrike[];
  swath?: Uint8Array | null;
  coldPool?: Uint8Array | null;
  field?: Uint8Array | null;
  fieldMode?: OverlayField | null;
  ground?: Uint8Array | null;
  probe?: ColumnProbe | null;
  section?: SectionImage | null;
  marks?: StormMarks | null;
  here?: AirSample | null;
  refreshStats?: boolean;
}): void {
  if (!solver) return;
  const live = asLive(solver);
  const sun = solver.getSolarStatus();
  statsAge++;
  if (extra.refreshStats || extra.volume || statsAge >= 24) {
    cachedStats = solver.cloudRainStats();
    statsAge = 0;
  }
  const stats = cachedStats;
  const transfers: Transferable[] = [];
  if (extra.volume) transfers.push(extra.volume.buffer);
  if (extra.air) transfers.push(extra.air.air.buffer, extra.air.edge.buffer);
  if (extra.map) transfers.push(extra.map.buffer);
  if (extra.closedMap) transfers.push(extra.closedMap.rgba.buffer);
  if (extra.swath) transfers.push(extra.swath.buffer);
  if (extra.coldPool) transfers.push(extra.coldPool.buffer);
  if (extra.field) transfers.push(extra.field.buffer);
  if (extra.ground) transfers.push(extra.ground.buffer);
  if (extra.probe) transfers.push(extra.probe.levels.buffer);
  if (extra.section) transfers.push(extra.section.rgba.buffer);
  if (extra.marks) {
    for (const m of [extra.marks, extra.marks.recent]) if (m) transfers.push(m.u.buffer, m.v.buffer, m.hail.buffer);
  }
  const fo = solver.frameOffset();
  tornadoes.advance(solver.time);
  const twisters = tornadoes.report();
  rainWrap.advance(solver.time, twisters.active);
  const wrapped = extra.volume ? rainWrap.pack() : null;
  if (wrapped) transfers.push(wrapped.rain.buffer);
  const payload = {
    type: "state" as const,
    time: solver.time,
    cloudMax: stats.cloudMax,
    rainMax: stats.rainMax,
    cloudMass: stats.cloudMass,
    solarHour: solver.radiation.solarHour,
    sunFrac: sun.sunFrac,
    isDay: sun.isDay,
    clock: sun.clock,
    label: sun.label,
    dThSfc: surfaceDth(solver),
    strikes: extra.strikes,
    volume: extra.volume,
    air: extra.air ?? null,
    map: extra.map,
    mapId: extra.mapId,
    closedMap: extra.closedMap ?? null,
    winds: extra.winds,
    mapWinds: extra.mapWinds ?? null,
    fronts: frontPositions(),
    swath: extra.swath ?? null,
    coldPool: extra.coldPool ?? null,
    field: extra.field ?? null,
    fieldMode: extra.fieldMode ?? null,
    tornadoes: twisters,
    rainWrap: wrapped,
    hail: extra.volume ? hail : null,
    load: extra.volume ? load : null,
    marks: extra.marks ?? null,
    here: extra.here ?? null,
    ground: extra.ground ?? null,
    hailEast: lying.nx ? lying.offI / lying.nx : 0,
    hailNorth: lying.ny ? lying.offJ / lying.ny : 0,
    frameEast: fo.east,
    frameNorth: fo.north,
    followStorm: solver.getFollowStorm(),
    nest: live.getNestInfo(),
    probe: extra.probe ?? null,
    section: extra.section ?? null,
    solverKind: lastSolverKind,
  };
  (self as unknown as { postMessage(message: unknown, transfer: Transferable[]): void }).postMessage(
    payload,
    transfers,
  );
}

async function buildCpuSolver(
  grid: Grid3D,
  sounding: SoundingLevel[],
  opts: InitOptions,
): Promise<FluidSolver> {
  setVolumeDisplayCaps({ nx: 160, ny: 160, nz: 72 });
  const cpu = new FluidSolver(grid);
  cpu.rebuild(grid, sounding, opts);
  lastSolverKind = "cpu";
  return cpu;
}

async function buildSolver(
  grid: Grid3D,
  sounding: SoundingLevel[],
  opts: InitOptions,
  hydrostatic: HydrostaticMode = "auto",
  noGpu = false,
): Promise<LiveSolver> {
  cardFailure = null;
  if (noGpu) return buildCpuSolver(grid, sounding, opts);
  if (preferHybridNestSolver(grid, hydrostatic, opts.surface ?? null)) {
    try {
      const hybrid = await HybridNestBackend.create(grid, sounding, opts);
      if (hybrid.kind === "gpu") {
        setVolumeDisplayCaps({ nx: 256, ny: 256, nz: 96 });
        lastSolverKind = "gpu";
        return hybrid;
      }
    } catch (err) {
      console.warn("Hybrid nest init failed, falling back:", err);
    }
  }
  if (preferWebGpuSolver(grid, hydrostatic, opts.surface ?? null)) {
    try {
      const gpu = WebGPUBackend.take();
      await gpu.whenReady();
      if (gpu.available) {
        setVolumeDisplayCaps({ nx: 256, ny: 256, nz: 96 });
        gpu.rebuild(grid, sounding, opts);
        await gpu.whenShadersReady();
        if (!gpu.available) {
          console.warn(
            "WebGPU rebuild failed, falling back to CPU:",
            gpu.initFailure,
          );
          cardFailure = gpu.initFailure ?? "unknown";
          return buildCpuSolver(grid, sounding, opts);
        }
        gpu.hydrostatic = hydrostatic;
        lastSolverKind = "gpu";
        return gpu;
      }
      console.warn(
        "WebGPU unavailable, falling back to CPU:",
        gpu.initFailure ?? "unknown",
      );
      if (gpu.failedOnCard) cardFailure = gpu.initFailure ?? "unknown";
    } catch (err) {
      console.warn("WebGPU init failed, falling back to CPU:", err);
    }
  }
  return buildCpuSolver(grid, sounding, opts);
}

let handleChain = Promise.resolve();
let handling = false;
let lightningPaused = false;
let batchCancel = false;
let lastFieldSyncMs = 0;
/** Time between copies of the fields, ms. */
const FIELD_GAP = 450;
const FIELD_GAP_MAX = 900;
/** Time the last copy took to arrive and to be looked through, ms. */
let fieldCopyMs = 0;
let fieldWatchMs = 0;

/** On very large grids a copy takes so long that the storm would mostly wait for it, so they come less often. */
function fieldGap(): number {
  return Math.min(FIELD_GAP_MAX, Math.max(FIELD_GAP, 3 * (fieldCopyMs + fieldWatchMs)));
}

/** Storm time of the fields that were last copied from the graphics card. */
let fieldSyncTime = -1;
/** lastFieldSyncMs of the fields the lightning map was last made from. */
let lightningSync = -1;

async function maybeSyncFields(force: boolean): Promise<void> {
  if (!solver) return;
  const syncable = solver as LiveSolver & { syncFields?: () => Promise<void> };
  if (!syncable.syncFields) return;
  const now = performance.now();
  if (!force && now - lastFieldSyncMs < fieldGap()) return;
  const at = solver.time;
  await syncable.syncFields();
  lastFieldSyncMs = now;
  fieldCopyMs = performance.now() - now;
  fieldSyncTime = at;
}

/** What the next picture needs, already on its way from the graphics card. */
let ahead: Promise<unknown> | null = null;

function readAhead(): void {
  const s = solver as (LiveSolver & { syncDisplay?: () => Promise<void> }) | null;
  if (!s?.syncDisplay) return;
  ahead = Promise.all([s.syncDisplay(), maybeSyncFields(false)]).catch((err) => {
    // The picture asks again for whatever did not arrive.
    console.error("Stormforge read-ahead failed", err);
  });
}

async function runWorkerBatch(
  durationSec: number,
  outputIntervalSec: number,
): Promise<void> {
  if (!solver) return;
  batchCancel = false;
  // Nothing follows tornadoes in a recorded run, so one must not go on turning the air.
  solver.setVortices?.([]);
  const post = (message: unknown, transfer?: Transferable[]) => {
    (self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void }).postMessage(
      message,
      transfer ?? [],
    );
  };
  try {
    const store = await runBatch(solver, {
      durationSec,
      outputIntervalSec,
      shouldCancel: () => batchCancel,
      onProgress: (p) => post({ type: "batchProgress", ...p }),
    });
    const frames = [];
    const transfer: Transferable[] = [];
    for (let i = 0; i < store.length; i++) {
      const frame = store.get(i)!;
      frames.push(frame);
      transfer.push(frame.volume.buffer, frame.radar.buffer);
      if (frame.load) transfer.push(frame.load.low.buffer, frame.load.top.buffer);
    }
    post(
      {
        type: "batchDone",
        nx: store.nx,
        ny: store.ny,
        nz: store.nz,
        frames,
      },
      transfer,
    );
  } catch (err) {
    post({
      type: batchCancel ? "batchCancelled" : "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
self.onmessage = (ev: MessageEvent) => {
  if ((ev.data as { type?: string })?.type === "batchCancel") {
    batchCancel = true;
    return;
  }
  if ((ev.data as { type?: string })?.type === "warm") {
    void WebGPUBackend.warm().finally(() => (self as unknown as { postMessage(message: unknown): void }).postMessage({ type: "warmed" }));
    return;
  }
  handleChain = handleChain
    .then(async () => {
      handling = true;
      try {
        await handleMessage(ev.data);
      } finally {
        handling = false;
      }
    })
    .catch((err) => {
      handling = false;
      console.error("Stormforge worker message failed", err);
      (self as unknown as { postMessage(message: unknown): void }).postMessage({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    });
};

/** Storm columns handed to the page at a time. */
const MOST_COLUMNS = 4000;

function publishLightningMap(): void {
  if (!solver) return;
  lightningSync = lastFieldSyncMs;
  const live = asLive(solver) as ReturnType<typeof asLive> & {
    sampleDisplayLightning?: () => LightningCandidate[];
  };
  const candidates = live.sampleDisplayLightning?.() ?? [];
  (self as unknown as { postMessage(message: unknown): void }).postMessage({
    type: "ltgmap",
    candidates: thinnedOut(candidates, MOST_COLUMNS),
  });
}

async function handleMessage(msg: unknown): Promise<void> {
  const data = msg as
    | {
        type: "rebuild";
        grid: {
          nx: number;
          ny: number;
          nz: number;
          zTop: number;
          xExtent?: number;
          yExtent?: number;
          wrap?: boolean;
          layers?: LayerPlan | null;
          clearAir?: ClearAirPlan | null;
        };
        sounding: SoundingLevel[];
        opts: InitOptions;
        radiation: RadiationOptions;
        clockPaused: boolean;
        hydrostatic?: "on" | "off" | "auto";
        /** The graphics card failed before: stay on the processor. */
        noGpu?: boolean;
      }
    | { type: "reset"; sounding: SoundingLevel[]; opts: InitOptions }
    | { type: "bubble"; strength: number; at?: MapSpot; radiusFrac?: number }
    | { type: "tornado"; wind: number; spin?: 1 | -1; at?: MapSpot }
    | { type: "stir"; action: StirAction }
    | { type: "stormSettings"; tornadoStrength: number; hailLimitCm: number; enableTornadoes: boolean; singleCell: boolean; clearing: number }
    | { type: "radiation"; radiation: Partial<RadiationOptions> }
    | { type: "clock"; paused: boolean }
    | { type: "ltgPause"; paused: boolean }
    | { type: "synoptic"; setup: SynopticSetup }
    | { type: "boundaries"; setup: BoundarySoundingSetup }
    | { type: "followStorm"; on: boolean }
    | { type: "largeScale"; frame: LargeScaleFrame | null; start: boolean }
    | StepMsg
    | ViewMsg
    | FlashMsg
    | {
        type: "batch";
        durationSec: number;
        outputIntervalSec: number;
      }
    | { type: "batchCancel" };

  if (ahead) {
    const coming = ahead;
    ahead = null;
    await coming;
  }
  if (data.type === "stormSettings") {
    setAdvanced({ tornadoStrength: data.tornadoStrength, hailLimitCm: data.hailLimitCm });
    setToggles({ enableTornadoes: data.enableTornadoes });
    if (!data.enableTornadoes) {
      // At once, so that not even a step under way goes on with them.
      tornadoes.stop();
      solver?.setVortices?.([]);
    }
    setSingleCell(data.singleCell);
    setClearing(data.clearing);
    return;
  }
  if (data.type === "rebuild") {
    try {
      const grid = new Grid3D(data.grid);
      const hydro = data.hydrostatic ?? "auto";
      solver = await buildSolver(grid, data.sounding, data.opts, hydro, data.noGpu);
      clearStormWatch();
      inWorld = !!data.opts.largeScale;
      solver.setRadiation(data.radiation);
      solver.clockPaused = data.clockPaused;
      solver.hydrostatic = hydro;
      cachedStats = { cloudMax: 0, rainMax: 0, cloudMass: 0 };
      statsAge = 99;
      lastLightningMs = 0;
      lightningPaused = false;
      publish({
        volume: null,
        map: null,
        mapId: null,
        winds: null,
        strikes: [],
        refreshStats: true,
      });
      publishLightningMap();
      (self as unknown as { postMessage(message: unknown): void }).postMessage({
        type: "solver",
        kind: lastSolverKind,
        cardFailure,
        volumeCaps:
          lastSolverKind === "gpu"
            ? { nx: 256, ny: 256, nz: 96 }
            : { nx: 160, ny: 160, nz: 72 },
      });
    } catch (err) {
      console.error("Stormforge rebuild failed", err);
      (self as unknown as { postMessage(message: unknown): void }).postMessage({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (!solver) {
    if (data.type === "step" || data.type === "view" || data.type === "flash") {
      (self as unknown as { postMessage(message: unknown): void }).postMessage({
        type: "error",
        message: "Physics is not ready.",
      });
    }
    return;
  }
  const cpuEdit = solver as LiveSolver & { prepareCpuEdit?: () => Promise<void> };
  if (data.type === "reset") {
    if (cpuEdit.prepareCpuEdit) await cpuEdit.prepareCpuEdit();
    solver.reset(data.sounding, data.opts);
    clearStormWatch();
    publish({ volume: null, map: null, mapId: null, winds: null, strikes: [] });
    return;
  }
  if (data.type === "bubble") {
    if (cpuEdit.prepareCpuEdit) await cpuEdit.prepareCpuEdit();
    solver.respawnBubble({
      bubbleStrength: data.strength,
      bubbleRadiusFrac: data.radiusFrac ?? BUBBLE_RADIUS_FRAC,
      bubbleAt: data.at,
    });
    return;
  }
  if (data.type === "tornado") {
    await maybeSyncFields(true);
    const live = asLive(solver);
    live.prepareView();
    tornadoes.advance(solver.time);
    const made = tornadoes.force(
      solver.displayGrid,
      live.displayFields,
      data.wind,
      shownFrame(solver),
      getActiveSynoptic().latitudeDeg < 0 ? -1 : 1,
      data.spin,
      data.at && tornadoSpot(data.at, shownFrame(solver), solver),
    );
    if (!made) (self as unknown as { postMessage(message: unknown): void }).postMessage({ type: "tornadoRefused" });
    return;
  }
  if (data.type === "stir") {
    if (cpuEdit.prepareCpuEdit) await cpuEdit.prepareCpuEdit();
    const changed = solver.stir?.(data.action) ?? false;
    (self as unknown as { postMessage(message: unknown): void }).postMessage({
      type: "stirred",
      kind: data.action.kind,
      changed,
    });
    return;
  }
  if (data.type === "radiation") {
    solver.setRadiation(data.radiation);
    return;
  }
  if (data.type === "clock") {
    solver.clockPaused = data.paused;
    return;
  }
  if (data.type === "ltgPause") {
    lightningPaused = !!data.paused;
    if (!lightningPaused) lastLightningMs = 0;
    return;
  }
  if (data.type === "synoptic") {
    if (cpuEdit.prepareCpuEdit) await cpuEdit.prepareCpuEdit();
    solver.setSynoptic(data.setup);
    return;
  }
  if (data.type === "boundaries") {
    solver.setBoundarySoundings(data.setup);
    return;
  }
  if (data.type === "followStorm") {
    if (cpuEdit.prepareCpuEdit) await cpuEdit.prepareCpuEdit();
    solver.setFollowStorm(!!data.on);
    return;
  }
  if (data.type === "largeScale") {
    // The solver picks the change up in its next step.
    inWorld = !!data.frame;
    if (!data.frame) stopLargeScale(solver.time);
    else if (data.start) startLargeScale(data.frame, false);
    else addLargeScaleFrame(data.frame);
    return;
  }
  if (data.type === "batchCancel") {
    batchCancel = true;
    return;
  }
  if (data.type === "batch") {
    await runWorkerBatch(data.durationSec, data.outputIntervalSec);
    return;
  }
  if (data.type === "step") {
    try {
      // One outer dt at the selected time rate. Solvers CFL-split inside step;
      // do not batch repeated outer steps here to fake speed.
      if (data.dt > 1e-6) {
        solver.setVortices?.(tornadoes.report().active);
        const before = solver.time;
        const result = solver.step(data.dt, data.viewNext ? readAhead : undefined) as void | Promise<void>;
        if (result && typeof (result as Promise<void>).then === "function") {
          await withPatience(result, 90, "A step on the graphics card");
        }
        if (!(solver.time > before)) throw new Error("The storm time did not move on");
      }
      const live = asLive(solver);
      publish({
        volume: null,
        map: null,
        mapId: null,
        winds: null,
        strikes: [],
        refreshStats: false,
      });
      const gpuish = solver as LiveSolver & { syncFields?: () => Promise<void> };
      if (!gpuish.syncFields) publishLightningMap();
      else if (!ahead && performance.now() - lastFieldSyncMs < fieldGap()) publishLightningMap();
    } catch (err) {
      console.error("Stormforge step failed", err);
      if (lastSolverKind === "gpu") {
        // A lost or full graphics card fails every step after this one too. The page starts the run again without it.
        (self as unknown as { postMessage(message: unknown): void }).postMessage({
          type: "error",
          cardFailed: true,
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      publish({
        volume: null,
        map: null,
        mapId: null,
        winds: null,
        strikes: [],
        refreshStats: false,
      });
    }
    return;
  }
  if (data.type === "flash") {
    try {
      const live = asLive(solver);
      publish({
        volume: null,
        map: null,
        mapId: null,
        winds: null,
        strikes: rollWallLightning(),
        refreshStats: false,
      });
    } catch (err) {
      console.error("Stormforge lightning roll failed", err);
      publish({
        volume: null,
        map: null,
        mapId: null,
        winds: null,
        strikes: [],
        refreshStats: false,
      });
    }
    return;
  }
  if (data.type !== "view") return;
  try {
    const live = asLive(solver);
    live.setMapDomain?.(data.mapDomain === "nest" ? "nest" : "parent");

    const needFields =
      !!data.map ||
      data.winds ||
      !!data.wantSwath ||
      !!data.wantColdPool ||
      !!(data.fieldMode && data.fieldMode !== "off") ||
      !!data.probe ||
      !!data.section;

    const syncable = solver as LiveSolver & {
      syncDisplay?: () => Promise<void>;
      syncFields?: () => Promise<void>;
      packGpuMap?: (id: MapProductId, out: Uint8Array) => Promise<boolean>;
      packGpuGround?: (out: Uint8Array) => Promise<boolean>;
    };
    const inspect = !!data.probe || !!data.section;
    const gpuMaps = !!syncable.packGpuMap;
    const cpuMaps =
      (!!data.map && data.map !== "refl" && data.map !== "ltg") ||
      !!data.wantSwath ||
      !!data.wantColdPool ||
      !!(data.fieldMode && data.fieldMode !== "off") ||
      inspect ||
      data.winds;
    // Lightning is rolled from the CPU copy of the fields. On the GPU solver that
    // copy only refreshes when something reads it, so a plain 3D view never sees
    // charge build up. Refresh it (throttled) for lightning, then re-rank the storms.
    // Tornadoes need a recent copy too, whatever is on screen.
    const forLightning = !!syncable.syncFields && !lightningPaused && data.wantVolume;
    // A map read from the CPU copy must show this moment, not the last refresh.
    const rainDue = inWorld && areaRain.due(solver.time);
    const now = rainDue || needFields && (inspect || !!live.getNestInfo() || (!!data.map && cpuMaps));
    // Both reads travel together, so the picture waits for the graphics card once.
    await Promise.all([syncable.syncDisplay?.(), maybeSyncFields(now)]);
    if (forLightning && lastFieldSyncMs !== lightningSync) publishLightningMap();

    live.prepareView();
    const watching = performance.now();
    const copy = watchedSync;
    watchStorms();
    if (watchedSync !== copy) fieldWatchMs = performance.now() - watching;
    const shown = solver.displayGrid;
    const shownFields = live.displayFields;
    const mapped = live.viewGrid;
    const mappedFields = live.viewFields;
    const fell = rainDue ? areaRain.look(mapped, mappedFields, solver.time) : null;
    if (fell) {
      (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage({ type: "areaRain", ...fell }, [fell.rain.buffer]);
    }
    let volume: Uint8Array | null = null;
    let air: AirPack | null = null;
    if (data.wantVolume) {
      const d = volumeDisplaySize(shown.nx, shown.ny, shown.nz, shown.lv);
      volume = new Uint8Array(d.nx * d.ny * d.nz * 4);
      solver.packVolumeRGBA(volume);
      const p = solver.packAir?.();
      // Copies: what is sent away can no longer be read here.
      if (p) air = { ...p, air: p.air.slice(), edge: p.edge.slice() };
    }
    let map: Uint8Array | null = null;
    if (data.map) {
      map = new Uint8Array(mapBytes(data.map, mapped.nx, mapped.ny));
      let packed = false;
      if (data.map === "refl" && syncable.packGpuMap && mapped === solver.grid) {
        packed = await syncable.packGpuMap("refl", map);
      }
      if (!packed) solver.packMapProduct(data.map, map);
    }
    const level = map && data.mapWinds ? windLevelOf(data.map!) : null;
    const mapWinds = level
      ? sampleLevelWinds(mapped, overGround(mappedFields, solver.frameVelocity()), level, data.windStride ?? 4)
      : null;
    // The fields are copied twice a second anyway. The closed maps wait for such a copy, so they
    // cost no trip to the graphics card and still show one exact moment.
    let closedMap: { id: MapProductId; rgba: Uint8Array; winds: SurfaceWindSample[] | null; ms: number } | null = null;
    if (data.closedMap && (!syncable.syncFields || fieldSyncTime === solver.time)) {
      const began = performance.now();
      const rgba = new Uint8Array(mapBytes(data.closedMap, mapped.nx, mapped.ny));
      solver.packMapProduct(data.closedMap, rgba);
      const aloft = data.closedWindStride ? windLevelOf(data.closedMap) : null;
      const barbs = aloft
        ? sampleLevelWinds(mapped, overGround(mappedFields, solver.frameVelocity()), aloft, data.closedWindStride!)
        : null;
      closedMap = { id: data.closedMap, rgba, winds: barbs, ms: performance.now() - began };
    }
    const fieldsFresh = !syncable.syncFields || performance.now() - lastFieldSyncMs < fieldGap() + 50;
    const winds =
      data.winds && (fieldsFresh || !syncable.syncFields)
        ? sampleSurfaceWinds(shown, overGround(shownFields, solver.frameVelocity()), undefined, data.windStride)
        : null;
    let swath: Uint8Array | null = null;
    if (data.wantSwath && (fieldsFresh || !syncable.syncFields)) {
      swath = new Uint8Array(shown.nx * shown.ny * 4);
      packRainSwath(shown, shownFields, swath);
    }
    let coldPool: Uint8Array | null = null;
    if (data.wantColdPool && (fieldsFresh || !syncable.syncFields)) {
      coldPool = new Uint8Array(shown.nx * shown.ny * 4);
      packColdPoolMap(shown, shownFields, coldPool);
    }
    let field: Uint8Array | null = null;
    const fieldMode = data.fieldMode && data.fieldMode !== "off" ? data.fieldMode : null;
    if (fieldMode && (fieldsFresh || !syncable.syncFields)) {
      const d = volumeDisplaySize(shown.nx, shown.ny, shown.nz, shown.lv);
      field = new Uint8Array(d.nx * d.ny * d.nz * 4);
      packFieldVolume(fieldMode, shown, shownFields, field);
    }
    let ground: Uint8Array | null = null;
    if (data.wantVolume || data.map || data.winds || data.wantSwath || data.wantColdPool) {
      ground = new Uint8Array(shown.nx * shown.ny * 4);
      let packedGround = false;
      if (syncable.packGpuGround && shown === solver.grid) {
        packedGround = await syncable.packGpuGround(ground);
      }
      if (!packedGround && (fieldsFresh || !syncable.syncFields)) {
        // The 3D view moves with the domain, so the cover stays in the domain's frame.
        packGroundCover(shown, shownFields, ground);
      } else if (!packedGround) {
        ground = null;
      }
      if (ground) lying.pack(ground);
    }
    const probe = data.probe
      ? sampleColumn(mapped, overGround(mappedFields, solver.frameVelocity()), data.probe.i, data.probe.j, solver.time)
      : null;
    const section = data.section
      ? sampleSection(mapped, mappedFields, data.section)
      : null;
    let here: AirSample | null = null;
    if (data.here) {
      const nest = live.getNestInfo();
      const x = nest ? nest.x0 + data.here.xn * (nest.x1 - nest.x0) : data.here.xn;
      const y = nest ? nest.y0 + data.here.yn * (nest.y1 - nest.y0) : data.here.yn;
      here = sampleAir(shown, shownFields, data.here, live.displayOpenK, solver.frameVelocity(), surfacePressureBiasHpa(x, y));
    }
    publish({
      volume,
      air,
      map,
      mapId: data.map,
      closedMap,
      winds,
      mapWinds,
      strikes: [],
      swath,
      coldPool,
      field,
      fieldMode,
      ground,
      probe,
      section,
      marks: data.marks ? memory.take(data.marks === "all") : null,
      here,
      refreshStats: !!data.wantVolume,
    });
  } catch (err) {
    console.error("Stormforge view pack failed", err);
    publish({
      volume: null,
      map: null,
      mapId: null,
      winds: null,
      strikes: [],
      refreshStats: false,
    });
  }
}

(self as unknown as { postMessage(message: unknown): void }).postMessage({
  type: "hello",
});
