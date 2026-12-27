import { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { getAdvanced } from "./AdvancedSettings";
import { exnerFromP, qsat } from "./thermo";

/**
 * Soft restore toward the init sounding without killing initiation.
 * Near-surface warm anomalies (daytime heating / bubbles) are never cooled
 * back — that was erasing CAPE before towers could form. qv is only
 * remoistened when clearly dry.
 */
export function restoreProfile(g: Grid3D, f: SimFields, dt: number): void {
  if (dt <= 0) return;
  const { nx, ny, nz, dz } = g;
  const tauH = Math.max(2, getAdvanced().profileNudgeTau);
  const tau = tauH * 3600;
  const base = 1 - Math.exp(-dt / tau);
  if (base < 1e-8) return;

  for (let k = 0; k < nz; k++) {
    const z = (k + 0.5) * dz;
    const zFrac = (k + 0.5) / nz;
    // Stronger aloft; very weak in the BL so diurnal heating can build.
    let rate = base * (0.35 + 1.1 * zFrac * zFrac);
    if (z < 2500) rate *= 0.2;
    if (rate < 1e-9) continue;
    const th0 = f.theta0[k];
    const qv0 = f.qv0[k];
    const p = f.p0[k];
    const exner = exnerFromP(p);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = g.idx(i, j, k);
        const hydro =
          f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
        if (hydro > 1e-5) continue;
        const wAbs = Math.abs(f.w[g.wIdx(i, j, k)]);
        if (wAbs > 1) continue;

        const dTh = th0 - f.theta[id];
        if (z < 3000) {
          // BL: only recover cold pools; leave heated / bubble air alone.
          if (dTh > 0.15) f.theta[id] += dTh * rate;
        } else if (Math.abs(dTh) > 0.1) {
          f.theta[id] += dTh * rate;
        }

        // Remoisten only dry, unsaturated air — never push RH toward 100%.
        if (f.qv[id] < qv0 * 0.85) {
          const qsLoc = Math.max(1e-6, qsat(f.theta[id] * exner, p));
          if (f.qv[id] < 0.75 * qsLoc) {
            const target = Math.min(qv0, 0.8 * qsLoc);
            f.qv[id] += (target - f.qv[id]) * rate;
          }
        }
        if (f.qv[id] < 0) f.qv[id] = 0;
      }
    }
  }
}
