/**
 * GPU-resident warm saturation + Kessler and display pack / stats kernels.
 * Used by WebGPUBackend so dynamical buffers stay on device across steps.
 *
 * Packed kernels stay at ≤8 storage buffers so they bind on the WebGPU
 * minimum. Warm hydrometeors live in `array<vec4<f32>>` (θ, qv, qc, qr);
 * cold species live in a second vec4 (qi, qs, qg, qh). Column thermo is
 * one vec4 per level (p0, exner, rho0, unused).
 */

import { REFL_STOPS } from "./mapProducts";
import { reflectivityWgsl } from "./reflectivity";
import { calmEdgeWgsl } from "./edgeCalm";
import { singleCellWgsl } from "./singleCell";
import { LEVEL_ROWS } from "./levelsWgsl";
import { GROUND_AIR } from "./fronts";
import { landWgsl } from "./terrain";
import { NU_CAP_FRAC, PR } from "./turbulence";

export const packedParams = /* wgsl */ `
struct Params {
  nx: f32, ny: f32, nz: f32,
  dx: f32, dy: f32, dz: f32,
  invDx: f32, invDy: f32, invDz: f32,
  dt: f32, invDt: f32, g: f32,
  nxPlus1: f32, nyPlus1: f32, nzPlus1: f32,
  nxny: f32,
  corA: f32, corB: f32, sponge: f32, qvFloor: f32,
  profileRate: f32, sunFrac: f32, nuMom: f32, rim: f32,
  kFloor: f32, coldPool: f32, nuH: f32, nuV: f32,
  _pad0: f32, _pad1: f32, _pad2: f32, _pad3: f32,
  autoc: f32, qcrit: f32, accr: f32, evapRain: f32, rainFall: f32,
  swing: f32,
  iceNuc: f32, iceAuto: f32, iceGate: f32, riming: f32,
  snowAuto: f32, snowGate: f32, hail: f32, melting: f32,
  // 1 when opposite sides of the map are joined.
  wrap: f32,
  // Width in cells of the calm strip along open edges, 0 without one.
  calm: f32,
  // 1 when all layers are equally thick, first layer of the calming under the lid, height of the lid.
  even: f32, sponge0: f32, zTop: f32,
  // Coarser clear air, see clearAirParams().
  block: f32, settle: f32, coarseFrom: f32,
  seeCloud: f32, seeLift: f32, seeHeat: f32, underCloud: f32, margin: f32, depth: f32,
  // Painted hills, see terrainParams().
  lift: f32, waves: f32, decay: f32, follow: f32, slopeWind: f32, buried: f32, _h0: f32, _h1: f32,
  // Single-cell mode: middle of the storm that may grow and its room, m. No room: no such storm.
  stormX: f32, stormY: f32, stormRoom: f32,
  // Share of the middle and high cloud that goes per second, see clearing.ts.
  clearing: f32,
  // Per layer: thickness, 1 / thickness, 1 / distance to the layer below, height of the middle.
  lev: array<vec4<f32>, ${LEVEL_ROWS}>,
  // Column solve of the pressure, see pressureTable().
  line: array<vec4<f32>, ${LEVEL_ROWS}>,
};
@group(0) @binding(0) var<uniform> par: Params;

// Index in a row of n cells that may lie past the edge, as nearIdx() on the CPU.
// No % here: Intel's Windows driver runs kernels that use it wrongly.
fn nearCell(i: i32, n: i32) -> i32 {
  let side = i32(par.wrap) * n;
  return clamp(i + select(0, side, i < 0) - select(0, side, i >= n), 0, n - 1);
}
`;

/** Pack θ/qv/qc/qr into a vec4 field. 5 storage buffers. */
export const packWarmWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> theta: array<f32>;
@group(1) @binding(1) var<storage, read> qv: array<f32>;
@group(1) @binding(2) var<storage, read> qc: array<f32>;
@group(1) @binding(3) var<storage, read> qr: array<f32>;
@group(1) @binding(4) var<storage, read_write> warm: array<vec4<f32>>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = i32(id.x + 256u * groups.x * id.y);
  let n = i32(arrayLength(&warm));
  if (i >= n) { return; }
  warm[i] = vec4<f32>(theta[i], qv[i], qc[i], qr[i]);
}
`;

export const unpackWarmWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> theta: array<f32>;
@group(1) @binding(2) var<storage, read_write> qv: array<f32>;
@group(1) @binding(3) var<storage, read_write> qc: array<f32>;
@group(1) @binding(4) var<storage, read_write> qr: array<f32>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = i32(id.x + 256u * groups.x * id.y);
  let n = i32(arrayLength(&warm));
  if (i >= n) { return; }
  let w = warm[i];
  theta[i] = w.x;
  qv[i] = w.y;
  qc[i] = w.z;
  qr[i] = w.w;
}
`;

export const packColdWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> qi: array<f32>;
@group(1) @binding(1) var<storage, read> qs: array<f32>;
@group(1) @binding(2) var<storage, read> qg: array<f32>;
@group(1) @binding(3) var<storage, read> qh: array<f32>;
@group(1) @binding(4) var<storage, read_write> cold: array<vec4<f32>>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = i32(id.x + 256u * groups.x * id.y);
  let n = i32(arrayLength(&cold));
  if (i >= n) { return; }
  cold[i] = vec4<f32>(qi[i], qs[i], qg[i], qh[i]);
}
`;

export const unpackColdWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> qi: array<f32>;
@group(1) @binding(2) var<storage, read_write> qs: array<f32>;
@group(1) @binding(3) var<storage, read_write> qg: array<f32>;
@group(1) @binding(4) var<storage, read_write> qh: array<f32>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = i32(id.x + 256u * groups.x * id.y);
  let n = i32(arrayLength(&cold));
  if (i >= n) { return; }
  let c = cold[i];
  qi[i] = c.x;
  qs[i] = c.y;
  qg[i] = c.z;
  qh[i] = c.w;
}
`;

