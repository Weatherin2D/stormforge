import { landWgsl } from "./terrain";

/**
 * Transport of four packed scalars on the GPU: the MUSCL scheme of
 * musclAdvection.ts, which keeps storm cores and edges sharp where linear
 * interpolation blurs them a little every step. Fluxes carry air mass, so rain
 * and ice are neither made nor lost as they move up into thinner air.
 *
 * `edge` is what a cell takes when air enters the map there, and what cells inside a hill hold.
 */
const scalarAdvection = (params: string, edge: string, finish: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> src: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read_write> dst: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> colThermo: array<vec4<f32>>;
${landWgsl(6)}
// nearCell() for the four cells around one.
fn nearCells(i: vec4<i32>, n: i32) -> vec4<i32> {
  let none = vec4<i32>(0);
  let side = vec4<i32>(i32(par.wrap) * n);
  let at = i + select(none, side, i < none) - select(none, side, i >= vec4<i32>(n));
  return clamp(at, none, vec4<i32>(n - 1));
}

fn slope(a: vec4<f32>, b: vec4<f32>) -> vec4<f32> {
  let s = sign(a) * min(min(2.0 * abs(a), 2.0 * abs(b)), 0.5 * abs(a + b));
  return select(vec4<f32>(0.0), s, a * b > vec4<f32>(0.0));
}
/**
 * Value carried through the face between b and c, cr = Courant number.
 * Written without an early return: with one, the quick first build some drivers
 * make of this kernel writes nothing at all, see settleKernels().
 */
fn face(a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, d: vec4<f32>, cr: f32) -> vec4<f32> {
  let up = b + 0.5 * (1.0 - min(cr, 1.0)) * slope(b - a, c - b);
  let down = c - 0.5 * (1.0 + max(cr, -1.0)) * slope(c - b, d - c);
  return select(down, up, cr >= 0.0);
}

/**
 * Flux through the low and high face of a cell along one direction. at holds
 * the two cells before and the two after it. Differences from the cell value q,
 * so any leftover divergence in the wind cannot make heat or water.
 */
fn low(at: vec4<i32>, q: vec4<f32>, cr: f32) -> vec4<f32> {
  return cr * (face(src[at.x], src[at.y], q, src[at.z], cr) - q);
}
fn high(at: vec4<i32>, q: vec4<f32>, cr: f32) -> vec4<f32> {
  return cr * (face(src[at.y], q, src[at.z], src[at.w], cr) - q);
}
fn along(at: vec4<i32>, q: vec4<f32>, crLow: f32, crHigh: f32) -> vec4<f32> {
  return low(at, q, crLow) - high(at, q, crHigh);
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
  let nxy = nx * ny;
  let row = nx * j + nxy * k;
  let col = i + nxy * k;
  let ij = i + nx * j;
  let c = ij + nxy * k;
  let nu = nx + 1;
  let nv = ny + 1;
  let crW = u[i + nu * (j + ny * k)] * par.dt * par.invDx;
  let crE = u[i + 1 + nu * (j + ny * k)] * par.dt * par.invDx;
  let crS = v[i + nx * (j + nv * k)] * par.dt * par.invDy;
  let crN = v[i + nx * (j + 1 + nv * k)] * par.dt * par.invDy;
  let crD = w[ij + nxy * k] * par.dt * par.lev[k].y;
  let crU = w[ij + nxy * (k + 1)] * par.dt * par.lev[k].y;
  let q = src[c];
  let uu = crW + crE;
  let vv = crS + crN;
  let atEdge = vec4<bool>(i == 0, i == nx - 1, j == 0, j == ny - 1);
  let inward = vec4<f32>(uu, -uu, vv, -vv) > vec4<f32>(0.0);
  let ground = floorAt(ij);
  if ((any(atEdge & inward) & (par.wrap < 0.5)) | (k < ground)) {
    dst[c] = ${edge};
    return;
  }
  let around = vec4<i32>(-2, -1, 1, 2);
  var next = q + along(nearCells(i + around, nx) + row, q, crW, crE);
  next = next + along(nearCells(j + around, ny) * nx + col, q, crS, crN);
  let rho = colThermo[k].z;
  let rD = 0.5 * (rho + colThermo[max(k - 1, 0)].z) / rho;
  let rU = 0.5 * (rho + colThermo[min(k + 1, nz - 1)].z) / rho;
  let at = vec4<i32>(max(k - 2, ground), max(k - 1, ground), min(k + 1, nz - 1), min(k + 2, nz - 1)) * nxy + ij;
  next = next + rD * low(at, q, crD) - rU * high(at, q, crU);
  ${finish}
  dst[c] = next;
}
`;

/** θ, vapour, cloud, rain. inflowAir then sets the air entering at the edges. */
export const advectWarmWgsl = (params: string) =>
  scalarAdvection(
    params,
    "vec4<f32>(colThermo[k].w, colThermo[k + nz].x, 0.0, 0.0)",
    "next = vec4<f32>(next.x, max(next.yzw, vec3<f32>(0.0)));",
  );

/** Ice, snow, graupel, hail. */
export const advectColdWgsl = (params: string) =>
  scalarAdvection(params, "vec4<f32>(0.0)", "next = max(next, vec4<f32>(0.0));");
