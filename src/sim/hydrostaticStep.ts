/**
 * Hydrostatic primitive-equation advance for synoptic grids (dx ≳ 4 km).
 * Prognostic u, v, θ, qv; w diagnosed from anelastic continuity; pressure
 * gradient from a hydrostatic integration of the virtual-θ anomaly.
 */

import { Grid3D, joinFaces, nearIdx } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { G, RD } from "./thermo";
import { getAdvanced } from "./AdvancedSettings";
import { clampIdx } from "./advection";
import { applyCoriolis } from "./turbulence";

/** One running sum for each column. */
let sums = new Float64Array(0);

/** Synoptic diagnosed |w| cap (m/s). Keeps a PGF transient from lifting the lid. */
const W_CAP = 1.5;

/**
 * Diagnose w from ∇·(ρ₀ u_h) + ∂(ρ₀ w)/∂z = 0, integrating up from the
 * terrain / floor. Lids stay sealed.
 */
export function diagnoseW(
  grid: Grid3D,
  f: SimFields,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy, lv } = grid;
  const nxny = nx * ny;
  const nu = nx + 1;
  const nv = ny + 1;
  const { u, v, w: up } = f;
  up.fill(0);
  if (sums.length < nxny) sums = new Float64Array(nxny);
  sums.fill(0);
  // Level by level, as the fields lie in memory; `sums` carries each column's mass flux up.
  for (let k = 0; k < nz - 1; k++) {
    const rho = f.rho0[k];
    const h = lv.h[k];
    const rhowT = f.rho0w[k + 1];
    for (let j = 0; j < ny; j++) {
      const ku = (k * ny + j) * nu;
      const kv = (k * nv + j) * nx;
      const kv1 = kv + nx;
      const row = j * nx;
      const top = row + (k + 1) * nxny;
      for (let i = 0; i < nx; i++) {
        if (openK && k < openK[row + i]) continue;
        const du = (u[ku + i + 1] - u[ku + i]) / dx;
        const dv = (v[kv1 + i] - v[kv + i]) / dy;
        let mass = sums[row + i] - rho * (du + dv) * h;
        let w = rhowT > 1e-6 ? mass / rhowT : 0;
        if (w > W_CAP) {
          w = W_CAP;
          mass = w * rhowT;
        } else if (w < -W_CAP) {
          w = -W_CAP;
          mass = w * rhowT;
        }
        sums[row + i] = mass;
        up[top + i] = w;
      }
    }
  }
}

/**
 * Hydrostatic Exner perturbation from the virtual-θ anomaly, integrated
 * downward from a rigid lid (π' = 0 at top).
 *
 * Buoyancy is the departure from the balanced synoptic environment
 * (`thetaEnv` / `qvEnv`) when provided — fronts painted into the fields are
 * neutral. Measuring against the horizontally uniform base state treats
 * every front as a free-fall anomaly and instantly explodes the wind.
 */
export function hydrostaticPressure(
  grid: Grid3D,
  f: SimFields,
  openK?: Uint16Array | null,
  thetaEnv?: Float32Array | null,
  qvEnv?: Float32Array | null,
): void {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  const useEnv = !!(thetaEnv && qvEnv && thetaEnv.length >= nxny * nz);
  // Top-down: dπ/dz = g (θv - θv_ref) / θv_ref² proxy. Store π' in f.p.
  // Level by level, as the fields lie in memory; `sums` carries each column's integral down.
  if (sums.length < nxny) sums = new Float64Array(nxny);
  sums.fill(0);
  const { p, theta, qv } = f;
  for (let k = nz - 1; k >= 0; k--) {
    const base = k * nxny;
    const thick = k < nz - 1 ? lv.hw[k + 1] : 0;
    const th0 = f.theta0[k];
    const q0 = f.qv0[k];
    for (let s = 0; s < nxny; s++) {
      const id = base + s;
      if (k < nz - 1 && !(openK && k < openK[s])) {
        const thv = theta[id] * (1 + 0.608 * qv[id]);
        const thRef = useEnv ? thetaEnv![id] : th0;
        const qRef = useEnv ? qvEnv![id] : q0;
        const thv0 = thRef * (1 + 0.608 * qRef);
        const buoy = (thv - thv0) / (thv0 > 1 ? thv0 : 1);
        sums[s] += (G * buoy * thick) / (thRef > 1 ? thRef : 1);
      }
      p[id] = sums[s];
    }
  }
}

