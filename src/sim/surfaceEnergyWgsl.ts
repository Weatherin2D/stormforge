/**
 * GPU port of surfaceEnergy.ts. Keep the two in step: smoke-webgpu and
 * smoke-webgpu-land compare them column by column.
 *
 * Ground buffer, 8 floats per column:
 *   0 skin T, 1 deep T, 2 soil wetness, 3 rain seen, 4 sensible heat,
 *   5 mixed-layer depth, 6 drag Cd|U|, 7 latent heat.
 * A zero skin temperature means "not started": the kernel then builds the
 * ground that fits the current sun and air.
 */
import type { Grid3D } from "./Grid3D";
import { LEVEL_ROWS, levelTable } from "./levelsWgsl";
import { landWgsl } from "./terrain";
import { THERMAL_MAX_DX, THERMAL_SPREAD } from "./thermals";
import { EARTH_RADIUS } from "./SurfaceRadiation";
import {
  LAKE_MIX_DEPTH,
  MAX_GROUND_STEP,
  OCEAN_MIX_DEPTH,
  PBL_MAX_LEVELS,
  type SurfaceForcing,
} from "./surfaceEnergy";

export const GROUND_STRIDE = 8;
/** Floats per column in the ground buffer: the state, then K for the wind. */
export const GROUND_FLOATS = GROUND_STRIDE + PBL_MAX_LEVELS;

/** Floats ahead of the level table in the uniform block of both surface kernels. */
const HEAD = 40;

export function packSurfaceUniforms(
  g: Grid3D,
  F: SurfaceForcing,
  dt: number,
  clearSkyCooling: number,
  frameU: number,
  frameV: number,
  tick = 0,
  lev = levelTable(g),
  /** Hills are painted: their slopes face the sun or turn away from it. */
  hills = false,
): Float32Array {
  const u = new Float32Array(HEAD + 4 * LEVEL_ROWS);
  u.set(lev, HEAD);
  u.set([
    g.nx, g.ny, g.nz, g.dz,
    Math.min(g.dx, g.dy), dt, F.sun.up, F.swTop,
    F.swDepth, F.lwNight, F.lwLand, F.lwWater,
    F.evapLand, F.evapVeg, F.evapWater, F.waterExch,
    F.albLand, F.albWater, F.roughVeg, F.drag,
    F.mix, F.landWater ? 1 : 0, F.pace, frameU,
    frameV, hills ? F.slope : 0, 0, clearSkyCooling / 86400,
    tick, g.wrap ? 1 : 0,
    0, 0,
    // The sun over the middle, and how fast the vertical leans away from there (sunAt). A map with
    // joined edges has one sun.
    F.sun.east, F.sun.north, g.dx, g.dy, g.wrap ? 0 : 1 / EARTH_RADIUS,
  ]);
  return u;
}

const params = /* wgsl */ `
struct Surf {
  nx: f32, ny: f32, nz: f32, dz: f32,
  dxMin: f32, dt: f32, sunUp: f32, swTop: f32,
  swDepth: f32, lwNight: f32, lwLand: f32, lwWater: f32,
  evapLand: f32, evapVeg: f32, evapWater: f32, waterExch: f32,
  albLand: f32, albWater: f32, roughVeg: f32, drag: f32,
  mixAmt: f32, landWater: f32, pace: f32, frameU: f32,
  frameV: f32, slope: f32, pad3: f32, clearRate: f32,
  tick: f32, wrap: f32, pad4: f32, pad5: f32,
  sunEast: f32, sunNorth: f32, dx: f32, dy: f32,
  lean: f32, pad0: f32, pad1: f32, pad2: f32,
  lev: array<vec4<f32>, ${LEVEL_ROWS}>,
};
@group(0) @binding(0) var<uniform> sp: Surf;

fn near(i: i32, n: i32) -> i32 {
  let side = i32(sp.wrap) * n;
  return clamp(i + select(0, side, i < 0) - select(0, side, i >= n), 0, n - 1);
}
/** Layers over the ground of a column that it mixes, and the first of them that cools as clear air. */
fn coolFrom(c: i32) -> i32 { return i32(land[2 * c + 1].w) / 256; }
fn mixedOf(c: i32) -> i32 { return i32(land[2 * c + 1].w) - 256 * coolFrom(c); }
`;

