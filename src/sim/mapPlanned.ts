/**
 * 2D views worked out from the live fields: energy, boundaries, precipitation,
 * charge and storm type. Every view fills one value per column; its range and
 * units stand in `PLANNED_PRODUCT_META`, which the colours and the legend share.
 */
import { brightnessTemperature, cloudAlbedo, cloudDepth } from "./cloudOptics";
import { graupelFallSpeed, hailFallSpeed, snowFallSpeed } from "./coldMicrophysics";
import type { Grid3D } from "./Grid3D";
import { columnShear, stormMotion } from "./hodograph";
import type { SimFields } from "./InitFromSounding";
import { columnEnergy, forEachLift } from "./mapDerived";
import { CLEAR, RAMPS, type RampId, type RampStop as Stop } from "./mapRamps";
import { rainFallSpeed } from "./Microphysics";
import { cellDbz, radarHail } from "./reflectivity";
import { columnBaseK, waterShare } from "./surface";
import { getActiveSynoptic } from "./synoptic";
import { G, RD, TFromTheta } from "./thermo";
import { updraftHelicity } from "./tornado";
import { coriolisF } from "./turbulence";

export type PlannedProductId =
  | "theta"
  | "tv"
  | "density"
  | "n2"
  | "tempadv"
  | "absvort"
  | "bunkers"
  | "charge"
  | "chargepos"
  | "chargeneg"
  | "hailconc"
  | "anvil"
  | "optdepth"
  | "solarinc"
  | "olr"
  | "gustpot"
  | "stormmot"
  | "lpi"
  | "cfl"
  | "horyort"
  | "dryline"
  | "gustfront"
  | "cipot"
  | "precipeff"
  | "fallspd"
  | "thundel"
  | "energybal"
  | "staticstab"
  | "efield"
  | "seabreeze"
  | "outflow"
  | "boundary"
  | "hailrate"
  | "evapcool"
  | "runoff"
  | "dropSize"
  | "derecho"
  | "bowecho"
  | "stormmode"
  | "frontogen"
  | "pv"
  | "et"
  | "masserr";

function mapPix(i: number, j: number, nx: number, ny: number): number {
  return (i + (ny - 1 - j) * nx) * 4;
}

function lerpStops(value: number, stops: Stop[], out: Uint8Array, o: number): void {
  let i = 0;
  while (i < stops.length - 1 && value > stops[i + 1][0]) i++;
  const a = stops[i];
  const b = stops[Math.min(stops.length - 1, i + 1)];
  const t = a[0] === b[0] ? 0 : (value - a[0]) / Math.max(1e-6, b[0] - a[0]);
  out[o] = (a[1] + (b[1] - a[1]) * t) | 0;
  out[o + 1] = (a[2] + (b[2] - a[2]) * t) | 0;
  out[o + 2] = (a[3] + (b[3] - a[3]) * t) | 0;
  out[o + 3] = 255;
}

function paintNorm(
  value: number,
  min: number,
  max: number,
  stops: Stop[],
  out: Uint8Array,
  o: number,
): void {
  if (!(value > min) && value !== min) {
    out[o] = CLEAR[0];
    out[o + 1] = CLEAR[1];
    out[o + 2] = CLEAR[2];
    out[o + 3] = 255;
    return;
  }
  const t = Math.max(0, Math.min(1, (value - min) / Math.max(1e-6, max - min)));
  lerpStops(t, stops, out, o);
}

function paintDiv(
  value: number,
  span: number,
  out: Uint8Array,
  o: number,
): void {
  const t = 0.5 + 0.5 * Math.max(-1, Math.min(1, value / Math.max(1e-6, span)));
  lerpStops(t, RAMPS.diverging, out, o);
}

/** Pack charge column diagnostics. mode: abs / pos / neg. */
export function packChargeProduct(
  grid: Grid3D,
  charge: Float32Array,
  chargeCol: Float32Array,
  out: Uint8Array,
  mode: "abs" | "pos" | "neg",
): void {
  const { nx, ny, nz } = grid;
  const nxny = nx * ny;
  const { max } = PLANNED_PRODUCT_META.charge;
  const ramp = RAMPS[PLANNED_PRODUCT_META[mode === "abs" ? "charge" : mode === "pos" ? "chargepos" : "chargeneg"].legend];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const ij = i + j * nx;
      let v = 0;
      if (mode === "abs") {
        v = chargeCol[ij] ?? 0;
      } else {
        const sign = mode === "pos" ? 1 : -1;
        for (let k = 0; k < nz; k++) v = Math.max(v, sign * charge[ij + k * nxny]);
      }
      paintNorm(v, 0, max, ramp, out, mapPix(i, j, nx, ny));
    }
  }
}

