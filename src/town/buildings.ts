/**
 * What stands on the land between the streets: houses, towers, sheds, gardens and car parks.
 * Every building is a handful of simple solids; walls, windows and tiles are drawn on them by the shader.
 */
import { dice, type SuburbKind, type TownSpec, type TownStyle } from "./specs";
import { HOLD } from "./harm";
import { FLAT, type Block, type Ground, type TownCell } from "./plan";

export const SHAPES = ["box", "gable", "hip", "drum", "taper"] as const;
export type Shape = (typeof SHAPES)[number];

/** What a solid is made of; the shader draws each its own way. */
export const M = {
  plain: 0,
  house: 1,
  flats: 2,
  glass: 3,
  office: 4,
  shop: 5,
  shed: 6,
  plant: 7,
  car: 8,
  carGlass: 9,
  terrace: 10,
  mill: 11,
  lamp: 12,
  tiles: 13,
  metal: 14,
  signal: 15,
  concrete: 16,
} as const;

/** What a piece of ground is covered with. Below 20 are roads, see roadMesh.ts. */
export const SURFACE = {
  lawn: 20,
  garden: 21,
  paving: 22,
  concrete: 23,
  parking: 24,
  park: 25,
  drive: 26,
  pool: 27,
  yard: 28,
  gardenPath: 29,
} as const;

/** Numbers per solid: x, y, z, turn, width, height, depth, material, colour, seed, depth of its foot in the ground, height of its foot over the street, then the x and z of what it belongs to, how that stands up to wind (HOLD), and a lean. */
export const PART = 16;

type Rgb = [number, number, number];
export const pack = (c: Rgb, k = 1): number => {
  const b = (v: number) => Math.min(255, Math.max(0, Math.round(v * k * 255)));
  return b(c[0]) * 65536 + b(c[1]) * 256 + b(c[2]);
};

export interface GroundPatch {
  kind: number;
  /** Rows of points across it: x, z pairs, `across` + 1 per row. */
  pts: number[];
  across: number;
  /** Its size, m. */
  w: number;
  d: number;
  /** Which of several covers lies on top. */
  layer: number;
  seed: number;
}

export interface TownTree {
  x: number;
  z: number;
  /** m */
  h: number;
  /** 0 to 1 */
  seed: number;
}

export interface Built {
  parts: Record<Shape, number[]>;
  patches: GroundPatch[];
  trees: TownTree[];
  /** Middle, half width and depth, and turn of every building, for keeping people out of walls. */
  footprints: number[];
  homes: number;
}

export function emptyBuilt(): Built {
  return { parts: { box: [], gable: [], hip: [], drum: [], taper: [] }, patches: [], trees: [], footprints: [], homes: 0 };
}

const WALLS: Record<Exclude<TownStyle, "mixed">, Rgb[]> = {
  brick: [[0.3, 0.13, 0.085], [0.36, 0.17, 0.105], [0.25, 0.11, 0.08], [0.4, 0.27, 0.18], [0.33, 0.21, 0.15]],
  modern: [[0.6, 0.6, 0.58], [0.44, 0.45, 0.45], [0.2, 0.21, 0.22], [0.55, 0.49, 0.41], [0.66, 0.64, 0.6]],
  timber: [[0.62, 0.63, 0.6], [0.36, 0.45, 0.5], [0.56, 0.5, 0.34], [0.36, 0.42, 0.33], [0.5, 0.3, 0.24], [0.66, 0.64, 0.56]],
  sandstone: [[0.52, 0.4, 0.25], [0.58, 0.47, 0.32], [0.46, 0.34, 0.21], [0.6, 0.52, 0.4]],
};
const ALL_WALLS = Object.values(WALLS).flat();
const TILES: Rgb[] = [[0.31, 0.115, 0.065], [0.24, 0.095, 0.06], [0.085, 0.085, 0.09], [0.15, 0.145, 0.14], [0.17, 0.1, 0.07], [0.11, 0.12, 0.135]];
const SHEETS: Rgb[] = [[0.34, 0.36, 0.37], [0.13, 0.15, 0.17], [0.44, 0.44, 0.42], [0.2, 0.25, 0.22], [0.29, 0.13, 0.1]];
const SHEDS: Rgb[] = [[0.5, 0.51, 0.5], [0.58, 0.57, 0.53], [0.28, 0.34, 0.4], [0.34, 0.36, 0.33], [0.42, 0.32, 0.24], [0.62, 0.62, 0.62]];
const GLASS: Rgb[] = [[0.05, 0.085, 0.11], [0.045, 0.075, 0.08], [0.075, 0.08, 0.09], [0.05, 0.06, 0.1], [0.09, 0.08, 0.065]];
const STONE: Rgb[] = [[0.46, 0.44, 0.4], [0.36, 0.35, 0.34], [0.5, 0.45, 0.37], [0.29, 0.25, 0.22], [0.42, 0.33, 0.26], [0.58, 0.57, 0.54]];
export const CARS: Rgb[] = [[0.6, 0.61, 0.62], [0.035, 0.036, 0.04], [0.28, 0.29, 0.31], [0.68, 0.68, 0.67], [0.3, 0.03, 0.03], [0.04, 0.09, 0.22], [0.16, 0.17, 0.18], [0.1, 0.14, 0.11], [0.42, 0.38, 0.3]];
const SIGNS: Rgb[] = [[0.5, 0.05, 0.04], [0.05, 0.16, 0.42], [0.06, 0.3, 0.14], [0.62, 0.36, 0.03], [0.1, 0.1, 0.11], [0.62, 0.62, 0.6]];
const GREY: Rgb = [0.32, 0.32, 0.31];

