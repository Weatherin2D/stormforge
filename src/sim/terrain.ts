/**
 * Painted hills in the air above them: which cells lie inside the ground, how the wind is led over the
 * slopes, and the slope winds. The processor's version of the slopes is applyTerrain() in FluidSolver.ts,
 * the graphics card's is here. Change both together and run smoke-land and smoke-webgpu-land.
 */
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { joinFaces, type Grid3D } from "./Grid3D";
import { bubbleGeometry, type InitOptions, type SimFields } from "./InitFromSounding";
import { TERRAIN_TAU, relaxFactor } from "./surface";
import { PBL_MAX_DEPTH, PBL_MAX_LEVELS, effectiveSoil, effectiveVeg } from "./surfaceEnergy";

/** A bubble put on a chosen spot starts once the painted land is there, above the ground. */
export function bubbleWaitsForLand(opts: InitOptions): boolean {
  return !!opts.bubbleAt && !!opts.surface;
}

/** Where a bubble goes: at the chosen spot, above the painted ground. */
export function bubbleOverLand(g: Grid3D, opts: InitOptions, height?: Float32Array | null) {
  const shape = bubbleGeometry(g, opts.bubbleRadiusFrac, opts.bubbleAt);
  if (opts.bubbleAt && height) {
    const i = Math.min(g.nx - 1, Math.floor(shape.cx / g.dx));
    const j = Math.min(g.ny - 1, Math.floor(shape.cy / g.dy));
    shape.cz = Math.min(g.zTop - g.dz, shape.cz + height[i + j * g.nx]);
  }
  return shape;
}

/**
 * Hills are made of whole cells, but the air should feel the slope and not a staircase. So the wind meets no
 * wall at a step: cells inside a hill carry the wind of the lowest open cell above them, and what the slope
 * lifts comes in through the ground instead (the upward wind at the lowest open face follows the painted height).
 * On coarse maps in hydrostatic balance (`still`) the inside of the hills stays at rest.
 */
export function fillHillWind(g: Grid3D, f: SimFields, open: Uint16Array | null, still = false): void {
  if (!open) return;
  const { nx, ny } = g;
  const column = (wind: Float32Array, at: number, layer: number, top: number) => {
    if (top === 0) return;
    const v = still ? 0 : wind[at + layer * top];
    for (let k = 0; k < top; k++) wind[at + layer * k] = v;
  };
  for (let j = 0; j < ny; j++) for (let i = 0; i <= nx; i++) {
    column(f.u, i + (nx + 1) * j, (nx + 1) * ny, Math.max(open[g.nearI(i - 1) + nx * j], open[g.nearI(i) + nx * j]));
  }
  for (let j = 0; j <= ny; j++) for (let i = 0; i < nx; i++) {
    column(f.v, i + nx * j, nx * (ny + 1), Math.max(open[i + nx * g.nearJ(j - 1)], open[i + nx * g.nearJ(j)]));
  }
  for (let s = 0; s < nx * ny; s++) column(f.w, s, nx * ny, open[s]);
  joinFaces(g, f.u, f.v);
}

/**
 * Air inside the hills: as much warmer, cooler, moister or drier than the sounding as the lowest open cell above
 * it, and with its cloud and rain. Air that the wind carries off a step then fits the air it gets to.
 */
export function fillHillAir(g: Grid3D, f: SimFields, open: Uint16Array | null, still = false): void {
  if (!open || !getToggles().enableBuriedReset) return;
  const nxny = g.nx * g.ny;
  const wet = [f.qc, f.qr, f.qi, f.qs, f.qg, f.qh, f.ni];
  for (let s = 0; s < nxny; s++) {
    const top = open[s];
    if (top === 0) continue;
    const from = s + top * nxny;
    const warm = still ? 0 : f.theta[from] - f.theta0[top];
    const moist = still ? 0 : f.qv[from] - f.qv0[top];
    for (let k = 0; k < top; k++) {
      const id = s + k * nxny;
      for (const q of wet) q[id] = still ? 0 : q[from];
      f.theta[id] = f.theta0[k] + warm;
      f.qv[id] = Math.max(0, f.qv0[k] + moist);
    }
  }
}

/**
 * Slope winds. Air warmer by θ' than the free air beside a slope is driven up it with g·θ'/θ·slope, and chilled air
 * down it. Buoyancy and pressure on the steps of the hill already give exactly that, so at a setting of 1 nothing
 * is added. Other settings add or take away their share at the ground. Gives g times that share times the time,
 * halved because the slopes act twice in every step.
 */
export function slopeWindPush(dt: number): number {
  const wanted = getToggles().enableSlopeWinds ? getAdvanced().slopeWind : 0;
  return (wanted - 1) * 9.81 * 0.5 * dt;
}

