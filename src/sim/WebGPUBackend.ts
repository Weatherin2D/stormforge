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
  ensureBalancedWind,
  shiftBalancedWind,
} from "./InitFromSounding";
import { SoundingLevel } from "./thermo";
import { domainMotionFromProfile } from "./sounding";
import {
  RadiationOptions,
  DEFAULT_RADIATION,
  solarStatus,
  SolarStatus,
  buildLandMask,
  advanceSolarHour,
} from "./SurfaceRadiation";
import { exnerFromP } from "./thermo";
import { getActiveSynoptic, advanceSynoptic, setActiveSynoptic, fillSynopticEnvironment } from "./synoptic";
import type { SynopticSetup } from "./synoptic";
import {
  defaultBoundarySoundings,
  setActiveBoundarySoundings,
  edgeFaceWind,
  type BoundarySoundingSetup,
} from "./boundarySoundings";
import { applySynopticPattern } from "./synopticForcing";
import { WebGPUDevice } from "./WebGPUDevice";
import type { LightningStrike } from "./FluidSolver";
import { stableOuterDt } from "./FluidSolver";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { coriolisF } from "./turbulence";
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
  packWarmWgsl,
  unpackWarmWgsl,
  packColdWgsl,
  unpackColdWgsl,
  advectScalarsPackedWgsl,
  lidsWgsl,
  windReduceWgsl,
  coriolisWgsl,
  spongeWgsl,
  edgeInflowWgsl,
  moistureWgsl,
  profileRestoreWgsl,
  mixWarmWgsl,
  slowPhysicsWgsl,
  mapReflWgsl,
  groundCoverWgsl,
  precipGroundWgsl,
  coarseJacobiWgsl,
  restrictPWgsl,
  prolongAddWgsl,
  residualWgsl,
  frontalDraftWgsl,
  dampPhantomUWgsl,
  dampPhantomVWgsl,
  mixSpikeWgsl,
} from "./webgpuWarmPack";
import { frontalUpglideAmplitude } from "./stepDynamics";
import { setupNeedsCpu, type SurfaceSpec } from "./surface";

const TILE_X = 16;
const TILE_Y = 16;
const G = 9.81;

/** Uniform block: 32 f32s = 128 bytes (16-aligned). */
const UNIFORM_COUNT = 32;
const COPY_TILE = 64;

// ── WGSL kernels ──────────────────────────────────────────────────────────

const paramsDecl = /* wgsl */ `
struct Params {
  nx: f32, ny: f32, nz: f32,
  dx: f32, dy: f32, dz: f32,
  invDx: f32, invDy: f32, invDz: f32,
  dt: f32, invDt: f32, g: f32,
  nxPlus1: f32, nyPlus1: f32, nzPlus1: f32,
  nxny: f32,
  corA: f32, corB: f32, sponge: f32, qvFloor: f32,
  profileRate: f32, sunFrac: f32, mixAmt: f32, rim: f32,
  kFloor: f32, slowDt: f32, swHeat: f32, lwCool: f32,
  _pad0: f32, _pad1: f32, _pad2: f32, _pad3: f32,
};

@group(0) @binding(0) var<uniform> par: Params;
`;

const buoyancyWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> theta: array<f32>;
@group(1) @binding(1) var<storage, read> qv: array<f32>;
@group(1) @binding(2) var<storage, read> qc: array<f32>;
@group(1) @binding(3) var<storage, read> qr: array<f32>;
@group(1) @binding(4) var<storage, read> thetaEnv: array<f32>;
@group(1) @binding(5) var<storage, read> qvEnv: array<f32>;
@group(1) @binding(6) var<storage, read_write> w: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let dt = par.dt;
  let g = par.g;
  for (var k: i32 = 1; k < nz; k = k + 1) {
    let ida = i + nx * (j + ny * (k - 1));
    let idb = i + nx * (j + ny * k);
    let thv0 = 0.5 * (thetaEnv[ida] * (1.0 + 0.608 * qvEnv[ida]) + thetaEnv[idb] * (1.0 + 0.608 * qvEnv[idb]));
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
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> uOut: array<f32>;

fn sampleU(nxu: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = u[i0 + nxu * (j0 + ny * k0)];
  let c100 = u[i1 + nxu * (j0 + ny * k0)];
  let c010 = u[i0 + nxu * (j1 + ny * k0)];
  let c110 = u[i1 + nxu * (j1 + ny * k0)];
  let c001 = u[i0 + nxu * (j0 + ny * k1)];
  let c101 = u[i1 + nxu * (j0 + ny * k1)];
  let c011 = u[i0 + nxu * (j1 + ny * k1)];
  let c111 = u[i1 + nxu * (j1 + ny * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nxu = i32(par.nxPlus1);
  if (i >= nxu || j >= ny || k >= nz) { return; }
  let fid = i + nxu * (j + ny * k);
  let uc = u[fid];
  var vc: f32;
  var wc: f32;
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
  // Outflow leaves the domain. Keep the face wind, matching the CPU clamp,
  // instead of writing a zero wall that the corner then turns into lift.
  uOut[fid] = sampleU(nxu, ny, nz, x, y, z);
}
`;

const advectVWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> vOut: array<f32>;

fn sampleV(nx: i32, nyv: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = v[i0 + nx * (j0 + nyv * k0)];
  let c100 = v[i1 + nx * (j0 + nyv * k0)];
  let c010 = v[i0 + nx * (j1 + nyv * k0)];
  let c110 = v[i1 + nx * (j1 + nyv * k0)];
  let c001 = v[i0 + nx * (j0 + nyv * k1)];
  let c101 = v[i1 + nx * (j0 + nyv * k1)];
  let c011 = v[i0 + nx * (j1 + nyv * k1)];
  let c111 = v[i1 + nx * (j1 + nyv * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nyv = i32(par.nyPlus1);
  if (i >= nx || j >= nyv || k >= nz) { return; }
  let fid = i + nx * (j + nyv * k);
  let vc = v[fid];
  var uc: f32;
  var wc: f32;
  let nu = i32(par.nxPlus1);
  if (j == 0) {
    uc = 0.5 * (u[i + nu * (0 + ny * k)] + u[(i + 1) + nu * (0 + ny * k)]);
    wc = 0.5 * (w[i + nx * (0 + ny * k)] + w[i + nx * (0 + ny * (k + 1))]);
  } else if (j == ny) {
    uc = 0.5 * (u[i + nu * ((ny - 1) + ny * k)] + u[(i + 1) + nu * ((ny - 1) + ny * k)]);
    wc = 0.5 * (w[i + nx * ((ny - 1) + ny * k)] + w[i + nx * ((ny - 1) + ny * (k + 1))]);
  } else {
    uc = 0.25 * (u[i + nu * ((j - 1) + ny * k)] + u[(i + 1) + nu * ((j - 1) + ny * k)] +
                 u[i + nu * (j + ny * k)] + u[(i + 1) + nu * (j + ny * k)]);
    wc = 0.25 * (w[i + nx * ((j - 1) + ny * k)] + w[i + nx * (j + ny * k)] +
                 w[i + nx * ((j - 1) + ny * (k + 1))] + w[i + nx * (j + ny * (k + 1))]);
  }
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) / par.dz;
  vOut[fid] = sampleV(nx, nyv, nz, x, y, z);
}
`;

const advectWWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> wOut: array<f32>;

fn sampleW(nx: i32, ny: i32, nzw: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = w[i0 + nx * (j0 + ny * k0)];
  let c100 = w[i1 + nx * (j0 + ny * k0)];
  let c010 = w[i0 + nx * (j1 + ny * k0)];
  let c110 = w[i1 + nx * (j1 + ny * k0)];
  let c001 = w[i0 + nx * (j0 + ny * k1)];
  let c101 = w[i1 + nx * (j0 + ny * k1)];
  let c011 = w[i0 + nx * (j1 + ny * k1)];
  let c111 = w[i1 + nx * (j1 + ny * k1)];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nzw = i32(par.nzPlus1);
  if (i >= nx || j >= ny || k >= nzw) { return; }
  let fid = i + nx * (j + ny * k);
  if (k == 0 || k == nz) {
    wOut[fid] = 0.0;
    return;
  }
  let wc = w[fid];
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
  wOut[fid] = sampleW(nx, ny, nzw, x, y, z);
}
`;

const fillDivWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> rho0: array<f32>;
@group(1) @binding(4) var<storage, read> rho0w: array<f32>;
@group(1) @binding(5) var<storage, read_write> div: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let fid = i + nx * (j + ny * k);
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
  div[fid] = kin * par.invDt;
}
`;

const pressureJacobiWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read_write> p: array<f32>;
@group(1) @binding(1) var<storage, read> rhs: array<f32>;
@group(1) @binding(2) var<storage, read> rho0: array<f32>;
@group(1) @binding(3) var<storage, read> rho0w: array<f32>;
@group(1) @binding(4) var<storage, read_write> pNext: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let fid = i + nx * (j + ny * k);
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
    rhoDx * (p[ip + nx * (j + ny * k)] + p[im + nx * (j + ny * k)]) +
    rhoDy * (p[i + nx * (jp + ny * k)] + p[i + nx * (jm + ny * k)]) +
    rT * p[i + nx * (j + ny * kp)] +
    rB * p[i + nx * (j + ny * km)];
  pNext[fid] = (sum - rhs[fid]) * invDiag;
}
`;

const correctVelWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> p: array<f32>;
@group(1) @binding(1) var<storage, read> rho0: array<f32>;
@group(1) @binding(2) var<storage, read_write> u: array<f32>;
@group(1) @binding(3) var<storage, read_write> v: array<f32>;
@group(1) @binding(4) var<storage, read_write> w: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let base = i + nx * (j + ny * k);
  let rho = rho0[k];
  let invDx = par.invDx;
  let invDy = par.invDy;
  let invDz = par.invDz;
  let dt = par.dt;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  // Match FluidSolver: u -= dt * grad(p). Density stays in the Poisson
  // operator only. Dividing the correction by rho overshoots the projection
  // and the wind grows without bound.
  if (i > 0) {
    let uid = i + nu * (j + ny * k);
    let grad = (p[base] - p[base - 1]) * invDx;
    u[uid] = u[uid] - grad * dt;
  }
  if (j > 0) {
    let vid = i + nx * (j + nv * k);
    let grad = (p[base] - p[base - nx]) * invDy;
    v[vid] = v[vid] - grad * dt;
  }
  if (k > 0) {
    let wid = i + nx * (j + ny * k);
    let grad = (p[base] - p[base - nx * ny]) * invDz;
    w[wid] = w[wid] - grad * dt;
  }
  // rho stays bound so the pipeline layout matches the other projection kernels.
  if (rho < -1.0e20) { u[0] = rho; }
}
`;

const advectScalarsWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> theta: array<f32>;
@group(1) @binding(4) var<storage, read> qv: array<f32>;
@group(1) @binding(5) var<storage, read> qc: array<f32>;
@group(1) @binding(6) var<storage, read> qr: array<f32>;
@group(1) @binding(7) var<storage, read> theta0: array<f32>;
@group(1) @binding(8) var<storage, read> qv0: array<f32>;
@group(1) @binding(9) var<storage, read_write> thetaOut: array<f32>;
@group(1) @binding(10) var<storage, read_write> qvOut: array<f32>;
@group(1) @binding(11) var<storage, read_write> qcOut: array<f32>;
@group(1) @binding(12) var<storage, read_write> qrOut: array<f32>;

fn sampleTheta(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = theta[i0 + row0 + k0b];
  let c100 = theta[i1 + row0 + k0b];
  let c010 = theta[i0 + row1 + k0b];
  let c110 = theta[i1 + row1 + k0b];
  let c001 = theta[i0 + row0 + k1b];
  let c101 = theta[i1 + row0 + k1b];
  let c011 = theta[i0 + row1 + k1b];
  let c111 = theta[i1 + row1 + k1b];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

fn sampleQv(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = qv[i0 + row0 + k0b];
  let c100 = qv[i1 + row0 + k0b];
  let c010 = qv[i0 + row1 + k0b];
  let c110 = qv[i1 + row1 + k0b];
  let c001 = qv[i0 + row0 + k1b];
  let c101 = qv[i1 + row0 + k1b];
  let c011 = qv[i0 + row1 + k1b];
  let c111 = qv[i1 + row1 + k1b];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

fn sampleQc(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = qc[i0 + row0 + k0b];
  let c100 = qc[i1 + row0 + k0b];
  let c010 = qc[i0 + row1 + k0b];
  let c110 = qc[i1 + row1 + k0b];
  let c001 = qc[i0 + row0 + k1b];
  let c101 = qc[i1 + row0 + k1b];
  let c011 = qc[i0 + row1 + k1b];
  let c111 = qc[i1 + row1 + k1b];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

fn sampleQr(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> f32 {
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
  let c000 = qr[i0 + row0 + k0b];
  let c100 = qr[i1 + row0 + k0b];
  let c010 = qr[i0 + row1 + k0b];
  let c110 = qr[i1 + row1 + k0b];
  let c001 = qr[i0 + row0 + k1b];
  let c101 = qr[i1 + row0 + k1b];
  let c011 = qr[i0 + row1 + k1b];
  let c111 = qr[i1 + row1 + k1b];
  let c00 = c000 * (1.0 - fx) + c100 * fx;
  let c10 = c010 * (1.0 - fx) + c110 * fx;
  let c01 = c001 * (1.0 - fx) + c101 * fx;
  let c11 = c011 * (1.0 - fx) + c111 * fx;
  let c0 = c00 * (1.0 - fy) + c10 * fy;
  let c1 = c01 * (1.0 - fy) + c11 * fy;
  return c0 * (1.0 - fz) + c1 * fz;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let fid = i + nx * (j + ny * k);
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
    thetaOut[fid] = theta0[k];
    qvOut[fid] = qv0[k];
    qcOut[fid] = 0.0;
    qrOut[fid] = 0.0;
   } else {
     thetaOut[fid] = sampleTheta(nx, ny, nz, x, y, z);
     qvOut[fid] = sampleQv(nx, ny, nz, x, y, z);
     qcOut[fid] = sampleQc(nx, ny, nz, x, y, z);
     qrOut[fid] = sampleQr(nx, ny, nz, x, y, z);
   }
   // Cap per-step theta change to avoid localized transients.
   let _prev = theta[fid];
   let _d = thetaOut[fid] - _prev;
   if (_d > 3.0) { thetaOut[fid] = _prev + 3.0; }
   else if (_d < -3.0) { thetaOut[fid] = _prev - 3.0; }
}
`;

const diffuseUWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> uOut: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nu = i32(par.nxPlus1);
  if (i >= nu || j >= ny || k >= nz) { return; }
  let fid = i + nu * (j + ny * k);
  if (i < 1 || i >= nx) {
    uOut[fid] = u[fid];
    return;
  }
  let iL = (i - 1) + nu * (j + ny * k);
  let iR = (i + 1) + nu * (j + ny * k);
  let jB = select(fid, i + nu * ((j - 1) + ny * k), j > 0);
  let jT = select(fid, i + nu * ((j + 1) + ny * k), j < ny - 1);
  let lap =
    (u[iR] - 2.0 * u[fid] + u[iL]) * par.invDx * par.invDx +
    (u[jT] - 2.0 * u[fid] + u[jB]) * par.invDy * par.invDy;
  uOut[fid] = u[fid] + par.mixAmt * lap * par.dt;
}
`;

const diffuseVWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> v: array<f32>;
@group(1) @binding(1) var<storage, read_write> vOut: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nv = i32(par.nyPlus1);
  if (i >= nx || j >= nv || k >= nz) { return; }
  let fid = i + nx * (j + nv * k);
  if (j < 1 || j >= ny) {
    vOut[fid] = v[fid];
    return;
  }
  let iL = select(fid, (i - 1) + nx * (j + nv * k), i > 0);
  let iR = select(fid, (i + 1) + nx * (j + nv * k), i < nx - 1);
  let jB = i + nx * ((j - 1) + nv * k);
  let jT = i + nx * ((j + 1) + nv * k);
  let lap =
    (v[iR] - 2.0 * v[fid] + v[iL]) * par.invDx * par.invDx +
    (v[jT] - 2.0 * v[fid] + v[jB]) * par.invDy * par.invDy;
  vOut[fid] = v[fid] + par.mixAmt * lap * par.dt;
}
`;

const copyWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> src: array<f32>;
@group(1) @binding(1) var<storage, read_write> dst: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let idx = i32(id.x);
  let n = i32(arrayLength(&src));
  if (idx >= n) { return; }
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
  advectScalars: { wgsl: advectScalarsPackedWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
  ]},
  copy: { wgsl: copyWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  packWarm: { wgsl: packWarmWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  unpackWarm: { wgsl: unpackWarmWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: false },
  ]},
  packCold: { wgsl: packColdWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  unpackCold: { wgsl: unpackColdWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: false },
  ]},
  lids: { wgsl: lidsWgsl, entry: "main", storage: [
    { binding: 0, readonly: false },
  ]},
  windReduce: { wgsl: windReduceWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false },
  ]},
  coriolis: { wgsl: coriolisWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false },
    { binding: 2, readonly: true }, { binding: 3, readonly: true },
  ]},
  sponge: { wgsl: spongeWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true }, { binding: 7, readonly: true },
  ]},
  edgeInflow: { wgsl: edgeInflowWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
  ]},
  moisture: { wgsl: moistureWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
  ]},
  profileRestore: { wgsl: profileRestoreWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true },
  ]},
  mixWarm: { wgsl: mixWarmWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  diffuseU: { wgsl: diffuseUWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  diffuseV: { wgsl: diffuseVWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  slowPhysics: { wgsl: slowPhysicsWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true },
  ]},
  mapRefl: { wgsl: mapReflWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true }, { binding: 7, readonly: false },
  ]},
  groundCover: { wgsl: groundCoverWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
  ]},
  precipGround: { wgsl: precipGroundWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true },
    { binding: 2, readonly: false }, { binding: 3, readonly: false },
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
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
  ]},
  advectCold: { wgsl: advectColdWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  coarseJacobi: { wgsl: coarseJacobiWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  restrictP: { wgsl: restrictPWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  prolongAdd: { wgsl: prolongAddWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  residual: { wgsl: residualWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  frontalDraft: { wgsl: frontalDraftWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: true }, { binding: 4, readonly: true },
  ]},
  dampPhantomU: { wgsl: dampPhantomUWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  dampPhantomV: { wgsl: dampPhantomVWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  mixSpike: { wgsl: mixSpikeWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
  ]},
};

/**
 * Live WebGPU gate. Storm-scale flat domains run on the packed GPU solver
 * when a device is available. Hydrostatic domains and painted terrain stay
 * on the CPU FluidSolver. Flat parent + nest uses HybridNestBackend.
 */
export const LIVE_WEBGPU_ENABLED = true;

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

/** Flat parent + nest: GPU parent, CPU child. Painted terrain stays CPU. */
export function preferHybridNestSolver(
  grid: { dx: number; dy: number },
  hydrostatic: HydrostaticMode,
  surface?: SurfaceSpec | null,
): boolean {
  if (!LIVE_WEBGPU_ENABLED) return false;
  if (!surface?.nest) return false;
  const isHydro =
    hydrostatic === "on" ||
    (hydrostatic === "auto" && Math.min(grid.dx, grid.dy) > 4000);
  if (isHydro) return false;
  if (setupNeedsCpu({ ...surface, nest: null })) return false;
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
    qi: GPUBuffer; qs: GPUBuffer; qg: GPUBuffer; qh: GPUBuffer; ni: GPUBuffer;
    u: GPUBuffer; v: GPUBuffer; w: GPUBuffer;
    uBal: GPUBuffer; vBal: GPUBuffer;
    thetaNext: GPUBuffer; qvNext: GPUBuffer; qcNext: GPUBuffer; qrNext: GPUBuffer;
    qiNext: GPUBuffer; qsNext: GPUBuffer; qgNext: GPUBuffer; qhNext: GPUBuffer;
    uNext: GPUBuffer; vNext: GPUBuffer; wNext: GPUBuffer;
    div: GPUBuffer; pNext: GPUBuffer;
    theta0: GPUBuffer; qv0: GPUBuffer; thetaEnv: GPUBuffer; qvEnv: GPUBuffer;
    p0: GPUBuffer; rho0: GPUBuffer; rho0w: GPUBuffer;
    u0: GPUBuffer; v0: GPUBuffer; exner: GPUBuffer;
    uniforms: GPUBuffer; packUniforms: GPUBuffer;
    packBuf: GPUBuffer; colStats: GPUBuffer;
    packReadback: GPUBuffer; statsReadback: GPUBuffer;
    warmPack: GPUBuffer; warmPackNext: GPUBuffer;
    coldPack: GPUBuffer; coldPackNext: GPUBuffer;
    colThermo: GPUBuffer; colWind: GPUBuffer;
    edgeUV: GPUBuffer; landMask: GPUBuffer;
    rainAccum: GPUBuffer; precipRate: GPUBuffer; snowDepth: GPUBuffer;
    mapBuf: GPUBuffer; mapReadback: GPUBuffer; groundReadback: GPUBuffer;
    windReadback: GPUBuffer;
    microUniforms: GPUBuffer;
    coarseP: GPUBuffer; coarsePNext: GPUBuffer; coarseRhs: GPUBuffer;
    resid: GPUBuffer; upglideAmp: GPUBuffer; columnStable: GPUBuffer; coarseZero: GPUBuffer;
    surfReadback: GPUBuffer;
  } | null = null;
  private readback: {
    theta: GPUBuffer; qv: GPUBuffer; qc: GPUBuffer; qr: GPUBuffer; p: GPUBuffer;
    qi: GPUBuffer; qs: GPUBuffer; qg: GPUBuffer; qh: GPUBuffer; ni: GPUBuffer;
    u: GPUBuffer; v: GPUBuffer; w: GPUBuffer;
    rainAccum: GPUBuffer; precipRate: GPUBuffer; snowDepth: GPUBuffer;
  } | null = null;
  private bgCache = new Map<string, GPUBindGroup>();
  private peakWind = 25;
  private thetaEnv = new Float32Array(0);
  private qvEnv = new Float32Array(0);
  private exnerScratch = new Float32Array(0);
  private liftK = new Float32Array(0);
  private frontDist = new Float32Array(0);
  private upglideAmp = new Float32Array(0);
  private columnStable = new Float32Array(0);
  private slowClock = 0;
  private gpuStepped = false;
  private lastFieldSyncMs = 0;
  private mapCache: Uint8Array | null = null;
  private groundCache: Uint8Array | null = null;
  private pipe: Map<string, GPUComputePipeline> = new Map();
  private storLayout: Map<string, GPUBindGroupLayout> = new Map();
  private unifLayout: GPUBindGroupLayout | null = null;
  private unifBG: GPUBindGroup | null = null;
  private packUnifBG: GPUBindGroup | null = null;
  private packUnifLayout: GPUBindGroupLayout | null = null;
  private microUnifBG: GPUBindGroup | null = null;
  private coarseNx = 1;
  private coarseNy = 1;
  private lastSurfaceDth = 0;
  private ready = false;
  private initError: string | null = null;
  private shaderError: string | null = null;
  private uncapturedErrors: string[] = [];
  private shadersReady: Promise<void> = Promise.resolve();
  private shaderModules: { key: string; module: GPUShaderModule }[] = [];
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

  get available(): boolean {
    return this.ready && this.device !== null && !this.shaderError;
  }
  get initFailure(): string | null { return this.initError ?? this.shaderError; }
  didGpuStep(): boolean { return this.gpuStepped || this.stepCount > 0; }
  hasDisplayPack(): boolean { return !!this.packCache; }
  validationErrors(): string[] {
    const out = this.uncapturedErrors.slice();
    if (this.shaderError) out.unshift(this.shaderError);
    return out;
  }

  /** Resolves once WebGPU device init completes (success or failure). */
  async whenReady(): Promise<void> {
    await this.readyPromise;
  }

  /** Resolves after rebuild shader/pipeline validation. */
  async whenShadersReady(): Promise<void> {
    await this.readyPromise;
    await this.shadersReady;
  }

  private async init(): Promise<void> {
    const dev = await WebGPUDevice.request();
    if (!dev) { this.initError = "WebGPU not available"; this.ready = false; this.readyResolve(); return; }
    this.device = dev;
    this.ready = true;
    dev.device.addEventListener("uncapturederror", (ev) => {
      const err = (ev as GPUUncapturedErrorEvent).error;
      const msg = err?.message ?? "uncaptured WebGPU error";
      this.uncapturedErrors.push(msg);
    });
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
    const packReadback = d.createReadbackBuffer(packCount * 4);
    const statsReadback = d.createReadbackBuffer(this.byteLen(colCount * 4));
    const mapReadback = d.createReadbackBuffer(colCount * 4);
    const groundReadback = d.createReadbackBuffer(colCount * 4);
    const windReadback = d.createReadbackBuffer(this.byteLen(colCount * 4));
    const theta = mk(g.n, "theta");
    if (!theta) return null;
    const edgeCount = 2 * g.ny * g.nz + 2 * g.nx * g.nz;
    return {
      theta, qv: mk(g.n, "qv")!, qc: mk(g.n, "qc")!, qr: mk(g.n, "qr")!, p: mk(g.n, "p")!,
      qi: mk(g.n, "qi")!, qs: mk(g.n, "qs")!, qg: mk(g.n, "qg")!, qh: mk(g.n, "qh")!, ni: mk(g.n, "ni")!,
      u: mk(g.nu, "u")!, v: mk(g.nv, "v")!, w: mk(g.nw, "w")!,
      uBal: mk(g.nu, "uBal")!, vBal: mk(g.nv, "vBal")!,
      thetaNext: mk(g.n, "thetaNext")!, qvNext: mk(g.n, "qvNext")!, qcNext: mk(g.n, "qcNext")!, qrNext: mk(g.n, "qrNext")!,
      qiNext: mk(g.n, "qiNext")!, qsNext: mk(g.n, "qsNext")!, qgNext: mk(g.n, "qgNext")!, qhNext: mk(g.n, "qhNext")!,
      uNext: mk(g.nu, "uNext")!, vNext: mk(g.nv, "vNext")!, wNext: mk(g.nw, "wNext")!,
      div: mk(g.n, "div")!, pNext: mk(g.n, "pNext")!,
      theta0: mk(g.nz, "theta0")!, qv0: mk(g.nz, "qv0")!, thetaEnv: mk(g.n, "thetaEnv")!, qvEnv: mk(g.n, "qvEnv")!,
      p0: mk(g.nz, "p0")!, rho0: mk(g.nz, "rho0")!, rho0w: mk(g.nz + 1, "rho0w")!,
      u0: mk(g.nz, "u0")!, v0: mk(g.nz, "v0")!, exner: mk(g.nz, "exner")!,
      uniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      packUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      packBuf: mk(packCount, "pack")!,
      colStats: mk(colCount * 4, "colStats")!,
      packReadback,
      statsReadback,
      warmPack: mk(g.n * 4, "warmPack")!,
      warmPackNext: mk(g.n * 4, "warmPackNext")!,
      coldPack: mk(g.n * 4, "coldPack")!,
      coldPackNext: mk(g.n * 4, "coldPackNext")!,
      colThermo: mk(g.nz * 8, "colThermo")!,
      colWind: mk(colCount * 4, "colWind")!,
      edgeUV: mk(edgeCount, "edgeUV")!,
      landMask: mk(colCount, "landMask")!,
      rainAccum: mk(colCount, "rainAccum")!,
      precipRate: mk(colCount, "precipRate")!,
      snowDepth: mk(colCount, "snowDepth")!,
      mapBuf: mk(colCount, "map")!,
      mapReadback,
      groundReadback,
      windReadback,
      microUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      coarseP: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseP")!,
      coarsePNext: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarsePNext")!,
      coarseRhs: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseRhs")!,
      resid: mk(g.n, "resid")!,
      upglideAmp: mk(colCount, "upglideAmp")!,
      columnStable: mk(colCount, "columnStable")!,
      coarseZero: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseZero")!,
      surfReadback: d.createReadbackBuffer(this.byteLen(colCount)),
    };
  }

  private destroyBuffers(): void {
    const kill = (buf?: GPUBuffer | null) => {
      try { buf?.destroy(); } catch { /* already destroyed */ }
    };
    if (this.b) {
      for (const buf of Object.values(this.b)) kill(buf);
      this.b = null;
    }
    if (this.readback) {
      for (const buf of Object.values(this.readback)) kill(buf);
      this.readback = null;
    }
    this.bgCache.clear();
  }

  private ensureReadback(): NonNullable<typeof this.readback> | null {
    if (this.readback) return this.readback;
    if (!this.b) return null;
    const d = this.dev();
    const g = this.grid;
    const maxBuf = Math.min(d.limits.maxBufferSize, d.limits.maxStorageBufferBindingSize);
    const mk = (count: number): GPUBuffer | null => {
      const bytes = this.byteLen(count);
      if (bytes > maxBuf) {
        this.initError = `Readback buffer ${bytes} bytes exceeds device limit ${maxBuf}`;
        return null;
      }
      return d.createReadbackBuffer(bytes);
    };
    const theta = mk(g.n);
    if (!theta) return null;
    this.readback = {
      theta, qv: mk(g.n)!, qc: mk(g.n)!, qr: mk(g.n)!, p: mk(g.n)!,
      qi: mk(g.n)!, qs: mk(g.n)!, qg: mk(g.n)!, qh: mk(g.n)!, ni: mk(g.n)!,
      u: mk(g.nu)!, v: mk(g.nv)!, w: mk(g.nw)!,
      rainAccum: mk(g.nx * g.ny)!, precipRate: mk(g.nx * g.ny)!, snowDepth: mk(g.nx * g.ny)!,
    };
    return this.readback;
  }

  private cachedBG(cacheKey: string, kernel: string, bufs: GPUBuffer[]): GPUBindGroup {
    const hit = this.bgCache.get(cacheKey);
    if (hit) return hit;
    const bg = this.bindGroup(bufs, this.storLayout.get(kernel)!);
    this.bgCache.set(cacheKey, bg);
    return bg;
  }

  private uploadColThermo(fields: SimFields, g: Grid3D, b: NonNullable<typeof this.b>): void {
    const packed = new Float32Array(g.nz * 8);
    for (let k = 0; k < g.nz; k++) {
      packed[k * 4] = fields.p0[k];
      packed[k * 4 + 1] = exnerFromP(fields.p0[k]);
      packed[k * 4 + 2] = fields.rho0[k];
      packed[k * 4 + 3] = fields.theta0[k];
      const o = (k + g.nz) * 4;
      packed[o] = fields.qv0[k];
      packed[o + 1] = fields.u0[k];
      packed[o + 2] = fields.v0[k];
    }
    this.writeBuffer(b.colThermo, packed);
  }

  private uploadEdgeWinds(b: NonNullable<typeof this.b>): void {
    const g = this.grid;
    const data = new Float32Array(2 * g.ny * g.nz + 2 * g.nx * g.nz);
    for (let k = 0; k < g.nz; k++) {
      for (let j = 0; j < g.ny; j++) {
        const yn = j / Math.max(1, g.ny - 1);
        data[j + g.ny * k] = edgeFaceWind("west", yn, k).u;
        data[g.ny * g.nz + j + g.ny * k] = edgeFaceWind("east", yn, k).u;
      }
      for (let i = 0; i < g.nx; i++) {
        const xn = i / Math.max(1, g.nx - 1);
        data[2 * g.ny * g.nz + i + g.nx * k] = edgeFaceWind("south", xn, k).v;
        data[2 * g.ny * g.nz + g.nx * g.nz + i + g.nx * k] = edgeFaceWind("north", xn, k).v;
      }
    }
    this.writeBuffer(b.edgeUV, data);
  }

  private writeBuffer(buf: GPUBuffer, data: Float32Array): void {
    this.dev().queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
  }

  /**
   * Fronts and pressure centers are a balanced environment.
   * Buoyancy is the departure from that pattern, matching FluidSolver.
   */
  private refreshBalancedEnvironment(): void {
    const g = this.grid;
    const f = this.fields;
    const nxy = g.nx * g.ny;
    if (this.thetaEnv.length !== g.n) {
      this.thetaEnv = new Float32Array(g.n);
      this.qvEnv = new Float32Array(g.n);
    }
    if (this.liftK.length !== nxy) {
      this.liftK = new Float32Array(nxy);
      this.frontDist = new Float32Array(nxy);
    }
    if (this.upglideAmp.length !== nxy) {
      this.upglideAmp = new Float32Array(nxy);
      this.columnStable = new Float32Array(nxy);
    }
    const tog = getToggles();
    const hold = tog.enableSynoptic || tog.enableFronts;
    if (!hold) {
      for (let k = 0; k < g.nz; k++) {
        const th = f.theta0[k];
        const qv = f.qv0[k];
        const base = k * nxy;
        for (let ij = 0; ij < nxy; ij++) {
          this.thetaEnv[base + ij] = th;
          this.qvEnv[base + ij] = qv;
        }
      }
      this.upglideAmp.fill(0);
      this.columnStable.fill(0);
      return;
    }
    fillSynopticEnvironment(
      g,
      f.theta0,
      f.qv0,
      f.p0,
      this.thetaEnv,
      this.qvEnv,
      this.liftK,
      this.frontDist,
    );
    const stable = new Uint8Array(nxy);
    frontalUpglideAmplitude(
      g,
      f.theta0,
      f.qv0,
      this.thetaEnv,
      this.qvEnv,
      f.p0,
      this.fieldsExner(),
      this.liftK,
      this.frontDist,
      this.upglideAmp,
      stable,
    );
    for (let ij = 0; ij < nxy; ij++) this.columnStable[ij] = stable[ij];
  }

  private fieldsExner(): Float32Array {
    if (this.exnerScratch.length !== this.grid.nz) {
      this.exnerScratch = new Float32Array(this.grid.nz);
    }
    for (let k = 0; k < this.grid.nz; k++) {
      this.exnerScratch[k] = exnerFromP(this.fields.p0[k]);
    }
    return this.exnerScratch;
  }

  private uploadBalancedEnvironment(): void {
    if (!this.b) return;
    this.refreshBalancedEnvironment();
    this.writeBuffer(this.b.thetaEnv, this.thetaEnv);
    this.writeBuffer(this.b.qvEnv, this.qvEnv);
    this.writeBuffer(this.b.upglideAmp, this.upglideAmp);
    this.writeBuffer(this.b.columnStable, this.columnStable);
  }

  /** Pads carry mix eps, flags, and the w-face switch for one spike-mix pass. */
  private setMixSpikeUniforms(eps: number, flags: number, wFaces: boolean, bite: number): void {
    const slot = new Float32Array([eps, flags, 0, wFaces ? 1 : 0]);
    this.dev().queue.writeBuffer(this.b!.uniforms, 28 * 4, slot.buffer, slot.byteOffset, slot.byteLength);
    const biteSlot = new Float32Array([bite]);
    this.dev().queue.writeBuffer(this.b!.uniforms, 22 * 4, biteSlot.buffer, biteSlot.byteOffset, biteSlot.byteLength);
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
    this.writeBuffer(b.ni, fields.ni);
    this.writeBuffer(b.u, fields.u);
    this.writeBuffer(b.v, fields.v);
    this.writeBuffer(b.w, fields.w);
    ensureBalancedWind(fields);
    this.writeBuffer(b.uBal, fields.uBal!);
    this.writeBuffer(b.vBal, fields.vBal!);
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
    this.uploadColThermo(fields, g, b);
    this.uploadEdgeWinds(b);
    const land = buildLandMask(g.nx, g.ny, getActiveSynoptic().marine);
    this.writeBuffer(b.landMask, land);
    this.writeBuffer(b.rainAccum, fields.rainAccum);
    this.writeBuffer(b.precipRate, fields.precipRate);
    this.writeBuffer(b.snowDepth, fields.snowDepth);
  }

  private setPackUniforms(g: Grid3D): void {
    const d = volumeDisplaySize(g.nx, g.ny, g.nz);
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = d.nx; u[4] = d.ny; u[5] = d.nz;
    u[6] = d.sx; u[7] = d.sy; u[8] = d.sz;
    this.dev().queue.writeBuffer(this.b!.packUniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  private setUniforms(g: Grid3D, dt: number, extra?: Partial<{
    slowDt: number;
  }>): void {
    const adv = getAdvanced();
    const syn = getActiveSynoptic();
    const lat =
      syn.enabled !== false && Number.isFinite(syn.latitudeDeg)
        ? syn.latitudeDeg
        : this.radiation.latitudeDeg;
    const ff = coriolisF(lat, adv.coriolisScale);
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = g.dx; u[4] = g.dy; u[5] = g.dz;
    u[6] = 1 / g.dx; u[7] = 1 / g.dy; u[8] = 1 / g.dz;
    u[9] = dt; u[10] = 1 / Math.max(1e-6, dt); u[11] = G;
    u[12] = g.nx + 1; u[13] = g.ny + 1; u[14] = g.nz + 1;
    u[15] = g.nx * g.ny;
    u[16] = Math.cos(ff * dt);
    u[17] = Math.sin(ff * dt);
    u[18] = adv.spongeStrength;
    u[19] = Math.max(0.05, Math.min(0.6, adv.qvFloorFrac));
    const tau = Math.max(2, adv.profileNudgeTau) * 3600;
    u[20] = 1 - Math.exp(-dt / tau);
    u[21] = this.getSolarStatus().sunFrac;
    const mix = adv.horizMixing;
    const biteRate = 0.07 + 0.05 * mix;
    u[22] = Math.min(0.55, 1 - Math.exp(-biteRate * dt));
    u[23] = Math.min(2, Math.max(1, Math.floor(Math.min(g.nx, g.ny) / 32)));
    u[24] = Math.min(g.nz - 1, Math.ceil(3500 / Math.max(g.dz, 1)));
    u[25] = extra?.slowDt ?? 0;
    u[26] = 0.000012 * Math.max(0.2, adv.swHeating);
    u[27] = 0.000008 * Math.max(0.2, adv.lwLandCooling);
    this.coarseNx = Math.max(1, Math.ceil(g.nx / 2));
    this.coarseNy = Math.max(1, Math.ceil(g.ny / 2));
    u[28] = this.coarseNx;
    u[29] = this.coarseNy;
    u[30] = g.dx * 2;
    u[31] = g.dy * 2;
    this.dev().queue.writeBuffer(this.b!.uniforms, 0, u.buffer, u.byteOffset, u.byteLength);
    this.dev().queue.writeBuffer(this.b!.microUniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  /** CPU Smagorinsky uses a mild Laplacian on u and v. mixAmt carries ν for that pass. */
  private setMomentumDiffusionUniforms(g: Grid3D, dt: number): void {
    this.setUniforms(g, dt);
    const adv = getAdvanced();
    const mixH = Math.max(0.05, adv.horizMixing) * Math.max(0.05, adv.viscosityScale);
    const delta = Math.cbrt(g.dx * g.dy * g.dz);
    const nu0 = 0.12 * 0.12 * delta * delta * mixH;
    const nuCap = (0.08 * Math.min(g.dx, g.dy) * Math.min(g.dx, g.dy)) / Math.max(dt, 1e-3);
    const nuMom = Math.min(nuCap, nu0 * 0.02);
    const slot = new Float32Array([nuMom]);
    this.dev().queue.writeBuffer(this.b!.uniforms, 22 * 4, slot.buffer, slot.byteOffset, slot.byteLength);
  }

  private setMicroDt(dt: number): void {
    const u = new Float32Array(2);
    u[0] = dt;
    u[1] = 1 / Math.max(1e-6, dt);
    this.dev().queue.writeBuffer(this.b!.microUniforms, 9 * 4, u.buffer, u.byteOffset, u.byteLength);
  }

  private buildPipelines(_g: Grid3D): void {
    const d = this.dev();
    this.shaderModules = [];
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
      this.shaderModules.push({ key, module });
      this.pipe.set(key, d.device.createComputePipeline({ layout: pipelineLayout, compute: { module, entryPoint: spec.entry } }));
    }
  }

  private async validateShaders(pipelineScope: Promise<GPUError | null>): Promise<void> {
    const errors: string[] = [];
    for (const { key, module } of this.shaderModules) {
      const info = await module.getCompilationInfo();
      for (const msg of info.messages) {
        if (msg.type === "error") {
          errors.push(`${key}: ${msg.message}`);
        }
      }
    }
    const pipeErr = await pipelineScope;
    if (pipeErr) errors.push(pipeErr.message);
    if (errors.length) {
      this.shaderError = errors[0];
      this.initError = `WebGPU shader error: ${errors[0]}`;
      this.ready = false;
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
    this.destroyBuffers();
    this.grid = grid;
    this.fields = createFields(grid);
    this.time = 0;
    this.stepCount = 0;
    this.slowClock = 0;
    this.gpuStepped = false;
    this.peakWind = 25;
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
    this.uploadBalancedEnvironment();
    this.pipe.clear();
    this.storLayout.clear();
    this.shaderError = null;
    this.uncapturedErrors = [];
    this.dev().device.pushErrorScope("validation");
    this.buildPipelines(grid);
    const pipelineScope = this.dev().device.popErrorScope();
    this.shadersReady = this.validateShaders(pipelineScope);
    const d = this.dev();
    this.unifBG = d.device.createBindGroup({
      layout: this.unifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.uniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.packUnifBG = d.device.createBindGroup({
      layout: this.packUnifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.packUniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.microUnifBG = d.device.createBindGroup({
      layout: this.unifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.microUniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.packDirty = true;
    this.packCache = null;
    this.mapCache = null;
    this.groundCache = null;
    this.ready = true;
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
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.uploadBalancedEnvironment();
      this.gpuStepped = false;
      this.packDirty = true;
    }
  }

  /** Change lateral inflow soundings without restarting the run. */
  setBoundarySoundings(setup: BoundarySoundingSetup): void {
    setActiveBoundarySoundings(
      setup,
      this.grid.nz,
      this.grid.dz,
      setup.west,
    );
    if (this.b) this.uploadEdgeWinds(this.b);
  }

  /** Read GPU state into the CPU mirror before a CPU-side field edit. */
  async prepareCpuEdit(): Promise<void> {
    if (this.gpuStepped) await this.readbackFields();
  }

  /** Swap the synoptic pattern of the running simulation. */
  setSynoptic(setup: SynopticSetup): void {
    const previous = getActiveSynoptic();
    setActiveSynoptic(setup);
    applySynopticPattern(this.grid, this.fields, previous, setup);
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.uploadBalancedEnvironment();
      this.gpuStepped = false;
      this.packDirty = true;
    }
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
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.gpuStepped = false;
      this.packDirty = true;
    }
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
    shiftBalancedWind(f, du, dv);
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
    await this.whenShadersReady();
    if (!this.available || !this.b || !this.pipe.size || dt <= 0) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    const adv = getAdvanced();
    const tog = getToggles();

    const isHydrostatic =
      this.hydrostatic === "on" ||
      (this.hydrostatic === "auto" && Math.min(g.dx, g.dy) > 4000);
    this.uploadBalancedEnvironment();
    await this.reduceWinds();
    const cflSafe = 0.5 * Math.max(0.5, Math.min(1.5, adv.cflSafety));
    const cflLen = isHydrostatic
      ? Math.min(g.dx, g.dy)
      : Math.min(g.dx, g.dy, g.dz);
    const wind = Math.min(120, Math.max(this.peakWind, 1));
    const hMax = Math.max(1e-3, (cflSafe * cflLen) / wind);
    let sub = Math.max(1, Math.ceil(dt / hMax));
    if (sub > 400) sub = 400;
    const h = Math.min(hMax, dt / sub);

    const MICRO_MAX = 8;
    const useMg = g.nx >= 8 && g.ny >= 8;
    const preIters = useMg ? 8 : 24;
    const postIters = useMg ? 8 : 24;
    const coarseIters = 12;

    this.setUniforms(g, h, { slowDt: 0 });
    let enc = d.device.createCommandEncoder();
    let pass = enc.beginComputePass();
    let passOpen = true;

    const flushPass = () => {
      if (!passOpen) return;
      pass.end();
      d.queue.submit([enc.finish()]);
      passOpen = false;
    };
    const reopenPass = () => {
      enc = d.device.createCommandEncoder();
      pass = enc.beginComputePass();
      passOpen = true;
    };

    const oneD = (key: string) =>
      key === "copy" ||
      key === "packWarm" ||
      key === "unpackWarm" ||
      key === "packCold" ||
      key === "unpackCold";

    const dispatch = (
      key: string,
      nxg: number,
      nyg: number,
      nzg: number,
      bgKey: string,
      bufs: GPUBuffer[],
      unifBG: GPUBindGroup = this.unifBG!,
    ) => {
      const pipeline = this.pipe.get(key)!;
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, unifBG);
      pass.setBindGroup(1, this.cachedBG(bgKey, key, bufs));
      if (oneD(key)) {
        pass.dispatchWorkgroups(Math.max(1, Math.ceil(nxg / COPY_TILE)), 1, 1);
        return;
      }
      const tileX = key === "packVolume" ? 4 : TILE_X;
      const tileY = key === "packVolume" ? 4 : TILE_Y;
      const tileZ = key === "packVolume" ? 4 : 1;
      pass.dispatchWorkgroups(
        Math.max(1, Math.ceil(nxg / tileX)),
        Math.max(1, Math.ceil(nyg / tileY)),
        Math.max(1, Math.ceil(nzg / tileZ)),
      );
    };

    const copy1d = (src: GPUBuffer, dst: GPUBuffer, count: number, tag: string) => {
      dispatch("copy", count, 1, 1, `copy:${tag}`, [src, dst]);
    };

    const jacobiFine = (iters: number) => {
      let srcIsP = true;
      for (let it = 0; it < iters; it++) {
        if (srcIsP) {
          dispatch("jacobi", g.nx, g.ny, g.nz, "jacobi:p", [b.p, b.div, b.rho0, b.rho0w, b.pNext]);
        } else {
          dispatch("jacobi", g.nx, g.ny, g.nz, "jacobi:pn", [b.pNext, b.div, b.rho0, b.rho0w, b.p]);
        }
        srcIsP = !srcIsP;
      }
      if (!srcIsP) copy1d(b.pNext, b.p, g.n, "pNext-p");
    };

    const jacobiCoarse = (iters: number) => {
      let srcIsP = true;
      for (let it = 0; it < iters; it++) {
        if (srcIsP) {
          dispatch("coarseJacobi", this.coarseNx, this.coarseNy, g.nz, "cjacobi:p", [
            b.coarseP, b.coarseRhs, b.rho0, b.rho0w, b.coarsePNext,
          ]);
        } else {
          dispatch("coarseJacobi", this.coarseNx, this.coarseNy, g.nz, "cjacobi:pn", [
            b.coarsePNext, b.coarseRhs, b.rho0, b.rho0w, b.coarseP,
          ]);
        }
        srcIsP = !srcIsP;
      }
      if (!srcIsP) copy1d(b.coarsePNext, b.coarseP, this.coarseNx * this.coarseNy * g.nz, "cPNext-cP");
    };

    for (let s = 0; s < sub; s++) {
      dispatch("packWarm", g.n, 1, 1, "packWarm", [b.theta, b.qv, b.qc, b.qr, b.warmPack]);
      dispatch("packCold", g.n, 1, 1, "packCold", [b.qi, b.qs, b.qg, b.qh, b.coldPack]);

      if (!isHydrostatic && tog.enableBuoyancy) {
        dispatch("buoyancy", g.nx, g.ny, 1, "buoyancy", [b.theta, b.qv, b.qc, b.qr, b.thetaEnv, b.qvEnv, b.w]);
      }

      dispatch("coriolis", Math.max(g.nx + 1, g.nx), Math.max(g.ny + 1, g.ny), g.nz, "coriolis", [b.u, b.v, b.uBal, b.vBal]);

      dispatch("advectU", g.nx + 1, g.ny, g.nz, "advectU", [b.u, b.v, b.w, b.uNext]);
      dispatch("advectV", g.nx, g.ny + 1, g.nz, "advectV", [b.u, b.v, b.w, b.vNext]);
      dispatch("advectW", g.nx, g.ny, g.nz + 1, "advectW", [b.u, b.v, b.w, b.wNext]);
      copy1d(b.uNext, b.u, g.nu, "u");
      copy1d(b.vNext, b.v, g.nv, "v");
      copy1d(b.wNext, b.w, g.nw, "w");

      if (!isHydrostatic) {
        dispatch("fillDiv", g.nx, g.ny, g.nz, "fillDiv", [b.u, b.v, b.w, b.rho0, b.rho0w, b.div]);
        jacobiFine(preIters);
        if (useMg) {
          dispatch("residual", g.nx, g.ny, g.nz, "residual", [b.p, b.div, b.rho0, b.rho0w, b.resid]);
          dispatch("restrictP", this.coarseNx, this.coarseNy, g.nz, "restrictRes", [b.resid, b.coarseRhs]);
          copy1d(b.coarseZero, b.coarseP, this.coarseNx * this.coarseNy * g.nz, "zeroCoarse");
          jacobiCoarse(coarseIters);
          dispatch("prolongAdd", g.nx, g.ny, g.nz, "prolongAdd", [b.coarseP, b.p]);
        }
        jacobiFine(postIters);
        dispatch("correctVel", g.nx, g.ny, g.nz, "correctVel", [b.p, b.rho0, b.u, b.v, b.w]);
      }
      dispatch("lids", g.nx, g.ny, 1, "lids", [b.w]);

      if (!isHydrostatic) {
        // CPU does this after the projection. Without it the frontal wind
        // nudge becomes a draft that condensation then unlocks across the
        // domain, and the cloud never clears.
        dispatch("frontalDraft", g.nx, g.ny, 1, "frontalDraft", [
          b.theta, b.thetaEnv, b.w, b.upglideAmp, b.columnStable,
        ]);
        dispatch("dampPhantomU", g.nx + 1, g.ny, g.nz, "dampPhantomU", [
          b.u, b.v, b.theta, b.thetaEnv, b.upglideAmp, b.columnStable, b.uNext,
        ]);
        dispatch("dampPhantomV", g.nx, g.ny + 1, g.nz, "dampPhantomV", [
          b.u, b.v, b.theta, b.thetaEnv, b.upglideAmp, b.columnStable, b.vNext,
        ]);
        copy1d(b.uNext, b.u, g.nu, "dampU");
        copy1d(b.vNext, b.v, g.nv, "dampV");

        const mix = adv.horizMixing;
        if (mix > 0) {
          const biteRate = 0.07 + 0.05 * mix;
          const bite = Math.min(0.55, 1 - Math.exp(-biteRate * h));
          flushPass();
          this.setUniforms(g, h);
          reopenPass();
          const mixField = (
            src: GPUBuffer,
            dst: GPUBuffer,
            env: GPUBuffer,
            count: number,
            nzg: number,
            eps: number,
            flags: number,
            wFaces: boolean,
            tag: string,
          ) => {
            flushPass();
            this.setMixSpikeUniforms(eps, flags, wFaces, bite);
            reopenPass();
            dispatch("mixSpike", g.nx, g.ny, nzg, `mixSpike:${tag}`, [src, env, dst]);
            copy1d(dst, src, count, tag);
          };
          mixField(b.theta, b.thetaNext, b.thetaEnv, g.n, g.nz, 0.35, 2, false, "mixTh");
          mixField(b.qv, b.qvNext, b.qvEnv, g.n, g.nz, 2e-5, 3, false, "mixQv");
          mixField(b.qc, b.qcNext, b.thetaEnv, g.n, g.nz, 1e-5, 1, false, "mixQc");
          mixField(b.qr, b.qrNext, b.thetaEnv, g.n, g.nz, 1e-5, 1, false, "mixQr");
          mixField(b.qi, b.qiNext, b.thetaEnv, g.n, g.nz, 1e-6, 1, false, "mixQi");
          mixField(b.qs, b.qsNext, b.thetaEnv, g.n, g.nz, 1e-6, 1, false, "mixQs");
          mixField(b.qg, b.qgNext, b.thetaEnv, g.n, g.nz, 1e-6, 1, false, "mixQg");
          mixField(b.qh, b.qhNext, b.thetaEnv, g.n, g.nz, 1e-6, 1, false, "mixQh");
          mixField(b.ni, b.thetaNext, b.thetaEnv, g.n, g.nz, 1, 1, false, "mixNi");
          mixField(b.w, b.wNext, b.thetaEnv, g.nw, g.nz + 1, 0.3, 0, true, "mixW");
          flushPass();
          this.setUniforms(g, h);
          reopenPass();
          // Advection reads the packed scalars. The pack from the start of
          // the substep is stale after the spike mix.
          dispatch("packWarm", g.n, 1, 1, "packWarm", [b.theta, b.qv, b.qc, b.qr, b.warmPack]);
          dispatch("packCold", g.n, 1, 1, "packCold", [b.qi, b.qs, b.qg, b.qh, b.coldPack]);
        }
      }

      dispatch("advectScalars", g.nx, g.ny, g.nz, "advectScalars", [
        b.u, b.v, b.w, b.warmPack, b.warmPackNext, b.colThermo,
      ]);
      copy1d(b.warmPackNext, b.warmPack, g.n * 4, "warm");
      dispatch("advectCold", g.nx, g.ny, g.nz, "advectCold", [
        b.u, b.v, b.w, b.coldPack, b.coldPackNext,
      ]);
      copy1d(b.coldPackNext, b.coldPack, g.n * 4, "cold");

      dispatch("unpackWarm", g.n, 1, 1, "unpackWarm", [b.warmPack, b.theta, b.qv, b.qc, b.qr]);
      dispatch("unpackCold", g.n, 1, 1, "unpackCold", [b.coldPack, b.qi, b.qs, b.qg, b.qh]);

      let microLeft = h;
      while (microLeft > 1e-6) {
        const mh = microLeft > MICRO_MAX ? MICRO_MAX : microLeft;
        const split = mh + 1e-6 < h;
        if (split) {
          flushPass();
          this.setUniforms(g, mh);
          reopenPass();
        }
        dispatch("warmSat", g.nx, g.ny, 1, "warmSat", [b.p0, b.exner, b.theta, b.qv, b.qc]);
        if (tog.enableWarmRain) {
          dispatch("warmKessler", g.nx, g.ny, 1, "warmKessler", [
            b.p0, b.exner, b.rho0, b.theta, b.qv, b.qc, b.qr,
          ]);
        }
        dispatch("packWarm", g.n, 1, 1, "packWarm", [b.theta, b.qv, b.qc, b.qr, b.warmPack]);
        dispatch("packCold", g.n, 1, 1, "packCold", [b.qi, b.qs, b.qg, b.qh, b.coldPack]);
        if (tog.enableColdMicro) {
          dispatch("coldMicro", g.nx, g.ny, 1, "coldMicro", [b.colThermo, b.warmPack, b.coldPack]);
        }
        dispatch("unpackWarm", g.n, 1, 1, "unpackWarm", [b.warmPack, b.theta, b.qv, b.qc, b.qr]);
        dispatch("unpackCold", g.n, 1, 1, "unpackCold", [b.coldPack, b.qi, b.qs, b.qg, b.qh]);
        if (split) {
          flushPass();
          this.setUniforms(g, h);
          reopenPass();
        }
        microLeft -= mh;
      }

      dispatch("packWarm", g.n, 1, 1, "packWarm", [b.theta, b.qv, b.qc, b.qr, b.warmPack]);
      dispatch("packCold", g.n, 1, 1, "packCold", [b.qi, b.qs, b.qg, b.qh, b.coldPack]);
      if (tog.enableSponge) {
        dispatch("sponge", g.nx, g.ny, g.nz, "sponge", [
          b.u, b.v, b.w, b.warmPack, b.colThermo, b.u0, b.v0, b.edgeUV,
        ]);
      }
      dispatch("moisture", g.nx, g.ny, g.nz, "moisture", [b.warmPack, b.coldPack, b.colThermo]);
      if (tog.enableProfileNudge) {
        dispatch("profileRestore", g.nx, g.ny, g.nz, "profileRestore", [
          b.warmPack, b.coldPack, b.w, b.colThermo,
        ]);
      }
      dispatch("mixWarm", g.nx, g.ny, g.nz, "mixWarm", [b.warmPack, b.warmPackNext]);
      copy1d(b.warmPackNext, b.warmPack, g.n * 4, "mix");
      if (!isHydrostatic) {
        flushPass();
        this.setMomentumDiffusionUniforms(g, h);
        reopenPass();
        dispatch("diffuseU", g.nx + 1, g.ny, g.nz, "diffuseU", [b.u, b.uNext]);
        dispatch("diffuseV", g.nx, g.ny + 1, g.nz, "diffuseV", [b.v, b.vNext]);
        copy1d(b.uNext, b.u, g.nu, "diffU");
        copy1d(b.vNext, b.v, g.nv, "diffV");
        flushPass();
        this.setUniforms(g, h);
        reopenPass();
      }
      // Nonhydrostatic CPU does not overwrite the boundary faces after the
      // projection. A hard edge write puts divergence back into the wind,
      // and the next steps turn that into growing vertical motion.
      dispatch("lids", g.nx, g.ny, 1, "lids", [b.w]);
      dispatch("unpackWarm", g.n, 1, 1, "unpackWarm", [b.warmPack, b.theta, b.qv, b.qc, b.qr]);
      dispatch("unpackCold", g.n, 1, 1, "unpackCold", [b.coldPack, b.qi, b.qs, b.qg, b.qh]);
      if (tog.enableWarmRain) {
        dispatch("precipGround", g.nx, g.ny, 1, "precipGround", [
          b.qr, b.rho0, b.rainAccum, b.precipRate,
        ]);
      }
    }

    this.slowClock += h * sub;
    if (tog.enableRadiation && this.slowClock >= 120) {
      const slowDt = this.slowClock;
      this.slowClock = 0;
      flushPass();
      this.setUniforms(g, h, { slowDt });
      reopenPass();
      dispatch("packWarm", g.n, 1, 1, "packWarm", [b.theta, b.qv, b.qc, b.qr, b.warmPack]);
      dispatch("packCold", g.n, 1, 1, "packCold", [b.qi, b.qs, b.qg, b.qh, b.coldPack]);
      dispatch("slowPhysics", g.nx, g.ny, 1, "slowPhysics", [
        b.warmPack, b.coldPack, b.colThermo, b.landMask,
      ]);
      dispatch("unpackWarm", g.n, 1, 1, "unpackWarm", [b.warmPack, b.theta, b.qv, b.qc, b.qr]);
    }
    flushPass();

    await d.queue.onSubmittedWorkDone();

    const advanced = h * sub;
    this.time += advanced;
    this.stepCount += sub;
    if (!this.clockPaused) {
      this.radiation.solarHour = advanceSolarHour(
        this.radiation.solarHour,
        advanced,
        this.radiation.diurnalSpeed,
      );
    }
    if (this.followStorm) {
      this.groundEast += this.frameU * advanced;
      this.groundNorth += this.frameV * advanced;
    }
    if (tog.enableSynoptic) advanceSynoptic(advanced, g.xExtent);
    this.packDirty = true;
    this.gpuStepped = true;
    if (this.fullReadback) await this.readbackFields();
  }

  private async reduceWinds(): Promise<void> {
    if (!this.b) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("windReduce")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("windReduce", "windReduce", [b.u, b.v, b.w, b.colWind]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();
    enc.copyBufferToBuffer(b.colWind, 0, b.windReadback, 0, this.byteLen(g.nx * g.ny * 4));
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();
    await b.windReadback.mapAsync(GPUMapMode.READ);
    const cols = new Float32Array(b.windReadback.getMappedRange());
    let peak = 1;
    const nCol = g.nx * g.ny;
    for (let i = 0; i < nCol; i++) {
      const o = i * 4;
      peak = Math.max(peak, cols[o], cols[o + 1], cols[o + 2]);
    }
    b.windReadback.unmap();
    this.peakWind = peak;
  }

  /**
   * Pack volume + column stats on GPU and read back only those (kilobytes…
   * megabytes for large display packs), not the full dynamical state.
   */
  async syncDisplay(): Promise<void> {
    await this.whenShadersReady();
    if (!this.available || !this.b || !this.packDirty && this.packCache) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz);
    this.setPackUniforms(g);
    this.setUniforms(g, 1);

    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();

    const packPipe = this.pipe.get("packVolume")!;
    pass.setPipeline(packPipe);
    pass.setBindGroup(0, this.packUnifBG!);
    pass.setBindGroup(1, this.cachedBG("packVolume", "packVolume", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.packBuf,
    ]));
    // 1-D dispatch: this device/driver drops compute z workgroups on this kernel.
    const packCount = disp.nx * disp.ny * disp.nz;
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(packCount / COPY_TILE)), 1, 1);

    const statsPipe = this.pipe.get("columnStats")!;
    pass.setPipeline(statsPipe);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("columnStats", "columnStats", [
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
    enc.copyBufferToBuffer(b.theta, 0, b.surfReadback, 0, this.byteLen(g.nx * g.ny));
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

    await b.surfReadback.mapAsync(GPUMapMode.READ);
    const surf = new Float32Array(b.surfReadback.getMappedRange());
    let dTh = 0;
    const th0 = this.fields.theta0[0];
    for (let i = 0; i < nCol; i++) dTh += surf[i] - th0;
    this.lastSurfaceDth = nCol ? dTh / nCol : 0;
    this.fields.theta.set(surf.subarray(0, nCol), 0);
    b.surfReadback.unmap();
    this.packDirty = false;
  }

  surfaceDth(): number {
    return this.lastSurfaceDth;
  }

  /** GPU reflectivity map. Returns false if the product is not packed on device. */
  async packGpuMap(id: MapProductId, out: Uint8Array): Promise<boolean> {
    if (!this.b || id !== "refl") return false;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("mapRefl")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("mapRefl", "mapRefl", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.w, b.mapBuf,
    ]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();
    const bytes = g.nx * g.ny * 4;
    enc.copyBufferToBuffer(b.mapBuf, 0, b.mapReadback, 0, bytes);
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();
    await b.mapReadback.mapAsync(GPUMapMode.READ);
    const packed = new Uint8Array(b.mapReadback.getMappedRange());
    out.set(packed.subarray(0, Math.min(out.length, bytes)));
    b.mapReadback.unmap();
    this.mapCache = out.slice(0, bytes);
    return true;
  }

  async packGpuGround(out: Uint8Array): Promise<boolean> {
    if (!this.b) return false;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("groundCover")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("groundCover", "groundCover", [b.rainAccum, b.snowDepth, b.mapBuf]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();
    const bytes = g.nx * g.ny * 4;
    enc.copyBufferToBuffer(b.mapBuf, 0, b.groundReadback, 0, bytes);
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();
    await b.groundReadback.mapAsync(GPUMapMode.READ);
    const packed = new Uint8Array(b.groundReadback.getMappedRange());
    out.set(packed.subarray(0, Math.min(out.length, bytes)));
    b.groundReadback.unmap();
    this.groundCache = out.slice(0, bytes);
    return true;
  }

  /** Full-field mirror for hybrid nest blending / CPU cold micro. */
  async syncFields(): Promise<void> {
    await this.readbackFields();
  }

  private async readbackFields(): Promise<void> {
    const rb = this.ensureReadback();
    if (!this.b || !rb) return;
    const b = this.b;
    const d = this.dev();
    const g = this.grid;
    const n = g.n;
    const enc = d.device.createCommandEncoder();
    const copy = (src: GPUBuffer, dst: GPUBuffer, count: number) => {
      enc.copyBufferToBuffer(src, 0, dst, 0, this.byteLen(count));
    };
    copy(b.theta, rb.theta, n);
    copy(b.qv, rb.qv, n);
    copy(b.qc, rb.qc, n);
    copy(b.qr, rb.qr, n);
    copy(b.p, rb.p, n);
    copy(b.qi, rb.qi, n);
    copy(b.qs, rb.qs, n);
    copy(b.qg, rb.qg, n);
    copy(b.qh, rb.qh, n);
    copy(b.ni, rb.ni, n);
    copy(b.u, rb.u, g.nu);
    copy(b.v, rb.v, g.nv);
    copy(b.w, rb.w, g.nw);
    const col = g.nx * g.ny;
    copy(b.rainAccum, rb.rainAccum, col);
    copy(b.precipRate, rb.precipRate, col);
    copy(b.snowDepth, rb.snowDepth, col);
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();

    const take = async (buf: GPUBuffer, dst: Float32Array, count: number) => {
      await buf.mapAsync(GPUMapMode.READ);
      dst.set(new Float32Array(buf.getMappedRange()).subarray(0, count));
      buf.unmap();
    };
    await take(rb.theta, this.fields.theta, n);
    await take(rb.qv, this.fields.qv, n);
    await take(rb.qc, this.fields.qc, n);
    await take(rb.qr, this.fields.qr, n);
    await take(rb.p, this.fields.p, n);
    await take(rb.qi, this.fields.qi, n);
    await take(rb.qs, this.fields.qs, n);
    await take(rb.qg, this.fields.qg, n);
    await take(rb.qh, this.fields.qh, n);
    await take(rb.ni, this.fields.ni, n);
    await take(rb.u, this.fields.u, g.nu);
    await take(rb.v, this.fields.v, g.nv);
    await take(rb.w, this.fields.w, g.nw);
    await take(rb.rainAccum, this.fields.rainAccum, col);
    await take(rb.precipRate, this.fields.precipRate, col);
    await take(rb.snowDepth, this.fields.snowDepth, col);
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        this.fields.w[g.wIdx(i, j, 0)] = 0;
        this.fields.w[g.wIdx(i, j, g.nz)] = 0;
      }
    }
    this.gpuStepped = false;
    this.lastFieldSyncMs = performance.now();
  }

  respawnBubble(opts?: Partial<InitOptions>): void {
    const strength = opts?.bubbleStrength ?? 3;
    const merged: InitOptions = { bubbleStrength: strength, synoptic: undefined };
    spawnInitBubble(this.grid, this.fields, merged);
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.gpuStepped = false;
      this.packDirty = true;
    }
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
