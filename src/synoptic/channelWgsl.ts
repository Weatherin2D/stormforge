/**
 * The step of ChannelModel for the graphics card: the same equations in the same order.
 * Change both together and run smoke-webgpu-channel.
 *
 * All numbers live in one buffer `s`; `layout` says where each field begins. On large grids a pass is done in
 * tiles, some layers or rows at a time (`part`), so that the picture on the screen never waits long for the card.
 */
import { CP, G, LV, RD } from "../sim/thermo";
import { ANVIL, DRIZZLE_FROM, EDGES, MOST_WIND, NZ, PT, RAIN_FROM, RAIN_OUT, RING, ringSize, SHADE, SHADE_FROM, wallRows } from "./ChannelModel";

/** Where each field begins in the buffer, in numbers of four bytes. */
export function layout(nx: number, ny: number, nested = false) {
  const n = nx * ny;
  const cells = n * NZ;
  const faces = nx * (ny + 1) * NZ;
  let end = 0;
  const at = (size: number) => {
    const from = end;
    end += size;
    return from;
  };
  const row = () => at(ny + 1);
  // The step never needs these at the same time.
  const shared = { th1: 0, q1: 0 };
  return {
    // What comes back to the processor, in one piece.
    mu: at(n), th: at(cells), q: at(cells), cloud: at(cells), fall: at(cells),
    u: at(cells), v: at(faces), rainSum: at(n), rainRate: at(n), airEnd: end,
    ts: at(n), wet: at(n), land: at(n), stormShare: at(n), stormRain: at(n),
    thClim: at(ny * NZ), uClim: at(ny * NZ),
    dx: row(), cosC: row(), cosF: row(), tanC: row(), tanF: row(), fC: row(), fF: row(),
    day1c: row(), day1s: row(), day2c: row(), day2s: row(),
    dMu: at(n), drag: at(n), mfx: at(cells), mfy: at(faces), sd: at(n * (NZ + 1)),
    th1: (shared.th1 = at(cells)), q1: (shared.q1 = at(cells)), cloud1: at(cells), phi: shared.th1, pi: shared.q1,
    gU: at(3 * cells), gV: at(3 * faces),
    // Air of the model around a window along its edges, at two moments.
    ring: at(nested ? 2 * (1 + 5 * NZ) * ringSize(nx, ny) : 0),
    size: end,
  };
}

/** Numbers that change from step to step, 16 of them. */
export const STEP_FLOATS = 16;

/** Passes of one step, in order, with the cells each goes over. `physics` ones run every third step. */
export const PASSES: { name: string; over: "cells" | "columns"; physics?: boolean; nested?: boolean }[] = [
  { name: "massFlow", over: "cells" },
  { name: "massColumn", over: "columns" },
  { name: "windChange", over: "cells" },
  { name: "carry", over: "cells" },
  { name: "carried", over: "cells" },
  { name: "massStep", over: "columns" },
  { name: "pressure", over: "columns" },
  { name: "push", over: "cells" },
  { name: "divergence", over: "cells" },
  { name: "calm", over: "cells" },
  { name: "physics", over: "columns", physics: true },
  { name: "friction", over: "columns", physics: true },
  { name: "border", over: "cells", nested: true },
];

/** Passes that make the fields of the map, in the room of `cloud1`. */
export const MAP_PASSES = ["pressure", "mapFields"];
export const MAP_KEYS = ["mslp", "t2", "t850", "z500", "rain", "cloud", "u10", "v10", "u250", "v250", "cape"] as const;

const f = (x: number) => (Number.isInteger(x) ? `${x}.0` : String(x));
const list = (a: number[]) => `array<f32, ${a.length}>(${a.map((x) => f(Math.fround(x))).join(", ")})`;

