/**
 * Surface energy balance, ground temperature, and the convective boundary layer.
 *
 * Every column solves, in W/m²,
 *
 *   SW(1 − α) + ε(LW↓ − σTs⁴) = H + LE + G
 *
 * with a force–restore ground (Deardorff 1978; Noilhan & Planton 1989), bulk
 * transfer coefficients corrected for stability (Louis 1982), clear-sky
 * sunlight from Haurwitz (1945), clear-sky longwave from Brutsaert (1975), and
 * cloud transmission from the column's own liquid and ice. The heat and vapour
 * that leave the ground are exactly what the lowest air cell receives; a
 * flux-driven K-profile then carries them through the mixed layer.
 *
 * `surfaceEnergyWgsl.ts` is the GPU port. Change both together:
 * scripts/smoke-surface-energy.ts and smoke-webgpu compare them.
 */

import { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { CP, G, LV, P0, RD, RV, exnerFromP, qsat } from "./thermo";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { coverAlbedo, coverRoughness } from "./surface";
import {
  columnPlace,
  cosZenith,
  dayOfYear,
  sunAt,
  sunOverCentre,
  type ColumnPlace,
  type RadiationOptions,
  type SunVector,
} from "./SurfaceRadiation";
import { updateNearSurface } from "./nearSurface";

export const SIGMA = 5.670374e-8;
/** Longwave emissivity of soil, plants, and water. */
export const EMISS = 0.97;
const KAPPA = 0.4;
const OMEGA_DAY = (2 * Math.PI) / 86400;
/** 2·sqrt(π/day): C_T = this / thermal inertia (K m² J⁻¹). */
const CT_NUM = 2 * Math.sqrt(Math.PI / 86400);
/** Volumetric heat capacity of water (J m⁻³ K⁻¹). */
const RHOC_WATER = 4.18e6;
export const OCEAN_MIX_DEPTH = 30;
export const LAKE_MIX_DEPTH = 4;
/** Rain (mm) that takes the evaporating soil layer from dry to saturated. */
const SOIL_BUCKET_MM = 40;
/** Longest storm time between two looks at sky and sun (s). */
const MAX_SUBSTEP = 300;
/** Longest single energy-balance step, in seconds of the ground's own clock. */
export const MAX_GROUND_STEP = 600;
/** Levels the boundary-layer solve can span. The GPU arrays share this. */
export const PBL_MAX_LEVELS = 64;
export const PBL_MAX_DEPTH = 4500;
const LF = 3.34e5;
const RHO_SNOW = 100;

/** Unpainted ground is semi-dry grassland, not desert. */
export function effectiveSoil(painted: number): number {
  return 0.2 + 0.8 * clamp(painted, 0, 1);
}
export function effectiveVeg(painted: number): number {
  return 0.2 + 0.8 * clamp(painted, 0, 1);
}

/** Per-column ground state and the fluxes of the latest pass (nx·ny each). */
export interface SurfaceState {
  /** Skin temperature (K). */
  ts: Float32Array;
  /** Deep (daily-mean) ground temperature (K). */
  t2: Float32Array;
  /** Soil wetness 0–1. Rain fills it, evaporation empties it. */
  soil: Float32Array;
  /** rainAccum at the previous pass, so only new rain wets the soil. */
  rain: Float32Array;
  /** Sensible and latent heat flux, positive upward (W/m²). */
  sh: Float32Array;
  lh: Float32Array;
  /** Net radiation, positive into the ground (W/m²). */
  rnet: Float32Array;
  /** Sunlight reaching flat ground (W/m²). */
  swDown: Float32Array;
  /** Mixed-layer depth above ground (m). */
  zi: Float32Array;
  /** Surface drag Cd·|U| (m/s). */
  cdU: Float32Array;
  /** Eddy diffusivity at the top face of each cell (m²/s), for the wind. */
  km: Float32Array;
}

export interface SurfaceContext {
  landMask: Float32Array;
  height?: Float32Array | null;
  openK?: Uint16Array | null;
  soil?: Float32Array | null;
  veg?: Float32Array | null;
  kind?: Float32Array | null;
  /** Painted water temperature (°C). */
  waterTemp?: Float32Array | null;
  radiation: RadiationOptions;
  /** Where the columns lie on the Earth. Left out: this grid is the whole map. */
  place?: ColumnPlace | null;
  /** The sun is held still while the storm goes on. Its heat then flows at the natural rate. */
  sunHeld?: boolean;
  /** Velocity of the grid over the ground, when the domain follows a storm. */
  frameU?: number;
  frameV?: number;
}

/** Domain-wide forcing for one pass. Shared by both solvers. */
export interface SurfaceForcing {
  /** The sun over the middle of the map. */
  sun: SunVector;
  /** Clear-sky sunlight coefficient: SW = swTop · μ · exp(−swDepth · p/p₀ / μ). */
  swTop: number;
  swDepth: number;
  lwLand: number;
  lwWater: number;
  /** Multiplier on longwave where the sun is down. */
  lwNight: number;
  evapLand: number;
  evapVeg: number;
  evapWater: number;
  /** Multiplier on air–water exchange. */
  waterExch: number;
  albLand: number;
  albWater: number;
  slope: number;
  roughVeg: number;
  drag: number;
  mix: number;
  landWater: boolean;
  /** Seconds of the sun's clock per physics second, for land and the air mixed by it. */
  pace: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Clear-sky sunlight on flat ground at pressure `ps` (Haurwitz), W/m². */
export function clearSkySolar(
  latDeg: number,
  month: number,
  hour: number,
  ps = P0,
  turbidity = 1,
): number {
  const mu = cosZenith(latDeg, month, hour);
  if (mu <= 0.005) return 0;
  return (
    1098 * earthSunFactor(month) * mu * Math.exp((-0.057 * turbidity * (ps / P0)) / mu)
  );
}

/** (mean Earth–Sun distance / distance)²: ±3.3 % through the year. */
export function earthSunFactor(month: number): number {
  return 1 + 0.033 * Math.cos((2 * Math.PI * dayOfYear(month)) / 365);
}

/** The sun over one column. */
interface LocalSun {
  dir: SunVector;
  /** Sine of the sun's height. */
  mu: number;
  /** Diffuse share of clear-sky sunlight. */
  diffuse: number;
  /** Longwave multiplier: `lwNight` after dark. */
  lw: number;
}

export function diffuseShare(mu: number): number {
  return clamp(0.1 + 0.5 * Math.exp(-Math.max(mu, 0) / 0.15), 0, 1);
}

const local: LocalSun = { dir: { east: 0, north: 0, up: 0 }, mu: 0, diffuse: 0, lw: 1 };

function findSun(F: SurfaceForcing, x: number, y: number): void {
  local.mu = sunAt(F.sun, x, y, local.dir).up;
  local.diffuse = diffuseShare(local.mu);
  local.lw = local.mu < 0.02 ? F.lwNight : 1;
}

export function surfaceForcing(rad: RadiationOptions, sunHeld = false): SurfaceForcing {
  const S = getAdvanced();
  const T = getToggles();
  const bowen = T.enableBowenSplit ? 1 : 0;
  return {
    sun: sunOverCentre(rad),
    swTop: 1098 * earthSunFactor(rad.month) * S.swHeating,
    swDepth: 0.057 * (S.airMassSoft / 0.12),
    lwLand: S.lwLandCooling,
    lwWater: S.lwWaterCooling,
    lwNight: T.enableNightCooling ? S.nightCoolBoost : 0,
    evapLand: bowen * S.evaporativeLand * (T.enableSoilMoisture ? S.soilMoistureFlux : 1),
    evapVeg: S.vegMoistureFlux,
    evapWater: bowen * S.evaporativeWater,
    waterExch: T.enableSST ? S.sstTau : 0,
    albLand: S.landAlbedo / 0.18,
    albWater: S.waterAlbedo / 0.06,
    slope: T.enableSlopeAspect ? clamp(S.slopeAspectGain, 0, 2) : 0,
    roughVeg: S.roughnessVeg,
    drag: T.enableTerrainDrag ? S.terrainDrag : 0,
    mix: S.heatDepth * S.vertMixing,
    landWater: T.enableLandWaterContrast,
    pace: (sunHeld ? 1 : Math.max(1, rad.diurnalSpeed)) * Math.max(0.2, S.radiationPace),
  };
}

/** Open-water albedo for direct sun: mirror-like only when the sun is low. */
export function waterAlbedoAt(mu: number): number {
  return 0.037 / (1.1 * Math.pow(Math.max(mu, 0), 1.4) + 0.15);
}

/**
 * Stability factor for heat (`k` = 3) or momentum (`k` = 2): Louis (1982) in
 * unstable air, the longer-tailed Viterbo et al. (1999) form in stable air so
 * calm nights keep some exchange with the ground.
 */
export function louis(rib: number, cn: number, zOverZ0: number, k: number): number {
  const b = 5;
  if (rib < 0) {
    return 1 - (k * b * rib) / (1 + 3 * b * 5 * cn * Math.sqrt(-rib * zOverZ0));
  }
  const s = Math.sqrt(1 + rib);
  return k > 2.5 ? 1 / (1 + 2 * b * rib * s) : 1 / (1 + (2 * b * rib) / s);
}

export function createSurfaceState(n: number, nz: number): SurfaceState {
  const a = () => new Float32Array(n);
  return {
    ts: a(), t2: a(), soil: a(), rain: a(), sh: a(), lh: a(),
    rnet: a(), swDown: a(), zi: a(), cdU: a(),
    km: new Float32Array(n * nz),
  };
}

/** What the sky does to one column. */
interface Sky {
  trans: number;
  beam: number;
  /** Longwave from cloud, already weighted for what hides it (W/m²). */
  lwCloud: number;
}

/** Everything about one column that does not change during a pass. */
interface Column {
  water: boolean;
  veg: number;
  z1: number;
  /** What the air half a layer over the painted ground is warmer than the lowest open cell (K of potential temperature). */
  off: number;
  ps: number;
  exS: number;
  /** Exner factor of the lowest open cell. */
  ex1: number;
  rho: number;
  z0: number;
  z0h: number;
  ct: number;
  omega: number;
  albedo: number;
  slopeBeam: number;
  sw: number;
  lwClear: number;
  lwScale: number;
  evap: number;
  wind2: number;
  snow: number;
}

interface FluxOut {
  h: number;
  e: number;
  cdU: number;
  chU: number;
  rnet: number;
  ts: number;
  /** Energy left over once snow holds the skin at 0 °C (J/m²). */
  melt: number;
}

/**
 * One implicit energy-balance step of `dt` seconds on the ground's clock. Fluxes
 * are linear in the new skin temperature, so the air gets exactly what the
 * ground loses.
 */
function energyStep(
  c: Column,
  F: SurfaceForcing,
  ts: number,
  t2: number,
  soil: number,
  thA: number,
  qA: number,
  hPrev: number,
  zi: number,
  dt: number,
  airCap: number,
  out: FluxOut,
): void {
  const thS = ts / c.exS;
  const qSat = qsat(ts, c.ps);
  const thvA = thA * (1 + 0.608 * qA);
  // Gusts of the convective eddies carry heat even in calm air.
  const wStar = hPrev > 0
    ? Math.cbrt(((G / thA) * hPrev * Math.max(zi, 100)) / (c.rho * CP))
    : 0;
  const U2 = Math.max(0.25, c.wind2 + 1.44 * wStar * wStar);
  const U = Math.sqrt(U2);
  const wetness = c.water ? 1 : soil;
  const thvS = thS * (1 + 0.608 * (qA + wetness * Math.max(0, qSat - qA)));
  const rib = clamp((G * c.z1 * (thvA - thvS)) / (thvA * U2), -20, 10);
  const lm = Math.log(c.z1 / c.z0);
  const lh = Math.log(c.z1 / c.z0h);
  const cdn = (KAPPA * KAPPA) / (lm * lm);
  const chn = (KAPPA * KAPPA) / (lm * lh);
  const cdU = cdn * louis(rib, cdn, c.z1 / c.z0, 2) * U;
  let chU = Math.max(5e-4, chn * louis(rib, chn, c.z1 / c.z0h, 3) * U);
  if (c.water) chU *= F.waterExch;
  // A long pass may not exchange more than the lowest cell can hold.
  chU = chU / (1 + chU * airCap);

  let gE: number;
  if (c.water || qSat < qA) {
    gE = chU;
  } else {
    const bare = 0.5 * (1 - Math.cos(Math.PI * Math.min(1, soil / 0.75)));
    // Stomata close in the dark and in dry soil.
    const light = Math.max(0.02, c.sw / (c.sw + 150));
    const rc = 70 / (light * clamp(soil / 0.6, 0.02, 1));
    gE = chU * ((1 - c.veg) * bare + (c.veg * F.evapVeg) / (1 + chU * rc));
  }
  gE = Math.min(chU, gE * c.evap);

  const kH = c.rho * CP * c.exS * chU;
  const kE = c.rho * gE;
  const h0 = kH * (thS - thA);
  const e0 = kE * (qSat - qA);
  const dH = kH / c.exS;
  const dE = (kE * qSat * LV) / (RV * ts * ts);
  const up = EMISS * SIGMA * ts * ts * ts * ts;
  const rn0 = c.sw * (1 - c.albedo) + c.lwScale * (EMISS * c.lwClear - up);
  const dRn = (-4 * c.lwScale * up) / ts;
  const g0 = rn0 - h0 - LV * e0;
  const dG = dRn - dH - LV * dE;
  let dTs =
    (dt * (c.ct * g0 - c.omega * (ts - t2))) /
    (1 + dt * (c.omega - c.ct * dG));
  out.melt = 0;
  if (c.snow > 0 && ts + dTs > 273.15) {
    // Melting snow stays at 0 °C; what is left over melts it.
    const cap = Math.max(0, 273.15 - ts);
    if (dTs > cap) {
      out.melt = Math.max(0, (dTs - cap) / c.ct);
      dTs = cap;
    }
  }
  out.ts = ts + dTs;
  out.h = h0 + dH * dTs;
  out.e = e0 + dE * dTs;
  out.rnet = rn0 + dRn * dTs;
  out.cdU = cdU;
  out.chU = chU;
}

const flux: FluxOut = { h: 0, e: 0, cdU: 0, chU: 0, rnet: 0, ts: 0, melt: 0 };

/** Exner function of each level, kept for as long as the level's pressure stays the same. */
const levelP: number[] = [];
const levelExner: number[] = [];
function exnerAt(k: number, p: number): number {
  if (levelP[k] !== p) {
    levelP[k] = p;
    levelExner[k] = exnerFromP(p);
  }
  return levelExner[k];
}

/**
 * Cloud in one column: sunlight let through, cloud longwave at the ground,
 * and the longwave cooling and solar warming inside the cloud itself.
 */
function cloudColumn(
  f: SimFields,
  ij: number,
  k0: number,
  nz: number,
  nxny: number,
  thick: Float64Array,
  F: SurfaceForcing,
  tGround: number,
  dt: number,
  sky: Sky,
): void {
  let tau = 0;
  let lwCloud = 0;
  let trBot = 1;
  let any = false;
  for (let k = k0; k < nz; k++) {
    const id = ij + k * nxny;
    const liq = f.qc[id];
    const ice = f.qi[id] + 0.5 * f.qs[id];
    if (liq + ice < 1e-6) continue;
    any = true;
    const m = f.rho0[k] * thick[k] * 1000;
    tau += (0.15 * liq + 0.055 * ice) * m;
    const e = 1 - Math.exp(-(0.158 * liq + 0.05 * ice) * m);
    const T = f.theta[id] * exnerAt(k, f.p0[k]);
    const eps = clearEmissivity(f.qv[id], f.p0[k], T);
    lwCloud += trBot * e * (1 - eps) * SIGMA * T * T * T * T;
    if (dt > 0) {
      // Warmth from the ground caught at cloud base, thinned by clear air.
      const up = 0.2 * trBot * e * SIGMA * (tGround ** 4 - T ** 4) * F.lwLand * local.lw;
      f.theta[id] += clamp((up * dt * 1000) / (m * CP * (T / f.theta[id])), -0.5, 0.5);
    }
    trBot *= 1 - e;
  }
  const mu = Math.max(local.mu, 0.05);
  sky.trans = 1 / (1 + 0.1125 * tau);
  sky.beam = Math.min(1, Math.exp(-tau / mu) / sky.trans);
  sky.lwCloud = lwCloud;
  if (!any || dt <= 0) return;

  // Net flux absorbed by each cloudy layer, seen from above and below.
  const swIn = local.mu > 0.005 ? F.swTop * local.mu * Math.exp(-F.swDepth / local.mu) : 0;
  const swAbs = 0.1 * (1 - sky.trans) * swIn;
  let trTop = 1;
  for (let k = nz - 1; k >= k0; k--) {
    const id = ij + k * nxny;
    const liq = f.qc[id];
    const ice = f.qi[id] + 0.5 * f.qs[id];
    if (liq + ice < 1e-6) continue;
    const m = f.rho0[k] * thick[k] * 1000;
    const e = 1 - Math.exp(-(0.158 * liq + 0.05 * ice) * m);
    if (e < 1e-4) continue;
    const ex = exnerAt(k, f.p0[k]);
    const T = f.theta[id] * ex;
    const eps = clearEmissivity(f.qv[id], f.p0[k], T);
    const em = SIGMA * T * T * T * T;
    const net = trTop * e * ((eps - 1) * em * F.lwLand * local.lw + swAbs);
    f.theta[id] += clamp((net * dt) / (f.rho0[k] * CP * thick[k] * ex), -1.5, 1.5);
    trTop *= 1 - e;
  }
}

/** Brutsaert (1975) clear-sky emissivity from vapour pressure and temperature. */
export function clearEmissivity(qv: number, p: number, T: number): number {
  const ePa = (Math.max(qv, 0) * p) / (0.622 + Math.max(qv, 0));
  return clamp(1.24 * Math.pow(ePa / 100 / T, 1 / 7), 0.3, 0.98);
}

const sky: Sky = { trans: 1, beam: 1, lwCloud: 0 };
const col = {} as Column;

function isWaterAt(ctx: SurfaceContext, s: number, F: SurfaceForcing): boolean {
  if (!F.landWater) return false;
  return ctx.kind ? ctx.kind[s] >= 0.5 : ctx.landMask[s] < 0.2;
}

const wholeMaps = new WeakMap<Grid3D, ColumnPlace>();

function placeOf(grid: Grid3D, ctx: SurfaceContext): ColumnPlace {
  if (ctx.place) return ctx.place;
  let p = wholeMaps.get(grid);
  if (!p) wholeMaps.set(grid, (p = columnPlace(grid)));
  return p;
}

function fillColumn(
  grid: Grid3D,
  f: SimFields,
  ctx: SurfaceContext,
  F: SurfaceForcing,
  s: number,
  i: number,
  j: number,
  k0: number,
  soil: number,
): void {
  const { nx, ny, dx, dy, lv } = grid;
  const c = col;
  const id = grid.idx(i, j, k0);
  const kind = ctx.kind ? ctx.kind[s] : 2;
  c.water = isWaterAt(ctx, s, F);
  c.veg = c.water ? 0 : effectiveVeg(ctx.veg ? ctx.veg[s] : 0);
  const h = ctx.height ? ctx.height[s] : 0;
  // The lowest layer lies on the slope, also between two steps: its air and the pressure follow the painted height.
  // Otherwise every step would draw a ring around the hill.
  c.z1 = 0.5 * lv.h[k0];
  const rise = h > 0 ? clamp(h - lv.zf[k0], -c.z1, c.z1) : 0;
  c.off = (rise * Math.max(0, f.theta[id + nx * ny] - f.theta[id])) / lv.hw[k0 + 1];
  c.ex1 = exnerAt(k0, f.p0[k0]);
  c.exS = c.ex1 + (G * Math.max(0, lv.zc[k0] - h)) / (CP * f.theta[id]);
  c.ps = P0 * Math.pow(c.exS, CP / RD);
  c.rho = c.ps / (RD * f.theta[id] * c.exS);
  if (c.water) {
    c.z0 = 2e-4;
    c.z0h = 1e-4;
    const depth = kind < 1.5 ? LAKE_MIX_DEPTH : OCEAN_MIX_DEPTH;
    c.ct = 1 / (RHOC_WATER * depth);
    c.omega = 0;
    c.snow = 0;
  } else {
    c.z0 = Math.min(coverRoughness(0, c.veg * F.roughVeg), 0.2 * c.z1);
    c.z0h = 0.1 * c.z0;
    const inertia = 700 + 1300 * soil;
    c.ct = (CT_NUM / inertia) * (1 - c.veg) + 1.2e-5 * c.veg;
    c.omega = OMEGA_DAY;
    c.snow = f.snowDepth[s] > 0.002 ? f.snowDepth[s] : 0;
  }

  const mu = local.mu;
  const clear = mu > 0.005
    ? F.swTop * mu * Math.exp((-F.swDepth * (c.ps / P0)) / mu)
    : 0;
  const beam = (1 - local.diffuse) * sky.beam;
  c.slopeBeam = 1;
  if (F.slope > 0 && ctx.height && mu > 0.01) {
    const H = ctx.height;
    const at = (ii: number, jj: number) =>
      H[grid.nearI(ii) + nx * grid.nearJ(jj)];
    const hx = (at(i + 1, j) - at(i - 1, j)) / (2 * dx);
    const hy = (at(i, j + 1) - at(i, j - 1)) / (2 * dy);
    // Sunlight per horizontal area on the tilted ground.
    const facing = Math.max(0, mu - local.dir.east * hx - local.dir.north * hy);
    c.slopeBeam = clamp(1 + F.slope * (facing / Math.max(mu, 0.05) - 1), 0, 4);
  }
  let alb: number;
  if (c.water) {
    alb = F.albWater * (beam * waterAlbedoAt(mu) + (1 - beam) * 0.06);
  } else {
    alb = F.albLand * coverAlbedo(0, soil, c.veg);
    if (c.snow > 0) alb += (0.8 - alb) * Math.min(1, c.snow / 0.05) * (1 - 0.6 * c.veg);
  }
  c.albedo = clamp(alb, 0.02, 0.9);
  c.sw = clear * sky.trans * (1 - beam + beam * c.slopeBeam);
  // Patchy ground: a few percent more or less sunlight absorbed per column.
  if (!c.water) c.sw *= clamp(ctx.landMask[s], 0.75, 1.25);

  const T1 = f.theta[id] * c.exS;
  const eps = clearEmissivity(f.qv[id], c.ps, T1);
  c.lwClear = eps * SIGMA * T1 * T1 * T1 * T1 + sky.lwCloud;
  c.lwScale = (c.water ? F.lwWater : F.lwLand) * local.lw;
  c.evap = c.water ? F.evapWater : F.evapLand;
  const u =
    0.5 * (f.u[grid.uIdx(i, j, k0)] + f.u[grid.uIdx(i + 1, j, k0)]) +
    (ctx.frameU ?? 0);
  const v =
    0.5 * (f.v[grid.vIdx(i, j, k0)] + f.v[grid.vIdx(i, j + 1, k0)]) +
    (ctx.frameV ?? 0);
  c.wind2 = u * u + v * v;
}

/**
 * Ground temperatures that fit the current sun, air, and cover, so a run that
 * starts at 3 pm starts with 3 pm ground instead of warming up from scratch.
 */
export function initSurfaceState(
  grid: Grid3D,
  f: SimFields,
  ctx: SurfaceContext,
): SurfaceState {
  const { nx, ny, nz, lv } = grid;
  const st = createSurfaceState(nx * ny, grid.nz);
  const F = surfaceForcing(ctx.radiation, ctx.sunHeld);
  const place = placeOf(grid, ctx);
  st.rain.set(f.rainAccum);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const k0 = ctx.openK ? Math.min(nz - 1, ctx.openK[s]) : 0;
      st.soil[s] = effectiveSoil(ctx.soil ? ctx.soil[s] : 0);
      st.zi[s] = 500;
      findSun(F, place.x[s], place.y[s]);
      cloudColumn(f, s, k0, nz, nx * ny, lv.h, F, 290, 0, sky);
      fillColumn(grid, f, ctx, F, s, i, j, k0, st.soil[s]);
      const id = grid.idx(i, j, k0);
      const tAir = f.theta[id] * col.exS;
      if (col.water) {
        st.ts[s] = st.t2[s] =
          ctx.waterTemp && ctx.kind ? ctx.waterTemp[s] + 273.15 : tAir;
        continue;
      }
      let ts = tAir;
      let h = 0;
      for (let n = 0; n < 20; n++) {
        energyStep(col, F, ts, tAir, st.soil[s], f.theta[id] + col.off, f.qv[id], h, 500, 1800 * F.pace, 0, flux);
        ts = 0.5 * (ts + flux.ts);
        h = flux.h;
      }
      st.ts[s] = ts;
      st.t2[s] = tAir;
      st.sh[s] = h;
    }
  }
  return st;
}

