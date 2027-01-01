import { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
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

/** Average over the cells around, three each way, twice for a soft rim. Cells off the map count as zero. */
function spread(field: Float32Array, nx: number, ny: number): void {
  const R = 3;
  const line = new Float64Array(Math.max(nx, ny));
  const run = (start: number, step: number, n: number) => {
    let sum = 0;
    for (let q = 0; q < n; q++) line[q] = field[start + q * step];
    for (let q = 0; q < Math.min(R, n); q++) sum += line[q];
    for (let q = 0; q < n; q++) {
      if (q + R < n) sum += line[q + R];
      if (q - R > 0) sum -= line[q - R - 1];
      field[start + q * step] = sum / (2 * R + 1);
    }
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let j = 0; j < ny; j++) run(nx * j, 1, nx);
    for (let i = 0; i < nx; i++) run(i, nx, ny);
  }
}

/**
 * Readings of the lowest open layer without the steps of the hills. From one step to the next that layer lies a whole
 * layer higher, so its air is suddenly as much warmer and drier as the air changes over that height: a lot in calm
 * air at night, hardly at all where the day has mixed it. Left in, this draws rings around every hill. So the
 * change from step to step is measured at the edges nearby and spread evenly over the ground between the steps: half
 * of it is taken off where a step begins and half is added where it ends. Returns what to add in a column.
 */
export function withoutSteps(
  grid: Grid3D, air: Float32Array, calm: Float32Array, openK: ArrayLike<number> | null | undefined,
  height: Float32Array | null | undefined,
): (s: number) => number {
  if (!openK || !height) return () => 0;
  const { nx, ny, nz, lv } = grid;
  const n2 = nx * ny;
  /** Half the change from step k to step k + 1 as each column sees it, for its own step and the one below. */
  const above = new Float32Array(n2);
  const below = new Float32Array(n2);
  const sum = new Float32Array(n2);
  const count = new Float32Array(n2);
  let top = 0;
  for (let s = 0; s < n2; s++) top = Math.max(top, openK[s]);
  for (let k = 0; k <= Math.min(top, nz - 2); k++) {
    sum.fill(0);
    count.fill(0);
    // Steps that hardly occur say little, there the sounding counts too.
    let all = 4 * (calm[k + 1] - calm[k]);
    let pairs = 4;
    const pair = (a: number, b: number) => {
      if (openK[a] + openK[b] !== 2 * k + 1 || Math.abs(openK[a] - openK[b]) !== 1) return;
      const [lo, hi] = openK[a] === k ? [a, b] : [b, a];
      const d = air[hi + n2 * (k + 1)] - air[lo + n2 * k];
      sum[a] += d;
      count[a]++;
      all += d;
      pairs++;
    };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const s = i + nx * j;
      if (i + 1 < nx) pair(s, s + 1);
      if (j + 1 < ny) pair(s, s + nx);
    }
    // What the edges nearby say, and far from any edge the whole map.
    if (pairs > 4) for (const field of [sum, count]) spread(field, nx, ny);
    const mean = all / pairs;
    for (let s = 0; s < n2; s++) {
      if (openK[s] !== k && openK[s] !== k + 1) continue;
      (openK[s] === k ? above : below)[s] = (0.5 * (sum[s] + 0.02 * mean)) / (count[s] + 0.02);
    }
  }
  return (s) => {
    const k = Math.min(nz - 1, openK[s]);
    // Ground between the middles of two layers stands on one step, see openLevel().
    const from = k > 0 ? lv.zc[k - 1] : 0;
    const t = Math.min(1, Math.max(0, (height[s] - from) / (lv.zc[k] - from)));
    return above[s] * t - below[s] * (1 - t);
  };
}

/** Temperature (K), vapour (kg/kg) and pressure (Pa) of the lowest layer of air over the painted ground. */
export function lowestAir(grid: Grid3D, f: SimFields): (i: number, j: number) => { T: number; qv: number; p: number } {
  const { nx, nz, lv } = grid;
  const { height } = drawnGround(nx * grid.ny);
  const open = height ? Uint16Array.from({ length: nx * grid.ny }, (_, s) => columnBaseK(nx, s % nx, Math.floor(s / nx))) : null;
  const warmer = withoutSteps(grid, f.theta, f.theta0, open, height);
  const moister = withoutSteps(grid, f.qv, f.qv0, open, height);
  const out = { T: 0, qv: 0, p: 0 };
  return (i, j) => {
    const k = Math.min(nz - 1, columnBaseK(nx, i, j));
    const id = grid.idx(i, j, k);
    let th = f.theta[id];
    out.qv = Math.max(0, f.qv[id]);
    out.p = f.p0[k];
    if (height) {
      const s = i + j * nx;
      th += warmer(s);
      out.qv = Math.max(0, out.qv + moister(s));
      out.p *= hillShift(grid, f, k, lv.zf[k] - height[s]).p;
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
  const warmer = withoutSteps(grid, f.theta, f.theta0, openK, height);
  if (f.t2m?.length !== n) f.t2m = new Float32Array(n);
  if (f.wind10?.length !== n) f.wind10 = new Float32Array(n);
  if (f.shf?.length !== n) f.shf = new Float32Array(n);
  if (f.lhf?.length !== n) f.lhf = new Float32Array(n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const k = openK ? Math.min(nz - 1, openK[s]) : 0;
      // As in fillColumn: pressure of the painted ground, air of half a layer over it.
      const z1 = 0.5 * grid.lv.h[k];
      const shift = warmer(s);
      const th = f.theta[s + k * n] + shift;
      const ps = f.p0[k] + f.rho0[k] * G * (height ? Math.max(0, grid.lv.zc[k] - height[s]) : z1);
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
