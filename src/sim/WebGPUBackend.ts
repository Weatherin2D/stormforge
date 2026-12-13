/**
 * WebGPU compute backend implementing `SimBackend`.
 *
 * Phase 2 scaffold: ports the Arakawa C-grid dynamical core (buoyancy, velocity
 * advection, pressure projection, scalar advection) to WGSL compute shaders.
 * Physics tendencies (radiation, microphysics, BL, synoptic) run on the CPU by
 * mirroring field state, keeping the `step(dt)` contract identical to the CPU
 * `FluidSolver`.
 *
 * Buffer layout mirrors the C-grid exactly (i fastest, cell-centred scalars,
 * u/v/w on faces) so face offsets translate one-to-one to WGSL.
 *
 * `step(dt)` is async (GPU dispatch + readback). It satisfies the
 * `SimBackend.step(dt): void` contract because callers may ignore the returned
 * promise; async callers can `await` it for synchronized readback.
 */

import { Grid3D } from "./Grid3D";
import type { SimBackend, SolverKind, HydrostaticMode } from "./SimBackend";
import {
  SimFields,
  createFields,
  InitOptions,
  initFromSounding,
  spawnInitBubble,
} from "./InitFromSounding";
import { SoundingLevel } from "./thermo";
import { domainMotionFromProfile } from "./sounding";
import {
  RadiationOptions,
  DEFAULT_RADIATION,
  solarStatus,
  SolarStatus,
  buildLandMask,
} from "./SurfaceRadiation";
import { exnerFromP, qsat, TFromTheta } from "./thermo";
import { stepColdMicrophysics } from "./coldMicrophysics";
import { getActiveSynoptic, advanceSynoptic, setActiveSynoptic } from "./synoptic";
import type { SynopticSetup } from "./synoptic";
import {
  defaultBoundarySoundings,
  setActiveBoundarySoundings,
  type BoundarySoundingSetup,
} from "./boundarySoundings";
import { applySynopticPattern } from "./synopticForcing";
import { stepSlowColumnPhysics } from "./boundaryLayer";
import { WebGPUDevice } from "./WebGPUDevice";
import type { LightningStrike } from "./FluidSolver";
import { rollProxyLightning, sampleProxyLightning } from "./proxyLightning";
import type { StormLightningMemory } from "./lightningStorms";
import { volumeDisplaySize } from "./Grid3D";
import { bindColumnFloor, bindSurfaceDraw } from "./surface";
import {
  MapProductId,
  packLightning,
  packMapProduct as packMapProductRGBA,
} from "./mapProducts";
import { isPlannedProduct, packPlannedProduct } from "./mapPlanned";
import {
  warmSatWgsl,
  warmKesslerWgsl,
  packVolumeWgsl,
  columnStatsWgsl,
  coldMicroWgsl,
  advectColdWgsl,
} from "./webgpuWarmPack";
import { setupNeedsCpu, type SurfaceSpec } from "./surface";

const TILE_X = 16;
const TILE_Y = 16;
const G = 9.81;

/** Uniform block: 16 f32s = 64 bytes (16-aligned). */
const UNIFORM_COUNT = 16;

// ── WGSL kernels ──────────────────────────────────────────────────────────

const paramsDecl = /* wgsl */ `
struct Params {
  nx: f32, ny: f32, nz: f32,
  dx: f32, dy: f32, dz: f32,
  invDx: f32, invDy: f32, invDz: f32,
  dt: f32, invDt: f32, g: f32,
  nxPlus1: f32, nyPlus1: f32, nzPlus1: f32,
  nxny: f32,
};

[[group(0), binding(0)]] var<uniform> par: Params;
`;

const buoyancyWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> theta: array<f32>;
[[group(1), binding(1)]] var<storage, read> qv: array<f32>;
[[group(1), binding(2)]] var<storage, read> qc: array<f32>;
[[group(1), binding(3)]] var<storage, read> qr: array<f32>;
[[group(1), binding(4)]] var<storage, read> theta0: array<f32>;
[[group(1), binding(5)]] var<storage, read> qv0: array<f32>;
[[group(1), binding(6)]] var<storage, read_write> w: array<f32>;

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y})]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) return;
  let dt = par.dt;
  let g = par.g;
  for (var k: i32 = 1; k < nz; k++) {
    let th0a = theta0[k - 1];
    let th0b = theta0[k];
    let qv0a = qv0[k - 1];
    let qv0b = qv0[k];
    let thv0 = 0.5 * (th0a * (1.0 + 0.608 * qv0a) + th0b * (1.0 + 0.608 * qv0b));
    let ida = i + nx * (j + ny * (k - 1));
    let idb = i + nx * (j + ny * k);
    let tha = theta[ida];
    let thb = theta[idb];
    let qva = qv[ida];
    let qvb = qv[idb];
    let thv = 0.5 * (tha * (1.0 + 0.608 * qva) + thb * (1.0 + 0.608 * qvb));
    let qcc = 0.5 * (qc[ida] + qc[idb]);
    let qrr = 0.5 * (qr[ida] + qr[idb]);
    let buoy = g * ((thv - thv0) / max(1.0, thv0) - qcc - 1.6 * qrr);
    let wid = i + nx * (j + ny * k);
    w[wid] = w[wid] + buoy * dt;
  }
}
`;

const advectUWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> u: array<f32>;
[[group(1), binding(1)]] var<storage, read> v: array<f32>;
[[group(1), binding(2)]] var<storage, read> w: array<f32>;
[[group(1), binding(3)]] var<storage, read_write> uOut: array<f32>;

fn sampleU(arr: array<f32>, nxu: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
  let xx = min(f32(nxu) - 1.001, max(0.0, x));
  let yy = min(f32(ny) - 1.001, max(0.0, y));
  let zz = min(f32(nz) - 1.001, max(0.0, z));
  let i0 = i32(xx);
  let j0 = i32(yy);
  let k0 = i32(zz);
  let i1 = min(nxu - 1, i0 + 1);
  let j1 = min(ny - 1, j0 + 1);
  let k1 = min(nz - 1, k0 + 1);
  let fx = xx - f32(i0);
  let fy = yy - f32(j0);
  let fz = zz - f32(k0);
  let c000 = arr[i0 + nxu * (j0 + ny * k0)];
  let c100 = arr[i1 + nxu * (j0 + ny * k0)];
  let c010 = arr[i0 + nxu * (j1 + ny * k0)];
  let c110 = arr[i1 + nxu * (j1 + ny * k0)];
  let c001 = arr[i0 + nxu * (j0 + ny * k1)];
  let c101 = arr[i1 + nxu * (j0 + ny * k1)];
  let c011 = arr[i0 + nxu * (j1 + ny * k1)];
  let c111 = arr[i1 + nxu * (j1 + ny * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nxu = i32(par.nxPlus1);
  if (i >= nxu || j >= ny || k >= nz) return;
  let id = i + nxu * (j + ny * k);
  let uc = u[id];
  let vc: f32;
  let wc: f32;
  if (i == 0) {
    vc = 0.5 * (v[0 + nx * (j + ny * k)] + v[0 + nx * (j + 1 + ny * k)]);
    wc = 0.5 * (w[0 + nx * (j + ny * k)] + w[0 + nx * (j + ny * (k + 1))]);
  } else if (i == nx) {
    vc = 0.5 * (v[(nx - 1) + nx * (j + ny * k)] + v[(nx - 1) + nx * (j + 1 + ny * k)]);
    wc = 0.5 * (w[(nx - 1) + nx * (j + ny * k)] + w[(nx - 1) + nx * (j + ny * (k + 1))]);
  } else {
    vc = 0.25 * (v[(i - 1) + nx * (j + ny * k)] + v[i + nx * (j + ny * k)] +
                 v[(i - 1) + nx * (j + 1 + ny * k)] + v[i + nx * (j + 1 + ny * k)]);
    wc = 0.25 * (w[(i - 1) + nx * (j + ny * k)] + w[i + nx * (j + ny * k)] +
                 w[(i - 1) + nx * (j + ny * (k + 1))] + w[i + nx * (j + ny * (k + 1))]);
  }
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) / par.dz;
  if (x < 0.0 || x > f32(nx)) {
    uOut[id] = 0.0;
  } else {
    uOut[id] = sampleU(u, nxu, ny, nz, x, y, z);
  }
}
`;

const advectVWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> u: array<f32>;
[[group(1), binding(1)]] var<storage, read> v: array<f32>;
[[group(1), binding(2)]] var<storage, read> w: array<f32>;
[[group(1), binding(3)]] var<storage, read_write> vOut: array<f32>;

fn sampleV(arr: array<f32>, nx: i32, nyv: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
  let xx = min(f32(nx) - 1.001, max(0.0, x));
  let yy = min(f32(nyv) - 1.001, max(0.0, y));
  let zz = min(f32(nz) - 1.001, max(0.0, z));
  let i0 = i32(xx);
  let j0 = i32(yy);
  let k0 = i32(zz);
  let i1 = min(nx - 1, i0 + 1);
  let j1 = min(nyv - 1, j0 + 1);
  let k1 = min(nz - 1, k0 + 1);
  let fx = xx - f32(i0);
  let fy = yy - f32(j0);
  let fz = zz - f32(k0);
  let c000 = arr[i0 + nx * (j0 + nyv * k0)];
  let c100 = arr[i1 + nx * (j0 + nyv * k0)];
  let c010 = arr[i0 + nx * (j1 + nyv * k0)];
  let c110 = arr[i1 + nx * (j1 + nyv * k0)];
  let c001 = arr[i0 + nx * (j0 + nyv * k1)];
  let c101 = arr[i1 + nx * (j0 + nyv * k1)];
  let c011 = arr[i0 + nx * (j1 + nyv * k1)];
  let c111 = arr[i1 + nx * (j1 + nyv * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nyv = i32(par.nyPlus1);
  if (i >= nx || j >= nyv || k >= nz) return;
  let id = i + nx * (j + nyv * k);
  let vc = v[id];
  let uc: f32;
  let wc: f32;
  if (j == 0) {
    uc = 0.5 * (u[0 + i32(par.nxPlus1) * (0 + ny * k)] + u[1 + i32(par.nxPlus1) * (0 + ny * k)]);
    wc = 0.5 * (w[0 + nx * (0 + ny * k)] + w[0 + nx * (0 + ny * (k + 1))]);
  } else if (j == ny) {
    uc = 0.5 * (u[0 + i32(par.nxPlus1) * ((ny - 1) + ny * k)] + u[1 + i32(par.nxPlus1) * ((ny - 1) + ny * k)]);
    wc = 0.5 * (w[0 + nx * ((ny - 1) + ny * k)] + w[0 + nx * ((ny - 1) + ny * (k + 1))]);
  } else {
    uc = 0.25 * (u[0 + i32(par.nxPlus1) * ((j - 1) + ny * k)] + u[1 + i32(par.nxPlus1) * ((j - 1) + ny * k)] +
                 u[0 + i32(par.nxPlus1) * (j + ny * k)] + u[1 + i32(par.nxPlus1) * (j + ny * k)]);
    wc = 0.25 * (w[0 + nx * ((j - 1) + ny * k)] + w[0 + nx * (j + ny * k)] +
                 w[0 + nx * ((j - 1) + ny * (k + 1))] + w[0 + nx * (j + ny * (k + 1))]);
  }
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) / par.dz;
  if (y < 0.0 || y > f32(ny)) {
    vOut[id] = 0.0;
  } else {
    vOut[id] = sampleV(v, nx, nyv, nz, x, y, z);
  }
}
`;

const advectWWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> u: array<f32>;
[[group(1), binding(1)]] var<storage, read> v: array<f32>;
[[group(1), binding(2)]] var<storage, read> w: array<f32>;
[[group(1), binding(3)]] var<storage, read_write> wOut: array<f32>;

fn sampleW(arr: array<f32>, nx: i32, ny: i32, nzw: i32, x: f32, y: f32, z: f32) -> f32 {
  let xx = min(f32(nx) - 1.001, max(0.0, x));
  let yy = min(f32(ny) - 1.001, max(0.0, y));
  let zz = min(f32(nzw) - 1.001, max(0.0, z));
  let i0 = i32(xx);
  let j0 = i32(yy);
  let k0 = i32(zz);
  let i1 = min(nx - 1, i0 + 1);
  let j1 = min(ny - 1, j0 + 1);
  let k1 = min(nzw - 1, k0 + 1);
  let fx = xx - f32(i0);
  let fy = yy - f32(j0);
  let fz = zz - f32(k0);
  let c000 = arr[i0 + nx * (j0 + ny * k0)];
  let c100 = arr[i1 + nx * (j0 + ny * k0)];
  let c010 = arr[i0 + nx * (j1 + ny * k0)];
  let c110 = arr[i1 + nx * (j1 + ny * k0)];
  let c001 = arr[i0 + nx * (j0 + ny * k1)];
  let c101 = arr[i1 + nx * (j0 + ny * k1)];
  let c011 = arr[i0 + nx * (j1 + ny * k1)];
  let c111 = arr[i1 + nx * (j1 + ny * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nzw = i32(par.nzPlus1);
  if (i >= nx || j >= ny || k >= nzw) return;
  let id = i + nx * (j + ny * k);
  if (k == 0 || k == nz) {
    wOut[id] = 0.0;
    return;
  }
  let wc = w[id];
  let uc = 0.25 * (u[i + i32(par.nxPlus1) * (j + ny * (k - 1))] +
                   u[(i + 1) + i32(par.nxPlus1) * (j + ny * (k - 1))] +
                   u[i + i32(par.nxPlus1) * (j + ny * k)] +
                   u[(i + 1) + i32(par.nxPlus1) * (j + ny * k)]);
  let vc = 0.25 * (v[i + nx * (j + i32(par.nyPlus1) * (k - 1))] +
                   v[i + nx * (j + 1 + i32(par.nyPlus1) * (k - 1))] +
                   v[i + nx * (j + i32(par.nyPlus1) * k)] +
                   v[i + nx * (j + 1 + i32(par.nyPlus1) * k)]);
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) / par.dz;
  if (x < 0.0 || x > f32(nx - 1) || y < 0.0 || y > f32(ny - 1)) {
    wOut[id] = 0.0;
  } else {
    wOut[id] = sampleW(w, nx, ny, nzw, x, y, z);
  }
}
`;

const fillDivWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> u: array<f32>;
[[group(1), binding(1)]] var<storage, read> v: array<f32>;
[[group(1), binding(2)]] var<storage, read> w: array<f32>;
[[group(1), binding(3)]] var<storage, read> rho0: array<f32>;
[[group(1), binding(4)]] var<storage, read> rho0w: array<f32>;
[[group(1), binding(5)]] var<storage, read_write> div: array<f32>;

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) return;
  let id = i + nx * (j + ny * k);
  let rho = rho0[k];
  let rhowB = rho0w[k];
  let rhowT = rho0w[k + 1];
  let invDx = par.invDx;
  let invDy = par.invDy;
  let invDz = par.invDz;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let du = rho * (u[(i + 1) + nu * (j + ny * k)] - u[i + nu * (j + ny * k)]) * invDx;
  let dv = rho * (v[i + nx * (j + 1 + nv * k)] - v[i + nx * (j + nv * k)]) * invDy;
  let dw = (rhowT * w[i + nx * (j + ny * (k + 1))] - rhowB * w[i + nx * (j + ny * k)]) * invDz;
  let kin = du + dv + dw;
  div[id] = kin * par.invDt;
}
`;

const pressureJacobiWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read_write> p: array<f32>;
[[group(1), binding(1)]] var<storage, read> rhs: array<f32>;
[[group(1), binding(2)]] var<storage, read> rho0: array<f32>;
[[group(1), binding(3)]] var<storage, read> rho0w: array<f32>;
[[group(1), binding(4)]] var<storage, read_write> pNext: array<f32>;

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) return;
  let id = i + nx * (j + ny * k);
  let rho = rho0[k];
  let rhowB = rho0w[k];
  let rhowT = rho0w[k + 1];
  let dx2 = par.dx * par.dx;
  let dy2 = par.dy * par.dy;
  let dz2 = par.dz * par.dz;
  let diag = (2.0 * rho) / dx2 + (2.0 * rho) / dy2 + rhowT / dz2 + rhowB / dz2;
  let invDiag = 1.0 / diag;
  let rhoDx = rho / dx2;
  let rhoDy = rho / dy2;
  let rT = rhowT / dz2;
  let rB = rhowB / dz2;
  let ip = min(i + 1, nx - 1);
  let im = max(i - 1, 0);
  let jp = min(j + 1, ny - 1);
  let jm = max(j - 1, 0);
  let kp = min(k + 1, nz - 1);
  let km = max(k - 1, 0);
  let sum =
    rhoDx * (p[id + 1] + p[id - 1]) +
    rhoDy * (p[i + nx * (jp + ny * k)] + p[i + nx * (jm + ny * k)]) +
    rT * p[i + nx * (j + ny * kp)] +
    rB * p[i + nx * (j + ny * km)];
  pNext[id] = (sum - rhs[id]) * invDiag;
}
`;

const correctVelWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> p: array<f32>;
[[group(1), binding(1)]] var<storage, read> rho0: array<f32>;
[[group(1), binding(2)]] var<storage, read_write> u: array<f32>;
[[group(1), binding(3)]] var<storage, read_write> v: array<f32>;
[[group(1), binding(4)]] var<storage, read_write> w: array<f32>;

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) return;
  let base = i + nx * (j + ny * k);
  let rho = rho0[k];
  let invDx = par.invDx;
  let invDy = par.invDy;
  let invDz = par.invDz;
  let dt = par.dt;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  if (i > 0 && i < nx) {
    let uid = i - 1 + nu * (j + ny * k);
    let grad = (p[base] - p[base - 1]) * invDx;
    u[uid] = u[uid] - grad * dt / rho;
  }
  if (j > 0 && j < ny) {
    let vid = i + nx * ((j - 1) + nv * k);
    let grad = (p[base] - p[base - nx]) * invDy;
    v[vid] = v[vid] - grad * dt / rho;
  }
  if (k > 0 && k < nz) {
    let wid = i + nx * (j + ny * (k - 1));
    let grad = (p[base] - p[base - nx * ny]) * invDz;
    w[wid] = w[wid] - grad * dt / rho;
  }
}
`;

const advectScalarsWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> u: array<f32>;
[[group(1), binding(1)]] var<storage, read> v: array<f32>;
[[group(1), binding(2)]] var<storage, read> w: array<f32>;
[[group(1), binding(3)]] var<storage, read> theta: array<f32>;
[[group(1), binding(4)]] var<storage, read> qv: array<f32>;
[[group(1), binding(5)]] var<storage, read> qc: array<f32>;
[[group(1), binding(6)]] var<storage, read> qr: array<f32>;
[[group(1), binding(7)]] var<storage, read> theta0: array<f32>;
[[group(1), binding(8)]] var<storage, read> qv0: array<f32>;
[[group(1), binding(9)]] var<storage, read_write> thetaOut: array<f32>;
[[group(1), binding(10)]] var<storage, read_write> qvOut: array<f32>;
[[group(1), binding(11)]] var<storage, read_write> qcOut: array<f32>;
[[group(1), binding(12)]] var<storage, read_write> qrOut: array<f32>;

fn trilinear(arr: array<f32>, nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
  let xx = min(f32(nx) - 1.001, max(0.0, x));
  let yy = min(f32(ny) - 1.001, max(0.0, y));
  let zz = min(f32(nz) - 1.001, max(0.0, z));
  let i0 = i32(xx);
  let j0 = i32(yy);
  let k0 = i32(zz);
  let i1 = min(nx - 1, i0 + 1);
  let j1 = min(ny - 1, j0 + 1);
  let k1 = min(nz - 1, k0 + 1);
  let fx = xx - f32(i0);
  let fy = yy - f32(j0);
  let fz = zz - f32(k0);
  let nxny = nx * ny;
  let row0 = j0 * nx;
  let row1 = j1 * nx;
  let k0b = k0 * nxny;
  let k1b = k1 * nxny;
  let c000 = arr[i0 + row0 + k0b];
  let c100 = arr[i1 + row0 + k0b];
  let c010 = arr[i0 + row1 + k0b];
  let c110 = arr[i1 + row1 + k0b];
  let c001 = arr[i0 + row0 + k1b];
  let c101 = arr[i1 + row0 + k1b];
  let c011 = arr[i0 + row1 + k1b];
  let c111 = arr[i1 + row1 + k1b];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

[[stage(compute), workgroup_size(${TILE_X}, ${TILE_Y}, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) return;
  let id = i + nx * (j + ny * k);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let uu = 0.5 * (u[i + nu * (j + ny * k)] + u[(i + 1) + nu * (j + ny * k)]);
  let vv = 0.5 * (v[i + nx * (j + nv * k)] + v[i + nx * (j + 1 + nv * k)]);
  let ww = 0.5 * (w[i + nx * (j + ny * k)] + w[i + nx * (j + ny * (k + 1))]);
  let x = f32(i) - uu * par.invDx;
  let y = f32(j) - vv * par.invDy;
  let z = f32(k) - ww * par.invDz;
  let xMax = f32(nx - 1);
  let yMax = f32(ny - 1);
  if (x < 0.0 || x > xMax || y < 0.0 || y > yMax) {
    thetaOut[id] = theta0[k];
    qvOut[id] = qv0[k];
    qcOut[id] = 0.0;
    qrOut[id] = 0.0;
   } else {
     thetaOut[id] = trilinear(theta, nx, ny, nz, x, y, z);
     qvOut[id] = trilinear(qv, nx, ny, nz, x, y, z);
     qcOut[id] = trilinear(qc, nx, ny, nz, x, y, z);
     qrOut[id] = trilinear(qr, nx, ny, nz, x, y, z);
   }
   // Cap per-step theta change to avoid localized transients.
   let _prev = theta[id];
   let _d = thetaOut[id] - _prev;
   if (_d > 3.0) { thetaOut[id] = _prev + 3.0; }
   else if (_d < -3.0) { thetaOut[id] = _prev - 3.0; }
}
`;

