/**
 * Solver backend contract.
 *
 * The CPU FluidSolver is the reference fallback backend. A WebGPU backend
 * (Phase 2) implements the same operations — initialization, reset, step,
 * diagnostics, and field readback — while performing the arithmetic on the GPU
 * and performing async command submission/readback under the hood. The shell
 * (App, LiveBridge, BatchRunner) programs against this interface so no backend
 * can be swapped in without changing the synchronous solver contract.
 *
 * Field storage is deliberately exposed as SimFields views. For the CPU backend
 * these are the live Float32Arrays. A tiled/GPU backend materializes read-only
 * views on readback (packVolumeRGBA/packMapProduct/cloudRainStats) rather than
 * keeping one monolithic resident array.
 */

import type { Grid3D } from "./Grid3D";
import type { SimFields, InitOptions } from "./InitFromSounding";
import type { SoundingLevel } from "./thermo";
import type { RadiationOptions, SolarStatus } from "./SurfaceRadiation";
import type { MapProductId } from "./mapProducts";
import type { LightningStrike } from "./FluidSolver";
import type { SynopticSetup } from "./synoptic";
import type { StirAction } from "./stir";
import type { TornadoState } from "./tornado";
import type { BoundarySoundingSetup } from "./boundarySoundings";

/** Backend selector. "cpu" is the only shipping backend; "gpu" is Phase 2. */
export type SolverKind = "cpu" | "gpu";

export type HydrostaticMode = "auto" | "on" | "off";

export interface PhysicsMode {
  /** hydrostatic dynamics for large dx; nonhydrostatic below the threshold. */
  hydrostatic: HydrostaticMode;
  /** Cumulus parameterization on coarse grids (off in convection-resolving nests). */
  cumulusParameterization: boolean;
  /** Run slow physics (radiation/microphysics/BL) at reduced cadence. */
  splitPhysics: boolean;
}

/** One nested refinement region, in normalized [0..1]^2 domain coords. */
export interface NestDef {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  refinement: number; // >= 1, integer
  dtFactor: number; // timestep relative to parent
}

/**
 * Extent + resolution description of a domain, independent of cell count.
 * nx/ny are derived from extent/dx; physical extent is the source of truth.
 */
export interface DomainConfig {
  extentX: number; // meters
  extentY: number; // meters
  dx: number; // target cell size X (m)
  dy: number; // target cell size Y (m)
  nz: number;
  zTop: number;
  nests?: NestDef[];
  physics?: PhysicsMode;
}

/** Aggregate readback diagnostics the shell displays each frame. */
export interface SimDiagnostics {
  time: number;
  stepCount: number;
  cloudMax: number;
  rainMax: number;
  cloudMass: number;
  solarHour: number;
}

/**
 * Equivalent operations across CPU and GPU backends. step(dt) is synchronous
 * from the shell's perspective; a GPU backend may batch work internally and
 * synchronize before returning so the next readback sees a consistent state.
 */
/** See airTraceWgsl.ts. Rows run as in the cloud volume: x east, y up, z south. */
export interface AirPack {
  /** Size of the two distance sets (nx east, nz up, ny south). */
  nx: number;
  ny: number;
  nz: number;
  /** Storm time it belongs to, s. */
  time: number;
  /** Distances travelled as half floats, four per cell: the first set, then the second. */
  air: Uint16Array;
  /** Distance from saturation, smoothness and rotation, at the size of the cloud volume. */
  edge: Uint8Array;
}

export interface SimBackend {
  readonly kind: SolverKind;
  readonly grid: Grid3D;
  /** Grid shown in the 3D view. A nest uses the child grid. */
  readonly displayGrid: Grid3D;
  /** Choose which domain a map product is packed from. */
  setMapDomain?(domain: "parent" | "nest"): void;
  /** Current field snapshot (live arrays on CPU; materialized view on GPU). */
  fields: SimFields;
  time: number;
  readonly stepCount: number;
  clockPaused: boolean;
  /** Hydrostatic balance mode. "auto" uses hydrostatic balance above ~5 km dx. */
  hydrostatic: HydrostaticMode;
  readonly radiation: RadiationOptions;
  vorticityStrength: number;

  rebuild(grid: Grid3D, sounding: SoundingLevel[], opts: InitOptions): void;
  reset(sounding: SoundingLevel[], opts: InitOptions): void;
  /**
   * Replace the synoptic pattern (fronts, highs/lows) of the running
   * simulation without restarting it. The difference between the old and
   * new pattern is applied once (θ, moisture, geostrophic wind);
   * there is no per-step front relaxation.
   */
  setSynoptic(setup: SynopticSetup): void;
  /**
   * Replace the soundings that feed lateral inflow.
   * Does not reinitialize the domain or restart the clock.
   */
  setBoundarySoundings(setup: BoundarySoundingSetup): void;
  setRadiation(partial: Partial<RadiationOptions>): void;
  setSolarHour(hour: number): void;
  getSolarStatus(): SolarStatus;
  /**
   * Move the map with the storms (see stormFollow.ts).
   * Takes the storm motion off the winds; the ground slides by underneath.
   */
  setFollowStorm(on: boolean): void;
  /** Whether the domain is currently storm-following. */
  getFollowStorm(): boolean;
  /** Metres the domain has travelled over the ground (east, north). */
  frameOffset(): { east: number; north: number };
  /** Speed of the map over the ground, m/s. */
  frameVelocity(): { u: number; v: number };
  /** Tornadoes whose wind turns the simulated air from the next step on (see vortexForce.ts). */
  setVortices?(list: TornadoState[]): void;
  /**
   * `submitted` runs once the card has been given the whole step, before it is done, so that
   * whatever is read back next can wait for the card together with it. Only GPU solvers call it.
   */
  step(dt: number, submitted?: () => void): void;
  respawnBubble(opts?: Partial<InitOptions>): void;
  /** Change the air at a place (stir.ts). False when there was nothing there to work on. */
  stir?(action: StirAction): boolean;
  packVolumeRGBA(out: Uint8Array): void;
  /** Where the air came from and how near it is to forming cloud, for the 3D view. */
  packAir?(): AirPack | null;
  /** MeteoLAB column map for cloud bases / mammatus (display nx×ny RGBA). */
  packMapProduct(id: MapProductId, out: Uint8Array): void;
  cloudRainStats(): { cloudMax: number; rainMax: number; cloudMass: number };
  rollLightning(dt: number): LightningStrike[];
  /**
   * GPU backends: pack volume + stats on device and read back only those.
   * No-op on CPU. Call before packVolumeRGBA / cloudRainStats after steps.
   */
  syncDisplay?(): Promise<void>;
  /** GPU backends: mirror full fields to CPU (hybrid nest / debug). */
  syncFields?(): Promise<void>;
  dispose?(): void;
}