export function isPlannedProduct(id: string): id is PlannedProductId {
  return id in PLANNED_PRODUCT_META;
}

export interface PlannedExtras {
  /** Height of the sun: cosine of its angle from overhead. */
  sunFrac?: number | ((s: number) => number);
  /** Lightning activity of every column. */
  flash?: Float32Array;
}

export function packPlannedProduct(
  id: PlannedProductId,
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  extras: PlannedExtras = {},
): void {
  const { nx, ny } = grid;
  const { min, max, legend } = PLANNED_PRODUCT_META[id];
  const value = plannedField(id, grid, f, extras);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const o = mapPix(i, j, nx, ny);
      if (legend === "diverging") paintDiv(value[i + j * nx], max, out, o);
      else paintNorm(value[i + j * nx], min, max, RAMPS[legend], out, o);
    }
  }
}

const PER_HOUR = 3600;
const PER_KM = 1000;
const GRAMS = 1000;

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** A quantity of a cell, by index and level. */
type Cell = (id: number, k: number) => number;

/** Slope toward the east and north of a quantity on one level, per metre. */
function gradient(grid: Grid3D, i: number, j: number, k: number, of: Cell): { x: number; y: number } {
  const { dx, dy } = grid;
  const side = (n: number, i1: number, j1: number): number => of(grid.idx(grid.nearI(i + i1 * n), grid.nearJ(j + j1 * n), k), k);
  const spanX = grid.wrap || (i > 0 && i < grid.nx - 1) ? 2 : 1;
  const spanY = grid.wrap || (j > 0 && j < grid.ny - 1) ? 2 : 1;
  return {
    x: (side(1, 1, 0) - side(-1, 1, 0)) / (spanX * dx),
    y: (side(1, 0, 1) - side(-1, 0, 1)) / (spanY * dy),
  };
}

/** Slopes of the wind on one level, per second. */
function windSlopes(grid: Grid3D, f: SimFields, i: number, j: number, k: number): { ux: number; uy: number; vx: number; vy: number } {
  const { nx, ny, dx, dy } = grid;
  const iw = grid.nearI(i - 1);
  const ie = grid.nearI(i + 1);
  const js = grid.nearJ(j - 1);
  const jn = grid.nearJ(j + 1);
  const spanX = grid.wrap || (i > 0 && i < nx - 1) ? 2 : 1;
  const spanY = grid.wrap || (j > 0 && j < ny - 1) ? 2 : 1;
  return {
    ux: (f.u[grid.uIdx(i + 1, j, k)] - f.u[grid.uIdx(i, j, k)]) / dx,
    vy: (f.v[grid.vIdx(i, j + 1, k)] - f.v[grid.vIdx(i, j, k)]) / dy,
    uy: (grid.uCenter(f.u, i, jn, k) - grid.uCenter(f.u, i, js, k)) / (spanY * dy),
    vx: (grid.vCenter(f.v, ie, j, k) - grid.vCenter(f.v, iw, j, k)) / (spanX * dx),
  };
}

function levelNear(f: SimFields, pPa: number): number {
  let best = 0;
  for (let k = 1; k < f.p0.length; k++) if (Math.abs(f.p0[k] - pPa) < Math.abs(f.p0[best] - pPa)) best = k;
  return best;
}

/** Mean over a square of `reach` cells to each side. */
function boxMean(src: Float32Array, grid: Grid3D, reach: number): Float32Array {
  const { nx, ny } = grid;
  const pass = (from: Float32Array, n: number, rows: number, step: number, rowStep: number): Float32Array => {
    const to = new Float32Array(from.length);
    const r = Math.min(reach, Math.floor((n - 1) / 2));
    for (let row = 0; row < rows; row++) {
      const at = row * rowStep;
      let sum = 0;
      let count = 0;
      const add = (x: number, sign: number): void => {
        if (!grid.wrap && (x < 0 || x >= n)) return;
        sum += sign * from[at + ((x + n) % n) * step];
        count += sign;
      };
      for (let x = -r; x < r; x++) add(x, 1);
      for (let x = 0; x < n; x++) {
        add(x + r, 1);
        to[at + x * step] = sum / count;
        add(x - r, -1);
      }
    }
    return to;
  };
  return pass(pass(src, nx, ny, 1, nx), ny, nx, nx, 1);
}

