import type { LayerPlan } from "./levels";
import type { ClearAirPlan } from "./clearAir";
import { SoundingLevel } from "./thermo";
import { InitOptions, type MapSpot } from "./InitFromSounding";
import { RadiationOptions } from "./SurfaceRadiation";
import { MapProductId } from "./mapProducts";
import { SurfaceWindSample } from "./surfaceWinds";
import type { LightningCandidate, LightningStrike } from "./FluidSolver";
import type { DrawnFront, SynopticSetup } from "./synoptic";
import type { BoundarySoundingSetup } from "./boundarySoundings";
import type { AreaRain } from "./areaRain";
import type { LargeScaleFrame } from "./largeScale";
import type { OverlayField } from "../render/fields";
import type { ColumnProbe, SectionImage, SectionRequest, ProbeRequest } from "./inspect";
import { FrameStore } from "./FrameStore";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { clearing } from "./clearing";
import { singleCellOn } from "./singleCell";
import type { RainPatches } from "./rainWrap";
import type { TornadoReport } from "./tornado";
import type { PrecipLoad } from "./precipLoad";
import type { StormMarks } from "./damage";
import type { AirPack } from "./SimBackend";
import type { StirAction, StirKind } from "./stir";
import type { AirRequest, AirSample } from "./pointAir";

export interface LiveState {
  type: "state";
  time: number;
  cloudMax: number;
  rainMax: number;
  cloudMass: number;
  solarHour: number;
  sunFrac: number;
  isDay: boolean;
  clock: string;
  label: string;
  dThSfc: number;
  strikes: LightningStrike[];
  volume: Uint8Array | null;
  /** Where the air of the volume came from, from the graphics-card solver. */
  air: AirPack | null;
  map: Uint8Array | null;
  mapId: MapProductId | null;
  /** A picture for the closed maps, when it was asked for and at hand, and what it took. */
  closedMap: { id: MapProductId; rgba: Uint8Array; winds: SurfaceWindSample[] | null; ms: number } | null;
  winds: SurfaceWindSample[] | null;
  /** Wind at the height of `map`, for maps of the air aloft. */
  mapWinds: SurfaceWindSample[] | null;
  /** Where the fronts are now, so the map line follows the simulation. */
  fronts: DrawnFront[];
  /** Accumulated precip swath (nx×ny RGBA), when requested. */
  swath: Uint8Array | null;
  /** Cold-pool ground shade (nx×ny RGBA), when requested. */
  coldPool: Uint8Array | null;
  /** 3D scalar field volume (display RGBA), when requested. */
  field: Uint8Array | null;
  fieldMode: OverlayField | null;
  /** Tornadoes now, and the paths they have left. */
  tornadoes: TornadoReport;
  /** Rain on fine cells round the tornadoes, sent with a volume. */
  rainWrap: RainPatches | null;
  /** Largest hailstone (mm) of every column of the 3D area, south row first. */
  hail: { nx: number; ny: number; mm: Float32Array } | null;
  /** How hard it rains, hails and snows in every column, with no ceiling. */
  load: PrecipLoad | null;
  /** The strongest gusts and largest hail so far in the 3D area, when asked for and changed. */
  marks: StormMarks | null;
  /**
   * Ground cover, nx·ny RGBA.
   * R rain wetness, G snow depth, B largest lying hailstone, A share of the ground under hail.
   */
  ground: Uint8Array | null;
  /** How far the map has moved over the lying hail, as a share of the map. */
  hailEast: number;
  hailNorth: number;
  /** Domain travel over the ground while follow-storm is on (metres). */
  frameEast: number;
  frameNorth: number;
  followStorm: boolean;
  /** Live nest footprint in parent [0..1]^2 when a nest is active. */
  nest:
    | {
        x0: number;
        y0: number;
        x1: number;
        y1: number;
        refinement: number;
        nx: number;
        ny: number;
        xExtent: number;
        yExtent: number;
      }
    | null;
  /** Pinned column, when the Maps 2D probe is active. */
  probe: ColumnProbe | null;
  /** Vertical curtain, when a cross-section is defined. */
  section: SectionImage | null;
  /** The air where the viewer is, when it was asked for. */
  here: AirSample | null;
  /** Live worker backend: WebGPU storm-scale or CPU fallback. */
  solverKind?: "cpu" | "gpu";
}

