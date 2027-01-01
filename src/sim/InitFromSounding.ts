import { Grid3D } from "./Grid3D";
import type { SurfaceSpec } from "./surface";
import { SynopticSetup, applySynopticFeatures } from "./synoptic";
import type { BoundarySoundingSetup } from "./boundarySoundings";
import type { LargeScaleFrame } from "./largeScale";
import {
  SoundingLevel,
  interpolateProfile,
  mixingRatio,
  qsat,
  soundingVapour,
  thetaFromT,
  TFromTheta,
} from "./thermo";

export interface SimFields {
  /** C-grid u on x-faces ((nx+1)·ny·nz). */
  u: Float32Array;
  /** C-grid v on y-faces (nx·(ny+1)·nz). */
  v: Float32Array;
  /** C-grid w on z-faces (nx·ny·(nz+1)). */
  w: Float32Array;
  theta: Float32Array;
  qv: Float32Array;
  qc: Float32Array;
  qr: Float32Array;
  qi: Float32Array; // cloud ice
  qs: Float32Array; // snow
  qg: Float32Array; // graupel
  qh: Float32Array; // hail
  /** Ice crystals per kg of air, transported with qi (Lin-style single moment). */
  ni: Float32Array;
  /** Surface rain accumulation, mm liquid equivalent (nx·ny). */
  rainAccum: Float32Array;
  /** Surface snow and graupel accumulation, mm liquid equivalent (nx·ny). */
  snowAccum: Float32Array;
  /** Physical snow depth from snow sedimentation, metres (nx·ny). */
  snowDepth: Float32Array;
  /** 2 m temperature (K) and 10 m wind over the ground (m/s), once running. */
  t2m?: Float32Array;
  wind10?: Float32Array;
  /** Surface sensible and latent heat flux, upward (W/m²), once running. */
  shf?: Float32Array;
  lhf?: Float32Array;
  /** All hail that has reached the ground, mm liquid equivalent (nx·ny). It never shrinks. */
  hailAccum: Float32Array;
  /** Hail still lying there, mm liquid equivalent (groundHail.ts), once running. */
  hailLying?: Float32Array;
  /** Instantaneous surface precipitation rate, mm/h liquid equivalent (nx·ny). */
  precipRate: Float32Array;
  /** Anelastic pressure / π' at cell centers. */
  p: Float32Array;
  /** Base-state potential temperature (1D, nz). */
  theta0: Float32Array;
  /** Base-state vapor (1D, nz). */
  qv0: Float32Array;
  /** Base-state pressure (1D, nz). */
  p0: Float32Array;
  /** Base-state density at cell centers (1D, nz). */
  rho0: Float32Array;
  /** Base-state density on w-faces (1D, nz+1). */
  rho0w: Float32Array;
  /** Base-state u/v wind (1D, nz). */
  u0: Float32Array;
  v0: Float32Array;
  /**
   * Geostrophically balanced reference wind (same layout as u / v): the
   * initial hodograph plus painted highs, lows and fronts. Coriolis acts on
   * the departure from it, so the large-scale flow stays put instead of
   * rotating as one. Captured lazily when absent.
   */
  /** Share of the drawn pattern in uBal and vBal, which moves with it. */
  patternU?: Float32Array;
  patternV?: Float32Array;
  uBal?: Float32Array;
  vBal?: Float32Array;
}

/** Snapshot the current wind as the balanced reference wind. */
export function captureBalancedWind(f: SimFields): void {
  if (f.uBal && f.uBal.length === f.u.length) f.uBal.set(f.u);
  else f.uBal = Float32Array.from(f.u);
  if (f.vBal && f.vBal.length === f.v.length) f.vBal.set(f.v);
  else f.vBal = Float32Array.from(f.v);
}

/** Make sure a balanced reference wind exists and matches the grid. */
export function ensureBalancedWind(f: SimFields): void {
  if (
    !f.uBal ||
    !f.vBal ||
    f.uBal.length !== f.u.length ||
    f.vBal.length !== f.v.length
  ) {
    captureBalancedWind(f);
  }
}

/** Shift the balanced reference wind by a uniform (du, dv). */
export function shiftBalancedWind(f: SimFields, du: number, dv: number): void {
  ensureBalancedWind(f);
  if (du !== 0) for (let i = 0; i < f.uBal!.length; i++) f.uBal![i] += du;
  if (dv !== 0) for (let i = 0; i < f.vBal!.length; i++) f.vBal![i] += dv;
}

