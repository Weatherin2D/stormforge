/**
 * Where the air in each cell came from, and how close it is to forming cloud.
 *
 * The grid cannot hold the thin layers and streaks that give a real storm its
 * sculpted look, but the wind that shapes them is on the grid. So the simulation
 * also carries, for every cell, how far its air has travelled and how high it
 * has been lifted. The picture draws its fine detail in the place the air came
 * from, and the simulated wind stretches, shears and winds it up.
 *
 * Distances grow without end, so two sets run half a period apart, each starting
 * afresh at the end of its period. The picture fades to whichever is mid-period.
 *
 * traceA: x, y, z travelled since its start (m), and total lift (m).
 * traceB: x, y, z travelled since its start (m), free.
 */

/** Storm seconds each set of distances runs before it starts afresh. */
export const TRACE_PERIOD = 480;
/** Longest stretch of storm time traced in one go, s. */
export const TRACE_MAX_DT = 12;
/**
 * Range of the packed distance from saturation, kg of water per kg of air: how
 * dry the lowest value is, and how much cloud water the highest stands for. Air
 * rising through a cloud base loses its deficit about 2.5 times as fast as it
 * then gains cloud water, so on this scale the value climbs evenly with height
 * and the base can be found between two levels of the grid.
 */
export const EDGE_DRY = 2e-3;
export const EDGE_WET = 8e-4;

export interface TraceStep {
  dt: number;
  /** These sets start afresh in this step. */
  resetA: boolean;
  resetB: boolean;
}

/** Split a stretch of storm time into trace steps, and find where a set starts afresh. */
export function traceSteps(time: number, elapsed: number): TraceStep[] {
  const n = Math.max(1, Math.ceil(elapsed / TRACE_MAX_DT));
  const dt = elapsed / n;
  const lap = (t: number, shift: number) => Math.floor((t + shift) / TRACE_PERIOD);
  const out: TraceStep[] = [];
  for (let s = 0; s < n; s++) {
    const from = time + s * dt;
    out.push({
      dt,
      resetA: lap(from, 0) !== lap(from + dt, 0),
      resetB: lap(from, TRACE_PERIOD / 2) !== lap(from + dt, TRACE_PERIOD / 2),
    });
  }
  return out;
}

/** Share of set A in the picture at a storm time: each set shows in the middle half of its period. */
export function traceShare(time: number): number {
  const f = (((time % TRACE_PERIOD) + TRACE_PERIOD) % TRACE_PERIOD) / TRACE_PERIOD;
  const step = (a: number, b: number) => {
    const x = Math.min(1, Math.max(0, (f - a) / (b - a)));
    return x * x * (3 - 2 * x);
  };
  return step(0.19, 0.31) * (1 - step(0.69, 0.81));
}

/** The same for a picture part-way between two packs. A set that started afresh between them cannot be shown. */
export function traceShareBetween(from: number, to: number, mix: number): number {
  const lap = (t: number, shift: number) => Math.floor((t + shift) / TRACE_PERIOD);
  const freshA = lap(from, 0) !== lap(to, 0);
  const freshB = lap(from, TRACE_PERIOD / 2) !== lap(to, TRACE_PERIOD / 2);
  if (freshA !== freshB) return freshA ? 0 : 1;
  return traceShare(from + (to - from) * mix);
}

/** Cells per packed trace cell along x and y: the distances are smooth, fine grids need only every second one. */
export function traceStride(nx: number, ny: number): number {
  return Math.min(nx, ny) >= 96 ? 2 : 1;
}

import { detailAtWgsl } from "./clearAir";
import { LEVEL_ROWS } from "./levelsWgsl";
import { landWgsl } from "./terrain";

const traceParams = /* wgsl */ `
struct Trace {
  nx: f32, ny: f32, nz: f32, dt: f32,
  dx: f32, dy: f32, dz: f32, stride: f32,
  resetA: f32, resetB: f32, dry: f32, wet: f32,
  dnx: f32, dny: f32, dnz: f32, shareA: f32,
  // 1 when opposite sides of the map are joined.
  // Then: slices of the packed distances, 1 when all layers are equally thick, cells of clear air taken as one.
  wrap: f32, slices: f32, even: f32, block: f32,
  lev: array<vec4<f32>, ${LEVEL_ROWS}>,
  // What each slice of the picture shows, see sliceTable().
  rows: array<vec4<f32>, ${LEVEL_ROWS}>,
};
@group(0) @binding(0) var<uniform> par: Trace;

/** A cell of the grid for one that may lie past its edge: the far side when wrapped, else the edge cell. */
fn inGrid(c: vec3<i32>) -> vec3<i32> {
  let n = vec3<i32>(i32(par.nx), i32(par.ny), i32(par.nz));
  let none = vec3<i32>(0);
  let side = vec3<i32>(i32(par.wrap) * n.xy, 0);
  let q = c + select(none, side, c < none) - select(none, side, c >= n);
  return clamp(q, none, n - 1);
}
`;

