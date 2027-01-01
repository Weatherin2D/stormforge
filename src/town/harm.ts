/**
 * What storms do to towns: broken buildings, suburbs without power, and how both are mended.
 *
 * Every town has a fine map of the strongest wind and hail that came to each place and when. The shader
 * works out from it what is broken on every single building, and how far its repair is, so nothing has
 * to be built again. Power is cut and given back suburb by suburb.
 *
 * The winds follow the damage indicators of the enhanced Fujita scale (3 s gusts): a house loses tiles
 * from 33 m/s, its roof at about 58, most walls at about 70, and is swept away past 88.
 */
import { HARMLESS_HAIL, pathGust, pathReach, type Gust, type PathLine, type StormMarks } from "../sim/damage";
import { grainAt } from "../render/land/grain";
import type { TownCell } from "./plan";
import { SUBURB_NAMES, type TownSpec } from "./specs";

/** How a thing stands up to wind, kept with every solid. */
export const HOLD = { house: 0, light: 1, block: 2, tower: 3, pole: 4, car: 5, fence: 6, fixed: 7, debris: 8 } as const;

export interface Limits {
  /** Gusts at which the first and the last of it goes, m/s. */
  glass: [number, number];
  cover: [number, number];
  /** The whole roof goes. */
  roof: number;
  walls: [number, number];
  /** Share of the walls that is left. */
  stub: number;
}
/** For a building of usual strength; each one is up to 15 % weaker or stronger. */
export const LIMITS: Record<"house" | "light" | "block" | "tower", Limits> = {
  house: { glass: [32, 58], cover: [33, 57], roof: 58, walls: [64, 78], stub: 0.22 },
  light: { glass: [32, 54], cover: [31, 50], roof: 52, walls: [57, 70], stub: 0.14 },
  block: { glass: [34, 66], cover: [40, 68], roof: 74, walls: [82, 98], stub: 0.45 },
  tower: { glass: [36, 84], cover: [45, 80], roof: 999, walls: [998, 999], stub: 1 },
};
/** Poles snap, cars roll and fences fall over at these gusts, m/s. */
export const SNAP = { pole: 48, car: 54, fence: 35 } as const;
/** Gusts weaker than this break nothing in a town, m/s. */
export const CALM = 28;

export const REPAIRS = ["fast", "day", "real", "never"] as const;
export type RepairPace = (typeof REPAIRS)[number];
export const asPace = (v: unknown): RepairPace => REPAIRS.find((p) => p === v) ?? "fast";
/** Longest repair of a building, and longest blackout, s. */
const PACE: Record<RepairPace, { build: number; power: number }> = {
  fast: { build: 3600, power: 1500 },
  day: { build: 86400, power: 5 * 3600 },
  real: { build: 150 * 86400, power: 4 * 86400 },
  never: { build: 0, power: Infinity },
};

const ease = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** How far a repair is, 0 to 1. `luck` (0 to 1) says how long this one has to wait; the shader has the same rule. */
export function mended(gust: number, hail: number, age: number, longest: number, luck = 0.5): number {
  if (longest <= 0) return 0;
  const size = Math.max(ease(28, 85, gust), 0.4 * ease(25, 100, hail));
  const all = longest * (0.25 + 0.75 * size) * (0.55 + 0.45 * luck);
  return Math.min(1, Math.max(0, (age / all - 0.15) / 0.85));
}

/** Share of the lines and transformers that a gust brings down. */
const linesDown = (gust: number) => ease(34, 56, gust);

interface Circuit {
  name: string;
  town: number;
  /** Places on the map that it feeds. */
  count: number;
  /** Share of its lines that is down, and the share at which the power fails. */
  down: number;
  weak: number;
  luck: number;
  /** Blackouts: when they began, and how much was broken. */
  cuts: { from: number; load: number }[];
}

interface Tile {
  town: number;
  /** North-west corner, m, and metres per place. */
  x: number;
  z: number;
  cell: number;
  /** First place of it in the maps. */
  col: number;
  row: number;
}