export const surfaceEnergyWgsl = /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> colThermo: array<vec4<f32>>;
${landWgsl(3)}@group(1) @binding(4) var<storage, read_write> ground: array<f32>;
@group(1) @binding(5) var<storage, read> u: array<f32>;
@group(1) @binding(6) var<storage, read> v: array<f32>;
@group(1) @binding(7) var<storage, read> rainAccum: array<f32>;

const CP = 1004.0;
const RD = 287.05;
const RV = 461.5;
const LV = 2.5e6;
const G = 9.81;
const P0 = 100000.0;
const PI = 3.14159265;
const SIGMA = 5.670374e-8;
const EMISS = 0.97;
const KAPPA = 0.4;
const OMEGA_DAY = 7.2722052e-5;
const CT_NUM = 0.01206018;
const LEVELS = ${PBL_MAX_LEVELS};

struct Col {
  water: bool, veg: f32, z1: f32, off: f32, ps: f32, exS: f32, ex1: f32, rho: f32,
  z0: f32, z0h: f32, ct: f32, omega: f32, albedo: f32, sw: f32,
  lwClear: f32, lwScale: f32, evap: f32, wind2: f32,
};
struct Flux { h: f32, e: f32, cdU: f32, ts: f32 };
struct Sky { trans: f32, beam: f32, lw: f32 };

/** The sun over this column: sine of its height, diffuse share, longwave multiplier (findSun on the CPU). */
var<private> mu: f32;
var<private> diffuse: f32;
var<private> lwHere: f32;
/** Its way east and north, for ground that slopes. */
var<private> toSun: vec2<f32>;
/** Lowest open layer of this column. */
var<private> k0: i32;

fn findSun(i: i32, j: i32) {
  let at = vec2<f32>((f32(i) + 0.5 - 0.5 * sp.nx) * sp.dx, (f32(j) + 0.5 - 0.5 * sp.ny) * sp.dy);
  let r = length(at);
  let outward = dot(vec2<f32>(sp.sunEast, sp.sunNorth), at) / max(r, 1.0);
  mu = sp.sunUp * cos(r * sp.lean) + outward * sin(r * sp.lean);
  toSun = vec2<f32>(sp.sunEast, sp.sunNorth) + (outward * cos(r * sp.lean) - sp.sunUp * sin(r * sp.lean) - outward) * at / max(r, 1.0);
  diffuse = clamp(0.1 + 0.5 * exp(-max(mu, 0.0) / 0.15), 0.0, 1.0);
  lwHere = select(1.0, sp.lwNight, mu < 0.02);
}

fn cbrt(x: f32) -> f32 { return pow(max(x, 0.0), 1.0 / 3.0); }
fn p4(x: f32) -> f32 { let s = x * x; return s * s; }
fn qsatAt(T: f32, p: f32) -> f32 {
  let c = T - 273.15;
  let e = 611.2 * exp(17.67 * c / (c + 243.5));
  return 0.622 * e / max(1.0, p - e);
}
fn clearEps(qv: f32, p: f32, T: f32) -> f32 {
  let q = max(qv, 0.0);
  return clamp(1.24 * pow(q * p / (0.622 + q) / 100.0 / T, 1.0 / 7.0), 0.3, 0.98);
}
fn louis(rib: f32, cn: f32, zz: f32, k: f32) -> f32 {
  if (rib < 0.0) {
    return 1.0 - k * 5.0 * rib / (1.0 + 75.0 * cn * sqrt(-rib * zz));
  }
  let s = sqrt(1.0 + rib);
  if (k > 2.5) { return 1.0 / (1.0 + 10.0 * rib * s); }
  return 1.0 / (1.0 + 10.0 * rib / s);
}
fn uC(i: i32, j: i32, k: i32) -> f32 {
  let nu = i32(sp.nx) + 1;
  let o = i + nu * (j + i32(sp.ny) * k);
  return 0.5 * (u[o] + u[o + 1]);
}
fn vC(i: i32, j: i32, k: i32) -> f32 {
  let nx = i32(sp.nx);
  let o = i + nx * (j + (i32(sp.ny) + 1) * k);
  return 0.5 * (v[o] + v[o + nx]);
}
fn thv(ij: i32, k: i32) -> f32 {
  let ww = warm[ij + k * i32(sp.nx) * i32(sp.ny)];
  return ww.x * (1.0 + 0.608 * ww.y);
}

