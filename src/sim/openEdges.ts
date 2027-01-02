import { Grid3D } from "./Grid3D";
import { SimFields, ensureBalancedWind } from "./InitFromSounding";
import { edgeFaceWind } from "./boundarySoundings";
import { landWgsl } from "./terrain";

/**
 * Lateral edges for the wind normal to each side.
 *
 * On every side disturbances leave at a gravity-wave speed (Klemp and Wilhelmson
 * 1978), also against the wind, and the face is pulled back to the large-scale wind
 * slowly. So storms draw in as much of the moist air outside as they need, and waves and
 * cold outflow pass through. When the faces on the upwind side were held at the large-scale
 * wind, storms could only use up the air of the map itself, and outflow piled up
 * in a straight line along the edge. A pull within minutes still makes the wind change along the
 * whole edge once storms have changed it inside, which sets off waves in straight bands.
 *
 * When the large-scale wind itself changes, the faces change with it at once. The pressure passes
 * that on to the whole map, as a change of the pressure pattern does in nature.
 *
 * The flow is then adjusted so the map gains and loses equal mass, which the
 * pressure solver needs. Last, the wind along the edge is brought in with the air.
 */
export const EDGE_WAVE_SPEED = 30;
/** Slow pull of a face toward the large-scale wind (s). */
export const EDGE_RELAX = 7200;

/** The large-scale wind at every face in the last step of a run. */
const lastAims = new WeakMap<SimFields, Float32Array>();

/** Call it when the wind of a run is set anew or measured from a moving map. */
export function forgetEdgeAims(f: SimFields): void {
  lastAims.delete(f);
}

export function openEdges(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  openK?: Uint16Array | null,
): void {
  const { nx, ny, nz, dx, dy, lv } = grid;
  ensureBalancedWind(f);
  const pull = dt / (dt + EDGE_RELAX);
  let net = 0;
  let all = 0;
  const each = (fn: (a: Float32Array, face: number, inner: number, sign: number, k: number, aim: number, cr: number, area: number) => void) => {
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        const yn = j / Math.max(1, ny - 1);
        const row = j * nx;
        if (!openK || k >= openK[row]) {
          fn(f.u, grid.uIdx(0, j, k), grid.uIdx(1, j, k), -1, k, edgeFaceWind("west", yn, k).u, dt / dx, dy * lv.h[k]);
        }
        if (!openK || k >= openK[row + nx - 1]) {
          fn(f.u, grid.uIdx(nx, j, k), grid.uIdx(nx - 1, j, k), 1, k, edgeFaceWind("east", yn, k).u, dt / dx, dy * lv.h[k]);
        }
      }
      for (let i = 0; i < nx; i++) {
        const xn = i / Math.max(1, nx - 1);
        if (!openK || k >= openK[i]) {
          fn(f.v, grid.vIdx(i, 0, k), grid.vIdx(i, 1, k), -1, k, edgeFaceWind("south", xn, k).v, dt / dy, dx * lv.h[k]);
        }
        if (!openK || k >= openK[i + (ny - 1) * nx]) {
          fn(f.v, grid.vIdx(i, ny, k), grid.vIdx(i, ny - 1, k), 1, k, edgeFaceWind("north", xn, k).v, dt / dy, dx * lv.h[k]);
        }
      }
    }
  };
  const known = lastAims.get(f);
  const aims = known ?? new Float32Array(2 * nz * (nx + ny));
  lastAims.set(f, aims);
  let n = 0;
  each((a, face, inner, sign, k, aim, cr, area) => {
    const c = EDGE_WAVE_SPEED * cr;
    const x = (a[face] + c * a[inner]) / (1 + c) + (known ? aim - aims[n] : 0);
    aims[n++] = aim;
    a[face] = x + (aim - x) * pull;
    const m = f.rho0[k] * area;
    net += m * sign * a[face];
    all += m;
  });
  if (all <= 0) return;
  const fix = net / all;
  each((a, face, _inner, sign) => {
    a[face] -= sign * fix;
  });
  bringWindIn(grid, f, dt, openK);
}