/** Puts solids on a plot. Local x runs along the street, z away from it. */
class Plot {
  /** Ground under the middle, m. */
  y = 0;
  constructor(
    private readonly out: Built,
    readonly x: number,
    readonly z: number,
    readonly yaw: number,
    private readonly ground: Ground,
  ) {
    this.y = ground.height(x, z);
  }

  /** What is added from now on stands or falls together: how firm it is, and its middle. */
  hold = HOLD.house as number;
  private foot: [number, number] = [0, 0];
  firm(hold: number, lx: number, lz: number): void {
    this.hold = hold;
    this.foot = this.spot(lx, lz);
  }

  spot(lx: number, lz: number): [number, number] {
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    return [this.x + lx * c - lz * s, this.z + lx * s + lz * c];
  }

  /** `up`: height of its foot over the ground. Solids on the ground reach down into a slope. */
  add(shape: Shape, lx: number, lz: number, w: number, h: number, d: number, up: number, mat: number, color: number, seed = 0, turn = 0): void {
    const [x, z] = this.spot(lx, lz);
    const sink = up > 0.01 ? 0 : 0.4 + this.fall(Math.max(w, d) / 2);
    this.out.parts[shape].push(x, this.y + up - sink, z, this.yaw + turn, w, h + sink, d, mat, color, seed, sink, up, this.foot[0], this.foot[1], this.hold, 0);
  }

  private fallen = -1;
  private fall(r: number): number {
    if (this.fallen >= 0) return this.fallen;
    let low = 0;
    for (const [a, b] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const [x, z] = this.spot(a * r, b * r);
      low = Math.max(low, this.y - this.ground.height(x, z));
    }
    return (this.fallen = low);
  }

  /** A flat patch of ground. */
  patch(kind: number, lx: number, lz: number, w: number, d: number, layer: number, seed = 0): void {
    const cols = Math.max(1, Math.ceil(w / 40));
    const rows = Math.max(1, Math.ceil(d / 40));
    const pts: number[] = [];
    for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) pts.push(...this.spot(lx - w / 2 + (w * c) / cols, lz - d / 2 + (d * r) / rows));
    this.out.patches.push({ kind, pts, across: cols, w, d, layer, seed });
  }

  /** A fence along the longer of its two sides, in steps where the ground slopes. */
  fence(lx: number, lz: number, w: number, h: number, d: number, color: number): void {
    const along = w > d;
    const long = along ? w : d;
    const at = (q: number): [number, number] => (along ? [lx + q * long, lz] : [lx, lz + q * long]);
    const high = (q: number) => this.ground.height(...this.spot(...at(q)));
    const n = Math.min(12, Math.max(1, Math.ceil((Math.abs(high(-0.5) - high(0)) + Math.abs(high(0.5) - high(0))) / 0.4)));
    for (let k = 0; k < n; k++) {
      const [x, z] = this.spot(...at((k + 0.5) / n - 0.5));
      const y = high((k + 0.5) / n - 0.5);
      this.out.parts.box.push(x, y - 0.4, z, this.yaw, along ? long / n : w, h + 0.4, along ? d : long / n, M.plain, color, 0.5, 0.4, 0, x, z, HOLD.fence, 0);
    }
  }

  tree(lx: number, lz: number, h: number, seed: number): void {
    const [x, z] = this.spot(lx, lz);
    this.out.trees.push({ x, z, h, seed });
  }

  footprint(lx: number, lz: number, w: number, d: number): void {
    const [x, z] = this.spot(lx, lz);
    this.out.footprints.push(x, z, w / 2, d / 2, this.yaw);
  }
}

/** A parked car. */
export function addCar(parts: Built["parts"], x: number, y: number, z: number, yaw: number, r: number): void {
  const color = pack(CARS[Math.floor(r * 997) % CARS.length]);
  const van = (r * 53) % 1 > 0.84;
  const len = van ? 5.1 : 4.1 + ((r * 91) % 1) * 0.7;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  parts.box.push(x, y + 0.03, z, yaw, len, van ? 1.2 : 0.87, 1.82, M.car, color, r, 0, 0.03, x, z, HOLD.car, 0);
  const back = van ? -0.25 : -0.2;
  parts.taper.push(x + back * c, y + (van ? 1.23 : 0.9), z + back * s, yaw, len * (van ? 0.86 : 0.58), van ? 0.85 : 0.56, 1.7, M.carGlass, color, r, 0, 0.9, x, z, HOLD.car, 0);
}