export function channelWgsl(nx: number, ny: number, dy: number, dLon: number, nested: boolean): string {
  const o = layout(nx, ny, nested);
  const names = Object.entries(o).map(([k, v]) => `const O_${k}: i32 = ${v};`).join("\n");
  const sig = Array.from({ length: NZ }, (_, k) => (EDGES[k] + EDGES[k + 1]) / 2);
  const dSig = Array.from({ length: NZ }, (_, k) => EDGES[k] - EDGES[k + 1]);
  return /* wgsl */ `
struct Step {
  dt: f32, meanMu: f32, a: f32, b: f32,
  c: f32, g0: f32, g1: f32, g2: f32,
  bounded: f32, dtPhys: f32, damp: f32, rough: f32,
  convection: f32, storms: f32, turn: f32, extra: f32,
}
struct Part { j: i32, k: i32, pad0: i32, pad1: i32 }
@group(0) @binding(0) var<storage, read_write> s: array<f32>;
@group(0) @binding(1) var<uniform> par: Step;
@group(0) @binding(2) var<uniform> part: Part;

const NX: i32 = ${nx};
const NY: i32 = ${ny};
const NZ: i32 = ${NZ};
const N: i32 = ${nx * ny};
const NV: i32 = ${nx * (ny + 1)};
const CELLS: i32 = ${nx * ny * NZ};
const FACES: i32 = ${nx * (ny + 1) * NZ};
const DY: f32 = ${f(dy)};
const PT: f32 = ${f(PT)};
const CP: f32 = ${f(CP)};
const LV: f32 = ${f(LV)};
const RD: f32 = ${f(RD)};
const G: f32 = ${f(G)};
const KAPPA: f32 = ${RD / CP};
${names}
var<private> SIG: array<f32, ${NZ}> = ${list(sig)};
var<private> DSIG: array<f32, ${NZ}> = ${list(dSig)};
var<private> EDGE: array<f32, ${NZ + 1}> = ${list(EDGES)};

fn east(i: i32) -> i32 { return select(i + 1, 0, i + 1 >= NX); }
fn west(i: i32) -> i32 { return select(i - 1, NX - 1, i == 0); }
fn exner(p: f32) -> f32 { return pow(p * 1e-5, KAPPA); }
fn qSat(t: f32, p: f32) -> f32 {
  let tc = clamp(t, 180.0, 360.0) - 273.15;
  let e = min(611.2 * exp(17.67 * tc / (tc + 243.5)), 0.3 * p);
  return 0.622 * e / (p - e);
}

/** Air through the west and the south side of each cell. */
@compute @workgroup_size(16, 8, 1)
fn massFlow(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX;
  let m = s[O_mu + c];
  s[O_mfx + c + k * N] = 0.5 * (m + s[O_mu + west(i) + j * NX]) * s[O_u + c + k * N];
  let south = s[O_mu + max(c - NX, 0)];
  s[O_mfy + c + k * NV] = select(0.0, 0.5 * (m + south) * s[O_v + c + k * NV] * s[O_cosF + j], j > 0);
}

/** What that leaves to pass up and down. The row of faces at the far wall stays 0. */
@compute @workgroup_size(16, 8, 1)
fn massColumn(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j;
  if (i >= NX || j >= NY) { return; }
  let c = i + j * NX;
  let e = east(i) + j * NX;
  let rx = 1.0 / s[O_dx + j];
  let ry = 1.0 / (DY * s[O_cosC + j]);
  var down: array<f32, ${NZ}>;
  var sum = 0.0;
  for (var k = NZ - 1; k >= 0; k = k - 1) {
    let kv = k * NV;
    sum = sum + DSIG[k] * (rx * (s[O_mfx + e + k * N] - s[O_mfx + c + k * N]) + ry * (s[O_mfy + c + NX + kv] - s[O_mfy + c + kv]));
    down[k] = -sum;
  }
  s[O_dMu + c] = -sum;
  s[O_sd + c] = 0.0;
  for (var k = 1; k < NZ; k = k + 1) { s[O_sd + c + k * N] = down[k] + EDGE[k] * sum; }
  s[O_sd + c + NZ * N] = 0.0;
}

fn upwind(w: f32, a0: f32, a1: f32, a2: f32, a3: f32, a4: f32) -> f32 {
  return w * select(-2.0 * a1 - 3.0 * a2 + 6.0 * a3 - a4, 2.0 * a3 + 3.0 * a2 - 6.0 * a1 + a0, w >= 0.0);
}

/** Carrying of the wind by itself, and the turning of the Earth. */
@compute @workgroup_size(16, 8, 1)
fn windChange(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX;
  let w = west(i); let w2 = west(w); let e = east(i); let e2 = east(e);
  let r = O_u + j * NX + k * N;
  let vr = O_v + j * NX + k * NV;
  let sr = O_sd + j * NX + k * N;
  let rs = 0.5 / DSIG[k];
  let up = select(0.0, 1.0, k < NZ - 1);
  let down = select(0.0, 1.0, k > 0);
  let sixth = 1.0 / 6.0;
  let uc = s[r + i];
  let vc = 0.25 * (s[vr + i] + s[vr + w] + s[vr + NX + i] + s[vr + NX + w]);
  let s1 = select(0, -NX, j > 0);
  let s2 = select(s1, -2 * NX, j > 1);
  let n1 = select(0, NX, j < NY - 1);
  let n2 = select(n1, 2 * NX, j < NY - 2);
  var du = (s[O_fC + j] + uc * s[O_tanC + j]) * vc
    - upwind(uc, s[r + w2], s[r + w], uc, s[r + e], s[r + e2]) * sixth / s[O_dx + j]
    - upwind(vc, s[r + i + s2], s[r + i + s1], uc, s[r + i + n1], s[r + i + n2]) * sixth / DY;
  let rm = rs / (s[O_mu + c] + s[O_mu + w + j * NX]);
  du = du + down * rm * (s[sr + i] + s[sr + w]) * (s[max(r + i - N, O_u)] - uc);
  du = du + up * rm * (s[sr + i + N] + s[sr + w + N]) * (uc - s[r + i + N]);
  s[O_gU + i32(par.g0) * CELLS + c + k * N] = du;

  let js = max(j, 1);
  let q = O_u + js * NX + k * N;
  let qv = O_v + js * NX + k * NV;
  let vv = s[qv + i];
  let uv = 0.25 * (s[q + i] + s[q + e] + s[q + i - NX] + s[q + e - NX]);
  let vS = select(0, -NX, js > 1);
  let vS2 = select(vS, -2 * NX, js > 2);
  let vN2 = select(NX, 2 * NX, js < NY - 1);
  var dv = -(s[O_fF + js] + uv * s[O_tanF + js]) * uv
    - upwind(uv, s[qv + w2], s[qv + w], vv, s[qv + e], s[qv + e2]) * sixth / (0.5 * (s[O_dx + js] + s[O_dx + js - 1]))
    - upwind(vv, s[qv + i + vS2], s[qv + i + vS], vv, s[qv + i + NX], s[qv + i + vN2]) * sixth / DY;
  let cs = i + js * NX;
  let sq = O_sd + cs + k * N;
  let rn = rs / (s[O_mu + cs] + s[O_mu + cs - NX]);
  dv = dv + down * rn * (s[sq] + s[sq - NX]) * (s[max(qv + i - NV, O_v)] - vv);
  dv = dv + up * rn * (s[sq + N] + s[sq + N - NX]) * (vv - s[qv + i + NV]);
  s[O_gV + i32(par.g0) * FACES + c + k * NV] = select(0.0, dv, j > 0);
}

/** Flux through one side: a1 | a2 lie on either side of it. Third order in space and time. */
fn side(m: f32, cr: f32, a0: f32, a1: f32, a2: f32, a3: f32) -> f32 {
  let d0 = (2.0 - cr) * (1.0 - cr) / 6.0;
  let d1 = (1.0 - cr * cr) / 6.0;
  return m * select(a2 + d0 * (a1 - a2) + d1 * (a2 - a3), a1 + d0 * (a2 - a1) + d1 * (a1 - a0), m >= 0.0);
}
fn faceX(a: i32, i: i32, j: i32, k: i32) -> f32 {
  let r = j * NX + k * N;
  let m = s[O_mfx + r + i];
  let w = west(i);
  return side(m, abs(m) * par.dt / (s[O_dx + j] * par.meanMu), s[a + r + west(w)], s[a + r + w], s[a + r + i], s[a + r + east(i)]);
}
fn faceY(a: i32, i: i32, j: i32, k: i32) -> f32 {
  let jj = clamp(j, 1, NY - 1);
  let m = select(0.0, s[O_mfy + i + j * NX + k * NV], j > 0 && j < NY);
  let c = a + i + k * N;
  return side(m, abs(m) * par.dt / (DY * s[O_cosF + jj] * par.meanMu),
    s[c + max(jj - 2, 0) * NX], s[c + (jj - 1) * NX], s[c + jj * NX], s[c + min(jj + 1, NY - 1) * NX]);
}
/** Flux down through the lower edge of layer k. */
fn faceZ(a: i32, c: i32, k: i32, lean: bool) -> f32 {
  let kk = clamp(k, 1, NZ - 1);
  let m = select(0.0, s[O_sd + c + kk * N], k > 0 && k < NZ);
  let x = s[a + c + kk * N];
  let y = s[a + c + (kk - 1) * N];
  let cr = clamp(m * 2.0 * par.dt / ((DSIG[kk] + DSIG[kk - 1]) * s[O_mu + c]), -1.0, 1.0);
  let share = select(cr, select(-0.35 + 0.65 * cr, 0.35 + 0.65 * cr, m > 0.0), lean);
  return 0.5 * m * (x + y + share * (x - y));
}
fn moved(a: i32, i: i32, j: i32, k: i32, lean: bool) -> f32 {
  let c = i + j * NX;
  let d = -(faceX(a, east(i), j, k) - faceX(a, i, j, k)) / s[O_dx + j]
    - (faceY(a, i, j + 1, k) - faceY(a, i, j, k)) / (DY * s[O_cosC + j])
    + (faceZ(a, c, k + 1, lean) - faceZ(a, c, k, lean)) / DSIG[k];
  let m = s[O_mu + c];
  let old = s[a + c + k * N];
  // Written as a change, which keeps more digits.
  return old + par.dt * (d - old * s[O_dMu + c]) / (m + par.dt * s[O_dMu + c]);
}

@compute @workgroup_size(16, 8, 1)
fn carry(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX + k * N;
  s[O_th1 + c] = moved(O_th, i, j, k, false);
  let q = moved(O_q, i, j, k, true);
  let w = moved(O_cloud, i, j, k, true);
  s[O_q1 + c] = select(0.0, q, q >= 1e-9);
  s[O_cloud1 + c] = select(0.0, w, w >= 1e-9);
}

@compute @workgroup_size(16, 8, 1)
fn carried(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX + k * N;
  s[O_th + c] = s[O_th1 + c];
  s[O_q + c] = s[O_q1 + c];
  s[O_cloud + c] = s[O_cloud1 + c];
}

@compute @workgroup_size(16, 8, 1)
fn massStep(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j;
  if (i >= NX || j >= NY) { return; }
  let c = i + j * NX;
  s[O_mu + c] = s[O_mu + c] + par.dt * s[O_dMu + c];
}

/** Exner function and height of every layer. */
@compute @workgroup_size(16, 8, 1)
fn pressure(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j;
  if (i >= NX || j >= NY) { return; }
  let c = i + j * NX;
  let m = s[O_mu + c];
  var below = exner(PT + m);
  var h = 0.0;
  for (var k = 0; k < NZ; k = k + 1) {
    let at = c + k * N;
    let mid = exner(PT + SIG[k] * m);
    let above = exner(PT + EDGE[k + 1] * m);
    let thv = CP * s[O_th + at] * (1.0 + 0.608 * s[O_q + at]);
    h = h + thv * (below - mid);
    s[O_phi + at] = h;
    s[O_pi + at] = mid;
    h = h + thv * (mid - above);
    below = above;
  }
}

fn warmth(c: i32) -> f32 { return s[O_th + c] * (1.0 + 0.608 * s[O_q + c]); }
fn slope(c: i32, w: i32) -> f32 {
  return s[O_phi + c] - s[O_phi + w] + 0.5 * CP * (warmth(c) + warmth(w)) * (s[O_pi + c] - s[O_pi + w]);
}
fn bound(x: f32) -> f32 { return select(x, clamp(x, -${f(MOST_WIND)}, ${f(MOST_WIND)}), par.bounded > 0.5); }

/** The wind answers to the pressure, and to what windChange found in this step and the two before. */
@compute @workgroup_size(16, 8, 1)
fn push(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX + k * N;
  let g = vec3<i32>(i32(par.g0), i32(par.g1), i32(par.g2));
  let gu = O_gU + c;
  let du = -slope(c, west(i) + j * NX + k * N) / s[O_dx + j]
    + par.a * s[gu + g.x * CELLS] + par.b * s[gu + g.y * CELLS] + par.c * s[gu + g.z * CELLS];
  s[O_u + c] = bound(s[O_u + c] + par.dt * du);
  let at = i + j * NX + k * NV;
  let gv = O_gV + at;
  let dv = -slope(c, c - select(0, NX, j > 0)) / DY
    + par.a * s[gv + g.x * FACES] + par.b * s[gv + g.y * FACES] + par.c * s[gv + g.z * FACES];
  s[O_v + at] = select(0.0, bound(s[O_v + at] + par.dt * dv), j > 0);
}

@compute @workgroup_size(16, 8, 1)
fn divergence(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let r = O_u + j * NX + k * N;
  let v = O_v + i + j * NX + k * NV;
  s[O_phi + i + j * NX + k * N] = (s[r + east(i)] - s[r + i]) / s[O_dx + j]
    + (s[v + NX] * s[O_cosF + j + 1] - s[v] * s[O_cosF + j]) / (DY * s[O_cosC + j]);
}

/** Damps gravity waves, more so near the top. */
@compute @workgroup_size(16, 8, 1)
fn calm(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let c = i + j * NX + k * N;
  let dx = s[O_dx + j];
  let nu = 0.02 * select(1.0, 3.0, k >= NZ - 2) * min(dx, DY) * min(dx, DY);
  let d = s[O_phi + c];
  s[O_u + c] = s[O_u + c] + nu / dx * (d - s[O_phi + west(i) + j * NX + k * N]);
  let at = O_v + i + j * NX + k * NV;
  s[at] = s[at] + select(0.0, nu / DY * (d - s[O_phi + c - select(0, NX, j > 0)]), j > 0);
}

var<private> T: array<f32, ${NZ}>;
var<private> Q: array<f32, ${NZ}>;
var<private> C: array<f32, ${NZ}>;
var<private> P: array<f32, ${NZ}>;
var<private> E: array<f32, ${NZ}>;
var<private> M: array<f32, ${NZ}>;
var<private> R: array<f32, ${NZ}>;
var<private> liftTop: i32;

/** Lift air from layer start; see ChannelModel.lift. Leaves its temperature on the way up in R. */
fn lift(start: i32) -> vec2<f32> {
  var t = T[start] * E[start];
  var qp = Q[start];
  var j = 0.0; var cin = 0.0; var best = 0.0; var dip = 0.0;
  var top = start;
  R[start] = t;
  for (var k = start + 1; k < NZ - 1; k = k + 1) {
    t = t * E[k] / E[k - 1];
    var wet = true;
    for (var r = 0; r < 2; r = r + 1) {
      let qs = qSat(t, P[k]);
      wet = wet && (qp > qs || r > 0);
      let out = select(0.0, (qp - qs) / (1.0 + LV * LV / (CP * 461.5) * (qs / (t * t))), wet);
      qp = qp - out;
      t = t + LV / CP * out;
    }
    R[k] = t;
    let gain = RD * (t * (1.0 + 0.608 * qp) - T[k] * E[k] * (1.0 + 0.608 * Q[k])) * log(P[k - 1] / P[k]);
    j = j + gain;
    dip = min(dip, j);
    if (j - dip > best) { best = j - dip; cin = -dip; top = k; }
    if (gain < 0.0 && best > 0.0 && j - dip < best * 0.6) { break; }
  }
  liftTop = top;
  return vec2<f32>(best, cin);
}

/** Showers and thunderstorms; see ChannelModel.convect. Returns the rain, mm. */
fn convect(part_: f32) -> f32 {
  let start = select(0, 1, T[1] * (1.0 + 0.61 * Q[1]) > T[0] * (1.0 + 0.61 * Q[0]) + 1.0);
  let up = lift(start);
  let best = up.x; let cin = up.y;
  let top = liftTop;
  let share = part_ * (1.0 - exp(-par.dtPhys * par.convection / 10800.0));
  var dq = 0.0; var dh = 0.0; var mass = 0.0;
  var aim: array<f32, ${NZ}>;
  for (var k = start; k <= top; k = k + 1) {
    aim[k] = min(0.78 * qSat(R[k], P[k]), 1.0);
    dq = dq + (Q[k] - aim[k]) * M[k];
    dh = dh + (R[k] - T[k] * E[k]) * M[k];
    mass = mass + M[k];
  }
  let on = select(0.0, 1.0, best >= 150.0 && cin <= 60.0 && dq > 0.0);
  let fix = (LV / CP * dq - dh) / max(mass, 1.0);
  let rate = on * share * min(1.0, 6.0 / max(6.0, abs(fix)));
  for (var k = start; k <= top; k = k + 1) {
    let now = T[k] * E[k];
    T[k] = (now + rate * (R[k] + fix - now)) / E[k];
    Q[k] = Q[k] + rate * (aim[k] - Q[k]);
  }
  return rate * dq;
}

/** What the storms of the simulation inside did; see ChannelModel.stormHeat. */
fn stormHeat(mm: f32) -> f32 {
  var have = 0.0;
  for (var k = 0; k < 6; k = k + 1) { have = have + Q[k] * M[k]; }
  let wet = max(0.0, min(mm, 0.15 * have));
  var weight = 0.0;
  for (var k = 2; k < 9; k = k + 1) { weight = weight + sin(3.14159265 * f32(k - 1) / 8.0) * M[k]; }
  for (var k = 0; k < 6; k = k + 1) { Q[k] = Q[k] * (1.0 - wet / max(have, 1e-9)); }
  for (var k = 2; k < 9; k = k + 1) { T[k] = T[k] + LV / CP * wet * sin(3.14159265 * f32(k - 1) / 8.0) / (weight * E[k]); }
  return wet;
}

/** Ground, mixing, rain, thunderstorms and radiation, column by column. */
@compute @workgroup_size(16, 8, 1)
fn physics(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j;
  if (i >= NX || j >= NY) { return; }
  let c = i + j * NX;
  let dt = par.dtPhys;
  let m = s[O_mu + c];
  var sheets = 0.0;
  for (var k = 0; k < NZ; k = k + 1) {
    P[k] = PT + SIG[k] * m;
    E[k] = exner(P[k]);
    T[k] = s[O_th + c + k * N];
    Q[k] = s[O_q + c + k * N];
    C[k] = s[O_cloud + c + k * N];
    M[k] = DSIG[k] * m / G;
    sheets = sheets + C[k] * M[k];
  }
  let land = s[O_land + c];
  let speed = length(vec2<f32>(0.5 * (s[O_u + c] + s[O_u + east(i) + j * NX]), 0.5 * (s[O_v + c] + s[O_v + c + NX])));
  let ps = PT + m;
  let h = par.turn + ${f((dLon * Math.PI) / 180)} * (f32(i) + 0.5);
  let swing = s[O_day1c + j] * cos(h) + s[O_day1s + j] * sin(h) + s[O_day2c + j] * cos(2.0 * h) + s[O_day2s + j] * sin(2.0 * h);
  let ts = s[O_ts + c] + land * swing * (1.0 - ${SHADE} * (1.0 - exp(-sheets / ${SHADE_FROM})));
  let thG = ts / exner(ps);
  let rho = P[0] / (RD * T[0] * E[0]);
  let ex = rho * (speed + 3.0) * (0.0012 + 0.0012 * land) * select(0.35, 1.0, thG > T[0]) * dt / M[0];
  let give = ex / (1.0 + ex);
  T[0] = T[0] + give * (thG - T[0]);
  Q[0] = Q[0] + min(1.0, s[O_wet + c] * par.damp) * give * max(0.0, 0.98 * qSat(ts, ps) - Q[0]);
  s[O_drag + c] = 1.0 / (1.0 + par.rough * rho * (speed + 1.0) * (0.0013 + 0.0032 * land) * dt / M[0]);
  for (var pass_ = 0; pass_ < 2; pass_ = pass_ + 1) {
    for (var k = 0; k < NZ - 1; k = k + 1) {
      let lift = T[k] * (1.0 + 0.608 * Q[k]) - T[k + 1] * (1.0 + 0.608 * Q[k + 1]);
      let rate = select(select(0.0, 0.5 * (dt / 7200.0) * min(2.0, speed / 8.0), k < 3), 1.0, lift > 0.0);
      let share = M[k] / (M[k] + M[k + 1]);
      let mT = T[k] * share + T[k + 1] * (1.0 - share);
      let mQ = Q[k] * share + Q[k + 1] * (1.0 - share);
      T[k] = T[k] + rate * (mT - T[k]);
      T[k + 1] = T[k + 1] + rate * (mT - T[k + 1]);
      Q[k] = Q[k] + rate * (mQ - Q[k]);
      Q[k + 1] = Q[k + 1] + rate * (mQ - Q[k + 1]);
    }
  }
  let inside = select(0.0, s[O_stormShare + c], par.storms > 0.5);
  var rain = convect(1.0 - inside);
  let up = max(1, liftTop - 1);
  C[up] = C[up] + ${ANVIL} * rain / M[up];
  rain = rain * (1.0 - ${ANVIL});
  var sheet = 0.0;
  for (var k = NZ - 1; k >= 0; k = k - 1) {
    let at = c + k * N;
    let t = T[k] * E[k];
    let qs = qSat(t, P[k]);
    let most = select(0.94, 0.98, k < 2) * qs;
    let gain = LV / CP * (qs * 4303.0 / ((t - 29.65) * (t - 29.65)));
    let over = (Q[k] - most) / (1.0 + most / qs * gain);
    let out = max(over, -C[k]);
    C[k] = C[k] + out;
    let thick = C[k] / select(${RAIN_FROM}, ${DRIZZLE_FROM}, k < 4);
    let drops = max(0.0, C[k]) * (1.0 - exp(-dt * ${RAIN_OUT} * (1.0 - exp(-thick * thick))));
    C[k] = C[k] - drops;
    sheet = sheet + drops * M[k];
    let dry = max(0.0, -over - max(0.0, -out));
    let lost = min(sheet / M[k] * min(1.0, 1.6 * DSIG[k] * dry / (0.2 * qs + 1e-9)), 0.5 * dry);
    sheet = sheet - lost * M[k];
    let heat = out - lost;
    Q[k] = Q[k] - heat;
    T[k] = T[k] + LV / CP * heat / E[k];
    s[O_fall + at] = sheet * RD * t / (dt * select(1.2, 5.0, t > 273.0) * P[k]);
  }
  rain = rain + stormHeat(select(0.0, max(0.0, s[O_stormRain + c] * dt / 3600.0 - inside * sheet), inside > 0.0)) + sheet;
  s[O_rainSum + c] = s[O_rainSum + c] + rain;
  let keep = exp(-dt / 7200.0);
  s[O_rainRate + c] = s[O_rainRate + c] * keep + rain * 3600.0 / dt * (1.0 - keep);
  let wetter = abs(par.damp - 1.0) * dt / 172800.0;
  for (var k = 0; k < NZ; k = k + 1) {
    let tau = select(16.0, 25.0, SIG[k] > 0.75) * 86400.0;
    s[O_th + c + k * N] = T[k] + dt / tau * (s[O_thClim + j + k * NY] - T[k]);
    let rh = min(0.92, 0.78 * par.damp * max(0.08, (SIG[k] - 0.15) / 0.85));
    let aim = rh * qSat(T[k] * E[k], P[k]);
    s[O_q + c + k * N] = Q[k] + select(0.0, wetter * (aim - Q[k]), (aim > Q[k]) == (par.damp > 1.0));
    s[O_cloud + c + k * N] = C[k];
  }
}

/** Friction of the ground, shared with the layers it stirs, and the walls. */
@compute @workgroup_size(16, 8, 1)
fn friction(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j;
  if (i >= NX || j >= NY) { return; }
  let c = i + j * NX;
  let dt = par.dtPhys;
  let edge = min(j, NY - 1 - j);
  let wall = select(0.0, dt / 21600.0 * (1.0 - f32(edge) / ${f(wallRows(ny))}), edge < ${nested ? 0 : wallRows(ny)});
  let on = select(0.0, 1.0, j > 0);
  let low = c - select(0, NX, j > 0);
  let u0 = O_u + c;
  let v0 = O_v + c;
  s[u0] = s[u0] * 0.5 * (s[O_drag + c] + s[O_drag + west(i) + j * NX]);
  s[v0] = on * s[v0] * 0.5 * (s[O_drag + c] + s[O_drag + low]);
  for (var k = 0; k < 3; k = k + 1) {
    let mixing = select(0.3, 0.12, k == 2) * min(1.0, dt / 1800.0);
    let share = DSIG[k] / (DSIG[k] + DSIG[k + 1]);
    let a = u0 + k * N;
    let b = v0 + k * NV;
    let mu = s[a] * share + s[a + N] * (1.0 - share);
    let mv = s[b] * share + s[b + NV] * (1.0 - share);
    s[a] = s[a] + mixing * (mu - s[a]);
    s[a + N] = s[a + N] + mixing * (mu - s[a + N]);
    s[b] = s[b] + mixing * (mv - s[b]);
    s[b + NV] = s[b + NV] + mixing * (mv - s[b + NV]);
  }
  for (var k = 0; k < NZ; k = k + 1) {
    let w = min(1.0, wall + select(0.0, dt / 129600.0, k == NZ - 1));
    s[u0 + k * N] = s[u0 + k * N] + w * (s[O_uClim + j + k * NY] - s[u0 + k * N]);
    s[v0 + k * NV] = s[v0 + k * NV] * (1.0 - w);
    s[O_th + c + k * N] = s[O_th + c + k * N] + wall * (s[O_thClim + j + k * NY] - s[O_th + c + k * N]);
  }
}

/** A window takes the air of the model around it along its edges; see ChannelModel.border. */
@compute @workgroup_size(16, 8, 1)
fn border(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y) + part.j; let k = i32(id.z) + part.k;
  if (i >= NX || j >= NY || k >= NZ) { return; }
  let d = min(min(i, NX - 1 - i), min(j, NY - 1 - j));
  if (d >= ${RING}) { return; }
  let w = select(0.5 * exp(-0.5 * f32(d - 3)), 1.0, d < 3);
  let side = ${2 * RING} * NX + select(${RING} * NY + i - NX + ${RING}, i, i < ${RING}) + j * ${RING};
  let r = O_ring + select(select(side, (j - NY + ${2 * RING}) * NX + i, j >= NY - ${RING}), j * NX + i, j < ${RING});
  let c = i + j * NX;
  let at = c + k * N;
  // The mass has one layer only; the others write into room that is free now.
  let m = select(O_cloud1 + at, O_mu + c, k == 0);
  s[m] = ringed(s[m], r, w);
  let q = r + (1 + k) * ${ringSize(nx, ny)};
  s[O_th + at] = ringed(s[O_th + at], q, w);
  s[O_q + at] = ringed(s[O_q + at], q + RINGS, w);
  s[O_cloud + at] = ringed(s[O_cloud + at], q + 2 * RINGS, w);
  s[O_u + at] = ringed(s[O_u + at], q + 3 * RINGS, w);
  s[O_v + c + k * NV] = ringed(s[O_v + c + k * NV], q + 4 * RINGS, w);
}
const RINGS: i32 = ${NZ * ringSize(nx, ny)};
fn ringed(x: f32, at: i32, w: f32) -> f32 {
  let was = s[at];
  return x + w * (was + par.extra * (s[at + 5 * RINGS + ${ringSize(nx, ny)}] - was) - x);
}

fn layerAt(p: f32) -> vec2<f32> {
  var k = 0;
  while (k < NZ - 2 && P[k + 1] > p) { k = k + 1; }
  return vec2<f32>(f32(k), clamp(log(P[k] / p) / log(P[k] / P[k + 1]), -0.5, 1.5));
}
fn uAt(c: i32, e: i32, k: i32) -> f32 { return 0.5 * (s[O_u + c + k * N] + s[O_u + e + k * N]); }
fn vAt(c: i32, k: i32) -> f32 { return 0.5 * (s[O_v + c + k * NV] + s[O_v + c + NX + k * NV]); }

/** Fields for the map, from one of every so many cells each way; see ChannelModel.maps. */
@compute @workgroup_size(16, 8, 1)
fn mapFields(@builtin(global_invocation_id) id: vec3<u32>) {
  let every = i32(par.extra);
  let mx = NX / every; let my = NY / every;
  let a = i32(id.x); let b = i32(id.y);
  if (a >= mx || b >= my) { return; }
  let i = a * every; let j = b * every;
  let c = i + j * NX;
  let e = east(i) + j * NX;
  let m = s[O_mu + c];
  let out = O_cloud1 + a + b * mx;
  let n = mx * my;
  var clear = 1.0;
  for (var k = 0; k < NZ; k = k + 1) {
    P[k] = PT + SIG[k] * m;
    E[k] = s[O_pi + c + k * N];
    T[k] = s[O_th + c + k * N];
    Q[k] = s[O_q + c + k * N];
    let rh = Q[k] / qSat(T[k] * E[k], P[k]);
    let sheet = 1.0 - exp(-s[O_cloud + c + k * N] * DSIG[k] * m / (G * 0.03));
    let part_ = clamp((rh - 0.76) / 0.2, 0.0, 1.0);
    let broken = select(0.0, 0.45 * part_ * part_, k > 0 && k < NZ - 2);
    clear = clear * (1.0 - max(sheet, broken));
  }
  s[out] = (PT + m) / 100.0;
  s[out + n] = T[0] * exner(PT + m) - 273.15;
  let low = layerAt(85000.0); let kl = i32(low.x);
  s[out + 2 * n] = T[kl] * E[kl] * (1.0 - low.y) + T[kl + 1] * E[kl + 1] * low.y - 273.15;
  let mid = layerAt(50000.0); let km = i32(mid.x);
  s[out + 3 * n] = (s[O_phi + c + km * N] * (1.0 - mid.y) + s[O_phi + c + (km + 1) * N] * mid.y) / G;
  s[out + 4 * n] = s[O_rainRate + c];
  s[out + 5 * n] = 1.0 - clear;
  s[out + 6 * n] = 0.8 * uAt(c, e, 0);
  s[out + 7 * n] = 0.8 * vAt(c, 0);
  let high = layerAt(25000.0); let kh = i32(high.x);
  s[out + 8 * n] = uAt(c, e, kh) * (1.0 - high.y) + uAt(c, e, kh + 1) * high.y;
  s[out + 9 * n] = vAt(c, kh) * (1.0 - high.y) + vAt(c, kh + 1) * high.y;
  s[out + 10 * n] = lift(0).x;
}
`;
}