/** Follow the air back over one step and add the way it came. */
export const airTraceWgsl = /* wgsl */ `
${traceParams}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> srcA: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read> srcB: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read_write> dstA: array<vec4<f32>>;
@group(1) @binding(6) var<storage, read_write> dstB: array<vec4<f32>>;
@group(1) @binding(7) var<storage, read> mask: array<f32>;
${detailAtWgsl}

fn windAt(c: vec3<i32>) -> vec3<f32> {
  let n = vec3<i32>(i32(par.nx), i32(par.ny), i32(par.nz));
  let q = inGrid(c);
  let iu = q.x + (n.x + 1) * (q.y + n.y * q.z);
  let iv = q.x + n.x * (q.y + (n.y + 1) * q.z);
  let iw = q.x + n.x * (q.y + n.y * q.z);
  return 0.5 * vec3<f32>(u[iu] + u[iu + 1], v[iv] + v[iv + n.x], w[iw] + w[iw + n.x * n.y]);
}

/** Wind at a place given in cells. */
fn wind(p: vec3<f32>) -> vec3<f32> {
  let b = floor(p);
  let f = p - b;
  let c = vec3<i32>(b);
  let x00 = mix(windAt(c), windAt(c + vec3<i32>(1, 0, 0)), f.x);
  let x10 = mix(windAt(c + vec3<i32>(0, 1, 0)), windAt(c + vec3<i32>(1, 1, 0)), f.x);
  let x01 = mix(windAt(c + vec3<i32>(0, 0, 1)), windAt(c + vec3<i32>(1, 0, 1)), f.x);
  let x11 = mix(windAt(c + vec3<i32>(0, 1, 1)), windAt(c + vec3<i32>(1, 1, 1)), f.x);
  return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);
}

/** Place in cells, some metres back from cell c. */
fn goBack(c: vec3<i32>, way: vec3<f32>) -> vec3<f32> {
  var to = vec3<f32>(c) - way / vec3<f32>(par.dx, par.dy, par.dz);
  if (par.even < 0.5) {
    // Between which two layers that height lies.
    let last = i32(par.nz) - 1;
    let z = clamp(par.lev[c.z].w - way.z, par.lev[0].w, par.lev[last].w);
    var lo = 0;
    var hi = last;
    for (var n = 0; n < 7; n = n + 1) {
      let mid = (lo + hi) / 2;
      let under = par.lev[mid].w <= z;
      lo = select(lo, mid, under);
      hi = select(mid, max(hi, mid + 1), under);
    }
    lo = min(lo, last - 1);
    to.z = f32(lo) + (z - par.lev[lo].w) * par.lev[lo + 1].z;
  }
  return to;
}

@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let c = vec3<i32>(id);
  let n = vec3<i32>(i32(par.nx), i32(par.ny), i32(par.nz));
  if (any(c >= n)) { return; }
  // In clear air, where nothing is drawn yet, straight back will do.
  var way = par.dt * windAt(c);
  if (par.block < 1.5 || detailAt(c.x, c.y, c.z) > 0.5) { way = par.dt * wind(goBack(c, 0.5 * way)); }
  let back = goBack(c, way);
  let top = vec3<f32>(n - 1);
  // On a wrapped map the way back runs on past the edge. No step is as long as a map.
  let room = vec3<f32>(par.wrap * vec2<f32>(par.nx, par.ny) * 0.5, 0.0);
  let q = clamp(back, -room, top + room);
  let b = vec3<i32>(floor(q));
  let f = q - vec3<f32>(b);
  var a4 = vec4<f32>(0.0);
  var b4 = vec4<f32>(0.0);
  for (var e = 0; e < 8; e = e + 1) {
    let o = vec3<i32>(e & 1, (e >> 1) & 1, e >> 2);
    let g = mix(1.0 - f, f, vec3<f32>(o));
    let s = inGrid(b + o);
    let at = s.x + n.x * (s.y + n.y * s.z);
    a4 = a4 + g.x * g.y * g.z * srcA[at];
    b4 = b4 + g.x * g.y * g.z * srcB[at];
  }
  // Air from outside the map comes in level, at the height it always had.
  let outside = par.wrap < 0.5 && (back.x < -0.5 || back.y < -0.5 || back.x > top.x + 0.5 || back.y > top.y + 0.5);
  a4.w = select(a4.w, 0.0, outside);
  // Mixing slowly makes lifted air part of the layer it now sits in.
  a4.w = a4.w * (1.0 - par.dt / 5400.0) + way.z;
  let a = select(a4.xyz + way, vec3<f32>(0.0), par.resetA > 0.5);
  let d = select(b4.xyz + way, vec3<f32>(0.0), par.resetB > 0.5);
  let cid = c.x + n.x * (c.y + n.y * c.z);
  dstA[cid] = vec4<f32>(a, a4.w);
  dstB[cid] = vec4<f32>(d, 0.0);
}
`;