export const warmSatWgsl = /* wgsl */ `
struct Params {
  nx: f32, ny: f32, nz: f32,
  dx: f32, dy: f32, dz: f32,
  invDx: f32, invDy: f32, invDz: f32,
  dt: f32, invDt: f32, g: f32,
  nxPlus1: f32, nyPlus1: f32, nzPlus1: f32,
  nxny: f32,
};
@group(0) @binding(0) var<uniform> par: Params;
@group(1) @binding(0) var<storage, read> p0: array<f32>;
@group(1) @binding(1) var<storage, read> exner: array<f32>;
@group(1) @binding(2) var<storage, read_write> warm: array<vec4<f32>>;
${landWgsl(3)}
fn esat(T: f32) -> f32 {
  let Tc = T - 273.15;
  return 611.2 * exp(17.67 * Tc / (Tc + 243.5));
}
fn mixr(e: f32, p: f32) -> f32 {
  return 0.622 * e / max(1.0, p - e);
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let LV = 2.5e6;
  let CP = 1004.0;
  for (var k: i32 = floorAt(i + nx * j); k < nz; k = k + 1) {
    let idc = i + nx * (j + ny * k);
    let air = warm[idc];
    var th = air.x;
    var q = max(0.0, air.y);
    var c = max(0.0, air.z);
    let p = p0[k];
    let ex = exner[k];
    let T = th * ex;
    let qs = max(1e-6, mixr(esat(T), p));
    let excess = q - qs;
    if (excess > 0.0) {
      if (!(c < 1e-6 && excess < 0.003 * qs)) {
        let dqs_dT = (qs * LV) / (461.5 * max(T, 1.0) * max(T, 1.0));
        let dT_dq = (LV / CP) * (th / max(T, 1.0)) * ex;
        let denom = max(0.2, 1.0 + dqs_dT * dT_dq);
        var cond = excess / denom;
        if (c < 1e-5) { cond = cond * min(1.0, max(par.dt, 0.0) / 12.0); }
        q = q - cond;
        c = c + cond;
        th = th + (LV / CP) * cond * (th / max(T, 1.0));
      }
    } else if (c > 0.0) {
      var evap = min(c, -excess);
      q = q + evap;
      c = c - evap;
      th = th - (LV / CP) * evap * (th / max(T, 1.0));
    }
    warm[idc] = vec4<f32>(th, max(0.0, q), max(0.0, c), air.w);
  }
}
`;