fn cloudColumn(ij: i32, tGround: f32, dt: f32) -> Sky {
  let nz = i32(sp.nz);
  let nxny = i32(sp.nx) * i32(sp.ny);
  var tau = 0.0;
  var lw = 0.0;
  var trBot = 1.0;
  var hasCloud = false;
  for (var k = k0; k < nz; k = k + 1) {
    let id = ij + k * nxny;
    var ww = warm[id];
    let liq = ww.z;
    let ice = cold[id].x + 0.5 * cold[id].y;
    if (liq + ice < 1e-6) { continue; }
    hasCloud = true;
    let th = colThermo[k];
    let m = th.z * sp.lev[k].x * 1000.0;
    tau = tau + (0.15 * liq + 0.055 * ice) * m;
    let e = 1.0 - exp(-(0.158 * liq + 0.05 * ice) * m);
    let T = ww.x * th.y;
    lw = lw + trBot * e * (1.0 - clearEps(ww.y, th.x, T)) * SIGMA * p4(T);
    if (dt > 0.0) {
      let up = 0.2 * trBot * e * SIGMA * (p4(tGround) - p4(T)) * sp.lwLand * lwHere;
      ww.x = ww.x + clamp(up * dt * 1000.0 / (m * CP * th.y), -0.5, 0.5);
      warm[id] = ww;
    }
    trBot = trBot * (1.0 - e);
  }
  var s: Sky;
  s.trans = 1.0 / (1.0 + 0.1125 * tau);
  s.beam = min(1.0, exp(-tau / max(mu, 0.05)) / s.trans);
  s.lw = lw;
  if (!hasCloud || dt <= 0.0) { return s; }
  var swIn = 0.0;
  if (mu > 0.005) { swIn = sp.swTop * mu * exp(-sp.swDepth / mu); }
  let swAbs = 0.1 * (1.0 - s.trans) * swIn;
  var trTop = 1.0;
  for (var k = nz - 1; k >= k0; k = k - 1) {
    let id = ij + k * nxny;
    var ww = warm[id];
    let liq = ww.z;
    let ice = cold[id].x + 0.5 * cold[id].y;
    if (liq + ice < 1e-6) { continue; }
    let th = colThermo[k];
    let m = th.z * sp.lev[k].x * 1000.0;
    let e = 1.0 - exp(-(0.158 * liq + 0.05 * ice) * m);
    if (e < 1e-4) { continue; }
    let T = ww.x * th.y;
    let net = trTop * e * ((clearEps(ww.y, th.x, T) - 1.0) * SIGMA * p4(T) * sp.lwLand * lwHere + swAbs);
    ww.x = ww.x + clamp(net * dt / (th.z * CP * sp.lev[k].x * th.y), -1.5, 1.5);
    warm[id] = ww;
    trTop = trTop * (1.0 - e);
  }
  return s;
}

fn isWater(ij: i32) -> bool {
  let kind = land[2 * ij].w;
  return sp.landWater > 0.5 && select((land[2 * ij].x < 0.2), (kind >= 0.5), kind >= 0.0);
}
/** Sunlight per horizontal area on tilted ground, as a share of that on flat ground. */
fn slopeBeam(i: i32, j: i32) -> f32 {
  let nx = i32(sp.nx);
  let ny = i32(sp.ny);
  let hx = (land[2 * (near(i + 1, nx) + nx * j)].z - land[2 * (near(i - 1, nx) + nx * j)].z) / (2.0 * sp.dx);
  let hy = (land[2 * (i + nx * near(j + 1, ny))].z - land[2 * (i + nx * near(j - 1, ny))].z) / (2.0 * sp.dy);
  let facing = max(0.0, mu - toSun.x * hx - toSun.y * hy);
  return select(1.0, clamp(1.0 + sp.slope * (facing / max(mu, 0.05) - 1.0), 0.0, 4.0), mu > 0.01);
}

