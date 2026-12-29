/**
 * Lifting and sinking air parcels for the maps: CAPE, CIN, LFC, EL, lifted
 * index and downdraft CAPE. Buoyancy uses virtual temperature, so moist air
 * counts as the lighter air it is (Doswell & Rasmussen 1994).
 */
import { CP, G, LV, P0, RD, RV, condensedTemp, dewpointFromE, esatFast } from "./thermo";

export interface Lift {
  cape: number;
  /** Positive number. 0 when the parcel has no free convection to reach. */
  cin: number;
  /** CAPE below 3 km. */
  cape03: number;
  /** Heights above the ground, m. LFC and EL are 0 without free convection. */
  lcl: number;
  lfc: number;
  el: number;
  /** Air at 500 hPa minus the parcel lifted there, K. */
  index500: number;
}

const KAPPA = RD / CP;

/** Bolton (1980). `T` in K, `p` in Pa, `qv` in kg/kg. */
export function thetaE(T: number, p: number, qv: number): number {
  const r = Math.max(1e-6, qv);
  const td = Math.min(T, dewpointFromE(Math.max(1, (r * p) / (0.622 + r))) + 273.15);
  const tl = 1 / (1 / Math.max(1, td - 56) + Math.log(T / td) / 800) + 56;
  const grams = r * 1000;
  return (
    T *
    Math.pow(P0 / p, 0.2854 * (1 - 0.28e-3 * grams)) *
    Math.exp((3.376 / tl - 0.00254) * grams * (1 + 0.81e-3 * grams))
  );
}

/** Saturation mixing ratio from the table, kg/kg. */
function saturation(T: number, p: number): number {
  const es = esatFast(T);
  return (0.622 * es) / Math.max(p - es, 1);
}

/** Cooling per metre of ascent of air at `T` that holds `rs` of vapour when saturated. */
function moistLapse(T: number, rs: number): number {
  const num = G * (1 + (LV * rs) / (RD * T));
  return num / (CP + (LV * LV * rs) / (RV * T * T));
}

const virtual = (T: number, qv: number): number => T * (1 + 0.608 * qv);

/** Temperature that air reaches when water evaporates into it until it is saturated, K. */
export function wetBulbK(T: number, p: number, qv: number): number {
  let tw = T;
  for (let n = 0; n < 6; n++) {
    const qs = saturation(tw, p);
    const slope = (LV * qs) / (RV * tw * tw);
    tw -= (tw - T + (LV / CP) * (qs - qv)) / (1 + (LV / CP) * slope);
  }
  return Math.min(T, tw);
}

/**
 * Lift a parcel of temperature `t0` and vapour `qv0` from level `start` of a
 * column (`z` in m, `p` in Pa, `T` in K, `qv` in kg/kg, lowest level first).
 * The layer with most CAPE sets the LFC and the EL; inhibition is all the
 * negative area on the way to that LFC.
 */
