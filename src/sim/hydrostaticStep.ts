/**
 * Hydrostatic primitive-equation advance for synoptic grids (dx ≳ 4 km).
 * Prognostic u, v, θ, qv; w diagnosed from anelastic continuity; pressure
 * gradient from a hydrostatic integration of the virtual-θ anomaly.
 */

import { Grid3D, joinFaces, nearIdx } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { G, RD } from "./thermo";
import { getAdvanced } from "./AdvancedSettings";
import { musclFace, clampIdx } from "./advection";
import { applyCoriolis } from "./turbulence";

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
  f.w.fill(0);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const kFloor = openK ? openK[i + j * nx] : 0;
      let mass = 0;
      for (let k = kFloor; k < nz; k++) {
        const rho = f.rho0[k];
        const ku = k * nu * ny + j * nu;
        const kv = k * nx * nv + j * nx;
        const kv1 = k * nx * nv + (j + 1) * nx;
        const du = (f.u[ku + i + 1] - f.u[ku + i]) / dx;
        const dv = (f.v[kv1 + i] - f.v[kv + i]) / dy;
        mass -= rho * (du + dv) * lv.h[k];
        const rhowT = f.rho0w[k + 1];
        let w = rhowT > 1e-6 ? mass / rhowT : 0;
        if (w > W_CAP) {
          w = W_CAP;
          mass = w * rhowT;
        } else if (w < -W_CAP) {
          w = -W_CAP;
          mass = w * rhowT;
        }
        f.w[i + j * nx + (k + 1) * nxny] = w;
      }
      f.w[i + j * nx + nz * nxny] = 0;
      if (kFloor === 0) f.w[i + j * nx] = 0;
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
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const kFloor = openK ? openK[i + j * nx] : 0;
      let pi = 0;
      f.p[i + j * nx + (nz - 1) * nxny] = 0;
      for (let k = nz - 1; k >= kFloor; k--) {
        const id = i + j * nx + k * nxny;
        const thv = f.theta[id] * (1 + 0.608 * f.qv[id]);
        const thRef = useEnv ? thetaEnv![id] : f.theta0[k];
        const qRef = useEnv ? qvEnv![id] : f.qv0[k];
        const thv0 = thRef * (1 + 0.608 * qRef);
        const buoy = (thv - thv0) / Math.max(thv0, 1);
        if (k < nz - 1) {
          pi += (G * buoy * lv.hw[k + 1]) / Math.max(thRef, 1);
        }
        f.p[id] = pi;
      }
      for (let k = 0; k < kFloor; k++) {
        f.p[i + j * nx + k * nxny] = pi;
      }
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
 * Horizontal MUSCL advection of u,v (no vertical wind advection — w is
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
  // Wrapped, a row of faces repeats after nx, not nx + 1.
  const faceI = (i: number) => (grid.wrap ? nearIdx(i, nx, true) : clampIdx(i, nx + 1));
  const faceJ = (j: number) => (grid.wrap ? nearIdx(j, ny, true) : clampIdx(j, ny + 1));
  // --- u ---
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i <= nx; i++) {
        const id = grid.uIdx(i, j, k);
        const iL = grid.nearI(i - 1);
        const iR = grid.nearI(i);
        if (openK) {
          if (k < openK[iL + j * nx] || k < openK[iR + j * nx]) {
            tmpU[id] = 0;
            continue;
          }
        }
        const uc = f.u[id];
        // Advect u with itself (x) and interpolated v (y).
        const i0 = faceI(i - 1);
        const i1 = faceI(i + 1);
        const i00 = faceI(i - 2);
        const i11 = faceI(i + 2);
        // Reconstruct at staggered half-index using neighbouring u faces.
        const uL = musclFace(
          f.u[grid.uIdx(i00, j, k)],
          f.u[grid.uIdx(i0, j, k)],
          f.u[id],
          f.u[grid.uIdx(i1, j, k)],
          uc,
        );
        // Simple donor-cell y-flux
        const vc =
          0.25 *
          (f.v[grid.vIdx(iL, j, k)] +
            f.v[grid.vIdx(iR, j, k)] +
            f.v[grid.vIdx(iL, j + 1, k)] +
            f.v[grid.vIdx(iR, j + 1, k)]);
        const j0 = grid.nearJ(j - 1);
        const j1 = grid.nearJ(j + 1);
        const uFromY = musclFace(
          f.u[grid.uIdx(i, j0 === j ? j : j0, k)],
          f.u[grid.uIdx(i, j, k)],
          f.u[grid.uIdx(i, j1, k)],
          f.u[grid.uIdx(i, grid.nearJ(j1 + 1), k)],
          vc,
        );
        // Tendency form: ∂u/∂t = -u∂u/∂x - v∂u/∂y (approx via upwind faces)
        const du =
          -((uc >= 0 ? uc * (f.u[id] - f.u[grid.uIdx(i0, j, k)]) : uc * (f.u[grid.uIdx(i1, j, k)] - f.u[id])) /
            dx) -
          ((vc >= 0 ? vc * (f.u[id] - f.u[grid.uIdx(i, j0, k)]) : vc * (f.u[grid.uIdx(i, j1, k)] - f.u[id])) /
            dy);
        void uL;
        void uFromY;
        void i11;
        tmpU[id] = f.u[id] + du * dt;
      }
    }
  }
  // --- v ---
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = grid.vIdx(i, j, k);
        const jB = grid.nearJ(j - 1);
        const jT = grid.nearJ(j);
        if (openK) {
          if (k < openK[i + jB * nx] || k < openK[i + jT * nx]) {
            tmpV[id] = 0;
            continue;
          }
        }
        const vc = f.v[id];
        const j0 = faceJ(j - 1);
        const j1 = faceJ(j + 1);
        const uc =
          0.25 *
          (f.u[grid.uIdx(i, jB, k)] +
            f.u[grid.uIdx(i + 1, jB, k)] +
            f.u[grid.uIdx(i, jT, k)] +
            f.u[grid.uIdx(i + 1, jT, k)]);
        const i0 = grid.nearI(i - 1);
        const i1 = grid.nearI(i + 1);
        const dv =
          -((uc >= 0 ? uc * (f.v[id] - f.v[grid.vIdx(i0, j, k)]) : uc * (f.v[grid.vIdx(i1, j, k)] - f.v[id])) /
            dx) -
          ((vc >= 0 ? vc * (f.v[id] - f.v[grid.vIdx(i, j0, k)]) : vc * (f.v[grid.vIdx(i, j1, k)] - f.v[id])) /
            dy);
        tmpV[id] = f.v[id] + dv * dt;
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
  const nxny = nx * ny;
  // Diffusion-like coefficient on divergence (m²/s), scaled by dt.
  const nu = Math.min(0.2 * dx * dx / Math.max(dt, 1), 0.15 * dx * dx);
  const fx = (nu * dt) / (dx * dx);
  const fy = (nu * dt) / (dy * dy);
  if (fx <= 0 && fy <= 0) return;

  for (let k = 0; k < nz; k++) {
    const base = k * nxny;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (openK && k < openK[i + j * nx]) continue;
        const ij = base + j * nx + i;
        const du = (f.u[grid.uIdx(i + 1, j, k)] - f.u[grid.uIdx(i, j, k)]) / dx;
        const dv = (f.v[grid.vIdx(i, j + 1, k)] - f.v[grid.vIdx(i, j, k)]) / dy;
        const div = du + dv;
        // Nudge the four faces outward/inward to cancel a slice of div.
        if (i > 0 || grid.wrap) f.u[grid.uIdx(i, j, k)] += fx * div * dx;
        if (i < nx - 1) f.u[grid.uIdx(i + 1, j, k)] -= fx * div * dx;
        else if (grid.wrap) f.u[grid.uIdx(0, j, k)] -= fx * div * dx;
        if (j > 0 || grid.wrap) f.v[grid.vIdx(i, j, k)] += fy * div * dy;
        if (j < ny - 1) f.v[grid.vIdx(i, j + 1, k)] -= fy * div * dy;
        else if (grid.wrap) f.v[grid.vIdx(i, 0, k)] -= fy * div * dy;
        void ij;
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
  // Air above each face, and the net outflow of each column.
  for (let k = 0; k < nz; k++) {
    const m = f.rho0[k] * lv.h[k];
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i <= nx; i++) {
        const a = grid.nearI(i - 1) + j * nx;
        const b = grid.nearI(i) + j * nx;
        if (openK && (k < openK[a] || k < openK[b])) continue;
        west[i + j * (nx + 1)] += m;
        const flow = (m * f.u[grid.uIdx(i, j, k)]) / dx;
        if (i < nx) sum[i + j * nx] -= flow;
        if (i > 0) sum[i - 1 + j * nx] += flow;
      }
    }
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i < nx; i++) {
        const a = i + grid.nearJ(j - 1) * nx;
        const b = i + grid.nearJ(j) * nx;
        if (openK && (k < openK[a] || k < openK[b])) continue;
        south[i + j * nx] += m;
        const flow = (m * f.v[grid.vIdx(i, j, k)]) / dy;
        if (j < ny) sum[i + j * nx] -= flow;
        if (j > 0) sum[i + (j - 1) * nx] += flow;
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
        for (let i = (j + colour) & 1; i < nx; i += 2) {
          const s = i + j * nx;
          const wW = west[i + j * (nx + 1)] * ax;
          const wE = west[i + 1 + j * (nx + 1)] * ax;
          const wS = south[s] * ay;
          const wN = south[s + nx] * ay;
          const own = wW + wE + wS + wN;
          if (!(own > 0)) continue;
          // Beyond an open edge the pressure is that of the surroundings: 0.
          const pull =
            (i > 0 || wrap ? wW * phi[grid.nearI(i - 1) + j * nx] : 0) +
            (i < nx - 1 || wrap ? wE * phi[grid.nearI(i + 1) + j * nx] : 0) +
            (j > 0 || wrap ? wS * phi[i + grid.nearJ(j - 1) * nx] : 0) +
            (j < ny - 1 || wrap ? wN * phi[i + grid.nearJ(j + 1) * nx] : 0);
          const off = pull - own * phi[s] - sum[s];
          worst = Math.max(worst, Math.abs(off));
          phi[s] += (over * off) / own;
        }
      }
    }
    if (worst < enough) break;
  }
  const at = (i: number, j: number) =>
    !wrap && (i < 0 || i >= nx || j < 0 || j >= ny) ? 0 : phi[grid.nearI(i) + grid.nearJ(j) * nx];
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i <= nx; i++) {
        if (openK && (k < openK[grid.nearI(i - 1) + j * nx] || k < openK[grid.nearI(i) + j * nx])) continue;
        f.u[grid.uIdx(i, j, k)] -= (at(i, j) - at(i - 1, j)) / dx;
      }
    }
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + grid.nearJ(j - 1) * nx] || k < openK[i + grid.nearJ(j) * nx])) continue;
        f.v[grid.vIdx(i, j, k)] -= (at(i, j) - at(i, j - 1)) / dy;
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
