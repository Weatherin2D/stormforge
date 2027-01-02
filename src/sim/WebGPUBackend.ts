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
import { BalancedEnvironment } from "./balancedEnvironment";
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
import { applyStir, type StirAction } from "./stir";
import { SoundingLevel } from "./thermo";
import { domainMotionFromProfile } from "./sounding";
import {
  RadiationOptions,
  DEFAULT_RADIATION,
  solarStatus,
  SolarStatus,
  buildLandMask,
  advanceSolarHour,
  columnPlace,
  sunHeights,
  sunOverCentre,
} from "./SurfaceRadiation";
import { radarHail } from "./reflectivity";
import { TFromTheta, exnerFromP, interpolateProfile, qsat } from "./thermo";
import { advectColdWgsl, advectWarmWgsl } from "./scalarAdvectionWgsl";
import { coldMicroWgsl } from "./coldMicroWgsl";
import { calmCells } from "./edgeCalm";
import { anchorWgsl, anchorsAlong, betweenAnchorsWgsl, blocksAlong, clearAirParams, seekDetailWgsl, spreadDetailWgsl } from "./clearAir";
import { balanceEdgesWgsl, inflowAirWgsl, openEdgesWgsl } from "./openEdges";
import { addUnevenAir, drawUnevenAir } from "./unevenAir";
import { UpstreamAir } from "./upstreamAir";
import { clearLargeScale, LargeScaleFollower, startLargeScale, updateLargeScale } from "./largeScale";
import { freshAirTable, freshAirWgsl } from "./freshAir";
import { overGround } from "./groundWinds";
import { clearingRate, clearingWgsl } from "./clearing";
import { SingleStorm, type StormRoom } from "./singleCell";
import { StormFollower, startingFrame } from "./stormFollow";
import { CS, NU_CAP_FRAC } from "./turbulence";
import { sampleWindWgsl } from "./advection";
import { ACCRETION } from "./Microphysics";
import { updateNearSurface } from "./nearSurface";
import { getActiveSynoptic, advanceSynoptic, patternStep, setActiveSynoptic, setPatternScale, followFronts, frontsToFollow, LOOK_EVERY } from "./synoptic";
import type { SynopticSetup } from "./synoptic";
import type { TornadoState } from "./tornado";
import { driveLength, prepareVortices, vortexForceWgsl } from "./vortexForce";
import {
  defaultBoundarySoundings,
  advanceBoundaries,
  followEdges,
  inflowHumidity,
  setBoundaryMap,
  setActiveBoundarySoundings,
  vapourCeiling,
  edgeAir,
  setBoundaryFrameShift,
  type DomainEdge,
  type BoundarySoundingSetup,
} from "./boundarySoundings";
import { applySynopticPattern } from "./synopticForcing";
import { WebGPUDevice, withPatience } from "./WebGPUDevice";
import type { LightningStrike } from "./FluidSolver";
import { stableOuterDt } from "./FluidSolver";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { coriolisF } from "./turbulence";
import { thunderstormFlashRates } from "./lightningStorms";
import { rollProxyLightning, sampleProxyLightning } from "./proxyLightning";
import type { StormLightningMemory } from "./lightningStorms";
import { sliceSource, volumeDisplaySize } from "./Grid3D";
import { GpuFetch, GpuPace, PACED_CELLS } from "./gpuPace";
import { pressureRounds } from "./levels";
import { LEVEL_ROWS, levelTable, pressureTable, sliceTable } from "./levelsWgsl";
import {
  bindColumnFloor,
  bindSurfaceDraw,
  oceanMaskOf,
  oceanTempOf,
  sampleLand,
  setActiveWater,
  type SurfaceSpec,
} from "./surface";
import {
  LAND_FLOATS,
  bubbleOverLand,
  bubbleWaitsForLand,
  fillHillAir,
  fillHillWind,
  landTable,
  landWgsl,
  terrainAirWgsl,
  terrainLiftWgsl,
  terrainParams,
  terrainSlopeWgsl,
  terrainWindWgsl,
} from "./terrain";
import {
  MapProductId,
  packLightning,
  packMapProduct as packMapProductRGBA,
  packReflectivity,
} from "./mapProducts";
import { isPlannedProduct, packPlannedProduct } from "./mapPlanned";
import {
  warmSatWgsl,
  warmKesslerWgsl,
  packVolumeWgsl,
  coarseColumnPressureWgsl,
  columnPressureWgsl,
  columnStatsWgsl,
  packWarmWgsl,
  unpackWarmWgsl,
  packColdWgsl,
  unpackColdWgsl,
  lidsWgsl,
  windReduceWgsl,
  groundAirWgsl,
  coriolisWgsl,
  joinEdgesWgsl,
  shiftFrameWgsl,
  spongeWgsl,
  packedParams,
  moistureWgsl,
  profileRestoreWgsl,
  mixWarmWgsl,
  mapReflWgsl,
  groundCoverWgsl,
  precipGroundWgsl,
  coarseJacobiWgsl,
  restrictPWgsl,
  prolongAddWgsl,
  residualWgsl,
} from "./webgpuWarmPack";
import { surfaceForcing } from "./surfaceEnergy";
import {
  GROUND_FLOATS,
  GROUND_STRIDE,
  packSurfaceUniforms,
  surfaceDragWgsl,
  surfaceEnergyWgsl,
} from "./surfaceEnergyWgsl";
import {
  EDGE_DRY,
  EDGE_WET,
  airTraceWgsl,
  packEdgeWgsl,
  packTraceWgsl,
  traceShare,
  traceSteps,
  traceStride,
} from "./airTraceWgsl";
import type { AirPack } from "./SimBackend";

const TILE_X = 16;
const TILE_Y = 16;
const G = 9.81;

/** Numbers of the main uniform block that change from step to step. The tables of the layers follow them. */
const PARAM_COUNT = 72;
/** Longest uniform block: the numbers and two tables. */
const UNIFORM_COUNT = PARAM_COUNT + 8 * LEVEL_ROWS;
/** Cells per group in the one-dimensional kernels. */
const COPY_TILE = 256;
/** A card runs at most this many groups in a row. */
const MAX_GROUPS = 65535;
/** Groups for a one-dimensional kernel over count cells. Too many for one row go into several. */
const rowsOfGroups = (count: number): [number, number] => {
  const all = Math.max(1, Math.ceil(count / COPY_TILE));
  const rows = Math.ceil(all / MAX_GROUPS);
  return [Math.ceil(all / rows), rows];
};

// ── WGSL kernels ──────────────────────────────────────────────────────────

const paramsDecl = packedParams;

const buoyancyWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> thetaEnv: array<f32>;
@group(1) @binding(2) var<storage, read> qvEnv: array<f32>;
@group(1) @binding(3) var<storage, read_write> w: array<f32>;
@group(1) @binding(4) var<storage, read> cold: array<vec4<f32>>;
${landWgsl(5)}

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
  // The face under the lowest open cell is the ground.
  for (var k: i32 = floorAt(i + nx * j) + 1; k < nz; k = k + 1) {
    let ida = i + nx * (j + ny * (k - 1));
    let idb = i + nx * (j + ny * k);
    let thv0 = 0.5 * (thetaEnv[ida] * (1.0 + 0.608 * qvEnv[ida]) + thetaEnv[idb] * (1.0 + 0.608 * qvEnv[idb]));
    let a = warm[ida];
    let b = warm[idb];
    let thv = 0.5 * (a.x * (1.0 + 0.608 * a.y) + b.x * (1.0 + 0.608 * b.y));
    let qcc = 0.5 * (a.z + b.z);
    let qrr = 0.5 * (a.w + b.w);
    let ice = 0.5 * dot(cold[ida] + cold[idb], vec4<f32>(1.0));
    let buoy = g * ((thv - thv0) / max(1.0, thv0) - qcc -
      (qrr + ice) * par.coldPool);
    let wid = i + nx * (j + ny * k);
    w[wid] = w[wid] + buoy * dt;
  }
}
`;

const advectUWgsl = (anchors: boolean) => /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> uOut: array<f32>;
@group(1) @binding(4) var<storage, read> mask: array<f32>;
${anchors ? anchorWgsl : `@group(1) @binding(5) var<storage, read> coarse: array<f32>;
${betweenAnchorsWgsl("u")}
${landWgsl(6)}`}
${sampleWindWgsl("u")}
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  var i = i32(id.x);
  var j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nxu = i32(par.nxPlus1);
  let nyv = i32(par.nyPlus1);
${anchors ? `  let across = anchors(nxu);
  let deep = anchors(ny);
  if (i >= across || j >= deep || k >= nz) { return; }
  if (!anchorUsed(i, j, k)) { return; }
  let at = i + across * (j + deep * k);
  i = min(i * i32(par.block), nxu - 1);
  j = min(j * i32(par.block), ny - 1);` : `  if (i >= nxu || j >= ny || k >= nz) { return; }`}
  let fid = i + nxu * (j + ny * k);
  let uc = u[fid];
  let iL = nearCell(i - 1, nx);
  let iR = nearCell(i, nx);
${anchors ? "" : `  // Still inside a hill.
  if (k < max(floorAt(iL + nx * j), floorAt(iR + nx * j))) {
    uOut[fid] = 0.0;
    return;
  }
  if (par.block > 1.5 && max(detailAt(iL, j, k), detailAt(iR, j, k)) < 0.5) {
    uOut[fid] = betweenAnchors(vec3<i32>(nxu, ny, nz), i, j, k);
    return;
  }`}
  let vc = 0.25 * (v[iL + nx * (j + nyv * k)] + v[iR + nx * (j + nyv * k)] +
                   v[iL + nx * (j + 1 + nyv * k)] + v[iR + nx * (j + 1 + nyv * k)]);
  let wc = 0.25 * (w[iL + nx * (j + ny * k)] + w[iR + nx * (j + ny * k)] +
                   w[iL + nx * (j + ny * (k + 1))] + w[iR + nx * (j + ny * (k + 1))]);
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) * par.lev[k].y;
  // Outflow leaves the domain. Keep the face wind, matching the CPU clamp,
  // instead of writing a zero wall that the corner then turns into lift.
  uOut[${anchors ? "at" : "fid"}] = sampleWind(vec3<i32>(nxu, ny, nz), vec2<i32>(nx, ny), vec3<f32>(x, y, z));
}
`;

const advectVWgsl = (anchors: boolean) => /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> vOut: array<f32>;
@group(1) @binding(4) var<storage, read> mask: array<f32>;
${anchors ? anchorWgsl : `@group(1) @binding(5) var<storage, read> coarse: array<f32>;
${betweenAnchorsWgsl("v")}
${landWgsl(6)}`}
${sampleWindWgsl("v")}
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  var i = i32(id.x);
  var j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nyv = i32(par.nyPlus1);
${anchors ? `  let across = anchors(nx);
  let deep = anchors(nyv);
  if (i >= across || j >= deep || k >= nz) { return; }
  if (!anchorUsed(i, j, k)) { return; }
  let at = i + across * (j + deep * k);
  i = min(i * i32(par.block), nx - 1);
  j = min(j * i32(par.block), nyv - 1);` : `  if (i >= nx || j >= nyv || k >= nz) { return; }`}
  let fid = i + nx * (j + nyv * k);
  let vc = v[fid];
  let nu = i32(par.nxPlus1);
  let jB = nearCell(j - 1, ny);
  let jT = nearCell(j, ny);
