/**
 * The wind of a tornado acting back on the storm.
 *
 * A grid cell is wider than a tornado, so the solver smears the tight inner part
 * of the vortex away: air drawn in should spin faster and faster, but on the grid
 * it stops doing so a cell or two from the centre. This puts that missing spin
 * into the simulated wind, a little every step.
 *
 *   spin-up    Around each vortex the wind along the circle is drawn up to the
 *              tornado's own, M·r / (r² + a²), where it is slower than that. It is
 *              never slowed down, and wind toward or away from the centre is left
 *              alone.
 *   supply     The spin is not made from nothing. It is what inflow carries in,
 *              so the ring of storm around the vortex loses it, as far as it turns
 *              the same way.
 *
 * Nothing else is imposed. The solver's pressure answers the turning wind: it
 * falls in the middle, most near the ground, and that moves updraft, rain, cold
 * air and cloud the way it does in a real storm.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import type { TornadoState } from "./tornado";

export const MAX_DRIVEN = 4;
/** Time the grid's wind takes to follow the tornado's, s. */
const SPIN_UP = 30;
/** Fastest the ring around a vortex can lose its spin, 1/s. */
const MAX_DRAIN = 1 / 300;
/** The wind goes over into the storm's own rotation from here on up, m above the ground. */
const FULL_DEPTH = 1500;
const FADE_DEPTH = 2500;
/** Floats before the levels: how many vortices, and the outer radius of the spin-up. */
const HEAD = 4;
/** Floats per level: centre x, y, mean wind u, v, twice the angular momentum, drain, core², way it turns. */
const PER_LEVEL = 8;
/** Coarsest cells that can hold any of a tornado's wind, m. */
const MAX_CELL = 1500;

/** The vortices as the solvers use them. `pull` and the GPU kernel read it the same way. */
export type VortexDrive = Float32Array;