export const warmKesslerWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> p0: array<f32>;
@group(1) @binding(1) var<storage, read> exner: array<f32>;
@group(1) @binding(2) var<storage, read> rho0: array<f32>;
@group(1) @binding(3) var<storage, read_write> warm: array<vec4<f32>>;
${landWgsl(4)}
fn esat(T: f32) -> f32 {
  let Tc = T - 273.15;
  return 611.2 * exp(17.67 * Tc / (Tc + 243.5));
}
fn mixr(e: f32, p: f32) -> f32 {
  return 0.622 * e / max(1.0, p - e);
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let dt = par.dt;
  let autoc = par.autoc;
  let qcrit = par.qcrit;
  let accr = par.accr;
  let evapRain = par.evapRain;
  let LV = 2.5e6;
  let CP = 1004.0;
  let ground = floorAt(i + nx * j);
  for (var k: i32 = ground; k < nz; k = k + 1) {
    let idc = i + nx * (j + ny * k);
    let air = warm[idc];
    var q = max(0.0, air.y);
    var c = max(0.0, air.z);
    var r = max(0.0, air.w);
    var th = air.x;
    if (c < 1e-10 && r < 1e-10) { continue; }
    let p = p0[k];
    let ex = exner[k];
    let T = th * ex;
    let qs = max(1e-6, mixr(esat(T), p));
    if (c > qcrit) {
      let autoAmt = min(c - qcrit * 0.5, autoc * dt * (c - qcrit));
      if (autoAmt > 0.0) {
        c = c - autoAmt;
        r = r + autoAmt;
      }
    }
    if (c > 0.0 && r > 0.0) {
      let ac = min(c, accr * c * pow(r, 0.875) * dt);
      c = c - ac;
      r = r + ac;
    }
    if (r > 0.0 && q < qs) {
      // Klemp-Wilhelmson bulk evaporation (matches Microphysics.ts).
      let rhoK = rho0[k];
      let rhoCgs = 1e-3 * rhoK;
      let rq = max(1e-12, rhoCgs * r);
      let vent = 1.6 + 124.9 * pow(rq, 0.2046);
      let evRate = ((1.0 - q / qs) * vent * pow(rq, 0.525)) / (rhoCgs * (5.4e5 + 2.55e8 / (p * qs)));
      var ev = min(min(r, qs - q), evRate * evapRain * dt);
      // Evaporation cools the air, which then holds less (saturatedEvapLimit).
      let cooled = mixr(esat(T - (LV / CP) * ev), p);
      if (q + ev > cooled) { ev = clamp(cooled - q, 0.0, ev); }
      r = r - ev;
      q = q + ev;
      th = th - (LV / CP) * ev * (th / max(T, 1.0));
    }
    warm[idc] = vec4<f32>(th, max(0.0, q), max(0.0, c), max(0.0, r));
  }
  if (par.even < 0.5) {
    // Layer by layer from the top, as fallThrough() on the CPU. What leaves the lowest is what precipGround lands.
    var coming = 0.0;
    var above = 0.0;
    for (var k: i32 = nz - 1; k >= ground; k = k - 1) {
      let idc = i + nx * (j + ny * k);
      let r = max(0.0, warm[idc].w);
      if (r <= 0.0 && coming <= 0.0) { continue; }
      let rho = rho0[k];
      let vt = 36.34 * par.rainFall * pow(1e-3 * max(rho * r, above) + 1e-15, 0.1364) * sqrt(1.2 / rho);
      let all = r * rho * par.lev[k].x + coming;
      let left = all / (1.0 + vt * dt * par.lev[k].y);
      above = left * par.lev[k].y;
      warm[idc].w = above / rho;
      coming = max(0.0, all - left);
    }
    return;
  }
  // Bottom-up multi-cell fall: flux lands in lower cells that were already
  // processed, so a parcel falls once per step (top-down made it fall again in
  // each cell it reached). No minimum fall: a slow shaft still has to move.
  for (var kFall: i32 = ground; kFall < nz; kFall = kFall + 1) {
    let idc = i + nx * (j + ny * kFall);
    var r = max(0.0, warm[idc].w);
    if (r < 1e-9) { continue; }
    let rho = rho0[kFall];
    let vt = 36.34 * par.rainFall * pow(1e-3 * rho * r, 0.1364) * sqrt(1.2 / rho);
    let fall = min(48.0, vt * dt / max(par.dz, 1.0));
    let kDest = f32(kFall) - fall;
    warm[idc].w = 0.0;
    if (kFall == ground) {
      // Lowest cell: rain leaves through the ground at vt/dz instead of piling up
      // there forever. What is left is what precipGround reads as the surface rate.
      warm[idc].w = r * (1.0 - min(1.0, fall));
    } else if (kDest <= f32(ground)) {
      // Falls through to the ground this step: lands in the lowest cell.
      let lowest = i + nx * (j + ny * ground);
      warm[lowest].w = warm[lowest].w + r * rho / rho0[ground];
    } else {
      let k0 = i32(floor(kDest));
      let k1 = min(nz - 1, k0 + 1);
      let fz = kDest - f32(k0);
      let id0 = i + nx * (j + ny * k0);
      // Same mass in denser air is a smaller ratio.
      warm[id0].w = warm[id0].w + r * (1.0 - fz) * rho / rho0[k0];
      if (k1 != k0) {
        let id1 = i + nx * (j + ny * k1);
        warm[id1].w = warm[id1].w + r * fz * rho / rho0[k1];
      }
    }
  }
}
`;

/** Display pack: max-pool hydrometeors into ≤160×160×72 RGBA (as packed u32). */
export const packVolumeWgsl = /* wgsl */ `
struct PackParams {
  nx: f32, ny: f32, nz: f32,
  dnx: f32, dny: f32, dnz: f32,
  sx: f32, sy: f32, sz: f32,
  _pad0: f32, _pad1: f32, _pad2: f32,
  _pad3: f32, _pad4: f32, _pad5: f32, _pad6: f32,
  // What each slice shows, see sliceTable().
  rows: array<vec4<f32>, ${LEVEL_ROWS}>,
};
@group(0) @binding(0) var<uniform> par: PackParams;
@group(1) @binding(0) var<storage, read> qc: array<f32>;
@group(1) @binding(1) var<storage, read> qr: array<f32>;
@group(1) @binding(2) var<storage, read> qi: array<f32>;
@group(1) @binding(3) var<storage, read> qs: array<f32>;
@group(1) @binding(4) var<storage, read> qg: array<f32>;
@group(1) @binding(5) var<storage, read> qh: array<f32>;
@group(1) @binding(6) var<storage, read_write> outPack: array<u32>;
${landWgsl(7)}
fn cloudOp(c: f32) -> f32 {
  // Match FluidSolver.packVolumeRGBA (MeteoLAB-style opacity).
  if (c > 2.5e-5) { return 1.0 - exp(-(c - 2.5e-5) / 6e-4); }
  return 0.0;
}
fn byte01(v: f32) -> u32 {
  if (v <= 0.0) { return 0u; }
  let x = v * 255.0;
  if (x >= 255.0) { return 255u; }
  return u32(x);
}
/** Cells inside a hill repeat the lowest open one, so the picture does not fade out at the slope. */
fn openCell(ij: i32, k: i32) -> i32 {
  return ij + i32(par.nx) * i32(par.ny) * max(k, floorAt(ij));
}
/** Strongest of a patch of one layer, each channel 0..1 as it is drawn. */
fn patchOf(k: i32, i0: i32, i1: i32, j0: i32, j1: i32) -> vec4<f32> {
  var best = vec4<f32>(0.0);
  for (var jj = j0; jj < j1; jj = jj + 1) {
    for (var ii = i0; ii < i1; ii = ii + 1) {
      let cid = openCell(ii + i32(par.nx) * jj, k);
      var snow = 0.0;
      if (qs[cid] > 1e-8) { snow = min(1.0, pow(qs[cid] / 0.00015, 0.55)); }
      let cold = min(1.0, cloudOp(0.25 * qi[cid]) + snow * 0.85 + cloudOp(0.2 * qg[cid]));
      best = max(best, vec4<f32>(cloudOp(qc[cid]), cold, qr[cid], qh[cid]));
    }
  }
  let fall = pow(max(best.zw, vec2<f32>(1e-12)) / vec2<f32>(0.0015, 0.0008), vec2<f32>(0.65));
  return min(vec4<f32>(best.xy, fall), vec4<f32>(1.0));
}

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let dnx = i32(par.dnx);
  let dny = i32(par.dny);
  let dnz = i32(par.dnz);
  let linear = i32(id.x);
  let nDisp = dnx * dny * dnz;
  if (linear >= nDisp) { return; }
  let di = linear % dnx;
  let dj = (linear / dnx) % dny;
  let dk = linear / (dnx * dny);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let sx = max(i32(par.sx), 1);
  let sy = max(i32(par.sy), 1);
  let i0 = min(nx - 1, di * sx);
  let i1 = min(nx, i0 + sx);
  let j0 = min(ny - 1, dj * sy);
  let j1 = min(ny, j0 + sy);
  let slice = par.rows[dk];
  var best = vec4<f32>(0.0);
  if (slice.y > 0.0) {
    let lo = i32(slice.x);
    best = mix(patchOf(lo, i0, i1, j0, j1), patchOf(min(lo + 1, nz - 1), i0, i1, j0, j1), slice.y);
  }
  for (var kk = i32(slice.z); kk < i32(slice.w); kk = kk + 1) {
    best = max(best, patchOf(kk, i0, i1, j0, j1));
  }
  let row = dk + dnz * (dny - 1 - dj);
  let o = di + dnx * row;
  let r = byte01(best.x);
  let g = byte01(best.y);
  let b = byte01(best.z);
  let a = byte01(best.w);
  outPack[o] = r | (g << 8u) | (b << 16u) | (a << 24u);
}
`;

/** Column-wise cloud/rain maxima + mass into a small buffer (nx*ny of vec4). */
export const columnStatsWgsl = /* wgsl */ `
struct Params {
  nx: f32, ny: f32, nz: f32,
  dx: f32, dy: f32, dz: f32,
  invDx: f32, invDy: f32, invDz: f32,
  dt: f32, invDt: f32, g: f32,
  nxPlus1: f32, nyPlus1: f32, nzPlus1: f32,
  nxny: f32,
};
@group(0) @binding(0) var<uniform> par: Params;
@group(1) @binding(0) var<storage, read> qc: array<f32>;
@group(1) @binding(1) var<storage, read> qr: array<f32>;
@group(1) @binding(2) var<storage, read> qi: array<f32>;
@group(1) @binding(3) var<storage, read> qs: array<f32>;
@group(1) @binding(4) var<storage, read> qg: array<f32>;
@group(1) @binding(5) var<storage, read> qh: array<f32>;
@group(1) @binding(6) var<storage, read_write> colOut: array<vec4<f32>>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  var cloudMax = 0.0;
  var rainMax = 0.0;
  var mass = 0.0;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let cid = i + nx * (j + ny * k);
    let cold = qi[cid] + qs[cid] + qg[cid] + qh[cid];
    let cloud = qc[cid] + cold;
    if (cloud > cloudMax) { cloudMax = cloud; }
    if (qr[cid] > rainMax) { rainMax = qr[cid]; }
    mass = mass + cloud + qr[cid];
  }
  colOut[i + j * nx] = vec4<f32>(cloudMax, rainMax, mass, rainMax);
}
`;

export const lidsWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> w: array<f32>;
${landWgsl(1)}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  // Over sloping land the wind that follows the ground stays.
  let sloping = land[2 * (i + nx * j)].z > 1e-3;
  if (!sloping) { w[i + nx * j] = 0.0; }
  w[i + nx * (j + ny * nz)] = 0.0;
}
`;