/**
 * The distances as half floats, in the axes of the cloud volume: x east, y up,
 * z south. Set A, then set B. The last number is the lift in A, and in B how
 * far the shown pattern has been squeezed (log2), so that no detail is drawn
 * finer than the picture can hold.
 */
export const packTraceWgsl = /* wgsl */ `
${traceParams}
@group(1) @binding(0) var<storage, read> traceA: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> traceB: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> outAir: array<u32>;
${landWgsl(3)}
fn cellAt(c: vec3<i32>) -> i32 {
  let q = inGrid(c);
  return q.x + i32(par.nx) * (q.y + i32(par.ny) * q.z);
}

/** How much closer together the pattern lies here than where it started, log2. */
fn squeeze(c: vec3<i32>, useA: bool) -> f32 {
  var sum = 0.0;
  let k = clamp(c.z, 0, i32(par.nz) - 1);
  let twice = vec3<f32>(2.0 * par.dx, 2.0 * par.dy, 1.0 / par.lev[k].z + 1.0 / par.lev[k + 1].z);
  for (var a = 0; a < 3; a = a + 1) {
    var o = vec3<i32>(0);
    o[a] = 1;
    let hi = cellAt(c + o);
    let lo = cellAt(c - o);
    let d = select(traceB[hi].xyz - traceB[lo].xyz, traceA[hi].xyz - traceA[lo].xyz, useA);
    var g = -d / twice[a];
    g[a] = g[a] + 1.0;
    sum = sum + dot(g, g);
  }
  return 0.5 * log2(max(sum / 3.0, 1.0));
}

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let s = i32(par.stride);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let mx = nx / s;
  let my = ny / s;
  let rows = i32(par.slices);
  let total = mx * my * rows;
  let at = i32(id.x);
  if (at >= total) { return; }
  let i = at % mx;
  let row = (at / mx) % rows;
  let slice = select(par.rows[row], vec4<f32>(f32(row), 0.0, 0.0, 0.0), par.even > 0.5);
  let k = i32(slice.x);
  let over = nx * ny * (min(k + 1, nz - 1) - k);
  let j = my - 1 - at / (mx * rows);
  var a = vec4<f32>(0.0);
  var b = vec4<f32>(0.0);
  for (var q = 0; q < s; q = q + 1) {
    for (var p = 0; p < s; p = p + 1) {
      let ij = i * s + p + nx * (j * s + q);
      // Inside a hill the lowest open cell stands in.
      let c = ij + nx * ny * max(k, floorAt(ij));
      let above = select(c, ij + nx * ny * k + over, k >= floorAt(ij));
      a = a + mix(traceA[c], traceA[above], slice.y);
      b = b + mix(traceB[c], traceB[above], slice.y);
    }
  }
  a = a / f32(s * s);
  b = b / f32(s * s);
  let mid = vec3<i32>(i * s, j * s, k);
  let tight = max(select(0.0, squeeze(mid, true), par.shareA > 0.0), select(0.0, squeeze(mid, false), par.shareA < 1.0));
  outAir[at * 2] = pack2x16float(vec2<f32>(a.x, a.z));
  outAir[at * 2 + 1] = pack2x16float(vec2<f32>(-a.y, a.w));
  outAir[(total + at) * 2] = pack2x16float(vec2<f32>(b.x, b.z));
  outAir[(total + at) * 2 + 1] = pack2x16float(vec2<f32>(-b.y, tight));
}
`;