/** Numbers 60 to 65 of the uniform block of the kernels: how the slopes act on the wind in a step of dt. */
export function terrainParams(dt: number): number[] {
  const S = getAdvanced();
  const T = getToggles();
  return [
    T.enableOrographic ? S.orographicLift : 0,
    // 0: only the layer at the ground, and only on a slope.
    T.enableLeeWaves ? Math.max(1, Math.min(6, Math.round(4 * S.leeWaveDepth))) : 0,
    0.85 / Math.max(0.5, S.leeWaveDepth),
    relaxFactor(dt, TERRAIN_TAU / Math.max(0.3, S.terrainTau)),
    slopeWindPush(dt),
    T.enableBuriedReset ? 1 : 0,
  ];
}

/** Floats per column of the land table. */
export const LAND_FLOATS = 8;

/** What was painted, on the columns of a grid. Null: nothing of the kind. */
export interface PaintedColumns {
  height: Float32Array | null;
  openK: Uint16Array | null;
  kind: Float32Array | null;
  temp: Float32Array | null;
  soil: Float32Array | null;
  veg: Float32Array | null;
}

/**
 * The land table, two vec4 per column. First: share of land and patchiness (buildLandMask), lowest open
 * layer, height (m), kind of water (-1 when no water is painted). Second: temperature of the painted water
 * (K, 0 without), soil wetness, plants, and how many layers over the ground it mixes plus 256 times the first
 * of them that cools as clear air (stepClearSkyRelaxation).
 */
export function landTable(g: Grid3D, mask: Float32Array, p: PaintedColumns | null): Float32Array {
  const n = g.nx * g.ny;
  const out = new Float32Array(LAND_FLOATS * n);
  const mixed = Array.from({ length: g.nz }, (_, k0) =>
    Math.min(g.nz - k0, PBL_MAX_LEVELS, Math.ceil(g.lv.span(k0, PBL_MAX_DEPTH)) + 1) +
    256 * Math.max(2, Math.ceil(g.lv.span(k0, 1500))));
  for (let s = 0; s < n; s++) {
    const k0 = p?.openK?.[s] ?? 0;
    const o = LAND_FLOATS * s;
    out[o] = mask[s];
    out[o + 1] = k0;
    out[o + 2] = p?.height?.[s] ?? 0;
    out[o + 3] = p?.kind?.[s] ?? -1;
    out[o + 4] = p?.kind && p.temp ? p.temp[s] + 273.15 : 0;
    out[o + 5] = effectiveSoil(p?.soil?.[s] ?? 0);
    out[o + 6] = effectiveVeg(p?.veg?.[s] ?? 0);
    out[o + 7] = mixed[k0];
  }
  return out;
}

/** For kernels that need to know where the ground is. */
export const landWgsl = (binding: number) => /* wgsl */ `
@group(1) @binding(${binding}) var<storage, read> land: array<vec4<f32>>;
/** Lowest open layer of a column. */
fn floorAt(c: i32) -> i32 { return i32(land[2 * c].y); }
`;

const slopeWgsl = /* wgsl */ `
/** Rise of the ground per metre east and north. */
fn slopeAt(i: i32, j: i32) -> vec2<f32> {
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  return vec2<f32>(
    (land[2 * (nearCell(i + 1, nx) + nx * j)].z - land[2 * (nearCell(i - 1, nx) + nx * j)].z) * 0.5 * par.invDx,
    (land[2 * (i + nx * nearCell(j + 1, ny))].z - land[2 * (i + nx * nearCell(j - 1, ny))].z) * 0.5 * par.invDy,
  );
}
`;

const liftWgsl = /* wgsl */ `
${slopeWgsl}
/** Upward wind of air that follows the ground at layer k. */
fn liftAt(i: i32, j: i32, k: i32) -> f32 {
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let iu = i + (nx + 1) * (j + ny * k);
  let iv = i + nx * (j + (ny + 1) * k);
  return dot(slopeAt(i, j), 0.5 * vec2<f32>(u[iu] + u[iu + 1], v[iv] + v[iv + nx])) * par.lift;
}
/** Layers the ground reaches up into. */
fn waveLayers(aim: f32) -> i32 {
  return max(i32(par.waves), select(0, 1, aim != 0.0));
}
`;

