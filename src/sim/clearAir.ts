/**
 * Clear air at a lower resolution than the clouds.
 *
 * Moving the wind along is the dearest part of a step, and most of the map is calm, clear air whose wind
 * changes little from cell to cell. There the way the wind changes is worked out only at every second, fourth or
 * eighth cell, and the cells in between take what lies between those. Wherever there is cloud, rain, a draft or a
 * sharp edge in temperature, and a margin around it, every cell is still worked out by itself.
 *
 * Heat, water and pressure keep all their cells everywhere, so nothing is lost or made where the two meet.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { landWgsl } from "./terrain";

/** Plain numbers, so it can go to a worker or into a save. */
export interface ClearAirPlan {
  /** Cells of clear air worked out as one, along x and along y. */
  block: number;
  /** Full detail this far around a cloud (m), sideways and up and down. */
  marginM: number;
  depthM: number;
  /** What needs full detail: cloud, rain or ice (g/kg), a draft (m/s), a difference in temperature between neighbours (K). */
  cloud: number;
  lift: number;
  heat: number;
  /** Keep full detail under every cloud, where gusts and tornadoes form. */
  under: boolean;
  /** Nothing has full detail above this height (m), clouds included. 0: no such height. */
  topM: number;
  /** Seconds in which detail left behind in clear air fades. */
  settleS: number;
  /** Steps between two looks at where the clouds are. */
  every: number;
}

export const DEFAULT_CLEAR_AIR: ClearAirPlan = {
  block: 4, marginM: 3000, depthM: 600, cloud: 0.01, lift: 1.5, heat: 0.7, under: true, topM: 0, settleS: 60, every: 4,
};

/** Within the limits the kernels are made for. */
export function clampClearAir(p: Partial<ClearAirPlan>): ClearAirPlan {
  const d = DEFAULT_CLEAR_AIR;
  const num = (v: unknown, lo: number, hi: number, other: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : other;
  return {
    block: Math.round(num(p.block, 2, 8, d.block)),
    marginM: num(p.marginM, 0, 40000, d.marginM),
    depthM: num(p.depthM, 0, 5000, d.depthM),
    cloud: num(p.cloud, 0.0001, 1, d.cloud),
    lift: num(p.lift, 0.1, 20, d.lift),
    heat: num(p.heat, 0.05, 10, d.heat),
    under: p.under !== false,
    topM: num(p.topM, 0, 30000, d.topM),
    settleS: num(p.settleS, 5, 3600, d.settleS),
    every: Math.round(num(p.every, 1, 30, d.every)),
  };
}

export const blocksAlong = (n: number, block: number): number => Math.ceil(n / block);
/** Points worked out along a row of n values: every block-th and the last. */
export const anchorsAlong = (n: number, block: number): number => Math.ceil((n - 1) / block) + 1;
/** The margin in blocks. Never none: the wind next to a cloud needs its neighbours. */
export const marginBlocks = (g: Grid3D, p: ClearAirPlan): number =>
  Math.min(8, Math.max(1, Math.ceil(p.marginM / (p.block * Math.min(g.dx, g.dy)))));
export const settleShare = (p: ClearAirPlan, dt: number): number => 1 - Math.exp(-dt / p.settleS);

/** Which blocks need full detail: 1 for each that does, block columns by layer. */
export class ClearAirMask {
  readonly plan: ClearAirPlan;
  readonly bx: number;
  readonly by: number;
  readonly on: Uint8Array;
  private readonly seen: Uint8Array;
  private age = 0;

  constructor(private readonly grid: Grid3D, plan: ClearAirPlan) {
    this.plan = plan;
    this.bx = blocksAlong(grid.nx, plan.block);
    this.by = blocksAlong(grid.ny, plan.block);
    this.on = new Uint8Array(this.bx * this.by * grid.nz);
    this.seen = new Uint8Array(this.on.length);
  }

  /** Look again if it is time. `openK` is the first layer above painted ground. */
  follow(f: SimFields, openK?: Uint16Array | null): void {
    if (this.age++ % this.plan.every === 0) this.look(f, openK);
  }

  look(f: SimFields, openK?: Uint16Array | null): void {
    const { nx, ny, nz, lv } = this.grid;
    const { bx, by, plan, seen, on } = this;
    const nxny = nx * ny;
    const layer = bx * by;
    const wet = plan.cloud * 1e-3;
    const flags = new Uint8Array(nz);
    for (let q = 0; q < by; q++) {
      for (let p = 0; p < bx; p++) {
        const i1 = Math.min(nx, (p + 1) * plan.block);
        const j1 = Math.min(ny, (q + 1) * plan.block);
        let cloudAbove = false;
        for (let k = nz - 1; k >= 0; k--) {
          let water = 0;
          let draft = 0;
          let low = Infinity;
          let high = -Infinity;
          let ground = false;
          for (let j = q * plan.block; j < j1; j++) {
            for (let i = p * plan.block; i < i1; i++) {
              const ij = i + nx * j;
              const id = ij + k * nxny;
              water = Math.max(water, f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id]);
              draft = Math.max(draft, Math.abs(f.w[id]), Math.abs(f.w[id + nxny]));
              low = Math.min(low, f.theta[id]);
              high = Math.max(high, f.theta[id]);
              if (openK && openK[ij] > 0 && k < openK[ij] + 2) ground = true;
            }
          }
          cloudAbove ||= water > wet;
          flags[k] = water > wet || draft > plan.lift || high - low > plan.heat || ground || (plan.under && cloudAbove) ? 1 : 0;
        }
        const col = p + bx * q;
        let last = -Infinity;
        for (let k = 0; k < nz; k++) {
          if (flags[k]) last = lv.zc[k];
          seen[col + k * layer] = lv.zc[k] - last <= plan.depthM ? 1 : 0;
        }
        last = Infinity;
        for (let k = nz - 1; k >= 0; k--) {
          if (flags[k]) last = lv.zc[k];
          if (last - lv.zc[k] <= plan.depthM) seen[col + k * layer] = 1;
        }
      }
    }
    const m = marginBlocks(this.grid, plan);
    const wrap = this.grid.wrap;
    const near = (a: number, n: number) => (wrap ? (a + 8 * n) % n : Math.min(n - 1, Math.max(0, a)));
    for (let k = 0; k < nz; k++) {
      const none = plan.topM > 0 && lv.zc[k] > plan.topM;
      for (let q = 0; q < by; q++) {
        for (let p = 0; p < bx; p++) {
          let any = 0;
          for (let dq = -m; dq <= m && !any && !none; dq++) {
            for (let dp = -m; dp <= m && !any; dp++) any = seen[near(p + dp, bx) + bx * near(q + dq, by) + k * layer];
          }
          on[p + bx * q + k * layer] = any;
        }
      }
    }
  }

  /** Share of the map with full detail. */
  share(): number {
    let sum = 0;
    for (const v of this.on) sum += v;
    return sum / this.on.length;
  }
}