${anchors ? "" : `  if (k < max(floorAt(i + nx * jB), floorAt(i + nx * jT))) {
    vOut[fid] = 0.0;
    return;
  }
  if (par.block > 1.5 && max(detailAt(i, jB, k), detailAt(i, jT, k)) < 0.5) {
    vOut[fid] = betweenAnchors(vec3<i32>(nx, nyv, nz), i, j, k);
    return;
  }`}
  let uc = 0.25 * (u[i + nu * (jB + ny * k)] + u[(i + 1) + nu * (jB + ny * k)] +
                   u[i + nu * (jT + ny * k)] + u[(i + 1) + nu * (jT + ny * k)]);
  let wc = 0.25 * (w[i + nx * (jB + ny * k)] + w[i + nx * (jT + ny * k)] +
                   w[i + nx * (jB + ny * (k + 1))] + w[i + nx * (jT + ny * (k + 1))]);
  let x = f32(i) - (uc * par.dt) / par.dx;
  let y = f32(j) - (vc * par.dt) / par.dy;
  let z = f32(k) - (wc * par.dt) * par.lev[k].y;
  vOut[${anchors ? "at" : "fid"}] = sampleWind(vec3<i32>(nx, nyv, nz), vec2<i32>(nx, ny), vec3<f32>(x, y, z));
}
`;

const advectWWgsl = (anchors: boolean) => /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> wOut: array<f32>;
@group(1) @binding(4) var<storage, read> mask: array<f32>;
${anchors ? anchorWgsl : `@group(1) @binding(5) var<storage, read> coarse: array<f32>;
${betweenAnchorsWgsl("w")}
${landWgsl(6)}`}
${sampleWindWgsl("w")}
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  var i = i32(id.x);
  var j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nzw = i32(par.nzPlus1);
${anchors ? `  let across = anchors(nx);
  let deep = anchors(ny);
  if (i >= across || j >= deep || k >= nz) { return; }
  if (!anchorUsed(i, j, k)) { return; }
  let at = i + across * (j + deep * k);
  i = min(i * i32(par.block), nx - 1);
  j = min(j * i32(par.block), ny - 1);` : `  if (i >= nx || j >= ny || k >= nzw) { return; }`}
  let fid = i + nx * (j + ny * k);
  if (k == 0 || k == nz${anchors ? "" : " || k < floorAt(i + nx * j)"}) {
    wOut[${anchors ? "at" : "fid"}] = 0.0;
    return;
  }
${anchors ? "" : `  if (par.block > 1.5 && max(detailAt(i, j, k - 1), detailAt(i, j, k)) < 0.5) {
    wOut[fid] = betweenAnchors(vec3<i32>(nx, ny, nzw), i, j, k);
    return;
  }`}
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
  let z = f32(k) - (wc * par.dt) * par.lev[k].z;
  wOut[${anchors ? "at" : "fid"}] = sampleWind(vec3<i32>(nx, ny, nzw), vec2<i32>(nx, ny), vec3<f32>(x, y, z));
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
${landWgsl(6)}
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
  let invDz = par.lev[k].y;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let du = rho * (u[(i + 1) + nu * (j + ny * k)] - u[i + nu * (j + ny * k)]) * invDx;
  let dv = rho * (v[i + nx * (j + 1 + nv * k)] - v[i + nx * (j + nv * k)]) * invDy;
  let dw = (rhowT * w[i + nx * (j + ny * (k + 1))] - rhowB * w[i + nx * (j + ny * k)]) * invDz;
  let kin = du + dv + dw;
  div[fid] = select(kin * par.invDt, 0.0, k < floorAt(i + nx * j));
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
  let ip = nearCell(i + 1, nx);
  let im = nearCell(i - 1, nx);
  let jp = nearCell(j + 1, ny);
  let jm = nearCell(j - 1, ny);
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
${landWgsl(5)}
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
  let invDz = par.lev[k].z;
  let dt = par.dt;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let ground = floorAt(i + nx * j);
  // Match FluidSolver: u -= dt * grad(p). Density stays in the Poisson
  // operator only. Dividing the correction by rho overshoots the projection
  // and the wind grows without bound.
  // Wrapped, face 0 lies between the last cell and the first. joinEdges copies it.
  if (i > 0 || par.wrap > 0.5) {
    let uid = i + nu * (j + ny * k);
    let west = nearCell(i - 1, nx);
    let grad = (p[base] - p[base - i + west]) * invDx;
    u[uid] = select(u[uid] - grad * dt, 0.0, k < max(ground, floorAt(west + nx * j)));
  }
  if (j > 0 || par.wrap > 0.5) {
    let vid = i + nx * (j + nv * k);
    let south = nearCell(j - 1, ny);
    let grad = (p[base] - p[base + nx * (south - j)]) * invDy;
    v[vid] = select(v[vid] - grad * dt, 0.0, k < max(ground, floorAt(i + nx * south)));
  }
  if (k > 0) {
    let wid = i + nx * (j + ny * k);
    let grad = (p[base] - p[base - nx * ny]) * invDz;
    // The wind through the ground itself was set by the slope.
    w[wid] = select(select(w[wid], 0.0, k < ground), w[wid] - grad * dt, k > ground);
  }
  // rho stays bound so the pipeline layout matches the other projection kernels.
  if (rho < -1.0e20) { u[0] = rho; }
}
`;

const diffuseUWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> uOut: array<f32>;
${landWgsl(2)}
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
  if ((i < 1 || i >= nx) && par.wrap < 0.5) {
    uOut[fid] = u[fid];
    return;
  }
  // Faces 0 and nx only get here on a wrapped map, where they are the same face.
  let iL = select(i - 1, nx - 1, i == 0) + nu * (j + ny * k);
  let iR = select(i + 1, 1, i == nx) + nu * (j + ny * k);
  let jB = i + nu * (nearCell(j - 1, ny) + ny * k);
  let jT = i + nu * (nearCell(j + 1, ny) + ny * k);
  let lap =
    (u[iR] - 2.0 * u[fid] + u[iL]) * par.invDx * par.invDx +
    (u[jT] - 2.0 * u[fid] + u[jB]) * par.invDy * par.invDy;
  let ground = max(floorAt(nearCell(i, nx) + nx * j), floorAt(nearCell(i - 1, nx) + nx * j));
  uOut[fid] = select(u[fid] + par.nuMom * lap * par.dt, u[fid], k < ground);
}
`;

const diffuseVWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> v: array<f32>;
@group(1) @binding(1) var<storage, read_write> vOut: array<f32>;
${landWgsl(2)}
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
  if ((j < 1 || j >= ny) && par.wrap < 0.5) {
    vOut[fid] = v[fid];
    return;
  }
  let iL = nearCell(i - 1, nx) + nx * (j + nv * k);
  let iR = nearCell(i + 1, nx) + nx * (j + nv * k);
  let jB = i + nx * (select(j - 1, ny - 1, j == 0) + nv * k);
  let jT = i + nx * (select(j + 1, 1, j == ny) + nv * k);
  let lap =
    (v[iR] - 2.0 * v[fid] + v[iL]) * par.invDx * par.invDx +
    (v[jT] - 2.0 * v[fid] + v[jB]) * par.invDy * par.invDy;
  let ground = max(floorAt(i + nx * nearCell(j, ny)), floorAt(i + nx * nearCell(j - 1, ny)));
  vOut[fid] = select(v[fid] + par.nuMom * lap * par.dt, v[fid], k < ground);
}
`;