const copyWgsl = /* wgsl */ `
${paramsDecl}
[[group(1), binding(0)]] var<storage, read> src: array<f32>;
[[group(1), binding(1)]] var<storage, read_write> dst: array<f32>;

[[stage(compute), workgroup_size(64, 1, 1)]]
fn main([[builtin(global_invocation_id)]] id: vec3<u32>) {
  let idx = i32(id.x);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let n = nx * ny * nz;
  if (idx >= n) return;
  dst[idx] = src[idx];
}
`;

// ── Backend ───────────────────────────────────────────────────────────────

interface KernelSpec {
  wgsl: string;
  entry: string;
  storage: { binding: number; readonly: boolean }[];
}

const KERNELS: Record<string, KernelSpec> = {
  buoyancy: { wgsl: buoyancyWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  advectU: { wgsl: advectUWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false },
  ]},
  advectV: { wgsl: advectVWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false },
  ]},
  advectW: { wgsl: advectWWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false },
  ]},
  fillDiv: { wgsl: fillDivWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: false },
  ]},
  jacobi: { wgsl: pressureJacobiWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  correctVel: { wgsl: correctVelWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false }, { binding: 3, readonly: false }, { binding: 4, readonly: false },
  ]},
  advectScalars: { wgsl: advectScalarsWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true }, { binding: 6, readonly: true },
    { binding: 7, readonly: true }, { binding: 8, readonly: true },
    { binding: 9, readonly: false }, { binding: 10, readonly: false }, { binding: 11, readonly: false }, { binding: 12, readonly: false },
  ]},
  copy: { wgsl: copyWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  warmSat: { wgsl: warmSatWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true },
    { binding: 2, readonly: false }, { binding: 3, readonly: false }, { binding: 4, readonly: false },
  ]},
  warmKessler: { wgsl: warmKesslerWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: false }, { binding: 5, readonly: false }, { binding: 6, readonly: false },
  ]},
  packVolume: { wgsl: packVolumeWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  columnStats: { wgsl: columnStatsWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  coldMicro: { wgsl: coldMicroWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: false }, { binding: 5, readonly: false },
    { binding: 6, readonly: false }, { binding: 7, readonly: false }, { binding: 8, readonly: false },
    { binding: 9, readonly: false }, { binding: 10, readonly: false },
  ]},
  advectCold: { wgsl: advectColdWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
    { binding: 7, readonly: false }, { binding: 8, readonly: false }, { binding: 9, readonly: false },
    { binding: 10, readonly: false },
  ]},
};

/**
 * Live WebGPU gate. Kept off for shipping: several compute kernels bind more
 * storage buffers than the WebGPU minimum (8) / common desktop limit (~10),
 * so dispatches fail validation and the sim never forms cloud. Re-enable only
 * after kernels are packed to ≤8 storage bindings and a cloud-forming smoke
 * passes in-browser.
 */
export const LIVE_WEBGPU_ENABLED = false;

/**
 * Storm-scale flat domains *may* run on WebGPU when LIVE_WEBGPU_ENABLED;
 * hydrostatic / painted terrain / nest stay on the CPU FluidSolver.
 */
export function preferWebGpuSolver(
  grid: { dx: number; dy: number },
  hydrostatic: HydrostaticMode,
  surface?: SurfaceSpec | null,
): boolean {
  if (!LIVE_WEBGPU_ENABLED) return false;
  const isHydro =
    hydrostatic === "on" ||
    (hydrostatic === "auto" && Math.min(grid.dx, grid.dy) > 4000);
  if (isHydro) return false;
  if (surface?.nest) return false;
  if (setupNeedsCpu(surface)) return false;
  return true;
}

export class WebGPUBackend implements SimBackend {
  readonly kind: SolverKind = "gpu";
  grid: Grid3D;
  get displayGrid(): Grid3D {
    return this.grid;
  }
  fields: SimFields;
  time = 0;
  stepCount = 0;
  clockPaused = false;
  radiation: RadiationOptions = { ...DEFAULT_RADIATION };
  vorticityStrength = 0;
  hydrostatic: HydrostaticMode = "auto";
  private followStorm = false;
  private stormLightningMemory: StormLightningMemory[] = [];
  private lightningActivity: Float32Array = new Float32Array(0);
  private frameU = 0;
  private frameV = 0;
  private groundEast = 0;
  private groundNorth = 0;

  private device: WebGPUDevice | null = null;
  private b: {
    theta: GPUBuffer; qv: GPUBuffer; qc: GPUBuffer; qr: GPUBuffer; p: GPUBuffer;
    qi: GPUBuffer; qs: GPUBuffer; qg: GPUBuffer; qh: GPUBuffer;
    u: GPUBuffer; v: GPUBuffer; w: GPUBuffer;
    thetaNext: GPUBuffer; qvNext: GPUBuffer; qcNext: GPUBuffer; qrNext: GPUBuffer;
    qiNext: GPUBuffer; qsNext: GPUBuffer; qgNext: GPUBuffer; qhNext: GPUBuffer;
    uNext: GPUBuffer; vNext: GPUBuffer; wNext: GPUBuffer;
    div: GPUBuffer; pNext: GPUBuffer;
    theta0: GPUBuffer; qv0: GPUBuffer; p0: GPUBuffer; rho0: GPUBuffer; rho0w: GPUBuffer;
    u0: GPUBuffer; v0: GPUBuffer; exner: GPUBuffer;
    uniforms: GPUBuffer; packUniforms: GPUBuffer;
    packBuf: GPUBuffer; colStats: GPUBuffer;
    packReadback: GPUBuffer; statsReadback: GPUBuffer;
    /** Full-field readback kept for optional debug / hybrid nest sync. */
    readback: GPUBuffer;
  } | null = null;
  private pipe: Map<string, GPUComputePipeline> = new Map();
  private storLayout: Map<string, GPUBindGroupLayout> = new Map();
  private unifLayout: GPUBindGroupLayout | null = null;
  private unifBG: GPUBindGroup | null = null;
  private packUnifBG: GPUBindGroup | null = null;
  private packUnifLayout: GPUBindGroupLayout | null = null;
  private ready = false;
  private initError: string | null = null;
  private readyResolve!: () => void;
  private readonly readyPromise: Promise<void>;
  /** Cached display pack from last syncDisplay(). */
  private packCache: Uint8Array | null = null;
  private packCacheNx = 0;
  private packCacheNy = 0;
  private packCacheNz = 0;
  private statsCache = { cloudMax: 0, rainMax: 0, cloudMass: 0 };
  private packDirty = true;
  /** When true, step() also mirrors full fields to CPU (hybrid nest / debug). */
  fullReadback = false;