/** Numbers 51 to 59 of the uniform block of the kernels. */
export function clearAirParams(g: Grid3D, dt: number): number[] {
  const p = g.clearAir;
  if (!p) return [0, 0, 0, 0, 0, 0, 0, 0, 0];
  return [
    p.block, settleShare(p, dt), p.topM > 0 ? p.topM : 1e9,
    p.cloud * 1e-3, p.lift, p.heat, p.under ? 1 : 0, marginBlocks(g, p), p.depthM,
  ];
}

/** ClearAirMask.look() on the graphics card, in two goes: what each block column holds, then the margin sideways. */
export const seekDetailWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> warm: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> cold: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> w: array<f32>;
@group(1) @binding(3) var<storage, read_write> seen: array<f32>;
${landWgsl(4)}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let b = i32(par.block);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  let p = i32(id.x);
  let q = i32(id.y);
  let bx = (nx + b - 1) / b;
  let by = (ny + b - 1) / b;
  if (p >= bx || q >= by) { return; }
  let col = p + bx * q;
  let layer = bx * by;
  var cloudAbove = false;
  var last = 1e9;
  for (var k = nz - 1; k >= 0; k = k - 1) {
    var water = 0.0;
    var draft = 0.0;
    var low = 1e9;
    var high = -1e9;
    var ground = false;
    for (var j = q * b; j < min(ny, (q + 1) * b); j = j + 1) {
      for (var i = p * b; i < min(nx, (p + 1) * b); i = i + 1) {
        let c = i + nx * (j + ny * k);
        let a = warm[c];
        water = max(water, a.z + a.w + dot(cold[c], vec4<f32>(1.0)));
        draft = max(draft, max(abs(w[c]), abs(w[c + nx * ny])));
        low = min(low, a.x);
        high = max(high, a.x);
        let open = floorAt(i + nx * j);
        ground = ground || (open > 0 && k < open + 2);
      }
    }
    cloudAbove = cloudAbove || water > par.seeCloud;
    let flag = water > par.seeCloud || draft > par.seeLift || high - low > par.seeHeat || ground || (par.underCloud > 0.5 && cloudAbove);
    let z = par.lev[k].w;
    last = select(last, z, flag);
    // 2 where it was found, 1 below it.
    seen[col + k * layer] = select(select(0.0, 1.0, last - z <= par.depth), 2.0, flag);
  }
  last = -1e9;
  for (var k = 0; k < nz; k = k + 1) {
    let z = par.lev[k].w;
    let was = seen[col + k * layer];
    last = select(last, z, was > 1.5);
    seen[col + k * layer] = select(min(was, 1.0), 1.0, z - last <= par.depth);
  }
}
`;

export const spreadDetailWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> seen: array<f32>;
@group(1) @binding(1) var<storage, read_write> mask: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let b = i32(par.block);
  let bx = (i32(par.nx) + b - 1) / b;
  let by = (i32(par.ny) + b - 1) / b;
  let p = i32(id.x);
  let q = i32(id.y);
  let k = i32(id.z);
  if (p >= bx || q >= by || k >= i32(par.nz)) { return; }
  let m = i32(par.margin);
  var any_ = 0.0;
  for (var dq = -m; dq <= m; dq = dq + 1) {
    for (var dp = -m; dp <= m; dp = dp + 1) {
      any_ = max(any_, seen[nearCell(p + dp, bx) + bx * (nearCell(q + dq, by) + by * k)]);
    }
  }
  mask[p + bx * (q + by * k)] = select(any_, 0.0, par.lev[k].w > par.coarseFrom);
}
`;

