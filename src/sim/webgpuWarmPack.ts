/**
 * GPU-resident warm saturation + Kessler and display pack / stats kernels.
 * Used by WebGPUBackend so dynamical buffers stay on device across steps.
 *
 * Packed kernels stay at ≤8 storage buffers so they bind on the WebGPU
 * minimum. Warm hydrometeors live in `array<vec4<f32>>` (θ, qv, qc, qr);
 * cold species live in a second vec4 (qi, qs, qg, qh). Column thermo is
 * one vec4 per level (p0, exner, rho0, unused).
 */

const packedParams = /* wgsl */ `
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

/** Pack θ/qv/qc/qr into a vec4 field. 5 storage buffers. */
export const packWarmWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> theta: array<f32>;
@group(1) @binding(1) var<storage, read> qv: array<f32>;
@group(1) @binding(2) var<storage, read> qc: array<f32>;
@group(1) @binding(3) var<storage, read> qr: array<f32>;
@group(1) @binding(4) var<storage, read_write> warm: array<vec4<f32>>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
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

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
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

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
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

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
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
@group(1) @binding(2) var<storage, read_write> theta: array<f32>;
@group(1) @binding(3) var<storage, read_write> qv: array<f32>;
@group(1) @binding(4) var<storage, read_write> qc: array<f32>;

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
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let idc = i + nx * (j + ny * k);
    var th = theta[idc];
    var q = max(0.0, qv[idc]);
    var c = max(0.0, qc[idc]);
    let p = p0[k];
    let ex = exner[k];
    let T = th * ex;
    let qs = max(1e-6, mixr(esat(T), p));
    let excess = q - qs;
    if (excess > 0.0) {
      if (!(c < 1e-6 && excess < 8e-5)) {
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
    theta[idc] = th;
    qv[idc] = max(0.0, q);
    qc[idc] = max(0.0, c);
  }
}
`;

export const warmKesslerWgsl = /* wgsl */ `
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
@group(1) @binding(2) var<storage, read> rho0: array<f32>;
@group(1) @binding(3) var<storage, read_write> theta: array<f32>;
@group(1) @binding(4) var<storage, read_write> qv: array<f32>;
@group(1) @binding(5) var<storage, read_write> qc: array<f32>;
@group(1) @binding(6) var<storage, read_write> qr: array<f32>;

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
  let autoc = 0.001;
  let qcrit = 0.0005;
  let accr = 1.15;
  let evapRain = 1.0;
  let LV = 2.5e6;
  let CP = 1004.0;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let idc = i + nx * (j + ny * k);
    var q = max(0.0, qv[idc]);
    var c = max(0.0, qc[idc]);
    var r = max(0.0, qr[idc]);
    var th = theta[idc];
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
      let ac = min(c, accr * c * r * dt);
      c = c - ac;
      r = r + ac;
    }
    if (r > 0.0 && q < qs) {
      // Klemp-Wilhelmson bulk evaporation (matches Microphysics.ts).
      let rhoK = rho0[k];
      let rq = max(1e-9, rhoK * r);
      let vent = 1.6 + 124.9 * pow(rq, 0.2046);
      let evRate = ((1.0 - q / qs) * vent * pow(rq, 0.525)) / (rhoK * (5.4e5 + 2.55e8 / (p * qs)));
      let ev = min(min(r, qs - q), evRate * evapRain * dt);
      r = r - ev;
      q = q + ev;
      th = th - (LV / CP) * ev * (th / max(T, 1.0));
    }
    qv[idc] = max(0.0, q);
    qc[idc] = max(0.0, c);
    qr[idc] = max(0.0, r);
    theta[idc] = th;
  }
  // Bottom-up multi-cell fall: flux lands in lower cells that were already
  // processed, so a parcel falls once per step (top-down made it fall again in
  // each cell it reached). No minimum fall: a slow shaft still has to move.
  for (var kFall: i32 = 0; kFall < nz; kFall = kFall + 1) {
    let idc = i + nx * (j + ny * kFall);
    var r = max(0.0, qr[idc]);
    if (r < 1e-9) { continue; }
    let rho = rho0[kFall];
    let bulk = max(1e-6, rho * r);
    let vt = min(12.0, 14.0 * pow(bulk / 1e-3, 0.125));
    let fall = min(48.0, vt * dt / max(par.dz, 1.0));
    let kDest = f32(kFall) - fall;
    qr[idc] = 0.0;
    if (kFall == 0) {
      // Lowest cell: rain leaves through the ground at vt/dz instead of piling up
      // there forever. What is left is what precipGround reads as the surface rate.
      qr[idc] = r * (1.0 - min(1.0, fall));
    } else if (kDest <= 0.0) {
      // Falls through to the ground this step: lands in the lowest cell.
      qr[i + nx * j] = qr[i + nx * j] + r;
    } else {
      let k0 = i32(floor(kDest));
      let k1 = min(nz - 1, k0 + 1);
      let fz = kDest - f32(k0);
      let id0 = i + nx * (j + ny * k0);
      qr[id0] = qr[id0] + r * (1.0 - fz);
      if (k1 != k0) {
        let id1 = i + nx * (j + ny * k1);
        qr[id1] = qr[id1] + r * fz;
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
};
@group(0) @binding(0) var<uniform> par: PackParams;
@group(1) @binding(0) var<storage, read> qc: array<f32>;
@group(1) @binding(1) var<storage, read> qr: array<f32>;
@group(1) @binding(2) var<storage, read> qi: array<f32>;
@group(1) @binding(3) var<storage, read> qs: array<f32>;
@group(1) @binding(4) var<storage, read> qg: array<f32>;
@group(1) @binding(5) var<storage, read> qh: array<f32>;
@group(1) @binding(6) var<storage, read_write> outPack: array<u32>;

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
fn rainByte(qr: f32) -> u32 {
  if (qr <= 0.0) { return 0u; }
  let x = pow(qr / 0.0015, 0.65) * 255.0;
  if (x >= 255.0) { return 255u; }
  return u32(x);
}
fn hailByte(qh: f32) -> u32 {
  if (qh <= 1e-7) { return 0u; }
  let x = pow(qh / 0.0008, 0.65) * 255.0;
  if (x >= 255.0) { return 255u; }
  return u32(x);
}

@compute @workgroup_size(64, 1, 1)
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
  let sz = max(i32(par.sz), 1);
  let i0 = min(nx - 1, di * sx);
  let i1 = min(nx, i0 + sx);
  let j0 = min(ny - 1, dj * sy);
  let j1 = min(ny, j0 + sy);
  let k0 = min(nz - 1, dk * sz);
  let k1 = min(nz, k0 + sz);
  var bestQc = 0.0;
  var bestCold = 0.0;
  var bestQr = 0.0;
  var bestQh = 0.0;
  for (var kk = k0; kk < k1; kk = kk + 1) {
    for (var jj = j0; jj < j1; jj = jj + 1) {
      let base = nx * (jj + ny * kk);
      for (var ii = i0; ii < i1; ii = ii + 1) {
        let cid = ii + base;
        let liq = cloudOp(qc[cid]);
        if (liq > bestQc) { bestQc = liq; }
        let ice = cloudOp(0.25 * qi[cid]);
        var snow = 0.0;
        if (qs[cid] > 1e-8) { snow = min(1.0, pow(qs[cid] / 0.00015, 0.55)); }
        let graupel = cloudOp(0.2 * qg[cid]);
        let cold = min(1.0, ice + snow * 0.85 + graupel);
        if (cold > bestCold) { bestCold = cold; }
        if (qr[cid] > bestQr) { bestQr = qr[cid]; }
        if (qh[cid] > bestQh) { bestQh = qh[cid]; }
      }
    }
  }
  let row = dk + dnz * (dny - 1 - dj);
  let o = di + dnx * row;
  let r = byte01(bestQc);
  let g = byte01(bestCold);
  let b = rainByte(bestQr);
  let a = hailByte(bestQh);
  outPack[o] = r | (g << 8u) | (b << 16u) | (a << 24u);
}
`;