/** Metres from every column to the nearest marked one, Infinity without any. */
function distanceTo(marked: (c: number) => boolean, grid: Grid3D): Float32Array {
  const { nx, ny, dx, dy } = grid;
  const from = new Int32Array(nx * ny).fill(-1);
  const away = new Float32Array(nx * ny).fill(Infinity);
  for (let c = 0; c < away.length; c++) {
    if (marked(c)) {
      from[c] = c;
      away[c] = 0;
    }
  }
  const look = (i: number, j: number, a: number, b: number): void => {
    if (a < 0 || a >= nx || b < 0 || b >= ny) return;
    const src = from[a + b * nx];
    if (src < 0) return;
    const d = Math.hypot((i - (src % nx)) * dx, (j - Math.floor(src / nx)) * dy);
    const c = i + j * nx;
    if (d < away[c]) {
      away[c] = d;
      from[c] = src;
    }
  };
  // Each column asks its neighbours for their nearest mark, sweeping there and back.
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      look(i, j, i - 1, j);
      look(i, j, i, j - 1);
      look(i, j, i - 1, j - 1);
      look(i, j, i + 1, j - 1);
    }
    for (let i = nx - 1; i >= 0; i--) look(i, j, i + 1, j);
  }
  for (let j = ny - 1; j >= 0; j--) {
    for (let i = nx - 1; i >= 0; i--) {
      look(i, j, i + 1, j);
      look(i, j, i, j + 1);
      look(i, j, i - 1, j + 1);
      look(i, j, i + 1, j + 1);
    }
    for (let i = 0; i < nx; i++) look(i, j, i - 1, j);
  }
  return away;
}