/** Physics runs off the render thread so the camera stays smooth. */
export class LiveBridge {
  private worker: Worker;
  busy = false;
  ready = false;
  /** The worker script has loaded and can take a rebuild. */
  booted = false;
  /** Last failure from the worker, if it reported one. */
  failed: string | null = null;
  /** The graphics card failed, so runs stay on the processor until the page is loaded again. */
  cardFailed = false;
  /** The worker script itself did not load or broke, so it takes no more messages. */
  private dead = false;
  onDead: (() => void) | null = null;
  state: LiveState | null = null;
  onState: ((state: LiveState) => void) | null = null;
  /** Wall-clock strikes, independent of step/view replies. */
  onLightning: ((strikes: LightningStrike[]) => void) | null = null;
  /** Latest storm columns that can flash between sim updates. */
  onLightningMap: ((candidates: LightningCandidate[]) => void) | null = null;
  /** Rain over the map, for the synoptic model around it. */
  onAreaRain: ((rain: AreaRain) => void) | null = null;
  /** A tornado was asked for, but no cloud is low enough to hang it from. */
  onTornadoRefused: (() => void) | null = null;
  /** A disturbance went in, or found nothing to work on. */
  onStirred: ((kind: StirKind, changed: boolean) => void) | null = null;
  /** Last reported backend from the worker. */
  solverKind: "cpu" | "gpu" | null = null;
  onSolverKind: ((
    kind: "cpu" | "gpu",
    volumeCaps?: { nx: number; ny: number; nz: number },
  ) => void) | null = null;
  onBatchProgress: ((p: { frac: number; t: number; frames: number; message: string }) => void) | null =
    null;
  onBatchDone: ((store: import("./FrameStore").FrameStore) => void) | null = null;
  onBatchCancelled: (() => void) | null = null;

  constructor() {
    this.worker = this.open();
  }