/** Reads the air along the edges of a window from the model around it, whose layout is `o`. */
export function ringWgsl(nx: number, ny: number, outerNx: number, outerNy: number, outerNested: boolean, ratio: number): string {
  const to = layout(nx, ny, true);
  const o = layout(outerNx, outerNy, outerNested);
  const size = ringSize(nx, ny);
  return /* wgsl */ `
struct Place { i0: i32, j0: i32, slot: i32, pad: i32 }
@group(0) @binding(0) var<storage, read_write> s: array<f32>;
@group(0) @binding(1) var<storage, read> o: array<f32>;
@group(0) @binding(2) var<uniform> at: Place;
const NX: i32 = ${nx};
const NY: i32 = ${ny};
const ONX: i32 = ${outerNx};
const ONY: i32 = ${outerNy};
const SIZE: i32 = ${size};
const RINGS: i32 = ${NZ * size};

fn pick(base: i32, rows: i32, x: f32, y: f32) -> f32 {
  let yy = clamp(y, 0.0, f32(rows - 1));
  let j = min(rows - 2, i32(floor(yy)));
  let fy = yy - f32(j);
  let left = floor(x);
  let fx = x - left;
  var a = i32(left);
  a = select(a, a + ONX, a < 0);
  a = select(a, a - ONX, a >= ONX);
  let b = select(a + 1, 0, a + 1 >= ONX);
  let r = base + j * ONX;
  return mix(mix(o[r + a], o[r + b], fx), mix(o[r + ONX + a], o[r + ONX + b], fx), fy);
}

@compute @workgroup_size(16, 8, 1)
fn takeRing(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x); let j = i32(id.y); let k = i32(id.z);
  if (i >= NX || j >= NY || k >= ${NZ}) { return; }
  let d = min(min(i, NX - 1 - i), min(j, NY - 1 - j));
  if (d >= ${RING}) { return; }
  let side = ${2 * RING} * NX + select(${RING} * NY + i - NX + ${RING}, i, i < ${RING}) + j * ${RING};
  let r = ${to.ring} + at.slot * (SIZE + 5 * RINGS) + select(select(side, (j - NY + ${2 * RING}) * NX + i, j >= NY - ${RING}), j * NX + i, j < ${RING});
  let x = f32(at.i0) + f32(i) / ${f(ratio)};
  let y = f32(at.j0) + f32(j) / ${f(ratio)};
  let xc = x + ${f(0.5 / ratio - 0.5)};
  let yc = y + ${f(0.5 / ratio - 0.5)};
  let q = r + (1 + k) * SIZE;
  let b = k * ONX * ONY;
  if (k == 0) { s[r] = pick(${o.mu}, ONY, xc, yc); }
  s[q] = pick(${o.th} + b, ONY, xc, yc);
  s[q + RINGS] = pick(${o.q} + b, ONY, xc, yc);
  s[q + 2 * RINGS] = pick(${o.cloud} + b, ONY, xc, yc);
  s[q + 3 * RINGS] = pick(${o.u} + b, ONY, x, yc);
  s[q + 4 * RINGS] = pick(${o.v} + k * ONX * (ONY + 1), ONY + 1, xc, y);
}
`;
}
