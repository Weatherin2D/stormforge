import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { CP, exnerFromP } from "./thermo";

const KAPPA = 0.4;
const G = 9.81;

/** Integrated stability corrections (Paulson 1970; −5ζ when stable). */
function psiM(zeta: number): number {
  if (zeta >= 0) return -5 * Math.min(zeta, 1);
  const x = Math.pow(1 - 16 * zeta, 0.25);
  return (
    2 * Math.log((1 + x) / 2) + Math.log((1 + x * x) / 2) - 2 * Math.atan(x) + Math.PI / 2
  );
}
function psiH(zeta: number): number {
  if (zeta >= 0) return -5 * Math.min(zeta, 1);
  return 2 * Math.log((1 + Math.sqrt(1 - 16 * zeta)) / 2);
}

/**
 * 2 m temperature, 10 m wind, and the heat fluxes for the maps. The lowest model level is 75 to 200 m up, so
 * its air misses the hot skin of a summer afternoon and the chill and calm of a
 * clear night. This follows the surface-layer profile that the current heat flux
 * and drag imply down from that level.
 */
export function updateNearSurface(
  grid: Grid3D,
  f: SimFields,
  /** Skin temperature (K), sensible and latent heat (W/m²), and Cd·|U| (m/s) of column s. */
  ground: (s: number) => { ts: number; sh: number; lh: number; cdU: number },
  openK?: Uint16Array | null,
  frameU = 0,
  frameV = 0,
): void {
  const { nx, ny, nz } = grid;
  const n = nx * ny;
  if (f.t2m?.length !== n) f.t2m = new Float32Array(n);
  if (f.wind10?.length !== n) f.wind10 = new Float32Array(n);
  if (f.shf?.length !== n) f.shf = new Float32Array(n);
  if (f.lhf?.length !== n) f.lhf = new Float32Array(n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const k = openK ? Math.min(nz - 1, openK[s]) : 0;
      const z1 = 0.5 * grid.lv.h[k];
      const th = f.theta[s + k * n];
      const ps = f.p0[k] + f.rho0[k] * G * z1;
      const exS = exnerFromP(ps);
      const { ts, sh, lh, cdU } = ground(s);
      f.shf[s] = sh;
      f.lhf[s] = lh;
      const U = Math.max(
        0.1,
        Math.hypot(grid.uCenter(f.u, i, j, k) + frameU, grid.vCenter(f.v, i, j, k) + frameV),
      );
      const ust = Math.max(0.02, Math.sqrt(Math.max(0, cdU) * U));
      const wth = sh / (f.rho0[k] * CP);
      const invL = (-KAPPA * G * wth) / (th * ust ** 3);
      const thS = ts / exS;
      const drop = (-wth / (KAPPA * ust)) *
        (Math.log(z1 / 2) - psiH(z1 * invL) + psiH(2 * invL));
      const th2 = Math.min(Math.max(th - drop, Math.min(th, thS)), Math.max(th, thS));
      f.t2m[s] = th2 * exS;
      const low = z1 > 10
        ? (ust / KAPPA) * (Math.log(z1 / 10) - psiM(z1 * invL) + psiM(10 * invL))
        : 0;
      f.wind10[s] = Math.min(U, Math.max(0.2 * U, U - low));
    }
  }
}