  constructor() {
    this.grid = { nx: 8, ny: 8, nz: 8, zTop: 2000, xExtent: 8000, yExtent: 8000, xyExtent: 8000, dx: 1000, dy: 1000, dz: 250, n: 512, nu: 576, nv: 576, nw: 576 } as unknown as Grid3D;
    this.fields = createFields(this.grid);
    this.readyPromise = new Promise((resolve) => {
      this.readyResolve = resolve;
    });
    void this.init();
  }

  get available(): boolean { return this.ready && this.device !== null; }
  get initFailure(): string | null { return this.initError; }

  /** Resolves once WebGPU device init completes (success or failure). */
  async whenReady(): Promise<void> {
    await this.readyPromise;
  }

  private async init(): Promise<void> {
    const dev = await WebGPUDevice.request();
    if (!dev) { this.initError = "WebGPU not available"; this.ready = false; this.readyResolve(); return; }
    this.device = dev;
    this.ready = true;
    this.readyResolve();
  }

  private dev(): WebGPUDevice {
    if (!this.device) throw new Error("WebGPU device not ready");
    return this.device;
  }

  private n(): number { return this.grid.n; }
  private byteLen(count: number): number { return count * 4; }

  private allocBuffers(g: Grid3D) {
    const d = this.dev();
    const maxBuf = Math.min(d.limits.maxBufferSize, d.limits.maxStorageBufferBindingSize);
    const mk = (count: number, label: string): GPUBuffer | null => {
      const bytes = this.byteLen(count);
      if (bytes > maxBuf) {
        this.initError = `${label} buffer ${bytes} bytes exceeds device limit ${maxBuf} bytes — grid too large for WebGPU backend`;
        return null;
      }
      return d.createBuffer(bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    };
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz);
    const packCount = disp.nx * disp.ny * disp.nz; // u32 RGBA
    const colCount = g.nx * g.ny; // vec4 per column → 4 f32
    const totalReadback = 5 * g.n + g.nu + g.nv + g.nw;
    const readback = d.createReadbackBuffer(this.byteLen(totalReadback));
    const packReadback = d.createReadbackBuffer(packCount * 4);
    const statsReadback = d.createReadbackBuffer(this.byteLen(colCount * 4));
    if (this.byteLen(totalReadback) > maxBuf) {
      this.initError = `Readback buffer ${this.byteLen(totalReadback)} bytes exceeds device limit ${maxBuf} bytes — grid too large for WebGPU backend`;
      return null;
    }
    const theta = mk(g.n, "theta");
    if (!theta) return null;
    return {
      theta, qv: mk(g.n, "qv")!, qc: mk(g.n, "qc")!, qr: mk(g.n, "qr")!, p: mk(g.n, "p")!,
      qi: mk(g.n, "qi")!, qs: mk(g.n, "qs")!, qg: mk(g.n, "qg")!, qh: mk(g.n, "qh")!,
      u: mk(g.nu, "u")!, v: mk(g.nv, "v")!, w: mk(g.nw, "w")!,
      thetaNext: mk(g.n, "thetaNext")!, qvNext: mk(g.n, "qvNext")!, qcNext: mk(g.n, "qcNext")!, qrNext: mk(g.n, "qrNext")!,
      qiNext: mk(g.n, "qiNext")!, qsNext: mk(g.n, "qsNext")!, qgNext: mk(g.n, "qgNext")!, qhNext: mk(g.n, "qhNext")!,
      uNext: mk(g.nu, "uNext")!, vNext: mk(g.nv, "vNext")!, wNext: mk(g.nw, "wNext")!,
      div: mk(g.n, "div")!, pNext: mk(g.n, "pNext")!,
      theta0: mk(g.nz, "theta0")!, qv0: mk(g.nz, "qv0")!, p0: mk(g.nz, "p0")!, rho0: mk(g.nz, "rho0")!, rho0w: mk(g.nz + 1, "rho0w")!,
      u0: mk(g.nz, "u0")!, v0: mk(g.nz, "v0")!, exner: mk(g.nz, "exner")!,
      uniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      packUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      packBuf: mk(packCount, "pack")!,
      colStats: mk(colCount * 4, "colStats")!,
      packReadback,
      statsReadback,
      readback,
    };
  }

  private writeBuffer(buf: GPUBuffer, data: Float32Array): void {
    this.dev().queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
  }

  private uploadFields(fields: SimFields, g: Grid3D, b: NonNullable<typeof this.b>): void {
    this.writeBuffer(b.theta, fields.theta);
    this.writeBuffer(b.qv, fields.qv);
    this.writeBuffer(b.qc, fields.qc);
    this.writeBuffer(b.qr, fields.qr);
    this.writeBuffer(b.p, fields.p);
    this.writeBuffer(b.qi, fields.qi);
    this.writeBuffer(b.qs, fields.qs);
    this.writeBuffer(b.qg, fields.qg);
    this.writeBuffer(b.qh, fields.qh);
    this.writeBuffer(b.u, fields.u);
    this.writeBuffer(b.v, fields.v);
    this.writeBuffer(b.w, fields.w);
    this.writeBuffer(b.thetaNext, fields.theta);
    this.writeBuffer(b.qvNext, fields.qv);
    this.writeBuffer(b.qcNext, fields.qc);
    this.writeBuffer(b.qrNext, fields.qr);
    this.writeBuffer(b.qiNext, fields.qi);
    this.writeBuffer(b.qsNext, fields.qs);
    this.writeBuffer(b.qgNext, fields.qg);
    this.writeBuffer(b.qhNext, fields.qh);
    this.writeBuffer(b.uNext, fields.u);
    this.writeBuffer(b.vNext, fields.v);
    this.writeBuffer(b.wNext, fields.w);
    this.writeBuffer(b.theta0, fields.theta0);
    this.writeBuffer(b.qv0, fields.qv0);
    this.writeBuffer(b.p0, fields.p0);
    this.writeBuffer(b.rho0, fields.rho0);
    this.writeBuffer(b.rho0w, fields.rho0w);
    this.writeBuffer(b.u0, fields.u0);
    this.writeBuffer(b.v0, fields.v0);
    const exner = new Float32Array(g.nz);
    for (let k = 0; k < g.nz; k++) exner[k] = exnerFromP(fields.p0[k]);
    this.writeBuffer(b.exner, exner);
  }

  private setPackUniforms(g: Grid3D): void {
    const d = volumeDisplaySize(g.nx, g.ny, g.nz);
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = d.nx; u[4] = d.ny; u[5] = d.nz;
    u[6] = d.sx; u[7] = d.sy; u[8] = d.sz;
    this.dev().queue.writeBuffer(this.b!.packUniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  private setUniforms(g: Grid3D, dt: number): void {
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = g.dx; u[4] = g.dy; u[5] = g.dz;
    u[6] = 1 / g.dx; u[7] = 1 / g.dy; u[8] = 1 / g.dz;
    u[9] = dt; u[10] = 1 / Math.max(1e-6, dt); u[11] = G;
    u[12] = g.nx + 1; u[13] = g.ny + 1; u[14] = g.nz + 1;
    u[15] = g.nx * g.ny;
    this.dev().queue.writeBuffer(this.b!.uniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  private buildPipelines(_g: Grid3D): void {
    const d = this.dev();
    this.unifLayout = d.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }],
    });
    this.packUnifLayout = this.unifLayout;
    for (const [key, spec] of Object.entries(KERNELS)) {
      const storageEntries = spec.storage.map((s, idx) => ({
        binding: idx,
        visibility: GPUShaderStage.COMPUTE,
        buffer: {
          type: (s.readonly ? "read-only-storage" : "storage") as GPUBufferBindingType,
        },
      }));
      const layout = d.device.createBindGroupLayout({ entries: storageEntries });
      this.storLayout.set(key, layout);
      const usePack = key === "packVolume";
      const uLayout = usePack ? this.packUnifLayout! : this.unifLayout!;
      const pipelineLayout = d.device.createPipelineLayout({ bindGroupLayouts: [uLayout, layout] });
      const module = d.device.createShaderModule({ code: spec.wgsl });
      this.pipe.set(key, d.device.createComputePipeline({ layout: pipelineLayout, compute: { module, entryPoint: spec.entry } }));
    }
  }