export const windReduceWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> colWind: array<vec4<f32>>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  var mu = 0.0;
  var mv = 0.0;
  var mw = 0.0;
  var up = 0.0;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    up = max(up, w[i + nx * (j + ny * k)]);
    mu = max(mu, abs(u[i + nu * (j + ny * k)]));
    mu = max(mu, abs(u[(i + 1) + nu * (j + ny * k)]));
    mv = max(mv, abs(v[i + nx * (j + nv * k)]));
    mv = max(mv, abs(v[i + nx * ((j + 1) + nv * k)]));
    // m/s, or with unequal layers how many layers the air crosses in a second.
    let per = select(min(par.lev[k].x, par.lev[max(k - 1, 0)].x), 1.0, par.even > 0.5);
    mw = max(mw, min(abs(w[i + nx * (j + ny * k)]), 120.0) / per);
  }
  colWind[i + j * nx] = vec4<f32>(mu, mv, mw, up);
}
`;

/** Mean temperature and vapour of the lowest air of every column, as groundAir() on the CPU. */
export const groundAirWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
${landWgsl(1)}
@group(1) @binding(2) var<storage, read_write> low: array<vec2<f32>>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let c = i32(id.x) + i32(par.nx) * i32(id.y);
  if (i32(id.x) >= i32(par.nx) || i32(id.y) >= i32(par.ny)) { return; }
  let nz = i32(par.nz);
  let k0 = min(nz - 1, floorAt(c));
  let ground = par.lev[k0].w - 0.5 * par.lev[k0].x;
  var sum = warm[c + k0 * i32(par.nxny)].xy;
  var n = 1.0;
  for (var k: i32 = k0 + 1; k < nz; k = k + 1) {
    if (par.lev[k].w - ground >= ${GROUND_AIR.toFixed(1)}) { break; }
    sum = sum + warm[c + k * i32(par.nxny)].xy;
    n = n + 1.0;
  }
  low[c] = sum / n;
}
`;

