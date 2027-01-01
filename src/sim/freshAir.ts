/**
 * Fresh surrounding air for a wrapped map.
 *
 * On an open map the wind keeps bringing in air that no storm has touched, and waves
 * carry the warmth of the storms away. A wrapped map is a closed box: storms would
 * warm it aloft and dry and chill it below until its soundings look like nothing in
 * nature. Here the clear air is slowly exchanged with the surroundings, at the pace
 * an open map of this size would do it. The surroundings are the starting sounding
 * after the same hours of sun, from UpstreamAir. Updrafts are left alone, and clouds
 * keep their moisture, but the warmth of an anvil spreads like that of clear air.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { landWgsl } from "./terrain";
import { packedParams } from "./webgpuWarmPack";

/**
 * Speed of the waves that spread a storm's warmth, and of the wind, m/s. Heating as deep
 * as a storm sends out waves at N H / pi: 0.012 /s times 12 km over pi.
 */
const WAVE_SPEED = 45;
const AIR_SPEED = 15;
/** Shortest time in which the air is exchanged, s. */
const FASTEST = 900;
/** Below this the exchange takes as long as the wind needs, m. */
const LOW = 1500;

/** Per level: θ, vapour, u, v of the surroundings, then the shares of θ, vapour, and wind to exchange. */
export function freshAirTable(
  grid: Grid3D,
  f: SimFields,
  change: { theta: Float32Array; qv: Float32Array; u: Float32Array; v: Float32Array } | null,
  dt: number,
): Float32Array {
  const side = (grid.xExtent + grid.yExtent) / 2;
  const share = (speed: number) => 1 - Math.exp(-dt / Math.max(FASTEST, side / speed));
  const wave = share(WAVE_SPEED);
  const air = share(AIR_SPEED);
  const out = new Float32Array(8 * grid.nz);
  for (let k = 0; k < grid.nz; k++) {
    const high = Math.max(0, Math.min(1, (grid.lv.zc[k] - LOW) / 1000));
    out.set([
      f.theta0[k] + (change?.theta[k] ?? 0),
      Math.max(0, f.qv0[k] + (change?.qv[k] ?? 0)),
      f.u0[k] + (change?.u[k] ?? 0),
      f.v0[k] + (change?.v[k] ?? 0),
      air + (wave - air) * high, air, air, 0,
    ], 8 * k);
  }
  return out;
}

export function exchangeAir(grid: Grid3D, f: SimFields, table: Float32Array, openK?: Uint16Array | null): void {
  const { nx, ny, nz } = grid;
  const n2 = nx * ny;
  for (let k = 0; k < nz; k++) {
    const [th, qv, u, v, a, b, c] = table.subarray(8 * k, 8 * k + 7);
    for (let s = 0; s < n2; s++) {
      if (openK && k < openK[s]) continue;
      const id = s + n2 * k;
      if (Math.abs(f.w[id]) > 1) continue;
      f.theta[id] += (th - f.theta[id]) * a;
      if (f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id] > 1e-5) continue;
      f.qv[id] += (qv - f.qv[id]) * b;
    }
    // The same share everywhere, so the wind of the storm keeps its pattern.
    const nu = (nx + 1) * ny;
    for (let q = nu * k; q < nu * (k + 1); q++) f.u[q] += (u - f.u[q]) * c;
    const nv = nx * (ny + 1);
    for (let q = nv * k; q < nv * (k + 1); q++) f.v[q] += (v - f.v[q]) * c;
  }
}

export const freshAirWgsl = /* wgsl */ `
${packedParams}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> u: array<f32>;
@group(1) @binding(4) var<storage, read_write> v: array<f32>;
@group(1) @binding(5) var<storage, read> air: array<vec4<f32>>;
${landWgsl(6)}
@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (k >= i32(par.nz)) { return; }
  let fresh = air[2 * k];
  let part = air[2 * k + 1];
  let iC = nearCell(i, nx);
  let jC = nearCell(j, ny);
  let here = floorAt(iC + nx * jC);
  if (i < nx && j < ny && k >= here) {
    let c = i + nx * (j + ny * k);
    let q = warm[c];
    let ice = cold[c];
    let wet = q.z + q.w + ice.x + ice.y + ice.z + ice.w;
    let calm = select(0.0, 1.0, abs(w[c]) <= 1.0);
    let clear = select(0.0, calm, wet <= 1e-5);
    warm[c] = vec4<f32>(q.x + (fresh.x - q.x) * part.x * calm, q.y + (fresh.y - q.y) * part.y * clear, q.z, q.w);
  }
  if (i <= nx && j < ny && k >= max(here, floorAt(nearCell(i - 1, nx) + nx * jC))) {
    let at = i + (nx + 1) * (j + ny * k);
    u[at] = u[at] + (fresh.z - u[at]) * part.z;
  }
  if (i < nx && j <= ny && k >= max(here, floorAt(iC + nx * nearCell(j - 1, ny)))) {
    let at = i + nx * (j + (ny + 1) * k);
    v[at] = v[at] + (fresh.w - v[at]) * part.z;
  }
}
`;