export function createFields(grid: Grid3D): SimFields {
  const n = grid.n;
  const nz = grid.nz;
  return {
    u: new Float32Array(grid.nu),
    v: new Float32Array(grid.nv),
    w: new Float32Array(grid.nw),
    theta: new Float32Array(n),
    qv: new Float32Array(n),
    qc: new Float32Array(n),
    qr: new Float32Array(n),
    qi: new Float32Array(n),
    qs: new Float32Array(n),
    qg: new Float32Array(n),
    qh: new Float32Array(n),
    ni: new Float32Array(n),
    rainAccum: new Float32Array(grid.nx * grid.ny),
    snowAccum: new Float32Array(grid.nx * grid.ny),
    snowDepth: new Float32Array(grid.nx * grid.ny),
    hailAccum: new Float32Array(grid.nx * grid.ny),
    precipRate: new Float32Array(grid.nx * grid.ny),
    p: new Float32Array(n),
    theta0: new Float32Array(nz),
    qv0: new Float32Array(nz),
    p0: new Float32Array(nz),
    rho0: new Float32Array(nz),
    rho0w: new Float32Array(nz + 1),
    u0: new Float32Array(nz),
    v0: new Float32Array(nz),
  };
}

/** A place on the map, 0..1 from the west (x) and from the south (y). */
export interface MapSpot {
  x: number;
  y: number;
}

/** Centre and radius of a warm bubble, metres from the south-west corner. */
export interface BubbleShape {
  bubbleR: number;
  /** Half its height. */
  bubbleH: number;
  cx: number;
  cy: number;
  cz: number;
}

/** Size of the first bubble and of every bubble placed by hand. */
export const BUBBLE_RADIUS_FRAC = 0.14;

export interface InitOptions {
  bubbleStrength: number; // K at center
  bubbleRadiusFrac?: number; // fraction of domain
  /** Where the bubble goes, 0..1 from the west and south. Omitted: the middle. */
  bubbleAt?: MapSpot;
  /** Drawn fronts, highs, and lows. Omitted runs use the default pattern. */
  synoptic?: SynopticSetup;
  /** Painted height field, sea mask, SST, and one nest. */
  surface?: SurfaceSpec | null;
  /** Per-edge soundings that feed lateral inflow. Omitted copies `sounding`. */
  boundaries?: BoundarySoundingSetup;
  /** The synoptic model is on: the air over the area at the start. */
  largeScale?: LargeScaleFrame | null;
}

/** Near-surface warm/moist bubble geometry, in the middle of the domain unless placed. */
export function bubbleGeometry(
  grid: Grid3D,
  radiusFrac = BUBBLE_RADIUS_FRAC,
  at?: MapSpot,
): BubbleShape {
  const bubbleR =
    radiusFrac * Math.min(grid.xExtent, grid.yExtent, grid.zTop);
  const clip = (v: number) => Math.min(1, Math.max(0, v));
  return {
    // A picked spot can lie anywhere between cell centres, so on coarse maps the
    // bubble grows until it is sure to reach some.
    bubbleR: at ? Math.max(bubbleR, 1.5 * Math.max(grid.dx, grid.dy)) : bubbleR,
    bubbleH: bubbleR * 0.65,
    cx: at ? clip(at.x) * grid.xExtent : grid.xExtent / 2,
    cy: at ? clip(at.y) * grid.yExtent : grid.yExtent / 2,
    cz: Math.min(1400, Math.max(grid.lv.even ? grid.dz * 2.5 : 0, grid.zTop * 0.1)),
  };
}

/**
 * Inject a CM1-style warm moist bubble into the current fields
 * without wiping the rest of the domain.
 */