/**
 * Simplified cold microphysics on GPU: freeze, ice deposition, ice→snow,
 * snow→graupel, melting, and basic sedimentation. Enough for anvil / snow
 * curtains without a full Lin-scheme port.
 *
 * Bindings: colThermo, warm, cold (3 storage buffers).
 */
export const coldMicroWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> colThermo: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> cold: array<vec4<f32>>;

fn esatLiq(T: f32) -> f32 {
  let Tc = T - 273.15;
  return 611.2 * exp(17.67 * Tc / (Tc + 243.5));
}
fn esatIce(T: f32) -> f32 {
  let Tc = T - 273.15;
  if (Tc >= 0.0) { return esatLiq(T); }
  return 611.21 * exp(22.587 * Tc / (Tc + 273.86));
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
  let LV = 2.5e6;
  let LF = 3.34e5;
  let LS = LV + LF;
  let CP = 1004.0;
  let T0 = 273.15;
  // Top-down sedimentation so flux lands in already-processed lower cells.
  for (var k: i32 = nz - 1; k >= 0; k = k - 1) {
    let idc = i + nx * (j + ny * k);
    var w = warm[idc];
    var cld = cold[idc];
    var th = w.x;
    var q = max(0.0, w.y);
    var c = max(0.0, w.z);
    var r = max(0.0, w.w);
    var ice = max(0.0, cld.x);
    var snow = max(0.0, cld.y);
    var graup = max(0.0, cld.z);
    var hail = max(0.0, cld.w);
    let thermo = colThermo[k];
    let p = thermo.x;
    let ex = thermo.y;
    let T = th * ex;
    let tc = T - T0;
    let rho = max(0.1, thermo.z);

    if (T < T0) {
      // Homogeneous / immersion freeze of cloud water.
      if (c > 1e-8 && tc < -5.0) {
        let rate = select(0.05, 0.35, tc < -15.0) * dt;
        let frz = min(c, c * rate);
        c = c - frz;
        ice = ice + frz;
        th = th + (LF / CP) * frz * (th / max(T, 1.0));
      }
      // Rain freeze → graupel/hail.
      if (r > 1e-8 && tc < -2.0) {
        let rate = min(1.0, 0.12 * (-tc) * dt);
        let frz = min(r, r * rate);
        r = r - frz;
        if (tc < -12.0 && r + frz > 1.5e-3) {
          hail = hail + frz;
        } else {
          graup = graup + frz;
        }
        th = th + (LF / CP) * frz * (th / max(T, 1.0));
      }
      // Deposition growth of ice when supersaturated over ice.
      let qsi = max(1e-6, mixr(esatIce(T), p));
      if (q > qsi && (ice > 1e-9 || c > 1e-7 || tc < -10.0)) {
        let excess = q - qsi;
        let dep = min(excess, excess * min(1.0, 0.08 * dt) + select(0.0, 2e-7 * dt, ice < 1e-8 && tc < -8.0));
        if (dep > 0.0) {
          q = q - dep;
          ice = ice + dep;
          th = th + (LS / CP) * dep * (th / max(T, 1.0));
        }
      }
      // Ice → snow autoconversion.
      if (ice > 1.0e-3) {
        let autoAmt = min(ice - 5e-4, 0.001 * dt * (ice - 1.0e-3));
        if (autoAmt > 0.0) {
          ice = ice - autoAmt;
          snow = snow + autoAmt;
        }
      }
      // Riming snow → graupel.
      if (snow > 6.0e-4 && c > 1e-5) {
        let conv = min(snow, 0.001 * dt * (snow - 3e-4));
        snow = snow - conv;
        graup = graup + conv;
        let rim = min(c, conv * 0.35);
        c = c - rim;
        graup = graup + rim;
        th = th + (LF / CP) * rim * (th / max(T, 1.0));
      }
    } else {
      // Melting.
      let meltRate = min(1.0, 0.25 * dt);
      if (ice > 0.0) {
        let m = ice * meltRate;
        ice = ice - m;
        c = c + m;
        th = th - (LF / CP) * m * (th / max(T, 1.0));
      }
      if (snow > 0.0) {
        let m = snow * meltRate;
        snow = snow - m;
        r = r + m;
        th = th - (LF / CP) * m * (th / max(T, 1.0));
      }
      if (graup > 0.0) {
        let m = graup * meltRate * 0.7;
        graup = graup - m;
        r = r + m;
        th = th - (LF / CP) * m * (th / max(T, 1.0));
      }
      if (hail > 0.0) {
        let m = hail * meltRate * 0.4;
        hail = hail - m;
        r = r + m;
        th = th - (LF / CP) * m * (th / max(T, 1.0));
      }
    }

    // Sedimentation (simple bulk fall speeds).
    let dz = max(par.dz, 1.0);
    if (k > 0) {
      let below = i + nx * (j + ny * (k - 1));
      var belowC = cold[below];
      if (snow > 1e-9) {
        let vt = min(2.5, 1.4 * pow(max(1e-6, rho * snow) / 1e-3, 0.1));
        let flux = min(snow, snow * vt * dt / dz);
        snow = snow - flux;
        belowC.y = belowC.y + flux;
      }
      if (graup > 1e-9) {
        let vt = min(8.0, 4.0 * pow(max(1e-6, rho * graup) / 1e-3, 0.15));
        let flux = min(graup, graup * vt * dt / dz);
        graup = graup - flux;
        belowC.z = belowC.z + flux;
      }
      if (hail > 1e-9) {
        let vt = min(25.0, 12.0 * pow(max(1e-6, rho * hail) / 1e-3, 0.18));
        let flux = min(hail, hail * vt * dt / dz);
        hail = hail - flux;
        belowC.w = belowC.w + flux;
      }
      if (ice > 1e-8) {
        let vt = min(0.6, 0.35);
        let flux = min(ice, ice * vt * dt / dz);
        ice = ice - flux;
        belowC.x = belowC.x + flux;
      }
      cold[below] = belowC;
    }

    warm[idc] = vec4<f32>(th, max(0.0, q), max(0.0, c), max(0.0, r));
    cold[idc] = vec4<f32>(max(0.0, ice), max(0.0, snow), max(0.0, graup), max(0.0, hail));
  }
}
`;

/** Semi-Lagrangian advection for cold hydrometeors (qi, qs, qg, qh). */
export const advectColdWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read_write> coldOut: array<vec4<f32>>;

fn sampleCold(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> vec4<f32> {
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
  let c000 = cold[i0 + j0 * nx + k0 * nxny];
  let c100 = cold[i1 + j0 * nx + k0 * nxny];
  let c010 = cold[i0 + j1 * nx + k0 * nxny];
  let c110 = cold[i1 + j1 * nx + k0 * nxny];
  let c001 = cold[i0 + j0 * nx + k1 * nxny];
  let c101 = cold[i1 + j0 * nx + k1 * nxny];
  let c011 = cold[i0 + j1 * nx + k1 * nxny];
  let c111 = cold[i1 + j1 * nx + k1 * nxny];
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
  let cid = i + nx * (j + ny * k);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let uu = 0.5 * (u[i + nu * (j + ny * k)] + u[(i + 1) + nu * (j + ny * k)]);
  let vv = 0.5 * (v[i + nx * (j + nv * k)] + v[i + nx * ((j + 1) + nv * k)]);
  let ww = 0.5 * (w[i + nx * (j + ny * k)] + w[i + nx * (j + ny * (k + 1))]);
  let x = f32(i) - uu * par.dt * par.invDx;
  let y = f32(j) - vv * par.dt * par.invDy;
  let z = f32(k) - ww * par.dt * par.invDz;
  let xMax = f32(nx - 1);
  let yMax = f32(ny - 1);
  if (x < 0.0 || x > xMax || y < 0.0 || y > yMax) {
    coldOut[cid] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  } else {
    let s = sampleCold(nx, ny, nz, x, y, z);
    coldOut[cid] = vec4<f32>(max(0.0, s.x), max(0.0, s.y), max(0.0, s.z), max(0.0, s.w));
  }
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

/** Packed scalar advection: u,v,w, warm, warmOut, colThermo (6 buffers). */
export const advectScalarsPackedWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read_write> warmOut: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> colThermo: array<vec4<f32>>;

fn sampleWarm(nx: i32, ny: i32, nz: i32, x: f32, y: f32, z: f32) -> vec4<f32> {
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
  let c000 = warm[i0 + j0 * nx + k0 * nxny];
  let c100 = warm[i1 + j0 * nx + k0 * nxny];
  let c010 = warm[i0 + j1 * nx + k0 * nxny];
  let c110 = warm[i1 + j1 * nx + k0 * nxny];
  let c001 = warm[i0 + j0 * nx + k1 * nxny];
  let c101 = warm[i1 + j0 * nx + k1 * nxny];
  let c011 = warm[i0 + j1 * nx + k1 * nxny];
  let c111 = warm[i1 + j1 * nx + k1 * nxny];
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
  let cid = i + nx * (j + ny * k);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  let uu = 0.5 * (u[i + nu * (j + ny * k)] + u[(i + 1) + nu * (j + ny * k)]);
  let vv = 0.5 * (v[i + nx * (j + nv * k)] + v[i + nx * (j + 1 + nv * k)]);
  let ww = 0.5 * (w[i + nx * (j + ny * k)] + w[i + nx * (j + ny * (k + 1))]);
  let x = f32(i) - uu * par.dt * par.invDx;
  let y = f32(j) - vv * par.dt * par.invDy;
  let z = f32(k) - ww * par.dt * par.invDz;
  let xMax = f32(nx - 1);
  let yMax = f32(ny - 1);
  var outv: vec4<f32>;
  if (x < 0.0 || x > xMax || y < 0.0 || y > yMax) {
    let th0 = colThermo[k].w;
    let q0 = colThermo[k + i32(par.nz)].x;
    outv = vec4<f32>(th0, max(0.0, q0), 0.0, 0.0);
  } else {
    outv = sampleWarm(nx, ny, nz, x, y, z);
  }
  let prev = warm[cid].x;
  var d = outv.x - prev;
  if (d > 3.0) { outv.x = prev + 3.0; }
  else if (d < -3.0) { outv.x = prev - 3.0; }
  warmOut[cid] = outv;
}
`;