const copyWgsl = /* wgsl */ `
${paramsDecl}
@group(1) @binding(0) var<storage, read> src: array<f32>;
@group(1) @binding(1) var<storage, read_write> dst: array<f32>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let idx = i32(id.x + 256u * groups.x * id.y);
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
  seekDetail: { wgsl: seekDetailWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  spreadDetail: { wgsl: spreadDetailWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false },
  ]},
  buoyancy: { wgsl: buoyancyWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
  ]},
  advectU: { wgsl: advectUWgsl(false), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  anchorU: { wgsl: advectUWgsl(true), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  advectV: { wgsl: advectVWgsl(false), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  anchorV: { wgsl: advectVWgsl(true), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  advectW: { wgsl: advectWWgsl(false), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  anchorW: { wgsl: advectWWgsl(true), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true }, { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  fillDiv: { wgsl: fillDivWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: false },
    { binding: 6, readonly: true },
  ]},
  jacobi: { wgsl: pressureJacobiWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  columnPressure: { wgsl: columnPressureWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  coarseColumnPressure: { wgsl: coarseColumnPressureWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  correctVel: { wgsl: correctVelWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
  ]},
  advectScalars: { wgsl: advectWarmWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  terrainLift: { wgsl: terrainLiftWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: true },
  ]},
  terrainWind: { wgsl: terrainWindWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
  ]},
  terrainAir: { wgsl: terrainAirWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  terrainSlope: { wgsl: terrainSlopeWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true },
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
    { binding: 0, readonly: false }, { binding: 1, readonly: true },
  ]},
  windReduce: { wgsl: windReduceWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false },
  ]},
  groundAir: { wgsl: groundAirWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
  ]},
  vortexForce: { wgsl: vortexForceWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: false },
  ]},
  coriolis: { wgsl: coriolisWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: false },
    { binding: 6, readonly: true },
  ]},
  sponge: { wgsl: spongeWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  joinEdges: { wgsl: joinEdgesWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false },
  ]},
  shiftFrame: { wgsl: shiftFrameWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false },
    { binding: 2, readonly: false }, { binding: 3, readonly: false },
  ]},
  freshAir: { wgsl: freshAirWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
  ]},
  openEdges: { wgsl: openEdgesWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
  ]},
  balanceEdges: { wgsl: balanceEdgesWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
  ]},
  inflowAir: { wgsl: inflowAirWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
  moisture: { wgsl: moistureWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
  ]},
  profileRestore: { wgsl: profileRestoreWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true },
  ]},
  mixWarm: { wgsl: mixWarmWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
  ]},
  diffuseU: { wgsl: diffuseUWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
  ]},
  diffuseV: { wgsl: diffuseVWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
  ]},
  surfaceEnergy: { wgsl: surfaceEnergyWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
    { binding: 6, readonly: true }, { binding: 7, readonly: true },
  ]},
  surfaceDrag: { wgsl: surfaceDragWgsl, entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true },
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
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  warmSat: { wgsl: warmSatWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: true },
  ]},
  warmKessler: { wgsl: warmKesslerWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: false }, { binding: 4, readonly: true },
  ]},
  packVolume: { wgsl: packVolumeWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false }, { binding: 7, readonly: true },
  ]},
  columnStats: { wgsl: columnStatsWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false },
  ]},
  coldMicro: { wgsl: coldMicroWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: false }, { binding: 2, readonly: false },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: false },
    { binding: 6, readonly: true },
  ]},
  clearing: { wgsl: clearingWgsl(packedParams, landWgsl(4)), entry: "main", storage: [
    { binding: 0, readonly: false }, { binding: 1, readonly: false }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true },
  ]},
  advectCold: { wgsl: advectColdWgsl(packedParams), entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false }, { binding: 5, readonly: true },
    { binding: 6, readonly: true },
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
  airTrace: { wgsl: airTraceWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true },
    { binding: 5, readonly: false }, { binding: 6, readonly: false },
    { binding: 7, readonly: true },
  ]},
  packTrace: { wgsl: packTraceWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: false },
    { binding: 3, readonly: true },
  ]},
  packEdge: { wgsl: packEdgeWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: true }, { binding: 5, readonly: true },
    { binding: 6, readonly: false }, { binding: 7, readonly: true },
  ]},
  residual: { wgsl: residualWgsl, entry: "main", storage: [
    { binding: 0, readonly: true }, { binding: 1, readonly: true }, { binding: 2, readonly: true },
    { binding: 3, readonly: true }, { binding: 4, readonly: false },
  ]},
};

/**
 * Live WebGPU gate. Storm-scale domains, flat or painted, run on the packed GPU
 * solver when a device is available. Hydrostatic domains stay on the CPU
 * FluidSolver. Parent + nest uses HybridNestBackend.
 */
export const LIVE_WEBGPU_ENABLED = true;

/**
 * Storm-scale domains *may* run on WebGPU when LIVE_WEBGPU_ENABLED;
 * hydrostatic ones and nests stay on the CPU FluidSolver.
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
  return true;
}

/** Parent + nest: GPU parent, CPU child. */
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
  return true;
}

interface Buffers {
  theta: GPUBuffer; qv: GPUBuffer; qc: GPUBuffer; qr: GPUBuffer; p: GPUBuffer;
  qi: GPUBuffer; qs: GPUBuffer; qg: GPUBuffer; qh: GPUBuffer; ni: GPUBuffer;
  u: GPUBuffer; v: GPUBuffer; w: GPUBuffer;
  uBal: GPUBuffer; vBal: GPUBuffer;
  uNext: GPUBuffer; vNext: GPUBuffer; wNext: GPUBuffer;
  div: GPUBuffer; pNext: GPUBuffer;
  /** Which blocks of air need full detail, and the wind worked out for the others (clearAir.ts). */
  seen: GPUBuffer; mask: GPUBuffer; coarseWind: GPUBuffer;
  theta0: GPUBuffer; qv0: GPUBuffer; thetaEnv: GPUBuffer; qvEnv: GPUBuffer;
  p0: GPUBuffer; rho0: GPUBuffer; rho0w: GPUBuffer;
  u0: GPUBuffer; v0: GPUBuffer; exner: GPUBuffer;
  uniforms: GPUBuffer; packUniforms: GPUBuffer;
  packBuf: GPUBuffer; colStats: GPUBuffer;
  packReadback: GPUBuffer; statsReadback: GPUBuffer;
  warmPack: GPUBuffer; warmPackNext: GPUBuffer;
  coldPack: GPUBuffer; coldPackNext: GPUBuffer;
  colThermo: GPUBuffer; colWind: GPUBuffer;
  edgeUV: GPUBuffer;
  /** Heat and vapour the synoptic model adds to each level. */
  vortices: GPUBuffer; freshAir: GPUBuffer; edgeFlux: GPUBuffer; land: GPUBuffer;
  rainAccum: GPUBuffer; precipRate: GPUBuffer; snowDepth: GPUBuffer;
  mapBuf: GPUBuffer; radarAux: GPUBuffer; mapReadback: GPUBuffer; groundReadback: GPUBuffer;
  windReadback: GPUBuffer;
  /** Temperature and vapour near the ground, to find the fronts in. */
  groundAir: GPUBuffer; groundAirReadback: GPUBuffer;
  microUniforms: GPUBuffer;
  ground: GPUBuffer; surfUniforms: GPUBuffer;
  coarseP: GPUBuffer; coarsePNext: GPUBuffer; coarseRhs: GPUBuffer;
  resid: GPUBuffer; coarseZero: GPUBuffer;
  surfReadback: GPUBuffer;
  traceA: GPUBuffer; traceB: GPUBuffer; traceANext: GPUBuffer; traceBNext: GPUBuffer;
  traceUniforms: GPUBuffer; airBuf: GPUBuffer; edgeBuf: GPUBuffer;
  airReadback: GPUBuffer; edgeReadback: GPUBuffer;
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
  private follower = new StormFollower();
  private single = new SingleStorm();
  /** Single-cell mode: the storm that may grow (singleCell.ts). */
  stormRoom: StormRoom | null = null;
  /** Strongest updraft of every column, from the last step. */
  private colLift = new Float32Array(0);
  private stormLightningMemory: StormLightningMemory[] = [];
  private lightningActivity: Float32Array = new Float32Array(0);
  private frameU = 0;
  private frameV = 0;
  private groundEast = 0;
  private groundNorth = 0;

  private device: WebGPUDevice | null = null;
  private b: Buffers | null = null;
  private readback: {
    theta: GPUBuffer; qv: GPUBuffer; qc: GPUBuffer; qr: GPUBuffer; p: GPUBuffer;
    qi: GPUBuffer; qs: GPUBuffer; qg: GPUBuffer; qh: GPUBuffer;
    u: GPUBuffer; v: GPUBuffer; w: GPUBuffer;
    rainAccum: GPUBuffer; precipRate: GPUBuffer; snowDepth: GPUBuffer;
  } | null = null;
  private bgCache = new Map<string, GPUBindGroup>();
  private readonly bufferIds = new WeakMap<GPUBuffer, number>();
  private nextBufferId = 0;
  /**
   * Heat and water are held twice: packed by fours for the step, and one by one for uploads, pictures and copies.
   * Which of the two is out of date. Only passedOn() brings them together, when the other one is needed.
   */
  private packsOld = true;
  private singlesOld = false;
  private peakWind = 25;
  /** On unequal layers: most layers the air rises or sinks through in a second. */
  private peakClimb = 0;
  /** peakWind was measured on the winds the graphics card holds now. */
  private peakWindFresh = false;
  private balanced = new BalancedEnvironment();
  /** Version of the balanced air the buffers hold. */
  private balancedOnGpu = -1;
  private slowClock = 0;
  /** Steps since the start, for how often to look where the clouds are. */
  private maskAge = 0;
  /** The largest kernels have been seen to work, see settleKernels(). */
  private kernelsSettled = false;
  private gpuStepped = false;
  /** Flash rates of the field copy, worked out once per copy: the steps in between ask for them again. */
  private flashRates: Float32Array | null = null;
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
  private surfUnifBG: GPUBindGroup | null = null;
  private traceUnifBG: GPUBindGroup | null = null;
  /** Which of the two buffer pairs holds the newest distances. */
  private traceFlip = false;
  private airCache: AirPack | null = null;
  private coarseNx = 1;
  private coarseNy = 1;
  private lastSurfaceDth = 0;
  private ready = false;
  private initError: string | null = null;
  private shaderError: string | null = null;
  private gaveUp = false;
  private uncapturedErrors: string[] = [];
  private shadersReady: Promise<void> = Promise.resolve();
  /** Kernels do not depend on the grid, so one build serves every run. */
  private pipelinesBuilt: Promise<string | null> | null = null;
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

  /** A solver whose programs were built before the run that will use it. */
  private static spare: WebGPUBackend | null = null;

  /** Starts building the programs of the next solver. Waits only for the graphics card to answer. */
  static async warm(): Promise<void> {
    if (WebGPUBackend.spare) return WebGPUBackend.spare.whenReady();
    const s = new WebGPUBackend();
    WebGPUBackend.spare = s;
    void s.whenReady().then(() => {
      if (!s.device) {
        // Let the run itself try again.
        if (WebGPUBackend.spare === s) WebGPUBackend.spare = null;
        return;
      }
      void s.device.device.lost.then(() => {
        if (WebGPUBackend.spare === s) WebGPUBackend.spare = null;
      });
      s.pipelinesBuilt ??= s.buildPipelines();
    });
    return s.whenReady();
  }

  /** The solver warm() prepared, or a new one. */
  static take(): WebGPUBackend {
    const s = WebGPUBackend.spare;
    WebGPUBackend.spare = null;
    return s ?? new WebGPUBackend();
  }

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
  /** A graphics card is there, but this run cannot use it. */
  get failedOnCard(): boolean { return this.gaveUp || this.device !== null && !this.available; }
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
    let dev: WebGPUDevice | null = null;
    try {
      dev = await withPatience(WebGPUDevice.request(), 15, "The graphics card's start");
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
      this.gaveUp = true;
      this.readyResolve();
      return;
    }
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

  /** Slices of the packed air history: the layers of the grid, or the evenly spaced slices of the picture. */
  private airRows(g: Grid3D): number {
    return g.lv.even ? g.nz : volumeDisplaySize(g.nx, g.ny, g.nz, g.lv).nz;
  }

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
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
    const packCount = disp.nx * disp.ny * disp.nz; // u32 RGBA
    const colCount = g.nx * g.ny; // vec4 per column → 4 f32
    // Large grids fetch through the few small buffers of GpuFetch instead, and these are never used.
    const paced = g.n >= PACED_CELLS;
    const packReadback = d.createReadbackBuffer(paced ? 4 : packCount * 4);
    const statsReadback = d.createReadbackBuffer(this.byteLen(colCount * 4));
    const mapReadback = d.createReadbackBuffer(colCount * 4);
    const groundReadback = d.createReadbackBuffer(colCount * 4);
    const windReadback = d.createReadbackBuffer(this.byteLen(colCount * 4));
    const groundAirReadback = d.createReadbackBuffer(this.byteLen(colCount * 2));
    const theta = mk(g.n, "theta");
    if (!theta) return null;
    const block = g.clearAir?.block ?? 0;
    const blocks = block ? blocksAlong(g.nx, block) * blocksAlong(g.ny, block) * g.nz : 4;
    const points = block ? anchorsAlong(g.nx + 1, block) * anchorsAlong(g.ny + 1, block) * g.nz : 4;
    const edgeCount = 2 * g.ny * g.nz + 2 * g.nx * g.nz;
    const stride = traceStride(g.nx, g.ny);
    const airCells = Math.floor(g.nx / stride) * Math.floor(g.ny / stride) * this.airRows(g);
    return {
      theta, qv: mk(g.n, "qv")!, qc: mk(g.n, "qc")!, qr: mk(g.n, "qr")!, p: mk(g.n, "p")!,
      qi: mk(g.n, "qi")!, qs: mk(g.n, "qs")!, qg: mk(g.n, "qg")!, qh: mk(g.n, "qh")!, ni: mk(g.n, "ni")!,
      u: mk(g.nu, "u")!, v: mk(g.nv, "v")!, w: mk(g.nw, "w")!,
      uBal: mk(g.nu, "uBal")!, vBal: mk(g.nv, "vBal")!,
      uNext: mk(g.nu, "uNext")!, vNext: mk(g.nv, "vNext")!, wNext: mk(g.nw, "wNext")!,
      div: mk(g.n, "div")!, pNext: mk(g.n, "pNext")!,
      seen: mk(blocks, "seen")!, mask: mk(blocks, "mask")!, coarseWind: mk(points, "coarseWind")!,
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
      groundAir: mk(colCount * 2, "groundAir")!,
      groundAirReadback,
      edgeUV: mk(8 * edgeCount, "edgeUV")!,
      vortices: mk(driveLength(g.nz), "vortices")!,
      freshAir: mk(8 * g.nz, "freshAir")!,
      edgeFlux: mk(4 * (g.nx + g.ny) * (1 + g.nz), "edgeFlux")!,
      land: mk(LAND_FLOATS * colCount, "land")!,
      rainAccum: mk(colCount, "rainAccum")!,
      precipRate: mk(colCount, "precipRate")!,
      snowDepth: mk(colCount, "snowDepth")!,
      mapBuf: mk(colCount, "map")!,
      radarAux: mk(colCount + 2 * g.nz, "radarAux")!,
      mapReadback,
      groundReadback,
      windReadback,
      microUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      coarseP: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseP")!,
      coarsePNext: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarsePNext")!,
      coarseRhs: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseRhs")!,
      resid: mk(g.n, "resid")!,
      coarseZero: mk(Math.max(1, Math.ceil(g.nx / 2) * Math.ceil(g.ny / 2) * g.nz), "coarseZero")!,
      surfReadback: d.createReadbackBuffer(this.byteLen(colCount)),
      ground: mk(colCount * GROUND_FLOATS, "ground")!,
      surfUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      traceA: mk(g.n * 4, "traceA")!,
      traceB: mk(g.n * 4, "traceB")!,
      traceANext: mk(g.n * 4, "traceANext")!,
      traceBNext: mk(g.n * 4, "traceBNext")!,
      traceUniforms: d.createBuffer(this.byteLen(UNIFORM_COUNT), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      airBuf: mk(airCells * 4, "air")!,
      edgeBuf: mk(packCount, "edge")!,
      airReadback: d.createReadbackBuffer(paced ? 4 : this.byteLen(airCells * 4)),
      edgeReadback: d.createReadbackBuffer(paced ? 4 : this.byteLen(packCount)),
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
    this.fetcher?.destroy();
    this.fetcher = null;
    this.bgCache.clear();
  }

  private fetcher: GpuFetch | null = null;
  private fetching(): GpuFetch {
    const d = this.dev();
    return (this.fetcher ??= new GpuFetch(d.device, (bytes) => d.createReadbackBuffer(bytes)));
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
      qi: mk(g.n)!, qs: mk(g.n)!, qg: mk(g.n)!, qh: mk(g.n)!,
      u: mk(g.nu)!, v: mk(g.nv)!, w: mk(g.nw)!,
      rainAccum: mk(g.nx * g.ny)!, precipRate: mk(g.nx * g.ny)!, snowDepth: mk(g.nx * g.ny)!,
    };
    return this.readback;
  }

  /** Keyed by the buffers themselves, as some of them trade places (see trade()). */
  private cachedBG(kernel: string, bufs: GPUBuffer[]): GPUBindGroup {
    let cacheKey = kernel;
    for (const buf of bufs) {
      let id = this.bufferIds.get(buf);
      if (id === undefined) this.bufferIds.set(buf, (id = this.nextBufferId++));
      cacheKey += `,${id}`;
    }
    const hit = this.bgCache.get(cacheKey);
    if (hit) return hit;
    const bg = this.bindGroup(bufs, this.storLayout.get(kernel)!);
    this.bgCache.set(cacheKey, bg);
    return bg;
  }

  /** Two buffers of the same size change roles, which saves copying one into the other. */
  private trade(a: Buffers, x: "u" | "v" | "w" | "p" | "coarseP" | "warmPack" | "coldPack"): void {
    const y = `${x}Next` as const;
    [a[x], a[y]] = [a[y], a[x]];
  }

  /** Bring the packed heat and water up to date, or the single fields. */
  private passedOn(pass: GPUComputePassEncoder, to: "packs" | "singles"): void {
    if (to === "packs" ? !this.packsOld : !this.singlesOld) return;
    const b = this.b!;
    const warm = [b.theta, b.qv, b.qc, b.qr];
    const cold = [b.qi, b.qs, b.qg, b.qh];
    const jobs: [string, GPUBuffer[]][] = to === "packs"
      ? [["packWarm", [...warm, b.warmPack]], ["packCold", [...cold, b.coldPack]]]
      : [["unpackWarm", [b.warmPack, ...warm]], ["unpackCold", [b.coldPack, ...cold]]];
    for (const [key, bufs] of jobs) {
      pass.setPipeline(this.pipe.get(key)!);
      pass.setBindGroup(0, this.unifBG!);
      pass.setBindGroup(1, this.cachedBG(key, bufs));
      pass.dispatchWorkgroups(...rowsOfGroups(this.grid.n));
    }
    if (to === "packs") this.packsOld = false;
    else this.singlesOld = false;
  }

  private uploadColThermo(fields: SimFields, g: Grid3D, b: Buffers): void {
    const packed = new Float32Array(g.nz * 8);
    const ceiling = vapourCeiling(fields);
    for (let k = 0; k < g.nz; k++) {
      packed[k * 4] = fields.p0[k];
      packed[k * 4 + 1] = exnerFromP(fields.p0[k]);
      packed[k * 4 + 2] = fields.rho0[k];
      packed[k * 4 + 3] = fields.theta0[k];
      const o = (k + g.nz) * 4;
      packed[o] = fields.qv0[k];
      packed[o + 1] = fields.u0[k];
      packed[o + 2] = fields.v0[k];
      packed[o + 3] = ceiling;
    }
    this.writeBuffer(b.colThermo, packed);
  }

  /** What is painted under this map, null on bare flat land. */
  private land: ReturnType<typeof sampleLand> | null = null;
  private sstC = 22;

  /** Air that will blow in through each edge. */
  private upstream: UpstreamAir | null = null;
  private readonly largeScale = new LargeScaleFollower();
  private thermalTick = 0;
  /** Storm time since the surroundings last followed the edges (s). */
  private edgeClock = 0;
  private edgeLand: Float32Array = new Float32Array(0);

  /** `anew`: the winds of the map were set as well, so the edges must not take this for a change of the weather. */
  private uploadEdgeWinds(b: Buffers, anew = false): void {
    const g = this.grid;
    if (anew) this.writeBuffer(b.edgeFlux, new Float32Array(4 * (g.nx + g.ny) * (1 + g.nz)));
    const faces = 2 * g.nz * (g.nx + g.ny);
    const data = new Float32Array(8 * faces);
    const put = (at: number, edge: DomainEdge, along: number, k: number) => {
      const s = edgeAir(edge, along, k);
      data[at] = edge === "west" || edge === "east" ? s.u : s.v;
      data[faces + at] = s.theta;
      const cap = qsat(TFromTheta(s.theta, this.fields.p0[k]), this.fields.p0[k]) * Math.max(inflowHumidity(k), s.qc + s.qi > 0 ? 1 : 0);
      data[2 * faces + at] = Math.min(cap, s.qv);
      data[3 * faces + at] = s.qc;
      data[4 * faces + at] = s.qr;
      data[5 * faces + at] = s.qi;
      data[6 * faces + at] = s.qs;
      data[7 * faces + at] = edge === "west" || edge === "east" ? s.v : s.u;
    };
    for (let k = 0; k < g.nz; k++) {
      for (let j = 0; j < g.ny; j++) {
        const yn = j / Math.max(1, g.ny - 1);
        put(j + g.ny * k, "west", yn, k);
        put(g.ny * g.nz + j + g.ny * k, "east", yn, k);
      }
      for (let i = 0; i < g.nx; i++) {
        const xn = i / Math.max(1, g.nx - 1);
        put(2 * g.ny * g.nz + i + g.nx * k, "south", xn, k);
        put(2 * g.ny * g.nz + g.nx * g.nz + i + g.nx * k, "north", xn, k);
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
  private uploadBalancedEnvironment(): void {
    if (!this.b) return;
    this.balanced.refresh(this.grid, this.fields);
    if (this.balancedOnGpu === this.balanced.version) return;
    this.writeBuffer(this.b.thetaEnv, this.balanced.theta);
    this.writeBuffer(this.b.qvEnv, this.balanced.qv);
    // The wind the pattern holds in balance has moved with it.
    if (this.fields.uBal && this.fields.vBal) {
      this.writeBuffer(this.b.uBal, this.fields.uBal);
      this.writeBuffer(this.b.vBal, this.fields.vBal);
    }
    this.balancedOnGpu = this.balanced.version;
  }

  private uploadFields(fields: SimFields, g: Grid3D, b: Buffers): void {
    this.packsOld = true;
    this.singlesOld = false;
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
    this.peakWindFresh = false;
    this.writeBuffer(b.u, fields.u);
    this.writeBuffer(b.v, fields.v);
    this.writeBuffer(b.w, fields.w);
    ensureBalancedWind(fields);
    this.writeBuffer(b.uBal, fields.uBal!);
    this.writeBuffer(b.vBal, fields.vBal!);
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
    this.uploadTables(g, fields, b);
    this.maskAge = 0;
    this.uploadColThermo(fields, g, b);
    this.uploadEdgeWinds(b, true);
    const mask = buildLandMask(g.nx, g.ny, getActiveSynoptic().marine, this.land?.water);
    this.writeBuffer(b.land, landTable(g, mask, this.land));
    this.writeBuffer(b.rainAccum, fields.rainAccum);
    this.writeBuffer(b.precipRate, fields.precipRate);
    this.writeBuffer(b.snowDepth, fields.snowDepth);
  }

  private setPackUniforms(g: Grid3D): void {
    const d = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = d.nx; u[4] = d.ny; u[5] = d.nz;
    u[6] = d.sx; u[7] = d.sy; u[8] = d.sz;
    u.set(this.tables.rows, 16);
    this.dev().queue.writeBuffer(this.b!.packUniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  private setUniforms(g: Grid3D, dt: number): void {
    const adv = getAdvanced();
    const syn = getActiveSynoptic();
    const lat =
      syn.enabled !== false && Number.isFinite(syn.latitudeDeg)
        ? syn.latitudeDeg
        : this.radiation.latitudeDeg;
    const ff = coriolisF(lat, adv.coriolisScale);
    const u = new Float32Array(PARAM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[3] = g.dx; u[4] = g.dy; u[5] = g.dz;
    u[6] = 1 / g.dx; u[7] = 1 / g.dy; u[8] = 1 / g.dz;
    u[9] = dt; u[10] = 1 / Math.max(1e-6, dt); u[11] = G * adv.buoyancyScale;
    u[12] = g.nx + 1; u[13] = g.ny + 1; u[14] = g.nz + 1;
    u[15] = g.nx * g.ny;
    u[16] = Math.cos(ff * dt);
    u[17] = -Math.sin(ff * dt);
    // The kernel that calms the lid and the edges also keeps other storms small.
    u[18] = getToggles().enableSponge ? adv.spongeStrength : 0;
    u[19] = Math.max(0.05, Math.min(0.6, adv.qvFloorFrac));
    const tau = Math.max(2, adv.profileNudgeTau) * 3600;
    u[20] = 1 - Math.exp(-dt / tau);
    u[21] = this.getSolarStatus().sunFrac;
    // Same turbulence coefficients as applySmagorinsky on the CPU.
    const visc = Math.max(0.05, adv.viscosityScale);
    const cs2 = (CS * Math.cbrt(g.dx * g.dy * g.dz)) ** 2;
    const nuH = cs2 * Math.max(0.05, adv.horizMixing) * visc;
    const nuCap = (NU_CAP_FRAC * Math.min(g.dx, g.dy) ** 2) / Math.max(dt, 1e-3);
    u[22] = Math.min(nuCap, nuH * 0.02);
    u[23] = Math.min(2, Math.max(1, Math.floor(Math.min(g.nx, g.ny) / 32)));
    u[24] = Math.min(g.nz - 1, Math.ceil(g.lv.faceOf(3500)));
    u[25] = getToggles().enableColdPool ? adv.coldPoolStrength : 0;
    u[26] = nuH;
    u[27] = cs2 * Math.max(0.05, adv.vertMixing) * visc;
    this.coarseNx = Math.max(1, Math.ceil(g.nx / 2));
    this.coarseNy = Math.max(1, Math.ceil(g.ny / 2));
    u[28] = this.coarseNx;
    u[29] = this.coarseNy;
    u[30] = g.dx * 2;
    u[31] = g.dy * 2;
    const pace = Math.max(0.2, adv.microphysicsPace);
    u[32] = 0.001 * adv.autocRate * pace;
    u[33] = 0.0005 * adv.qcrit;
    u[34] = ACCRETION * adv.accrRate * pace;
    u[35] = adv.evapRain * pace;
    u[36] = adv.rainFallPhys;
    u[37] = this.upstream?.thermalSwing ?? 0;
    const tog = getToggles();
    u[38] = tog.enableIceNucleation ? adv.iceNucleation : 0;
    u[39] = adv.iceAutoconvRate;
    u[40] = adv.iceAutoconvThresh;
    u[41] = tog.enableRiming ? adv.rimingRate : 0;
    u[42] = adv.snowToGraupelRate;
    u[43] = adv.snowToGraupelThresh;
    u[44] = tog.enableHailProcess ? adv.hailGrowth : 0;
    u[45] = tog.enableMelting ? adv.meltingRate : 0;
    u[46] = g.wrap ? 1 : 0;
    u[47] = calmCells(g, this.hydrostatic === "on");
    u[48] = g.lv.even ? 1 : 0;
    u[49] = this.tables.sponge0;
    u[50] = g.zTop;
    u.set(clearAirParams(g, dt), 51);
    u.set(terrainParams(dt), 60);
    if (this.stormRoom) u.set([this.stormRoom.x, this.stormRoom.y, this.stormRoom.room], 68);
    u[71] = clearingRate();
    this.dev().queue.writeBuffer(this.b!.uniforms, 0, u.buffer, u.byteOffset, u.byteLength);
    this.dev().queue.writeBuffer(this.b!.microUniforms, 0, u.buffer, u.byteOffset, u.byteLength);
  }

  private vortices: TornadoState[] = [];

  /** Heights of the layers for the kernels (levelsWgsl.ts). */
  private tables: { lev: Float32Array; rows: Float32Array; sponge0: number } = { lev: new Float32Array(0), rows: new Float32Array(0), sponge0: 0 };

  private uploadTables(g: Grid3D, fields: SimFields, b: Buffers): void {
    let sponge0 = 0;
    while (sponge0 < g.nz - 1 && g.lv.underLid(sponge0) < 0) sponge0++;
    this.tables = { lev: levelTable(g), rows: sliceTable(g), sponge0 };
    const line = pressureTable(g, fields.rho0, fields.rho0w);
    const both = new Float32Array(2 * line.length);
    both.set(this.tables.lev);
    both.set(line, line.length);
    for (const buf of [b.uniforms, b.microUniforms]) {
      this.dev().queue.writeBuffer(buf, 4 * PARAM_COUNT, both.buffer, both.byteOffset, both.byteLength);
    }
  }

  private setMicroDt(dt: number): void {
    const u = new Float32Array(2);
    u[0] = dt;
    u[1] = 1 / Math.max(1e-6, dt);
    this.dev().queue.writeBuffer(this.b!.microUniforms, 9 * 4, u.buffer, u.byteOffset, u.byteLength);
  }

  /**
   * Compile every kernel. Resolves with the first error, or null.
   * Slow drivers take many seconds, and a kernel dispatched before it has
   * compiled does nothing, so callers must wait for this before stepping.
   */
  private async buildPipelines(): Promise<string | null> {
    const d = this.dev();
    const jobs: Promise<string | null>[] = [];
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
      jobs.push(
        d.device
          .createComputePipelineAsync({
            layout: pipelineLayout,
            compute: { module, entryPoint: spec.entry },
          })
          .then(
            (pipeline) => {
              this.pipe.set(key, pipeline);
              return null;
            },
            async (err: unknown) => {
              const info = await module.getCompilationInfo();
              const msg = info.messages.find((m) => m.type === "error");
              return `${key}: ${msg?.message ?? (err instanceof Error ? err.message : String(err))}`;
            },
          ),
      );
    }
    try {
      // Other programs being built at the same time can hold these up for most of a minute.
      const errors = await withPatience(Promise.all(jobs), 60, "Building the physics programs", () => this.pipe.size);
      return errors.find((e) => e !== null) ?? null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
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
    this.flashRates = null;
    this.peakWind = 25;
    this.startFields(sounding, opts);
    this.meetLargeScale(opts);
    setActiveBoundarySoundings(
      opts.boundaries ?? defaultBoundarySoundings(sounding),
      grid.lv,
      sounding,
    );
    this.installLand(opts);
    this.startUpstream();
    this.groundEast = 0;
    this.groundNorth = 0;
    if (this.followStorm) this.enterFrame();
    const b = this.allocBuffers(grid);
    if (!b) {
      this.ready = false;
      return;
    }
    this.b = b;
    this.balancedOnGpu = -1;
    this.uploadFields(this.fields, grid, this.b);
    this.uploadBalancedEnvironment();
    this.uncapturedErrors = [];
    this.pipelinesBuilt ??= this.buildPipelines();
    this.shadersReady = this.pipelinesBuilt.then((error) => {
      if (!error) return;
      this.shaderError = error;
      this.initError = `WebGPU shader error: ${error}`;
      this.ready = false;
    });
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
    this.surfUnifBG = d.device.createBindGroup({
      layout: this.unifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.surfUniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.traceUnifBG = d.device.createBindGroup({
      layout: this.unifLayout!,
      entries: [{ binding: 0, resource: { buffer: b.traceUniforms, offset: 0, size: this.byteLen(UNIFORM_COUNT) } }],
    });
    this.traceFlip = false;
    this.airCache = null;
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
    this.slowClock = 0;
    this.restartGround();
    this.startFields(sounding, opts);
    this.meetLargeScale(opts);
    setActiveBoundarySoundings(
      opts.boundaries ?? defaultBoundarySoundings(sounding),
      this.grid.lv,
      sounding,
    );
    this.installLand(opts);
    this.startUpstream();
    if (this.followStorm) this.enterFrame();
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.uploadBalancedEnvironment();
      this.clearTrace();
      this.gpuStepped = false;
      this.flashRates = null;
      this.packDirty = true;
    }
  }

  /** The air of the sounding, over the painted sea if there is one. */
  private startFields(sounding: SoundingLevel[], opts: InitOptions): void {
    const g = this.grid;
    const spec = opts.surface;
    setActiveWater(oceanMaskOf(spec), oceanTempOf(spec));
    const sfc = interpolateProfile(sounding, 0);
    setPatternScale(g.nx * g.dx, g.ny * g.dy, sfc.T, sfc.p, Math.max(g.dx, g.dy));
    initFromSounding(g, sounding, this.fields, bubbleWaitsForLand(opts) ? { ...opts, bubbleStrength: 0 } : opts);
  }

  /** Put the painted land under the air. */
  private installLand(opts: InitOptions): void {
    const spec = opts.surface;
    this.land = spec ? sampleLand(spec, this.grid) : null;
    this.sstC = spec?.sstC ?? 22;
    if (bubbleWaitsForLand(opts)) {
      spawnInitBubble(this.grid, this.fields, opts, bubbleOverLand(this.grid, opts, this.land?.height));
    }
    this.fillHills();
  }

  /** Make the cells inside the hills fit the air above them. */
  private fillHills(): void {
    const open = this.land?.openK ?? null;
    fillHillWind(this.grid, this.fields, open);
    fillHillAir(this.grid, this.fields, open);
  }

  private clearTrace(): void {
    const { b } = this;
    if (!b) return;
    const enc = this.dev().device.createCommandEncoder();
    for (const buf of [b.traceA, b.traceB, b.traceANext, b.traceBNext]) enc.clearBuffer(buf);
    this.dev().queue.submit([enc.finish()]);
  }

  private setTraceUniforms(g: Grid3D, dt: number, resetA = false, resetB = false): void {
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
    const u = new Float32Array(20 + 8 * LEVEL_ROWS);
    u.set([
      g.nx, g.ny, g.nz, dt,
      g.dx, g.dy, g.dz, traceStride(g.nx, g.ny),
      resetA ? 1 : 0, resetB ? 1 : 0, EDGE_DRY, EDGE_WET,
      disp.nx, disp.ny, disp.nz, traceShare(this.time),
      g.wrap ? 1 : 0, this.airRows(g), g.lv.even ? 1 : 0, g.clearAir?.block ?? 0,
    ]);
    u.set(this.tables.lev, 20);
    u.set(this.tables.rows, 20 + 4 * LEVEL_ROWS);
    this.writeBuffer(this.b!.traceUniforms, u);
  }

  /** Carry the distances the air has travelled over the stretch just simulated. */
  private traceAir(from: number, elapsed: number): void {
    const b = this.b!;
    const g = this.grid;
    const d = this.dev();
    for (const t of traceSteps(from, elapsed)) {
      this.setTraceUniforms(g, t.dt, t.resetA, t.resetB);
      const enc = d.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.pipe.get("airTrace")!);
      pass.setBindGroup(0, this.traceUnifBG!);
      pass.setBindGroup(1, this.traceFlip
        ? this.cachedBG("airTrace", [b.u, b.v, b.w, b.traceANext, b.traceBNext, b.traceA, b.traceB, b.mask])
        : this.cachedBG("airTrace", [b.u, b.v, b.w, b.traceA, b.traceB, b.traceANext, b.traceBNext, b.mask]));
      pass.dispatchWorkgroups(Math.ceil(g.nx / 8), Math.ceil(g.ny / 8), Math.ceil(g.nz / 4));
      pass.end();
      d.queue.submit([enc.finish()]);
      this.traceFlip = !this.traceFlip;
    }
  }

  /** Air history and cloud edge that go with the newest cloud volume. */
  packAir(): AirPack | null {
    return this.airCache;
  }

  private startUpstream(): void {
    setBoundaryFrameShift(0, 0);
    setBoundaryMap(this.grid);
    this.upstream = new UpstreamAir(this.grid, this.fields);
    this.edgeClock = 0;
    drawUnevenAir(this.grid);
    addUnevenAir(this.grid, this.fields, this.land?.openK);
    this.fillHills();
    this.thermalTick = 0;
    this.edgeLand = buildLandMask(this.grid.nx, this.grid.ny, getActiveSynoptic().marine, this.land?.water);
  }

  /** Change lateral inflow soundings without restarting the run. */
  setBoundarySoundings(setup: BoundarySoundingSetup): void {
    setActiveBoundarySoundings(
      setup,
      this.grid.lv,
      setup.west,
      this.upstream,
    );
    if (!this.b) return;
    this.uploadColThermo(this.fields, this.grid, this.b);
    this.uploadEdgeWinds(this.b);
  }

  /** Read GPU state into the CPU mirror before a CPU-side field edit. */
  async prepareCpuEdit(): Promise<void> {
    if (this.gpuStepped) await this.readbackFields();
  }

  /** Swap the synoptic pattern of the running simulation. */
  setSynoptic(setup: SynopticSetup): void {
    const previous = getActiveSynoptic();
    setActiveSynoptic(setup);
    applySynopticPattern(this.grid, this.fields, previous, getActiveSynoptic());
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.uploadBalancedEnvironment();
      this.gpuStepped = false;
      this.flashRates = null;
      this.packDirty = true;
    }
  }

  setFollowStorm(on: boolean): void {
    if (on === this.followStorm) return;
    if (on) {
      this.enterFrame();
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
      this.flashRates = null;
      this.packDirty = true;
    }
  }

  /** Set the map moving at the speed the wind profile suggests. */
  private enterFrame(): void {
    const m = startingFrame(this.fields.u0, this.fields.v0, this.grid.lv);
    this.frameU = m.u;
    this.frameV = m.v;
    this.follower.reset(m);
    this.applyFrameToWinds(true);
  }

  /** Change the speed of the map. The air keeps its speed over the ground. */
  moveFrame(du: number, dv: number): void {
    if (du === 0 && dv === 0) return;
    this.frameU += du;
    this.frameV += dv;
    this.shiftWinds(-du, -dv);
    setBoundaryFrameShift(-this.frameU, -this.frameV);
    const b = this.b;
    if (!b) return;
    const g = this.grid;
    const d = this.dev();
    const u = new Float32Array(UNIFORM_COUNT);
    u[0] = g.nx; u[1] = g.ny; u[2] = g.nz;
    u[16] = du;
    u[17] = dv;
    this.writeBuffer(b.surfUniforms, u);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("shiftFrame")!);
    pass.setBindGroup(0, this.surfUnifBG!);
    pass.setBindGroup(1, this.cachedBG("shiftFrame", [b.u, b.v, b.uBal, b.vBal]));
    pass.dispatchWorkgroups(Math.ceil((g.nx + 1) / TILE_X), Math.ceil((g.ny + 1) / TILE_Y), g.nz);
    pass.end();
    d.queue.submit([enc.finish()]);
    this.writeBuffer(b.u0, this.fields.u0);
    this.writeBuffer(b.v0, this.fields.v0);
    this.uploadColThermo(this.fields, g, b);
    this.uploadEdgeWinds(b, true);
    this.peakWindFresh = false;
  }

  setVortices(list: TornadoState[]): void {
    this.vortices = list;
  }

  /** Speed of the map over the ground, m/s. */
  frameVelocity(): { u: number; v: number } {
    return this.followStorm ? { u: this.frameU, v: this.frameV } : { u: 0, v: 0 };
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
    this.shiftWinds(du, dv);
    setBoundaryFrameShift(enter ? -this.frameU : 0, enter ? -this.frameV : 0);
  }

  private shiftWinds(du: number, dv: number): void {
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
    const next = ((hour % 24) + 24) % 24;
    const gap = Math.abs(next - this.radiation.solarHour);
    // Jumping the clock puts the ground where that hour would have it.
    if (Math.min(gap, 24 - gap) > 0.5) this.restartGround();
    this.radiation.solarHour = next;
  }

  /** Zero skin temperature tells the kernel to rebuild the ground. */
  private restartGround(): void {
    if (!this.b) return;
    const g = this.grid;
    this.writeBuffer(this.b.ground, new Float32Array(g.nx * g.ny * GROUND_STRIDE));
  }

  /** Ground state per column (layout in surfaceEnergyWgsl.ts), for tests. */
  readGround(): Promise<Float32Array> {
    return this.readFloats(this.b!.ground, this.byteLen(this.grid.nx * this.grid.ny * GROUND_STRIDE));
  }

  /** Blocks with full detail (clearAir.ts), 1 for each, for tests. */
  readDetail(): Promise<Float32Array> {
    return this.readFloats(this.b!.mask, this.b!.mask.size);
  }

  private async readFloats(from: GPUBuffer, bytes: number): Promise<Float32Array> {
    const d = this.dev();
    const rb = d.createReadbackBuffer(bytes);
    const enc = d.device.createCommandEncoder();
    enc.copyBufferToBuffer(from, 0, rb, 0, bytes);
    d.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(rb.getMappedRange()).slice();
    rb.unmap();
    rb.destroy();
    return out;
  }
  getSolarStatus(): SolarStatus {
    return solarStatus(this.radiation);
  }

  /**
   * Submit GPU dynamical core + warm/cold micro. Fields stay device-resident;
   * only pack/stats are read back via syncDisplay(). Set fullReadback for
   * hybrid nest sync or debug mirrors.
   */
  /**
   * Some drivers (seen on Intel) first run a new kernel from a quick build and
   * swap in the full one seconds later. An early return inside a helper function
   * made that quick build write nothing, which wiped out temperature. The
   * kernels are written to avoid it; this makes sure, on scratch buffers, before
   * the first step. Normally one pass, a few hundredths of a second.
   */
  private async settleKernels(): Promise<void> {
    const b = this.b!;
    const g = this.grid;
    const d = this.dev();
    const size = this.byteLen(g.n * 4);
    const rb = d.createBuffer(3 * size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    // Cloud at -53 C or colder, which has to freeze at once.
    const cloud = new Float32Array(g.n * 4);
    for (let i = 0; i < cloud.length; i += 4) {
      cloud[i] = 220;
      cloud[i + 2] = 1e-3;
    }
    const blank = new Float32Array(g.n * 4).fill(-1);
    this.setUniforms(g, 1);
    this.packsOld = true;
    const t0 = performance.now();
    let settled = false;
    while (performance.now() - t0 < 30000) {
      this.writeBuffer(b.warmPack, cloud);
      this.writeBuffer(b.coldPack, new Float32Array(g.n * 4));
      this.writeBuffer(b.warmPackNext, blank);
      this.writeBuffer(b.coldPackNext, blank);
      const enc = d.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      const run = (key: string, nz: number, bufs: GPUBuffer[]) => {
        pass.setPipeline(this.pipe.get(key)!);
        pass.setBindGroup(0, this.unifBG!);
        pass.setBindGroup(1, this.cachedBG(key, bufs));
        pass.dispatchWorkgroups(Math.ceil(g.nx / TILE_X), Math.ceil(g.ny / TILE_Y), nz);
      };
      run("advectScalars", g.nz, [b.u, b.v, b.w, b.warmPack, b.warmPackNext, b.colThermo, b.land]);
      run("advectCold", g.nz, [b.u, b.v, b.w, b.coldPack, b.coldPackNext, b.colThermo, b.land]);
      run("coldMicro", 1, [b.colThermo, b.warmPack, b.coldPack, b.w, b.rainAccum, b.snowDepth, b.land]);
      pass.end();
      enc.copyBufferToBuffer(b.warmPackNext, 0, rb, 0, size);
      enc.copyBufferToBuffer(b.coldPackNext, 0, rb, size, size);
      enc.copyBufferToBuffer(b.warmPack, 0, rb, 2 * size, size);
      d.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(rb.getMappedRange());
      let good = true;
      const open = this.land?.openK;
      const layer = g.nx * g.ny;
      for (let i = 0; good && i < cloud.length; i += 4) {
        // Nothing freezes inside a hill.
        if (open && i / 4 < layer * open[(i / 4) % layer]) continue;
        good = out[i] > 0 && out[cloud.length + i] >= 0 && out[2 * cloud.length + i + 2] === 0;
      }
      rb.unmap();
      settled = good;
      if (good) break;
      await new Promise((done) => setTimeout(done, 200));
    }
    if (!settled) console.warn("Stormforge: the graphics driver did not run the transport kernels correctly");
    rb.destroy();
    // The frozen cloud may have reached the ground.
    this.writeBuffer(b.rainAccum, this.fields.rainAccum);
    this.writeBuffer(b.snowDepth, this.fields.snowDepth);
    this.kernelsSettled = true;
  }

  async step(dt: number, submitted?: () => void): Promise<void> {
    await this.whenShadersReady();
    if (!this.available || !this.b || !this.pipe.size || dt <= 0) return;
    if (!this.kernelsSettled) await this.settleKernels();
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    const adv = getAdvanced();
    const tog = getToggles();

    const isHydrostatic =
      this.hydrostatic === "on" ||
      (this.hydrostatic === "auto" && Math.min(g.dx, g.dy) > 4000);
    this.uploadBalancedEnvironment();
    if (!this.peakWindFresh) await this.reduceWinds();
    this.stormRoom = null;
    if (this.single.works(g, isHydrostatic)) {
      if (this.single.due(this.time)) this.single.look(this.time, g, (ij) => this.colLift[ij], this.frameOffset());
      this.stormRoom = this.single.room(this.time, g, this.frameOffset());
    }
    const cflSafe = 0.5 * Math.max(0.5, Math.min(1.5, adv.cflSafety));
    const cflLen = isHydrostatic
      ? Math.min(g.dx, g.dy)
      : Math.min(g.dx, g.dy, g.dz);
    const wind = Math.min(120, Math.max(this.peakWind, 1));
    const hMax = Math.max(1e-3, Math.min((cflSafe * cflLen) / wind, g.lv.even ? Infinity : cflSafe / Math.max(1e-6, this.peakClimb)));
    let sub = Math.max(1, Math.ceil(dt / hMax));
    if (sub > 400) sub = 400;
    const h = Math.min(hMax, dt / sub);

    const MICRO_MAX = 8;
    const clears = clearingRate() > 0;
    const useMg = g.nx >= 8 && g.ny >= 8;
    const rounds = pressureRounds(g.lv.plan);
    const preIters = useMg ? rounds : 3 * rounds;
    const postIters = preIters;
    const coarseIters = 12;

    const vortices = isHydrostatic ? null : prepareVortices(g, this.fields, this.vortices);
    if (vortices) this.writeBuffer(b.vortices, vortices);

    this.setUniforms(g, h);
    let enc = d.device.createCommandEncoder();
    let pass = enc.beginComputePass();
    let passOpen = true;

    const paced = g.n >= PACED_CELLS;
    let full = false;
    if (paced) this.pace.begin();
    /** Large grids: when enough work has come together, hands it over and waits until the card has room for more. */
    const breathe = async () => {
      if (!full) return;
      full = false;
      flushPass();
      await this.pace.handedOver(d.queue);
      reopenPass();
    };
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

    const dispatch = (
      key: string,
      nxg: number,
      nyg: number,
      nzg: number,
      bufs: GPUBuffer[],
      unifBG: GPUBindGroup = this.unifBG!,
    ) => {
      const pipeline = this.pipe.get(key)!;
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, unifBG);
      pass.setBindGroup(1, this.cachedBG(key, bufs));
      // Those that run over one layer mostly work on whole columns.
      if (paced && this.pace.add(nxg * nyg * (nzg === 1 && nyg > 1 ? g.nz : nzg))) full = true;
      if (key === "copy") {
        pass.dispatchWorkgroups(...rowsOfGroups(nxg));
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

    const copy1d = (src: GPUBuffer, dst: GPUBuffer, count: number) => {
      dispatch("copy", count, 1, 1, [src, dst]);
    };
    const painted = !!this.land?.height;
    const windInHills = () => dispatch("terrainWind", g.nx + 1, g.ny + 1, 1, [b.u, b.v, b.land]);
    /** Cells inside the hills repeat the lowest open one. Last in line: a push or a mix after it undoes the fit. */
    const fitHills = () => {
      if (!painted) return;
      windInHills();
      dispatch("terrainAir", g.nx, g.ny, 1, [b.u, b.v, b.w, b.warmPack, b.coldPack, b.colThermo, b.land]);
    };

    // Unequal layers: whole columns at once, one group for each patch of columns.
    const columns = !g.lv.even;
    const levels = columns ? 1 : g.nz;
    const jacobiFine = async (iters: number) => {
      for (let it = 0; it < iters; it++) {
        if (full) await breathe();
        dispatch(columns ? "columnPressure" : "jacobi", g.nx, g.ny, levels, [b.p, b.div, b.rho0, b.rho0w, b.pNext]);
        this.trade(b, "p");
      }
    };

    const jacobiCoarse = async (iters: number) => {
      for (let it = 0; it < iters; it++) {
        if (full) await breathe();
        dispatch(columns ? "coarseColumnPressure" : "coarseJacobi", this.coarseNx, this.coarseNy, levels, [
          b.coarseP, b.coarseRhs, b.rho0, b.rho0w, b.coarsePNext,
        ]);
        this.trade(b, "coarseP");
      }
    };

    const clear = g.clearAir;
    this.passedOn(pass, "packs");
    this.singlesOld = true;
    for (let s = 0; s < sub; s++) {
      if (clear && this.maskAge++ % clear.every === 0) {
        const bx = blocksAlong(g.nx, clear.block);
        const by = blocksAlong(g.ny, clear.block);
        // Twice the count: these groups are half as wide as the others.
        dispatch("seekDetail", 2 * bx, 2 * by, 1, [b.warmPack, b.coldPack, b.w, b.seen, b.land]);
        dispatch("spreadDetail", bx, by, g.nz, [b.seen, b.mask]);
      }

      if (!isHydrostatic && tog.enableBuoyancy) {
        dispatch("buoyancy", g.nx, g.ny, 1, [
          b.warmPack, b.thetaEnv, b.qvEnv, b.w, b.coldPack, b.land,
        ]);
      }

      dispatch("coriolis", Math.max(g.nx + 1, g.nx), Math.max(g.ny + 1, g.ny), g.nz, [
        b.u, b.v, b.uBal, b.vBal, b.uNext, b.vNext, b.land,
      ]);
      if (!vortices) {
        this.trade(b, "u");
        this.trade(b, "v");
      } else {
        copy1d(b.uNext, b.u, g.nu);
        copy1d(b.vNext, b.v, g.nv);
        // uNext and vNext still hold a copy of the wind.
        dispatch("vortexForce", g.nx + 1, g.ny + 1, g.nz, [b.uNext, b.vNext, b.vortices, b.u, b.v]);
      }

      for (const [part, nx, ny, nz, out] of [
        ["U", g.nx + 1, g.ny, g.nz, b.uNext], ["V", g.nx, g.ny + 1, g.nz, b.vNext], ["W", g.nx, g.ny, g.nz + 1, b.wNext],
      ] as const) {
        if (clear) {
          const key = `anchor${part}`;
          dispatch(key, anchorsAlong(nx, clear.block), anchorsAlong(ny, clear.block), g.nz, [b.u, b.v, b.w, b.coarseWind, b.mask]);
        }
        if (full) await breathe();
        const key = `advect${part}`;
        dispatch(key, nx, ny, nz, [b.u, b.v, b.w, out, b.mask, b.coarseWind, b.land]);
      }
      this.trade(b, "u");
      this.trade(b, "v");
      this.trade(b, "w");
      if (full) await breathe();
      const rim = 2 * (g.nx + g.ny);
      const join = () => {
        if (g.wrap) dispatch("joinEdges", Math.max(g.nx, g.ny), g.nz, 1, [b.u, b.v]);
      };
      if (g.wrap) {
        join();
      } else {
        dispatch("openEdges", rim, 1, 1, [b.u, b.v, b.edgeUV, b.rho0, b.edgeFlux, b.land]);
        dispatch("balanceEdges", rim, 1, 1, [b.u, b.v, b.edgeUV, b.rho0, b.edgeFlux, b.land]);
      }

      if (painted) {
        windInHills();
        dispatch("terrainLift", g.nx, g.ny, 1, [b.u, b.v, b.w, b.land]);
      }

      if (!isHydrostatic) {
        dispatch("fillDiv", g.nx, g.ny, g.nz, [b.u, b.v, b.w, b.rho0, b.rho0w, b.div, b.land]);
        await jacobiFine(preIters);
        if (useMg) {
          dispatch("residual", g.nx, g.ny, g.nz, [b.p, b.div, b.rho0, b.rho0w, b.resid]);
          dispatch("restrictP", this.coarseNx, this.coarseNy, g.nz, [b.resid, b.coarseRhs]);
          copy1d(b.coarseZero, b.coarseP, this.coarseNx * this.coarseNy * g.nz);
          await jacobiCoarse(coarseIters);
          dispatch("prolongAdd", g.nx, g.ny, g.nz, [b.coarseP, b.p]);
        }
        await jacobiFine(postIters);
        if (full) await breathe();
        dispatch("correctVel", g.nx, g.ny, g.nz, [b.p, b.rho0, b.u, b.v, b.w, b.land]);
        join();
      }
      dispatch("lids", g.nx, g.ny, 1, [b.w, b.land]);
      const overSlopes = () => {
        if (!painted) return;
        dispatch("terrainSlope", g.nx + 1, g.ny + 1, 1, [b.u, b.v, b.warmPack, b.colThermo, b.land]);
        join();
        fitHills();
      };
      overSlopes();

      if (full) await breathe();
      // As on the CPU, no drafts or wind corrections are imposed here: vertical
      // motion comes only from momentum, buoyancy, and pressure.
      dispatch("advectScalars", g.nx, g.ny, g.nz, [
        b.u, b.v, b.w, b.warmPack, b.warmPackNext, b.colThermo, b.land,
      ]);
      this.trade(b, "warmPack");
      if (full) await breathe();
      dispatch("advectCold", g.nx, g.ny, g.nz, [
        b.u, b.v, b.w, b.coldPack, b.coldPackNext, b.colThermo, b.land,
      ]);
      this.trade(b, "coldPack");
      if (!g.wrap) dispatch("inflowAir", rim, 1, 1, [b.u, b.v, b.warmPack, b.edgeUV, b.coldPack]);


      let microLeft = h;
      while (microLeft > 1e-6) {
        const mh = microLeft > MICRO_MAX ? MICRO_MAX : microLeft;
        const split = mh + 1e-6 < h;
        if (split) {
          flushPass();
          this.setUniforms(g, mh);
          reopenPass();
        }
        dispatch("warmSat", g.nx, g.ny, 1, [b.p0, b.exner, b.warmPack, b.land]);
        if (full) await breathe();
        if (tog.enableWarmRain) {
          dispatch("warmKessler", g.nx, g.ny, 1, [
            b.p0, b.exner, b.rho0, b.warmPack, b.land,
          ]);
        }
        if (full) await breathe();
        if (tog.enableColdMicro) {
          dispatch("coldMicro", g.nx, g.ny, 1, [
            b.colThermo, b.warmPack, b.coldPack, b.w, b.rainAccum, b.snowDepth, b.land,
          ]);
        }
        if (split) {
          flushPass();
          this.setUniforms(g, h);
          reopenPass();
        }
        microLeft -= mh;
      }

      if (full) await breathe();
      if (tog.enableSponge || this.stormRoom) {
        dispatch("sponge", g.nx, g.ny, g.nz, [
          b.u, b.v, b.w, b.warmPack, b.colThermo, b.u0, b.v0,
        ]);
      }
      if (full) await breathe();
      dispatch("moisture", g.nx, g.ny, g.nz, [b.warmPack, b.coldPack, b.colThermo]);
      if (tog.enableProfileNudge) {
        dispatch("profileRestore", g.nx, g.ny, g.nz, [
          b.warmPack, b.coldPack, b.w, b.colThermo,
        ]);
      }
      if (clears) dispatch("clearing", g.nx, g.ny, g.nz, [b.warmPack, b.coldPack, b.w, b.colThermo, b.land]);
      overSlopes();
      if (full) await breathe();
      if (!isHydrostatic) {
        dispatch("mixWarm", g.nx, g.ny, g.nz, [
          b.warmPack, b.warmPackNext, b.u, b.v, b.w, b.land,
        ]);
        this.trade(b, "warmPack");
        if (full) await breathe();
        dispatch("diffuseU", g.nx + 1, g.ny, g.nz, [b.u, b.uNext, b.land]);
        dispatch("diffuseV", g.nx, g.ny + 1, g.nz, [b.v, b.vNext, b.land]);
        this.trade(b, "u");
        this.trade(b, "v");
        join();
      }
      if (full) await breathe();
      // Mixing changed the lowest open cells.
      fitHills();
      // Nonhydrostatic CPU does not overwrite the boundary faces after the
      // projection. A hard edge write puts divergence back into the wind,
      // and the next steps turn that into growing vertical motion.
      dispatch("lids", g.nx, g.ny, 1, [b.w, b.land]);
      if (tog.enableWarmRain) {
        dispatch("precipGround", g.nx, g.ny, 1, [
          b.warmPack, b.rho0, b.rainAccum, b.precipRate, b.land,
        ]);
      }
    }

    this.slowClock += h * sub;
    // On a shortened day the sun moves further between two updates of the ground, so they come sooner.
    const groundEvery = 120 / (this.clockPaused ? 1 : Math.min(4, Math.max(1, this.radiation.diurnalSpeed)));
    if (tog.enableRadiation && this.slowClock >= groundEvery) {
      const slowDt = this.slowClock;
      this.slowClock = 0;
      this.upstream?.step(
        slowDt,
        {
          landMask: this.edgeLand, radiation: this.radiation, sunHeld: this.clockPaused,
          ...(this.land && {
            height: this.land.height, openK: this.land.openK, soil: this.land.soil, veg: this.land.veg,
            kind: this.land.kind, waterTemp: this.land.temp,
          }),
        },
        tog.enableProfileNudge,
      );
      if (g.wrap) this.writeBuffer(b.freshAir, freshAirTable(g, this.fields, this.upstream?.mean ?? null, slowDt));
      else this.uploadEdgeWinds(b);
      flushPass();
      this.setUniforms(g, h);
      this.writeBuffer(
        b.surfUniforms,
        packSurfaceUniforms(
          g, surfaceForcing(this.radiation, this.clockPaused), slowDt,
          Math.max(0, adv.clearSkyCooling), this.frameU, this.frameV,
          this.thermalTick++, this.tables.lev, !!this.land?.height,
        ),
      );
      reopenPass();
      dispatch("surfaceEnergy", g.nx, g.ny, 1, [
        b.warmPack, b.coldPack, b.colThermo, b.land, b.ground, b.u, b.v, b.rainAccum,
      ], this.surfUnifBG!);
      dispatch("surfaceDrag", g.nx + 1, g.ny + 1, 1, [
        b.u, b.v, b.ground, b.colThermo, b.land,
      ], this.surfUnifBG!);
      if (g.wrap && tog.enableProfileNudge) {
        dispatch("freshAir", g.nx + 1, g.ny + 1, g.nz, [
          b.warmPack, b.coldPack, b.w, b.u, b.v, b.freshAir, b.land,
        ]);
      }
      if (g.wrap) dispatch("joinEdges", Math.max(g.nx, g.ny), g.nz, 1, [b.u, b.v]);
      fitHills();
    }
    flushPass();
    this.traceAir(this.time, h * sub);
    // The graphics card is busy with this step: get the next one's balanced air ready.
    if (tog.enableSynoptic) this.balanced.prepare(g, this.fields, h * sub);

    // Waits for the step to finish, and measures the winds the next one needs, in
    // one round trip: each trip queues behind a drawn frame.
    const advanced = h * sub;
    this.lookClock += advanced;
    const look = tog.enableSynoptic && this.lookClock >= LOOK_EVERY && frontsToFollow();
    const winds = this.reduceWinds(look);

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
    this.packDirty = true;
    this.gpuStepped = true;
    const steer = this.followStorm && this.follower.due(this.time);
    // A change of course alters the winds once more, so then nothing may be read ahead.
    // Large grids are read piece by piece, so there it has to wait until nothing changes any more.
    const ahead = steer ? undefined : submitted;
    if (!paced) ahead?.();
    await winds;
    if (steer) {
      const lift = this.colLift;
      const d = this.follower.steer(this.time, g, (ij) => lift[ij], this.frameVelocity(), this.frameOffset());
      this.moveFrame(d.u, d.v);
      this.packDirty = true;
      this.gpuStepped = true;
    }
    if (tog.enableSynoptic) {
      const at = patternStep();
      advanceSynoptic(advanced);
      if (look) {
        followFronts({ nx: g.nx, ny: g.ny, ...this.nearGround }, this.lookClock);
        this.lookClock = 0;
      }
      if (patternStep() !== at) this.uploadEdgeWinds(b);
    }
    this.followLargeScale();
    this.advanceEdges(advanced);
    if (paced) ahead?.();
    if (this.fullReadback) await this.readbackFields();
  }

  /** Let the synoptic model move the surrounding air on (as FluidSolver does). */
  private followLargeScale(): void {
    updateLargeScale(this.time);
    const f = this.fields;
    const g = this.grid;
    const b = this.b;
    if (!this.largeScale.follow(g, f) || !b) return;
    this.uploadSurroundings(b);
  }

  /** Let the air outside move on: its patches travel, and new soundings take over (as FluidSolver does). */
  private advanceEdges(dt: number): void {
    const b = this.b;
    if (this.grid.wrap || !b) return;
    this.edgeClock += dt;
    if (!advanceBoundaries(dt)) return;
    if (followEdges(this.fields, this.edgeClock)) this.uploadSurroundings(b);
    else this.uploadEdgeWinds(b);
    this.edgeClock = 0;
  }

  private uploadSurroundings(b: Buffers): void {
    const f = this.fields;
    const g = this.grid;
    this.writeBuffer(b.theta0, f.theta0);
    this.writeBuffer(b.qv0, f.qv0);
    this.writeBuffer(b.u0, f.u0);
    this.writeBuffer(b.v0, f.v0);
    this.writeBuffer(b.uBal, f.uBal!);
    this.writeBuffer(b.vBal, f.vBal!);
    this.uploadColThermo(f, g, b);
    this.uploadEdgeWinds(b);
  }

  /** Start with the synoptic model, or without it. */
  private meetLargeScale(opts: InitOptions): void {
    if (opts.largeScale && !this.grid.wrap) startLargeScale(opts.largeScale, true);
    else clearLargeScale();
    this.largeScale.begin(this.grid, this.fields);
  }

  /** Time since the fronts were last looked for in the air (s). */
  private lookClock = 0;
  private readonly pace = new GpuPace();
  private nearGround = { theta: new Float32Array(0), qv: new Float32Array(0) };

  /** `look`: fetch the air near the ground too. */
  private async reduceWinds(look = false): Promise<void> {
    if (!this.b) return;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("windReduce")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("windReduce", [b.u, b.v, b.w, b.colWind]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    if (look) {
      this.passedOn(pass, "packs");
      pass.setPipeline(this.pipe.get("groundAir")!);
      pass.setBindGroup(0, this.unifBG!);
      pass.setBindGroup(1, this.cachedBG("groundAir", [b.warmPack, b.land, b.groundAir]));
      pass.dispatchWorkgroups(Math.ceil(g.nx / TILE_X), Math.ceil(g.ny / TILE_Y), 1);
    }
    pass.end();
    enc.copyBufferToBuffer(b.colWind, 0, b.windReadback, 0, this.byteLen(g.nx * g.ny * 4));
    if (look) enc.copyBufferToBuffer(b.groundAir, 0, b.groundAirReadback, 0, this.byteLen(g.nx * g.ny * 2));
    d.queue.submit([enc.finish()]);
    await Promise.all([
      b.windReadback.mapAsync(GPUMapMode.READ),
      look ? b.groundAirReadback.mapAsync(GPUMapMode.READ) : null,
    ]);
    if (look) {
      const air = new Float32Array(b.groundAirReadback.getMappedRange());
      const n = g.nx * g.ny;
      if (this.nearGround.theta.length !== n) this.nearGround = { theta: new Float32Array(n), qv: new Float32Array(n) };
      for (let c = 0; c < n; c++) {
        this.nearGround.theta[c] = air[2 * c];
        this.nearGround.qv[c] = air[2 * c + 1];
      }
      b.groundAirReadback.unmap();
    }
    const cols = new Float32Array(b.windReadback.getMappedRange());
    let peak = 1;
    let climb = 0;
    const even = g.lv.even;
    const nCol = g.nx * g.ny;
    if (this.colLift.length !== nCol) this.colLift = new Float32Array(nCol);
    for (let i = 0; i < nCol; i++) {
      const o = i * 4;
      this.colLift[i] = cols[o + 3];
      peak = Math.max(peak, cols[o], cols[o + 1], even ? cols[o + 2] : 0);
      if (!even) climb = Math.max(climb, cols[o + 2]);
    }
    b.windReadback.unmap();
    this.peakWind = peak;
    this.peakClimb = climb;
    this.peakWindFresh = true;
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
    const disp = volumeDisplaySize(g.nx, g.ny, g.nz, g.lv);
    this.setPackUniforms(g);
    this.setUniforms(g, 1);

    let enc = d.device.createCommandEncoder();
    let pass = enc.beginComputePass();

    const paced = g.n >= PACED_CELLS;
    /** On large grids each part goes to the card by itself, so that a frame fits in between. */
    const part = () => {
      if (!paced) return;
      pass.end();
      d.queue.submit([enc.finish()]);
      enc = d.device.createCommandEncoder();
      pass = enc.beginComputePass();
    };
    this.passedOn(pass, "singles");
    part();
    this.passedOn(pass, "packs");
    const packPipe = this.pipe.get("packVolume")!;
    pass.setPipeline(packPipe);
    pass.setBindGroup(0, this.packUnifBG!);
    pass.setBindGroup(1, this.cachedBG("packVolume", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.packBuf, b.land,
    ]));
    // 1-D dispatch: this device/driver drops compute z workgroups on this kernel.
    const packCount = disp.nx * disp.ny * disp.nz;
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(packCount / COPY_TILE)), 1, 1);
    part();

    this.setTraceUniforms(g, 0);
    const line = (key: string, unif: GPUBindGroup, tag: string, bufs: GPUBuffer[], count: number) => {
      pass.setPipeline(this.pipe.get(key)!);
      pass.setBindGroup(0, unif);
      pass.setBindGroup(1, this.cachedBG(key, bufs));
      pass.dispatchWorkgroups(Math.max(1, Math.ceil(count / COPY_TILE)), 1, 1);
    };
    const stride = traceStride(g.nx, g.ny);
    const airNx = Math.floor(g.nx / stride);
    const airNy = Math.floor(g.ny / stride);
    const airNz = this.airRows(g);
    const airCells = airNx * airNy * airNz;
    line("packTrace", this.traceUnifBG!, `packTrace:${this.traceFlip}`,
      this.traceFlip ? [b.traceANext, b.traceBNext, b.airBuf, b.land] : [b.traceA, b.traceB, b.airBuf, b.land], airCells);
    part();
    line("packEdge", this.traceUnifBG!, "packEdge",
      [b.warmPack, b.coldPack, b.colThermo, b.u, b.v, b.w, b.edgeBuf, b.land], packCount);
    part();

    const statsPipe = this.pipe.get("columnStats")!;
    pass.setPipeline(statsPipe);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("columnStats", [
      b.qc, b.qr, b.qi, b.qs, b.qg, b.qh, b.colStats,
    ]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    // The ground cover goes with every picture; packed here it needs no trip of its own.
    pass.setPipeline(this.pipe.get("groundCover")!);
    pass.setBindGroup(1, this.cachedBG("groundCover", [b.rainAccum, b.snowDepth, b.mapBuf]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();

    const groundBytes = g.nx * g.ny * 4;
    enc.copyBufferToBuffer(b.mapBuf, 0, b.groundReadback, 0, groundBytes);
    const packBytes = disp.nx * disp.ny * disp.nz * 4;
    if (!paced) {
      enc.copyBufferToBuffer(b.packBuf, 0, b.packReadback, 0, packBytes);
      enc.copyBufferToBuffer(b.airBuf, 0, b.airReadback, 0, airCells * 16);
      enc.copyBufferToBuffer(b.edgeBuf, 0, b.edgeReadback, 0, packBytes);
    }
    const packedAt = this.time;
    enc.copyBufferToBuffer(b.colStats, 0, b.statsReadback, 0, this.byteLen(g.nx * g.ny * 4));
    enc.copyBufferToBuffer(b.theta, 0, b.surfReadback, 0, this.byteLen(g.nx * g.ny));
    d.queue.submit([enc.finish()]);
    const ground = new Uint8Array(groundBytes);
    const pack = new Uint8Array(packBytes);
    const edge = new Uint8Array(packBytes);
    const air = new Uint16Array(airCells * 8);
    const into = async (src: GPUBuffer, back: GPUBuffer, out: Uint8Array) => {
      if (paced) return this.fetching().get(src, out.length, (from, at) => out.set(new Uint8Array(from), at));
      await back.mapAsync(GPUMapMode.READ);
      out.set(new Uint8Array(back.getMappedRange()).subarray(0, out.length));
      back.unmap();
    };
    await Promise.all([
      b.statsReadback.mapAsync(GPUMapMode.READ),
      b.surfReadback.mapAsync(GPUMapMode.READ),
      b.groundReadback.mapAsync(GPUMapMode.READ),
      into(b.packBuf, b.packReadback, pack),
      into(b.edgeBuf, b.edgeReadback, edge),
      into(b.airBuf, b.airReadback, new Uint8Array(air.buffer)),
    ]);
    ground.set(new Uint8Array(b.groundReadback.getMappedRange()).subarray(0, groundBytes));
    b.groundReadback.unmap();
    this.groundCache = ground;
    this.packCache = pack;
    this.packCacheNx = disp.nx;
    this.packCacheNy = disp.ny;
    this.packCacheNz = disp.nz;
    this.airCache = { nx: airNx, ny: airNy, nz: airNz, time: packedAt, air, edge };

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

  /**
   * GPU reflectivity map. Returns false if the product is not packed on device.
   * Hail sizes come from the last copy of the fields, so that copy must be recent.
   */
  async packGpuMap(id: MapProductId, out: Uint8Array): Promise<boolean> {
    if (!this.b || id !== "refl") return false;
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const columns = g.nx * g.ny;
    const aux = new Float32Array(columns + 2 * g.nz);
    aux.set(radarHail(g, this.fields));
    for (let k = 0; k < g.nz; k++) {
      aux[columns + 2 * k] = exnerFromP(this.fields.p0[k]);
      aux[columns + 2 * k + 1] = this.fields.rho0[k];
    }
    this.writeBuffer(b.radarAux, aux);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    this.passedOn(pass, "singles");
    pass.setPipeline(this.pipe.get("mapRefl")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("mapRefl", [
      b.theta, b.qr, b.qi, b.qs, b.qg, b.qh, b.radarAux, b.mapBuf,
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
    await b.mapReadback.mapAsync(GPUMapMode.READ);
    const packed = new Uint8Array(b.mapReadback.getMappedRange());
    out.set(packed.subarray(0, Math.min(out.length, bytes)));
    b.mapReadback.unmap();
    this.mapCache = out.slice(0, bytes);
    return true;
  }

  async packGpuGround(out: Uint8Array): Promise<boolean> {
    if (!this.b) return false;
    if (!this.packDirty && this.groundCache) {
      out.set(this.groundCache.subarray(0, Math.min(out.length, this.groundCache.length)));
      return true;
    }
    const g = this.grid;
    const b = this.b;
    const d = this.dev();
    this.setUniforms(g, 1);
    const enc = d.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe.get("groundCover")!);
    pass.setBindGroup(0, this.unifBG!);
    pass.setBindGroup(1, this.cachedBG("groundCover", [b.rainAccum, b.snowDepth, b.mapBuf]));
    pass.dispatchWorkgroups(
      Math.max(1, Math.ceil(g.nx / TILE_X)),
      Math.max(1, Math.ceil(g.ny / TILE_Y)),
      1,
    );
    pass.end();
    const bytes = g.nx * g.ny * 4;
    enc.copyBufferToBuffer(b.mapBuf, 0, b.groundReadback, 0, bytes);
    d.queue.submit([enc.finish()]);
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
    const g = this.grid;
    const n = g.n;
    const paced = n >= PACED_CELLS;
    const rb = paced ? null : this.ensureReadback();
    if (!this.b || (!paced && !rb)) return;
    const b = this.b;
    const d = this.dev();
    const col = g.nx * g.ny;
    const wanted = [
      ["theta", n], ["qv", n], ["qc", n], ["qr", n], ["p", n], ["qi", n], ["qs", n], ["qg", n], ["qh", n],
      ["u", g.nu], ["v", g.nv], ["w", g.nw], ["rainAccum", col], ["precipRate", col], ["snowDepth", col],
    ] as const;
    const enc = d.device.createCommandEncoder();
    if (this.singlesOld) {
      const pass = enc.beginComputePass();
      this.passedOn(pass, "singles");
      pass.end();
    }
    if (rb) for (const [name, count] of wanted) enc.copyBufferToBuffer(b[name], 0, rb[name], 0, this.byteLen(count));
    d.queue.submit([enc.finish()]);
    const groundNow = this.radiation.enabled && this.stepCount > 0 ? this.readGround() : null;

    // Ask for all of them at once: one at a time, each waits its turn behind the picture being drawn. Except on
    // large grids, where half a gigabyte at once would hold that picture up. No step begins before they are all here.
    await Promise.all(wanted.map(async ([name, count]) => {
      const dst = this.fields[name];
      if (!rb) return this.fetching().get(b[name], count * 4, (from, at) => dst.set(new Float32Array(from), at / 4));
      await rb[name].mapAsync(GPUMapMode.READ);
      dst.set(new Float32Array(rb[name].getMappedRange()).subarray(0, count));
      rb[name].unmap();
    }));
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const s = i + j * g.nx;
        const sloping = this.land?.height && this.land.height[s] > 1e-3;
        if (!sloping) this.fields.w[g.wIdx(i, j, 0)] = 0;
        this.fields.w[g.wIdx(i, j, g.nz)] = 0;
      }
    }
    if (groundNow) {
      const gr = await groundNow;
      const o = GROUND_STRIDE;
      if (gr[0] > 1) {
        updateNearSurface(
          g, this.fields,
          (s) => ({ ts: gr[s * o], sh: gr[s * o + 4], lh: gr[s * o + 7], cdU: gr[s * o + 6] }),
          this.land?.openK, this.frameU, this.frameV, this.land?.height,
        );
      }
    }
    this.gpuStepped = false;
    this.flashRates = null;
    this.lastFieldSyncMs = performance.now();
  }

  respawnBubble(opts?: Partial<InitOptions>): void {
    const strength = opts?.bubbleStrength ?? 3;
    const merged: InitOptions = {
      bubbleStrength: strength,
      bubbleRadiusFrac: opts?.bubbleRadiusFrac,
      bubbleAt: opts?.bubbleAt,
      synoptic: undefined,
    };
    spawnInitBubble(this.grid, this.fields, merged, bubbleOverLand(this.grid, merged, this.land?.height));
    this.fillHills();
    if (this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.gpuStepped = false;
      this.flashRates = null;
      this.packDirty = true;
    }
  }

  /** A hand-made disturbance (stir.ts). Call prepareCpuEdit() first. */
  stir(action: StirAction): boolean {
    const changed = applyStir(this.grid, this.fields, action, this.land?.height);
    this.fillHills();
    if (changed && this.b) {
      this.uploadFields(this.fields, this.grid, this.b);
      this.gpuStepped = false;
      this.flashRates = null;
      this.packDirty = true;
    }
    return changed;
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
    const d = volumeDisplaySize(nx, ny, nz, this.grid.lv);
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
      const ks = this.grid.lv.even ? Math.min(nz - 1, k * d.sz) : sliceSource(this.grid.lv, d.nz, k).lo;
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
    this.prepareView();
    if (id === "ltg") {
      if (this.lightningActivity.length !== this.grid.nx * this.grid.ny) {
        this.sampleDisplayLightning();
      }
      packLightning(this.grid, this.lightningActivity, out);
      return;
    }
    if (id === "refl") {
      packReflectivity(this.grid, this.fields, out);
      return;
    }
    if (isPlannedProduct(id)) {
      packPlannedProduct(id, this.grid, overGround(this.fields, this.frameVelocity()), out, {
        sunFrac: sunHeights(this.radiation, columnPlace(this.grid)),
        flash: this.flashField(),
      });
      return;
    }
    packMapProductRGBA(id, this.grid, overGround(this.fields, this.frameVelocity()), out, {
      time: this.time,
      sun: sunOverCentre(this.radiation),
      frame: this.frameOffset(),
    });
  }

  private flashField(): Float32Array {
    if (this.lightningActivity.length !== this.grid.nx * this.grid.ny) {
      this.sampleDisplayLightning();
    }
    return this.lightningActivity;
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
  private stormRates(): Float32Array {
    return (this.flashRates ??= thunderstormFlashRates(this.grid, this.fields));
  }
  rollLightning(dt: number): LightningStrike[] {
    return rollProxyLightning(this.grid, this.fields, dt, this.stormRates());
  }

  /** Display-path shims so the live worker can treat GPU like FluidSolver. */
  prepareView(): void {
    const land = this.land;
    bindColumnFloor(land?.openK ?? null, land?.openK ? this.grid.nx : 0);
    bindSurfaceDraw(land?.height ?? null, land?.water ?? null, this.sstC, land ?? undefined);
  }
  /** Lowest open level of each column over painted land. */
  get displayOpenK(): Uint16Array | null {
    return this.land?.openK ?? null;
  }
  get viewOpenK(): Uint16Array | null {
    return this.displayOpenK;
  }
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
      this.stormRates(),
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