export const coriolisWgsl = /* wgsl */ `
${packedParams}
// Coriolis acts on the departure from the balanced reference wind
// (uBal / vBal): the geostrophic flow held by the large-scale pressure field.
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> uBal: array<f32>;
@group(1) @binding(3) var<storage, read> vBal: array<f32>;
// Each component reads the other, so the results need their own buffers.
@group(1) @binding(4) var<storage, read_write> uOut: array<f32>;
@group(1) @binding(5) var<storage, read_write> vOut: array<f32>;
${landWgsl(6)}
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (k >= nz) { return; }
  let a = par.corA;
  let b = par.corB;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  if (i <= nx && j < ny) {
    let uid = i + nu * (j + ny * k);
    let iC = nearCell(i, nx);
    let iW = nearCell(i - 1, nx);
    let v00 = iC + nx * (j + nv * k);
    let v01 = iC + nx * ((j + 1) + nv * k);
    let v10 = iW + nx * (j + nv * k);
    let v11 = iW + nx * ((j + 1) + nv * k);
    let vHere = 0.25 * (
      (v[v00] - vBal[v00]) + (v[v01] - vBal[v01]) +
      (v[v10] - vBal[v10]) + (v[v11] - vBal[v11])
    );
    let up = u[uid] - uBal[uid];
    uOut[uid] = select(uBal[uid] + a * up - b * vHere, u[uid], k < max(floorAt(iC + nx * j), floorAt(iW + nx * j)));
  }
  if (i < nx && j <= ny) {
    let vid = i + nx * (j + nv * k);
    let jC = nearCell(j, ny);
    let jS = nearCell(j - 1, ny);
    let u00 = i + nu * (jC + ny * k);
    let u01 = (i + 1) + nu * (jC + ny * k);
    let u10 = i + nu * (jS + ny * k);
    let u11 = (i + 1) + nu * (jS + ny * k);
    let uHere = 0.25 * (
      (u[u00] - uBal[u00]) + (u[u01] - uBal[u01]) +
      (u[u10] - uBal[u10]) + (u[u11] - uBal[u11])
    );
    let vp = v[vid] - vBal[vid];
    vOut[vid] = select(vBal[vid] + b * uHere + a * vp, v[vid], k < max(floorAt(i + nx * jC), floorAt(i + nx * jS)));
  }
}
`;

/** Give both copies of the joined wind faces the same value, as joinFaces() does. */
export const joinEdgesWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let a = i32(id.x);
  let k = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (k >= i32(par.nz)) { return; }
  if (a < ny) {
    let row = (nx + 1) * (a + ny * k);
    u[row + nx] = u[row];
  }
  if (a < nx) {
    let col = a + nx * (ny + 1) * k;
    v[col + nx * ny] = v[col];
  }
}
`;

/** Change the speed the map moves at. Its own uniform has the change in corA and corB. */
export const shiftFrameWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read_write> uBal: array<f32>;
@group(1) @binding(3) var<storage, read_write> vBal: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (k >= i32(par.nz)) { return; }
  if (i <= nx && j < ny) {
    let at = i + (nx + 1) * (j + ny * k);
    u[at] = u[at] - par.corA;
    uBal[at] = uBal[at] - par.corA;
  }
  if (i < nx && j <= ny) {
    let at = i + nx * (j + (ny + 1) * k);
    v[at] = v[at] - par.corB;
    vBal[at] = vBal[at] - par.corB;
  }
}
`;

export const spongeWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read_write> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read> colThermo: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> u0: array<f32>;
@group(1) @binding(6) var<storage, read> v0: array<f32>;