interface Storm {
  lines: PathLine[];
  marks: StormMarks | null;
  spanX: number;
  spanZ: number;
}

export interface TownState {
  name: string;
  suburbs: number;
  dark: string[];
  /** Share of the built-up land with damage that is not mended yet. */
  broken: number;
  /** Strongest gust whose damage still shows, m/s. */
  worst: number;
}

/** Ease of finding a tile: at most this many side by side. */
const ACROSS = 4;

export class TownHarm {
  readonly tiles: Tile[] = [];
  readonly circuits: Circuit[] = [];
  /** Places along a side of a tile. */
  readonly side: number;
  readonly width: number;
  readonly height: number;
  /** Gust (m/s), where it blew to (radians from east toward south), when (s), hail (mm). */
  readonly data: Float32Array;
  /** Which circuit feeds a place, from 1; 0 where nothing is built. */
  readonly wires: Uint16Array;
  /** Goes up with everything new in `data`. */
  rev = 0;
  /** Anything happened at all. */
  hurt = false;
  private pace = PACE.fast;
  private done = new Map<string, number>();
  private readonly anchor = new Map<string, [number, number]>();
  private marks: StormMarks | null = null;
  private job: { storm: Storm; now: number; tile: number; row: number; fresh: Float32Array } | null = null;

