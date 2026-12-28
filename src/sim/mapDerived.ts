/**
 * Derived 2D map products built from the live model state.
 *
 * Every product here is computed from fields the solver actually carries.
 * The matching catalog entry in `viewCatalog.ts` documents the formula and
 * assumptions.  Nothing in this file invents a field the model does not have:
 * terrain, soil, radiation, and object-tracking products stay
 * "planned" until their inputs exist.
 */
import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { columnShear, columnSrh, favouredTurn, stormMotion } from "./hodograph";
import { downdraftCape, liftParcel, mixedParcel, mostUnstableLevel, type Lift } from "./parcel";
import { columnVil, echoTopHeight, radarHail } from "./reflectivity";
import { columnBaseK } from "./surface";
import {
  CP,
  G,
  LV,
  P0,
  RD,
  RV,
  TFromTheta,
  dewpointFromE,
  esatFast,
  exnerFromP,
  qsat,
} from "./thermo";

export type DerivedProductId =
  // Instability and parcel diagnostics
  | "li"
  | "showalter"
  | "kindex"
  | "totaltotals"
  | "lapse700500"
  | "lapse03"
  | "wbz"
  | "convtemp"
  | "dcape"
  | "capeshear"
  | "scp"
  | "stp"
  | "ehi"
  | "ship"
  | "mburst"
  // Moisture and surface thermodynamics
  | "dptdep"
  | "qsfc"
  | "mixratio"
  | "mflux"
  | "dryint"
  | "blrh"
  | "wetbulb"
  | "evappot"
  // Clouds
  | "cice"
  | "iwp"
  | "cttemp"
  | "cdepth"
  | "overshoot"
  | "ctdiv"
  | "downdraft"
  // Wind and dynamics
  | "w925"
  | "w700"
  | "w500"
  | "w300"
  | "w200"
  | "omega"
  | "shear08"
  | "srh01"
  | "srh03"
  | "srw"
  | "brn"
  | "llj"
  | "ulj"
  | "ucomp"
  | "vcomp"
  // Precipitation and synoptic
  | "virga"
  | "vildensity"
  | "hydrometeor"
  | "rainrate"
  | "snowrate"
  | "z500"
  | "thickness"
  | "tropopause"
  | "vortadv"
  | "coldpool"
  | "pgrad"
  | "tgrad"
  | "tdgrad";

type Stop = [number, number, number, number];

/** Same dark map-panel background used by the main product packer. */
const BG: Stop = [0, 10, 16, 28];

/** Pivotal Weather–style normalized ramps, position 0..1. */
const SCALAR_RAMP: Stop[] = [
  [0, 10, 16, 28],
  [0.12, 67, 96, 117],
  [0.28, 167, 200, 206],
  [0.42, 232, 209, 134],
  [0.55, 226, 123, 18],
  [0.7, 220, 65, 16],
  [0.85, 148, 15, 73],
  [1, 195, 121, 210],
];

const DIVERGING_RAMP: Stop[] = [
  [0, 43, 108, 179],
  [0.25, 128, 165, 210],
  [0.5, 238, 238, 238],
  [0.75, 226, 123, 18],
  [1, 220, 65, 16],
];

const UNSTABLE_RAMP: Stop[] = DIVERGING_RAMP.map(([t, ...c]) => [1 - t, ...c] as Stop).reverse();

const COLD_RAMP: Stop[] = [
  [0, 233, 245, 245],
  [0.15, 128, 165, 210],
  [0.3, 44, 64, 150],
  [0.45, 118, 43, 165],
  [0.6, 250, 48, 36],
  [0.75, 255, 176, 25],
  [0.9, 239, 203, 1],
  [1, 167, 190, 188],
];

const HYDRO_STOPS: Stop[] = [
  [0, 20, 26, 36],
  [1, 67, 96, 117],
  [2, 106, 162, 106],
  [3, 167, 200, 206],
  [4, 233, 245, 245],
  [5, 226, 123, 18],
  [6, 195, 121, 210],
];