/** Apply −θ₀ ∇π to u,v (hydrostatic pressure-gradient force). */
export function applyHydrostaticPGF(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  const nxny = nx * ny;
  const scale = getAdvanced().buoyancyScale;
  // Cap the impulse per substep so a residual front mismatch cannot jump
  // the wind by tens of m/s in one coarse outer pass.
  const duCap = Math.min(8, 25 * Math.max(dt, 1e-3) / 60);
  for (let k = 0; k < nz; k++) {
    const th0 = f.theta0[k];
    for (let j = 0; j < ny; j++) {
      const row = k * nxny + j * nx;
      for (let i = grid.wrap ? 0 : 1; i < nx; i++) {
        const iW = grid.nearI(i - 1);
        if (openK && (k < openK[i + j * nx] || k < openK[iW + j * nx])) {
          continue;
        }
        const dPi = (f.p[row + i] - f.p[row + iW]) / dx;
        let du = -th0 * dPi * dt * scale;
        if (du > duCap) du = duCap;
        else if (du < -duCap) du = -duCap;
        f.u[grid.uIdx(i, j, k)] += du;
      }
    }
    for (let j = grid.wrap ? 0 : 1; j < ny; j++) {
      const jS = grid.nearJ(j - 1);
      const row = k * nxny + j * nx;
      const rowB = k * nxny + jS * nx;
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + j * nx] || k < openK[i + jS * nx])) {
          continue;
        }
        const dPi = (f.p[row + i] - f.p[rowB + i]) / dy;
        let dv = -th0 * dPi * dt * scale;
        if (dv > duCap) dv = duCap;
        else if (dv < -duCap) dv = -duCap;
        f.v[grid.vIdx(i, j, k)] += dv;
      }
    }
  }
  joinFaces(grid, f.u, f.v);
}

/**
 * Horizontal upwind advection of u,v (no vertical wind advection — w is
 * diagnostic). Scalars are advanced by the caller's shared advectScalars.
 */
export function advectHorizontalWinds(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  tmpU: Float32Array,
  tmpV: Float32Array,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  const nu = nx + 1;
  const { u, v } = f;
  // Wrapped, a row of faces repeats after nx, not nx + 1.
  const faceI = (i: number) => (grid.wrap ? nearIdx(i, nx, true) : clampIdx(i, nx + 1));
  const faceJ = (j: number) => (grid.wrap ? nearIdx(j, ny, true) : clampIdx(j, ny + 1));
  // Upwind differences: the wind at the face, and the mean of the four cross winds round it.
  for (let k = 0; k < nz; k++) {
    const uPlane = nu * ny * k;
    const vPlane = nx * (ny + 1) * k;
    for (let j = 0; j < ny; j++) {
      const row = uPlane + nu * j;
      const rowB = uPlane + nu * grid.nearJ(j - 1);
      const rowT = uPlane + nu * grid.nearJ(j + 1);
      const vB = vPlane + nx * j;
      const vT = vB + nx;
      for (let i = 0; i <= nx; i++) {
        const inner = i > 0 && i < nx;
        const iL = inner ? i - 1 : grid.nearI(i - 1);
        const iR = inner ? i : grid.nearI(i);
        const id = row + i;
        if (openK && (k < openK[iL + j * nx] || k < openK[iR + j * nx])) {
          tmpU[id] = 0;
          continue;
        }
        const uc = u[id];
        const vc = 0.25 * (v[vB + iL] + v[vB + iR] + v[vT + iL] + v[vT + iR]);
        const du =
          -((uc >= 0
            ? uc * (uc - u[inner ? id - 1 : row + faceI(i - 1)])
            : uc * (u[inner ? id + 1 : row + faceI(i + 1)] - uc)) / dx) -
          ((vc >= 0 ? vc * (uc - u[rowB + i]) : vc * (u[rowT + i] - uc)) / dy);
        tmpU[id] = uc + du * dt;
      }
    }
    for (let j = 0; j <= ny; j++) {
      const jB = grid.nearJ(j - 1);
      const jT = grid.nearJ(j);
      const row = vPlane + nx * j;
      const rowB = vPlane + nx * faceJ(j - 1);
      const rowT = vPlane + nx * faceJ(j + 1);
      const uB = uPlane + nu * jB;
      const uT = uPlane + nu * jT;
      for (let i = 0; i < nx; i++) {
        const id = row + i;
        if (openK && (k < openK[i + jB * nx] || k < openK[i + jT * nx])) {
          tmpV[id] = 0;
          continue;
        }
        const vc = v[id];
        const uc = 0.25 * (u[uB + i] + u[uB + i + 1] + u[uT + i] + u[uT + i + 1]);
        const inner = i > 0 && i < nx - 1;
        const dv =
          -((uc >= 0
            ? uc * (vc - v[inner ? id - 1 : row + grid.nearI(i - 1)])
            : uc * (v[inner ? id + 1 : row + grid.nearI(i + 1)] - vc)) / dx) -
          ((vc >= 0 ? vc * (vc - v[rowB + i]) : vc * (v[rowT + i] - vc)) / dy);
        tmpV[id] = vc + dv * dt;
      }
    }
  }
  // Bound winds so a coarse-grid PGF transient cannot explode.
  for (let i = 0; i < tmpU.length; i++) {
    const u = tmpU[i];
    tmpU[i] = !Number.isFinite(u) ? 0 : u > 80 ? 80 : u < -80 ? -80 : u;
  }
  for (let i = 0; i < tmpV.length; i++) {
    const v = tmpV[i];
    tmpV[i] = !Number.isFinite(v) ? 0 : v > 80 ? 80 : v < -80 ? -80 : v;
  }
  f.u.set(tmpU);
  f.v.set(tmpV);
  joinFaces(grid, f.u, f.v);
}