  private open(): Worker {
    const worker = new Worker(new URL("./live.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (ev: MessageEvent) => {
      const data = ev.data as {
        type?: string;
        message?: string;
        kind?: "cpu" | "gpu";
        solverKind?: "cpu" | "gpu";
        volumeCaps?: { nx: number; ny: number; nz: number };
        cardFailure?: string | null;
        cardFailed?: boolean;
      };
      if (data?.type === "hello") {
        this.booted = true;
        return;
      }
      if (data?.type === "warmed") {
        this.onWarmed?.();
        return;
      }
      if (data?.type === "solver" && (data.kind === "cpu" || data.kind === "gpu")) {
        this.solverKind = data.kind;
        if (data.cardFailure) this.cardFailed = true;
        this.onSolverKind?.(data.kind, data.volumeCaps);
        return;
      }
      if (data?.type === "stirred") {
        const d = ev.data as { kind: StirKind; changed: boolean };
        this.onStirred?.(d.kind, d.changed);
        return;
      }
      if (data?.type === "tornadoRefused") {
        this.onTornadoRefused?.();
        return;
      }
      if (data?.type === "ltg") {
        const strikes = (ev.data as { strikes?: LightningStrike[] }).strikes ?? [];
        if (strikes.length) this.onLightning?.(strikes);
        return;
      }
      if (data?.type === "areaRain") {
        this.onAreaRain?.(ev.data as AreaRain);
        return;
      }
      if (data?.type === "ltgmap") {
        this.onLightningMap?.(
          (ev.data as { candidates?: LightningCandidate[] }).candidates ?? [],
        );
        return;
      }
      if (data?.type === "batchProgress") {
        this.onBatchProgress?.(data as { frac: number; t: number; frames: number; message: string });
        return;
      }
      if (data?.type === "batchDone") {
        this.busy = false;
        this.ready = true;
        const payload = ev.data as {
          nx: number;
          ny: number;
          nz: number;
          frames: import("./FrameStore").RecordedFrame[];
        };
        const store = new FrameStore(payload.nx, payload.ny, payload.nz);
        for (const frame of payload.frames) store.push(frame);
        this.onBatchDone?.(store);
        return;
      }
      if (data?.type === "batchCancelled") {
        this.busy = false;
        this.ready = true;
        this.onBatchCancelled?.();
        return;
      }
      if (data?.type === "error") {
        this.busy = false;
        this.ready = true;
        this.failed = data.message || "Physics worker failed";
        if (data.cardFailed) this.cardFailed = true;
        console.error("Stormforge physics:", this.failed);
        return;
      }
      this.busy = false;
      this.ready = true;
      this.failed = null;
      this.state = ev.data as LiveState;
      if (this.state.solverKind === "cpu" || this.state.solverKind === "gpu") {
        this.solverKind = this.state.solverKind;
        this.onSolverKind?.(this.state.solverKind);
      }
      this.onState?.(this.state);
    };
    // A thrown worker still has to release the step lock, or the clock stops.
    worker.onerror = (ev) => {
      this.busy = false;
      this.ready = false;
      this.failed = ev.message || "Physics worker failed";
      if (!this.booted) {
        this.dead = true;
        this.onDead?.();
      }
    };
    return worker;
  }

  /** Replace a worker that never answered. */
  reboot(): void {
    this.worker.terminate();
    this.busy = false;
    this.ready = false;
    this.booted = false;
    this.dead = false;
    this.failed = null;
    this.state = null;
    this.worker = this.open();
  }

  rebuild(payload: {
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
    /** Match the setup hydrostatic switch on the live worker. */
    hydrostatic?: "on" | "off" | "auto";
  }): void {
    // A worker that never loaded would leave the run waiting for good.
    if (this.dead) this.reboot();
    this.ready = false;
    this.busy = true;
    this.stormSettings();
    this.worker.postMessage({ type: "rebuild", ...payload, noGpu: this.cardFailed });
  }

  private onWarmed: (() => void) | null = null;
  /** Builds the GPU physics programs ahead of the first run. Resolves when the graphics card has answered, or after `ms`. */
  warm(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.onWarmed = resolve;
      setTimeout(resolve, ms);
      this.worker.postMessage({ type: "warm" });
    });
  }

  reset(sounding: SoundingLevel[], opts: InitOptions): void {
    this.busy = true;
    this.worker.postMessage({ type: "reset", sounding, opts });
  }

  /** Pass on the tornado and hail settings, whether only one storm may grow, and the clearing of high cloud. */
  stormSettings(): void {
    const { tornadoStrength, hailLimitCm } = getAdvanced();
    const { enableTornadoes } = getToggles();
    this.worker.postMessage({ type: "stormSettings", tornadoStrength, hailLimitCm, enableTornadoes, singleCell: singleCellOn(), clearing: clearing() });
  }

  /** Drop a tornado with this wind (m/s) under the strongest updraft. */
  tornado(wind: number, spin?: 1 | -1, at?: MapSpot): void {
    this.worker.postMessage({ type: "tornado", wind, spin, at });
  }

  /** Release a warm bubble at a place on the whole map, or in the middle. */
  bubble(strength: number, at?: MapSpot, radiusFrac?: number): void {
    this.worker.postMessage({ type: "bubble", strength, at, radiusFrac });
  }

  /** Change the air at a place (stir.ts). */
  stir(action: StirAction): void {
    this.worker.postMessage({ type: "stir", action });
  }

  radiation(radiation: Partial<RadiationOptions>): void {
    this.worker.postMessage({ type: "radiation", radiation });
  }

  clock(paused: boolean): void {
    this.worker.postMessage({ type: "clock", paused });
  }

  /** Pause or resume wall-clock lightning without touching the physics lock. */
  lightning(paused: boolean): void {
    this.worker.postMessage({ type: "ltgPause", paused });
  }

  /** Replace the synoptic pattern of the running simulation. */
  synoptic(setup: SynopticSetup): void {
    this.worker.postMessage({ type: "synoptic", setup });
  }

  /** Change the soundings that feed the domain edges. Does not reset the run. */
  boundaries(setup: BoundarySoundingSetup): void {
    this.worker.postMessage({ type: "boundaries", setup });
  }

  /** Air of the synoptic model: the first frame of a run that is under way, a later one, or none to switch it off. */
  largeScale(frame: LargeScaleFrame | null, start = false): void {
    this.worker.postMessage({ type: "largeScale", frame, start });
  }

  /** Keep the domain centered on the storm (Galilean frame). */
  followStorm(on: boolean): void {
    this.worker.postMessage({ type: "followStorm", on });
  }

  /**
   * Advance physics by `dt` simulation seconds. Speed is applied on the UI
   * thread as a time rate; the worker takes one outer step and CFL-splits.
   */
  step(payload: { dt: number; wall?: number; viewNext?: boolean }): boolean {
    if (this.busy || !this.ready) return false;
    this.busy = true;
    this.worker.postMessage({ type: "step", ...payload });
    return true;
  }

  batch(payload: { durationSec: number; outputIntervalSec: number }): boolean {
    if (this.busy || !this.ready) return false;
    this.busy = true;
    this.worker.postMessage({ type: "batch", ...payload });
    return true;
  }

  cancelBatch(): void {
    this.worker.postMessage({ type: "batchCancel" });
  }

  /** Roll display lightning on the wall clock. Does not advance the solver. */
  flash(payload: { wall: number }): boolean {
    if (this.busy || !this.ready) return false;
    this.busy = true;
    this.worker.postMessage({ type: "flash", ...payload });
    return true;
  }

  /** Pack whatever the screen is showing. Does not advance the solver. */
  view(payload: {
    wantVolume: boolean;
    map: MapProductId | null;
    /** A picture for the closed maps. Left out of the answer when it would cost an extra read. */
    closedMap?: MapProductId | null;
    /** Send the wind at the height of that picture too, on this spacing. */
    closedWindStride?: number;
    winds: boolean;
    windStride?: number;
    /** Send the wind at the height of the map along with it. */
    mapWinds?: boolean;
    wantSwath?: boolean;
    wantColdPool?: boolean;
    fieldMode?: OverlayField;
    probe?: ProbeRequest | null;
    section?: SectionRequest | null;
    mapDomain?: "parent" | "nest";
    /** Gusts and hail so far, for the damage: "new" only when there is more, "all" in any case. */
    marks?: "new" | "all" | null;
    /** Where the viewer is, for the conditions readout. */
    here?: AirRequest | null;
  }): boolean {
    if (this.busy || !this.ready) return false;
    this.busy = true;
    this.worker.postMessage({ type: "view", ...payload });
    return true;
  }

  dispose(): void {
    this.worker.terminate();
  }
}
