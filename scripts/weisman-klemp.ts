import type { SoundingLevel } from "../src/sim/thermo";

/**
 * Weisman–Klemp (1982) analytic sounding: CAPE near 2200 J/kg, 14 g/kg of
 * moisture, 25 m/s of shear over the lowest few km. `carry` is
 * the storm motion taken out of the wind: 14 keeps the storm on the map, 0 lets
 * it cross. `air` sets the ground temperature (K) and the most vapour (kg/kg).
 */
export function weismanKlemp(zTop: number, carry = 14, n = 81, air = { ground: 300, vapour: 0.014 }): SoundingLevel[] {
  const G = 9.81, CP = 1004, RD = 287, ZT = 12000;
  const levels: SoundingLevel[] = [];
  let ex = 1;
  let thPrev = air.ground;
  for (let i = 0; i < n; i++) {
    const z = (i / (n - 1)) * zTop;
    const s = z / ZT;
    const th = z <= ZT ? air.ground + 43 * s ** 1.25 : (air.ground + 43) * Math.exp((G * (z - ZT)) / (CP * 213));
    if (i) ex -= (G * zTop) / (n - 1) / (CP * 0.5 * (th + thPrev));
    thPrev = th;
    const p = 1e5 * ex ** (CP / RD);
    const T = th * ex;
    const rh = z <= ZT ? 1 - 0.75 * s ** 1.25 : 0.25;
    const es = 611.2 * Math.exp((17.67 * (T - 273.15)) / (T - 29.65));
    const qv = Math.min(air.vapour, (rh * 0.622 * es) / (p - es));
    const e = (qv * p) / (0.622 + qv);
    const l = Math.log(e / 611.2);
    levels.push({ z, p, T, Td: 273.15 + (243.5 * l) / (17.67 - l), u: 25 * Math.tanh(z / 3000) - carry, v: 0 });
  }
  return levels;
}