export function spawnInitBubble(
  grid: Grid3D,
  fields: SimFields,
  opts: InitOptions,
  shape: BubbleShape = bubbleGeometry(grid, opts.bubbleRadiusFrac, opts.bubbleAt),
): void {
  if (opts.bubbleStrength <= 0) return;
  const { nx, ny, nz, dx, dy, lv } = grid;
  const { bubbleR, bubbleH, cx, cy, cz } = shape;
  /** Shortest way to the centre, which on a wrapped map can lead over the edge. */
  const across = (d: number, span: number) =>
    grid.wrap ? d - span * Math.round(d / span) : d;

  for (let k = 0; k < nz; k++) {
    const z = lv.zc[k];
    for (let j = 0; j < ny; j++) {
      const y = (j + 0.5) * dy;
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * dx;
        const rx = across(x - cx, grid.xExtent) / bubbleR;
        const ry = across(y - cy, grid.yExtent) / bubbleR;
        const rz = (z - cz) / bubbleH;
        const r2 = rx * rx + ry * ry + rz * rz;
        if (r2 >= 1) continue;

        const id = grid.idx(i, j, k);
        const wgt = Math.cos(0.5 * Math.PI * Math.sqrt(r2));
        const amp = wgt * wgt;
        let th = fields.theta[id] + opts.bubbleStrength * amp;
        const qsBubble = qsat(TFromTheta(th, fields.p0[k]), fields.p0[k]);
        const qcSeed = 0.0015 * amp * Math.max(0.4, opts.bubbleStrength / 3);
        const qv = Math.max(fields.qv[id], qsBubble * (1.01 + 0.04 * amp));

        fields.theta[id] = th;
        fields.qv[id] = Math.max(0, qv);
        fields.qc[id] = Math.max(fields.qc[id], qcSeed);
        // Kick a small updraft on the w-faces bounding this cell
        const kick = 2.5 * amp;
        const wk = grid.wIdx(i, j, k);
        const wk1 = grid.wIdx(i, j, k + 1);
        fields.w[wk] = Math.max(fields.w[wk], kick * 0.5);
        fields.w[wk1] = Math.max(fields.w[wk1], kick * 0.5);
      }
    }
  }
  // Enforce impermeable lids
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      fields.w[grid.wIdx(i, j, 0)] = 0;
      fields.w[grid.wIdx(i, j, nz)] = 0;
    }
  }
}

/**
 * Initialize horizontally uniform columns from a sounding,
 * plus an optional warm moist bubble (CM1-style trigger).
 */
export function initFromSounding(
  grid: Grid3D,
  sounding: SoundingLevel[],
  fields: SimFields,
  opts: InitOptions,
): void {
  const { nx, ny, nz } = grid;

  for (let k = 0; k < nz; k++) {
    const z = grid.lv.zc[k];
    const lvl = interpolateProfile(sounding, z);
    const qv = soundingVapour(lvl);
    const th = thetaFromT(lvl.T, lvl.p);
    fields.theta0[k] = th;
    fields.qv0[k] = qv;
    fields.p0[k] = lvl.p;
    fields.rho0[k] = lvl.p / (287.05 * lvl.T);
    fields.u0[k] = lvl.u;
    fields.v0[k] = lvl.v;
  }

  // w-face densities (extrapolate at lids)
  fields.rho0w[0] = fields.rho0[0];
  fields.rho0w[nz] = fields.rho0[nz - 1];
  for (let k = 1; k < nz; k++) {
    fields.rho0w[k] = 0.5 * (fields.rho0[k - 1] + fields.rho0[k]);
  }

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = grid.idx(i, j, k);
        fields.theta[id] = fields.theta0[k];
        fields.qv[id] = fields.qv0[k];
        fields.qc[id] = 0;
        fields.qr[id] = 0;
        fields.qi[id] = 0;
        fields.qs[id] = 0;
        fields.qg[id] = 0;
        fields.qh[id] = 0;
        fields.ni[id] = 0;
        fields.p[id] = 0;
      }
    }
  }

  // Face winds from sounding
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i <= nx; i++) {
        fields.u[grid.uIdx(i, j, k)] = fields.u0[k];
      }
    }
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i < nx; i++) {
        fields.v[grid.vIdx(i, j, k)] = fields.v0[k];
      }
    }
  }
  fields.w.fill(0);

  applySynopticFeatures(grid, fields, opts.synoptic);
  // The wind painted so far is the balanced large-scale flow; the bubble
  // below only adds a small w kick.
  captureBalancedWind(fields);
  fields.rainAccum.fill(0);
  fields.snowAccum.fill(0);
  fields.snowDepth.fill(0);
  fields.t2m = undefined;
  fields.wind10 = undefined;
  fields.shf = undefined;
  fields.lhf = undefined;
  fields.hailAccum.fill(0);
  fields.hailLying = undefined;
  fields.precipRate.fill(0);

  if (opts.bubbleStrength > 0) {
    spawnInitBubble(grid, fields, opts);
  }
}