${calmEdgeWgsl}
${singleCellWgsl}
/** Share the layer under the lid takes out of level k in one step. */
fn lidDamp(k: i32) -> f32 {
  let kSponge = i32(par.sponge0);
  let base = par.lev[kSponge].w;
  let t = (par.lev[max(k, 0)].w - base) / max(1.0, par.lev[i32(par.nz) - 1].w - base);
  let damp = 1.0 - exp(-0.05 * t * t * par.dt * max(par.sponge, 0.0));
  return select(0.0, damp, k >= kSponge);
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
  let sponge = max(par.sponge, 0.0);
  let dt = par.dt;
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let kSponge = i32(par.sponge0);
  if (k >= kSponge) {
    let damp = lidDamp(k);
    let cid = i + nx * (j + ny * k);
    var air = warm[cid];
    air.x = air.x + (colThermo[k].w - air.x) * damp * 0.5;
    air.y = max(0.0, air.y + (colThermo[k + nz].x - air.y) * damp * 0.5);
    warm[cid] = air;
    u[i + nu * (j + ny * k)] = u[i + nu * (j + ny * k)] + (u0[k] - u[i + nu * (j + ny * k)]) * damp;
    if (i == nx - 1) {
      u[nx + nu * (j + ny * k)] = u[nx + nu * (j + ny * k)] + (u0[k] - u[nx + nu * (j + ny * k)]) * damp;
    }
    v[i + nx * (j + nv * k)] = v[i + nx * (j + nv * k)] + (v0[k] - v[i + nx * (j + nv * k)]) * damp;
    if (j == ny - 1) {
      v[i + nx * (ny + nv * k)] = v[i + nx * (ny + nv * k)] + (v0[k] - v[i + nx * (ny + nv * k)]) * damp;
    }
  }
  // A face of w lies between two cells, and both damp it, as on the CPU. Each
  // cell writes only the face below it: when two cells wrote the same face at
  // once, one of the two dampings was lost at random. The lids hold the top face.
  let wid = i + nx * (j + ny * k);
  var ww = w[wid];
  if (k > kSponge) { ww = ww * (1.0 - lidDamp(k - 1)); }
  if (k >= kSponge) { ww = ww * (1.0 - lidDamp(k)); }
  let rim = i32(par.rim);
  let di = min(i, nx - 1 - i);
  let dj = min(j, ny - 1 - j);
  let dEdge = min(di, dj);
  if (dEdge < rim && par.wrap < 0.5) {
    let t = 1.0 - f32(dEdge) / max(1.0, f32(rim));
    let damp = min(0.45, 0.06 * t * t * dt * sponge);
    ww = ww * (1.0 - damp);
    if (k > 0) { ww = ww * (1.0 - damp); }
  }
  ww = calmEdge(ww, dEdge);
  // As holdToOneStorm() on the CPU.
  // No branches here, though it mostly changes nothing: with the write to warm inside an if, an Intel driver got the
  // whole kernel wrong, a little differently on each run, even with the mode switched off.
  let other = otherStorm(i, j, ww);
  let part = select(0.0, 1.0 - 1.0 / (1.0 + dt / OTHER_MIX * other), ww > 0.0);
  let was = warm[wid];
  warm[wid] = vec4<f32>(was.x + (colThermo[k].w - was.x) * part, was.y + (colThermo[k + nz].x - was.y) * part, was.z, was.w);
  ww = ww / (1.0 + dt / OTHER_SLOW * other);
  w[wid] = ww;
}
`;

export const moistureWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> colThermo: array<vec4<f32>>;

fn esat(T: f32) -> f32 {
  let Tc = T - 273.15;
  return 611.2 * exp(17.67 * Tc / (Tc + 243.5));
}
fn mixr(e: f32, p: f32) -> f32 {
  return 0.622 * e / max(1.0, p - e);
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
  let cid = i + nx * (j + ny * k);
  var ww = warm[cid];
  let cld = cold[cid];
  let thermo = colThermo[k];
  let T = ww.x * thermo.y;
  let qs = max(1e-6, mixr(esat(T), thermo.x));
  let ceiling = colThermo[k + nz].w;
  if (ww.y > qs * ceiling) { ww.y = qs * ceiling; }
  let hydro = ww.z + ww.w + cld.x + cld.y + cld.z + cld.w;
  let qFloor = select(0.0, max(1e-6, colThermo[k + nz].x * par.qvFloor), k <= i32(par.kFloor));
  if (qFloor > 0.0 && hydro < 5e-4 && ww.y < qFloor) { ww.y = qFloor; }
  ww.y = max(0.0, ww.y);
  warm[cid] = ww;
}
`;

export const profileRestoreWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> colThermo: array<vec4<f32>>;

fn esat(T: f32) -> f32 {
  let Tc = T - 273.15;
  return 611.2 * exp(17.67 * Tc / (Tc + 243.5));
}
fn mixr(e: f32, p: f32) -> f32 {
  return 0.622 * e / max(1.0, p - e);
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
  let cid = i + nx * (j + ny * k);
  var ww = warm[cid];
  let cld = cold[cid];
  let hydro = ww.z + ww.w + cld.x + cld.y + cld.z + cld.w;
  if (hydro > 1e-5) { return; }
  let wAbs = abs(w[i + nx * (j + ny * k)]);
  if (wAbs > 1.0) { return; }
  let z = par.lev[k].w;
  let zFrac = z / par.zTop;
  var rate = par.profileRate * (0.35 + 1.1 * zFrac * zFrac);
  if (z < 2500.0) { rate = rate * 0.2; }
  if (rate < 1e-9) { return; }
  let th0 = colThermo[k].w;
  let qv0 = colThermo[k + nz].x;
  let dTh = th0 - ww.x;
  if (z < 3000.0) {
    if (dTh > 0.15) { ww.x = ww.x + dTh * rate; }
  } else if (abs(dTh) > 0.1) {
    ww.x = ww.x + dTh * rate;
  }
  let T = ww.x * colThermo[k].y;
  let qsLoc = max(1e-6, mixr(esat(T), colThermo[k].x));
  if (ww.y < qv0 * 0.85 && ww.y < 0.75 * qsLoc) {
    let edgeAim = min(qv0, 0.8 * qsLoc);
    ww.y = ww.y + (edgeAim - ww.y) * rate;
  }
  ww.y = max(0.0, ww.y);
  warm[cid] = ww;
}
`;

/** Smagorinsky mixing of θ and qv, as applySmagorinsky does on the CPU. */
export const mixWarmWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> warmOut: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> u: array<f32>;
@group(1) @binding(3) var<storage, read> v: array<f32>;
@group(1) @binding(4) var<storage, read> w: array<f32>;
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
  let nxy = nx * ny;
  let cid = i + nx * j + nxy * k;
  let uid = i + (nx + 1) * (j + ny * k);
  let vid = i + nx * (j + (ny + 1) * k);
  let du = (u[uid + 1] - u[uid]) * par.invDx;
  let dv = (v[vid + nx] - v[vid]) * par.invDy;
  let dw = (w[cid + nxy] - w[cid]) * par.lev[k].y;
  let strain = sqrt(2.0 * (du * du + dv * dv + dw * dw) + 1e-12);
  let dMin = min(par.dx, par.dy);
  let cap = ${NU_CAP_FRAC} * dMin * dMin / max(par.dt, 1e-3);
  let kh = min(cap, par.nuH * strain) / ${PR.toFixed(1)};
  // Thin layers hold smaller eddies.
  let thin = min(1.0, par.lev[k].x * par.invDz);
  let kv = thin * thin * min(cap, par.nuV * strain) / ${PR.toFixed(1)};
  let c = warm[cid];
  let west = warm[cid - i + nearCell(i - 1, nx)].xy;
  let east = warm[cid - i + nearCell(i + 1, nx)].xy;
  let south = warm[cid + nx * (nearCell(j - 1, ny) - j)].xy;
  let north = warm[cid + nx * (nearCell(j + 1, ny) - j)].xy;
  let below = warm[select(cid, cid - nxy, k > 0)].xy;
  let above = warm[select(cid, cid + nxy, k < nz - 1)].xy;
  // Differences, not sums, so f32 keeps its digits.
  let flux =
    kh * par.invDx * par.invDx * ((east - c.xy) - (c.xy - west)) +
    kh * par.invDy * par.invDy * ((north - c.xy) - (c.xy - south)) +
    kv * par.lev[k].y * ((above - c.xy) * par.lev[k + 1].z - (c.xy - below) * par.lev[k].z);
  let mixed = c.xy + flux * par.dt;
  warmOut[cid] = select(vec4<f32>(mixed.x, max(0.0, mixed.y), c.z, c.w), c, k < floorAt(i + nx * j));
}
`;