export function driveLength(nz: number): number {
  return HEAD + MAX_DRIVEN * PER_LEVEL * nz;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Share of the ring outside the spin-up that gives its spin away. */
function ringShare(r: number, R: number): number {
  return smooth(R, 1.2 * R, r) * (1 - smooth(1.7 * R, 2 * R, r));
}

/** Radius inside which a grid's wind is drawn up to the tornado's, m. */
function reach(grid: Grid3D): number {
  return Math.max(1500, 2.5 * Math.max(grid.dx, grid.dy));
}

/**
 * Get the vortices ready for a grid, from its latest wind. `east` and `north`
 * place the grid's corner on the map. Null when there is nothing to do.
 */
export function prepareVortices(
  grid: Grid3D,
  f: SimFields,
  list: TornadoState[],
  east = 0,
  north = 0,
): VortexDrive | null {
  const { nx, ny, nz, dx, dy, dz } = grid;
  const cell = Math.max(dx, dy);
  if (!list.length || cell > MAX_CELL) return null;
  const R = reach(grid);
  const out = new Float32Array(driveLength(nz));
  let n = 0;
  for (const s of [...list].sort((a, b) => b.wind - a.wind)) {
    if (n >= MAX_DRIVEN) break;
    const x0 = s.x - east;
    const y0 = s.y - north;
    if (!grid.wrap && (x0 < R || y0 < R || x0 > grid.xExtent - R || y0 > grid.yExtent - R)) continue;
    const a = Math.max(s.core, 0.6 * cell);
    const roof = Math.max(FULL_DEPTH, s.base);
    const ri = Math.ceil((2 * R) / dx);
    const rj = Math.ceil((2 * R) / dy);
    for (let k = 0; k < nz; k++) {
      const z = (k + 0.5) * dz;
      const deep = 1 - smooth(roof, roof + FADE_DEPTH, z);
      if (deep <= 0) break;
      const lean = Math.min(1, z / Math.max(300, s.base));
      const cx = x0 + (s.topX - s.x) * lean;
      const cy = y0 + (s.topY - s.y) * lean;
      const ci = Math.floor(cx / dx);
      const cj = Math.floor(cy / dy);
      const gamma = 2 * s.wind * s.core * deep;
      let mu = 0;
      let mv = 0;
      let count = 0;
      const each = (go: (rx: number, ry: number, r: number, u: number, v: number) => void): void => {
        for (let b = cj - rj; b <= cj + rj; b++) {
          for (let c = ci - ri; c <= ci + ri; c++) {
            if (!grid.wrap && (b < 0 || c < 0 || b >= ny || c >= nx)) continue;
            const rx = (c + 0.5) * dx - cx;
            const ry = (b + 0.5) * dy - cy;
            const r = Math.hypot(rx, ry);
            if (r >= 2 * R) continue;
            const i = grid.nearI(c);
            const j = grid.nearJ(b);
            go(rx, ry, r, grid.uCenter(f.u, i, j, k), grid.vCenter(f.v, i, j, k));
          }
        }
      };
      each((_x, _y, r, u, v) => {
        if (r > R) return;
        mu += u;
        mv += v;
        count++;
      });
      if (!count) continue;
      mu /= count;
      mv /= count;
      let wanted = 0;
      let spare = 0;
      each((rx, ry, r, u, v) => {
        if (r < 1) return;
        const along = (s.spin * (rx * (v - mv) - ry * (u - mu))) / r;
        if (r < R) {
          const lack = (gamma * r) / (r * r + a * a) - along;
          if (lack > 0) wanted += r * lack * (1 - smooth(0.7 * R, R, r));
        } else if (along > 0) spare += r * along * ringShare(r, R);
      });
      const drain = spare > 0 ? Math.min(MAX_DRAIN, wanted / SPIN_UP / spare) : 0;
      out.set([cx, cy, mu, mv, gamma, drain, a * a, s.spin], HEAD + PER_LEVEL * (n * nz + k));
    }
    n++;
  }
  out[0] = n;
  out[1] = R;
  return n ? out : null;
}

/** Change of the wind along the circle at a distance r from vortex centre, for one step. */
function push(along: number, r: number, gamma: number, a2: number, drain: number, R: number, gain: number, h: number): number {
  if (r < R) {
    const lack = (gamma * r) / (r * r + a2) - along;
    return lack > 0 ? lack * gain * (1 - smooth(0.7 * R, R, r)) : 0;
  }
  return along > 0 ? -along * Math.min(1, drain * h) * ringShare(r, R) : 0;
}

/** Turn the wind of a CPU grid for one step of h seconds. */
export function stepVortexForce(grid: Grid3D, f: SimFields, drive: VortexDrive, h: number): void {
  const { nx, ny, nz, dx, dy } = grid;
  const R = drive[1];
  const gain = 1 - Math.exp(-h / SPIN_UP);
  const { u, v } = f;
  for (let n = 0; n < drive[0]; n++) {
    for (let k = 0; k < nz; k++) {
      const o = HEAD + PER_LEVEL * (n * nz + k);
      const gamma = drive[o + 4];
      if (gamma <= 0) continue;
      const cx = drive[o];
      const cy = drive[o + 1];
      const mu = drive[o + 2];
      const mv = drive[o + 3];
      const ri = Math.ceil((2 * R) / dx) + 1;
      const rj = Math.ceil((2 * R) / dy) + 1;
      const ci = Math.floor(cx / dx);
      const cj = Math.floor(cy / dy);
      const spin = drive[o + 7];
      // Work every change out from the same wind before any of it is applied.
      const du: [number, number][] = [];
      const dv: [number, number][] = [];
      for (let b = cj - rj; b <= cj + rj; b++) {
        for (let c = ci - ri; c <= ci + ri; c++) {
          if (!grid.wrap && (b < 1 || c < 1 || b >= ny - 1 || c >= nx - 1)) continue;
          const i = grid.nearI(c);
          const j = grid.nearJ(b);
          const iL = grid.nearI(i - 1);
          const jB = grid.nearJ(j - 1);
          {
            const rx = c * dx - cx;
            const ry = (b + 0.5) * dy - cy;
            const r = Math.hypot(rx, ry);
            if (r > 1 && r < 2 * R) {
              const id = grid.uIdx(i, j, k);
              const here = 0.5 * (grid.vCenter(v, iL, j, k) + grid.vCenter(v, i, j, k));
              const along = (spin * (rx * (here - mv) - ry * (u[id] - mu))) / r;
              du.push([id, (-spin * ry * push(along, r, gamma, drive[o + 6], drive[o + 5], R, gain, h)) / r]);
            }
          }
          {
            const rx = (c + 0.5) * dx - cx;
            const ry = b * dy - cy;
            const r = Math.hypot(rx, ry);
            if (r > 1 && r < 2 * R) {
              const id = grid.vIdx(i, j, k);
              const here = 0.5 * (grid.uCenter(u, i, jB, k) + grid.uCenter(u, i, j, k));
              const along = (spin * (rx * (v[id] - mv) - ry * (here - mu))) / r;
              dv.push([id, (spin * rx * push(along, r, gamma, drive[o + 6], drive[o + 5], R, gain, h)) / r]);
            }
          }
        }
      }
      for (const [id, d] of du) u[id] += d;
      for (const [id, d] of dv) v[id] += d;
    }
  }
  if (grid.wrap) {
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) u[grid.uIdx(nx, j, k)] = u[grid.uIdx(0, j, k)];
      for (let i = 0; i < nx; i++) v[grid.vIdx(i, ny, k)] = v[grid.vIdx(i, 0, k)];
    }
  }
}

