/** Land, sea and the climate of the surface, for the synoptic model and its map. */
import { COAST_RINGS } from "./coastData";

/** Closed coastlines as lon, lat, lon, lat, … in degrees. */
export function coastRings(): Float32Array[] {
  return COAST_RINGS.split(";").map((ring) => {
    const steps = ring.split(" ");
    const out = new Float32Array(steps.length);
    let x = 0;
    let y = 0;
    for (let i = 0; i < steps.length; i += 2) {
      x += Number(steps[i]);
      y += Number(steps[i + 1]);
      out[i] = x / 10;
      out[i + 1] = y / 10;
    }
    return out;
  });
}

/** The ring without jumps at the date line. Antarctica goes round the pole and stays as it is. */
function unrolled(r: Float32Array): Float32Array {
  const out = r.slice();
  for (let i = 2; i < r.length; i += 2) out[i] = out[i - 2] + (((r[i] - r[i - 2] + 540) % 360) + 360) % 360 - 180;
  return Math.abs(out[r.length - 2] - out[0]) > 180 ? r : out;
}

/** Share of land in each cell of a grid, 0–1, from `lon0` eastward. South row first. */
export function landShare(nx: number, ny: number, lat0: number, dLat: number, lon0 = -180, dLon = 360 / nx): Float32Array {
  const SUB = 4;
  const rings = coastRings().map(unrolled);
  const share = new Float32Array(nx * ny);
  const crossings: number[] = [];
  for (let j = 0; j < ny; j++) {
    for (let sj = 0; sj < SUB; sj++) {
      const lat = lat0 + (j + (sj + 0.5) / SUB) * dLat;
      crossings.length = 0;
      for (const r of rings) {
        let ax = r[r.length - 2];
        let ay = r[r.length - 1];
        for (let i = 0; i < r.length; i += 2) {
          const bx = r[i];
          const by = r[i + 1];
          if (ay > lat !== by > lat) {
            // Land across the date line shows on both sides of the map.
            const x = ax + ((lat - ay) / (by - ay)) * (bx - ax);
            crossings.push(x - 360, x, x + 360);
          }
          ax = bx;
          ay = by;
        }
      }
      crossings.sort((a, b) => a - b);
      let c = 0;
      for (let s = 0; s < nx * SUB; s++) {
        const lon = lon0 + ((s + 0.5) / SUB) * dLon;
        while (c < crossings.length && crossings[c] < lon) c++;
        if (c & 1) share[Math.floor(s / SUB) + j * nx] += 1 / (SUB * SUB);
      }
    }
  }
  return share;
}

/** Mean over the year and half the summer–winter difference, °C, every 10° of latitude from the equator. */
const SEA_MEAN = [27.5, 27, 24.5, 20, 13.5, 6.5, 1.5, -1, -1.8, -1.8];
const SEA_SWING = [0.3, 1, 2, 3.3, 3.5, 2.5, 1.5, 0.6, 0, 0];
const LAND_MEAN = [26, 27, 25, 19, 11, 2, -6, -14, -20, -25];
const LAND_SWING = [0.5, 2, 5, 9, 12.5, 15.5, 17.5, 17, 15, 15];

function table(t: number[], absLat: number): number {
  const x = Math.min(t.length - 1.001, Math.max(0, absLat / 10));
  const i = Math.floor(x);
  return t[i] + (t[i + 1] - t[i]) * (x - i);
}

/** Position in the year that is 1 in high summer and −1 in deep winter, `lag` months after midsummer's day. */
function season(month: number, south: boolean, lag: number): number {
  return Math.cos(((month - (south ? 12.5 : 6.5) - lag) / 12) * 2 * Math.PI);
}

/** Temperature of the sea surface, K. */
export function seaTempK(lat: number, month: number): number {
  const a = Math.abs(lat);
  return 273.15 + table(SEA_MEAN, a) + table(SEA_SWING, a) * season(month, lat < 0, 2);
}

/** Mean temperature of the ground through the day, K, far from the sea. */
export function landTempK(lat: number, month: number): number {
  const a = Math.abs(lat);
  return 273.15 + table(LAND_MEAN, a) + table(LAND_SWING, a) * season(month, lat < 0, 0.9);
}

/** Warming of bare land by the sun straight overhead, K, and how long the ground takes to follow the sun, hours. */
const SUN_HEAT = 30;
const GROUND_LAG = 1.8;

/**
 * Swing of the temperature of the ground through the day, K, as two waves: cosine and sine of the angle of the sun
 * from noon, then of twice that angle. They are the first waves of the height of the sun above the
 * horizon, smoothed by the ground. Long summer days swing widely, and polar winter not at all.
 */
export function daySwing(lat: number, month: number): [number, number, number, number] {
  const phi = (lat * Math.PI) / 180;
  const sun = ((23.45 * Math.PI) / 180) * Math.cos(((month - 6.2) / 12) * 2 * Math.PI);
  const a = Math.sin(phi) * Math.sin(sun);
  const b = Math.cos(phi) * Math.cos(sun);
  const half = Math.acos(Math.min(1, Math.max(-1, -a / b)));
  const first = (2 / Math.PI) * (a * Math.sin(half) + b * (half / 2 + Math.sin(2 * half) / 4));
  const second = (2 / Math.PI) * ((a * Math.sin(2 * half)) / 2 + b * (Math.sin(half) / 2 + Math.sin(3 * half) / 6));
  const wave = (size: number, n: number): [number, number] => {
    const x = (n * 2 * Math.PI * GROUND_LAG) / 24;
    return [(SUN_HEAT * size) / (1 + x * x), (SUN_HEAT * size * x) / (1 + x * x)];
  };
  return [...wave(first, 1), ...wave(second, 2)];
}

/** Months as the reader knows them. */
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
