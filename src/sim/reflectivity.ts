/**
 * What a 10 cm weather radar would measure in a cell of the simulation.
 *
 * Each kind of precipitation reflects with the sixth power of its size, so the
 * same water gives a weak echo as snow, a strong one as rain and a far stronger
 * one as large hail. The sums over the drop, flake and stone sizes are worked
 * out here once and written as a function of the water in the air (g/m³):
 *
 * - rain: Marshall & Palmer (1948). Above about 2.5 g/m³ big drops break up as
 *   fast as they form, and the echo only grows in step with the water. Without
 *   hail an echo therefore hardly passes 57 dBZ.
 * - snow and graupel: exponential size spectra of low-density ice, which reflects
 *   0.224 times as much as water (Smith 1984) until it melts and gets a wet skin.
 * - hail: exponential spectra up to the largest stone, summed with Mie scattering
 *   at 10.7 cm. Stones past 4 cm or so no longer reflect more the bigger they get,
 *   which is why real hail cores level off in the low to mid 70s.
 *
 * `reflectivityWgsl` is the same model for the graphics card. Change both together.
 */
import type { Grid3D } from "./Grid3D";
import { largestHail } from "./hailSize";
import type { SimFields } from "./InitFromSounding";
import { columnBaseK } from "./surface";
import { TFromTheta } from "./thermo";
import { updraftHelicity } from "./tornado";

/** Nothing to measure. */
export const NO_ECHO = -30;

/** Echo (mm⁶/m³) of 1 g/m³ of rain. */
const RAIN = 20400;
/** Rain water where break-up takes over, g/m³. */
const BREAKUP = 2.5;
const BREAKUP_GAIN = BREAKUP ** 0.75;
/** Dry snow and dry graupel, 1 g/m³. */
const SNOW = 5400;
const GRAUPEL = 34500;
/** Cloud ice, after Hogan et al. (2006): 0.137 g/m³ at 0 dBZ. */
const CLOUD_ICE = 22;
/** What a wet skin adds to low-density ice: 1 / 0.224. */
const WET_SKIN = 4.46;
/** Hail of 1 g/m³ with stones up to D mm: A·D³ / (1 + D³ / B), dry and wet. */
const HAIL_DRY = 83;
const HAIL_DRY_LEVEL = 65000;
const HAIL_WET = 363;
const HAIL_WET_LEVEL = 49000;
/** Smallest stone that counts as hail, mm. */
const HAIL_MIN = 5;
/**
 * Hail falls hold a g/m³ or so of large stones (Cheng & English 1983). The more
 * water there is beyond this, the more of it is hail of `HAIL_SMALL` mm at most.
 */
const HAIL_LARGE_SHARE = 2;
const HAIL_SMALL = 10;
/** Ice is fully wet this far above 0 °C. */
const MELT_SPAN = 1.5;

/** x^1.75 without a call to pow. */
function power(x: number): number {
  const r = Math.sqrt(x);
  return x * r * Math.sqrt(r);
}

/** Echo of rain, mm⁶/m³, from its water in g/m³. */
export function rainZ(water: number): number {
  return RAIN * (water < BREAKUP ? power(water) : BREAKUP_GAIN * water);
}

/** Echo of 1 g/m³ of hail with stones up to `d` mm. */
function hailPerGram(d: number, wet: number): number {
  const d3 = d * d * d;
  const dry = (HAIL_DRY * d3) / (1 + d3 / HAIL_DRY_LEVEL);
  const melting = (HAIL_WET * d3) / (1 + d3 / HAIL_WET_LEVEL);
  return dry + (melting - dry) * wet;
}

/** Echo of hail, mm⁶/m³. `mm` is the largest stone, `wet` 0 for dry to 1 for melting stones. */
export function hailZ(water: number, mm: number, wet: number): number {
  const d = Math.max(HAIL_MIN, mm);
  const large = water / (1 + water / HAIL_LARGE_SHARE);
  return large * hailPerGram(d, wet) + (water - large) * hailPerGram(Math.min(d, HAIL_SMALL), wet);
}

export function zToDbz(z: number): number {
  return z > 1e-3 ? 10 * Math.log10(z) : NO_ECHO;
}

/** Echo of one cell, mm⁶/m³. `hailMm` is the largest stone in its column. */
export function cellZ(f: SimFields, id: number, k: number, hailMm: number): number {
  const qr = f.qr[id];
  const qi = f.qi[id];
  const qs = f.qs[id];
  const qg = f.qg[id];
  const qh = f.qh[id];
  if (!(qr > 1e-8 || qi > 1e-8 || qs > 1e-8 || qg > 1e-8 || qh > 1e-8)) return 0;
  const grams = 1000 * f.rho0[k];
  const tc = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
  const wet = Math.min(1, Math.max(0, tc / MELT_SPAN));
  let z = 0;
  if (qr > 0) z += rainZ(grams * qr);
  if (qi > 0) z += CLOUD_ICE * power(grams * qi);
  const soft = (qs > 0 ? SNOW * power(grams * qs) : 0) + (qg > 0 ? GRAUPEL * power(grams * qg) : 0);
  z += soft * (1 + (WET_SKIN - 1) * wet);
  if (qh > 0) z += hailZ(grams * qh, hailMm, wet);
  return z;
}