const colour = (stop: readonly number[]): string =>
  `vec3<f32>(${stop.slice(1, 4).map((c) => c.toFixed(1)).join(", ")})`;

/** Column-max reflectivity in the colours of the map's scale, as packReflectivity() on the CPU. */
export const mapReflWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> theta: array<f32>;
@group(1) @binding(1) var<storage, read> qr: array<f32>;
@group(1) @binding(2) var<storage, read> qi: array<f32>;
@group(1) @binding(3) var<storage, read> qs: array<f32>;
@group(1) @binding(4) var<storage, read> qg: array<f32>;
@group(1) @binding(5) var<storage, read> qh: array<f32>;
// Largest hailstone of every column (mm), then Exner function and density of every level.
@group(1) @binding(6) var<storage, read> aux: array<f32>;
@group(1) @binding(7) var<storage, read_write> outMap: array<u32>;

${reflectivityWgsl}

fn reflRgba(dbz: f32) -> u32 {
  var c = ${colour(REFL_STOPS[0])};
${REFL_STOPS.slice(1)
  .map((b, n) => {
    const a = REFL_STOPS[n];
    return `  c = select(c, mix(${colour(a)}, ${colour(b)}, clamp((dbz - ${a[0].toFixed(1)}) / ${(b[0] - a[0]).toFixed(1)}, 0.0, 1.0)), dbz > ${a[0].toFixed(1)});`;
  })
  .join("\n")}
  let p = vec3<u32>(select(vec3<f32>(10.0, 16.0, 28.0), c, dbz >= ${REFL_STOPS[0][0].toFixed(1)}));
  return p.x | (p.y << 8u) | (p.z << 16u) | (255u << 24u);
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let col = i + nx * j;
  let hail = aux[col];
  var best = 1e-3;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let cid = col + nx * ny * k;
    let level = nx * ny + 2 * k;
    let tc = theta[cid] * aux[level] - 273.15;
    best = max(best, echoOf(qr[cid], qi[cid], qs[cid], qg[cid], qh[cid], aux[level + 1], tc, hail));
  }
  let row = ny - 1 - j;
  outMap[i + nx * row] = reflRgba(10.0 * log(best) / log(10.0));
}
`;

export const groundCoverWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> rainAccum: array<f32>;
@group(1) @binding(1) var<storage, read> snowDepth: array<f32>;
@group(1) @binding(2) var<storage, read_write> outMap: array<u32>;

fn coverByte(v: f32) -> u32 {
  let x = clamp(v, 0.0, 1.0) * 255.0;
  return u32(x);
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny) { return; }
  let s = i + j * nx;
  // Same scales and row order (south first) as packGroundCover on the CPU.
  let r = coverByte(rainAccum[s] / 16.0);
  let g = coverByte(snowDepth[s] / 0.1);
  outMap[i + nx * j] = r | (g << 8u);
}
`;