/** Is full detail wanted at a cell? Needs mask and par of the main block. */
export const detailAtWgsl = /* wgsl */ `
fn detailAt(i: i32, j: i32, k: i32) -> f32 {
  let b = max(1, i32(par.block));
  let bx = (i32(par.nx) + b - 1) / b;
  let by = (i32(par.ny) + b - 1) / b;
  return mask[i / b + bx * (j / b + by * k)];
}
`;

/** For the kernel that works out the wind at every block-th face. n: faces along x and y. */
export const anchorWgsl = /* wgsl */ `
${detailAtWgsl}
fn anchors(n: i32) -> i32 {
  let b = max(1, i32(par.block));
  return (n - 1 + b - 1) / b + 1;
}
/** Some block that leans on point p, q is clear. */
fn anchorUsed(p: i32, q: i32, k: i32) -> bool {
  let b = max(1, i32(par.block));
  let i0 = clamp((p - 1) * b, 0, i32(par.nx) - 1);
  let i1 = clamp(p * b, 0, i32(par.nx) - 1);
  let j0 = clamp((q - 1) * b, 0, i32(par.ny) - 1);
  let j1 = clamp(q * b, 0, i32(par.ny) - 1);
  return min(min(detailAt(i0, j0, k), detailAt(i1, j0, k)), min(detailAt(i0, j1, k), detailAt(i1, j1, k))) < 0.5;
}
`;

/** For the kernel of every face: the wind of clear air, between the points worked out. */
export const betweenAnchorsWgsl = (name: string) => /* wgsl */ `
${detailAtWgsl}
fn betweenAnchors(n: vec3<i32>, i: i32, j: i32, k: i32) -> f32 {
  let b = max(1, i32(par.block));
  let p = i / b;
  let q = j / b;
  let ax = (n.x - 1 + b - 1) / b + 1;
  let ay = (n.y - 1 + b - 1) / b + 1;
  let i0 = p * b;
  let j0 = q * b;
  let i1 = min(i0 + b, n.x - 1);
  let j1 = min(j0 + b, n.y - 1);
  let f = vec2<f32>(f32(i - i0) / f32(max(1, i1 - i0)), f32(j - j0) / f32(max(1, j1 - j0)));
  let p1 = min(p + 1, ax - 1);
  let q1 = min(q + 1, ay - 1);
  let plane = n.x * n.y * k;
  let level = ax * ay * k;
  let keep = 1.0 - par.settle;
  let c00 = coarse[p + ax * q + level] - keep * ${name}[i0 + n.x * j0 + plane];
  let c10 = coarse[p1 + ax * q + level] - keep * ${name}[i1 + n.x * j0 + plane];
  let c01 = coarse[p + ax * q1 + level] - keep * ${name}[i0 + n.x * j1 + plane];
  let c11 = coarse[p1 + ax * q1 + level] - keep * ${name}[i1 + n.x * j1 + plane];
  return keep * ${name}[i + n.x * j + plane] + mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}
`;