  private bindGroup(storageBuffers: GPUBuffer[], layout: GPUBindGroupLayout): GPUBindGroup {
    const d = this.dev();
    const entries = storageBuffers.map((buf, i) => ({
      binding: i,
      resource: { buffer: buf },
    }));
    return d.device.createBindGroup({ layout, entries });
  }

  rebuild(grid: Grid3D, sounding: SoundingLevel[], opts: InitOptions): void {
    this.grid = grid;
    this.fields = createFields(grid);
    this.time = 0;
    this.stepCount = 0;
    initFromSounding(grid, sounding, this.fields, opts);
    setActiveBoundarySoundings(
      opts.boundaries ?? defaultBoundarySoundings(sounding),
      grid.nz,
      grid.dz,
      sounding,
    );
    const b = this.allocBuffers(grid);
    if (!b) {
      this.ready = false;
      return;
    }
    this.b = b;
    this.uploadFields(this.fields, grid, this.b);
    this.buildPipelines(grid);
    const d = this.dev();
    this.unifBG = d.device.createBindGroup({
      layout: this.unifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.uniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.packUnifBG = d.device.createBindGroup({
      layout: this.packUnifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.packUniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.packDirty = true;
    this.packCache = null;
  }

  reset(sounding: SoundingLevel[], opts: InitOptions): void {
    this.time = 0;
    this.stepCount = 0;
    this.groundEast = 0;
    this.groundNorth = 0;
    initFromSounding(this.grid, sounding, this.fields, opts);
    setActiveBoundarySoundings(
      opts.boundaries ?? defaultBoundarySoundings(sounding),
      this.grid.nz,
      this.grid.dz,
      sounding,
    );
    if (this.followStorm) this.applyFrameToWinds(true);
    this.uploadFields(this.fields, this.grid, this.b!);
  }

  /** Change lateral inflow soundings without restarting the run. */
  setBoundarySoundings(setup: BoundarySoundingSetup): void {
    setActiveBoundarySoundings(
      setup,
      this.grid.nz,
      this.grid.dz,
      setup.west,
    );
  }

  /** Swap the synoptic pattern of the running simulation. */
  setSynoptic(setup: SynopticSetup): void {
    const previous = getActiveSynoptic();
    setActiveSynoptic(setup);
    applySynopticPattern(this.grid, this.fields, previous, setup);
    if (this.b) this.uploadFields(this.fields, this.grid, this.b);
  }

  setFollowStorm(on: boolean): void {
    if (on === this.followStorm) return;
    if (on) {
      const m = domainMotionFromProfile(
        this.fields.u0,
        this.fields.v0,
        this.grid.dz,
      );
      this.frameU = m.u;
      this.frameV = m.v;
      this.applyFrameToWinds(true);
      this.followStorm = true;
    } else {
      this.applyFrameToWinds(false);
      this.frameU = 0;
      this.frameV = 0;
      this.followStorm = false;
    }
    if (this.b) this.uploadFields(this.fields, this.grid, this.b);
  }

  getFollowStorm(): boolean {
    return this.followStorm;
  }

  frameOffset(): { east: number; north: number } {
    return { east: this.groundEast, north: this.groundNorth };
  }

  private applyFrameToWinds(enter: boolean): void {
    const s = enter ? -1 : 1;
    const du = s * this.frameU;
    const dv = s * this.frameV;
    if (du === 0 && dv === 0) return;
    const f = this.fields;
    for (let k = 0; k < this.grid.nz; k++) {
      f.u0[k] += du;
      f.v0[k] += dv;
    }
    for (let i = 0; i < f.u.length; i++) f.u[i] += du;
    for (let i = 0; i < f.v.length; i++) f.v[i] += dv;
  }

  setRadiation(partial: Partial<RadiationOptions>): void {
    this.radiation = { ...this.radiation, ...partial };
    if (this.radiation.month < 1) this.radiation.month = 1;
    if (this.radiation.month > 12) this.radiation.month = 12;
    this.radiation.latitudeDeg = Math.max(-90, Math.min(90, this.radiation.latitudeDeg));
    this.radiation.solarHour = ((this.radiation.solarHour % 24) + 24) % 24;
  }
  setSolarHour(hour: number): void {
    this.radiation.solarHour = ((hour % 24) + 24) % 24;
  }
  getSolarStatus(): SolarStatus {
    return solarStatus(this.radiation);
  }

  /**
   * Submit GPU dynamical core + warm/cold micro. Fields stay device-resident;
   * only pack/stats are read back via syncDisplay(). Set fullReadback for
   * hybrid nest sync or debug mirrors.
   */
  async step(dt: number): Promise<void> {
    if (!this.b || !this.pipe || dt <= 0) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();

    const isHydrostatic =
      this.hydrostatic === "on" ||
      (this.hydrostatic === "auto" && Math.min(g.dx, g.dy) > 4000);
    // Conservative CFL without a device max-wind reduction (stable, may substep).
    const cflSafe = 0.5;
    const cflLen = isHydrostatic
      ? Math.min(g.dx, g.dy)
      : Math.min(g.dx, g.dy, g.dz);
    const wind = 60;
    const hMax = Math.max(1e-3, (cflSafe * cflLen) / wind);
    let sub = Math.max(1, Math.ceil(dt / hMax));
    if (sub > 64) sub = 64;
    const h = Math.min(hMax, dt / sub);
    // Deeper Jacobi so storms do not smear vs the CPU multigrid path.
    const jacobiIters = 80;

    for (let s = 0; s < sub; s++) {
      this.setUniforms(g, h);
      const enc = d.device.createCommandEncoder();
      const pass = enc.beginComputePass();

      const dispatch = (
        key: string,
        nxg: number,
        nyg: number,
        nzg: number,
        bg1: GPUBindGroup,
        unifBG: GPUBindGroup = this.unifBG!,
      ) => {
        const pipeline = this.pipe!.get(key)!;
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, unifBG);
        pass.setBindGroup(1, bg1);
        const tileX = key === "packVolume" ? 4 : TILE_X;
        const tileY = key === "packVolume" ? 4 : TILE_Y;
        const tileZ = key === "packVolume" ? 4 : 1;
        const gx = Math.max(1, Math.ceil(nxg / tileX));
        const gy = Math.max(1, Math.ceil(nyg / tileY));
        const gz = Math.max(1, Math.ceil(nzg / tileZ));
        pass.dispatchWorkgroups(gx, gy, gz);
      };

      const makeBG = (key: string, bufs: GPUBuffer[]): GPUBindGroup =>
        this.bindGroup(bufs, this.storLayout.get(key)!);

      if (!isHydrostatic) {
        dispatch("buoyancy", g.nx, g.ny, 1, makeBG("buoyancy", [b.theta, b.qv, b.qc, b.qr, b.theta0, b.qv0, b.w]));
      }

      dispatch("advectU", g.nx + 1, g.ny, g.nz, makeBG("advectU", [b.u, b.v, b.w, b.uNext]));
      dispatch("advectV", g.nx, g.ny + 1, g.nz, makeBG("advectV", [b.u, b.v, b.w, b.vNext]));
      dispatch("advectW", g.nx, g.ny, g.nz + 1, makeBG("advectW", [b.u, b.v, b.w, b.wNext]));

      dispatch("copy", g.nu, 1, 1, makeBG("copy", [b.uNext, b.u]));
      dispatch("copy", g.nv, 1, 1, makeBG("copy", [b.vNext, b.v]));
      dispatch("copy", g.nw, 1, 1, makeBG("copy", [b.wNext, b.w]));

      dispatch("fillDiv", g.nx, g.ny, g.nz, makeBG("fillDiv", [b.u, b.v, b.w, b.rho0, b.rho0w, b.div]));

      let pSrc = b.p;
      let pDst = b.pNext;
      for (let it = 0; it < jacobiIters; it++) {
        dispatch("jacobi", g.nx, g.ny, g.nz, makeBG("jacobi", [pSrc, b.div, b.rho0, b.rho0w, pDst]));
        const tmp = pSrc;
        pSrc = pDst;
        pDst = tmp;
      }
      if (pSrc !== b.p) {
        dispatch("copy", g.n, 1, 1, makeBG("copy", [pSrc, b.p]));
      }

      dispatch("correctVel", g.nx, g.ny, g.nz, makeBG("correctVel", [b.p, b.rho0, b.u, b.v, b.w]));

      dispatch("advectScalars", g.nx, g.ny, g.nz, makeBG("advectScalars", [
        b.u, b.v, b.w, b.theta, b.qv, b.qc, b.qr, b.theta0, b.qv0,
        b.thetaNext, b.qvNext, b.qcNext, b.qrNext,
      ]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.thetaNext, b.theta]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qvNext, b.qv]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qcNext, b.qc]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qrNext, b.qr]));

      dispatch("advectCold", g.nx, g.ny, g.nz, makeBG("advectCold", [
        b.u, b.v, b.w, b.qi, b.qs, b.qg, b.qh,
        b.qiNext, b.qsNext, b.qgNext, b.qhNext,
      ]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qiNext, b.qi]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qsNext, b.qs]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qgNext, b.qg]));
      dispatch("copy", g.n, 1, 1, makeBG("copy", [b.qhNext, b.qh]));

      // Warm sat + Kessler + cold micro stay on GPU so residency is real.
      dispatch("warmSat", g.nx, g.ny, 1, makeBG("warmSat", [b.p0, b.exner, b.theta, b.qv, b.qc]));
      dispatch("warmKessler", g.nx, g.ny, 1, makeBG("warmKessler", [
        b.p0, b.exner, b.rho0, b.theta, b.qv, b.qc, b.qr,
      ]));
      dispatch("coldMicro", g.nx, g.ny, 1, makeBG("coldMicro", [
        b.p0, b.exner, b.rho0, b.theta, b.qv, b.qc, b.qr, b.qi, b.qs, b.qg, b.qh,
      ]));

      pass.end();
      d.queue.submit([enc.finish()]);
      await d.queue.onSubmittedWorkDone();

      this.time += h;
      this.stepCount++;
      if (this.followStorm) {
        this.groundEast += this.frameU * h;
        this.groundNorth += this.frameV * h;
      }
    }

    this.packDirty = true;
    if (this.fullReadback) {
      await this.readbackFields();
      this.applyColdMicroOnly(h);
      this.uploadFields(this.fields, g, b);
    }
  }

  /**
   * Pack volume + column stats on GPU and read back only those (kilobytes…
   * megabytes for large display packs), not the full dynamical state.
   */
  async syncDisplay(): Promise<void> {
    if (!this.b || !this.packDirty && this.packCache) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz);
    this.setPackUniforms(g);
    this.setUniforms(g, 1);

    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    const makeBG = (key: string, bufs: GPUBuffer[]): GPUBindGroup =>
      this.bindGroup(bufs, this.storLayout.get(key)!);

    const packPipe = this.pipe.get("packVolume")!;
    pass.setPipeline(packPipe);
    pass.setBindGroup(0, this.packUnifBG!);
    pass.setBindGroup(1, makeBG("packVolume", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.packBuf,
    ]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(disp.nx / 4)),
      Math.max(1, Math.ceil(disp.ny / 4)),
      Math.max(1, Math.ceil(disp.nz / 4)),
    );

    const statsPipe = this.pipe.get("columnStats")!;
    pass.setPipeline(statsPipe);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, makeBG("columnStats", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.colStats,
    ]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();

    const packBytes = disp.nx * disp.ny * disp.nz * 4;
    enc.copyBufferToBuffer(b.packBuf, 0, b.packReadback, 0, packBytes);
    enc.copyBufferToBuffer(b.colStats, 0, b.statsReadback, 0, this.byteLen(g.nx * g.ny * 4));
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();

    await b.packReadback.mapAsync(GPUMapMode.READ);
    const packedView = new Uint8Array(b.packReadback.getMappedRange());
    this.packCache = packedView.slice(0, packBytes);
    this.packCacheNx = disp.nx;
    this.packCacheNy = disp.ny;
    this.packCacheNz = disp.nz;
    b.packReadback.unmap();

    await b.statsReadback.mapAsync(GPUMapMode.READ);
    const colsView = new Float32Array(b.statsReadback.getMappedRange());
    const cols = colsView.slice(0);
    let cloudMax = 0;
    let rainMax = 0;
    let cloudMass = 0;
    const nCol = g.nx * g.ny;
    for (let i = 0; i < nCol; i++) {
      const o = i * 4;
      if (cols[o] > cloudMax) cloudMax = cols[o];
      if (cols[o + 1] > rainMax) rainMax = cols[o + 1];
      cloudMass += cols[o + 2];
    }
    this.statsCache = { cloudMax, rainMax, cloudMass };
    b.statsReadback.unmap();
    this.packDirty = false;
  }

  /** Full-field mirror for hybrid nest blending / CPU cold micro. */
  async syncFields(): Promise<void> {
    await this.readbackFields();
  }

  private async readbackFields(): Promise<void> {
    if (!this.b) return;
    const b = this.b;
    const d = this.dev();
    const g = this.grid;
    const n = g.n;
    const total = 5 * n + g.nu + g.nv + g.nw;
    const enc = d.device.createCommandEncoder();
    let offset = 0;
    const copy = (buf: GPUBuffer, count: number) => {
      enc.copyBufferToBuffer(buf, 0, b.readback, offset, this.byteLen(count));
      offset += count;
    };
    copy(b.theta, n); copy(b.qv, n); copy(b.qc, n); copy(b.qr, n); copy(b.p, n);
    copy(b.u, g.nu); copy(b.v, g.nv); copy(b.w, g.nw);
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();
    await b.readback.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(b.readback.getMappedRange() as ArrayBuffer);
    let off = 0;
    const set = (dst: Float32Array, count: number) => { dst.set(data.subarray(off, off + count)); off += count; };
    set(this.fields.theta, n); set(this.fields.qv, n); set(this.fields.qc, n); set(this.fields.qr, n); set(this.fields.p, n);
    set(this.fields.u, g.nu); set(this.fields.v, g.nv); set(this.fields.w, g.nw);
    // Enforce impermeable lids
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        this.fields.w[g.wIdx(i, j, 0)] = 0;
        this.fields.w[g.wIdx(i, j, g.nz)] = 0;
      }
    }
    b.readback.unmap();
  }

  /** Cold micro on the CPU mirror (slower cadence path when fullReadback is on). */
  private applyColdMicroOnly(dt: number): void {
    const g = this.grid;
    const f = this.fields;
    const exner = new Float32Array(g.nz);
    for (let k = 0; k < g.nz; k++) exner[k] = exnerFromP(f.p0[k]);
    const iceScratch = new Float32Array(g.n);
    stepColdMicrophysics(
      g,
      f,
      dt,
      exner,
      iceScratch,
      solarStatus(this.radiation).sunFrac,
    );
    const landMask = buildLandMask(g.nx, g.ny, getActiveSynoptic().marine);
    stepSlowColumnPhysics(g, f, dt, {
      landMask,
      radiation: this.radiation,
    });
    advanceSynoptic(dt, g.xExtent);
  }

  respawnBubble(opts?: Partial<InitOptions>): void {
    const strength = opts?.bubbleStrength ?? 3;
    const merged: InitOptions = { bubbleStrength: strength, synoptic: undefined };
    spawnInitBubble(this.grid, this.fields, merged);
  }

  packVolumeRGBA(out: Uint8Array): void {
    const cache = this.packCache;
    if (cache) {
      const n = Math.min(out.length, cache.length);
      out.set(cache.subarray(0, n));
      return;
    }
    // Fallback: CPU pack from last mirrored fields (may be stale without sync).
    const f = this.fields;
    const { nx, ny, nz } = this.grid;
    const d = volumeDisplaySize(nx, ny, nz);
    const cloudOpacity = (c: number): number =>
      c > 2.5e-5 ? 1 - Math.exp(-(c - 2.5e-5) / 6e-4) : 0;
    const coldOpacity = (id: number): number => {
      const iceCloud = cloudOpacity(0.25 * f.qi[id]);
      const qs = f.qs[id];
      const snow = qs > 1e-8 ? Math.min(1, Math.pow(qs / 0.00015, 0.55)) : 0;
      const graupel = cloudOpacity(0.2 * f.qg[id]);
      return Math.min(1, iceCloud + snow * 0.85 + graupel);
    };
    const byte01 = (v: number): number => {
      if (v <= 0) return 0;
      const x = v * 255;
      return x >= 255 ? 255 : x | 0;
    };
    const rainByte = (qr: number): number => {
      if (qr <= 0) return 0;
      const x = Math.pow(qr / 0.0015, 0.65) * 255;
      return x >= 255 ? 255 : x | 0;
    };
    const hailByte = (qh: number): number => {
      if (qh <= 1e-7) return 0;
      const x = Math.pow(qh / 0.0008, 0.65) * 255;
      return x >= 255 ? 255 : x | 0;
    };
    for (let k = 0; k < d.nz; k++) {
      const ks = Math.min(nz - 1, k * d.sz);
      for (let j = 0; j < d.ny; j++) {
        const js = Math.min(ny - 1, j * d.sy);
        const row = k + d.nz * (d.ny - 1 - j);
        for (let i = 0; i < d.nx; i++) {
          const is = Math.min(nx - 1, i * d.sx);
          const id = is + nx * (js + ny * ks);
          const o = (i + d.nx * row) * 4;
          out[o] = byte01(cloudOpacity(f.qc[id]));
          out[o + 1] = byte01(coldOpacity(id));
          out[o + 2] = rainByte(f.qr[id]);
          out[o + 3] = hailByte(f.qh[id]);
        }
      }
    }
  }

  packMapProduct(id: MapProductId, out: Uint8Array): void {
    const need = this.grid.nx * this.grid.ny * 4;
    if (out.length < need) return;
    bindColumnFloor(null, 0);
    bindSurfaceDraw(null, null, 22);
    if (id === "ltg") {
      if (this.lightningActivity.length !== this.grid.nx * this.grid.ny) {
        this.sampleDisplayLightning();
      }
      packLightning(this.grid, this.lightningActivity, out);
      return;
    }
    if (isPlannedProduct(id)) {
      packPlannedProduct(id, this.grid, this.fields, out, {
        sunFrac: this.getSolarStatus().sunFrac,
        flash: this.flashField(),
      });
      return;
    }
    packMapProductRGBA(id, this.grid, this.fields, out);
  }

  private flashField(): Float32Array {
    // Lightning proxy: max column rain as a flash-rate proxy.
    const { nx, ny, nz } = this.grid;
    const flash = new Float32Array(nx * ny);
    const nxny = nx * ny;
    const f = this.fields;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        let best = 0;
        for (let k = 0; k < nz; k++) {
          best = Math.max(best, f.qr[i + nx * (j + ny * k)]);
        }
        flash[i + j * nx] = best;
      }
    }
    return flash;
  }

  cloudRainStats(): { cloudMax: number; rainMax: number; cloudMass: number } {
    if (!this.packDirty || this.statsCache.cloudMax > 0 || this.statsCache.rainMax > 0) {
      return { ...this.statsCache };
    }
    const f = this.fields;
    let cloudMax = 0; let rainMax = 0; let cloudMass = 0;
    for (let i = 0; i < f.qc.length; i++) {
      const cold = f.qi[i] + f.qs[i] + f.qg[i] + f.qh[i];
      const cloud = f.qc[i] + cold;
      if (cloud > cloudMax) cloudMax = cloud;
      if (f.qr[i] > rainMax) rainMax = f.qr[i];
      cloudMass += cloud + f.qr[i];
    }
    return { cloudMax, rainMax, cloudMass };
  }
  rollLightning(dt: number): LightningStrike[] {
    return rollProxyLightning(this.grid, this.fields, dt);
  }

  /** Display-path shims so the live worker can treat GPU like FluidSolver. */
  prepareView(): void {}
  get displayFields(): SimFields {
    return this.fields;
  }
  get viewGrid(): Grid3D {
    return this.grid;
  }
  get viewFields(): SimFields {
    return this.fields;
  }
  setMapDomain(_domain: "parent" | "nest"): void {}
  groundCoverOffset(): { east: number; north: number } {
    return this.frameOffset();
  }
  rollDisplayLightning(dt: number): LightningStrike[] {
    return this.rollLightning(dt);
  }
  sampleDisplayLightning() {
    const assigned = sampleProxyLightning(
      this.grid,
      this.fields,
      this.stormLightningMemory,
    );
    this.stormLightningMemory = assigned.memory;
    this.lightningActivity = assigned.product;
    return assigned.candidates;
  }
  getNestRect(): null {
    return null;
  }
  getNestInfo(): null {
    return null;
  }
  setNestFollow(_on: boolean | null): void {}
  getNestFollow(): boolean {
    return false;
  }
}
