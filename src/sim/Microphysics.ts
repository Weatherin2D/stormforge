import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { LV, CP, esatFast, mixingRatio, saturatedEvapLimit } from "./thermo";
import { getAdvanced } from "./AdvancedSettings";
import { sediment } from "./sediment";

/** Kessler accretion coefficient (s⁻¹), used with qr^0.875. */
export const ACCRETION = 2.2;

/**
 * Terminal fall speed (m/s) of rain, Klemp–Wilhelmson 1978: 5 to 8 m/s in
 * ordinary to heavy rain, faster in thin air. `qr` in kg/kg, `rho` in kg/m³.
 */
export function rainFallSpeed(qr: number, rho: number): number {
  if (!(qr > 1e-9)) return 0;
  const scale = getAdvanced().rainFallPhys;
  return 36.34 * scale * Math.pow(1e-3 * rho * qr, 0.1364) * Math.sqrt(1.2 / rho);
}

/**
 * Kessler warm-rain processes after saturation adjustment has already set
 * cloud water. Condensation/evaporation of cloud is no longer done here.
 */
export function stepMicrophysics(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  qrScratch: Float32Array,
  exner: Float32Array,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz } = grid;
  const S = getAdvanced();
  const pace = Math.max(0.2, S.microphysicsPace);
  const autoc = 0.001 * S.autocRate * pace;
  const qcrit = 0.0005 * S.qcrit;
  const accr = ACCRETION * S.accrRate * pace;
  // Scale on the Klemp–Wilhelmson evaporation rate (1 = standard).
  const evapRain = S.evapRain * pace;
  const nxny = nx * ny;
  const latHeat = LV / CP;
  f.precipRate.fill(0);
  const { qc: cloud, qr: rain } = f;

  for (let k = 0; k < nz; k++) {
    const p0 = f.p0[k];
    const ex = exner[k];
    const rho = f.rho0[k];
    const kBase = k * nxny;
    for (let j = 0; j < ny; j++) {
      const jBase = kBase + j * nx;
      for (let i = 0; i < nx; i++) {
        const id = jBase + i;
        let qc = cloud[id];
        let qr = rain[id];
        if (qc < 1e-10 && qr < 1e-10) continue;
        let qv = f.qv[id];
        let th = f.theta[id];

        const T = th * ex;
        const qs = Math.max(1e-6, mixingRatio(esatFast(T), p0));

        // Autoconversion
        if (qc > qcrit) {
          const auto = Math.min(
            qc - qcrit * 0.5,
            autoc * dt * (qc - qcrit),
          );
          if (auto > 0) {
            qc -= auto;
            qr += auto;
          }
        }

        // Accretion
        if (qc > 0 && qr > 0) {
          const ac = Math.min(qc, accr * qc * Math.pow(qr, 0.875) * dt);
          qc -= ac;
          qr += ac;
        }

        // Rain evaporation in unsaturated air, Klemp–Wilhelmson 1978. The fit
        // takes density in g/cm³; with kg/m³ it evaporates seven times too slowly
        // and storms make no cold pool.
        if (qr > 0 && qv < qs) {
          const rhoCgs = 1e-3 * rho;
          const rq = Math.max(1e-12, rhoCgs * qr);
          const vent = 1.6 + 124.9 * Math.pow(rq, 0.2046);
          const rate =
            ((1 - qv / qs) * vent * Math.pow(rq, 0.525)) /
            (rhoCgs * (5.4e5 + 2.55e8 / (p0 * qs)));
          let ev = Math.min(qr, qs - qv, rate * evapRain * dt);
          ev = saturatedEvapLimit(th, qv, ev, p0, ex);
          qr -= ev;
          qv += ev;
          th -= (latHeat * ev * th) / Math.max(T, 1);
        }

        f.qv[id] = Math.max(0, qv);
        f.qc[id] = Math.max(0, qc);
        f.qr[id] = Math.max(0, qr);
        f.theta[id] = th;
      }
    }
  }

  sediment(grid, f, f.qr, qrScratch, dt, f.rainAccum, rainFallSpeed, undefined, openK);
}
