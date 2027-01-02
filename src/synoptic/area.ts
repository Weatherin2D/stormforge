/** What the storm simulation needs of the synoptic model: a sounding, and the air over its area. */
import { FIELDS, type LargeScaleFrame } from "../sim/largeScale";
import { dewpointFromE, exnerFromP, qsat, type SoundingLevel } from "../sim/thermo";
import type { Levels } from "../sim/levels";
import { CHANNEL_LAT, type ChannelModel, type ModelColumn } from "./ChannelModel";

export interface Area {
  /** Middle of the area, degrees. */
  lon: number;
  lat: number;
  /** Size, m. */
  xExtent: number;
  yExtent: number;
}

/** Largest distance between two columns of the lattice, m. Finer grids send two for each of their cells. */
const SPACING = 37_500;

/** Columns along each side of the area. An odd number, so that one stands in the middle. */
export function columnsAcross(area: Area, m?: ChannelModel): number {
  const apart = Math.min(SPACING, m ? (m.dLat * 111_195) / 2 : SPACING);
  return Math.min(41, Math.max(5, Math.ceil(Math.max(area.xExtent, area.yExtent) / apart) + 1)) | 1;
}

/** Latitudes the area can lie at: off the walls of the model, and where the Earth turns the wind enough. */
export const PLACE_LAT = [CHANNEL_LAT[0] + 8, CHANNEL_LAT[1] - 12] as const;
/** Larger areas hold whole highs and lows, m. */
export const LARGEST_AREA = 2_000_000;

/** Why the model cannot surround a run, or nothing. */
export function worldObstacle(wrapped: boolean, xKm: number, yKm: number): string {
  if (wrapped) return "The edges of this run wrap around, so no outside air comes in. Turn off Wrap edges to use the synoptic model.";
  if (Math.max(xKm, yKm) * 1000 > LARGEST_AREA) {
    return `Areas over ${(LARGEST_AREA / 1000).toLocaleString("en")} km hold whole highs and lows themselves. Choose a smaller area to use the synoptic model.`;
  }
  return "";
}

export function clampLat(lat: number, south: boolean): number {
  const a = Math.min(PLACE_LAT[1], Math.max(PLACE_LAT[0], Math.abs(lat)));
  return south ? -a : a;
}

export function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Potential temperature at height z. Above the top layer the air keeps its temperature, as the stratosphere does. */
function thetaAt(c: ModelColumn, z: number): number {
  const top = c.z.length - 1;
  const over = z - c.z[top];
  return atHeight(c, c.theta, z) * (over > 0 ? Math.exp((9.81 * over) / (1004 * c.theta[top] * exnerFromP(c.p[top]))) : 1);
}

/** Value at height z, straight between layers, and level below the lowest one. */
function atHeight(c: ModelColumn, a: Float64Array, z: number): number {
  const top = c.z.length - 1;
  if (z <= c.z[0]) return a[0];
  let k = 0;
  while (k < top - 1 && c.z[k + 1] < z) k++;
  return a[k] + (a[k + 1] - a[k]) * Math.min(1, (z - c.z[k]) / (c.z[k + 1] - c.z[k]));
}

/** Rows of the model that `areaFrame` reads. */
export function areaRows(m: ChannelModel, area: Area): [number, number] {
  const half = area.yExtent / 2 / 111_195;
  return m.rowsFor(area.lat - half, area.lat + half);
}

/** The air over the area now, at the levels of the storm simulation. */
export function areaFrame(m: ChannelModel, area: Area, lv: Levels, time: number): LargeScaleFrame {
  const { nz } = lv;
  const n = columnsAcross(area, m);
  const data = new Float32Array(FIELDS * nz * n * n);
  m.prepareColumns(areaRows(m, area));
  const perLat = 111_195;
  for (let j = 0; j < n; j++) {
    const lat = area.lat + ((j / (n - 1) - 0.5) * area.yExtent) / perLat;
    for (let i = 0; i < n; i++) {
      const lon = area.lon + ((i / (n - 1) - 0.5) * area.xExtent) / (perLat * Math.cos((area.lat * Math.PI) / 180));
      const c = m.column(lon, lat);
      const fields = [c.theta, c.q, c.u, c.v, c.ug, c.vg, c.cloud, c.fall];
      for (let k = 0; k < nz; k++) {
        const z = lv.zc[k];
        for (let f = 0; f < FIELDS; f++) data[(f * nz + k) * n * n + j * n + i] = f === 0 ? thetaAt(c, z) : atHeight(c, fields[f], z);
      }
    }
  }
  return { time, n, nz, data };
}

/** Sounding over a place, from the ground to at least zTop. Call it on a model that stands still. */
export function soundingAt(m: ChannelModel, lon: number, lat: number, zTop: number): SoundingLevel[] {
  m.prepareColumns(m.rowsFor(lat, lat));
  const c = m.column(lon, lat);
  const out: SoundingLevel[] = [];
  const steps = 40;
  const G_R = 9.81 / 287.05;
  let p = c.ps;
  let tBelow = 0;
  for (let i = 0; i <= steps; i++) {
    const z = (i / steps) * zTop;
    const theta = thetaAt(c, z);
    // Pressure from the level below through the mean temperature between; two rounds settle it.
    let T = theta * exnerFromP(p);
    let here = p;
    if (i > 0) {
      for (let r = 0; r < 2; r++) {
        here = p * Math.exp((-G_R * (zTop / steps)) / ((T + tBelow) / 2));
        T = theta * exnerFromP(here);
      }
    }
    p = here;
    tBelow = T;
    const q = Math.min(atHeight(c, c.q, z), 0.98 * qsat(T, p));
    const e = (Math.max(1e-7, q) * p) / (0.622 + q);
    // The ground slows the wind of the lowest layer.
    const calm = z < 10 ? 0.7 : 1;
    out.push({
      z, p, T, Td: Math.min(T, dewpointFromE(e) + 273.15),
      u: calm * atHeight(c, c.u, z), v: calm * atHeight(c, c.v, z),
    });
  }
  return out;
}