const pblA = new Float64Array(PBL_MAX_LEVELS);
const pblB = new Float64Array(PBL_MAX_LEVELS);
const pblC = new Float64Array(PBL_MAX_LEVELS);
const pblTh = new Float64Array(PBL_MAX_LEVELS);
const pblQ = new Float64Array(PBL_MAX_LEVELS);

/**
 * Share of boundary-layer mixing the grid cannot resolve
 * (Honnert et al. 2011, heat flux): 1 on coarse grids, → 0 for LES.
 */
export function subgridShare(dx: number, zi: number): number {
  const r = dx / Math.max(zi, 50);
  const r2 = r * r;
  const r23 = Math.cbrt(r2);
  return clamp((r2 + 0.07 * r23) / (r2 + 0.142 * r23 + 0.071), 0, 1);
}

/**
 * Mix θ and qv through the boundary layer: a K-profile scaled by the surface
 * flux below the inversion, plus local Richardson-number mixing. Implicit and
 * mass-weighted, so column heat and vapour are conserved. Returns the depth.
 */
function mixColumn(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  k0: number,
  h: number,
  e: number,
  rho: number,
  cdU: number,
  U: number,
  z1: number,
  dt: number,
  mix: number,
  km: Float32Array,
): number {
  const { nx, ny, nz, lv } = grid;
  const N = Math.min(nz - k0, PBL_MAX_LEVELS, Math.ceil(lv.span(k0, PBL_MAX_DEPTH)) + 1);
  if (N < 2) return z1;
  const ij = i + j * nx;
  const nxny = nx * ny;
  const thv = (n: number) => {
    const id = ij + (k0 + n) * nxny;
    return f.theta[id] * (1 + 0.608 * f.qv[id]);
  };
  const z = (n: number) => z1 + lv.zc[k0 + n] - lv.zc[k0];
  const th0 = f.theta[ij + k0 * nxny];
  const wth = h / (rho * CP) + (0.608 * th0 * e) / rho;
  const ust3 = Math.pow(cdU * U, 1.5);
  // Depth where a surface parcel, warmed by the flux, stops being buoyant.
  const thv1 = thv(0);
  let excess = 0;
  if (wth > 0) {
    const w = Math.cbrt(ust3 + 0.6 * (G / thv1) * wth * 1000);
    excess = clamp((6.5 * wth) / Math.max(w, 0.1), 0.05, 2);
  }
  const thvP = thv1 + excess;
  let zi = z(N - 1);
  let prev = thv1;
  for (let n = 1; n < N; n++) {
    const cur = thv(n);
    if (cur > thvP) {
      const fr = clamp((thvP - prev) / Math.max(1e-6, cur - prev), 0, 1);
      zi = z(n - 1) + fr * lv.hw[k0 + n];
      break;
    }
    prev = cur;
  }
  zi = Math.max(zi, z1);
  const share = subgridShare(Math.min(grid.dx, grid.dy), zi);
  const wst3 = wth > 0 ? (G / thv1) * wth * zi : 0;

  pblA[0] = 0;
  for (let n = 0; n < N; n++) {
    const id = ij + (k0 + n) * nxny;
    pblTh[n] = f.theta[id];
    pblQ[n] = f.qv[id];
    if (n === N - 1) {
      pblC[n] = 0;
      break;
    }
    const k = k0 + n;
    const zf = z(n) + 0.5 * lv.h[k];
    const gap = lv.hw[k + 1];
    let K = 0;
    if (zf < zi) {
      const ws = Math.cbrt(ust3 + 8 * KAPPA * wst3 * (zf / zi));
      const a = 1 - zf / zi;
      K = KAPPA * ws * zf * a * a * share;
    }
    const du =
      0.5 * (f.u[grid.uIdx(i, j, k + 1)] + f.u[grid.uIdx(i + 1, j, k + 1)] -
        f.u[grid.uIdx(i, j, k)] - f.u[grid.uIdx(i + 1, j, k)]) / gap;
    const dv =
      0.5 * (f.v[grid.vIdx(i, j, k + 1)] + f.v[grid.vIdx(i, j + 1, k + 1)] -
        f.v[grid.vIdx(i, j, k)] - f.v[grid.vIdx(i, j + 1, k)]) / gap;
    const S2 = du * du + dv * dv;
    const N2 = ((G / thv1) * (thv(n + 1) - thv(n))) / gap;
    const l = (KAPPA * zf) / (1 + (KAPPA * zf) / 100);
    let loc = 0;
    if (N2 < 0) loc = l * l * Math.sqrt(S2 - 16 * N2) * share;
    else if (S2 > 0 && N2 < 0.25 * S2) {
      const r = 1 - N2 / (0.25 * S2);
      loc = l * l * Math.sqrt(S2) * r * r;
    }
    K = Math.min(1000, Math.max(K, loc) * mix) + 0.1;
    km[id] = K;
    const m = (f.rho0w[k + 1] * K * dt) / gap;
    pblC[n] = m / (f.rho0[k] * lv.h[k]);
    pblA[n + 1] = m / (f.rho0[k + 1] * lv.h[k + 1]);
  }
  // Thomas solve of (1 + a + c) x_n − a x_{n−1} − c x_{n+1} = x_n(old).
  for (let n = 0; n < N; n++) {
    pblB[n] = 1 + pblA[n] + pblC[n];
    if (n > 0) {
      const w = pblA[n] / pblB[n - 1];
      pblB[n] -= w * pblC[n - 1];
      pblTh[n] += w * pblTh[n - 1];
      pblQ[n] += w * pblQ[n - 1];
    }
  }
  for (let n = N - 1; n >= 0; n--) {
    if (n < N - 1) {
      pblTh[n] += pblC[n] * pblTh[n + 1];
      pblQ[n] += pblC[n] * pblQ[n + 1];
    }
    pblTh[n] /= pblB[n];
    pblQ[n] /= pblB[n];
    const id = ij + (k0 + n) * nxny;
    f.theta[id] = pblTh[n];
    f.qv[id] = Math.max(0, pblQ[n]);
  }
  return zi;
}