export function liftParcel(
  z: ArrayLike<number>,
  p: ArrayLike<number>,
  T: ArrayLike<number>,
  qv: ArrayLike<number>,
  n: number,
  start: number,
  t0: number,
  qv0: number,
): Lift {
  const out: Lift = { cape: 0, cin: 0, cape03: 0, lcl: 0, lfc: 0, el: 0, index500: 0 };
  if (n < 2 || start >= n - 1) return out;
  const ground = z[0] - 0.5 * (z[1] - z[0]);
  const td = dewpointFromE(Math.max(1, (qv0 * p[start]) / (0.622 + qv0))) + 273.15;
  const lcl = z[start] + 125 * Math.max(0, t0 - td);
  out.lcl = lcl - ground;

  // Vapour beyond saturation condenses before the parcel leaves, and warms it.
  let tp = lcl > z[start] ? t0 : condensedTemp(t0, qv0, p[start]);
  let bPrev = G * (virtual(tp, lcl > z[start] ? qv0 : Math.min(qv0, saturation(tp, p[start]))) / virtual(T[start], qv[start]) - 1);
  let cin = 0;
  let run = 0;
  let runBase = 0;
  let best = 0;
  const close = (top: number): void => {
    if (run > best) {
      best = run;
      out.lfc = runBase - ground;
      out.el = top - ground;
      out.cin = cin;
    }
    run = 0;
  };
  const area = (za: number, zb: number, a: number, b: number): void => {
    const s = 0.5 * (a + b) * (zb - za);
    if (s <= 0) {
      if (run > 0) close(za);
      cin -= s;
      return;
    }
    // Lift below the cloud base is not free convection.
    if (zb <= lcl) return;
    if (run === 0) runBase = Math.max(za, lcl);
    run += s;
    out.cape += s;
    const low = ground + 3000;
    if (za < low) out.cape03 += s * Math.min(1, (low - za) / (zb - za));
  };

  let lapsePrev = 0;
  let reached500 = p[start] <= 50000;
  for (let k = start + 1; k < n; k++) {
    const za = z[k - 1];
    const zb = z[k];
    const tPrev = tp;
    const pMid = 0.5 * (p[k - 1] + p[k]);
    const dry = Math.max(0, Math.min(zb, lcl) - za);
    tp -= (G / CP) * dry;
    const wet = zb - za - dry;
    if (wet > 0) {
      // The first level in cloud takes two steps; above it the cooling follows on from the levels below.
      const here = moistLapse(tp, saturation(tp, dry > 0 ? pMid : p[k - 1]));
      const middle = lapsePrev > 0 ? 1.5 * here - 0.5 * lapsePrev : moistLapse(tp - 0.5 * wet * here, saturation(tp - 0.5 * wet * here, pMid));
      tp -= wet * middle;
      lapsePrev = here;
    }
    const qp = zb < lcl ? qv0 : Math.min(qv0, saturation(tp, p[k]));
    const b = G * (virtual(tp, qp) / virtual(T[k], qv[k]) - 1);
    if (bPrev * b < 0) {
      const mid = za + ((zb - za) * bPrev) / (bPrev - b);
      area(za, mid, bPrev, 0);
      area(mid, zb, 0, b);
    } else {
      area(za, zb, bPrev, b);
    }
    bPrev = b;
    if (!reached500 && p[k] <= 50000) {
      const s = Math.log(p[k - 1] / 50000) / Math.log(p[k - 1] / p[k]);
      out.index500 = T[k - 1] + (T[k] - T[k - 1]) * s - (tPrev + (tp - tPrev) * s);
      reached500 = true;
    }
    // Well into the stratosphere the parcel never catches up again.
    if (p[k] < 30000 && b < -0.5) break;
  }
  if (run > 0) close(z[n - 1]);
  if (best === 0) out.cin = 0;
  return out;
}

/** Mean air of the lowest 100 hPa, brought down to the ground. */
export function mixedParcel(p: ArrayLike<number>, T: ArrayLike<number>, qv: ArrayLike<number>, n: number): { t: number; qv: number } {
  let theta = 0;
  let q = 0;
  let count = 0;
  for (let k = 0; k < n && (k === 0 || p[k] >= p[0] - 10000); k++) {
    theta += T[k] * Math.pow(P0 / p[k], KAPPA);
    q += qv[k];
    count++;
  }
  return { t: (theta / count) * Math.pow(p[0] / P0, KAPPA), qv: q / count };
}

/** Level of the highest θe in the lowest 300 hPa. */
export function mostUnstableLevel(p: ArrayLike<number>, T: ArrayLike<number>, qv: ArrayLike<number>, n: number): number {
  let best = 0;
  let most = -Infinity;
  for (let k = 0; k < n && p[k] >= p[0] - 30000; k++) {
    const te = thetaE(T[k], p[k], qv[k]);
    if (te > most) {
      most = te;
      best = k;
    }
  }
  return best;
}

/**
 * Downdraft CAPE, J/kg: the air with the lowest θe in the lowest 400 hPa is
 * cooled to its wet bulb by rain and sinks to the ground, staying saturated.
 */
export function downdraftCape(z: ArrayLike<number>, p: ArrayLike<number>, T: ArrayLike<number>, qv: ArrayLike<number>, n: number): number {
  let start = 0;
  let least = Infinity;
  for (let k = 0; k < n && p[k] >= p[0] - 40000; k++) {
    const te = thetaE(T[k], p[k], qv[k]);
    if (te < least) {
      least = te;
      start = k;
    }
  }
  let tp = wetBulbK(T[start], p[start], qv[start]);
  const sink = (k: number): number => G * (1 - virtual(tp, saturation(tp, p[k])) / virtual(T[k], qv[k]));
  let prev = sink(start);
  let total = 0;
  for (let k = start - 1; k >= 0; k--) {
    const dz = z[k + 1] - z[k];
    const half = tp + 0.5 * dz * moistLapse(tp, saturation(tp, p[k + 1]));
    tp += dz * moistLapse(half, saturation(half, 0.5 * (p[k] + p[k + 1])));
    const b = sink(k);
    total += 0.5 * (prev + b) * dz;
    prev = b;
  }
  return Math.max(0, total);
}
