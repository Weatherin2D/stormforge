/**
 * Clearing: cloud in the middle and upper air slowly goes away over the whole map, as under sinking,
 * drying air. Droplets, ice and snow up there thin out, and damp air dries to a little short of
 * saturation, so that the cloud does not come back at once. Low cloud, rain and hail are left alone, and so
 * is the cloud inside an updraft: a storm lives on, but its anvil and the decks around it go.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { qsatIce } from "./coldMicrophysics";
import { exnerFromP } from "./thermo";

/** Time in which the cloud falls to a third with the slider at full, s. At half it takes twice as long. */
const FASTEST = 120;
/** Nothing is cleared up to the first height above the ground, all of it from the second on, m. */
const HEIGHT = [2000, 3500] as const;
/** Cloud in air that rises this fast starts to be spared, and is spared in full, m/s. */
const RISING = [1, 3] as const;
/** In cells wider than this updrafts are spread out and weaker, m. */
const SHARP_DX = 2000;
/** Humidity that is left, as a share of saturation (over ice in the cold). */
const DRY = 0.8;

let amount = 0;
/** One setting for all solvers of this thread, 0 (off) to 1. */
export function setClearing(to: number): void {
  amount = Number.isFinite(to) ? Math.max(0, Math.min(1, to)) : 0;
}
export function clearing(): number {
  return amount;
}

/** Share of the cloud that goes per second. */
export const clearingRate = (): number => amount / FASTEST;

/** Storm time until half of the cloud is gone, in words. */
export function halfGoneIn(share: number): string {
  const min = (Math.LN2 * FASTEST) / share / 60;
  return min < 10 ? `${min.toFixed(1)} min` : min < 90 ? `${min.toFixed(0)} min` : `${(min / 60).toFixed(1)} h`;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** `ground` is the height of the painted land per column. */
export function clearUpperCloud(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  ground?: Float32Array | null,
  openK?: Uint16Array | null,
): void {
  const rate = clearingRate();
  if (rate <= 0) return;
  const { nx, ny, nz, lv } = grid;
  const n2 = nx * ny;
  const soft = Math.min(1, SHARP_DX / Math.min(grid.dx, grid.dy));
  for (let k = 0; k < nz; k++) {
    if (lv.zc[k] <= HEIGHT[0]) continue;
    const p = f.p0[k];
    const exner = exnerFromP(p);
    for (let c = 0; c < n2; c++) {
      if (openK && k < openK[c]) continue;
      const high = smooth(HEIGHT[0], HEIGHT[1], lv.zc[k] - (ground ? ground[c] : 0));
      if (high <= 0) continue;
      const id = c + n2 * k;
      const up = 0.5 * (f.w[id] + f.w[id + n2]);
      const calm = 1 - smooth(RISING[0] * soft, RISING[1] * soft, up);
      if (calm <= 0) continue;
      const gone = 1 - Math.exp(-rate * dt * high * calm);
      const keep = 1 - gone;
      f.qc[id] *= keep;
      f.qi[id] *= keep;
      f.qs[id] *= keep;
      f.ni[id] *= keep;
      const limit = DRY * qsatIce(f.theta[id] * exner - 273.15, p);
      if (f.qv[id] > limit) f.qv[id] += (limit - f.qv[id]) * gone;
    }
  }
}

/** The same in a kernel. `params` and `land` are passed in, as both import from here. */
export const clearingWgsl = (params: string, land: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read> colThermo: array<vec4<f32>>;
${land}
fn qsatIce(tc: f32, p: f32) -> f32 {
  let water = 611.2 * exp(17.67 * tc / (tc + 243.5));
  let ice = 611.21 * exp(22.587 * tc / (tc + 273.86));
  let e = select(ice, water, tc >= 0.0);
  return 0.622 * e / max(1000.0, p - e);
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny || k >= i32(par.nz)) { return; }
  let c = i + nx * j;
  let cid = c + nx * ny * k;
  let air = warm[cid];
  let ice = cold[cid];
  let high = smoothstep(${HEIGHT[0].toFixed(1)}, ${HEIGHT[1].toFixed(1)}, par.lev[k].w - land[2 * c].z);
  let soft = min(1.0, ${SHARP_DX.toFixed(1)} / min(par.dx, par.dy));
  let up = 0.5 * (w[cid] + w[cid + nx * ny]);
  let calm = 1.0 - smoothstep(${RISING[0].toFixed(1)} * soft, ${RISING[1].toFixed(1)} * soft, up);
  let gone = select(0.0, 1.0 - exp(-par.clearing * par.dt * high * calm), k >= floorAt(c));
  let limit = ${DRY.toFixed(2)} * qsatIce(air.x * colThermo[k].y - 273.15, colThermo[k].x);
  // Written always, without branches: see CLAUDE.md on Intel drivers.
  warm[cid] = vec4<f32>(air.x, air.y + min(0.0, limit - air.y) * gone, air.z * (1.0 - gone), air.w);
  cold[cid] = vec4<f32>(ice.xy * (1.0 - gone), ice.zw);
}
`;