/**
 * R: how far the air is from forming cloud. 0.5 is exactly saturated, above it is
 *    cloud water and below it the water still missing, see EDGE_DRY and EDGE_WET.
 * G: how smoothly the air rises. 1 where it is lifted against its own weight, as
 *    under and around a mesocyclone; 0 where it boils up by itself.
 * B: rotation about the vertical, 0.5 is none, 1 is 0.04 per second anticlockwise.
 * A: 0 where the air is cold and has stopped rising, so that cloud in it is left to the wind, as cirrus is; 1 elsewhere.
 */
export const packEdgeWgsl = /* wgsl */ `
${traceParams}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> colThermo: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read> u: array<f32>;
@group(1) @binding(4) var<storage, read> v: array<f32>;
@group(1) @binding(5) var<storage, read> w: array<f32>;
@group(1) @binding(6) var<storage, read_write> outEdge: array<u32>;
${landWgsl(7)}
fn edgeOf(i: i32, j: i32, layer: i32) -> vec4<f32> {
  let nx = i32(par.nx);
  // Inside a hill the lowest open cell stands in.
  let k = max(layer, floorAt(i + nx * j));
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let c = i + nx * (j + ny * k);
  let a = warm[c];
  let ice = cold[c];
  let th = colThermo[k];
  let T = a.x * th.y;
  let Tc = T - 273.15;
  let e = 611.2 * exp(17.67 * Tc / (Tc + 243.5));
  let qs = 0.622 * e / max(1.0, th.x - e);
  let excess = select(min(a.y - qs, 0.0) / par.dry, a.z / par.wet, a.z > 1e-7);
  let up = 0.5 * (w[c] + w[c + nx * ny]);
  let load = a.z + a.w + ice.x + ice.y + ice.z + ice.w;
  let env = colThermo[k + nz];
  let buoy = 9.81 * ((a.x - th.w) / th.w + 0.61 * (a.y - env.x) - load);
  // Warm, freely rising air boils. Falling air and rain-filled air break up too.
  let smooth_ = (1.0 - smoothstep(0.004, 0.05, buoy)) * smoothstep(-1.5, 0.5, up) * (1.0 - smoothstep(0.0005, 0.003, a.w));
  // A storm warms the air its anvil spreads into a little, so some warmth is allowed. A top that shoots past its level is
  // heavy but still rises fast, and stays a puff.
  let idle = (1.0 - smoothstep(-20.0, -6.0, Tc)) * (1.0 - smoothstep(0.05, 0.14, buoy)) * (1.0 - smoothstep(1.2, 4.5, up));
  let low = inGrid(vec3<i32>(i - 1, j - 1, k));
  let high = inGrid(vec3<i32>(i + 1, j + 1, k));
  let il = low.x;
  let ir = high.x;
  let jl = low.y;
  let jr = high.y;
  // Two cells apart, or one against an edge that is not joined to the other side.
  let apart = 2.0 - (1.0 - par.wrap) * vec2<f32>(f32(i == 0 || i == nx - 1), f32(j == 0 || j == ny - 1));
  let dv = v[ir + nx * (j + (ny + 1) * k)] - v[il + nx * (j + (ny + 1) * k)];
  let du = u[i + (nx + 1) * (jr + ny * k)] - u[i + (nx + 1) * (jl + ny * k)];
  let spin = dv / (apart.x * par.dx) - du / (apart.y * par.dy);
  return clamp(vec4<f32>(0.5 + 0.5 * excess, smooth_, 0.5 + spin * 12.5, 1.0 - idle), vec4<f32>(0.0), vec4<f32>(1.0));
}

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let mx = i32(par.dnx);
  let my = i32(par.dny);
  let mz = i32(par.dnz);
  let at = i32(id.x);
  if (at >= mx * my * mz) { return; }
  let i = min(nx - 1, (at % mx) * max(1, nx / mx));
  let slice = par.rows[(at / mx) % mz];
  let k = i32(slice.x);
  let j = min(ny - 1, (my - 1 - at / (mx * mz)) * max(1, ny / my));
  var e = edgeOf(i, j, k);
  if (slice.y > 0.0) { e = mix(e, edgeOf(i, j, min(k + 1, nz - 1)), slice.y); }
  let q = vec4<u32>(e * 255.0 + 0.5);
  outEdge[at] = q.x | (q.y << 8u) | (q.z << 16u) | (q.w << 24u);
}
`;