export const lidsWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> w: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  w[i + nx * (j + ny * 0)] = 0.0;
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
  for (var k: i32 = 0; k < nz; k = k + 1) {
    mu = max(mu, abs(u[i + nu * (j + ny * k)]));
    mu = max(mu, abs(u[(i + 1) + nu * (j + ny * k)]));
    mv = max(mv, abs(v[i + nx * (j + nv * k)]));
    mv = max(mv, abs(v[i + nx * ((j + 1) + nv * k)]));
    mw = max(mw, abs(w[i + nx * (j + ny * k)]));
    mw = max(mw, abs(w[i + nx * (j + ny * (k + 1))]));
  }
  colWind[i + j * nx] = vec4<f32>(mu, mv, mw, 0.0);
}
`;

export const coriolisWgsl = /* wgsl */ `
${packedParams}
// Coriolis acts on the departure from the balanced reference wind
// (uBal / vBal): the geostrophic flow held by the large-scale pressure field.
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read> uBal: array<f32>;
@group(1) @binding(3) var<storage, read> vBal: array<f32>;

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
    let iC = min(i, nx - 1);
    let iW = max(i - 1, 0);
    let v00 = iC + nx * (j + nv * k);
    let v01 = iC + nx * ((j + 1) + nv * k);
    let v10 = iW + nx * (j + nv * k);
    let v11 = iW + nx * ((j + 1) + nv * k);
    let vHere = 0.25 * (
      (v[v00] - vBal[v00]) + (v[v01] - vBal[v01]) +
      (v[v10] - vBal[v10]) + (v[v11] - vBal[v11])
    );
    let up = u[uid] - uBal[uid];
    u[uid] = uBal[uid] + a * up - b * vHere;
  }
  if (i < nx && j <= ny) {
    let vid = i + nx * (j + nv * k);
    let jC = min(j, ny - 1);
    let jS = max(j - 1, 0);
    let u00 = i + nu * (jC + ny * k);
    let u01 = (i + 1) + nu * (jC + ny * k);
    let u10 = i + nu * (jS + ny * k);
    let u11 = (i + 1) + nu * (jS + ny * k);
    let uHere = 0.25 * (
      (u[u00] - uBal[u00]) + (u[u01] - uBal[u01]) +
      (u[u10] - uBal[u10]) + (u[u11] - uBal[u11])
    );
    let vp = v[vid] - vBal[vid];
    v[vid] = vBal[vid] + b * uHere + a * vp;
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
@group(1) @binding(7) var<storage, read> edgeUV: array<f32>;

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
  let kSponge = i32(floor(f32(nz) * 0.75));
  if (k >= kSponge) {
    let t = f32(k - kSponge) / max(1.0, f32(nz - 1 - kSponge));
    let damp = 1.0 - exp(-0.05 * t * t * dt * sponge);
    let cid = i + nx * (j + ny * k);
    var ww = warm[cid];
    ww.x = ww.x + (colThermo[k].w - ww.x) * damp * 0.5;
    ww.y = max(0.0, ww.y + (colThermo[k + nz].x - ww.y) * damp * 0.5);
    warm[cid] = ww;
    u[i + nu * (j + ny * k)] = u[i + nu * (j + ny * k)] + (u0[k] - u[i + nu * (j + ny * k)]) * damp;
    if (i == nx - 1) {
      u[nx + nu * (j + ny * k)] = u[nx + nu * (j + ny * k)] + (u0[k] - u[nx + nu * (j + ny * k)]) * damp;
    }
    v[i + nx * (j + nv * k)] = v[i + nx * (j + nv * k)] + (v0[k] - v[i + nx * (j + nv * k)]) * damp;
    if (j == ny - 1) {
      v[i + nx * (ny + nv * k)] = v[i + nx * (ny + nv * k)] + (v0[k] - v[i + nx * (ny + nv * k)]) * damp;
    }
    w[i + nx * (j + ny * k)] = w[i + nx * (j + ny * k)] * (1.0 - damp);
    w[i + nx * (j + ny * (k + 1))] = w[i + nx * (j + ny * (k + 1))] * (1.0 - damp);
  }
  let rim = i32(par.rim);
  let di = min(i, nx - 1 - i);
  let dj = min(j, ny - 1 - j);
  let dEdge = min(di, dj);
  if (dEdge < rim) {
    let t = 1.0 - f32(dEdge) / max(1.0, f32(rim));
    let damp = min(0.45, 0.06 * t * t * dt * sponge);
    w[i + nx * (j + ny * k)] = w[i + nx * (j + ny * k)] * (1.0 - damp);
    w[i + nx * (j + ny * (k + 1))] = w[i + nx * (j + ny * (k + 1))] * (1.0 - damp);
    if (i == 0) {
      let edgeAim = edgeUV[j + ny * k];
      u[0 + nu * (j + ny * k)] = u[0 + nu * (j + ny * k)] + (edgeAim - u[0 + nu * (j + ny * k)]) * damp;
    }
    if (i == nx - 1) {
      let edgeAim = edgeUV[ny * nz + j + ny * k];
      u[nx + nu * (j + ny * k)] = u[nx + nu * (j + ny * k)] + (edgeAim - u[nx + nu * (j + ny * k)]) * damp;
    }
    if (j == 0) {
      let edgeAim = edgeUV[2 * ny * nz + i + nx * k];
      v[i + nx * (0 + nv * k)] = v[i + nx * (0 + nv * k)] + (edgeAim - v[i + nx * (0 + nv * k)]) * damp;
    }
    if (j == ny - 1) {
      let edgeAim = edgeUV[2 * ny * nz + nx * nz + i + nx * k];
      v[i + nx * (ny + nv * k)] = v[i + nx * (ny + nv * k)] + (edgeAim - v[i + nx * (ny + nv * k)]) * damp;
    }
  }
}
`;

export const edgeInflowWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read> edgeUV: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let a = i32(id.x);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (k >= nz) { return; }
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  if (a < ny) {
    u[0 + nu * (a + ny * k)] = edgeUV[a + ny * k];
    u[nx + nu * (a + ny * k)] = edgeUV[ny * nz + a + ny * k];
  }
  if (a < nx) {
    v[a + nx * (0 + nv * k)] = edgeUV[2 * ny * nz + a + nx * k];
    v[a + nx * (ny + nv * k)] = edgeUV[2 * ny * nz + nx * nz + a + nx * k];
  }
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
  if (ww.y > qs * 1.05) { ww.y = qs * 1.05; }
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
  let z = (f32(k) + 0.5) * par.dz;
  let zFrac = (f32(k) + 0.5) / f32(nz);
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

export const mixWarmWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> warmOut: array<vec4<f32>>;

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
  let ip = min(i + 1, nx - 1);
  let im = max(i - 1, 0);
  let jp = min(j + 1, ny - 1);
  let jm = max(j - 1, 0);
  let c = warm[cid];
  let avg = 0.25 * (
    warm[ip + nx * (j + ny * k)] + warm[im + nx * (j + ny * k)] +
    warm[i + nx * (jp + ny * k)] + warm[i + nx * (jm + ny * k)]
  );
  let bite = par.mixAmt;
  warmOut[cid] = c + (avg - c) * bite;
}
`;

