import { getAdvanced } from "./AdvancedSettings";

export interface RadiationOptions {
  enabled: boolean;
  /** Degrees north positive. */
  latitudeDeg: number;
  /** Calendar month 1–12. */
  month: number;
  /** Local solar hour [0, 24). */
  solarHour: number;
  /**
   * How many solar seconds advance per physics second: 24 h over the chosen
   * day length (`diurnalSpeedFor`). 1 is a true day. Land and the mixed layer
   * over it live on this clock, so a short day warms the air as much as a true
   * one. Sea, wind, and cloud keep to storm time.
   */
  diurnalSpeed: number;
}

export const DEFAULT_RADIATION: RadiationOptions = {
  enabled: true,
  // Sydney-area afternoon, 2 Nov 2026 ~15:00 AEST (local solar hour).
  latitudeDeg: -34,
  month: 11,
  solarHour: 15,
  diurnalSpeed: 1,
};

/** Day lengths on offer, in hours of storm time. 24 is a true day. */
export const DAY_LENGTHS = [1, 2, 3, 4, 6, 8, 12, 24];
export const DEFAULT_DAY_LENGTH = 2;

/** Place of the nearest offered day length, for the sliders. */
export function dayLengthIndex(hours: number | undefined): number {
  const h = hours && hours > 0 ? hours : DEFAULT_DAY_LENGTH;
  let best = 0;
  for (let i = 1; i < DAY_LENGTHS.length; i++) {
    if (Math.abs(DAY_LENGTHS[i] - h) < Math.abs(DAY_LENGTHS[best] - h)) best = i;
  }
  return best;
}

/** Solar seconds per storm second when a full day takes this many storm hours. */
export function diurnalSpeedFor(dayLengthH: number): number {
  return 24 / dayLengthH;
}

/** Solar hour at a storm time near one whose hour is known. */
export function solarHourAt(hour: number, elapsed: number, diurnalSpeed: number): number {
  return (((hour + (elapsed * diurnalSpeed) / 3600) % 24) + 24) % 24;
}

const DEG2RAD = Math.PI / 180;

const MID_MONTH_DAY = [15, 45, 74, 105, 135, 166, 196, 227, 258, 288, 319, 349];

/** Day of year at the middle of a month. */
export function dayOfYear(month: number): number {
  return MID_MONTH_DAY[Math.min(12, Math.max(1, Math.round(month))) - 1];
}

/** Mid-month solar declination (radians), Cooper approx. */
export function solarDeclination(month: number): number {
  return (
    23.45 *
    DEG2RAD *
    Math.sin(((284 + dayOfYear(month)) / 365) * 2 * Math.PI)
  );
}

/**
 * Unit sun direction in the sim world.
 * +X east, +Y up, −Z north. y < 0 means the sun is below the horizon.
 */
export function sunDirection(
  latDeg: number,
  month: number,
  hourLocal: number,
): { x: number; y: number; z: number } {
  const phi = latDeg * DEG2RAD;
  const delta = solarDeclination(month);
  const hour = ((hourLocal % 24) + 24) % 24;
  const h = (hour - 12) * 15 * DEG2RAD;
  const sinAlt = Math.max(
    -1,
    Math.min(
      1,
      Math.sin(phi) * Math.sin(delta) +
        Math.cos(phi) * Math.cos(delta) * Math.cos(h),
    ),
  );
  const cosAlt = Math.sqrt(Math.max(0, 1 - sinAlt * sinAlt));
  const denom = Math.max(0.08, cosAlt);
  const sinAz = (-Math.sin(h) * Math.cos(delta)) / denom;
  const cosAz =
    (Math.sin(delta) * Math.cos(phi) -
      Math.cos(delta) * Math.sin(phi) * Math.cos(h)) /
    denom;
  const east = cosAlt * sinAz;
  const north = cosAlt * cosAz;
  const len = Math.hypot(east, sinAlt, north) || 1;
  return { x: east / len, y: sinAlt / len, z: -north / len };
}

/** Cosine of solar zenith angle; negative means sun below horizon. */
export function cosZenith(
  latDeg: number,
  month: number,
  hourLocal: number,
): number {
  const phi = latDeg * DEG2RAD;
  const delta = solarDeclination(month);
  // Hour angle: 0 at solar noon, ±15° per hour
  const hour = ((hourLocal % 24) + 24) % 24;
  const h = (hour - 12) * 15 * DEG2RAD;
  return (
    Math.sin(phi) * Math.sin(delta) +
    Math.cos(phi) * Math.cos(delta) * Math.cos(h)
  );
}

/** Mean radius of the Earth, m. */
export const EARTH_RADIUS = 6.371e6;

/** Where the sun stands over the middle of the map: unit vector towards it, east, north and up. */
export interface SunVector {
  east: number;
  north: number;
  up: number;
}

export function sunOverCentre(rad: RadiationOptions): SunVector {
  const phi = rad.latitudeDeg * DEG2RAD;
  const delta = solarDeclination(rad.month);
  const h = (rad.solarHour - 12) * 15 * DEG2RAD;
  return {
    east: -Math.sin(h) * Math.cos(delta),
    north: Math.sin(delta) * Math.cos(phi) - Math.cos(delta) * Math.sin(phi) * Math.cos(h),
    up: Math.sin(phi) * Math.sin(delta) + Math.cos(phi) * Math.cos(delta) * Math.cos(h),
  };
}

/**
 * The sun as seen `x` m east and `y` m north of the middle of the map. The Earth is round, so on
 * a map thousands of km wide noon, dusk and winter happen side by side. Distance and direction
 * from the middle are true (an azimuthal equidistant map): the vertical there leans by distance / radius.
 */