/** One value per column, west to east, then south to north, in the units of `PLANNED_PRODUCT_META`. */
export function plannedField(id: PlannedProductId, grid: Grid3D, f: SimFields, extras: PlannedExtras = {}): Float32Array {
  const { nx, ny, nz, dx, dy, lv } = grid;
  const nxny = nx * ny;
  const out = new Float32Array(nxny);

  /** Fill the map from the lowest open cell of every column. */
  const each = (value: (i: number, j: number, k0: number, id0: number, c: number) => number): Float32Array => {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const k0 = columnBaseK(nx, i, j);
        const c = i + j * nx;
        out[c] = value(i, j, k0, c + k0 * nxny, c);
      }
    }
    return out;
  };
  const up = (k0: number, height: number): number => Math.min(nz - 1, k0 + Math.max(1, Math.round(lv.climb(k0, height))));
  const temperature: Cell = (n, k) => TFromTheta(f.theta[n], f.p0[k]);
  const thetaV: Cell = (n) => f.theta[n] * (1 + 0.608 * f.qv[n]);
  const speed = (i: number, j: number, k: number): number => Math.hypot(grid.uCenter(f.u, i, j, k), grid.vCenter(f.v, i, j, k));
  /** Water of any kind that falls, kg/kg. */
  const falling = (n: number): number => f.qr[n] + f.qs[n] + f.qg[n] + f.qh[n];
  const stability = (n: number, k: number, k1: number): number =>
    ((G / thetaV(n, k)) * (thetaV(n + (k1 - k) * nxny, k1) - thetaV(n, k))) / Math.max(1, lv.zc[k1] - lv.zc[k]);
  /** Echo (dBZ) of every column about 1 km above the ground. */
  const lowEcho = (): Float32Array => {
    const hail = radarHail(grid, f);
    const dbz = new Float32Array(nxny);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const k = up(columnBaseK(nx, i, j), 1000);
        dbz[c] = cellDbz(f, c + k * nxny, k, hail[c]);
      }
    }
    return dbz;
  };

  switch (id) {
    case "theta":
      return each((_i, _j, _k, n) => f.theta[n]);
    case "tv":
      return each((_i, _j, k, n) => temperature(n, k) * (1 + 0.608 * f.qv[n]) - 273.15);
    case "density":
      return each((_i, _j, k, n) => f.p0[k] / (RD * temperature(n, k) * (1 + 0.608 * f.qv[n])));
    case "n2":
      return each((_i, _j, k, n) => 1e4 * stability(n, k, up(k, 1)));
    case "staticstab":
      return each((_i, _j, k, n) => 1e4 * stability(n, k, up(k, 3000)));
    case "tempadv":
      return each((i, j, k) => {
        const g = gradient(grid, i, j, k, temperature);
        return -(grid.uCenter(f.u, i, j, k) * g.x + grid.vCenter(f.v, i, j, k) * g.y) * PER_HOUR;
      });
    case "absvort": {
      const spin = coriolisF(getActiveSynoptic().latitudeDeg);
      return each((i, j, k) => {
        const s = windSlopes(grid, f, i, j, k);
        return (s.vx - s.uy + spin) * 1e5;
      });
    }
    case "pv": {
      const spin = coriolisF(getActiveSynoptic().latitudeDeg);
      const k500 = Math.min(nz - 2, Math.max(1, levelNear(f, 50000)));
      return each((i, j, k0, _n, c) => {
        const k = Math.min(nz - 2, Math.max(k500, k0 + 1));
        const s = windSlopes(grid, f, i, j, k);
        const lapse = (f.theta[c + (k + 1) * nxny] - f.theta[c + (k - 1) * nxny]) / (lv.zc[k + 1] - lv.zc[k - 1]);
        return (((s.vx - s.uy + spin) * lapse) / f.rho0[k]) * 1e6;
      });
    }
    case "horyort":
      return each((i, j, k0) => {
        const k = up(k0, 500);
        return (Math.hypot(
          grid.uCenter(f.u, i, j, k) - grid.uCenter(f.u, i, j, k0),
          grid.vCenter(f.v, i, j, k) - grid.vCenter(f.v, i, j, k0),
        ) / Math.max(1, lv.zc[k] - lv.zc[k0])) * 1000;
      });
    case "stormmot":
    case "bunkers": {
      const m = stormMotion(grid, f);
      return out.fill(Math.hypot(m.u, m.v));
    }

    // ── Boundaries ───────────────────────────────────────────────────────────
    case "dryline":
      return each((i, j, k) => {
        const g = gradient(grid, i, j, k, (n) => f.qv[n]);
        return Math.hypot(g.x, g.y) * GRAMS * PER_KM;
      });
    case "boundary":
    case "gustfront":
      return each((i, j, k, n) => {
        const g = gradient(grid, i, j, k, thetaV);
        const sharp = Math.hypot(g.x, g.y) * PER_KM;
        if (id === "boundary") return sharp;
        // The leading edge: air that has begun to cool, where the winds run together.
        const s = windSlopes(grid, f, i, j, k);
        const cooled = f.theta0[k] * (1 + 0.608 * f.qv0[k]) - thetaV(n, k);
        return cooled > 0.5 && s.ux + s.vy < 0 ? sharp : 0;
      });
    case "outflow":
      return each((_i, _j, k0, n) => {
        let push = 0;
        for (let k = k0; k < nz; k++) {
          const m = n + (k - k0) * nxny;
          const around = f.theta0[k] * (1 + 0.608 * f.qv0[k]);
          const sink = (G * (around - thetaV(m, k))) / around;
          // The pool ends where the air is less than about half a degree colder.
          if (sink < 0.015) break;
          push += sink * lv.h[k];
        }
        return Math.sqrt(2 * push);
      });
    case "frontogen":
      return each((i, j, k) => {
        const g = gradient(grid, i, j, k, (n) => f.theta[n]);
        const steep = Math.hypot(g.x, g.y);
        if (steep < 1e-7) return 0;
        const s = windSlopes(grid, f, i, j, k);
        const rate = -(g.x * g.x * s.ux + g.y * g.y * s.vy + g.x * g.y * (s.vx + s.uy)) / steep;
        return rate * PER_KM * PER_HOUR;
      });
    case "seabreeze": {
      const water = waterShare(grid);
      if (!water) return out;
      const reach = Math.max(1, Math.round(8000 / Math.min(dx, dy)));
      const smooth = boxMean(water, grid, reach);
      return each((i, j, k) => {
        const g = gradient(grid, i, j, 0, (n) => smooth[n]);
        const steep = Math.hypot(g.x, g.y);
        // A straight coast has a slope of 1 across the box.
        const near = clamp01(steep * 2 * reach * Math.min(dx, dy) * 2);
        if (near < 0.05) return 0;
        const inland = -(grid.uCenter(f.u, i, j, k) * g.x + grid.vCenter(f.v, i, j, k) * g.y) / steep;
        return Math.max(0, inland) * near;
      });
    }
    case "cipot":
      forEachLift(grid, f, "mixed", (lift, i, j) => {
        out[i + j * nx] = 10 * clamp01(lift.cape / 1500) * Math.exp(-lift.cin / 50);
      });
      return out;

    // ── Sun and heat ─────────────────────────────────────────────────────────
    case "optdepth":
      return cloudDepth(grid, f).depth;
    case "solarinc": {
      const sun = extras.sunFrac ?? 0.6;
      const { depth } = cloudDepth(grid, f);
      return each((_i, _j, _k, _n, c) => {
        const mu = typeof sun === "number" ? sun : sun(c);
        return mu <= 0.01 ? 0 : 1098 * mu * Math.exp(-0.057 / mu) * (1 - cloudAlbedo(depth[c]));
      });
    }
    case "olr": {
      const seen = brightnessTemperature(grid, f);
      return each((_i, _j, _k, _n, c) => {
        const window = seen[c] + 273.15;
        const flux = window * (1.228 - 1.106e-3 * window);
        return 5.67e-8 * flux ** 4;
      });
    }
    case "energybal":
      return each((_i, _j, _k, _n, c) => f.shf?.[c] ?? 0);
    case "et":
      return each((_i, _j, _k, _n, c) => f.lhf?.[c] ?? 0);
    case "evapcool":
      return each((_i, _j, k, n) => {
        const colder = Math.max(0, f.theta0[k] - f.theta[n]);
        return colder * clamp01((falling(n) * f.rho0[k] * GRAMS) / 0.1);
      });

    // ── Precipitation ────────────────────────────────────────────────────────
    case "hailconc":
      return each((_i, _j, k0, _n, c) => {
        let most = 0;
        for (let k = k0; k < nz; k++) most = Math.max(most, f.rho0[k] * f.qh[c + k * nxny]);
        return most * GRAMS;
      });
    case "hailrate":
      return each((_i, _j, k, n) => f.rho0[k] * f.qh[n] * hailFallSpeed(f.qh[n], f.rho0[k]) * PER_HOUR);
    case "anvil":
      return each((_i, _j, k0, _n, c) => {
        let path = 0;
        for (let k = Math.max(k0, Math.round(lv.faceOf(7000))); k < nz; k++) {
          path += f.rho0[k] * (f.qi[c + k * nxny] + f.qs[c + k * nxny]) * lv.h[k];
        }
        return path * GRAMS;
      });
    case "precipeff": {
      const rising = new Float32Array(nxny);
      const rain = new Float32Array(nxny);
      each((i, j, k0, _n, c) => {
        const k = up(k0, 1500);
        rising[c] = Math.max(0, f.rho0[k] * f.qv[c + k * nxny] * grid.wCenter(f.w, i, j, k)) * PER_HOUR;
        rain[c] = Math.max(0, f.precipRate[c] || 0);
        return 0;
      });
      const reach = Math.max(1, Math.round(5000 / Math.min(dx, dy)));
      const inflow = boxMean(rising, grid, reach);
      const fallen = boxMean(rain, grid, reach);
      return each((_i, _j, _k, _n, c) => (fallen[c] > 0.1 ? 100 * Math.min(1, fallen[c] / Math.max(1e-3, inflow[c])) : 0));
    }
    case "fallspd":
      return each((_i, _j, k, n) => {
        const rho = f.rho0[k];
        const mass = falling(n);
        if (mass < 1e-6) return 0;
        return (
          f.qr[n] * rainFallSpeed(f.qr[n], rho) +
          f.qs[n] * snowFallSpeed(f.qs[n], rho, f.rho0[0]) +
          f.qg[n] * graupelFallSpeed(f.qg[n], rho) +
          f.qh[n] * hailFallSpeed(f.qh[n], rho)
        ) / mass;
      });
    case "dropSize":
      return each((_i, _j, k, n) => {
        const water = f.rho0[k] * f.qr[n];
        if (water < 1e-6) return 0;
        // Marshall-Palmer: 8·10⁶ drops per m³ and metre of size, half the water in drops above 3.67/λ.
        return (3.67 / Math.pow((Math.PI * 1000 * 8e6) / water, 0.25)) * 1000;
      });
    case "runoff": {
      // USDA curve number 80: what soil and grass on ordinary ground hold back.
      const store = 25400 / 80 - 254;
      return each((_i, _j, _k, _n, c) => {
        const rain = f.rainAccum[c] || 0;
        const spare = rain - 0.2 * store;
        return spare > 0 ? (spare * spare) / (spare + store) : 0;
      });
    }

    // ── Wind and storm type ──────────────────────────────────────────────────
    case "gustpot":
      return each((i, j, k0) => {
        let most = 0;
        for (let k = k0; k <= up(k0, 1000); k++) {
          const down = Math.max(0, -grid.wCenter(f.w, i, j, k));
          most = Math.max(most, Math.hypot(speed(i, j, k), down));
        }
        return most;
      });
    case "derecho":
      return each((i, j, k0) => {
        const { mucape, dcape } = columnEnergy(grid, f, i, j);
        const top = up(k0, 6000);
        let u = 0;
        let v = 0;
        for (let k = k0; k <= top; k++) {
          u += grid.uCenter(f.u, i, j, k);
          v += grid.vCenter(f.v, i, j, k);
        }
        const mean = Math.hypot(u, v) / (top - k0 + 1);
        return (dcape / 980) * (mucape / 2000) * (columnShear(grid, f, i, j, k0, 6000) / 10.3) * (mean / 8.2);
      });
    case "bowecho": {
      const dbz = lowEcho();
      return each((i, j, k0, _n, c) => {
        if (dbz[c] < 35) return 0;
        let most = 0;
        for (let k = k0; k <= up(k0, 3000); k++) most = Math.max(most, speed(i, j, k));
        return most;
      });
    }
    case "stormmode": {
      const uh = updraftHelicity(grid, f);
      const dbz = lowEcho();
      return each((_i, _j, k0, _n, c) => {
        let rise = 0;
        let rime = 0;
        for (let k = k0; k < nz; k++) {
          rise = Math.max(rise, f.w[c + k * nxny]);
          if (f.p0[k] < 60000) rime = Math.max(rime, f.qg[c + k * nxny] + f.qh[c + k * nxny]);
        }
        if (Math.abs(uh[c]) > 150 && rise > 15) return 3;
        if (rime > 5e-4 && (rise > 8 || dbz[c] > 35)) return 2;
        return dbz[c] > 20 ? 1 : 0;
      });
    }

    // ── Electricity ──────────────────────────────────────────────────────────
    case "lpi":
      return each((i, j, k0, _n, c) => {
        let sum = 0;
        let depth = 0;
        for (let k = k0; k < nz; k++) {
          const n = c + k * nxny;
          const t = temperature(n, k) - 273.15;
          if (t > 0 || t < -20) continue;
          depth++;
          const w = grid.wCenter(f.w, i, j, k);
          if (w < 0.5) continue;
          const rime = f.qg[n] + f.qh[n];
          const share = (other: number): number => (rime + other > 1e-9 ? Math.sqrt(rime * other) / (rime + other) : 0);
          const ice = rime * (share(f.qs[n]) + share(f.qi[n]));
          const liquid = f.qc[n] + f.qr[n];
          if (ice + liquid > 1e-9) sum += ((2 * Math.sqrt(ice * liquid)) / (ice + liquid)) * w * w;
        }
        return depth > 0 ? sum / depth : 0;
      });
    case "thundel": {
      const { flash } = extras;
      if (!flash) return out;
      const away = distanceTo((c) => flash[c] > 0.05, grid);
      const heard = PLANNED_PRODUCT_META.thundel.max * 340;
      return each((_i, _j, _k, _n, c) => (away[c] <= heard ? away[c] / 340 : 0));
    }
    case "efield":
      return each((_i, _j, k0, _n, c) => {
        let most = 0;
        for (let k = k0; k < nz; k++) {
          const n = c + k * nxny;
          most = Math.max(most, f.rho0[k] * Math.sqrt((f.qg[n] + f.qh[n]) * (f.qi[n] + f.qs[n])));
        }
        return most * GRAMS;
      });
    case "charge":
    case "chargepos":
    case "chargeneg":
      return each((_i, _j, k0, _n, c) => estimatedCharge(id, c, k0));

    // ── Checks on the simulation ─────────────────────────────────────────────
    case "cfl": {
      let most = 1e-9;
      each((i, j, k0, _n, c) => {
        let worst = 0;
        for (let k = k0; k < nz; k++) {
          const rate =
            Math.abs(grid.uCenter(f.u, i, j, k)) / dx +
            Math.abs(grid.vCenter(f.v, i, j, k)) / dy +
            Math.abs(grid.wCenter(f.w, i, j, k)) / lv.h[k];
          worst = Math.max(worst, rate);
        }
        most = Math.max(most, worst);
        out[c] = worst;
        return worst;
      });
      return out.map((x) => (100 * x) / most);
    }
    case "masserr":
      return each((i, j, k0, _n, c) => {
        let worst = 0;
        for (let k = k0; k < nz; k++) {
          const rho = f.rho0[k];
          const below = k > 0 ? 0.5 * (rho + f.rho0[k - 1]) : rho;
          const above = k < nz - 1 ? 0.5 * (rho + f.rho0[k + 1]) : rho;
          const gain =
            (f.u[grid.uIdx(i + 1, j, k)] - f.u[grid.uIdx(i, j, k)]) / dx +
            (f.v[grid.vIdx(i, j + 1, k)] - f.v[grid.vIdx(i, j, k)]) / dy +
            (above * f.w[c + (k + 1) * nxny] - below * f.w[c + k * nxny]) / (rho * lv.h[k]);
          worst = Math.max(worst, Math.abs(gain));
        }
        return worst * 1e4;
      });
  }

  /**
   * The graphics-card solver keeps no charge, so estimate the usual three layers:
   * graupel carries negative charge between -10 and -25 °C and the crystals
   * carry the positive charge above it, with a little positive charge below.
   */
  function estimatedCharge(kind: "charge" | "chargepos" | "chargeneg", c: number, k0: number): number {
    let plus = 0;
    let minus = 0;
    for (let k = k0; k < nz; k++) {
      const n = c + k * nxny;
      const rubbing = f.rho0[k] * GRAMS * Math.sqrt((f.qg[n] + f.qh[n]) * (f.qi[n] + f.qs[n])) * CHARGE_PER_GRAM;
      const t = temperature(n, k) - 273.15;
      if (t < -25) plus = Math.max(plus, rubbing);
      else if (t < -10) minus = Math.max(minus, rubbing);
      else plus = Math.max(plus, 0.3 * rubbing);
    }
    return kind === "chargepos" ? plus : kind === "chargeneg" ? minus : Math.max(plus, minus);
  }
}