export const slowPhysicsWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> colThermo: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read> landMask: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let dt = par.slowDt;
  let sun = par.sunFrac;
  let land = landMask[i + j * nx];
  var lwp = 0.0;
  var cloudTop = -1;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let cid = i + nx * (j + ny * k);
    let ww = warm[cid];
    let cld = cold[cid];
    let hyd = ww.z + cld.x + 0.5 * cld.y;
    if (hyd > 5e-5) {
      lwp = lwp + hyd * colThermo[k].z * par.dz;
      cloudTop = k;
    }
  }
  let heat = par.swHeat * sun * land * dt;
  let cool = par.lwCool * (1.0 - 0.65 * sun) * dt;
  let kHeat = min(nz - 1, max(1, i32(ceil(800.0 / max(par.dz, 1.0)))));
  for (var k: i32 = 0; k < kHeat; k = k + 1) {
    let cid = i + nx * (j + ny * k);
    var ww = warm[cid];
    let fade = 1.0 - f32(k) / f32(kHeat);
    ww.x = ww.x + heat * fade - cool * fade * 0.35;
    warm[cid] = ww;
  }
  if (cloudTop >= 1 && lwp > 1e-4) {
    let tau = min(8.0, 0.15 * lwp * 1000.0);
    let coolTop = 0.002 * dt * (1.0 - exp(-tau));
    for (var dk: i32 = 0; dk <= 3; dk = dk + 1) {
      let k = cloudTop - dk;
      if (k < 1) { break; }
      let cid = i + nx * (j + ny * k);
      var ww = warm[cid];
      ww.x = ww.x - coolTop * exp(-f32(dk) * 1.2);
      warm[cid] = ww;
    }
  }
}
`;

export const mapReflWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> qc: array<f32>;
@group(1) @binding(1) var<storage, read> qr: array<f32>;
@group(1) @binding(2) var<storage, read> qi: array<f32>;
@group(1) @binding(3) var<storage, read> qs: array<f32>;
@group(1) @binding(4) var<storage, read> qg: array<f32>;
@group(1) @binding(5) var<storage, read> qh: array<f32>;
@group(1) @binding(6) var<storage, read> w: array<f32>;
@group(1) @binding(7) var<storage, read_write> outMap: array<u32>;

fn dbzOf(qr: f32, qc: f32, cold: f32, ww: f32) -> f32 {
  let qrp = max(qr, 0.0);
  let qcp = max(qc, 0.0);
  let qip = max(cold, 0.0);
  if (qrp < 1e-8 && qcp < 5e-5 && qip < 1e-9) { return -30.0; }
  let ze = 8.0e8 * pow(qrp, 1.6) + 2.0e5 * qcp * qcp + 4.0e9 * pow(qip, 1.6);
  var dbz = 10.0 * log(max(ze, 1e-8)) / log(10.0);
  if (ww > 4.0 && qrp > 2e-4) {
    let up = min(1.0, (ww - 4.0) / 12.0);
    let rain = min(1.0, qrp / 0.004);
    dbz = dbz + 16.0 * up * rain;
  }
  return dbz;
}

fn reflRgba(dbz: f32) -> u32 {
  var r = 0u; var g = 0u; var b = 0u; var a = 0u;
  if (dbz < 5.0) { return 10u | (16u << 8u) | (28u << 16u) | (255u << 24u); }
  a = 255u;
  if (dbz < 17.5) { r = 29u; g = 37u; b = 60u; }
  else if (dbz < 22.5) { r = 89u; g = 155u; b = 171u; }
  else if (dbz < 32.5) { r = 33u; g = 186u; b = 72u; }
  else if (dbz < 37.5) { r = 5u; g = 101u; b = 1u; }
  else if (dbz < 42.5) { r = 251u; g = 252u; b = 0u; }
  else if (dbz < 50.0) { r = 253u; g = 149u; b = 2u; }
  else if (dbz < 60.0) { r = 253u; g = 38u; b = 0u; }
  else if (dbz < 70.0) { r = 193u; g = 148u; b = 179u; }
  else if (dbz < 75.0) { r = 165u; g = 2u; b = 215u; }
  else { r = 135u; g = 255u; b = 253u; }
  return r | (g << 8u) | (b << 16u) | (a << 24u);
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  var maxDbz = -30.0;
  let stepK = select(1, (nz + 47) / 48, nz > 48);
  for (var k: i32 = 0; k < nz; k = k + stepK) {
    let cid = i + nx * (j + ny * k);
    let cold = qi[cid] + 0.6 * qs[cid] + 2.0 * qg[cid] + 3.5 * qh[cid];
    let ww = 0.5 * (w[cid] + w[cid + nx * ny]);
    let dbz = dbzOf(qr[cid], qc[cid], cold, ww);
    if (dbz > maxDbz) { maxDbz = dbz; }
  }
  let row = ny - 1 - j;
  outMap[i + nx * row] = reflRgba(maxDbz);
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
  let r = coverByte(rainAccum[s] / 40.0);
  let g = coverByte(snowDepth[s] / 0.15);
  let row = ny - 1 - j;
  outMap[i + nx * row] = r | (g << 8u);
}
`;