export function cellDbz(f: SimFields, id: number, k: number, hailMm: number): number {
  return zToDbz(cellZ(f, id, k, hailMm));
}

/**
 * Largest stone (mm) the radar finds in every column: that of the column itself
 * or of the ones beside it, because a hail shaft leans on its way down.
 */
export function radarHail(grid: Grid3D, f: SimFields): Float32Array {
  const { nx, ny } = grid;
  const own = largestHail(grid, f, updraftHelicity(grid, f));
  const out = own.slice();
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const mm = own[i + nx * j];
      if (!(mm > 0)) continue;
      for (let b = Math.max(0, j - 1); b <= Math.min(ny - 1, j + 1); b++) {
        for (let a = Math.max(0, i - 1); a <= Math.min(nx - 1, i + 1); a++) {
          const o = a + nx * b;
          if (mm > out[o]) out[o] = mm;
        }
      }
    }
  }
  return out;
}

const ECHO_TOP_DBZ = 18;

/** Height (m) where the echo of a column last drops below 18 dBZ, between levels. 0 without one. */
export function echoTopHeight(grid: Grid3D, f: SimFields, c: number, hailMm: number): number {
  const { nx, ny, nz } = grid;
  const nxny = nx * ny;
  let above = NO_ECHO;
  for (let k = nz - 1; k >= 0; k--) {
    const dbz = cellDbz(f, c + k * nxny, k, hailMm);
    if (dbz >= ECHO_TOP_DBZ) {
      const part = k < nz - 1 ? (dbz - ECHO_TOP_DBZ) / (dbz - above) : 0;
      return grid.lv.heightAt(k + part);
    }
    above = dbz;
  }
  return 0;
}

/** Echoes past 56 dBZ are hail, not water, so a radar counts them as 56 dBZ. */
const VIL_CAP = 10 ** 5.6;

/** Vertically integrated liquid (kg/m²) the way a radar works it out from its echoes (Greene & Clark 1972). */
export function columnVil(grid: Grid3D, f: SimFields, c: number, hailMm: number): number {
  const nxny = grid.nx * grid.ny;
  let vil = 0;
  const i = c % grid.nx;
  // What is inside a hill repeats the air above it and would count twice.
  for (let k = columnBaseK(grid.nx, i, (c - i) / grid.nx); k < grid.nz; k++) {
    const z = cellZ(f, c + k * nxny, k, hailMm);
    if (z > 1) vil += 3.44e-6 * Math.pow(Math.min(z, VIL_CAP), 4 / 7) * grid.lv.h[k];
  }
  return vil;
}

const wgsl = (x: number): string => (Number.isInteger(x) ? x.toFixed(1) : String(x));

/** `echoOf` gives mm⁶/m³ from mixing ratios (kg/kg), density (kg/m³), °C and the largest stone (mm). */
export const reflectivityWgsl = /* wgsl */ `
fn power175(x: f32) -> f32 {
  let r = sqrt(max(x, 0.0));
  return max(x, 0.0) * r * sqrt(r);
}
fn hailPerGram(d: f32, wet: f32) -> f32 {
  let d3 = d * d * d;
  let dry = ${wgsl(HAIL_DRY)} * d3 / (1.0 + d3 / ${wgsl(HAIL_DRY_LEVEL)});
  let melting = ${wgsl(HAIL_WET)} * d3 / (1.0 + d3 / ${wgsl(HAIL_WET_LEVEL)});
  return mix(dry, melting, wet);
}
fn echoOf(qr: f32, qi: f32, qs: f32, qg: f32, qh: f32, rho: f32, tc: f32, mm: f32) -> f32 {
  let grams = 1000.0 * rho;
  let wet = clamp(tc / ${wgsl(MELT_SPAN)}, 0.0, 1.0);
  let water = grams * max(qr, 0.0);
  let rain = ${wgsl(RAIN)} * select(${wgsl(BREAKUP_GAIN)} * water, power175(water), water < ${wgsl(BREAKUP)});
  let ice = ${wgsl(CLOUD_ICE)} * power175(grams * qi);
  let soft = ${wgsl(SNOW)} * power175(grams * qs) + ${wgsl(GRAUPEL)} * power175(grams * qg);
  let d = max(${wgsl(HAIL_MIN)}, mm);
  let stones = grams * max(qh, 0.0);
  let large = stones / (1.0 + stones / ${wgsl(HAIL_LARGE_SHARE)});
  let hail = large * hailPerGram(d, wet) + (stones - large) * hailPerGram(min(d, ${wgsl(HAIL_SMALL)}), wet);
  return rain + ice + soft * (1.0 + ${wgsl(WET_SKIN - 1)} * wet) + hail;
}
`;