export const precipGroundWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> rho0: array<f32>;
@group(1) @binding(2) var<storage, read_write> rainAccum: array<f32>;
@group(1) @binding(3) var<storage, read_write> precipRate: array<f32>;
${landWgsl(4)}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny) { return; }
  let ground = floorAt(i + nx * j);
  let cid = i + nx * (j + ny * ground);
  let r = max(0.0, warm[cid].w);
  let rho = rho0[ground];
  // Landed rain is the flux through the ground, ρ·qr·v (kg/m²/s = mm/s).
  let flux = rho * r * 36.34 * par.rainFall * pow(1e-3 * rho * r, 0.1364) * sqrt(1.2 / rho);
  let s = i + j * nx;
  rainAccum[s] = rainAccum[s] + flux * par.dt;
  precipRate[s] = flux * 3600.0;
}
`;

/** Coarse Jacobi on a 2× downsampled xy grid. Coarse sizes live in pads. */
export const coarseJacobiWgsl = /* wgsl */ `
${packedParams}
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
  let nx = i32(par._pad0);
  let ny = i32(par._pad1);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let idc = i + nx * (j + ny * k);
  let rho = rho0[k];
  let rhowB = rho0w[k];
  let rhowT = rho0w[k + 1];
  let dx = max(par._pad2, 1.0);
  let dy = max(par._pad3, 1.0);
  let dx2 = dx * dx;
  let dy2 = dy * dy;
  let dz2 = par.dz * par.dz;
  let diag = (2.0 * rho) / dx2 + (2.0 * rho) / dy2 + rhowT / dz2 + rhowB / dz2;
  let invDiag = 1.0 / max(diag, 1e-12);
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
  pNext[idc] = (sum - rhs[idc]) * invDiag;
}
`;

/**
 * Pressure on unequal layers. Thin layers tie the pressure together up and down far more tightly than sideways,
 * which passes over single cells need hundreds of rounds for. So each column is solved in one go from the last
 * values of its neighbours (the tables are in pressureTable), and moves only part of the way so that the
 * columns do not overshoot each other.
 */
const pressureColumnsWgsl = (coarse: boolean): string => /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> p: array<f32>;
@group(1) @binding(1) var<storage, read> rhs: array<f32>;
@group(1) @binding(2) var<storage, read> rho0: array<f32>;
@group(1) @binding(3) var<storage, read> rho0w: array<f32>;
@group(1) @binding(4) var<storage, read_write> pNext: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(${coarse ? "par._pad0" : "par.nx"});
  let ny = i32(${coarse ? "par._pad1" : "par.ny"});
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let dx = ${coarse ? "par._pad2" : "par.dx"};
  let dy = ${coarse ? "par._pad3" : "par.dy"};
  let nxy = nx * ny;
  let c = i + nx * j;
  let e = nearCell(i + 1, nx) + nx * j;
  let w = nearCell(i - 1, nx) + nx * j;
  let n = i + nx * nearCell(j + 1, ny);
  let s = i + nx * nearCell(j - 1, ny);
  var last = 0.0;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let o = nxy * k;
    let below = select(0.0, rho0w[k] * par.lev[k].y * par.lev[k].z, k > 0);
    let sum = rho0[k] * ((p[e + o] + p[w + o]) / (dx * dx) + (p[n + o] + p[s + o]) / (dy * dy)) - rhs[c + o];
    last = (sum + below * last) * par.line[k].${coarse ? "z" : "x"};
    pNext[c + o] = last;
  }
  var x = 0.0;
  for (var k: i32 = nz - 1; k >= 0; k = k - 1) {
    let at = c + nxy * k;
    x = pNext[at] + par.line[k].${coarse ? "w" : "y"} * x;
    pNext[at] = mix(p[at], x, 0.85);
  }
}
`;
export const columnPressureWgsl = pressureColumnsWgsl(false);
export const coarseColumnPressureWgsl = pressureColumnsWgsl(true);

export const restrictPWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> fine: array<f32>;
@group(1) @binding(1) var<storage, read_write> coarse: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let I = i32(id.x);
  let J = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let cnx = i32(par._pad0);
  let cny = i32(par._pad1);
  if (I >= cnx || J >= cny || k >= nz) { return; }
  let i0 = min(nx - 1, I * 2);
  let i1 = min(nx - 1, i0 + 1);
  let j0 = min(ny - 1, J * 2);
  let j1 = min(ny - 1, j0 + 1);
  let a = fine[i0 + nx * (j0 + ny * k)];
  let b = fine[i1 + nx * (j0 + ny * k)];
  let c = fine[i0 + nx * (j1 + ny * k)];
  let d = fine[i1 + nx * (j1 + ny * k)];
  coarse[I + cnx * (J + cny * k)] = 0.25 * (a + b + c + d);
}
`;

export const prolongAddWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> coarse: array<f32>;
@group(1) @binding(1) var<storage, read_write> fine: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let cnx = i32(par._pad0);
  let cny = i32(par._pad1);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let I = min(cnx - 1, i / 2);
  let J = min(cny - 1, j / 2);
  fine[i + nx * (j + ny * k)] = fine[i + nx * (j + ny * k)] + coarse[I + cnx * (J + cny * k)];
}
`;

export const residualWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> p: array<f32>;
@group(1) @binding(1) var<storage, read> rhs: array<f32>;
@group(1) @binding(2) var<storage, read> rho0: array<f32>;
@group(1) @binding(3) var<storage, read> rho0w: array<f32>;
@group(1) @binding(4) var<storage, read_write> resid: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny || k >= nz) { return; }
  let idc = i + nx * (j + ny * k);
  let rho = rho0[k];
  let rhowB = rho0w[k];
  let rhowT = rho0w[k + 1];
  let dx2 = par.dx * par.dx;
  let dy2 = par.dy * par.dy;
  let rT = rhowT * par.lev[k].y * par.lev[k + 1].z;
  let rB = rhowB * par.lev[k].y * par.lev[k].z;
  let diag = (2.0 * rho) / dx2 + (2.0 * rho) / dy2 + rT + rB;
  let rhoDx = rho / dx2;
  let rhoDy = rho / dy2;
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
  // Same residual as FluidSolver.residualLevel. The previous sign left a
  // nonzero residual at the Jacobi solution and the coarse correction
  // kept adding pressure back into the wind.
  resid[idc] = rhs[idc] - sum + diag * p[idc];
}
`;
