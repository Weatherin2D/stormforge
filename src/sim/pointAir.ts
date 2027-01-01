/** The air at one point of the 3D view, for the conditions readout. */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { hillShift, soundingAt } from "./nearSurface";
import { G, TFromTheta, dewpointFromE, esat, exnerFromP, qsat } from "./thermo";

export interface AirRequest {
  /** Place in the 3D area, 0..1 from the west and south. */
  xn: number;
  yn: number;
  /** Height over the ground, and of that ground over the bottom of the model, m. */
  agl: number;
  land: number;
}

export interface AirSample {
  /** Temperature and dewpoint, °C. */
  tC: number;
  tdC: number;
  /** Relative humidity over liquid water, %. */
  rh: number;
  /** Pressure at this height, not reduced to sea level, hPa. */
  hPa: number;
  /** Mean wind over the ground, m/s toward east and north. */
  u: number;
  v: number;
  /** Upward motion, m/s. */
  w: number;
}

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));

/**
 * Between the lowest layer and the ground the readings follow the 2 m temperature and 10 m wind of the
 * solver (nearSurface.ts), so they agree with the maps. `frame` is the speed of a map that travels with its storm.
 */
export function sampleAir(
  grid: Grid3D,
  f: SimFields,
  at: AirRequest,
  openK?: Uint16Array | null,
  frame: { u: number; v: number } = { u: 0, v: 0 },
  /** What the drawn highs and lows add to the pressure here, hPa. */
  patternHpa = 0,
): AirSample {
  const { nx, ny } = grid;
  const fi = clamp(at.xn * nx - 0.5, 0, nx - 1);
  const fj = clamp(at.yn * ny - 0.5, 0, ny - 1);
  const i0 = Math.floor(fi);
  const j0 = Math.floor(fj);
  const tx = fi - i0;
  const ty = fj - j0;
  const sum = { T: 0, qv: 0, p: 0, u: 0, v: 0, w: 0 };
  for (const [i, j, share] of [
    [i0, j0, (1 - tx) * (1 - ty)],
    [i0 + 1, j0, tx * (1 - ty)],
    [i0, j0 + 1, (1 - tx) * ty],
    [i0 + 1, j0 + 1, tx * ty],
  ]) {
    if (share <= 0) continue;
    const c = column(grid, f, i, j, at, openK, frame);
    sum.T += share * c.T;
    sum.qv += share * c.qv;
    sum.p += share * c.p;
    sum.u += share * c.u;
    sum.v += share * c.v;
    sum.w += share * c.w;
  }
  const e = Math.max(1, (sum.qv * sum.p) / (0.622 + sum.qv));
  return {
    tC: sum.T - 273.15,
    tdC: dewpointFromE(e),
    rh: (100 * e) / esat(sum.T),
    hPa: sum.p / 100 + patternHpa,
    u: sum.u,
    v: sum.v,
    w: sum.w,
  };
}

function column(
  grid: Grid3D, f: SimFields, i: number, j: number, at: AirRequest, openK: Uint16Array | null | undefined, frame: { u: number; v: number },
): { T: number; qv: number; p: number; u: number; v: number; w: number } {
  const { nx, ny, nz, lv } = grid;
  const s = i + j * nx;
  const base = openK ? Math.min(nz - 1, openK[s]) : 0;
  // The model's hills are steps. Near the ground heights count from the step, high up from the bottom.
  const step = lv.zf[base];
  const near = 1 - clamp(at.agl / 1000, 0, 1);
  const agl = Math.max(1, at.agl + (at.land - step) * (1 - near));
  const z = Math.min(lv.zc[nz - 1], step + agl);

  const level = clamp(lv.levelOf(z), base, nz - 1);
  const k = Math.min(nz - 1, Math.floor(level));
  const up = level - k;
  const k1 = Math.min(nz - 1, k + 1);
  const a = grid.idx(i, j, k);
  const b = grid.idx(i, j, k1);
  const mix = (x: number, y: number) => x + (y - x) * up;

  let th = mix(f.theta[a], f.theta[b]);
  let qv = Math.max(0, mix(f.qv[a], f.qv[b]));
  let u = mix(grid.uCenter(f.u, i, j, k), grid.uCenter(f.u, i, j, k1)) + frame.u;
  let v = mix(grid.vCenter(f.v, i, j, k), grid.vCenter(f.v, i, j, k1)) + frame.v;
  let w = mix(grid.wCenter(f.w, i, j, k), grid.wCenter(f.w, i, j, k1));
  // f.p is the pressure departure over density.
  const rho = mix(f.rho0[k], f.rho0[k1]);
  const dp = rho * mix(f.p[a], f.p[b]);

  const z1 = lv.zc[base];
  let p = Math.exp(mix(Math.log(f.p0[k]), Math.log(f.p0[k1])));
  if (z < z1) {
    const h1 = z1 - step;
    const h = z - step;
    p = f.p0[base] + f.rho0[base] * G * (z1 - z);
    const down = 1 - clamp(Math.log(h / 2) / Math.log(Math.max(2.1, h1) / 2), 0, 1);
    if (f.t2m) {
      const pLow = f.p0[base] + f.rho0[base] * G * (h1 - 2);
      const wasDry = qv <= qsat(TFromTheta(th, f.p0[base]), f.p0[base]);
      // The 2 m temperature is that of the painted ground, not of the step.
      const hill = hillShift(grid, f, base, openK ? step - at.land : 0);
      th += (f.t2m[s] / exnerFromP(pLow * hill.p) - hill.th - th) * down;
      // Air that cools to its dewpoint on a clear night leaves the rest of its moisture as dew.
      if (wasDry) qv = Math.min(qv, qsat(TFromTheta(th, p), p));
    }
    if (f.wind10 && h1 > 10) {
      const full = Math.hypot(u, v);
      const slow = full > 0.1 ? Math.min(1, f.wind10[s] / full) : 1;
      const share = 1 - clamp(Math.log(Math.max(h, 10) / 10) / Math.log(h1 / 10), 0, 1);
      const k10 = 1 + (slow - 1) * share;
      u *= k10;
      v *= k10;
    }
    w *= h / h1;
  }
  // Near the ground the heights counted from the step: back to the true height.
  const off = z - (at.land + at.agl);
  if (openK && off !== 0) {
    const [from, to] = [soundingAt(grid, f, z), soundingAt(grid, f, z - off)];
    th += to.th - from.th;
    qv = Math.max(0, qv + to.qv - from.qv);
    p *= to.p / from.p;
  }
  return { T: TFromTheta(th, p), qv, p: p + dp, u, v, w };
}

/** Australian apparent temperature (Steadman), °C: what the air feels like in the shade. */
export function feelsLike(tC: number, tdC: number, windMs: number): number {
  const e = 6.112 * Math.exp((17.67 * tdC) / (tdC + 243.5));
  return tC + 0.33 * e - 0.7 * windMs - 4;
}