  /** `cells` and everything else count from the middle of the view, m east and south. */
  constructor(towns: readonly TownSpec[], cells: readonly TownCell[]) {
    const own = towns.map((_, t) => cells.filter((c) => c.town === t));
    this.side = towns.some((t) => t.radius > 2200) ? 512 : 256;
    const used = own.map((c, t) => ({ c, t })).filter((o) => o.c.length);
    this.width = this.side * Math.max(1, Math.min(ACROSS, used.length));
    this.height = this.side * Math.max(1, Math.ceil(used.length / ACROSS));
    this.data = new Float32Array(this.width * this.height * 4);
    this.wires = new Uint16Array(this.width * this.height);
    used.forEach(({ c, t }, k) => {
      let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const cell of c)
        for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
          const [x, z] = cell.at(a, b);
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x);
          z0 = Math.min(z0, z);
          z1 = Math.max(z1, z);
        }
      const size = Math.max(x1 - x0, z1 - z0) + 80;
      const tile: Tile = { town: t, x: (x0 + x1 - size) / 2, z: (z0 + z1 - size) / 2, cell: size / this.side, col: (k % ACROSS) * this.side, row: Math.floor(k / ACROSS) * this.side };
      this.tiles.push(tile);
      this.wire(tile, towns[t], c);
    });
  }

  private wire(tile: Tile, town: TownSpec, cells: TownCell[]): void {
    const known = new Map<string, number>();
    for (const c of cells) {
      // Land outside the suburbs is shared out between four circuits round the middle.
      const dx = c.x - c.midX;
      const dz = c.z - c.midZ;
      const part = Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? "East" : "West") : dz > 0 ? "South" : "North";
      const key = c.suburb ? `s${c.suburb.id}` : part;
      let id = known.get(key);
      if (!id) {
        const r = grainAt(0.37 * (this.circuits.length + 1), 0.11 * town.seed + 0.5, 0);
        const r2 = ((this.circuits.length + 1) * 0.618034) % 1;
        this.circuits.push({ name: c.suburb ? c.suburb.name || SUBURB_NAMES[c.suburb.kind] : `${part} side`, town: tile.town, count: 0, down: 0, weak: 0.03 + 0.2 * r2 * r2, luck: Math.min(1, Math.max(0, r)), cuts: [] });
        known.set(key, (id = this.circuits.length));
      }
      const steps = Math.ceil((1.3 * Math.max(c.w, c.h)) / tile.cell) + 1;
      for (let i = 0; i <= steps; i++)
        for (let j = 0; j <= steps; j++) {
          const [x, z] = c.at(i / steps, j / steps);
          const s = this.spot(tile, x, z);
          if (s < 0 || this.wires[s]) continue;
          this.wires[s] = id;
          this.circuits[id - 1].count++;
        }
    }
    // Streets at the rim hang on the nearest circuit.
    for (let pass = 0; pass < 2; pass++) {
      const more: [number, number][] = [];
      for (let j = 1; j < this.side - 1; j++)
        for (let i = 1; i < this.side - 1; i++) {
          const s = tile.col + i + this.width * (tile.row + j);
          if (this.wires[s]) continue;
          const near = this.wires[s - 1] || this.wires[s + 1] || this.wires[s - this.width] || this.wires[s + this.width];
          if (near) more.push([s, near]);
        }
      for (const [s, id] of more) this.wires[s] = id;
    }
  }

  private spot(t: Tile, x: number, z: number): number {
    const i = Math.floor((x - t.x) / t.cell);
    const j = Math.floor((z - t.z) / t.cell);
    return i < 0 || j < 0 || i >= this.side || j >= this.side ? -1 : t.col + i + this.width * (t.row + j);
  }

  /** The map that a place lies on. */
  tileAt(x: number, z: number, slack = 0): Tile | null {
    for (const t of this.tiles) {
      const size = this.side * t.cell;
      if (x > t.x - slack && z > t.z - slack && x < t.x + size + slack && z < t.z + size + slack) return t;
    }
    return null;
  }

  /** Everything whole again, and all lights on. */
  clear(): void {
    this.done.clear();
    this.anchor.clear();
    this.marks = null;
    this.job = null;
    if (!this.hurt) return;
    this.data.fill(0);
    for (const c of this.circuits) {
      c.cuts = [];
      c.down = 0;
    }
    this.hurt = false;
    this.rev++;
  }

  /** What is mended by now stays so, whatever the new pace. */
  setPace(p: RepairPace, now: number): void {
    if (this.pace === PACE[p]) return;
    const d = this.data;
    for (let s = 0; this.hurt && s < this.wires.length; s++) {
      const o = s * 4;
      if (!d[o + 2] || now < d[o + 2]) continue;
      const { gust, hail, done } = this.left(s, now);
      if (done <= 0) continue;
      d[o] = gust;
      d[o + 3] = hail;
      d[o + 2] = done < 1 ? Math.max(0.01, now) : 0;
    }
    for (const c of this.circuits) c.cuts = c.cuts.filter((cut) => now < this.back(c, cut));
    this.pace = PACE[p];
    this.rev++;
  }
  get longest(): number {
    return this.pace.build;
  }

  /** Takes in what storms have done since the last time, for about `ms` milliseconds. `now`: time of the run, s. */
  update(storm: Storm, now: number, ms = 2): void {
    const start = performance.now();
    for (const line of storm.lines) {
      const p = line.points[0];
      const old = this.anchor.get(line.key);
      // The map has slid over the ground: what is known lies in the wrong place.
      if (old && Math.hypot(old[0] - p.x, old[1] - p.z) > 20) {
        this.clear();
        return this.update(storm, now, ms);
      }
      if (!old) this.anchor.set(line.key, [p.x, p.z]);
      for (let k = this.done.get(line.key) ?? 1; k < line.points.length; k++) {
        this.stamp(line, k);
        this.done.set(line.key, k + 1);
        if (performance.now() - start > ms) return;
      }
    }
    if (storm.marks && storm.marks !== this.marks && !this.job) {
      this.marks = storm.marks;
      if (strong(storm.marks)) this.job = { storm, now, tile: 0, row: 0, fresh: new Float32Array(this.circuits.length + 1) };
    }
    while (this.job && performance.now() - start < ms) this.sweep(this.job);
  }

  /** Notes wind and hail at a place, if it breaks more than is broken there now. Returns the share of new broken lines. */
  private hit(s: number, speed: number, e: number, so: number, hail: number, t: number): number {
    const d = this.data;
    const o = s * 4;
    const p = d[o + 2] <= t ? mended(d[o], d[o + 3], t - d[o + 2], this.pace.build) : 0;
    const gust = d[o] && p < 1 ? d[o] + (CALM - 4 - d[o]) * p : 0;
    const ice = p < 1 ? d[o + 3] * (1 - p) : 0;
    const windy = speed > CALM && speed > gust + 0.5;
    const icy = hail > HARMLESS_HAIL && hail > ice + 1;
    if (!windy && !icy) return 0;
    if (windy) d[o + 1] = Math.atan2(so, e);
    d[o] = windy ? speed : gust;
    d[o + 3] = Math.max(ice, icy ? hail : 0);
    // Moments of 0 mean "never".
    d[o + 2] = Math.max(0.01, t);
    this.hurt = true;
    return windy ? Math.max(0, linesDown(speed) - linesDown(gust)) : 0;
  }

  private stamp(line: PathLine, k: number): void {
    const a = line.points[k - 1];
    const b = line.points[k];
    const reach = pathReach(line, k);
    const best: Gust = { speed: 0, e: 0, s: 0 };
    const fresh = new Float32Array(this.circuits.length + 1);
    let any = false;
    for (const t of this.tiles) {
      const i0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - reach - t.x) / t.cell));
      const i1 = Math.min(this.side - 1, Math.ceil((Math.max(a.x, b.x) + reach - t.x) / t.cell));
      const j0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - reach - t.z) / t.cell));
      const j1 = Math.min(this.side - 1, Math.ceil((Math.max(a.z, b.z) + reach - t.z) / t.cell));
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          best.speed = 0;
          pathGust(line, k, t.x + (i + 0.5) * t.cell, t.z + (j + 0.5) * t.cell, best);
          if (best.speed <= CALM) continue;
          const s = t.col + i + this.width * (t.row + j);
          fresh[this.wires[s]] += this.hit(s, best.speed, best.e, best.s, 0, b.t);
          any = true;
        }
    }
    if (any) this.rev++;
    this.cut(fresh, b.t);
  }

  /** One row of a town under the strongest gusts and the hail of the grid. */
  private sweep(job: NonNullable<TownHarm["job"]>): void {
    const t = this.tiles[job.tile];
    if (!t) {
      this.rev++;
      this.cut(job.fresh, job.now);
      this.job = null;
      return;
    }
    const m = job.storm.marks!;
    const [u, v, hail] = [m.recent?.u ?? m.u, m.recent?.v ?? m.v, m.recent?.hail ?? m.hail];
    const z = t.z + (job.row + 0.5) * t.cell;
    const fj = Math.min(m.ny - 1, Math.max(0, (0.5 - z / job.storm.spanZ) * m.ny - 0.5));
    const j = Math.min(Math.max(0, m.ny - 2), Math.floor(fj));
    const y = fj - j;
    for (let i = 0; i < this.side; i++) {
      const s = t.col + i + this.width * (t.row + job.row);
      if (!this.wires[s]) continue;
      const x = t.x + (i + 0.5) * t.cell;
      const fi = Math.min(m.nx - 1, Math.max(0, (x / job.storm.spanX + 0.5) * m.nx - 0.5));
      const i0 = Math.min(Math.max(0, m.nx - 2), Math.floor(fi));
      const w = fi - i0;
      const o = i0 + m.nx * j;
      const at = (a: Float32Array) => (a[o] * (1 - w) + a[o + 1] * w) * (1 - y) + (a[o + m.nx] * (1 - w) + a[o + m.nx + 1] * w) * y;
      const e = at(u);
      const so = -at(v);
      const ice = at(hail);
      const most = Math.hypot(e, so);
      if (1.18 * most <= CALM && ice <= HARMLESS_HAIL) continue;
      // The same streaks as for the trees, so both lie along the same lines.
      const streak = 0.88 + 0.3 * grainAt(x / 700, z / 700, 1);
      job.fresh[this.wires[s]] += this.hit(s, most * streak, e, so, ice, job.now);
    }
    if (++job.row === this.side) {
      job.row = 0;
      job.tile++;
    }
  }

  /** Adds broken lines to the circuits, and cuts those that lost too many. */
  private cut(fresh: Float32Array, t: number): void {
    this.circuits.forEach((c, k) => {
      const more = fresh[k + 1] / Math.max(1, c.count);
      if (!more) return;
      const last = c.cuts[c.cuts.length - 1];
      const dark = last && t < this.back(c, last);
      // By the time the power is back the lines are mended too.
      if (last && !dark && c.down > 0 && c.down >= c.weak) c.down = 0;
      c.down = Math.min(1, c.down + more);
      if (dark) last.load = Math.max(last.load, c.down);
      else if (c.down >= c.weak) c.cuts.push({ from: t, load: c.down });
    });
  }

  /** When the power returns after a blackout. */
  private back(c: Circuit, cut: Circuit["cuts"][number]): number {
    return cut.from + this.pace.power * (0.3 + 0.7 * Math.sqrt(cut.load)) * (0.7 + 0.3 * c.luck);
  }

  /** Power on a circuit: 0 dark, 1 all on, between them the houses that have it again. */
  power(k: number, now: number): number {
    const c = this.circuits[k];
    let on = 1;
    for (const cut of c.cuts) {
      if (now < cut.from) continue;
      const back = this.back(c, cut);
      if (now < back) return 0;
      on = Math.min(on, 0.05 + (now - back) / (0.15 * Math.max(60, back - cut.from)));
    }
    return on;
  }

  /** The gust a place was hit by, while less than half of its harm is mended and it was over `least`. */
  fresh(x: number, z: number, now: number, least: number): { gust: number; way: number } {
    const t = this.tileAt(x, z);
    const s = t ? this.spot(t, x, z) : -1;
    if (s < 0 || this.data[s * 4] < least || this.left(s, now).done > 0.5) return { gust: 0, way: 0 };
    return { gust: this.data[s * 4], way: this.data[s * 4 + 1] };
  }

  /** Gust whose damage is still there at a place, and how far the repair is. */
  at(x: number, z: number, now: number): { gust: number; hail: number; done: number } {
    const t = this.tileAt(x, z);
    const s = t ? this.spot(t, x, z) : -1;
    return s < 0 ? { gust: 0, hail: 0, done: 1 } : this.left(s, now);
  }

  private left(s: number, now: number): { gust: number; hail: number; done: number } {
    const o = s * 4;
    const d = this.data;
    if (!d[o + 2] || now < d[o + 2]) return { gust: 0, hail: 0, done: 0 };
    const done = mended(d[o], d[o + 3], now - d[o + 2], this.pace.build);
    return { gust: done < 1 ? d[o] + (CALM - 4 - d[o]) * done : 0, hail: d[o + 3] * (1 - done), done };
  }

  /** Where buildings are broken and where the power is out, town by town; towns without either are left out. */
  state(towns: readonly TownSpec[], now: number): TownState[] {
    if (!this.hurt) return [];
    const out: TownState[] = [];
    for (const t of this.tiles) {
      const mine = this.circuits.map((c, k) => ({ c, k })).filter((o) => o.c.town === t.town);
      let all = 0;
      let broken = 0;
      let worst = 0;
      // Every third place is enough for a share.
      for (let j = 0; j < this.side; j += 3)
        for (let i = 0; i < this.side; i += 3) {
          const s = t.col + i + this.width * (t.row + j);
          if (!this.wires[s]) continue;
          all++;
          const { gust, hail } = this.left(s, now);
          if (gust < 34 && hail < 45) continue;
          broken++;
          worst = Math.max(worst, gust);
        }
      const dark = mine.filter((o) => this.power(o.k, now) < 0.5).map((o) => o.c.name);
      if (broken || dark.length) out.push({ name: towns[t.town].name, suburbs: mine.length, dark, broken: broken / Math.max(1, all), worst });
    }
    return out;
  }
}

/** Whether a storm did anything that could break a window. */
function strong(m: StormMarks): boolean {
  const { u, v, hail } = m.recent ?? m;
  for (let s = 0; s < u.length; s++) if (1.18 * Math.hypot(u[s], v[s]) > CALM || hail[s] > HARMLESS_HAIL) return true;
  return false;
}