fn fillColumn(i: i32, j: i32, ij: i32, soil: f32, sky: Sky) -> Col {
  var c: Col;
  let a = warm[ij + k0 * i32(sp.nx) * i32(sp.ny)];
  let paint = land[2 * ij + 1];
  c.water = isWater(ij);
  c.veg = select(paint.z, 0.0, c.water);
  c.z1 = 0.5 * sp.lev[k0].x;
  // Air half a layer over the painted ground, not over the step.
  let high = land[2 * ij].z;
  let gap = sp.lev[k0 + 1].w - sp.lev[k0].w;
  let rise = select(0.0, clamp(high - sp.lev[k0].w + c.z1, -c.z1, c.z1), high > 0.0);
  c.off = rise * max(0.0, warm[ij + (k0 + 1) * i32(sp.nx) * i32(sp.ny)].x - a.x) / gap;
  c.ex1 = colThermo[k0].y;
  c.exS = c.ex1 + G * max(0.0, sp.lev[k0].w - high) / (CP * a.x);
  c.ps = P0 * pow(c.exS, CP / RD);
  c.rho = c.ps / (RD * a.x * c.exS);
  let beam = (1.0 - diffuse) * sky.beam;
  var alb = 0.0;
  if (c.water) {
    c.z0 = 2e-4;
    c.z0h = 1e-4;
    let lake = land[2 * ij].w >= 0.0 && land[2 * ij].w < 1.5;
    c.ct = select(1.0 / (4.18e6 * ${OCEAN_MIX_DEPTH.toFixed(1)}), 1.0 / (4.18e6 * ${LAKE_MIX_DEPTH.toFixed(1)}), lake);
    c.omega = 0.0;
    let direct = 0.037 / (1.1 * pow(max(mu, 0.0), 1.4) + 0.15);
    alb = sp.albWater * (beam * direct + (1.0 - beam) * 0.06);
    c.lwScale = sp.lwWater * lwHere;
    c.evap = sp.evapWater;
  } else {
    let rv = clamp(c.veg * sp.roughVeg, 0.0, 1.0);
    c.z0 = min(0.01 + 0.8 * rv * rv, 0.2 * c.z1);
    c.z0h = 0.1 * c.z0;
    c.ct = CT_NUM / (700.0 + 1300.0 * soil) * (1.0 - c.veg) + 1.2e-5 * c.veg;
    c.omega = OMEGA_DAY;
    let bare = 0.3 - 0.14 * soil;
    alb = sp.albLand * (bare + (0.12 - bare) * c.veg);
    c.lwScale = sp.lwLand * lwHere;
    c.evap = sp.evapLand;
  }
  c.albedo = clamp(alb, 0.02, 0.9);
  var clear = 0.0;
  if (mu > 0.005) { clear = sp.swTop * mu * exp(-sp.swDepth * (c.ps / P0) / mu); }
  c.sw = clear * sky.trans;
  if (sp.slope > 0.0) { c.sw = c.sw * (1.0 - beam + beam * slopeBeam(i, j)); }
  if (!c.water) { c.sw = c.sw * clamp(land[2 * ij].x, 0.75, 1.25); }
  let T1 = a.x * c.exS;
  c.lwClear = clearEps(a.y, c.ps, T1) * SIGMA * p4(T1) + sky.lw;
  let uu = uC(i, j, k0) + sp.frameU;
  let vv = vC(i, j, k0) + sp.frameV;
  c.wind2 = uu * uu + vv * vv;
  return c;
}