/** CSS gradients used by the legend bar.  The ramps above match them. */
export const DERIVED_LEGENDS = {
  scalar:
    "linear-gradient(90deg,#0a101c 0%,#436075 12%,#a7c8ce 28%,#e8d186 42%,#e27b12 55%,#dc4110 70%,#940f49 85%,#c379d2 100%)",
  diverging:
    "linear-gradient(90deg,#2b6cb3 0%,#80a5d2 25%,#eeeeee 50%,#e27b12 75%,#dc4110 100%)",
  /** Diverging with the warm colours at the low end, for indices that are unstable below zero. */
  unstable:
    "linear-gradient(90deg,#dc4110 0%,#e27b12 25%,#eeeeee 50%,#80a5d2 75%,#2b6cb3 100%)",
  cold:
    "linear-gradient(90deg,#e9f5f5 0%,#80a5d2 15%,#2c4096 30%,#762ba5 45%,#fa3024 60%,#ffb019 75%,#efcb01 90%,#a7bebc 100%)",
  hydro:
    "linear-gradient(90deg,#141a24 0%,#436075 16.7%,#6aa26a 33.3%,#a7c8ce 50%,#e9f5f5 66.7%,#e27b12 83.3%,#c379d2 100%)",
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mapPix(i: number, j: number, nx: number, ny: number): number {
  return (i + (ny - 1 - j) * nx) * 4;
}

function lerpStops(
  value: number,
  stops: Stop[],
  out: Uint8Array,
  o: number,
): void {
  let i = 0;
  while (i < stops.length - 1 && value > stops[i + 1][0]) i++;
  const a = stops[i];
  const b = stops[Math.min(stops.length - 1, i + 1)];
  const t =
    a[0] === b[0] ? 0 : (value - a[0]) / Math.max(1e-6, b[0] - a[0]);
  out[o] = (a[1] + (b[1] - a[1]) * t) | 0;
  out[o + 1] = (a[2] + (b[2] - a[2]) * t) | 0;
  out[o + 2] = (a[3] + (b[3] - a[3]) * t) | 0;
  out[o + 3] = 255;
}

function paintNorm(
  value: number,
  min: number,
  max: number,
  ramp: Stop[],
  out: Uint8Array,
  o: number,
): void {
  const finite = Number.isFinite(value) ? value : min;
  const t = (finite - min) / Math.max(1e-6, max - min);
  lerpStops(clamp(t, 0, 1), ramp, out, o);
}

function paintSigned(
  value: number,
  maxAbs: number,
  out: Uint8Array,
  o: number,
): void {
  paintNorm(value, -maxAbs, maxAbs, DIVERGING_RAMP, out, o);
}

function paintCold(
  tempC: number,
  out: Uint8Array,
  o: number,
): void {
  paintNorm(tempC, -80, 20, COLD_RAMP, out, o);
}

function paintBackground(out: Uint8Array, o: number): void {
  out[o] = BG[1];
  out[o + 1] = BG[2];
  out[o + 2] = BG[3];
  out[o + 3] = 255;
}

/** Index of the model level whose pressure is closest to `pPa`. */
function pressureLevelK(f: SimFields, pPa: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let k = 0; k < f.p0.length; k++) {
    const d = Math.abs(f.p0[k] - pPa);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}

function tempAt(f: SimFields, id: number, k: number): number {
  return TFromTheta(f.theta[id], f.p0[k]);
}

function dewpointAt(f: SimFields, id: number, k: number): number {
  const qv = Math.max(0, f.qv[id]);
  if (qv <= 1e-12) return 100; // K, effectively -173 °C
  const e = (qv * f.p0[k]) / (0.622 + qv);
  return dewpointFromE(Math.max(1, e)) + 273.15;
}

function rhAt(f: SimFields, id: number, k: number): number {
  const T = tempAt(f, id, k);
  const qs = qsat(T, f.p0[k]);
  return qs > 1e-12 ? clamp((Math.max(0, f.qv[id]) / qs) * 100, 0, 100) : 0;
}

/* ── parcel machinery ───────────────────────────────────────────────────── */

let profZ = new Float64Array(0);
let profP = new Float64Array(0);
let profT = new Float64Array(0);
let profQv = new Float64Array(0);
let profN = 0;

function ensureProfile(n: number): void {
  if (n <= profN) return;
  profN = n;
  profZ = new Float64Array(n);
  profP = new Float64Array(n);
  profT = new Float64Array(n);
  profQv = new Float64Array(n);
}

/** Exner function of every level and the pressure it belongs to: the same for all columns. */
let exner = new Float64Array(0);
let exnerP = new Float64Array(0);

function buildProfile(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
): number {
  const nz = grid.nz;
  const k0 = columnBaseK(grid.nx, i, j);
  const n = Math.max(1, nz - k0);
  ensureProfile(n);
  if (exner.length < nz) {
    exner = new Float64Array(nz);
    exnerP = new Float64Array(nz);
  }
  for (let k = 0; k < n; k++) {
    const src = k + k0;
    const id = grid.idx(i, j, src);
    profZ[k] = (src + 0.5) * grid.dz;
    profP[k] = f.p0[src];
    if (exnerP[src] !== profP[k]) {
      exnerP[src] = profP[k];
      exner[src] = exnerFromP(profP[k]);
    }
    profT[k] = f.theta[id] * exner[src];
    profQv[k] = Math.max(0, f.qv[id]);
  }
  return n;
}

/** Surface parcel of the column in the scratch profile. */
function liftSurface(n: number): Lift {
  return liftParcel(profZ, profP, profT, profQv, n, 0, profT[0], profQv[0]);
}

function liftMixed(n: number): Lift {
  const parcel = mixedParcel(profP, profT, profQv, n);
  return liftParcel(profZ, profP, profT, profQv, n, 0, parcel.t, parcel.qv);
}

function liftMostUnstable(n: number): Lift {
  const k = mostUnstableLevel(profP, profT, profQv, n);
  return liftParcel(profZ, profP, profT, profQv, n, k, profT[k], profQv[k]);
}

/** One parcel lift per column, in map order (west to east, then south to north). */
export function forEachLift(
  grid: Grid3D,
  f: SimFields,
  parcel: "surface" | "mixed" | "unstable",
  use: (lift: Lift, i: number, j: number) => void,
): void {
  const lift = parcel === "surface" ? liftSurface : parcel === "mixed" ? liftMixed : liftMostUnstable;
  for (let j = 0; j < grid.ny; j++) {
    for (let i = 0; i < grid.nx; i++) use(lift(buildProfile(grid, f, i, j)), i, j);
  }
}

/** What feeds the strongest updrafts and the downdrafts of a column, J/kg. */
export function columnEnergy(grid: Grid3D, f: SimFields, i: number, j: number): { mucape: number; dcape: number } {
  const n = buildProfile(grid, f, i, j);
  return { mucape: liftMostUnstable(n).cape, dcape: downdraftCape(profZ, profP, profT, profQv, n) };
}

function wetBulbC(tC: number, rh: number): number {
  const r = clamp(rh, 0, 100);
  return (
    tC * Math.atan(0.151977 * Math.sqrt(r + 8.313659)) +
    Math.atan(tC + r) -
    Math.atan(r - 1.676331) +
    0.00391838 * Math.pow(r, 1.5) * Math.atan(0.023101 * r) -
    4.686035
  );
}

/** Cloud (droplets, crystals and snow) this dense is opaque enough to have an edge, kg/kg. */
const CLOUD_EDGE = 1e-5;

/** Highest cloudy level, or -1. Rain and hail below or beside a cloud do not count. */
export function cloudTopIndex(f: SimFields, grid: Grid3D, i: number, j: number): number {
  for (let k = grid.nz - 1; k >= 0; k--) {
    const id = grid.idx(i, j, k);
    if (f.qc[id] + f.qi[id] + f.qs[id] > CLOUD_EDGE) return k;
  }
  return -1;
}

/** Lowest cloudy level, or -1. Falling snow is not cloud base. */
export function cloudBaseIndex(f: SimFields, grid: Grid3D, i: number, j: number): number {
  for (let k = columnBaseK(grid.nx, i, j); k < grid.nz; k++) {
    const id = grid.idx(i, j, k);
    if (f.qc[id] + f.qi[id] > CLOUD_EDGE) return k;
  }
  return -1;
}

function divergenceAt(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  k: number,
): number {
  const { nx, ny, dx, dy } = grid;
  const ip = Math.min(nx - 1, i + 1);
  const im = Math.max(0, i - 1);
  const jp = Math.min(ny - 1, j + 1);
  const jm = Math.max(0, j - 1);
  const duDx =
    (grid.uCenter(f.u, ip, j, k) - grid.uCenter(f.u, im, j, k)) /
    Math.max(1e-3, (ip - im) * dx);
  const dvDy =
    (grid.vCenter(f.v, i, jp, k) - grid.vCenter(f.v, i, jm, k)) /
    Math.max(1e-3, (jp - jm) * dy);
  return (duDx + dvDy) * 1e4;
}

/** Column-integrated mixing ratio in g/m². */
function waterPath(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  pick: (id: number) => number,
): number {
  let path = 0;
  for (let k = 0; k < grid.nz; k++) {
    path += f.rho0[k] * Math.max(0, pick(grid.idx(i, j, k))) * grid.dz * 1000;
  }
  return path;
}

/* ── individual products ────────────────────────────────────────────────── */

function packLiftedIndex(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  forEachLift(grid, f, "surface", (lift, i, j) => {
    paintNorm(lift.index500, -10, 10, UNSTABLE_RAMP, out, mapPix(i, j, grid.nx, grid.ny));
  });
}

function packShowalter(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const k850 = pressureLevelK(f, 85000);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const n = buildProfile(grid, f, i, j);
      const k = Math.max(0, k850 - columnBaseK(nx, i, j));
      const lift = liftParcel(profZ, profP, profT, profQv, n, k, profT[k], profQv[k]);
      paintNorm(lift.index500, -8, 8, UNSTABLE_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packKIndex(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const k850 = pressureLevelK(f, 85000);
  const k700 = pressureLevelK(f, 70000);
  const k500 = pressureLevelK(f, 50000);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id850 = grid.idx(i, j, k850);
      const id700 = grid.idx(i, j, k700);
      const id500 = grid.idx(i, j, k500);
      const t850 = tempAt(f, id850, k850) - 273.15;
      const t700 = tempAt(f, id700, k700) - 273.15;
      const t500 = tempAt(f, id500, k500) - 273.15;
      const td850 = dewpointAt(f, id850, k850) - 273.15;
      const td700 = dewpointAt(f, id700, k700) - 273.15;
      const ki = t850 - t500 + td850 - (t700 - td700);
      paintNorm(ki, 0, 50, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packTotalTotals(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const k850 = pressureLevelK(f, 85000);
  const k500 = pressureLevelK(f, 50000);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id850 = grid.idx(i, j, k850);
      const id500 = grid.idx(i, j, k500);
      const t850 = tempAt(f, id850, k850) - 273.15;
      const td850 = dewpointAt(f, id850, k850) - 273.15;
      const t500 = tempAt(f, id500, k500) - 273.15;
      paintNorm(t850 + td850 - 2 * t500, 40, 70, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packLapse700500(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const k700 = pressureLevelK(f, 70000);
  const k500 = pressureLevelK(f, 50000);
  const dz = ((k500 - k700) * grid.dz) / 1000;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const t700 = tempAt(f, grid.idx(i, j, k700), k700);
      const t500 = tempAt(f, grid.idx(i, j, k500), k500);
      paintNorm((t700 - t500) / Math.max(dz, 0.1), 3, 10, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packLapse03(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k0 = columnBaseK(nx, i, j);
      const k3 = Math.min(nz - 1, k0 + Math.max(1, Math.round(3000 / dz)));
      const fall = tempAt(f, grid.idx(i, j, k0), k0) - tempAt(f, grid.idx(i, j, k3), k3);
      paintNorm((fall * 1000) / (Math.max(1, k3 - k0) * dz), 3, 10, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packWbz(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let height = 0;
      let prev = wetBulbC(tempAt(f, grid.idx(i, j, 0), 0) - 273.15, rhAt(f, grid.idx(i, j, 0), 0));
      for (let k = 1; k < nz; k++) {
        const id = grid.idx(i, j, k);
        const tw = wetBulbC(tempAt(f, id, k) - 273.15, rhAt(f, id, k));
        if (prev > 0 && tw <= 0) {
          const frac = (prev - 0) / Math.max(1e-6, prev - tw);
          height = (k - 1 + frac + 0.5) * grid.dz;
          break;
        }
        prev = tw;
      }
      paintNorm(height, 0, 5000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

/**
 * Warmth the ground needs for cumulus without any lifting: follow the vapour of
 * the lowest 100 hPa up to where it saturates in the air as it is, then come down
 * dry-adiabatically.
 */
function packConvTemp(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const n = buildProfile(grid, f, i, j);
      const { qv } = mixedParcel(profP, profT, profQv, n);
      let t = profT[0];
      let above = qsat(profT[0], profP[0]) - qv;
      for (let k = 1; k < n && above > 0; k++) {
        const next = qsat(profT[k], profP[k]) - qv;
        if (next <= 0) {
          const s = above / (above - next);
          const T = profT[k - 1] + (profT[k] - profT[k - 1]) * s;
          const p = profP[k - 1] + (profP[k] - profP[k - 1]) * s;
          t = T * Math.pow(profP[0] / p, RD / CP);
        }
        above = next;
      }
      paintNorm(t - 273.15, 5, 45, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packDcape(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const n = buildProfile(grid, f, i, j);
      const dcape = downdraftCape(profZ, profP, profT, profQv, n);
      paintNorm(dcape, 0, 2000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packCapeShear(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  forEachLift(grid, f, "surface", (lift, i, j) => {
    const shear = columnShear(grid, f, i, j, columnBaseK(grid.nx, i, j), 6000);
    paintNorm(lift.cape * shear, 0, 300000, SCALAR_RAMP, out, mapPix(i, j, grid.nx, grid.ny));
  });
}

function packDewpointDepression(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const t = TFromTheta(f.theta[id], f.p0[k]);
      const td = dewpointAt(f, id, k);
      paintNorm(t - td, 0, 30, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packSpecificHumidity(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const qv = Math.max(0, f.qv[grid.idx(i, j, k)]);
      paintNorm((qv / (1 + qv)) * 1000, 0, 25, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packMixingRatio(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      paintNorm(Math.max(0, f.qv[grid.idx(i, j, k)]) * 1000, 0, 25, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packMoistureFlux(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const qv = Math.max(0, f.qv[grid.idx(i, j, k)]);
      const spd = Math.hypot(grid.uCenter(f.u, i, j, k), grid.vCenter(f.v, i, j, k));
      paintNorm(qv * spd * 1000, 0, 400, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packDryIntrusion(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  const k700 = pressureLevelK(f, 70000);
  const k500 = pressureLevelK(f, 50000);
  const lo = Math.min(k700, k500);
  const hi = Math.max(k700, k500);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let rh = 0;
      let count = 0;
      for (let k = lo; k <= hi && k < nz; k++) {
        rh += rhAt(f, grid.idx(i, j, k), k);
        count++;
      }
      const dryness = 100 - (count > 0 ? rh / count : 100);
      paintNorm(dryness, 0, 100, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packBlHumidity(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  const depth = Math.max(1, Math.round(1000 / Math.max(dz, 1)));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k0 = Math.min(nz - 1, columnBaseK(nx, i, j));
      const k1 = Math.min(nz - 1, k0 + depth);
      let sum = 0;
      let n = 0;
      for (let k = k0; k <= k1; k++) {
        sum += rhAt(f, grid.idx(i, j, k), k);
        n++;
      }
      paintNorm(n > 0 ? sum / n : 0, 0, 100, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packWetBulb(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const tC = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
      paintNorm(wetBulbC(tC, rhAt(f, id, k)), -30, 45, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packEvapPotential(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const T = TFromTheta(f.theta[id], f.p0[k]);
      const deficit = Math.max(0, qsat(T, f.p0[k]) - Math.max(0, f.qv[id]));
      paintNorm(deficit * 1000, 0, 20, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packCloudIce(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let max = 0;
      for (let k = 0; k < nz; k++) {
        const qi = Math.max(0, f.qi[grid.idx(i, j, k)]);
        if (qi > max) max = qi;
      }
      paintNorm(max * 1000, 0, 3, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packIwp(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      paintNorm(waterPath(grid, f, i, j, (id) => f.qi[id] + f.qs[id]), 0, 3000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packCloudTopTemp(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = cloudTopIndex(f, grid, i, j);
      if (k < 0) {
        paintBackground(out, mapPix(i, j, nx, ny));
      } else {
        paintCold(tempAt(f, grid.idx(i, j, k), k) - 273.15, out, mapPix(i, j, nx, ny));
      }
    }
  }
}

function packCloudDepth(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const top = cloudTopIndex(f, grid, i, j);
      const base = cloudBaseIndex(f, grid, i, j);
      const depth = top >= 0 && base >= 0 ? (top - base) * grid.dz : 0;
      paintNorm(depth, 0, 15000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Cloud above the level where rising air of the storm's surroundings stops being lighter. */
function packOvershoot(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  ensureProfile(nz);
  for (let k = 0; k < nz; k++) {
    profZ[k] = (k + 0.5) * dz;
    profP[k] = f.p0[k];
    profT[k] = TFromTheta(f.theta0[k], f.p0[k]);
    profQv[k] = f.qv0[k];
  }
  const { el } = liftMostUnstable(nz);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const top = (cloudTopIndex(f, grid, i, j) + 1) * dz;
      paintNorm(el > 0 ? Math.max(0, top - el) : 0, 0, 3000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packCloudTopDivergence(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = cloudTopIndex(f, grid, i, j);
      const div = k >= 0 ? divergenceAt(grid, f, i, j, k) : 0;
      paintSigned(div, 100, out, mapPix(i, j, nx, ny));
    }
  }
}

function packDowndraft(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let min = 0;
      for (let k = 0; k < nz; k++) {
        const w = grid.wCenter(f.w, i, j, k);
        if (w < min) min = w;
      }
      paintNorm(-min, 0, 30, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packOmega(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const k = pressureLevelK(f, 70000);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const w = grid.wCenter(f.w, i, j, k);
      paintSigned(-f.rho0[k] * G * w, 50, out, mapPix(i, j, nx, ny));
    }
  }
}

function packShear08(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const shear = columnShear(grid, f, i, j, columnBaseK(nx, i, j), 8000);
      paintNorm(shear, 0, 50, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packSrh(grid: Grid3D, f: SimFields, out: Uint8Array, topM: number): void {
  const { nx, ny } = grid;
  const motion = stormMotion(grid, f);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const srh = columnSrh(grid, f, i, j, columnBaseK(nx, i, j), topM, motion);
      paintSigned(srh, topM < 2000 ? 300 : 600, out, mapPix(i, j, nx, ny));
    }
  }
}

function packStormRelativeWind(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const motion = stormMotion(grid, f);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = columnBaseK(nx, i, j);
      const u = grid.uCenter(f.u, i, j, k) - motion.u;
      const v = grid.vCenter(f.v, i, j, k) - motion.v;
      paintNorm(Math.hypot(u, v), 0, 40, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packBrn(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  forEachLift(grid, f, "mixed", (lift, i, j) => {
    const shear = columnShear(grid, f, i, j, columnBaseK(grid.nx, i, j), 6000);
    const brn = lift.cape / Math.max(1, 0.5 * shear * shear);
    paintNorm(brn, 0, 100, SCALAR_RAMP, out, mapPix(i, j, grid.nx, grid.ny));
  });
}

/** Strongest wind of a layer (heights above the ground) in every column. */
function packLayerWind(grid: Grid3D, f: SimFields, out: Uint8Array, from: number, to: number, max: number): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k0 = columnBaseK(nx, i, j);
      const first = Math.min(nz - 1, k0 + Math.round(from / dz));
      const last = Math.min(nz - 1, Math.max(first, k0 + Math.round(to / dz)));
      let most = 0;
      for (let k = first; k <= last; k++) {
        most = Math.max(most, Math.hypot(grid.uCenter(f.u, i, j, k), grid.vCenter(f.v, i, j, k)));
      }
      paintNorm(most, 0, max, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packComponent(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  component: "u" | "v",
): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const value =
        component === "u"
          ? grid.uCenter(f.u, i, j, k)
          : grid.vCenter(f.v, i, j, k);
      paintSigned(value, 30, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Liquid fraction of the precipitating mass at the lowest hydrometeor level. */
function liquidFraction(f: SimFields, grid: Grid3D, i: number, j: number): number {
  const k0 = Math.min(grid.nz - 1, columnBaseK(grid.nx, i, j));
  for (let k = k0; k < grid.nz; k++) {
    const id = grid.idx(i, j, k);
    const liquid = Math.max(0, f.qr[id]) + Math.max(0, f.qc[id]);
    const frozen =
      Math.max(0, f.qi[id]) +
      Math.max(0, f.qs[id]) +
      Math.max(0, f.qg[id]) +
      Math.max(0, f.qh[id]);
    if (liquid + frozen > 1e-6) {
      return clamp(liquid / (liquid + frozen), 0, 1);
    }
  }
  const kSfc = Math.min(grid.nz - 1, columnBaseK(grid.nx, i, j));
  const tSfc = tempAt(f, grid.idx(i, j, kSfc), kSfc) - 273.15;
  if (tSfc > 2) return 1;
  if (tSfc < 0) return 0;
  return clamp(tSfc / 2, 0, 1);
}

function packPrecipPhaseRate(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  liquid: boolean,
): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const rate = Math.max(0, f.precipRate[s] || 0);
      const frac = liquidFraction(f, grid, i, j);
      const value = liquid ? rate * frac : rate * (1 - frac);
      paintNorm(value, 0, 150, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Rain and snow falling below the cloud base where none of it reaches the ground. */
function packVirga(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let path = 0;
      if (!((f.precipRate[i + j * nx] || 0) >= 0.05)) {
        const base = cloudBaseIndex(f, grid, i, j);
        for (let k = columnBaseK(nx, i, j); k < (base < 0 ? nz : base); k++) {
          const id = grid.idx(i, j, k);
          path += f.rho0[k] * (f.qr[id] + f.qs[id] + f.qg[id] + f.qh[id]) * dz * 1000;
        }
      }
      paintNorm(path, 0, 2000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packVilDensity(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const hail = radarHail(grid, f);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      const topKm = Math.max(1, echoTopHeight(grid, f, c, hail[c]) / 1000);
      paintNorm(columnVil(grid, f, c, hail[c]) / topKm, 0, 5, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packHydrometeorClass(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  const species = [f.qc, f.qr, f.qi, f.qs, f.qg, f.qh];
  const mass = new Float64Array(species.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      mass.fill(0);
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        species.forEach((q, n) => (mass[n] += f.rho0[k] * q[id] * grid.dz));
      }
      let code = 0;
      // Less than 5 g/m² in the whole column is clear air.
      for (let n = 0; n < mass.length; n++) if (mass[n] > (code ? mass[code - 1] : 5e-3)) code = n + 1;
      lerpStops(code, HYDRO_STOPS, out, mapPix(i, j, nx, ny));
    }
  }
}

/**
 * Hypsometric height of `targetPa` above the model's lowest level (m).
 *
 * Uses the base-state pressure levels rather than the anelastic pressure
 * perturbation: the perturbation is a projection variable, not a measured
 * surface pressure, and adding it to p0 produced physically impossible
 * 500-hPa heights.  The integral starts at the lowest open level.
 */
function heightAtPressure(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  targetPa: number,
): number {
  const { nz, dz } = grid;
  const k0 = columnBaseK(grid.nx, i, j);
  if (f.p0[k0] <= targetPa) return (k0 + 0.5) * dz;
  let z = (k0 + 0.5) * dz;
  let reached = false;
  for (let k = k0; k < nz - 1; k++) {
    const pA = f.p0[k];
    const pB = f.p0[k + 1];
    if (pA <= targetPa) break;
    const pEnd = Math.max(targetPa, pB);
    const tA = tempAt(f, grid.idx(i, j, k), k);
    const tB = tempAt(f, grid.idx(i, j, k + 1), k + 1);
    const qA = Math.max(0, f.qv[grid.idx(i, j, k)]);
    const qB = Math.max(0, f.qv[grid.idx(i, j, k + 1)]);
    const tv = 0.5 * (tA * (1 + 0.608 * qA) + tB * (1 + 0.608 * qB));
    z += ((RD * tv) / G) * Math.log(pA / Math.max(pEnd, 1));
    if (pB <= targetPa) {
      reached = true;
      break;
    }
  }
  if (!reached && f.p0[nz - 1] > targetPa) {
    // The model top is below the requested pressure; extrapolate with the
    // top-level temperature so the product still has a finite value.
    const tTop = tempAt(f, grid.idx(i, j, nz - 1), nz - 1);
    z += ((RD * tTop) / G) * Math.log(f.p0[nz - 1] / Math.max(targetPa, 1));
  }
  return z;
}

function packZ500(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      paintNorm(heightAtPressure(grid, f, i, j, 50000), 4800, 6000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packThickness(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const z500 = heightAtPressure(grid, f, i, j, 50000);
      const z1000 = heightAtPressure(grid, f, i, j, 100000);
      paintNorm(z500 - z1000, 4800, 6000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packTropopause(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const n = buildProfile(grid, f, i, j);
      let height = 0;
      for (let k = 0; k < n; k++) {
        if (profZ[k] < 5000) continue;
        let k2 = k;
        while (k2 < n - 1 && profZ[k2] - profZ[k] < 2000) k2++;
        if (profZ[k2] - profZ[k] < 1500) break;
        const lapse = (profT[k] - profT[k2]) / (profZ[k2] - profZ[k]);
        if (lapse <= 0.002) {
          height = profZ[k];
          break;
        }
      }
      paintNorm(height, 5000, 16000, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packVortAdv(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, dx, dy } = grid;
  const k = pressureLevelK(f, 50000);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      const zeta = (ii: number, jj: number): number => {
        const x = Math.max(1, Math.min(nx - 2, ii));
        const y = Math.max(1, Math.min(ny - 2, jj));
        const dvDx =
          (grid.vCenter(f.v, x + 1, y, k) - grid.vCenter(f.v, x - 1, y, k)) /
          Math.max(1e-3, 2 * dx);
        const duDy =
          (grid.uCenter(f.u, x, y + 1, k) - grid.uCenter(f.u, x, y - 1, k)) /
          Math.max(1e-3, 2 * dy);
        return dvDx - duDy;
      };
      const zetaP = zeta(Math.min(nx - 2, i + 1), j);
      const zetaM = zeta(Math.max(1, i - 1), j);
      const zetaJp = zeta(i, Math.min(ny - 2, j + 1));
      const zetaJm = zeta(i, Math.max(1, j - 1));
      const dZdx = (zetaP - zetaM) / Math.max(1e-3, (Math.min(nx - 2, i + 1) - Math.max(1, i - 1)) * dx);
      const dZdy = (zetaJp - zetaJm) / Math.max(1e-3, (Math.min(ny - 2, j + 1) - Math.max(1, j - 1)) * dy);
      const u = grid.uCenter(f.u, i, j, k);
      const v = grid.vCenter(f.v, i, j, k);
      const adv = -(u * dZdx + v * dZdy) * 1e9;
      paintSigned(adv, 2000, out, mapPix(i, j, nx, ny));
    }
  }
}

function packColdPool(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const exner = Math.pow(f.p0[k] / P0, RD / CP);
      const deficit = (f.theta0[k] - f.theta[id]) * exner;
      paintNorm(Math.max(0, deficit), 0, 10, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

function packSurfaceGradient(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  kind: "p" | "t" | "td",
  max: number,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      const value = (ii: number, jj: number): number => {
        const k = Math.min(nz - 1, columnBaseK(nx, ii, jj));
        const id = grid.idx(ii, jj, k);
        if (kind === "p") return (f.p[id] * f.rho0[k]) / 100;
        if (kind === "t") return TFromTheta(f.theta[id], f.p0[k]);
        return dewpointAt(f, id, k);
      };
      const dvDx =
        (value(ip, j) - value(im, j)) /
        Math.max(1e-3, ((ip - im) * dx) / 1000);
      const dvDy =
        (value(i, jp) - value(i, jm)) /
        Math.max(1e-3, ((jp - jm) * dy) / 1000);
      paintNorm(Math.hypot(dvDx, dvDy), 0, max, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Shear and helicity of one column. Helicity counts as positive when it turns the way supercells favour. */
interface ShearEnv {
  srh01: number;
  srh03: number;
  shear06: number;
}

function shearEnv(grid: Grid3D, f: SimFields, i: number, j: number, motion: { u: number; v: number }): ShearEnv {
  const k0 = columnBaseK(grid.nx, i, j);
  const turn = favouredTurn();
  return {
    srh01: turn * columnSrh(grid, f, i, j, k0, 1000, motion),
    srh03: turn * columnSrh(grid, f, i, j, k0, 3000, motion),
    shear06: columnShear(grid, f, i, j, k0, 6000),
  };
}

/** Temperature of the scratch profile where it passes a pressure, and the height there. */
function profileAt(n: number, pPa: number): { t: number; z: number } {
  let k = 1;
  while (k < n - 1 && profP[k] > pPa) k++;
  if (n < 2) return { t: profT[0], z: profZ[0] };
  const s = clamp(Math.log(profP[k - 1] / pPa) / Math.log(profP[k - 1] / profP[k]), 0, 1);
  return { t: profT[k - 1] + (profT[k] - profT[k - 1]) * s, z: profZ[k - 1] + (profZ[k] - profZ[k - 1]) * s };
}

/** 0–6 km shear factor for SCP: 0 below 10 m/s, shear/20, capped at 1.5. */
function scpShearTerm(shear: number): number {
  if (shear < 10) return 0;
  return Math.min(1.5, shear / 20);
}

/** 0–6 km shear factor for STP: 0 below 12.5 m/s, shear/20, capped at 1.5. */
function stpShearTerm(shear: number): number {
  if (shear < 12.5) return 0;
  return Math.min(1.5, shear / 20);
}

/** Fixed-layer severe indices for the column currently in the scratch profile. */
export interface ColumnIndices {
  sbcape: number;
  sbcin: number;
  sblcl: number;
  scp: number;
  stp: number;
  ehi: number;
  ship: number;
  mburst: number;
}

function indicesFromProfile(n: number, env: ShearEnv): ColumnIndices {
  const sb = liftSurface(n);
  const ml = liftMixed(n);
  const muLevel = mostUnstableLevel(profP, profT, profQv, n);
  const mu = liftParcel(profZ, profP, profT, profQv, n, muLevel, profT[muLevel], profQv[muLevel]);
  const at700 = profileAt(n, 70000);
  const at500 = profileAt(n, 50000);
  const lapse75 = ((at700.t - at500.t) * 1000) / Math.max(100, at500.z - at700.z);
  let k3 = 1;
  while (k3 < n - 1 && profZ[k3] - profZ[0] < 3000) k3++;
  const lapse03 = ((profT[0] - profT[k3]) * 1000) / Math.max(100, profZ[k3] - profZ[0]);
  const t500C = at500.t - 273.15;
  const dcape = downdraftCape(profZ, profP, profT, profQv, n);
  const srh03 = Math.max(0, env.srh03);
  const srh01 = Math.max(0, env.srh01);

  const scp = (mu.cape / 1000) * (srh03 / 50) * scpShearTerm(env.shear06);
  const stp =
    (ml.cape / 1500) *
    (srh01 / 150) *
    stpShearTerm(env.shear06) *
    clamp((2000 - ml.lcl) / 1000, 0, 1) *
    clamp((200 - ml.cin) / 150, 0, 1);
  const ehi = (sb.cape * srh03) / 160000;

  let ship = 0;
  if (mu.cape >= 1300) {
    const mr = Math.min(13.6, profQv[muLevel] * 1000);
    const lr = Math.max(5.8, lapse75);
    const t500 = Math.min(-5.5, t500C);
    const shr = clamp(env.shear06, 7, 27);
    ship = (mu.cape * mr * lr * Math.max(0, -t500) * shr) / 44_000_000;
  }

  const mburst =
    dcape < 100 || lapse03 <= 6.5 ? 0 : (dcape / 1000) * ((lapse03 - 6.5) / 2);

  const finite = (v: number) => (Number.isFinite(v) ? v : 0);
  return {
    sbcape: finite(sb.cape),
    sbcin: finite(sb.cin),
    sblcl: finite(sb.lcl),
    scp: finite(scp),
    stp: finite(stp),
    ehi: finite(ehi),
    ship: finite(ship),
    mburst: finite(mburst),
  };
}

/**
 * Fixed-layer SCP, STP, EHI, SHIP, and the microburst index for one column.
 * Shear and SRH are those of the column, matching the map products.
 */
export function columnIndices(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
): ColumnIndices {
  const n = buildProfile(grid, f, i, j);
  return indicesFromProfile(n, shearEnv(grid, f, i, j, stormMotion(grid, f)));
}

type CompositeKey = "scp" | "stp" | "ehi" | "ship" | "mburst";

const COMPOSITE_SCALE: Record<CompositeKey, number> = {
  scp: 20,
  stp: 10,
  ehi: 10,
  ship: 5,
  mburst: 5,
};

function packComposite(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  key: CompositeKey,
): void {
  const { nx, ny } = grid;
  const motion = stormMotion(grid, f);
  const max = COMPOSITE_SCALE[key];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const n = buildProfile(grid, f, i, j);
      const value = indicesFromProfile(n, shearEnv(grid, f, i, j, motion))[key];
      paintNorm(value, 0, max, SCALAR_RAMP, out, mapPix(i, j, nx, ny));
    }
  }
}

export function packDerivedProduct(
  id: DerivedProductId,
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
): void {
  switch (id) {
    case "li":
      packLiftedIndex(grid, f, out);
      break;
    case "showalter":
      packShowalter(grid, f, out);
      break;
    case "kindex":
      packKIndex(grid, f, out);
      break;
    case "totaltotals":
      packTotalTotals(grid, f, out);
      break;
    case "lapse700500":
      packLapse700500(grid, f, out);
      break;
    case "lapse03":
      packLapse03(grid, f, out);
      break;
    case "wbz":
      packWbz(grid, f, out);
      break;
    case "convtemp":
      packConvTemp(grid, f, out);
      break;
    case "dcape":
      packDcape(grid, f, out);
      break;
    case "capeshear":
      packCapeShear(grid, f, out);
      break;
    case "scp":
    case "stp":
    case "ehi":
    case "ship":
    case "mburst":
      packComposite(grid, f, out, id);
      break;
    case "dptdep":
      packDewpointDepression(grid, f, out);
      break;
    case "qsfc":
      packSpecificHumidity(grid, f, out);
      break;
    case "mixratio":
      packMixingRatio(grid, f, out);
      break;
    case "mflux":
      packMoistureFlux(grid, f, out);
      break;
    case "dryint":
      packDryIntrusion(grid, f, out);
      break;
    case "blrh":
      packBlHumidity(grid, f, out);
      break;
    case "wetbulb":
      packWetBulb(grid, f, out);
      break;
    case "evappot":
      packEvapPotential(grid, f, out);
      break;
    case "cice":
      packCloudIce(grid, f, out);
      break;
    case "iwp":
      packIwp(grid, f, out);
      break;
    case "cttemp":
      packCloudTopTemp(grid, f, out);
      break;
    case "cdepth":
      packCloudDepth(grid, f, out);
      break;
    case "overshoot":
      packOvershoot(grid, f, out);
      break;
    case "ctdiv":
      packCloudTopDivergence(grid, f, out);
      break;
    case "downdraft":
      packDowndraft(grid, f, out);
      break;
    case "omega":
      packOmega(grid, f, out);
      break;
    case "shear08":
      packShear08(grid, f, out);
      break;
    case "srh01":
      packSrh(grid, f, out, 1000);
      break;
    case "srh03":
      packSrh(grid, f, out, 3000);
      break;
    case "srw":
      packStormRelativeWind(grid, f, out);
      break;
    case "brn":
      packBrn(grid, f, out);
      break;
    case "llj":
      packLayerWind(grid, f, out, 0, 3000, 40);
      break;
    case "ulj":
      packLayerWind(grid, f, out, 8000, 12000, 80);
      break;
    case "ucomp":
      packComponent(grid, f, out, "u");
      break;
    case "vcomp":
      packComponent(grid, f, out, "v");
      break;
    case "virga":
      packVirga(grid, f, out);
      break;
    case "vildensity":
      packVilDensity(grid, f, out);
      break;
    case "hydrometeor":
      packHydrometeorClass(grid, f, out);
      break;
    case "rainrate":
      packPrecipPhaseRate(grid, f, out, true);
      break;
    case "snowrate":
      packPrecipPhaseRate(grid, f, out, false);
      break;
    case "z500":
      packZ500(grid, f, out);
      break;
    case "thickness":
      packThickness(grid, f, out);
      break;
    case "tropopause":
      packTropopause(grid, f, out);
      break;
    case "vortadv":
      packVortAdv(grid, f, out);
      break;
    case "coldpool":
      packColdPool(grid, f, out);
      break;
    case "pgrad":
      packSurfaceGradient(grid, f, out, "p", 5);
      break;
    case "tgrad":
      packSurfaceGradient(grid, f, out, "t", 10);
      break;
    case "tdgrad":
      packSurfaceGradient(grid, f, out, "td", 10);
      break;
    case "w925":
    case "w700":
    case "w500":
    case "w300":
    case "w200":
      // These are simple fixed-level wind speeds handled by mapProducts.
      break;
  }
}
