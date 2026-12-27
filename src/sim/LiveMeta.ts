/**
 * Main-thread metadata stand-in for a live session.
 *
 * The worker owns the physics grid. App still needs a SimBackend-shaped
 * object for grid, sounding profiles, radiation, and UI commands; those
 * commands are forwarded to LiveBridge. This keeps a second full
 * prognostic grid off the render thread.
 */

import { Grid3D } from "./Grid3D";
import type { SimBackend, SolverKind, HydrostaticMode } from "./SimBackend";
import {
  createFields,
  type InitOptions,
  type SimFields,
} from "./InitFromSounding";
import {
  interpolateProfile,
  mixingRatio,
  eFromDewpointC,
  thetaFromT,
  SoundingLevel,
} from "./thermo";
import {
  DEFAULT_RADIATION,
  solarStatus,
  type RadiationOptions,
  type SolarStatus,
} from "./SurfaceRadiation";
import type { MapProductId } from "./mapProducts";
import type { LightningStrike } from "./FluidSolver";
import type { SynopticSetup } from "./synoptic";
import type { BoundarySoundingSetup } from "./boundarySoundings";

export class LiveMeta implements SimBackend {
  readonly kind: SolverKind = "cpu";
  grid: Grid3D;
  fields: SimFields;
  time = 0;
  stepCount = 0;
  clockPaused = false;
  radiation: RadiationOptions = { ...DEFAULT_RADIATION };
  vorticityStrength = 0;
  hydrostatic: HydrostaticMode = "auto";
  private followStorm = false;

  constructor(grid: Grid3D) {
    this.grid = grid;
    this.fields = createMetaFields(grid);
  }

  get displayGrid(): Grid3D {
    return this.grid;
  }

  rebuild(grid: Grid3D, sounding: SoundingLevel[], _opts: InitOptions): void {
    this.grid = grid;
    this.fields = createMetaFields(grid);
    fillProfiles(grid, sounding, this.fields);
    this.time = 0;
    this.stepCount = 0;
  }

  reset(sounding: SoundingLevel[], opts: InitOptions): void {
    this.rebuild(this.grid, sounding, opts);
  }

  setSynoptic(_setup: SynopticSetup): void {}
  setBoundarySoundings(_setup: BoundarySoundingSetup): void {}

  setRadiation(partial: Partial<RadiationOptions>): void {
    this.radiation = { ...this.radiation, ...partial };
    if (this.radiation.month < 1) this.radiation.month = 1;
    if (this.radiation.month > 12) this.radiation.month = 12;
    this.radiation.latitudeDeg = Math.max(-90, Math.min(90, this.radiation.latitudeDeg));
    this.radiation.solarHour = ((this.radiation.solarHour % 24) + 24) % 24;
  }
  setSolarHour(hour: number): void {
    this.radiation.solarHour = ((hour % 24) + 24) % 24;
  }
  getSolarStatus(): SolarStatus {
    return solarStatus(this.radiation);
  }
  setFollowStorm(on: boolean): void {
    this.followStorm = on;
  }
  getFollowStorm(): boolean {
    return this.followStorm;
  }
  frameOffset(): { east: number; north: number } {
    return { east: 0, north: 0 };
  }
  frameVelocity(): { u: number; v: number } {
    return { u: 0, v: 0 };
  }
  step(_dt: number): void {}
  respawnBubble(_opts?: Partial<InitOptions>): void {}
  packVolumeRGBA(out: Uint8Array): void {
    out.fill(0);
  }
  packMapProduct(_id: MapProductId, out: Uint8Array): void {
    out.fill(0);
  }
  cloudRainStats(): { cloudMax: number; rainMax: number; cloudMass: number } {
    return { cloudMax: 0, rainMax: 0, cloudMass: 0 };
  }
  rollLightning(_dt: number): LightningStrike[] {
    return [];
  }
}

function createMetaFields(grid: Grid3D): SimFields {
  const fields = createFields({
    ...grid,
    n: 0,
    nu: 0,
    nv: 0,
    nw: 0,
    nx: grid.nx,
    ny: grid.ny,
    nz: grid.nz,
  } as Grid3D);
  // Surface winds and the first sounding row stay allocated; 3-D prognostics
  // live on the worker.
  fields.u = new Float32Array(grid.nu);
  fields.v = new Float32Array(grid.nv);
  fields.w = new Float32Array(grid.nw);
  fields.theta = new Float32Array(grid.nx * grid.ny);
  return fields;
}

function fillProfiles(grid: Grid3D, sounding: SoundingLevel[], fields: SimFields): void {
  const { nz, dz } = grid;
  for (let k = 0; k < nz; k++) {
    const z = (k + 0.5) * dz;
    const lvl = interpolateProfile(sounding, z);
    fields.theta0[k] = thetaFromT(lvl.T, lvl.p);
    fields.qv0[k] = mixingRatio(eFromDewpointC(lvl.Td - 273.15), lvl.p);
    fields.p0[k] = lvl.p;
    fields.u0[k] = lvl.u;
    fields.v0[k] = lvl.v;
  }
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < grid.ny; j++) {
      for (let i = 0; i <= grid.nx; i++) {
        fields.u[grid.uIdx(i, j, k)] = fields.u0[k];
      }
    }
    for (let j = 0; j <= grid.ny; j++) {
      for (let i = 0; i < grid.nx; i++) {
        fields.v[grid.vIdx(i, j, k)] = fields.v0[k];
      }
    }
  }
  for (let i = 0; i < grid.nx * grid.ny; i++) fields.theta[i] = fields.theta0[0];
}