export const precipGroundWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> qr: array<f32>;
@group(1) @binding(1) var<storage, read> rho0: array<f32>;
@group(1) @binding(2) var<storage, read_write> rainAccum: array<f32>;
@group(1) @binding(3) var<storage, read_write> precipRate: array<f32>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny) { return; }
  let cid = i + nx * j;
  let r = max(0.0, qr[cid]);
  let rho = rho0[0];
  let mm = r * rho * par.dz;
  let s = i + j * nx;
  rainAccum[s] = rainAccum[s] + mm * min(1.0, par.dt / 8.0) * 0.15;
  precipRate[s] = select(0.0, (mm / max(par.dt, 1e-3)) * 3600.0, par.dt > 0.0);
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
  pNext[idc] = (sum - rhs[idc]) * invDiag;
}
`;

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
  let dz2 = par.dz * par.dz;
  let diag = (2.0 * rho) / dx2 + (2.0 * rho) / dy2 + rhowT / dz2 + rhowB / dz2;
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
  // Same residual as FluidSolver.residualLevel. The previous sign left a
  // nonzero residual at the Jacobi solution and the coarse correction
  // kept adding pressure back into the wind.
  resid[idc] = rhs[idc] - sum + diag * p[idc];
}
`;

/**
 * After projection, restore the gentle frontal upglide and pull a phantom
 * draft on a stable frontal column back to that upglide. Matches
 * applyFrontalUpglide + relaxStableDrafts. A real warm core (θ anomaly
 * above 4.5 K) is left alone so the init bubble can still grow.
 */
