import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import type { MapProductId } from "./mapProducts";
import { betweenLevels, mixLevels } from "./pressureLevels";
import { columnBaseK } from "./surface";

/** One surface wind sample at the first free cell above terrain. */
export interface SurfaceWindSample {
  i: number;
  j: number;
  u: number;
  v: number;
  /** Horizontal speed (m/s). */
  spd: number;
}

/**
 * Subsample cell-centered surface winds (C-grid at columnBaseK).
 * Targets ~24 samples along the longer horizontal axis, unless the caller
 * gives the spacing in cells.
 */
export function sampleSurfaceWinds(
  grid: Grid3D,
  fields: SimFields,
  targetPerAxis = 24,
  cellStride?: number,
): SurfaceWindSample[] {
  const { nx, ny, nz } = grid;
  const stride = Math.max(
    1,
    cellStride ?? Math.floor(Math.max(nx, ny) / Math.max(4, targetPerAxis)),
  );
  const out: SurfaceWindSample[] = [];
  const i0 = Math.floor(stride / 2);
  const j0 = Math.floor(stride / 2);
  for (let j = j0; j < ny; j += stride) {
    for (let i = i0; i < nx; i += stride) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const u = grid.uCenter(fields.u, i, j, k);
      const v = grid.vCenter(fields.v, i, j, k);
      out.push({ i, j, u, v, spd: Math.hypot(u, v) });
    }
  }
  return out;
}

/** Suggest arrow length scale from a set of samples (m/s → unit length). */
export function windSpeedScale(samples: SurfaceWindSample[]): number {
  let max = 1;
  for (const s of samples) {
    if (s.spd > max) max = s.spd;
  }
  return max;
}

/** Where the wind barbs of a map belong: at a pressure, a height, or the wind change up to a height. */
export type WindLevel = { pPa: number } | { above: number } | { shearTo: number };

const WIND_LEVELS: Partial<Record<MapProductId, WindLevel>> = {
  t925: { pPa: 92500 }, td925: { pPa: 92500 }, w925: { pPa: 92500 },
  t850: { pPa: 85000 }, td850: { pPa: 85000 }, w850: { pPa: 85000 },
  t700: { pPa: 70000 }, td700: { pPa: 70000 }, w700: { pPa: 70000 }, omega: { pPa: 70000 },
  t500: { pPa: 50000 }, td500: { pPa: 50000 }, w500: { pPa: 50000 },
  z500: { pPa: 50000 }, vortadv: { pPa: 50000 }, pv: { pPa: 50000 },
  w300: { pPa: 30000 }, w200: { pPa: 20000 },
  doppler: { above: 1500 }, w3k: { above: 3000 }, ulj: { above: 10000 },
  shear01: { shearTo: 1000 }, shear03: { shearTo: 3000 }, shear06: { shearTo: 6000 }, shear08: { shearTo: 8000 },
};

/** Null for maps that show the wind at the ground. */
export function windLevelOf(id: MapProductId): WindLevel | null {
  return WIND_LEVELS[id] ?? null;
}

/** Wind samples for a map of the air above the ground, spaced like the surface ones. */
export function sampleLevelWinds(
  grid: Grid3D,
  fields: SimFields,
  level: WindLevel,
  stride: number,
): SurfaceWindSample[] {
  const { nx, ny, nz, dz } = grid;
  const out: SurfaceWindSample[] = [];
  const step = Math.max(1, stride);
  const first = Math.floor(step / 2);
  const at = "pPa" in level ? betweenLevels(fields, level.pPa) : null;
  for (let j = first; j < ny; j += step) {
    for (let i = first; i < nx; i += step) {
      const k0 = Math.min(nz - 1, columnBaseK(nx, i, j));
      const u = (k: number) => grid.uCenter(fields.u, i, j, Math.max(k, k0));
      const v = (k: number) => grid.vCenter(fields.v, i, j, Math.max(k, k0));
      let east: number;
      let north: number;
      if (at) {
        if (k0 > at.k + Math.round(at.up)) continue;
        east = mixLevels(at, u);
        north = mixLevels(at, v);
      } else {
        const height = "above" in level ? level.above : "shearTo" in level ? level.shearTo : 0;
        const k = Math.min(nz - 1, k0 + Math.round(height / dz));
        const base = "shearTo" in level;
        east = u(k) - (base ? u(k0) : 0);
        north = v(k) - (base ? v(k0) : 0);
      }
      out.push({ i, j, u: east, v: north, spd: Math.hypot(east, north) });
    }
  }
  return out;
}