/** Charge of a gram of graupel and crystals rubbing in a mature storm, nC. */
const CHARGE_PER_GRAM = 10;

interface PlannedMeta {
  title: string;
  units: string;
  /** Marked values of the legend; the first and the last are its ends. */
  values: number[];
  /** Words in place of the numbers. */
  labels?: string[];
  /** Family of colours, `scalar` unless given. */
  legend?: RampId;
}

const PLANNED: Record<PlannedProductId, PlannedMeta> = {
  theta: { title: "Potential temperature", units: "K", values: [280, 290, 300, 310, 320, 330], legend: "spectral" },
  tv: { title: "Virtual temperature", units: "°C", values: [-30, -15, 0, 15, 30, 45], legend: "temp" },
  density: { title: "Air density", units: "kg/m³", values: [0.8, 0.9, 1, 1.1, 1.2, 1.3], legend: "spectral" },
  n2: { title: "Stability near the ground (N²)", units: "10⁻⁴ s⁻²", values: [-5, 0, 5], legend: "diverging" },
  staticstab: { title: "Stability of the lowest 3 km (N²)", units: "10⁻⁴ s⁻²", values: [-3, 0, 3], legend: "diverging" },
  tempadv: { title: "Temperature advection", units: "K/h", values: [-30, -15, 0, 15, 30], legend: "diverging" },
  absvort: { title: "Absolute vorticity", units: "10⁻⁵ s⁻¹", values: [-500, -250, 0, 250, 500], legend: "diverging" },
  bunkers: { title: "Supercell motion (Bunkers)", units: "m/s", values: [0, 10, 20, 30, 40], legend: "wind" },
  charge: { title: "Storm charge", units: "nC/m³", values: [0, 10, 20, 30, 40], legend: "electric" },
  chargepos: { title: "Positive charge", units: "nC/m³", values: [0, 10, 20, 30, 40], legend: "positive" },
  chargeneg: { title: "Negative charge", units: "nC/m³", values: [0, 10, 20, 30, 40], legend: "cool" },
  hailconc: { title: "Hail in the air (column maximum)", units: "g/m³", values: [0, 2, 4, 6, 8, 10] },
  anvil: { title: "Anvil ice above 7 km", units: "g/m²", values: [0, 1000, 2000, 3000], legend: "ice" },
  optdepth: { title: "Cloud optical depth", units: "—", values: [0, 100, 200, 300, 400], legend: "cloud" },
  solarinc: { title: "Sunlight at the ground", units: "W/m²", values: [0, 250, 500, 750, 1100], legend: "sun" },
  olr: { title: "Outgoing longwave radiation", units: "W/m²", values: [80, 140, 200, 260, 320], legend: "longwave" },
  gustpot: { title: "Gust potential (lowest 1 km)", units: "m/s", values: [0, 10, 20, 30, 40, 50], legend: "wind" },
  stormmot: { title: "Expected storm speed", units: "m/s", values: [0, 10, 20, 30, 40], legend: "wind" },
  lpi: { title: "Lightning potential index", units: "J/kg", values: [0, 50, 100, 200, 300], legend: "electric" },
  cfl: { title: "Share of the time-step limit", units: "%", values: [0, 25, 50, 75, 100] },
  horyort: { title: "Horizontal vorticity (lowest 500 m)", units: "10⁻³ s⁻¹", values: [0, 10, 20, 30, 40] },
  dryline: { title: "Dryline (moisture gradient)", units: "g/kg per km", values: [0, 1, 2, 3, 4] },
  gustfront: { title: "Gust front", units: "K/km", values: [0, 1, 2, 3, 4, 5] },
  cipot: { title: "Chance of new storms", units: "0–10", values: [0, 2, 4, 6, 8, 10] },
  precipeff: { title: "Precipitation efficiency", units: "%", values: [0, 25, 50, 75, 100], legend: "rain" },
  fallspd: { title: "Fall speed at the ground", units: "m/s", values: [0, 5, 10, 15, 20], legend: "rain" },
  thundel: { title: "Wait from lightning to thunder", units: "s", values: [0, 15, 30, 45, 60], legend: "electric" },
  energybal: { title: "Sensible heat flux", units: "W/m²", values: [-400, -200, 0, 200, 400], legend: "diverging" },
  efield: { title: "Charging zone (ice and graupel together)", units: "g/m³", values: [0, 1, 2, 3, 4], legend: "electric" },
  seabreeze: { title: "Sea breeze (onshore wind)", units: "m/s", values: [0, 3, 6, 9, 12], legend: "wind" },
  outflow: { title: "Outflow speed of the cold pool", units: "m/s", values: [0, 10, 20, 30, 40], legend: "wind" },
  boundary: { title: "Boundary strength", units: "K/km", values: [0, 1, 2, 3, 4, 5] },
  hailrate: { title: "Hail falling at the ground", units: "mm/h", values: [0, 25, 50, 75, 100], legend: "rain" },
  evapcool: { title: "Cooling where rain falls", units: "K", values: [0, 2, 4, 6, 8, 10], legend: "cool" },
  runoff: { title: "Runoff", units: "mm", values: [0, 10, 20, 30, 50], legend: "rain" },
  dropSize: { title: "Typical raindrop size", units: "mm", values: [0, 1, 2, 3, 4], legend: "rain" },
  derecho: { title: "Derecho composite", units: "—", values: [0, 1, 2, 4, 6, 10] },
  bowecho: { title: "Wind inside the rain (bow echo)", units: "m/s", values: [0, 10, 20, 30, 40, 50], legend: "wind" },
  stormmode: { title: "Storm type", units: "", values: [0, 1, 2, 3], labels: ["none", "shower", "thunderstorm", "supercell"] },
  frontogen: { title: "Frontogenesis", units: "K/km per h", values: [-30, -15, 0, 15, 30], legend: "diverging" },
  pv: { title: "500 hPa potential vorticity", units: "PVU", values: [-10, -5, 0, 5, 10], legend: "diverging" },
  et: { title: "Latent heat flux", units: "W/m²", values: [-600, -300, 0, 300, 600], legend: "diverging" },
  masserr: { title: "Mass balance error (column maximum)", units: "10⁻⁴ s⁻¹", values: [0, 2, 4, 6, 8, 10] },
};

const signed = (v: number): string => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : "0");

/** Meta used by MAP_PRODUCTS for these products. */
export const PLANNED_PRODUCT_META = Object.fromEntries(
  Object.entries(PLANNED).map(([id, m]) => [
    id,
    {
      title: m.title,
      units: m.units,
      values: m.values,
      ticks: m.labels ?? m.values.map(m.legend === "diverging" ? signed : String),
      min: m.values[0],
      max: m.values[m.values.length - 1],
      legend: m.legend ?? "scalar",
    },
  ]),
) as Record<
  PlannedProductId,
  { title: string; units: string; values: number[]; ticks: string[]; min: number; max: number; legend: RampId }
>;