/** Ground, surface fluxes, cloud radiation, and boundary-layer mixing. */
export function stepSurfaceEnergy(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  ctx: SurfaceContext,
  st: SurfaceState,
): void {
  if (dt <= 0) return;
  const { nx, ny, nz, lv } = grid;
  const place = placeOf(grid, ctx);
  const n = Math.max(1, Math.ceil(dt / MAX_SUBSTEP));
  const h = dt / n;
  for (let sub = 0; sub < n; sub++) {
    // In a long pass on a short day the sun moves on noticeably.
    const F = surfaceForcing(
      ctx.sunHeld ? ctx.radiation : {
        ...ctx.radiation,
        solarHour: ctx.radiation.solarHour + (sub * h * ctx.radiation.diurnalSpeed) / 3600,
      },
      ctx.sunHeld,
    );
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const s = i + j * nx;
        const k0 = ctx.openK ? Math.min(nz - 1, ctx.openK[s]) : 0;
        const id = grid.idx(i, j, k0);
        findSun(F, place.x[s], place.y[s]);
        cloudColumn(f, s, k0, nz, nx * ny, lv.h, F, st.ts[s], h, sky);
        const mass = f.rho0[k0] * lv.h[k0];
        const rain = Math.max(0, f.rainAccum[s] - st.rain[s]);
        st.rain[s] = f.rainAccum[s];
        // Heat, evaporation and mixing over land all run on the sun's clock, so that a
        // short day passes through the same temperatures and mixed layers as a true one.
        const clock = h * (isWaterAt(ctx, s, F) ? 1 : F.pace);
        const parts = Math.max(1, Math.ceil(clock / MAX_GROUND_STEP));
        const step = clock / parts;
        for (let part = 0; part < parts; part++) {
          const soil = st.soil[s];
          fillColumn(grid, f, ctx, F, s, i, j, k0, soil);
          energyStep(
            col, F, st.ts[s], st.t2[s], soil,
            f.theta[id] + col.off, f.qv[id], st.sh[s], st.zi[s], step, step / lv.h[k0], flux,
          );
          if (!col.water) {
            st.t2[s] += ((st.ts[s] - st.t2[s]) * step) / 86400;
            st.soil[s] = clamp(soil + (rain / parts - flux.e * step) / SOIL_BUCKET_MM, 0, 1);
            if (flux.melt > 0) {
              f.snowDepth[s] = Math.max(0, f.snowDepth[s] - flux.melt / (LF * RHO_SNOW));
            }
          }
          st.ts[s] = flux.ts;
          st.sh[s] = flux.h;
          st.lh[s] = LV * flux.e;
          st.rnet[s] = flux.rnet;
          st.swDown[s] = col.sw;
          st.cdU[s] = flux.cdU * F.drag;
          f.theta[id] += (flux.h * step) / (CP * mass * col.ex1);
          f.qv[id] = Math.max(0, f.qv[id] + (flux.e * step) / mass);
          st.zi[s] = mixColumn(
            grid, f, i, j, k0, flux.h, flux.e, col.rho, flux.cdU,
            Math.sqrt(col.wind2), col.z1, step, F.mix, st.km,
          );
        }
      }
    }
  }
  mixWind(grid, f, dt, ctx, st);
  updateNearSurface(
    grid, f, (s) => ({ ts: st.ts[s], sh: st.sh[s], lh: st.lh[s], cdU: st.cdU[s] }),
    ctx.openK, ctx.frameU ?? 0, ctx.frameV ?? 0, ctx.height,
  );
}