/** Air that comes in brings its own wind along the edge, not that of the air already there. */
function bringWindIn(grid: Grid3D, f: SimFields, dt: number, openK?: Uint16Array | null): void {
  const { nx, ny, nz, dx, dy } = grid;
  for (let k = 0; k < nz; k++) {
    for (const [edge, i, face, sign] of [["west", 0, 0, 1], ["east", nx - 1, nx, -1]] as const) {
      for (let j = 1; j < ny; j++) {
        if (openK && k < openK[i + j * nx]) continue;
        const part = Math.min(1, (sign * f.u[grid.uIdx(face, j, k)] * dt) / dx);
        if (part <= 0) continue;
        const at = grid.vIdx(i, j, k);
        f.v[at] += (edgeFaceWind(edge, j / Math.max(1, ny - 1), k).v - f.v[at]) * part;
      }
    }
    for (const [edge, j, face, sign] of [["south", 0, 0, 1], ["north", ny - 1, ny, -1]] as const) {
      for (let i = 1; i < nx; i++) {
        if (openK && k < openK[i + j * nx]) continue;
        const part = Math.min(1, (sign * f.v[grid.vIdx(i, face, k)] * dt) / dy);
        if (part <= 0) continue;
        const at = grid.uIdx(i, j, k);
        f.u[at] += (edgeFaceWind(edge, i / Math.max(1, nx - 1), k).u - f.u[at]) * part;
      }
    }
  }
}

/** Thermals come in with the air below this height (m). */
const THERMAL_TOP = 2500;

/**
 * Air blown in carries thermals that formed upstream. They are copied from a
 * line a quarter of the way in, moved half a map along the edge so no pattern
 * repeats (recycling, Lund et al. 1998), and capped so storms are not copied.
 */
export function inflowThermals(
  grid: Grid3D,
  f: SimFields,
  swing: number,
  openK?: Uint16Array | null,
): void {
  if (!(swing > 0)) return;
  const { nx, ny, nz, lv } = grid;
  const top = Math.min(nz, Math.ceil(lv.faceOf(THERMAL_TOP)));
  const cap = (x: number, lim: number) => Math.max(-lim, Math.min(lim, x));
  for (let k = 0; k < top; k++) {
    for (const [onX, high] of [[true, false], [true, true], [false, false], [false, true]] as const) {
      const n = onX ? ny : nx;
      const across = onX ? nx : ny;
      const line = high ? across - 1 - (across >> 2) : across >> 2;
      const at = (a: number, b: number) => grid.idx(onX ? b : a, onX ? a : b, k);
      let mT = 0;
      let mQ = 0;
      for (let a = 1; a < n - 1; a++) {
        mT += f.theta[at(a, line)] / (n - 2);
        mQ += f.qv[at(a, line)] / (n - 2);
      }
      const edge = high ? across - 1 : 0;
      for (let a = 1; a < n - 1; a++) {
        const i = onX ? edge : a;
        const j = onX ? a : edge;
        if (openK && k < openK[i + j * nx]) continue;
        const speed = onX
          ? f.u[grid.uIdx(i, j, k)] + f.u[grid.uIdx(i + 1, j, k)]
          : f.v[grid.vIdx(i, j, k)] + f.v[grid.vIdx(i, j + 1, k)];
        if (high ? speed >= 0 : speed <= 0) continue;
        const from = at(1 + ((a - 1 + (n >> 1)) % (n - 2)), line);
        const id = at(a, edge);
        f.theta[id] += cap(f.theta[from] - mT, swing);
        f.qv[id] = Math.max(0, f.qv[id] + cap(f.qv[from] - mQ, swing * 0.002));
      }
    }
  }
}

/** Two passes: sum mass flux per edge column, then correct every open face. */
const edgeDecl = /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read> edgeUV: array<f32>;
@group(1) @binding(3) var<storage, read> rho0: array<f32>;
@group(1) @binding(4) var<storage, read_write> flux: array<vec2<f32>>;
${landWgsl(5)}
struct Face { at: i32, inner: i32, onU: bool, side: f32, aim: f32, cr: f32, area: f32, index: i32 }

/** Lowest open layer of the edge cell that face column c belongs to. */
fn floorOf(c: i32) -> i32 {
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let q = c - 2 * ny;
  let onU = nx * select(c, c - ny, c >= ny) + select(0, nx - 1, c >= ny);
  let onV = select(q, q - nx + nx * (ny - 1), q >= nx);
  return floorAt(select(onV, onU, c < 2 * ny));
}