export const frontalDraftWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> theta: array<f32>;
@group(1) @binding(1) var<storage, read> thetaEnv: array<f32>;
@group(1) @binding(2) var<storage, read_write> w: array<f32>;
@group(1) @binding(3) var<storage, read> upglideAmp: array<f32>;
@group(1) @binding(4) var<storage, read> columnStable: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let ij = i + nx * j;
  let amp = upglideAmp[ij];
  if (!(amp > 0.0)) { return; }
  let stable = columnStable[ij] > 0.5;
  let nxy = nx * ny;
  let depth = 2800.0;
  for (var k: i32 = 1; k < nz; k = k + 1) {
    let z = f32(k) * par.dz;
    if (z > 8000.0) { break; }
    let shape = sin(3.14159265 * min(1.0, z / 6000.0)) * exp(-z / depth);
    let wid = i + nx * (j + ny * k);
    if (stable) {
      let below = ij + (k - 1) * nxy;
      let above = ij + min(nz - 1, k) * nxy;
      let anomaly = max(abs(theta[below] - thetaEnv[below]), abs(theta[above] - thetaEnv[above]));
      // Spare only a real warm-core thermal. A 1–2 K frontal anomaly stays
      // damped, otherwise the line unlocks into domain-wide convection.
      if (anomaly <= 4.5) {
        w[wid] = amp * shape;
        continue;
      }
    }
    let aim = amp * shape;
    if (aim < 0.01) { continue; }
    let wk = w[wid];
    if (wk < aim && wk > -0.5) {
      w[wid] = wk + (aim - wk) * 0.2;
    }
  }
}
`;

/**
 * Bleed convergent wind on stable frontal columns. Each face gathers the
 * correction from the cells on either side, so the write does not race.
 * Matches dampPhantomConvergence on a flat domain.
 */
export const dampPhantomUWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> theta: array<f32>;
@group(1) @binding(3) var<storage, read> thetaEnv: array<f32>;
@group(1) @binding(4) var<storage, read> upglideAmp: array<f32>;
@group(1) @binding(5) var<storage, read> columnStable: array<f32>;
@group(1) @binding(6) var<storage, read_write> uOut: array<f32>;

fn frontalCell(i: i32, j: i32, nx: i32, ny: i32, nz: i32) -> bool {
  if (i < 1 || i > nx - 2 || j < 1 || j > ny - 2) { return false; }
  let ij = i + nx * j;
  if (columnStable[ij] < 0.5 || !(upglideAmp[ij] > 0.0)) { return false; }
  let nxy = nx * ny;
  let kMax = min(nz, 12);
  var anom = 0.0;
  for (var k: i32 = 0; k < kMax; k = k + 1) {
    let d = abs(theta[ij + k * nxy] - thetaEnv[ij + k * nxy]);
    if (d > anom) { anom = d; }
  }
  return anom <= 4.5;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let face = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nu = i32(par.nxPlus1);
  if (face > nx || j >= ny || k >= nz) { return; }
  let uid = face + nu * (j + ny * k);
  var next = u[uid];
  let bleed = 0.55;
  // Left cell's right face is this face: subtract adjX.
  if (frontalCell(face - 1, j, nx, ny, nz)) {
    let du = (u[face + nu * (j + ny * k)] - u[(face - 1) + nu * (j + ny * k)]) * par.invDx;
    let dv = (v[(face - 1) + nx * ((j + 1) + ny * k)] - v[(face - 1) + nx * (j + ny * k)]) * par.invDy;
    let div = du + dv;
    if (div < -1.0e-5) {
      let adjX = bleed * 0.5 * div * par.dx;
      next = next - adjX;
    }
  }
  // Right cell's left face is this face: add adjX.
  if (frontalCell(face, j, nx, ny, nz)) {
    let du = (u[(face + 1) + nu * (j + ny * k)] - u[face + nu * (j + ny * k)]) * par.invDx;
    let dv = (v[face + nx * ((j + 1) + ny * k)] - v[face + nx * (j + ny * k)]) * par.invDy;
    let div = du + dv;
    if (div < -1.0e-5) {
      let adjX = bleed * 0.5 * div * par.dx;
      next = next + adjX;
    }
  }
  uOut[uid] = next;
}
`;