const STOREY = 3.1;

export interface BuildOptions {
  town: TownSpec;
  ground?: Ground;
  /** Distance to the nearest drawn road, up to `most`, m. */
  clear: (x: number, z: number, most: number) => number;
}

/** Everything that stands in one cell of a town. The same cell always comes out the same. */
export function buildCell(cell: TownCell, o: BuildOptions, out: Built = emptyBuilt()): Built {
  const { town } = o;
  const ground = o.ground ?? FLAT;
  const rnd = dice(cell.seed);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(rnd() * all.length) % all.length];
  const between = (a: number, b: number) => a + (b - a) * rnd();
  const style = () => (town.style === "mixed" ? pick(ALL_WALLS) : pick(WALLS[town.style]));
  const density = town.density * (cell.suburb?.density ?? 1);
  const tallness = cell.suburb?.height ?? 1;
  const lush = town.trees;
  const kind: SuburbKind = cell.kind;

  /** Lays a cover over a whole block. */
  const cover = (b: Block, surface: number, grow = 0) => {
    const s0 = b.s0 + (b.gap[0] - grow) / cell.w;
    const s1 = b.s1 - (b.gap[1] - grow) / cell.w;
    const t0 = b.t0 + (b.gap[2] - grow) / cell.h;
    const t1 = b.t1 - (b.gap[3] - grow) / cell.h;
    const w = (s1 - s0) * cell.w;
    const d = (t1 - t0) * cell.h;
    if (w < 4 || d < 4) return;
    const cols = Math.max(1, Math.ceil(w / 28));
    const rows = Math.max(1, Math.ceil(d / 28));
    const pts: number[] = [];
    for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) pts.push(...cell.at(s0 + ((s1 - s0) * c) / cols, t0 + ((t1 - t0) * r) / rows));
    out.patches.push({ kind: surface, pts, across: cols, w, d, layer: 0, seed: rnd() });
  };

  /** Plots of a given width along both long sides of a block, `deep` metres from the kerb to the back fence. */
  const plots = (b: Block, width: () => number, f: (p: Plot, w: number, deep: number, corner: boolean) => void, sides = 2) => {
    const w = (b.s1 - b.s0) * cell.w - b.gap[0] - b.gap[1];
    const d = (b.t1 - b.t0) * cell.h - b.gap[2] - b.gap[3];
    const along = w >= d;
    const long = along ? w : d;
    const deep = (along ? d : w) / sides;
    if (long < 9 || deep < 9) return;
    for (let side = 0; side < sides; side++) {
      let at = 1.5;
      for (let guard = 0; guard < 200; guard++) {
        let own = width();
        const left = long - 1.5 - at;
        if (left < own * 0.75) break;
        if (left < own * 1.6) own = left;
        const mid = at + own / 2;
        const corner = at < 2 || at + own > long - 2;
        at += own;
        const spot = (a: number, inward: number): [number, number] =>
          along
            ? cell.at(b.s0 + (b.gap[0] + a) / cell.w, side ? b.t1 - (b.gap[3] + inward) / cell.h : b.t0 + (b.gap[2] + inward) / cell.h)
            : cell.at(side ? b.s1 - (b.gap[1] + inward) / cell.w : b.s0 + (b.gap[0] + inward) / cell.w, b.t0 + (b.gap[2] + a) / cell.h);
        const [x, z] = spot(mid, 0);
        const [ax, az] = spot(mid - 2, 0);
        const [bx, bz] = spot(mid + 2, 0);
        const [ix, iz] = spot(mid, 4);
        let tx = bx - ax;
        let tz = bz - az;
        // Local z points into the plot.
        if ((ix - x) * -tz + (iz - z) * tx < 0) {
          tx = -tx;
          tz = -tz;
        }
        const [mx, mz] = spot(mid, deep * 0.4);
        const need = Math.max(own, deep * 0.7) * 0.5 + 1;
        if (o.clear(mx, mz, need + 1) < need) continue;
        f(new Plot(out, x, z, Math.atan2(tz, tx), ground), own, deep, corner);
      }
    }
  };

  const house = (p: Plot, w: number, deep: number, modern: boolean) => {
    const wall = pack(style(), between(0.85, 1.1));
    const front = between(5, Math.min(8, deep * 0.28));
    const two = rnd() < (modern ? 0.55 : 0.28) * tallness;
    const bw = Math.min(w - 3.2, between(9.5, 14.5));
    const bd = Math.min(deep - front - 4, between(8, 11));
    if (bw < 6 || bd < 6) return;
    const garage = w - bw > 6.6 || rnd() < 0.4;
    const side = rnd() < 0.5 ? 1 : -1;
    const lx = -side * Math.max(0, (w - bw) / 2 - (garage && w - bw > 6.6 ? 1.2 : between(1, 2)));
    const h = two ? 5.7 : 2.9;
    const seed = rnd();
    const sheet = town.style === "modern" || rnd() < 0.32;
    const roof = pack(sheet ? pick(SHEETS) : pick(TILES), between(0.85, 1.1));
    const mat = sheet ? M.metal : M.tiles;
    const lz = front + bd / 2;
    p.firm(HOLD.house, lx, lz);
    p.add("box", lx, lz, bw, h, bd, 0, M.house, wall, seed);
    const eave = 0.55;
    const pitch = between(0.36, 0.5);
    const hip = rnd() < 0.55;
    if (modern && rnd() < 0.25) p.add("box", lx, lz, bw + 0.7, 0.28, bd + 0.7, h, M.plain, pack(GREY, 1.3), seed);
    else if (bw >= bd) p.add(hip ? "hip" : "gable", lx, lz, bw + eave * 2, (bd / 2 + eave) * pitch * 1.25, bd + eave * 2, h, mat, roof, seed);
    else p.add(hip ? "hip" : "gable", lx, lz, bd + eave * 2, (bw / 2 + eave) * pitch * 1.25, bw + eave * 2, h, mat, roof, seed, Math.PI / 2);
    // A wing toward the street makes most houses an L.
    if (bw > 10 && rnd() < 0.62) {
      const ww = between(4.2, 5.6);
      const wd = between(2, Math.min(4, front - 2));
      const wx = lx + (rnd() < 0.5 ? 1 : -1) * (bw / 2 - ww / 2 - 0.3);
      p.add("box", wx, front - wd / 2 + 0.3, ww, 2.9, wd + 0.6, 0, M.house, wall, seed + 0.3);
      p.add("gable", wx, front - wd / 2 + 1.6, wd + 4.2, (ww / 2 + 0.4) * pitch * 1.25, ww + 0.8, 2.9, mat, roof, seed, Math.PI / 2);
    } else if (rnd() < 0.6) {
      // A porch on posts.
      const pw = bw * between(0.35, 0.8);
      p.add("box", lx, front - 1.1, pw, 0.16, 2.4, 2.55, M.metal, roof, seed);
      for (const q of [-1, 1]) p.add("box", lx + q * (pw / 2 - 0.15), front - 2.1, 0.14, 2.55, 0.14, 0, M.plain, pack([0.62, 0.62, 0.6]));
    }
    if (!sheet && rnd() < 0.4) p.add("box", lx + bw * between(-0.35, 0.35), lz + bd * 0.18, 0.75, 1.9, 0.6, h + 0.6, M.mill, pack([0.27, 0.13, 0.09]), seed);
    if (rnd() < 0.24) p.add("box", lx + bw * 0.2, lz + bd * 0.32, 3.4, 0.08, 1.8, h + bd * 0.14 * pitch * 2.2, M.carGlass, pack([0.02, 0.025, 0.05]), seed);
    p.footprint(lx, lz, bw, bd);
    out.homes++;
    // Drive, garage and car.
    const gx = lx + side * (bw / 2 + 2.4);
    const inside = Math.abs(gx) + 1.9 > w / 2;
    const dx = inside ? lx + side * (bw / 2 - 2) : gx;
    p.patch(SURFACE.drive, dx, (front + 0.2) / 2 - 1.2, 3.1, front + 2.6, 1, rnd());
    if (garage && !inside) {
      p.add("box", gx, front + 3.6, 3.9, 2.5, 6.2, 0, M.shed, pack([0.55, 0.55, 0.53]), seed);
      p.add("gable", gx, front + 3.6, 6.8, 1.1, 4.5, 2.5, mat, roof, seed, Math.PI / 2);
    }
    if (rnd() < town.cars * 0.85) {
      const [cx, cz] = p.spot(dx, front - 2.9);
      addCar(out.parts, cx, p.y + 0.12, cz, p.yaw + Math.PI / 2, rnd());
    }
    p.patch(SURFACE.gardenPath, lx, front / 2, 1.1, front, 1, rnd());
    // Back garden.
    const back = front + bd;
    const room = deep - back;
    if (room > 6 && rnd() < 0.2) {
      const pw = Math.min(w - 4, between(6, 9));
      p.patch(SURFACE.paving, side * between(0, 1.5), back + room * 0.55, pw + 2.2, 6, 1, rnd());
      p.patch(SURFACE.pool, side * 0.5, back + room * 0.55, pw, 3.8, 2, rnd());
    } else if (room > 6 && rnd() < 0.45) {
      const sx = side * (w / 2 - 2.6);
      p.add("box", sx, deep - 2.4, 3, 2.1, 2.4, 0, M.shed, pack(pick(SHEDS)), rnd());
      p.add("gable", sx, deep - 2.4, 3.2, 0.5, 2.7, 2.1, M.metal, pack(pick(SHEETS)), rnd());
    }
    // Paling fences to the neighbour and at the back.
    const fence = pack([0.24, 0.18, 0.13], between(0.8, 1.2));
    if (rnd() < 0.85) p.fence(w / 2, front + (deep - front) / 2, 0.09, 1.7, deep - front - 0.4, fence);
    if (rnd() < 0.85) p.fence(0, deep - 0.1, w, 1.7, 0.09, fence);
    for (let k = 0; k < 4; k++) {
      if (rnd() > lush) continue;
      const rear = k > 0;
      p.tree(between(-0.42, 0.42) * w, rear ? between(back + 2, Math.max(back + 2.5, deep - 1.5)) : between(1.5, front - 2.2), between(3, rear ? 10 : 7), rnd());
    }
  };

  const terrace = (p: Plot, w: number, deep: number) => {
    const units = Math.max(2, Math.round(w / 6));
    const uw = w / units;
    const h = STOREY * (rnd() < 0.75 ? 2 : 3) * Math.max(0.6, Math.min(1.4, tallness));
    const front = between(1.6, 3);
    const d = Math.min(11, deep - front - 5);
    if (d < 6) return;
    const wall = style();
    const roof = pack(pick(TILES), between(0.8, 1.1));
    const seed = rnd();
    p.firm(HOLD.house, 0, front + d / 2);
    for (let q = 0; q < units; q++) {
      const lx = -w / 2 + uw * (q + 0.5);
      p.add("box", lx, front + d / 2, uw - 0.05, h, d, 0, M.terrace, pack(rnd() < 0.35 ? style() : wall, between(0.85, 1.12)), seed + q * 0.13);
      p.add("box", lx, front + d + 2, uw * 0.6, 2.8, 4, 0, M.house, pack(wall, 0.9), rnd());
      if (rnd() < 0.8) p.add("box", lx + uw / 2 - 0.35, front + d * 0.5, 0.6, h * 0.12 + 2.9, 1.1, h, M.mill, pack([0.27, 0.13, 0.09]), rnd());
      p.add("box", lx + uw / 2, front / 2, 0.12, 0.95, front, 0, M.mill, pack(wall, 0.8), rnd());
      out.homes++;
      // A narrow yard behind each house.
      const yard = deep - front - d;
      if (yard > 5) {
        p.fence(lx + uw / 2, front + d + yard / 2, 0.1, 1.8, yard - 0.2, pack([0.22, 0.15, 0.11], 0.8 + 0.4 * rnd()));
        if (yard > 12 && rnd() < 0.55) p.add("box", lx + uw * 0.15, deep - 2.2, uw * 0.55, 2.3, 3, 0, M.shed, pack(GREY, 0.8 + 0.6 * rnd()), rnd());
      }
      if (rnd() < lush * 0.6) p.tree(lx, between(front + d + 5, deep - 1), between(3, 7), rnd());
    }
    p.fence(0, deep - 0.1, w, 1.8, 0.1, pack([0.22, 0.15, 0.11]));
    p.add("gable", 0, front + d / 2, w + 0.1, d * 0.25, d + 0.7, h, M.tiles, roof, seed);
    p.footprint(0, front + d / 2, w, d);
  };

  const flats = (p: Plot, w: number, deep: number) => {
    const floors = Math.max(3, Math.round(between(4, 9) * tallness));
    const front = between(2, 4);
    const bw = w - between(3, 7);
    const bd = Math.min(deep - front - 3, between(14, 19));
    if (bw < 9 || bd < 8) return;
    const h = floors * STOREY + 0.8;
    const shops = rnd() < 0.3;
    const seed = rnd();
    const wall = pack(rnd() < 0.5 ? style() : pick(STONE), between(0.9, 1.15));
    p.firm(floors > 5 ? HOLD.tower : HOLD.block, 0, front + bd / 2);
    if (shops) p.add("box", 0, front + bd / 2, bw + 0.4, 4, bd + 0.4, 0, M.shop, wall, seed);
    p.add("box", 0, front + bd / 2, bw, h, bd, 0, M.flats, wall, seed);
    if (rnd() < 0.5) p.add("box", 0, front + bd / 2 + 0.8, bw - 4, STOREY, bd - 4, h, M.glass, pack(pick(GLASS), 1.3), seed);
    roofBits(p, 0, front + bd / 2, bw, bd, h, seed);
    p.footprint(0, front + bd / 2, bw, bd);
    out.homes += floors * Math.round(bw / 9);
    for (let k = 0; k < 5; k++) if (rnd() < lush) p.tree(between(-0.45, 0.45) * w, rnd() < 0.4 ? 1.2 : between(front + bd + 2, deep), between(4, 10), rnd());
  };

  const roofBits = (p: Plot, lx: number, lz: number, w: number, d: number, h: number, seed: number) => {
    const n = 1 + Math.floor(rnd() * 3);
    p.add("box", lx + w * between(-0.15, 0.15), lz + d * between(-0.1, 0.1), Math.min(6, w * 0.3), 3, Math.min(5, d * 0.35), h, M.plain, pack(GREY, 1.2), seed);
    for (let k = 0; k < n; k++) p.add("box", lx + w * between(-0.38, 0.38), lz + d * between(-0.36, 0.36), between(1.6, 3.4), between(1, 1.8), between(1.4, 2.6), h, M.plant, pack([0.42, 0.43, 0.43]), rnd());
  };

  /** Middle of the busiest suburb nearby, which the tallest towers stand closest to. */
  const core = cell.suburb ? { x: cell.suburb.x, y: cell.suburb.y, r: cell.suburb.radius } : { x: 0, y: 0, r: town.radius * 0.2 };
  const tower = (p: Plot, w: number, d: number, lz: number, far: number) => {
    const most = town.tallest * tallness;
    const lift = Math.pow(Math.max(0, 1 - 0.8 * far), 1.5);
    const h = Math.max(10, Math.min(most, most * lift * between(0.35, 1.02) + between(8, 26) * Math.min(1, most / 60)));
    const seed = rnd();
    const slim = h > 55;
    const base = slim ? between(9, 17) : 0;
    const shine = rnd() < (town.style === "modern" ? 0.75 : town.style === "mixed" ? 0.5 : 0.28);
    const mat = shine && h > 26 ? M.glass : M.office;
    const color = pack(mat === M.glass ? pick(GLASS) : rnd() < 0.6 ? pick(STONE) : style(), between(0.85, 1.2));
    const stone = pack(pick(STONE), between(0.85, 1.1));
    p.firm(h > 20 ? HOLD.tower : HOLD.block, 0, lz);
    p.add("box", 0, lz, w, 4.6, d, 0, M.shop, stone, seed);
    if (slim) p.add("box", 0, lz, w - 0.3, base - 4.6, d - 0.3, 4.6, M.office, stone, seed);
    const foot = slim ? base : 4.6;
    let tw = slim ? w * between(0.62, 0.8) : w - 0.3;
    let td = slim ? d * between(0.62, 0.8) : d - 0.3;
    let y = foot;
    const steps = h > 110 ? 3 : h > 70 && rnd() < 0.6 ? 2 : 1;
    const round = slim && rnd() < 0.09;
    for (let q = 0; q < steps; q++) {
      const top = q === steps - 1 ? h : foot + ((h - foot) * (q + between(0.75, 1.1))) / steps;
      p.add(round ? "drum" : "box", 0, lz, tw, top - y, round ? tw : td, y, mat, color, seed);
      y = top;
      if (q < steps - 1) {
        tw *= between(0.72, 0.9);
        td *= between(0.72, 0.9);
      }
    }
    // Parapet or crown, then lifts and cooling plant.
    if (slim && rnd() < 0.5) {
      p.add("box", 0, lz, tw * 0.7, between(3, 7), td * 0.7, y, M.plant, pack([0.3, 0.31, 0.32]), seed);
      if (h > 90 && rnd() < 0.6) p.add("taper", 0, lz, 1.6, h * between(0.12, 0.22), 1.6, y + 3, M.concrete, pack([0.5, 0.5, 0.5]), seed);
    } else if (slim && rnd() < 0.25) p.add("taper", 0, lz, tw, tw * between(0.35, 0.8), td, y, mat, color, seed);
    else roofBits(p, 0, lz, tw, td, y, seed);
    p.footprint(0, lz, w, d);
  };

  const parking = (p: Plot, lx: number, lz: number, w: number, d: number) => {
    if (w < 8 || d < 8) return;
    p.patch(SURFACE.parking, lx, lz, w, d, 1, rnd());
    // Bays lie in pairs of rows 17 m apart, as the shader paints them.
    const rows = Math.floor(d / 17);
    for (let r = 0; r < Math.max(1, rows); r++)
      for (const q of [0, 1])
        for (let c = 0; c < Math.floor(w / 2.6); c++) {
          if (rnd() > town.cars * 0.75) continue;
          const [x, z] = p.spot(lx - w / 2 + 2.6 * (c + 0.5), lz - d / 2 + 17 * r + (q ? 14.4 : 2.7));
          if (17 * r + (q ? 17 : 5.4) > d) continue;
          addCar(out.parts, x, ground.height(x, z) + 0.12, z, p.yaw + (rnd() < 0.5 ? 1 : -1) * (Math.PI / 2), rnd());
        }
  };

  const store = (p: Plot, w: number, deep: number) => {
    const strip = w < 45;
    const bd = Math.min(deep * 0.5, strip ? between(14, 20) : between(28, 45));
    const bw = w - 5;
    const h = between(5, 8) * Math.max(0.7, tallness);
    const wall = pack(rnd() < 0.5 ? [0.58, 0.56, 0.52] : style(), between(0.9, 1.1));
    const seed = rnd();
    const lz = deep - bd / 2 - 2;
    p.firm(HOLD.light, 0, lz);
    p.add("box", 0, lz, bw, h, bd, 0, M.shop, wall, seed);
    const sign = pack(pick(SIGNS));
    p.add("box", 0, lz - bd / 2 - 0.2, bw * between(0.3, 0.6), 1.9, 0.5, h - 1, M.lamp, sign, seed, 0);
    p.add("box", 0, lz - bd / 2 - 1.4, bw, 0.25, 2.8, 3.5, M.plain, sign, seed);
    roofBits(p, 0, lz, bw, bd, h, seed);
    p.footprint(0, lz, bw, bd);
    parking(p, 0, (deep - bd - 4) / 2 + 0.5, bw, deep - bd - 6);
    const px = -bw / 2 - 1;
    p.firm(HOLD.pole, px, 1.6);
    p.add("box", px, 1.6, 0.3, 7, 0.3, 0, M.plant, pack(GREY));
    p.add("box", px, 1.6, 2.6, 2, 0.4, 6, M.lamp, sign, seed);
  };

  const works = (p: Plot, w: number, deep: number) => {
    const seed = rnd();
    const bw = w - between(9, 14);
    const bd = Math.min(deep - 18, between(26, 58));
    if (bw < 12 || bd < 12) return;
    const h = between(6.5, 11) * Math.max(0.7, tallness);
    const wall = pack(pick(SHEDS), between(0.85, 1.1));
    const lx = -(w - bw) / 2 + 2.5;
    const lz = deep - bd / 2 - 3;
    const mill = rnd() < 0.22;
    p.firm(mill ? HOLD.block : HOLD.light, lx, lz);
    p.patch(SURFACE.yard, 0, deep / 2, w - 1, deep - 1, 1, rnd());
    if (mill) {
      // An old brick works with a sawtooth roof and a chimney.
      p.add("box", lx, lz, bw, h, bd, 0, M.mill, pack([0.29, 0.135, 0.095], between(0.85, 1.1)), seed);
      const teeth = Math.max(2, Math.round(bw / 9));
      for (let q = 0; q < teeth; q++) p.add("gable", lx - bw / 2 + (bw * (q + 0.5)) / teeth, lz, bd, 2.6, bw / teeth, h, M.metal, pack([0.24, 0.25, 0.25]), seed, Math.PI / 2);
      p.add("drum", lx + bw / 2 + 3, lz + bd / 4, 2.6, between(24, 42), 2.6, 0, M.mill, pack([0.3, 0.15, 0.11]), seed);
    } else {
      p.add("box", lx, lz, bw, h, bd, 0, M.shed, wall, seed);
      p.add("gable", lx, lz, Math.max(bw, bd) + 0.4, Math.min(bw, bd) * 0.07 + 0.5, Math.min(bw, bd) + 0.4, h, M.metal, pack([0.46, 0.47, 0.47], between(0.7, 1.1)), seed, bw >= bd ? 0 : Math.PI / 2);
      p.add("box", lx - bw * 0.28, lz - bd / 2 - 2.6, bw * 0.36, 4.2, 5.4, 0, M.office, pack(pick(STONE)), seed);
    }
    p.footprint(lx, lz, bw, bd);
    const tank = rnd();
    const ox = w / 2 - 5;
    if (tank < 0.35)
      for (let q = 0; q < 3; q++) p.add("drum", ox, deep - 7 - q * 9, 7, between(8, 13), 7, 0, M.plain, pack([0.6, 0.6, 0.57]), rnd());
    else
      for (let q = 0; q < 5; q++) if (rnd() < 0.7) p.add("box", ox, deep - 5 - q * 7.2, 2.5, rnd() < 0.4 ? 5.2 : 2.6, 6.1, 0, M.shed, pack(pick(SIGNS), 0.8), rnd());
    parking(p, 0, 9.5, w - 8, Math.min(17, deep - bd - 6));
  };

  const hall = (p: Plot, w: number, deep: number) => {
    const floors = Math.max(2, Math.round(between(2, 6) * tallness));
    const h = floors * 3.8;
    const bw = w * between(0.55, 0.75);
    const bd = Math.min(20, deep * 0.32);
    const wall = pack(town.style === "mixed" ? pick([...STONE, ...WALLS.brick]) : style());
    const seed = rnd();
    const lz = deep * 0.42;
    p.firm(HOLD.block, 0, lz);
    p.add("box", 0, lz, bw, h, bd, 0, M.office, wall, seed);
    const wing = (rnd() < 0.5 ? 1 : -1) * (bw / 2 - 8);
    p.add("box", wing, lz + bd * 0.9, 16, h * 0.75, bd * 1.2, 0, M.office, wall, seed);
    p.add("box", 0, lz - bd / 2 - 1.6, 12, 5, 3.4, 0, M.glass, pack(pick(GLASS), 1.4), seed);
    roofBits(p, 0, lz, bw, bd, h, seed);
    p.footprint(0, lz, bw, bd);
    p.footprint(wing, lz + bd * 0.9, 16, bd * 1.2);
    p.patch(SURFACE.paving, 0, (lz - bd / 2) / 2, 14, lz - bd / 2, 1, rnd());
    parking(p, -w * 0.3, 11, w * 0.32, 17);
    for (let k = 0; k < 14; k++) if (rnd() < lush) p.tree(between(-0.48, 0.48) * w, rnd() < 0.5 ? between(1, 5) : between(lz + bd * 1.7, deep), between(6, 14), rnd());
  };

  for (const b of cell.blocks) {
    const w = (b.s1 - b.s0) * cell.w - b.gap[0] - b.gap[1];
    const d = (b.t1 - b.t0) * cell.h - b.gap[2] - b.gap[3];
    if (w < 8 || d < 8) continue;
    const built = () => rnd() < density;
    switch (kind) {
      case "downtown": {
        cover(b, SURFACE.paving);
        const far = Math.min(1, Math.hypot(...offset(cell, b, core)) / Math.max(1, core.r));
        if (rnd() < 0.05) {
          cover(b, SURFACE.park, -5);
          plots(b, () => 14, (p, _w, deep) => rnd() < 0.9 && p.tree(0, between(4, deep), between(7, 13), rnd()));
          break;
        }
        plots(b, () => between(24, 44), (p, own, deep) => {
          if (!built()) return parking(p, 0, deep / 2, own - 2, deep - 2);
          tower(p, own - between(0.4, 3), deep - between(1, 4), deep / 2 + 0.6, far);
        });
        break;
      }
      case "inner":
        cover(b, SURFACE.lawn);
        plots(b, () => between(24, 40), (p, own, deep) => built() && flats(p, own, deep));
        break;
      case "terrace":
        cover(b, SURFACE.garden);
        plots(b, () => between(24, 48), (p, own, deep) => built() && terrace(p, own - 0.6, deep));
        break;
      case "leafy":
      case "estate": {
        cover(b, SURFACE.garden);
        const own = kind === "leafy" ? () => between(17, 23) : () => between(14, 17.5);
        plots(b, own, (p, ow, deep) => {
          if (built()) house(p, ow, Math.min(deep, 48), kind === "estate" || town.style === "modern");
          else for (let k = 0; k < 4; k++) if (rnd() < lush) p.tree(between(-0.4, 0.4) * ow, between(2, deep - 2), between(5, 11), rnd());
        });
        break;
      }
      case "shops":
        cover(b, SURFACE.concrete);
        plots(b, () => (rnd() < 0.4 ? between(28, 42) : between(55, 90)), (p, own, deep) => (built() ? store(p, own, Math.min(deep, 95)) : parking(p, 0, deep / 2, own - 3, deep - 3)));
        break;
      case "industrial":
        cover(b, SURFACE.lawn);
        plots(b, () => between(44, 80), (p, own, deep) => built() && works(p, own, Math.min(deep, 90)));
        break;
      case "campus":
        cover(b, SURFACE.lawn);
        plots(b, () => between(70, 110), (p, own, deep) => built() && hall(p, own, deep));
        break;
      case "park": {
        cover(b, SURFACE.park);
        const n = Math.round(((w * d) / 330) * (0.35 + lush));
        for (let k = 0; k < n; k++) {
          const s = b.s0 + (b.gap[0] + 2 + (w - 4) * rnd()) / cell.w;
          const t = b.t0 + (b.gap[2] + 2 + (d - 4) * rnd()) / cell.h;
          // Trees in groups with open grass between them.
          const q = Math.sin(s * 11 + cell.seed) * Math.cos(t * 9 + cell.seed * 1.7) + Math.sin(s * 23 - t * 19);
          if (q < 0.1 && Math.min(s - b.s0, b.s1 - s, t - b.t0, b.t1 - t) > 0.07) continue;
          const [x, z] = cell.at(s, t);
          if (o.clear(x, z, 12) > 4) out.trees.push({ x, z, h: between(6, 16), seed: rnd() });
        }
        break;
      }
    }
  }
  // Nothing grows in the middle of a drawn road.
  out.trees = out.trees.filter((t) => o.clear(t.x, t.z, 6) > 2);
  return out;
}

/** From the middle of the core to the middle of a block, m east and north. */
function offset(cell: TownCell, b: Block, core: { x: number; y: number }): [number, number] {
  const [x, z] = cell.at((b.s0 + b.s1) / 2, (b.t0 + b.t1) / 2);
  return [x - cell.midX - core.x, cell.midZ - z - core.y];
}