fn face(c: i32, k: i32) -> Face {
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  var r: Face;
  if (c < 2 * ny) {
    let east = c >= ny;
    let j = select(c, c - ny, east);
    let row = nu * (j + ny * k);
    r.at = row + select(0, nx, east);
    r.inner = row + select(1, nx - 1, east);
    r.onU = true;
    r.side = select(-1.0, 1.0, east);
    r.index = select(0, ny * nz, east) + j + ny * k;
    r.aim = edgeUV[r.index];
    r.cr = par.dt * par.invDx;
    r.area = par.dy * par.lev[k].x;
  } else {
    let q = c - 2 * ny;
    let north = q >= nx;
    let i = select(q, q - nx, north);
    let base = i + nx * nv * k;
    r.at = base + select(0, nx * ny, north);
    r.inner = base + select(nx, nx * (ny - 1), north);
    r.onU = false;
    r.side = select(-1.0, 1.0, north);
    r.index = 2 * ny * nz + select(0, nx * nz, north) + i + nx * k;
    r.aim = edgeUV[r.index];
    r.cr = par.dt * par.invDy;
    r.area = par.dx * par.lev[k].x;
  }
  return r;
}
`;

export const openEdgesWgsl = (params: string) => /* wgsl */ `
${params}
${edgeDecl}
@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let c = i32(id.x);
  if (c >= 2 * (i32(par.nx) + i32(par.ny))) { return; }
  let pull = par.dt / (par.dt + ${EDGE_RELAX}.0);
  let n = 2 * (i32(par.nx) + i32(par.ny));
  var sum = vec2<f32>(0.0);
  for (var k: i32 = floorOf(c); k < i32(par.nz); k = k + 1) {
    let r = face(c, k);
    let cw = ${EDGE_WAVE_SPEED}.0 * r.cr;
    var x = 0.0;
    if (r.onU) { x = (u[r.at] + cw * u[r.inner]) / (1.0 + cw); }
    else { x = (v[r.at] + cw * v[r.inner]) / (1.0 + cw); }
    // After the sums, flux holds the large-scale wind of the last step, and 1 once it is known.
    let last = flux[n + r.index];
    x = x + select(0.0, r.aim - last.x, last.y > 0.5);
    flux[n + r.index] = vec2<f32>(r.aim, 1.0);
    x = x + (r.aim - x) * pull;
    if (r.onU) { u[r.at] = x; } else { v[r.at] = x; }
    let m = rho0[k] * r.area * 1e-6;
    sum = sum + vec2<f32>(m * r.side * x, m);
  }
  flux[c] = sum;
}
`;

export const balanceEdgesWgsl = (params: string) => /* wgsl */ `
${params}
${edgeDecl}
@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let c = i32(id.x);
  let n = 2 * (i32(par.nx) + i32(par.ny));
  if (c >= n) { return; }
  var sum = vec2<f32>(0.0);
  for (var a: i32 = 0; a < n; a = a + 1) { sum = sum + flux[a]; }
  if (sum.y <= 0.0) { return; }
  let fix = sum.x / sum.y;
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let faces = nz * n;
  for (var k: i32 = floorOf(c); k < nz; k = k + 1) {
    let r = face(c, k);
    // The wind along the edge, which comes in with the air. At the corners that face belongs to the other edge.
    if (r.onU) {
      let x = u[r.at] - r.side * fix;
      u[r.at] = x;
      let east = c >= ny;
      let j = select(c, c - ny, east);
      let side = select(0, nx - 1, east) + nx * (j + i32(par.nyPlus1) * k);
      let part = select(0.0, clamp(-r.side * x * r.cr, 0.0, 1.0), j > 0);
      v[side] = v[side] + (edgeUV[7 * faces + select(0, ny * nz, east) + j + ny * k] - v[side]) * part;
    } else {
      let x = v[r.at] - r.side * fix;
      v[r.at] = x;
      let q = c - 2 * ny;
      let north = q >= nx;
      let i = select(q, q - nx, north);
      let side = i + i32(par.nxPlus1) * (select(0, ny - 1, north) + ny * k);
      let part = select(0.0, clamp(-r.side * x * r.cr, 0.0, 1.0), i > 0);
      u[side] = u[side] + (edgeUV[7 * faces + 2 * ny * nz + select(0, nx * nz, north) + i + nx * k] - u[side]) * part;
    }
  }
}
`;

/**
 * Cells where air enters take the upstream air of that edge, as
 * sampleBoundaryInflow() does on the CPU. edgeUV holds the edge winds, then
 * potential temperature, vapour, cloud water, rain, cloud ice and snow, each in
 * the same order, and last the winds along the edges.
 */
export const inflowAirWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read> edgeUV: array<f32>;
@group(1) @binding(4) var<storage, read_write> cold: array<vec4<f32>>;

fn waterAt(at: i32, faces: i32) -> vec4<f32> {
  return vec4<f32>(edgeUV[3 * faces + at], edgeUV[4 * faces + at], edgeUV[5 * faces + at], edgeUV[6 * faces + at]);
}

@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let c = i32(id.x);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  if (c >= 2 * (nx + ny)) { return; }
  let faces = 2 * nz * (nx + ny);
  // West and east own the corners.
  let onX = c < 2 * ny;
  let q = c - 2 * ny;
  let i = select(select(q, q - nx, q >= nx), select(0, nx - 1, c >= ny), onX);
  let j = select(select(0, ny - 1, q >= nx), select(c, c - ny, c >= ny), onX);
  if (!onX && (i == 0 || i == nx - 1)) { return; }
  let swing = par.swing;
  let n = select(nx, ny, onX);
  let across = select(ny, nx, onX);
  let a = select(i, j, onX);
  let high = select(j > 0, i > 0, onX);
  let line = select(across / 4, across - 1 - across / 4, high);
  let step = select(1, nx, onX);
  let row = select(line * nx, line, onX);
  let corner = a == 0 || a == n - 1;
  for (var k: i32 = 0; k < nz; k = k + 1) {
    let uu = 0.5 * (u[i + nu * (j + ny * k)] + u[i + 1 + nu * (j + ny * k)]);
    let vv = 0.5 * (v[i + nx * (j + nv * k)] + v[i + nx * (j + 1 + nv * k)]);
    let inX = (i == 0 && uu > 0.0) || (i == nx - 1 && uu < 0.0);
    let inY = (j == 0 && vv > 0.0) || (j == ny - 1 && vv < 0.0);
    let hits = select(0.0, 1.0, inX) + select(0.0, 1.0, inY);
    if (hits < 0.5) { continue; }
    let atX = select(0, ny * nz, i == nx - 1) + j + ny * k;
    let atY = 2 * ny * nz + select(0, nx * nz, j == ny - 1) + i + nx * k;
    let airX = vec2<f32>(edgeUV[faces + atX], edgeUV[2 * faces + atX]);
    let airY = vec2<f32>(edgeUV[faces + atY], edgeUV[2 * faces + atY]);
    let air = (airX * select(0.0, 1.0, inX) + airY * select(0.0, 1.0, inY)) / hits;
    let water = (waterAt(atX, faces) * select(0.0, 1.0, inX) + waterAt(atY, faces) * select(0.0, 1.0, inY)) / hits;
    var gust = vec2<f32>(0.0);
    if (swing > 0.0 && par.lev[k].w - 0.5 * par.lev[k].x < ${THERMAL_TOP}.0 && !corner) {
      let base = row + nx * ny * k;
      var mean = vec2<f32>(0.0);
      for (var m: i32 = 1; m < n - 1; m = m + 1) { mean = mean + warm[base + step * m].xy; }
      mean = mean / f32(n - 2);
      let lim = vec2<f32>(swing, swing * 0.002);
      gust = clamp(warm[base + step * (1 + (a - 1 + n / 2) % (n - 2))].xy - mean, -lim, lim);
    }
    warm[i + nx * (j + ny * k)] = vec4<f32>(air.x + gust.x, max(0.0, air.y + gust.y), water.x, water.y);
    cold[i + nx * (j + ny * k)] = vec4<f32>(water.z, water.w, 0.0, 0.0);
  }
}
`;
