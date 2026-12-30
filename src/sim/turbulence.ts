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

  const { u, v } = f;
  const nu = nx + 1;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const at = nu * (j + ny * k);
      const row = nx * (j + (ny + 1) * k);
      const next = row + nx;
      for (let i = 0; i <= nx; i++) {
        const iE = i < nx ? i : grid.nearI(i);
        const iW = i > 0 ? i - 1 : grid.nearI(-1);
        if (openK && (k < openK[iW + j * nx] || k < openK[iE + j * nx])) continue;
        // v at the u-face: average of surrounding v faces
        const vHere =
          0.25 *
          (v[row + iE] - vb[row + iE] +
            (v[next + iE] - vb[next + iE]) +
            (v[row + iW] - vb[row + iW]) +
            (v[next + iW] - vb[next + iW]));
        const u0 = u[at + i] - ub[at + i];
        // Only rotate u here; v is updated on its own faces below.
        u[at + i] = ub[at + i] + a * u0 - b * vHere;
      }
    }
    for (let j = 0; j <= ny; j++) {
      const jN = grid.nearJ(j);
      const jS = grid.nearJ(j - 1);
      const at = nx * (j + (ny + 1) * k);
      const rowN = nu * (jN + ny * k);
      const rowS = nu * (jS + ny * k);
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + jS * nx] || k < openK[i + jN * nx])) continue;
        const n = rowN + i;
        const s = rowS + i;
        const uHere =
          0.25 *
          (u[n] - ub[n] + (u[n + 1] - ub[n + 1]) + (u[s] - ub[s]) + (u[s + 1] - ub[s + 1]));
        const v0 = v[at + i] - vb[at + i];
        v[at + i] = vb[at + i] + b * uHere + a * v0;
      }
    }
  }
}

/** Kept between calls: a level of θ and qv, and the winds being mixed. */
let thTmp = new Float32Array(0);
let qvTmp = new Float32Array(0);
let uTmp = new Float32Array(0);
let vTmp = new Float32Array(0);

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
  const { nx, ny, nz, dx, dy, dz, lv } = grid;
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
  if (thTmp.length !== nxny) {
    thTmp = new Float32Array(nxny);
    qvTmp = new Float32Array(nxny);
  }
  const { theta, qv, u, v, w } = f;
  const dx2 = dx * dx;
  const dy2 = dy * dy;

  for (let k = 0; k < nz; k++) {
    const plane = k * nxny;
    const h = lv.h[k];
    // Thin layers hold smaller eddies.
    const thin = Math.min(1, h / dz) ** 2;
    const hUp = lv.hw[k + 1];
    const hDown = lv.hw[k];
    const up = k < nz - 1 ? nxny : 0;
    const down = k > 0 ? nxny : 0;
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      const south = plane + grid.nearJ(j - 1) * nx;
      const north = plane + grid.nearJ(j + 1) * nx;
      const uRow = (nx + 1) * (j + ny * k);
      const vRow = nx * (j + (ny + 1) * k);
      for (let i = 0; i < nx; i++) {
        const id = row + i;
        const c = plane + id;
        const th = theta[c];
        const q = qv[c];
        if (openK && k < openK[id]) {
          thTmp[id] = th;
          qvTmp[id] = q;
          continue;
        }
        const west = i > 0 ? c - 1 : plane + row + grid.nearI(-1);
        const east = i < nx - 1 ? c + 1 : plane + row + grid.nearI(nx);
        const du = (u[uRow + i + 1] - u[uRow + i]) / dx;
        const dv = (v[vRow + nx + i] - v[vRow + i]) / dy;
        const dw = (w[c + nxny] - w[c]) / h;
        const strain = Math.sqrt(2 * (du * du + dv * dv + dw * dw) + 1e-12);
        const kh = Math.min(nuCap, nu0 * strain) / PR;
        const kv = (Math.min(nuCap, nuV * strain) / PR) * thin;
        const ax = kh / dx2;
        const ay = kh / dy2;
        const az = kv / h;
        const fx = ax * (theta[east] - 2 * th + theta[west]);
        const fy = ay * (theta[north + i] - 2 * th + theta[south + i]);
        const fz = az * ((theta[c + up] - th) / hUp - (th - theta[c - down]) / hDown);
        thTmp[id] = th + (fx + fy + fz) * dt;

        const qx = ax * (qv[east] - 2 * q + qv[west]);
        const qy = ay * (qv[north + i] - 2 * q + qv[south + i]);
        const qz = az * ((qv[c + up] - q) / hUp - (q - qv[c - down]) / hDown);
        qvTmp[id] = Math.max(0, q + (qx + qy + qz) * dt);
      }
    }
    theta.set(thTmp, plane);
    qv.set(qvTmp, plane);
  }

  // Momentum diffusion on u/v faces, capped.
  const nuMom = Math.min(nuCap, nu0 * 0.02); // mild background + strain handled weakly
  if (uTmp.length !== u.length || vTmp.length !== v.length) {
    uTmp = new Float32Array(u.length);
    vTmp = new Float32Array(v.length);
  }
  uTmp.set(u);
  vTmp.set(v);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const at = (nx + 1) * (j + ny * k);
      const south = (nx + 1) * (grid.nearJ(j - 1) + ny * k);
      const north = (nx + 1) * (grid.nearJ(j + 1) + ny * k);
      for (let i = grid.wrap ? 0 : 1; i < nx; i++) {
        const iW = i > 0 ? i - 1 : grid.nearI(-1);
        if (openK && (k < openK[i + j * nx] || k < openK[iW + j * nx])) continue;
        const here = u[at + i];
        const lap =
          (u[at + i + 1] - 2 * here + u[at + iW]) / dx2 +
          (u[north + i] - 2 * here + u[south + i]) / dy2;
        uTmp[at + i] = here + nuMom * lap * dt;
      }
    }
    for (let j = grid.wrap ? 0 : 1; j < ny; j++) {
      const jS = grid.nearJ(j - 1);
      const at = nx * (j + (ny + 1) * k);
      const south = nx * (jS + (ny + 1) * k);
      for (let i = 0; i < nx; i++) {
        if (openK && (k < openK[i + j * nx] || k < openK[i + jS * nx])) continue;
        const here = v[at + i];
        const west = at + (i > 0 ? i - 1 : grid.nearI(-1));
        const east = at + (i < nx - 1 ? i + 1 : grid.nearI(nx));
        const lap =
          (v[east] - 2 * here + v[west]) / dx2 +
          (v[at + nx + i] - 2 * here + v[south + i]) / dy2;
        vTmp[at + i] = here + nuMom * lap * dt;
      }
    }
  }
  f.u.set(uTmp);
  f.v.set(vTmp);
  joinFaces(grid, f.u, f.v);
}