export const dampPhantomVWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> theta: array<f32>;
@group(1) @binding(3) var<storage, read> thetaEnv: array<f32>;
@group(1) @binding(4) var<storage, read> upglideAmp: array<f32>;
@group(1) @binding(5) var<storage, read> columnStable: array<f32>;
@group(1) @binding(6) var<storage, read_write> vOut: array<f32>;

fn frontalCell(i: i32, j: i32, nx: i32, ny: i32, nz: i32) -> bool {
  if (i < 1 || i > nx - 2 || j < 1 || j > ny - 2) { return false; }
  let ij = i + nx * j;
  if (columnStable[ij] < 0.5 || !(upglideAmp[ij] > 0.0)) { return false; }
  let nxy = nx * ny;
  let kMax = min(nz, 12);
  var anom = 0.0;
  for (var k: i32 = 0; k < kMax; k = k + 1) {
    let d = abs(theta[ij + k * nxy] - thetaEnv[ij + k * nxy]);
    if (d > anom) { anom = d; }
  }
  return anom <= 4.5;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let face = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nv = i32(par.nyPlus1);
  if (i >= nx || face > ny || k >= nz) { return; }
  let vid = i + nx * (face + nv * k);
  var next = v[vid];
  let bleed = 0.55;
  if (frontalCell(i, face - 1, nx, ny, nz)) {
    let du = (u[(i + 1) + (nx + 1) * ((face - 1) + ny * k)] - u[i + (nx + 1) * ((face - 1) + ny * k)]) * par.invDx;
    let dv = (v[i + nx * (face + nv * k)] - v[i + nx * ((face - 1) + nv * k)]) * par.invDy;
    let div = du + dv;
    if (div < -1.0e-5) {
      let adjY = bleed * 0.5 * div * par.dy;
      next = next - adjY;
    }
  }
  if (frontalCell(i, face, nx, ny, nz)) {
    let du = (u[(i + 1) + (nx + 1) * (face + ny * k)] - u[i + (nx + 1) * (face + ny * k)]) * par.invDx;
    let dv = (v[i + nx * ((face + 1) + nv * k)] - v[i + nx * (face + nv * k)]) * par.invDy;
    let div = du + dv;
    if (div < -1.0e-5) {
      let adjY = bleed * 0.5 * div * par.dy;
      next = next + adjY;
    }
  }
  vOut[vid] = next;
}
`;

/**
 * Hand a one-column spike's excess to the weaker neighbors.
 * mixAmt is the bite. Pads carry eps, flags, and whether this is a w face.
 * Flags: 1 = clamp at zero, 2 = subtract the balanced environment first.
 */
export const mixSpikeWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read> field: array<f32>;
@group(1) @binding(1) var<storage, read> env: array<f32>;
@group(1) @binding(2) var<storage, read_write> fieldOut: array<f32>;

fn sampleVal(i: i32, j: i32, k: i32, nx: i32, ny: i32, useEnv: bool) -> f32 {
  let id = i + nx * (j + ny * k);
  if (useEnv) { return field[id] - env[id]; }
  return field[id];
}

fn isSpike(i: i32, j: i32, k: i32, nx: i32, ny: i32, eps: f32, useEnv: bool) -> bool {
  let c = sampleVal(i, j, k, nx, ny, useEnv);
  if (abs(c) < eps) { return false; }
  var sum = 0.0;
  var count = 0;
  var lowN = 0;
  var extremum = true;
  for (var dj: i32 = -1; dj <= 1; dj = dj + 1) {
    let jj = j + dj;
    if (jj < 0 || jj >= ny) { continue; }
    for (var di: i32 = -1; di <= 1; di = di + 1) {
      if (di == 0 && dj == 0) { continue; }
      let ii = i + di;
      if (ii < 0 || ii >= nx) { continue; }
      let v = sampleVal(ii, jj, k, nx, ny, useEnv);
      sum = sum + v;
      count = count + 1;
      if (c > 0.0) {
        if (v > c) { extremum = false; }
      } else if (v < c) {
        extremum = false;
      }
      if (abs(v) < abs(c)) { lowN = lowN + 1; }
    }
  }
  if (!extremum || count < 3 || lowN == 0) { return false; }
  let avg = sum / f32(count);
  if (abs(c) <= 1.22 * abs(avg)) { return false; }
  return true;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let wFaces = par._pad3 > 0.5;
  let kMax = select(nz, nz + 1, wFaces);
  if (i >= nx || j >= ny || k >= kMax) { return; }
  let idc = i + nx * (j + ny * k);
  if (wFaces && (k < 1 || k >= nz - 1)) {
    fieldOut[idc] = field[idc];
    return;
  }
  let eps = par._pad0;
  let flags = i32(par._pad1);
  let nonNeg = (flags & 1) != 0;
  let useEnv = (flags & 2) != 0;
  let bite = par.mixAmt;
  var next = sampleVal(i, j, k, nx, ny, useEnv);
  if (isSpike(i, j, k, nx, ny, eps, useEnv)) {
    var sum = 0.0;
    var count = 0;
    for (var dj: i32 = -1; dj <= 1; dj = dj + 1) {
      let jj = j + dj;
      if (jj < 0 || jj >= ny) { continue; }
      for (var di: i32 = -1; di <= 1; di = di + 1) {
        if (di == 0 && dj == 0) { continue; }
        let ii = i + di;
        if (ii < 0 || ii >= nx) { continue; }
        sum = sum + sampleVal(ii, jj, k, nx, ny, useEnv);
        count = count + 1;
      }
    }
    let avg = sum / f32(count);
    let xfer = bite * (next - avg);
    next = next - xfer;
  }
  // Incoming share from a neighboring spike that counts this cell as low.
  for (var dj: i32 = -1; dj <= 1; dj = dj + 1) {
    let jj = j + dj;
    if (jj < 0 || jj >= ny) { continue; }
    for (var di: i32 = -1; di <= 1; di = di + 1) {
      if (di == 0 && dj == 0) { continue; }
      let ii = i + di;
      if (ii < 0 || ii >= nx) { continue; }
      if (!isSpike(ii, jj, k, nx, ny, eps, useEnv)) { continue; }
      let nc = sampleVal(ii, jj, k, nx, ny, useEnv);
      let here = sampleVal(i, j, k, nx, ny, useEnv);
      if (!(abs(here) < abs(nc))) { continue; }
      // Recompute the neighbor's low-neighbor count and share.
      var nSum = 0.0;
      var nCount = 0;
      var lowN = 0;
      for (var ndj: i32 = -1; ndj <= 1; ndj = ndj + 1) {
        let nj = jj + ndj;
        if (nj < 0 || nj >= ny) { continue; }
        for (var ndi: i32 = -1; ndi <= 1; ndi = ndi + 1) {
          if (ndi == 0 && ndj == 0) { continue; }
          let ni = ii + ndi;
          if (ni < 0 || ni >= nx) { continue; }
          let nv = sampleVal(ni, nj, k, nx, ny, useEnv);
          nSum = nSum + nv;
          nCount = nCount + 1;
          if (abs(nv) < abs(nc)) { lowN = lowN + 1; }
        }
      }
      if (lowN == 0 || nCount < 3) { continue; }
      let navg = nSum / f32(nCount);
      let xfer = bite * (nc - navg);
      next = next + xfer / f32(lowN);
    }
  }
  if (nonNeg && !useEnv && next < 0.0) { next = 0.0; }
  if (useEnv) {
    var v = env[idc] + next;
    if (nonNeg && v < 0.0) { v = 0.0; }
    fieldOut[idc] = v;
  } else {
    fieldOut[idc] = next;
  }
}
`;

export const copyPWgsl = /* wgsl */ `
${packedParams}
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