export function sunAt(centre: SunVector, x: number, y: number, out: SunVector): SunVector {
  const r = Math.sqrt(x * x + y * y);
  if (r < 1) {
    out.east = centre.east;
    out.north = centre.north;
    out.up = centre.up;
    return out;
  }
  const c = Math.cos(r / EARTH_RADIUS);
  const s = Math.sin(r / EARTH_RADIUS);
  const { east, north, up } = centre;
  const px = x / r;
  const py = y / r;
  const outward = east * px + north * py;
  const turned = outward * c - up * s - outward;
  out.up = up * c + outward * s;
  out.east = east + turned * px;
  out.north = north + turned * py;
  return out;
}

/** The part of a grid that decides where its columns lie on the Earth. */
interface Placed {
  nx: number;
  ny: number;
  dx: number;
  dy: number;
  xExtent: number;
  yExtent: number;
  wrap: boolean;
}

/** Column positions in metres from the middle of the whole map. */
export interface ColumnPlace {
  x: Float32Array;
  y: Float32Array;
}

/**
 * Where each column of a grid lies. A nest passes its own middle. A map with joined edges
 * repeats for ever, so it has one sun: otherwise its edge would put night next to day.
 */
export function columnPlace(g: Placed, midX = 0, midY = 0): ColumnPlace {
  const n = g.nx * g.ny;
  const place = { x: new Float32Array(n), y: new Float32Array(n) };
  if (g.wrap) return place;
  for (let s = 0; s < n; s++) {
    const i = s % g.nx;
    place.x[s] = (i + 0.5) * g.dx - g.xExtent / 2 + midX;
    place.y[s] = ((s - i) / g.nx + 0.5) * g.dy - g.yExtent / 2 + midY;
  }
  return place;
}

/** Sine of the sun's height over each column, 0 at night. */
export function sunHeights(rad: RadiationOptions, place: ColumnPlace): (s: number) => number {
  const centre = sunOverCentre(rad);
  const at: SunVector = { east: 0, north: 0, up: 0 };
  return (s) => Math.max(0, sunAt(centre, place.x[s], place.y[s], at).up);
}

/** Per-run seed so heating mottling is not the same tattoo every launch. */
let landMaskSeed = (Math.random() * 1e9) | 0 || 1;

export function reseedLandMask(seed?: number): void {
  landMaskSeed = seed != null ? seed | 0 : (Math.random() * 1e9) | 0;
  if (!landMaskSeed) landMaskSeed = 1;
}

function hash2(i: number, j: number): number {
  let n =
    Math.imul(i, 374761393) +
    Math.imul(j, 668265263) +
    Math.imul(landMaskSeed, 2246822519);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise(x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const v00 = hash2(x0, y0);
  const v10 = hash2(x0 + 1, y0);
  const v01 = hash2(x0, y0 + 1);
  const v11 = hash2(x0 + 1, y0 + 1);
  const a = v00 + (v10 - v00) * sx;
  const b = v01 + (v11 - v01) * sx;
  return a + (b - a) * sy;
}

/**
 * Land/water heating weight per column.
 * Mild per-run mottling seeds discrete cumulus without a fixed domain tattoo.
 * Painted water and the optional marine SE corner still cool.
 */
export function buildLandMask(
  nx: number,
  ny: number,
  marine = true,
  water?: ArrayLike<number> | null,
): Float32Array {
  const mask = new Float32Array(nx * ny);
  const amp = Math.max(0, Math.min(0.25, getAdvanced().heatingNoiseAmp));
  const scale = Math.max(3, Math.round(Math.min(nx, ny) / 10));
  const xDen = Math.max(1, nx - 1);
  const yDen = Math.max(1, ny - 1);
  for (let j = 0; j < ny; j++) {
    const row = j * nx;
    const yn = j / yDen;
    const y = j / scale;
    for (let i = 0; i < nx; i++) {
      // Centered noise in ~[-amp, +amp]; mean stays near 1.
      const mottled =
        amp > 0 ? 1 + (valueNoise(i / scale, y) * 2 - 1) * amp : 1;
      const land = Math.max(0.75, Math.min(1.25, mottled));
      const painted = water && water.length === nx * ny ? water[row + i] : -1;
      if (painted >= 0) {
        const wet = painted > 1 ? 1 : painted;
        mask[row + i] = land * (1 - wet) + 0.08 * wet;
        continue;
      }
      if (!marine) {
        mask[row + i] = land;
        continue;
      }
      const xn = i / xDen;
      const sea =
        Math.min(1, Math.max(0, (xn - 0.7) / 0.1)) *
        Math.min(1, Math.max(0, (0.3 - yn) / 0.1));
      mask[row + i] = land * (1 - sea) + 0.08 * sea;
    }
  }
  return mask;
}

export function formatSolarClock(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  // Whole seconds since midnight (rounded once so 59.6 s doesn't read as 60).
  const total = Math.min(86399, Math.floor(h * 3600 + 1e-6));
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

export interface SolarStatus {
  cosZ: number;
  isDay: boolean;
  sunFrac: number;
  clock: string;
  label: string;
}

export function solarStatus(opts: RadiationOptions): SolarStatus {
  const cosZ = cosZenith(opts.latitudeDeg, opts.month, opts.solarHour);
  const sunFrac = Math.max(0, cosZ);
  const isDay = sunFrac > 0.02;
  return {
    cosZ,
    isDay,
    sunFrac,
    clock: formatSolarClock(opts.solarHour),
    label: isDay ? "day" : "night",
  };
}

/** Advance local solar hour from physics dt and diurnal speed. */
export function advanceSolarHour(
  hour: number,
  physicsDt: number,
  diurnalSpeed: number,
): number {
  return solarHourAt(hour, physicsDt, diurnalSpeed);
}
