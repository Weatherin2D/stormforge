/**
 * Smagorinsky eddy viscosity and Coriolis on the anelastic C-grid.
 */

import { Grid3D, joinFaces } from "./Grid3D";
import { SimFields, ensureBalancedWind } from "./InitFromSounding";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { getActiveSynoptic } from "./synoptic";

const OMEGA = 7.2921e-5;
/** Smagorinsky constant — kept modest so thermals are not diffused away. */
export const CS = 0.12;
/** Scalar Prandtl number (>1 → weaker θ/qv mixing than momentum). */
export const PR = 3;
/** Cap on eddy viscosity so a strong updraft cannot self-smother. */
export const NU_CAP_FRAC = 0.08; // × dx²/dt scale applied per call via dt

/** Coriolis parameter from latitude (radians north positive). */
export function coriolisF(latitudeDeg: number, scale = 1): number {
  return 2 * OMEGA * Math.sin((latitudeDeg * Math.PI) / 180) * scale;
}

/**
 * Apply f × (u − u_bal) on horizontal face winds. Synoptic latitude wins when
 * a pattern is active; otherwise the radiation latitude is used.
 *
 * The initial wind (sounding hodograph plus the painted highs, lows and
 * fronts) is the geostrophically balanced flow: the large-scale pressure
 * gradient that holds it is not a prognostic field here, so Coriolis acts
 * only on the departure from that balanced wind. Rotating the full wind
 * instead is an unbalanced inertial oscillation that turns every wind in the
 * domain clockwise together and washes the drawn pattern out.
 */
export function applyCoriolis(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  radiationLatDeg: number,
  openK?: Uint16Array | null,
): void {
  const syn = getActiveSynoptic();
  const lat =
    syn.enabled !== false && Number.isFinite(syn.latitudeDeg)
      ? syn.latitudeDeg
      : radiationLatDeg;
  const ff = coriolisF(lat, getAdvanced().coriolisScale);
  if (Math.abs(ff) < 1e-8 || dt <= 0) return;

  const { nx, ny, nz } = grid;
  ensureBalancedWind(f);
  const ub = f.uBal!;
  const vb = f.vBal!;
  // An exact rotation keeps |f|dt from overshooting. +y is north, so du/dt = f·v
  // and dv/dt = −f·u: clockwise in the northern hemisphere.
  const a = Math.cos(ff * dt);
  const b = -Math.sin(ff * dt);

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i <= nx; i++) {
        if (openK) {
          const iL = grid.nearI(i - 1);
          const iR = grid.nearI(i);
          if (k < openK[iL + j * nx] || k < openK[iR + j * nx]) continue;
        }
        const uid = grid.uIdx(i, j, k);
        // v at the u-face: average of surrounding v faces
        const iC = grid.nearI(i);
        const iW = grid.nearI(i - 1);
        const v00 = grid.vIdx(iC, j, k);
        const v01 = grid.vIdx(iC, j + 1, k);
        const v10 = grid.vIdx(iW, j, k);
        const v11 = grid.vIdx(iW, j + 1, k);
        const vHere =
          0.25 *
          (f.v[v00] -
            vb[v00] +
            (f.v[v01] - vb[v01]) +
            (f.v[v10] - vb[v10]) +
            (f.v[v11] - vb[v11]));
        const u0 = f.u[uid] - ub[uid];
        // Only rotate u here; v is updated on its own faces below.
        f.u[uid] = ub[uid] + a * u0 - b * vHere;
      }
    }
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (openK) {
          const jB = grid.nearJ(j - 1);
          const jT = grid.nearJ(j);
          if (k < openK[i + jB * nx] || k < openK[i + jT * nx]) continue;
        }
        const vid = grid.vIdx(i, j, k);
        const jC = grid.nearJ(j);
        const jS = grid.nearJ(j - 1);
        const u00 = grid.uIdx(i, jC, k);
        const u01 = grid.uIdx(i + 1, jC, k);
        const u10 = grid.uIdx(i, jS, k);
        const u11 = grid.uIdx(i + 1, jS, k);
        const uHere =
          0.25 *
          (f.u[u00] -
            ub[u00] +
            (f.u[u01] - ub[u01]) +
            (f.u[u10] - ub[u10]) +
            (f.u[u11] - ub[u11]));
        const v0 = f.v[vid] - vb[vid];
        f.v[vid] = vb[vid] + b * uHere + a * v0;
      }
    }
  }
}

/**
 * Smagorinsky mixing of momentum (faces) and scalars (cell centres).
 * Deformation is estimated from centred face differences.
 */