fn energyStep(
  c: Col, ts: f32, t2: f32, soil: f32, thA: f32, qA: f32,
  hPrev: f32, zi: f32, dt: f32, airCap: f32,
) -> Flux {
  let thS = ts / c.exS;
  let qS = qsatAt(ts, c.ps);
  let thvA = thA * (1.0 + 0.608 * qA);
  let wStar = cbrt(G / thA * hPrev * max(zi, 100.0) / (c.rho * CP));
  let U2 = max(0.25, c.wind2 + 1.44 * wStar * wStar);
  let U = sqrt(U2);
  let wet = select(soil, 1.0, c.water);
  let thvS = thS * (1.0 + 0.608 * (qA + wet * max(0.0, qS - qA)));
  let rib = clamp(G * c.z1 * (thvA - thvS) / (thvA * U2), -20.0, 10.0);
  let lm = log(c.z1 / c.z0);
  let lh = log(c.z1 / c.z0h);
  let cdn = KAPPA * KAPPA / (lm * lm);
  let chn = KAPPA * KAPPA / (lm * lh);
  var out: Flux;
  out.cdU = cdn * louis(rib, cdn, c.z1 / c.z0, 2.0) * U;
  var chU = max(5e-4, chn * louis(rib, chn, c.z1 / c.z0h, 3.0) * U);
  if (c.water) { chU = chU * sp.waterExch; }
  chU = chU / (1.0 + chU * airCap);
  var gE = chU;
  if (!c.water && qS >= qA) {
    let bare = 0.5 * (1.0 - cos(PI * min(1.0, soil / 0.75)));
    let light = max(0.02, c.sw / (c.sw + 150.0));
    let rc = 70.0 / (light * clamp(soil / 0.6, 0.02, 1.0));
    gE = chU * ((1.0 - c.veg) * bare + c.veg * sp.evapVeg / (1.0 + chU * rc));
  }
  gE = min(chU, gE * c.evap);
  let kH = c.rho * CP * c.exS * chU;
  let kE = c.rho * gE;
  let h0 = kH * (thS - thA);
  let e0 = kE * (qS - qA);
  let dH = kH / c.exS;
  let dE = kE * qS * LV / (RV * ts * ts);
  let up = EMISS * SIGMA * p4(ts);
  let rn0 = c.sw * (1.0 - c.albedo) + c.lwScale * (EMISS * c.lwClear - up);
  let dRn = -4.0 * c.lwScale * up / ts;
  let g0 = rn0 - h0 - LV * e0;
  let dG = dRn - dH - LV * dE;
  let dTs = dt * (c.ct * g0 - c.omega * (ts - t2)) / (1.0 + dt * (c.omega - c.ct * dG));
  out.ts = ts + dTs;
  out.h = h0 + dH * dTs;
  out.e = e0 + dE * dTs;
  return out;
}