/**
 * Remove a fraction of horizontal divergence so Coriolis spin-up on an
 * unbalanced initial wind does not diagnose thunderstorms from nowhere.
 */
export function dampDivergence(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  // Diffusion-like coefficient on divergence (m²/s), scaled by dt.
  const nu = Math.min(0.2 * dx * dx / Math.max(dt, 1), 0.15 * dx * dx);
  const fx = (nu * dt) / (dx * dx);
  const fy = (nu * dt) / (dy * dy);
  if (fx <= 0 && fy <= 0) return;

  const { u, v } = f;
  const { wrap } = grid;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const row = (nx + 1) * (j + ny * k);
      const south = nx * (j + (ny + 1) * k);
      const north = south + nx;
      for (let i = 0; i < nx; i++) {
        if (openK && k < openK[i + j * nx]) continue;
        const du = (u[row + i + 1] - u[row + i]) / dx;
        const dv = (v[north + i] - v[south + i]) / dy;
        const div = du + dv;
        // Nudge the four faces outward/inward to cancel a slice of div.
        const pushX = fx * div * dx;
        const pushY = fy * div * dy;
        if (i > 0 || wrap) u[row + i] += pushX;
        if (i < nx - 1) u[row + i + 1] -= pushX;
        else if (wrap) u[row] -= pushX;
        if (j > 0 || wrap) v[south + i] += pushY;
        if (j < ny - 1) v[north + i] -= pushY;
        else if (wrap) v[nx * (ny + 1) * k + i] -= pushY;
      }
    }
  }
  joinFaces(grid, f.u, f.v);
}

const lid = {
  sum: new Float64Array(0),
  west: new Float64Array(0),
  south: new Float64Array(0),
};
/** The lid pressure of the last step, a good first guess for the next one. */
const lidGuess = new WeakMap<SimFields, Float64Array>();

/**
 * Under a rigid lid as much air must leave a column as enters it. The pressure integrated down from
 * the lid cannot see to that, so warm columns drew air in below with nothing going out above, and the
 * sinking that filled the gap carried the hot air from under the lid down to the ground. This finds
 * the pressure at the lid that closes the balance, the same push at every height. Air may still pass
 * through open edges.
 */
