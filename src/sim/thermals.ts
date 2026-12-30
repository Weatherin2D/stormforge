import { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";

/**
 * Thermals. Sunlit ground breaks into rising plumes that a 1 to 2 km grid cannot
 * carry, so the air would stay perfectly smooth and storms would start only
 * after it had crossed most of the map. Their temperature spread follows from
 * the heat flux H and mixed-layer depth zi (Deardorff 1970):
 *   w* = (g/θ · H/(ρ·cp) · zi)^(1/3),  θ* = H/(ρ·cp) / w*
 * Each patch of ground gets a new random value every pass. The random sum is
 * zero on average, so thermals add no heat.
 */
export const THERMAL_SPREAD = 1.5;
/** Wider cells average many plumes, so nothing is added there. */
export const THERMAL_MAX_DX = 4000;

/** Repeatable random value in [-1, 1). The GPU kernel uses the same one. */
export function thermalNoise(i: number, j: number, tick: number): number {
  let h =
    (Math.imul(i + 1, 73856093) ^ Math.imul(j + 1, 19349663) ^ Math.imul(tick + 1, 83492791)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h & 0xffff) / 32768 - 1;
}

/** Size of the kick (K) in one pass of dt seconds. */
export function thermalKick(sh: number, zi: number, rho: number, theta: number, dt: number): number {
  const flux = sh / (rho * 1004);
  if (!(flux > 0.005) || !(zi > 100)) return 0;
  const wStar = Math.cbrt((9.81 / theta) * flux * zi);
  return Math.min(0.5, THERMAL_SPREAD * (flux / wStar) * Math.sqrt(Math.min(1, (dt * wStar) / zi)));
}

export function stirThermals(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  sh: Float32Array,
  zi: Float32Array,
  tick: number,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy, lv } = grid;
  if (Math.min(dx, dy) > THERMAL_MAX_DX) return;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const k0 = openK ? Math.min(nz - 1, openK[s]) : 0;
      const id = s + k0 * nx * ny;
      const kick = thermalKick(sh[s], zi[s], f.rho0[k0], f.theta[id], dt);
      if (kick <= 0) continue;
      const d = kick * thermalNoise(i, j, tick);
      const top = Math.max(1, Math.round(lv.span(k0, 0.5 * zi[s])));
      for (let k = k0; k < Math.min(nz, k0 + top); k++) f.theta[s + k * nx * ny] += d;
    }
  }
}