/** The same on the graphics card. Reads a copy of the wind and changes the wind itself. */
export const vortexForceWgsl = (params: string): string => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> uIn: array<f32>;
@group(1) @binding(1) var<storage, read> vIn: array<f32>;
@group(1) @binding(2) var<storage, read> drive: array<f32>;
@group(1) @binding(3) var<storage, read_write> u: array<f32>;
@group(1) @binding(4) var<storage, read_write> v: array<f32>;

fn ringShare(r: f32, R: f32) -> f32 {
  return smoothstep(R, 1.2 * R, r) * (1.0 - smoothstep(1.7 * R, 2.0 * R, r));
}

fn push(along: f32, r: f32, gamma: f32, a2: f32, drain: f32, R: f32) -> f32 {
  if (r < R) {
    let lack = gamma * r / (r * r + a2) - along;
    return max(lack, 0.0) * (1.0 - exp(-par.dt / ${SPIN_UP}.0)) * (1.0 - smoothstep(0.7 * R, R, r));
  }
  return -max(along, 0.0) * min(1.0, drain * par.dt) * ringShare(r, R);
}

/** Offset from a vortex, the short way round on a wrapped map. */
fn offset(p: vec2<f32>, c: vec2<f32>) -> vec2<f32> {
  let d = p - c;
  if (par.wrap < 0.5) { return d; }
  let side = vec2<f32>(par.nx * par.dx, par.ny * par.dy);
  return d - side * round(d / side);
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let nu = i32(par.nxPlus1);
  let nv = i32(par.nyPlus1);
  if (i > nx || j > ny || k >= nz) { return; }
  let R = drive[1];
  let wrapped = par.wrap > 0.5;
  let isU = j < ny && (wrapped || (i > 0 && i < nx && j > 0 && j < ny - 1));
  let isV = i < nx && (wrapped || (j > 0 && j < ny && i > 0 && i < nx - 1));
  var du = 0.0;
  var dv = 0.0;
  for (var n = 0; n < i32(drive[0]); n++) {
    let o = ${HEAD} + ${PER_LEVEL} * (n * nz + k);
    let gamma = drive[o + 4];
    if (gamma <= 0.0) { continue; }
    let c = vec2<f32>(drive[o], drive[o + 1]);
    let mean = vec2<f32>(drive[o + 2], drive[o + 3]);
    let drain = drive[o + 5];
    let a2 = drive[o + 6];
    let spin = drive[o + 7];
    if (isU) {
      let d = offset(vec2<f32>(f32(i) * par.dx, (f32(j) + 0.5) * par.dy), c);
      let r = length(d);
      if (r > 1.0 && r < 2.0 * R) {
        let a = nearCell(i - 1, nx);
        let b = nearCell(i, nx);
        let vv = 0.25 * (vIn[a + nx * (j + nv * k)] + vIn[a + nx * (j + 1 + nv * k)]
          + vIn[b + nx * (j + nv * k)] + vIn[b + nx * (j + 1 + nv * k)]);
        let along = spin * (d.x * (vv - mean.y) - d.y * (uIn[i + nu * (j + ny * k)] - mean.x)) / r;
        du += -spin * d.y / r * push(along, r, gamma, a2, drain, R);
      }
    }
    if (isV) {
      let d = offset(vec2<f32>((f32(i) + 0.5) * par.dx, f32(j) * par.dy), c);
      let r = length(d);
      if (r > 1.0 && r < 2.0 * R) {
        let a = nearCell(j - 1, ny);
        let b = nearCell(j, ny);
        let uu = 0.25 * (uIn[i + nu * (a + ny * k)] + uIn[i + 1 + nu * (a + ny * k)]
          + uIn[i + nu * (b + ny * k)] + uIn[i + 1 + nu * (b + ny * k)]);
        let along = spin * (d.x * (vIn[i + nx * (j + nv * k)] - mean.y) - d.y * (uu - mean.x)) / r;
        dv += spin * d.x / r * push(along, r, gamma, a2, drain, R);
      }
    }
  }
  if (du != 0.0) { let q = i + nu * (j + ny * k); u[q] = u[q] + du; }
  if (dv != 0.0) { let q = i + nx * (j + nv * k); v[q] = v[q] + dv; }
}
`;