fn mixColumn(i: i32, j: i32, ij: i32, fx: Flux, c: Col, dt: f32) -> f32 {
  let nxny = i32(sp.nx) * i32(sp.ny);
  let N = mixedOf(ij);
  // The layers are counted from the lowest open one.
  let low = ij + k0 * nxny;
  // Height over the ground of the middle of layer n is lev[k0 + n].w + lift.
  let lift = c.z1 - sp.lev[k0].w;
  if (N < 2) { return c.z1; }
  let wth = fx.h / (c.rho * CP) + 0.608 * warm[low].x * fx.e / c.rho;
  let ust3 = pow(fx.cdU * sqrt(c.wind2), 1.5);
  let thv1 = thv(ij, k0);
  var excess = 0.0;
  if (wth > 0.0) {
    excess = clamp(6.5 * wth / max(cbrt(ust3 + 0.6 * G / thv1 * wth * 1000.0), 0.1), 0.05, 2.0);
  }
  let thvP = thv1 + excess;
  var zi = lift + sp.lev[k0 + N - 1].w;
  var prev = thv1;
  for (var n = 1; n < N; n = n + 1) {
    let cur = thv(ij, k0 + n);
    if (cur > thvP) {
      zi = lift + mix(sp.lev[k0 + n - 1].w, sp.lev[k0 + n].w, clamp((thvP - prev) / max(1e-6, cur - prev), 0.0, 1.0));
      break;
    }
    prev = cur;
  }
  zi = max(zi, c.z1);
  let r = sp.dxMin / max(zi, 50.0);
  let r2 = r * r;
  let r23 = cbrt(r2);
  let share = clamp((r2 + 0.07 * r23) / (r2 + 0.142 * r23 + 0.071), 0.0, 1.0);
  let wst3 = max(0.0, G / thv1 * wth * zi);

  var a: array<f32, LEVELS>;
  var b: array<f32, LEVELS>;
  var cc: array<f32, LEVELS>;
  var x: array<vec2<f32>, LEVELS>;
  a[0] = 0.0;
  for (var n = 0; n < N; n = n + 1) {
    // Solve for the change from the lowest cell, so f32 keeps its digits.
    let k = k0 + n;
    x[n] = warm[low + n * nxny].xy - warm[low].xy;
    if (n == N - 1) { cc[n] = 0.0; break; }
    let zf = lift + sp.lev[k].w + 0.5 * sp.lev[k].x;
    let perGap = sp.lev[k + 1].z;
    var K = 0.0;
    if (zf < zi) {
      let ws = cbrt(ust3 + 8.0 * KAPPA * wst3 * (zf / zi));
      let q = 1.0 - zf / zi;
      K = KAPPA * ws * zf * q * q * share;
    }
    let du = (uC(i, j, k + 1) - uC(i, j, k)) * perGap;
    let dv = (vC(i, j, k + 1) - vC(i, j, k)) * perGap;
    let S2 = du * du + dv * dv;
    let N2 = G / thv1 * (thv(ij, k + 1) - thv(ij, k)) * perGap;
    let l = KAPPA * zf / (1.0 + KAPPA * zf / 100.0);
    var loc = 0.0;
    if (N2 < 0.0) {
      loc = l * l * sqrt(S2 - 16.0 * N2) * share;
    } else if (S2 > 0.0 && N2 < 0.25 * S2) {
      let q = 1.0 - N2 / (0.25 * S2);
      loc = l * l * sqrt(S2) * q * q;
    }
    K = min(1000.0, max(K, loc) * sp.mixAmt) + 0.1;
    ground[nxny * ${GROUND_STRIDE} + ij + n * nxny] = K;
    let m = 0.5 * (colThermo[k].z + colThermo[k + 1].z) * K * dt * perGap;
    cc[n] = m * sp.lev[k].y / colThermo[k].z;
    a[n + 1] = m * sp.lev[k + 1].y / colThermo[k + 1].z;
  }
  for (var n = 0; n < N; n = n + 1) {
    b[n] = 1.0 + a[n] + cc[n];
    if (n > 0) {
      let w = a[n] / b[n - 1];
      b[n] = b[n] - w * cc[n - 1];
      x[n] = x[n] + w * x[n - 1];
    }
  }
  let base = warm[low].xy;
  for (var n = N - 1; n >= 0; n = n - 1) {
    if (n < N - 1) { x[n] = x[n] + cc[n] * x[n + 1]; }
    x[n] = x[n] / b[n];
    let id = low + n * nxny;
    var ww = warm[id];
    ww.x = base.x + x[n].x;
    ww.y = max(0.0, base.y + x[n].y);
    warm[id] = ww;
  }
  return zi;
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = i32(gid.x);
  let j = i32(gid.y);
  let nx = i32(sp.nx);
  let ny = i32(sp.ny);
  let nz = i32(sp.nz);
  if (i >= nx || j >= ny) { return; }
  let ij = i + j * nx;
  let o = ij * ${GROUND_STRIDE};
  findSun(i, j);
  k0 = floorAt(ij);
  // Its lowest open cell.
  let low = ij + k0 * nx * ny;
  if (ground[o] < 1.0) {
    let paint = land[2 * ij + 1];
    let soil = paint.y;
    let c = fillColumn(i, j, ij, soil, cloudColumn(ij, 290.0, 0.0));
    let tAir = warm[low].x * c.exS;
    var ts = select(tAir, paint.x, c.water && paint.x > 0.0);
    let deep = select(tAir, ts, c.water);
    var h = 0.0;
    if (!c.water) {
      for (var n = 0; n < 20; n = n + 1) {
        let fx = energyStep(c, ts, tAir, soil, warm[low].x + c.off, warm[low].y, h, 500.0, 1800.0 * sp.pace, 0.0);
        ts = 0.5 * (ts + fx.ts);
        h = fx.h;
      }
    }
    ground[o] = ts;
    ground[o + 1] = deep;
    ground[o + 2] = soil;
    ground[o + 3] = rainAccum[ij];
    ground[o + 4] = h;
    ground[o + 5] = 500.0;
  }
  let subs = max(1, i32(ceil(sp.dt / 300.0)));
  let h = sp.dt / f32(subs);
  for (var q = 0; q < subs; q = q + 1) {
    let sky = cloudColumn(ij, ground[o], h);
    let rain = max(0.0, rainAccum[ij] - ground[o + 3]);
    ground[o + 3] = rainAccum[ij];
    let mass = colThermo[k0].z * sp.lev[k0].x;
    // Heat, evaporation and mixing over land all run on the sun's clock (stepSurfaceEnergy).
    let water = isWater(ij);
    let clock = h * select(sp.pace, 1.0, water);
    let parts = max(1, i32(ceil(clock / ${MAX_GROUND_STEP.toFixed(1)})));
    let span = clock / f32(parts);
    for (var part = 0; part < parts; part = part + 1) {
      let soil = ground[o + 2];
      let c = fillColumn(i, j, ij, soil, sky);
      let fx = energyStep(
        c, ground[o], ground[o + 1], soil, warm[low].x + c.off, warm[low].y,
        ground[o + 4], ground[o + 5], span, span * sp.lev[k0].y,
      );
      if (!c.water) {
        ground[o + 1] = ground[o + 1] + (ground[o] - ground[o + 1]) * span / 86400.0;
        ground[o + 2] = clamp(soil + (rain / f32(parts) - fx.e * span) / 40.0, 0.0, 1.0);
      }
      ground[o] = fx.ts;
      ground[o + 4] = fx.h;
      ground[o + 6] = fx.cdU * sp.drag;
      ground[o + 7] = LV * fx.e;
      var ww = warm[low];
      ww.x = ww.x + fx.h * span / (CP * mass * c.ex1);
      ww.y = max(0.0, ww.y + fx.e * span / mass);
      warm[low] = ww;
      ground[o + 5] = mixColumn(i, j, ij, fx, c, span);
    }
  }
  // Thermals: same kick and random value as stirThermals() on the CPU.
  let flux = ground[o + 4] / (colThermo[k0].z * CP);
  let zi = ground[o + 5];
  if (flux > 0.005 && zi > 100.0 && sp.dxMin <= ${THERMAL_MAX_DX}.0) {
    let wStar = pow(G / warm[low].x * flux * zi, 1.0 / 3.0);
    let kick = min(0.5, ${THERMAL_SPREAD} * flux / wStar * sqrt(min(1.0, sp.dt * wStar / zi)));
    var r = (u32(i + 1) * 73856093u) ^ (u32(j + 1) * 19349663u) ^ (u32(sp.tick + 1.0) * 83492791u);
    r = (r ^ (r >> 16u)) * 0x45d9f3bu;
    r = (r ^ (r >> 16u)) * 0x45d9f3bu;
    r = r ^ (r >> 16u);
    let d = kick * (f32(r & 0xffffu) / 32768.0 - 1.0);
    let bottom = sp.lev[k0].w - 0.5 * sp.lev[k0].x;
    for (var k = k0; k < nz; k = k + 1) {
      if (k > k0 && sp.lev[k].w - select(0.0, bottom, k0 > 0) > 0.5 * zi) { break; }
      let id = ij + k * nx * ny;
      warm[id] = warm[id] + vec4<f32>(d, 0.0, 0.0, 0.0);
    }
  }
  let rate = sp.clearRate * sp.dt;
  if (rate > 0.0) {
    for (var k = k0 + coolFrom(ij); k < nz; k = k + 1) {
      let id = ij + k * nx * ny;
      var ww = warm[id];
      if (ww.z + cold[id].x > 5e-5) { continue; }
      let d = colThermo[k].w - ww.x;
      let st = select(min(d, rate * 0.25), max(d, -rate), d < 0.0);
      ww.x = ww.x + clamp(st, -0.2, 0.2);
      warm[id] = ww;
    }
  }
}
`;

/** Drag at the ground, mixed upward by the eddies (mixWind on the CPU). */
export const surfaceDragWgsl = /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read> ground: array<f32>;
@group(1) @binding(3) var<storage, read> colThermo: array<vec4<f32>>;

${landWgsl(4)}
const LEVELS = ${PBL_MAX_LEVELS};
var<private> x: array<f32, LEVELS>;

fn cell(i: i32, j: i32) -> i32 {
  return near(i, i32(sp.nx)) + near(j, i32(sp.ny)) * i32(sp.nx);
}

/** The one of two columns whose ground is higher: the wind between them starts there. */
fn higher(a: i32, b: i32) -> i32 { return select(a, b, floorAt(b) > floorAt(a)); }

/** Eddy diffusivity n layers over the ground of column c. */
fn eddies(c: i32, n: i32) -> f32 {
  let nxny = i32(sp.nx) * i32(sp.ny);
  return select(0.0, ground[nxny * ${GROUND_STRIDE} + c + min(n, LEVELS - 1) * nxny], n < LEVELS);
}

/** Solves x, one column of wind faces between cells a and b from layer k0 up. */
fn mixColumn(N: i32, k0: i32, a: i32, b: i32, frame: f32) {
  let drag = 0.5 * (ground[a * ${GROUND_STRIDE} + 6] + ground[b * ${GROUND_STRIDE} + 6]) * sp.dt * sp.lev[k0].y;
  var diag: array<f32, LEVELS>;
  var up: array<f32, LEVELS>;
  var lo = 0.0;
  x[0] = x[0] - drag * frame;
  for (var n = 0; n < N; n = n + 1) {
    var c = 0.0;
    var next = 0.0;
    if (n < N - 1) {
      let k = k0 + n;
      let K = 0.5 * (eddies(a, k - floorAt(a)) + eddies(b, k - floorAt(b)));
      let m = 0.5 * (colThermo[k].z + colThermo[k + 1].z) * K * sp.dt * sp.lev[k + 1].z;
      c = m * sp.lev[k].y / colThermo[k].z;
      next = m * sp.lev[k + 1].y / colThermo[k + 1].z;
    }
    up[n] = c;
    diag[n] = 1.0 + lo + c + select(0.0, drag, n == 0);
    if (n > 0) {
      let w = lo / diag[n - 1];
      diag[n] = diag[n] - w * up[n - 1];
      x[n] = x[n] + w * x[n - 1];
    }
    lo = next;
  }
  for (var n = N - 1; n >= 0; n = n - 1) {
    if (n < N - 1) { x[n] = x[n] + up[n] * x[n + 1]; }
    x[n] = x[n] / diag[n];
  }
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = i32(gid.x);
  let j = i32(gid.y);
  let nx = i32(sp.nx);
  let ny = i32(sp.ny);
  if (i <= nx && j < ny) {
    let layer = (nx + 1) * ny;
    let top = higher(cell(i - 1, j), cell(i, j));
    let N = mixedOf(top);
    let id = i + (nx + 1) * j + layer * floorAt(top);
    for (var n = 0; n < N; n = n + 1) { x[n] = u[id + n * layer]; }
    mixColumn(N, floorAt(top), cell(i - 1, j), cell(i, j), sp.frameU);
    for (var n = 0; n < N; n = n + 1) { u[id + n * layer] = x[n]; }
  }
  if (i < nx && j <= ny) {
    let layer = nx * (ny + 1);
    let top = higher(cell(i, j - 1), cell(i, j));
    let N = mixedOf(top);
    let id = i + nx * j + layer * floorAt(top);
    for (var n = 0; n < N; n = n + 1) { x[n] = v[id + n * layer]; }
    mixColumn(N, floorAt(top), cell(i, j - 1), cell(i, j), sp.frameV);
    for (var n = 0; n < N; n = n + 1) { v[id + n * layer] = x[n]; }
  }
}
`;