export function balanceColumns(grid: Grid3D, f: SimFields, openK?: Uint16Array | null): void {
  const { nx, ny, nz, dx, dy, lv, wrap } = grid;
  const n = nx * ny;
  let phi = lidGuess.get(f);
  if (!phi || phi.length !== n) lidGuess.set(f, (phi = new Float64Array(n)));
  if (lid.sum.length !== n) {
    lid.sum = new Float64Array(n);
    lid.west = new Float64Array((nx + 1) * ny);
    lid.south = new Float64Array(nx * (ny + 1));
  }
  const { sum, west, south } = lid;
  sum.fill(0);
  west.fill(0);
  south.fill(0);
  const { u, v } = f;
  // Air above each face, and the net outflow of each column.
  for (let k = 0; k < nz; k++) {
    const m = f.rho0[k] * lv.h[k];
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      const face = j * (nx + 1);
      const from = (nx + 1) * (j + ny * k);
      for (let i = 0; i <= nx; i++) {
        if (openK && (k < openK[grid.nearI(i - 1) + row] || k < openK[grid.nearI(i) + row])) continue;
        west[i + face] += m;
        const flow = (m * u[from + i]) / dx;
        if (i < nx) sum[i + row] -= flow;
        if (i > 0) sum[i - 1 + row] += flow;
      }
    }
    for (let j = 0; j <= ny; j++) {
      const row = j * nx;
      const rowB = grid.nearJ(j - 1) * nx;
      const rowT = grid.nearJ(j) * nx;
      const from = nx * (j + (ny + 1) * k);
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + rowB] || k < openK[i + rowT])) continue;
        south[i + row] += m;
        const flow = (m * v[from + i]) / dy;
        if (j < ny) sum[i + row] -= flow;
        if (j > 0) sum[i + row - nx] += flow;
      }
    }
  }
  const ax = 1 / (dx * dx);
  const ay = 1 / (dy * dy);
  let most = 0;
  let mean = 0;
  for (let s = 0; s < n; s++) mean += sum[s] / n;
  // Without edges nothing can leave the map as a whole.
  if (wrap) for (let s = 0; s < n; s++) sum[s] -= mean;
  for (let s = 0; s < n; s++) most = Math.max(most, Math.abs(sum[s]));
  // A column of 10 t/m² out of balance by this much makes a draft of a tenth of a millimetre a second.
  const enough = Math.max(1e-4, 1e-3 * most);
  const over = 2 / (1 + Math.sin(Math.PI / Math.max(nx, ny)));
  for (let round = 0; round < 200; round++) {
    let worst = 0;
    // Red and black cells in turn, so the answer has no preferred direction.
    for (let colour = 0; colour < 2; colour++) {
      for (let j = 0; j < ny; j++) {
        const row = j * nx;
        const face = j * (nx + 1);
        // Beyond an open edge the pressure is that of the surroundings: 0.
        const hasS = j > 0 || wrap;
        const hasN = j < ny - 1 || wrap;
        const rowS = grid.nearJ(j - 1) * nx;
        const rowN = grid.nearJ(j + 1) * nx;
        for (let i = (j + colour) & 1; i < nx; i += 2) {
          const s = i + row;
          const wW = west[i + face] * ax;
          const wE = west[i + 1 + face] * ax;
          const wS = south[s] * ay;
          const wN = south[s + nx] * ay;
          const own = wW + wE + wS + wN;
          if (!(own > 0)) continue;
          const pull =
            (i > 0 ? wW * phi[s - 1] : wrap ? wW * phi[row + nx - 1] : 0) +
            (i < nx - 1 ? wE * phi[s + 1] : wrap ? wE * phi[row] : 0) +
            (hasS ? wS * phi[i + rowS] : 0) +
            (hasN ? wN * phi[i + rowN] : 0);
          const off = pull - own * phi[s] - sum[s];
          const size = Math.abs(off);
          if (size > worst) worst = size;
          phi[s] += (over * off) / own;
        }
      }
    }
    if (worst < enough) break;
  }
  const at = (i: number, j: number) =>
    !wrap && (i < 0 || i >= nx || j < 0 || j >= ny) ? 0 : phi[grid.nearI(i) + grid.nearJ(j) * nx];
  // The push is the same at every height, so it is worked out once for each face.
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i <= nx; i++) west[i + j * (nx + 1)] = (at(i, j) - at(i - 1, j)) / dx;
  }
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i < nx; i++) south[i + j * nx] = (at(i, j) - at(i, j - 1)) / dy;
  }
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const face = j * (nx + 1);
      const to = (nx + 1) * (j + ny * k);
      for (let i = 0; i <= nx; i++) {
        if (openK && (k < openK[grid.nearI(i - 1) + j * nx] || k < openK[grid.nearI(i) + j * nx])) continue;
        u[to + i] -= west[i + face];
      }
    }
    for (let j = 0; j <= ny; j++) {
      const rowB = grid.nearJ(j - 1) * nx;
      const rowT = grid.nearJ(j) * nx;
      const to = nx * (j + (ny + 1) * k);
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + rowB] || k < openK[i + rowT])) continue;
        v[to + i] -= south[i + j * nx];
      }
    }
  }
}

/**
 * One hydrostatic substep: PGF → Coriolis → horizontal wind advection →
 * diagnose w. Scalar advection is left to the caller.
 *
 * `thetaEnv` / `qvEnv` are the balanced synoptic reference (fronts, lows).
 */
export function stepHydrostaticDynamics(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  tmpU: Float32Array,
  tmpV: Float32Array,
  radiationLatDeg: number,
  openK?: Uint16Array | null,
  thetaEnv?: Float32Array | null,
  qvEnv?: Float32Array | null,
): void {
  hydrostaticPressure(grid, f, openK, thetaEnv, qvEnv);
  applyHydrostaticPGF(grid, f, dt, openK);
  applyCoriolis(grid, f, dt, radiationLatDeg, openK);
  advectHorizontalWinds(grid, f, dt, tmpU, tmpV, openK);
  dampDivergence(grid, f, dt, openK);
  balanceColumns(grid, f, openK);
  diagnoseW(grid, f, openK);
  // Clear non-finite w.
  for (let i = 0; i < f.w.length; i++) {
    if (!Number.isFinite(f.w[i])) f.w[i] = 0;
  }
  void RD;
}