export function applySmagorinsky(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  openK?: Uint16Array | null,
): void {
  if (dt <= 0) return;
  if (!getToggles().enableBuoyancy && getAdvanced().viscosityScale <= 0) return;
  const { nx, ny, nz, dx, dy, dz } = grid;
  const S = getAdvanced();
  const mixH = Math.max(0.05, S.horizMixing) * Math.max(0.05, S.viscosityScale);
  const mixV = Math.max(0.05, S.vertMixing) * Math.max(0.05, S.viscosityScale);
  const delta = Math.cbrt(dx * dy * dz);
  const nu0 = (CS * CS) * delta * delta * mixH;
  const nuV = (CS * CS) * delta * delta * mixV;
  // Stability cap: ν Δt / Δx² ≲ NU_CAP_FRAC
  const nuCap = (NU_CAP_FRAC * Math.min(dx, dy) * Math.min(dx, dy)) / Math.max(dt, 1e-3);

  // Diffuse θ and qv weakly (Pr > 1) so buoyancy cores survive.
  const nxny = nx * ny;
  const thTmp = new Float32Array(nxny);
  const qvTmp = new Float32Array(nxny);

  for (let k = 0; k < nz; k++) {
    const kFloor = openK;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = i + j * nx;
        if (kFloor && k < kFloor[id]) {
          thTmp[id] = f.theta[id + k * nxny];
          qvTmp[id] = f.qv[id + k * nxny];
          continue;
        }
        const c = id + k * nxny;
        const iL = grid.nearI(i - 1);
        const iR = grid.nearI(i + 1);
        const jB = grid.nearJ(j - 1);
        const jT = grid.nearJ(j + 1);
        const kD = k > 0 ? k - 1 : k;
        const kU = k < nz - 1 ? k + 1 : k;
        const du =
          (f.u[grid.uIdx(i + 1, j, k)] - f.u[grid.uIdx(i, j, k)]) / dx;
        const dv =
          (f.v[grid.vIdx(i, j + 1, k)] - f.v[grid.vIdx(i, j, k)]) / dy;
        const dw =
          (f.w[grid.wIdx(i, j, k + 1)] - f.w[grid.wIdx(i, j, k)]) / dz;
        const strain = Math.sqrt(
          2 * (du * du + dv * dv + dw * dw) + 1e-12,
        );
        const kh = Math.min(nuCap, nu0 * strain) / PR;
        const kv = Math.min(nuCap, nuV * strain) / PR;
        const fx =
          (kh / (dx * dx)) *
          (f.theta[iR + j * nx + k * nxny] -
            2 * f.theta[c] +
            f.theta[iL + j * nx + k * nxny]);
        const fy =
          (kh / (dy * dy)) *
          (f.theta[i + jT * nx + k * nxny] -
            2 * f.theta[c] +
            f.theta[i + jB * nx + k * nxny]);
        const fz =
          (kv / (dz * dz)) *
          (f.theta[i + j * nx + kU * nxny] -
            2 * f.theta[c] +
            f.theta[i + j * nx + kD * nxny]);
        thTmp[id] = f.theta[c] + (fx + fy + fz) * dt;

        const qx =
          (kh / (dx * dx)) *
          (f.qv[iR + j * nx + k * nxny] -
            2 * f.qv[c] +
            f.qv[iL + j * nx + k * nxny]);
        const qy =
          (kh / (dy * dy)) *
          (f.qv[i + jT * nx + k * nxny] -
            2 * f.qv[c] +
            f.qv[i + jB * nx + k * nxny]);
        const qz =
          (kv / (dz * dz)) *
          (f.qv[i + j * nx + kU * nxny] -
            2 * f.qv[c] +
            f.qv[i + j * nx + kD * nxny]);
        qvTmp[id] = Math.max(0, f.qv[c] + (qx + qy + qz) * dt);
      }
    }
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const id = i + j * nx;
        f.theta[id + k * nxny] = thTmp[id];
        f.qv[id + k * nxny] = qvTmp[id];
      }
    }
  }

  // Momentum diffusion on u/v faces, capped.
  const nuMom = Math.min(nuCap, nu0 * 0.02); // mild background + strain handled weakly
  const uTmp = new Float32Array(f.u.length);
  uTmp.set(f.u);
  const vTmp = new Float32Array(f.v.length);
  vTmp.set(f.v);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = grid.wrap ? 0 : 1; i < nx; i++) {
        const iW = grid.nearI(i - 1);
        if (openK && (k < openK[i + j * nx] || k < openK[iW + j * nx])) {
          continue;
        }
        const id = grid.uIdx(i, j, k);
        const iL = grid.uIdx(iW, j, k);
        const iR = grid.uIdx(i + 1, j, k);
        const jB = grid.uIdx(i, grid.nearJ(j - 1), k);
        const jT = grid.uIdx(i, grid.nearJ(j + 1), k);
        const lap =
          (f.u[iR] - 2 * f.u[id] + f.u[iL]) / (dx * dx) +
          (f.u[jT] - 2 * f.u[id] + f.u[jB]) / (dy * dy);
        uTmp[id] = f.u[id] + nuMom * lap * dt;
      }
    }
    for (let j = grid.wrap ? 0 : 1; j < ny; j++) {
      const jS = grid.nearJ(j - 1);
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + j * nx] || k < openK[i + jS * nx])) {
          continue;
        }
        const id = grid.vIdx(i, j, k);
        const iL = grid.vIdx(grid.nearI(i - 1), j, k);
        const iR = grid.vIdx(grid.nearI(i + 1), j, k);
        const jB = grid.vIdx(i, jS, k);
        const jT = grid.vIdx(i, j + 1, k);
        const lap =
          (f.v[iR] - 2 * f.v[id] + f.v[iL]) / (dx * dx) +
          (f.v[jT] - 2 * f.v[id] + f.v[jB]) / (dy * dy);
        vTmp[id] = f.v[id] + nuMom * lap * dt;
      }
    }
  }
  f.u.set(uTmp);
  f.v.set(vTmp);
  joinFaces(grid, f.u, f.v);
}