/** Wind inside the hills (fillHillWind). Every column of faces by itself, so both copies of a joined face agree. */
export const terrainWindWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
${landWgsl(2)}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i <= nx && j < ny) {
    let top = max(floorAt(nearCell(i - 1, nx) + nx * j), floorAt(nearCell(i, nx) + nx * j));
    let at = i + (nx + 1) * j;
    let layer = (nx + 1) * ny;
    for (var k = 0; k < top; k = k + 1) { u[at + layer * k] = u[at + layer * top]; }
  }
  if (i < nx && j <= ny) {
    let top = max(floorAt(i + nx * nearCell(j - 1, ny)), floorAt(i + nx * nearCell(j, ny)));
    let at = i + nx * j;
    let layer = nx * (ny + 1);
    for (var k = 0; k < top; k = k + 1) { v[at + layer * k] = v[at + layer * top]; }
  }
}
`;

/** Before the pressure: the air at the ground follows it exactly (applyTerrainKinematics). */
export const terrainLiftWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read_write> w: array<f32>;
${landWgsl(3)}
${liftWgsl}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny) { return; }
  let c = i + nx * j;
  let k0 = floorAt(c);
  let aim = liftAt(i, j, k0);
  for (var n = 0; n < waveLayers(aim) && k0 + n < i32(par.nz); n = n + 1) {
    let at = c + nx * ny * (k0 + n);
    let fade = exp(-f32(n) * par.decay);
    w[at] = select(w[at] + (aim * fade - w[at]) * par.follow * 0.55 * fade, aim, n == 0);
  }
  // Level ground at the bottom of the model lets nothing through.
  if (k0 == 0 && land[2 * c].z <= 1e-3) { w[c] = 0.0; }
  for (var k = 0; k < k0; k = k + 1) { w[c + nx * ny * k] = w[c + nx * ny * k0]; }
}
`;

/** After it: the wind through the sloping ground, and the air inside the hills (second half of applyTerrain). */
export const terrainAirWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> u: array<f32>;
@group(1) @binding(1) var<storage, read> v: array<f32>;
@group(1) @binding(2) var<storage, read_write> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read_write> cold: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> colThermo: array<vec4<f32>>;
${landWgsl(6)}
${liftWgsl}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let c = i + nx * j;
  let k0 = floorAt(c);
  let low = c + nx * ny * k0;
  let air = warm[low];
  let off = vec2<f32>(air.x - colThermo[k0].w, air.y - colThermo[k0 + nz].x);
  let up = liftAt(i, j, k0);
  if (land[2 * c].z > 1e-3 || k0 > 0) { w[low] = up; }
  for (var k = 0; k < k0; k = k + 1) {
    let at = c + nx * ny * k;
    w[at] = up;
    if (par.buried > 0.5) {
      warm[at] = vec4<f32>(colThermo[k].w + off.x, max(0.0, colThermo[k + nz].x + off.y), air.z, air.w);
      cold[at] = cold[low];
    }
  }
}
`;

/** Slope winds stronger or weaker than they come by themselves, see slopeWindPush() (first half of applyTerrain). */
export const terrainSlopeWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> u: array<f32>;
@group(1) @binding(1) var<storage, read_write> v: array<f32>;
@group(1) @binding(2) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read> colThermo: array<vec4<f32>>;
${landWgsl(4)}
${slopeWgsl}
/** Push east and north from the lowest open cell of a column, half for each of its faces. */
fn push(i: i32, j: i32) -> vec2<f32> {
  let c = i + i32(par.nx) * j;
  let k = floorAt(c);
  let slope = slopeAt(i, j);
  let calm = colThermo[k].w;
  let warmth = clamp(warm[c + i32(par.nxny) * k].x - calm, -20.0, 20.0);
  // Half for each face.
  let force = warmth / calm * par.slopeWind * 0.5;
  return select(vec2<f32>(0.0), slope * force, length(slope) > 1e-4);
}
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let joined = par.wrap > 0.5;
  // On a joined map the last face is the first one: joinEdges copies it.
  if (j < ny && (i < nx || (i == nx && !joined))) {
    let a = nearCell(i - 1, nx);
    let b = nearCell(i, nx);
    let ka = floorAt(a + nx * j);
    let kb = floorAt(b + nx * j);
    let row = i + (nx + 1) * j;
    let layer = (nx + 1) * ny;
    if ((i > 0 || joined) && ka >= kb) { u[row + layer * ka] = u[row + layer * ka] + push(a, j).x; }
    if (i < nx && kb >= ka) { u[row + layer * kb] = u[row + layer * kb] + push(b, j).x; }
  }
  if (i < nx && (j < ny || (j == ny && !joined))) {
    let a = nearCell(j - 1, ny);
    let b = nearCell(j, ny);
    let ka = floorAt(i + nx * a);
    let kb = floorAt(i + nx * b);
    let row = i + nx * j;
    let layer = nx * (ny + 1);
    if ((j > 0 || joined) && ka >= kb) { v[row + layer * ka] = v[row + layer * ka] + push(i, a).y; }
    if (j < ny && kb >= ka) { v[row + layer * kb] = v[row + layer * kb] + push(i, b).y; }
  }
}
`;
