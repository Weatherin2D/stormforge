import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { columnBaseK, drawnGround } from "./surface";
import { CP, TFromTheta, exnerFromP } from "./thermo";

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

/** The sounding at a height that lies between two levels. */
export function soundingAt(grid: Grid3D, f: SimFields, z: number): { th: number; qv: number; p: number } {
  const level = Math.max(0, Math.min(grid.nz - 1, grid.lv.levelOf(z)));
  const k = Math.min(grid.nz - 2, Math.floor(level));
  const up = level - k;
  return {
    th: f.theta0[k] + (f.theta0[k + 1] - f.theta0[k]) * up,
    qv: f.qv0[k] + (f.qv0[k + 1] - f.qv0[k]) * up,
    p: f.p0[k] * Math.pow(f.p0[k + 1] / f.p0[k], up),
  };
}

/**
 * Hills in the model are steps of whole layers, painted hills are smooth and pass through the steps. What the sounding changes over `drop`
 * metres downward from the middle of layer k: added to the lowest open layer it gives the air over the painted
 * ground, without jumps from step to step.
 */
export function hillShift(
  grid: Grid3D, f: SimFields, k: number, drop: number,
): { th: number; qv: number; p: number } {
  if (drop === 0) return { th: 0, qv: 0, p: 1 };
  const low = soundingAt(grid, f, grid.lv.zc[k] - drop);
  return { th: low.th - f.theta0[k], qv: low.qv - f.qv0[k], p: low.p / f.p0[k] };
}

/** Temperature (K), vapour (kg/kg) and pressure (Pa) of the lowest layer of air over the painted ground. */
export function lowestAir(grid: Grid3D, f: SimFields): (i: number, j: number) => { T: number; qv: number; p: number } {
  const { nx, nz, lv } = grid;
  const { height } = drawnGround(nx * grid.ny);
  const out = { T: 0, qv: 0, p: 0 };
  return (i, j) => {
    const k = Math.min(nz - 1, columnBaseK(nx, i, j));
    const id = grid.idx(i, j, k);
    let th = f.theta[id];
    out.qv = Math.max(0, f.qv[id]);
    out.p = f.p0[k];
    if (height) {
      const shift = hillShift(grid, f, k, lv.zf[k] - height[i + j * nx]);
      th += shift.th;
      out.qv = Math.max(0, out.qv + shift.qv);
      out.p *= shift.p;
    }
    out.T = TFromTheta(th, out.p);
    return out;
  };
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
  /** Painted height of the ground (m). */
  height?: Float32Array | null,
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
      // As in fillColumn: down to the painted ground, not to the step.
      const z1 = height ? Math.max(0.25 * grid.lv.h[k], grid.lv.zc[k] - height[s]) : 0.5 * grid.lv.h[k];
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