/**
 * Friction: drag at the ground, carried up by the same eddies that carry heat.
 * Without the second part only the lowest level slows and the wind above never
 * feels the surface. Implicit, so momentum leaves only through the ground.
 */
function mixWind(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  ctx: SurfaceContext,
  st: SurfaceState,
): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i <= nx; i++) {
      mixWindColumn(
        grid, f, f.u, grid.uIdx(i, j, 0), (nx + 1) * ny,
        grid.nearI(i - 1) + j * nx, grid.nearI(i) + j * nx,
        dt, ctx, st, ctx.frameU ?? 0,
      );
    }
  }
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i < nx; i++) {
      mixWindColumn(
        grid, f, f.v, grid.vIdx(i, j, 0), nx * (ny + 1),
        i + grid.nearJ(j - 1) * nx, i + grid.nearJ(j) * nx,
        dt, ctx, st, ctx.frameV ?? 0,
      );
    }
  }
}

/** One column of wind faces between cells `a` and `b`. */
function mixWindColumn(
  grid: Grid3D,
  f: SimFields,
  wind: Float32Array,
  base: number,
  layer: number,
  a: number,
  b: number,
  dt: number,
  ctx: SurfaceContext,
  st: SurfaceState,
  frame: number,
): void {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  const open = (s: number) => (ctx.openK ? Math.min(nz - 1, ctx.openK[s]) : 0);
  const k0 = Math.max(open(a), open(b));
  const N = Math.min(nz - k0, PBL_MAX_LEVELS, Math.ceil(lv.span(k0, PBL_MAX_DEPTH)) + 1);
  const drag = (0.5 * (st.cdU[a] + st.cdU[b]) * dt) / lv.h[k0];
  pblA[0] = 0;
  for (let n = 0; n < N; n++) {
    const k = k0 + n;
    pblTh[n] = wind[base + k * layer];
    pblC[n] = 0;
    if (n === N - 1) break;
    const K = 0.5 * (st.km[a + k * nxny] + st.km[b + k * nxny]);
    const m = (f.rho0w[k + 1] * K * dt) / lv.hw[k + 1];
    pblC[n] = m / (f.rho0[k] * lv.h[k]);
    pblA[n + 1] = m / (f.rho0[k + 1] * lv.h[k + 1]);
  }
  // Still ground moves at −frame when the grid follows a storm.
  pblTh[0] -= drag * frame;
  for (let n = 0; n < N; n++) {
    pblB[n] = 1 + pblA[n] + pblC[n] + (n === 0 ? drag : 0);
    if (n > 0) {
      const w = pblA[n] / pblB[n - 1];
      pblB[n] -= w * pblC[n - 1];
      pblTh[n] += w * pblTh[n - 1];
    }
  }
  for (let n = N - 1; n >= 0; n--) {
    if (n < N - 1) pblTh[n] += pblC[n] * pblTh[n + 1];
    pblTh[n] /= pblB[n];
    wind[base + (k0 + n) * layer] = pblTh[n];
  }
}
