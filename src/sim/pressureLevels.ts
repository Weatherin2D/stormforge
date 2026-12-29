import type { SimFields } from "./InitFromSounding";

/** The two model levels around a pressure, and the share of the upper one. */
export interface Between {
  k: number;
  up: number;
}

/**
 * Where a pressure lies between the model levels. Model levels are a few hundred
 * metres apart, so the nearest one can be 1 to 2 °C off the asked level.
 */
export function betweenLevels(f: SimFields, pPa: number): Between {
  const top = f.p0.length - 1;
  let k = 0;
  while (k < top - 1 && f.p0[k + 1] > pPa) k++;
  const span = Math.log(f.p0[k] / f.p0[k + 1]);
  const up = span > 0 ? Math.log(f.p0[k] / pPa) / span : 0;
  return { k, up: Math.min(1, Math.max(0, up)) };
}

/** A quantity at that place, straight in the logarithm of pressure. */
export function mixLevels(at: Between, value: (k: number) => number): number {
  if (at.up <= 0) return value(at.k);
  if (at.up >= 1) return value(at.k + 1);
  return value(at.k) * (1 - at.up) + value(at.k + 1) * at.up;
}
