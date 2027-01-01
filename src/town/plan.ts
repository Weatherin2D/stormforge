/**
 * From the settings of towns and roads to a street network: where every street runs, how high it lies,
 * and where streets meet. The land map draws it flat; the 3D view builds its roads and houses from it.
 *
 * Places are metres from the middle of the map, x east and z south, as in the 3D view.
 */
import { layeredNoise, latticeHash } from "../sim/landShapes";
import {
  ROAD_TYPES,
  halfWidth,
  type RoadKind,
  type RoadSpec,
  type Suburb,
  type SuburbKind,
  type TownSpec,
} from "./specs";

export interface Ground {
  /** m */
  height(x: number, z: number): number;
  wet(x: number, z: number): boolean;
}
export const FLAT: Ground = { height: () => 0, wet: () => false };

/** How a stretch of road is built. */
export interface RoadStyle {
  kind: RoadKind;
  /** Half the carriageway, m. */
  half: number;
  lanes: number;
  laneWidth: number;
  /** Width of the strip between the directions, 0 for none, m. */
  median: number;
  shoulder: number;
  /** Width of the sidewalk on the left and right, 0 for none, m. */
  walkL: number;
  walkR: number;
  /** A strip of grass between kerb and sidewalk. */
  verge: boolean;
  lights: "none" | "one" | "both";
  lightGap: number;
  quality: number;
  markings: boolean;
  barriers: boolean;
  trees: boolean;
  paved: boolean;
  grade: number;
  rank: number;
  /** One direction only, as on a ramp. */
  oneWay: boolean;
}

export interface Stroke {
  /** x, z pairs. */
  pts: number[];
  style: RoadStyle;
  town: number;
  /** Index of the road the user drew, or -1 for a town street. */
  road: number;
  /** Joins the lane beside it at this end instead of stopping there. */
  mergeStart?: boolean;
  crossing: RoadSpec["crossing"];
}

export interface Arm {
  edge: number;
  /** Which end of the edge. */
  end: 0 | 1;
  /** Away from the junction. */
  dx: number;
  dz: number;
  angle: number;
  /** How far from the middle the road itself starts, m. */
  trim: number;
}

export interface RoadNode {
  x: number;
  z: number;
  y: number;
  arms: Arm[];
  /** Highest rank meeting here. */
  rank: number;
  signals: boolean;
  town: number;
  merge: boolean;
}

export interface RoadEdge {
  a: number;
  b: number;
  x: Float32Array;
  z: Float32Array;
  y: Float32Array;
  /** Height over the ground under it, m. */
  gap: Float32Array;
  /** Distance along it, m. */
  s: Float32Array;
  length: number;
  style: RoadStyle;
  trimA: number;
  trimB: number;
  town: number;
  road: number;
}

/** A rectangle between streets, in shares of its cell. */
export interface Block {
  s0: number;
  s1: number;
  t0: number;
  t1: number;
  /** Room the street takes on each side, m: at s0, s1, t0, t1. */
  gap: [number, number, number, number];
}

/** Land between main streets. */
export interface TownCell {
  town: number;
  kind: SuburbKind;
  suburb: Suburb | null;
  seed: number;
  /** Size across, m. */
  w: number;
  h: number;
  x: number;
  z: number;
  /** Middle of the town. */
  midX: number;
  midZ: number;
  blocks: Block[];
  /** Share of the cell to a place, m. */
  at: (s: number, t: number) => [number, number];
}

export interface TownPlan {
  strokes: Stroke[];
  cells: TownCell[];
}

export interface RoadPlan extends TownPlan {
  nodes: RoadNode[];
  edges: RoadEdge[];
  /** Bridges over other roads: where, and how high the lower road lies there. */
  overs: { x: number; z: number; over: number; under: number }[];
  /** Distance to the nearest road the user drew, less its width, up to `most`, m. */
  clear(x: number, z: number, most: number): number;
}

// Streets of a town -----------------------------------------------------------

const RESIDENTIAL: ReadonlySet<SuburbKind> = new Set(["leafy", "estate", "terrace"]);

function streetStyle(town: TownSpec, what: "avenue" | "main" | "local", kind: SuburbKind): RoadStyle {
  const base = {
    lights: town.streetlights ? ("both" as const) : ("none" as const),
    quality: town.quality,
    markings: what !== "local" || !RESIDENTIAL.has(kind),
    barriers: false,
    trees: what === "avenue" && town.trees > 0.2,
    paved: true,
    grade: 0.2,
    oneWay: false,
    kind: (what === "avenue" ? "avenue" : "road") as RoadKind,
  };
  const walk = town.sidewalks;
  if (what === "avenue")
    return { ...base, half: 9.3, lanes: 4, laneWidth: 3.3, median: 3.2, shoulder: 1.1, walkL: walk ? 4 : 0, walkR: walk ? 4 : 0, verge: false, lightGap: 34, rank: 5 };
  if (what === "main")
    return { ...base, half: 5.4, lanes: 2, laneWidth: 3.3, median: 0, shoulder: 2.1, walkL: walk ? 3.6 : 0, walkR: walk ? 3.6 : 0, verge: RESIDENTIAL.has(kind), lightGap: 38, rank: 4 };
  const tight = kind === "downtown" || kind === "inner" || kind === "shops";
  const wide = kind === "industrial";
  const w = tight ? 3.4 : 3.8;
  return {
    ...base,
    lights: town.streetlights ? (tight ? "both" : "one") : "none",
    half: tight ? 5.2 : wide ? 5 : 3.7,
    lanes: 2,
    laneWidth: tight || wide ? 3.2 : 3,
    median: 0,
    shoulder: tight ? 2 : wide ? 1.8 : 0.7,
    walkL: walk ? w : 0,
    walkR: walk ? w : 0,
    verge: !tight && !wide,
    lightGap: tight ? 32 : 45,
    rank: 3.5,
  };
}

const roomOf = (s: RoadStyle) => s.half + Math.max(s.walkL, s.walkR);

/** The suburb a place belongs to: the one whose middle is closest for its size. */
export function suburbAt(town: TownSpec, x: number, y: number): Suburb | null {
  let best: Suburb | null = null;
  let near = 1;
  for (const s of town.suburbs) {
    const d = Math.hypot(x - s.x, y - s.y) / Math.max(1, s.radius);
    if (d < near) {
      near = d;
      best = s;
    }
  }
  return best;
}

/** Streets and blocks of one town. `free` says whether a place is still open land. */
function layTown(town: TownSpec, index: number, midX: number, midZ: number, ground: Ground, free: (x: number, z: number) => boolean, out: TownPlan): void {
  const R = town.radius;
  const L = Math.max(170, Math.min(town.spacing, R / 1.25));
  const turn = (town.turn * Math.PI) / 180;
  const ct = Math.cos(turn);
  const st = Math.sin(turn);
  const seed = town.seed | 0;
  const wide = 1.12 * R;
  /** Street grid to metres east and north of the middle. */
  const local = (u: number, v: number): [number, number] => {
    let x = u * L;
    let y = v * L;
    if (town.layout === "radial") {
      const a = Math.min(1, Math.max(-1, x / wide));
      const b = Math.min(1, Math.max(-1, y / wide));
      x = a * Math.sqrt(1 - (b * b) / 2) * wide;
      y = b * Math.sqrt(1 - (a * a) / 2) * wide;
    }
    const bend = (town.layout === "organic" ? 0.56 : town.layout === "radial" ? 0.14 : 0.05) * L;
    x += bend * (layeredNoise(u * 0.42 + 50, v * 0.42 + 50, seed + 3, 2) - 0.5);
    y += bend * (layeredNoise(u * 0.42 + 90, v * 0.42 + 50, seed + 4, 2) - 0.5);
    return [x * ct - y * st, x * st + y * ct];
  };
  const place = (u: number, v: number): [number, number] => {
    const [x, y] = local(u, v);
    return [midX + x, midZ - y];
  };
  const n = Math.ceil((1.15 * R) / L) + 1;
  const edge = town.layout === "radial" ? wide / L : Infinity;
  const cells = new Map<string, TownCell>();
  const wetCells = new Set<string>();
  for (let j = -n; j < n; j++) {
    for (let i = -n; i < n; i++) {
      if (Math.max(Math.abs(i), Math.abs(i + 1), Math.abs(j), Math.abs(j + 1)) > edge + 0.01) continue;
      const [cx, cy] = local(i + 0.5, j + 0.5);
      const r = Math.hypot(cx, cy);
      const a = Math.atan2(cy, cx);
      // The outline is uneven, as towns grow along roads.
      const reach = R * (0.84 + 0.34 * layeredNoise(Math.cos(a) * 1.6 + 9, Math.sin(a) * 1.6 + 9, seed + 5, 2));
      if (r > Math.max(reach, L * 0.75)) continue;
      const corners = [place(i, j), place(i + 1, j), place(i, j + 1), place(i + 1, j + 1), place(i + 0.5, j + 0.5)];
      if (!corners.every(([x, z]) => free(x, z))) continue;
      if (corners.some(([x, z]) => ground.wet(x, z))) {
        wetCells.add(`${i},${j}`);
        continue;
      }
      const hs = corners.map(([x, z]) => ground.height(x, z));
      if (Math.max(...hs) - Math.min(...hs) > 0.24 * L) continue;
      const suburb = suburbAt(town, cx, cy);
      const kind = suburb?.kind ?? town.base;
      const [p, q, o] = corners;
      cells.set(`${i},${j}`, {
        town: index,
        kind,
        suburb,
        seed: Math.floor(latticeHash(i, j, seed + 11) * 1e9),
        w: Math.hypot(q[0] - p[0], q[1] - p[1]),
        h: Math.hypot(o[0] - p[0], o[1] - p[1]),
        x: midX + cx,
        z: midZ - cy,
        midX,
        midZ,
        blocks: [],
        at: (s, t) => place(i + s, j + t),
      });
    }
  }
  const has = (i: number, j: number) => cells.has(`${i},${j}`);
  const big = R > 800;
  const lineStyle = (k: number) => streetStyle(town, big && k % 2 === 0 ? "avenue" : "main", town.base);
  const STEPS = 6;
  /** Main streets along one direction of the grid. */
  const lines = (along: boolean) => {
    for (let k = -n; k <= n; k++) {
      const there = (m: number) => (along ? has(m, k) || has(m, k - 1) : has(k, m) || has(k - 1, m));
      const wet = (m: number) =>
        along ? wetCells.has(`${m},${k}`) || wetCells.has(`${m},${k - 1}`) : wetCells.has(`${k},${m}`) || wetCells.has(`${k - 1},${m}`);
      const on: boolean[] = [];
      for (let m = -n; m < n; m++) on.push(there(m));
      if (k % 2 === 0) {
        // Every other main street crosses the river.
        for (let m = 1; m < on.length; m++) {
          if (on[m] || !on[m - 1]) continue;
          let e = m;
          while (e < on.length && !on[e] && wet(e - n)) e++;
          if (e < on.length && on[e] && e - m <= 5) for (let q = m; q < e; q++) on[q] = true;
        }
      }
      let run: number[] | null = null;
      const finish = () => {
        if (run) out.strokes.push({ pts: run, style: lineStyle(k), town: index, road: -1, crossing: "auto" });
        run = null;
      };
      for (let m = -n; m < n; m++) {
        if (!on[m + n]) {
          finish();
          continue;
        }
        if (!run) run = [...(along ? place(m, k) : place(k, m))];
        for (let q = 1; q <= STEPS; q++) run.push(...(along ? place(m + q / STEPS, k) : place(k, m + q / STEPS)));
      }
      finish();
    }
  };
  lines(true);
  lines(false);
  for (const [key, cell] of cells) {
    const [i, j] = key.split(",").map(Number);
    const roomLine = (k: number) => roomOf(lineStyle(k));
    layCell(town, cell, [roomLine(i), roomLine(i + 1), roomLine(j), roomLine(j + 1)], out.strokes, index);
    out.cells.push(cell);
  }
}

/** Streets inside a cell, and the blocks between them. */
function layCell(town: TownSpec, cell: TownCell, edge: Block["gap"], strokes: Stroke[], index: number): void {
  const { w, h, kind } = cell;
  const rnd = (k: number) => latticeHash(k, 5, cell.seed);
  const style = streetStyle(town, "local", kind);
  const room = roomOf(style);
  const share = (across: number, size: number) => Math.max(1, Math.round(across / size));
  let cols = 1;
  let rows = 1;
  let bend = 0;
  let ends = false;
  switch (kind) {
    case "downtown":
      cols = share(w, 118);
      rows = share(h, 105);
      break;
    case "inner":
      cols = share(w, 165);
      rows = share(h, 105);
      break;
    case "terrace":
      cols = share(w, 230);
      rows = share(h, 84);
      break;
    case "leafy":
      cols = share(w, 250);
      rows = share(h, 98);
      bend = 0.09;
      break;
    case "estate":
      cols = share(w, 260);
      rows = share(h, 88);
      bend = 0.16;
      ends = true;
      break;
    case "shops":
      cols = share(w, 240);
      rows = share(h, 200);
      break;
    case "industrial":
      cols = share(w, 250);
      rows = share(h, 200);
      break;
    case "campus":
      cols = share(w, 320);
      rows = share(h, 320);
      break;
    case "park":
      break;
  }
  // The grid does not always run the same way.
  const flip = (kind === "terrace" || kind === "leafy" || kind === "estate") && rnd(1) > 0.5;
  if (flip) [cols, rows] = [share(w, kind === "terrace" ? 84 : 98), share(h, 250)];
  if (bend > 0) {
    const plain = cell.at;
    const a = bend * (rnd(2) - 0.5) * 2;
    const b = bend * (rnd(3) - 0.5) * 2;
    const f = 1 + Math.floor(rnd(4) * 2);
    // Nothing moves at the rim, where the main streets run.
    cell.at = (s, t) => {
      const k = Math.sin(Math.PI * Math.min(1, Math.max(0, s))) * Math.sin(Math.PI * Math.min(1, Math.max(0, t)));
      return plain(s + a * k * Math.sin(f * Math.PI * t + 1), t + b * k * Math.cos(f * Math.PI * s));
    };
  }
  const street = (s0: number, t0: number, s1: number, t1: number) => {
    const steps = Math.max(2, Math.ceil(Math.hypot((s1 - s0) * w, (t1 - t0) * h) / (bend > 0 ? 18 : 45)));
    const pts: number[] = [];
    for (let q = 0; q <= steps; q++) pts.push(...cell.at(s0 + ((s1 - s0) * q) / steps, t0 + ((t1 - t0) * q) / steps));
    strokes.push({ pts, style, town: index, road: -1, crossing: "auto" });
  };
  // Winding estates: through streets one way, dead ends the other.
  const long = flip ? "t" : "s";
  if (!ends) {
    for (let c = 1; c < cols; c++) street(c / cols, 0, c / cols, 1);
    for (let r = 1; r < rows; r++) street(0, r / rows, 1, r / rows);
  } else if (long === "s") {
    for (let c = 1; c < cols; c++) street(c / cols, 0, c / cols, 1);
    for (let r = 1; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const near = c / cols;
        const far = (c + 1) / cols;
        const gap = Math.min(0.3 / cols, (room + edge[1] + 14) / w);
        if ((r + c) % 3 === 0) street(near, r / rows, far, r / rows);
        else if ((r + c) % 3 === 1) street(near, r / rows, far - gap, r / rows);
        else street(far, r / rows, near + gap, r / rows);
      }
  } else {
    for (let r = 1; r < rows; r++) street(0, r / rows, 1, r / rows);
    for (let c = 1; c < cols; c++)
      for (let r = 0; r < rows; r++) {
        const near = r / rows;
        const far = (r + 1) / rows;
        const gap = Math.min(0.3 / rows, (room + edge[3] + 14) / h);
        if ((r + c) % 3 === 0) street(c / cols, near, c / cols, far);
        else if ((r + c) % 3 === 1) street(c / cols, near, c / cols, far - gap);
        else street(c / cols, far, c / cols, near + gap);
      }
  }
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      cell.blocks.push({
        s0: c / cols,
        s1: (c + 1) / cols,
        t0: r / rows,
        t1: (r + 1) / rows,
        gap: [c ? room : edge[0], c < cols - 1 ? room : edge[1], r ? room : edge[2], r < rows - 1 ? room : edge[3]],
      });
}

// Roads the user drew ---------------------------------------------------------

export function roadStyle(r: RoadSpec): RoadStyle {
  const t = ROAD_TYPES[r.kind];
  const walk = r.kind === "path" ? 0 : 2.6;
  return {
    kind: r.kind,
    half: halfWidth(r),
    lanes: r.lanes,
    laneWidth: r.laneWidth,
    median: r.median && r.lanes > 1 ? t.medianWidth : 0,
    shoulder: t.shoulder,
    walkL: r.sidewalk === "both" ? walk : 0,
    walkR: r.sidewalk !== "none" ? walk : 0,
    verge: false,
    lights: r.lights,
    lightGap: r.lightGap,
    quality: r.quality,
    markings: r.markings && t.paved,
    barriers: r.barriers,
    trees: r.trees,
    paved: t.paved,
    grade: t.grade,
    rank: t.rank,
    oneWay: false,
  };
}

/** The line a drawn road follows, x and z pairs, with a point every `step` metres or so where it bends. */
export function roadLine(points: { x: number; y: number }[], curve: number, mapW: number, mapH: number, step = 14): number[] {
  const P = points
    .map((p) => [(p.x - 0.5) * mapW, (0.5 - p.y) * mapH] as [number, number])
    .filter((p, k, all) => k === 0 || Math.hypot(p[0] - all[k - 1][0], p[1] - all[k - 1][1]) > 1);
  if (P.length < 2) return P.flat();
  const out: number[] = [...P[0]];
  for (let k = 1; k < P.length; k++) {
    const a = P[k - 1];
    const b = P[k];
    const before = P[k - 2] ?? [2 * a[0] - b[0], 2 * a[1] - b[1]];
    const after = P[k + 1] ?? [2 * b[0] - a[0], 2 * b[1] - a[1]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Centripetal tangents: the curve goes through every point without loops, however unevenly they lie.
    const d0 = Math.max(1e-3, Math.sqrt(Math.hypot(a[0] - before[0], a[1] - before[1])));
    const d1 = Math.max(1e-3, Math.sqrt(len));
    const d2 = Math.max(1e-3, Math.sqrt(Math.hypot(after[0] - b[0], after[1] - b[1])));
    const tan = (q: 0 | 1): [number, number] => [
      d1 * ((a[q] - before[q]) / d0 - (b[q] - before[q]) / (d0 + d1) + (b[q] - a[q]) / d1),
      d1 * ((b[q] - a[q]) / d1 - (after[q] - a[q]) / (d1 + d2) + (after[q] - b[q]) / d2),
    ];
    const [ax, bx] = tan(0);
    const [az, bz] = tan(1);
    const steps = curve > 0.02 && P.length > 2 ? Math.max(2, Math.min(400, Math.ceil(len / step))) : Math.max(1, Math.ceil(len / 120));
    for (let q = 1; q <= steps; q++) {
      const t = q / steps;
      const h1 = t * t * (3 - 2 * t);
      const h2 = t * (1 - t) * (1 - t);
      const h3 = -t * t * (1 - t);
      const cx = a[0] + (b[0] - a[0]) * h1 + ax * h2 + bx * h3;
      const cz = a[1] + (b[1] - a[1]) * h1 + az * h2 + bz * h3;
      out.push(a[0] + (b[0] - a[0]) * t + (cx - a[0] - (b[0] - a[0]) * t) * curve, a[1] + (b[1] - a[1]) * t + (cz - a[1] - (b[1] - a[1]) * t) * curve);
    }
  }
  return out;
}

/** Streets, blocks and drawn roads, without junctions: enough for a map. */
export function sketch(towns: readonly TownSpec[], roads: readonly RoadSpec[], mapW: number, mapH: number, ground: Ground = FLAT): TownPlan {
  const out: TownPlan = { strokes: [], cells: [] };
  towns.forEach((town, k) => {
    const free = (x: number, z: number) =>
      Math.abs(x) < mapW / 2 &&
      Math.abs(z) < mapH / 2 &&
      !towns.some((o, q) => q < k && Math.hypot((o.x - 0.5) * mapW - x, (0.5 - o.y) * mapH - z) < o.radius * 1.08);
    layTown(town, k, (town.x - 0.5) * mapW, (0.5 - town.y) * mapH, ground, free, out);
  });
  roads.forEach((r, k) => {
    const pts = roadLine(r.points, r.curve, mapW, mapH);
    if (pts.length >= 4) out.strokes.push({ pts, style: roadStyle(r), town: -1, road: k, crossing: r.crossing });
  });
  return out;
}

// Junctions -------------------------------------------------------------------

const HASH = 80;
class SegmentHash {
  private readonly cells = new Map<number, number[]>();
  private key(i: number, j: number): number {
    return (i + 32768) * 65536 + (j + 32768);
  }
  add(id: number, ax: number, az: number, bx: number, bz: number): void {
    const i0 = Math.floor((Math.min(ax, bx) - 2) / HASH);
    const i1 = Math.floor((Math.max(ax, bx) + 2) / HASH);
    const j0 = Math.floor((Math.min(az, bz) - 2) / HASH);
    const j1 = Math.floor((Math.max(az, bz) + 2) / HASH);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const k = this.key(i, j);
        const list = this.cells.get(k);
        if (list) list.push(id);
        else this.cells.set(k, [id]);
      }
  }
  near(x: number, z: number, r: number, f: (id: number) => void): void {
    for (let i = Math.floor((x - r) / HASH); i <= Math.floor((x + r) / HASH); i++)
      for (let j = Math.floor((z - r) / HASH); j <= Math.floor((z + r) / HASH); j++) for (const id of this.cells.get(this.key(i, j)) ?? []) f(id);
  }
  groups(): Iterable<number[]> {
    return this.cells.values();
  }
}

/** Share along the line from a to b that lies closest to a point, and how far that is. */
function nearest(ax: number, az: number, bx: number, bz: number, x: number, z: number): [number, number] {
  const dx = bx - ax;
  const dz = bz - az;
  const l = dx * dx + dz * dz;
  const t = l > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
  return [t, Math.hypot(ax + dx * t - x, az + dz * t - z)];
}

const CLEARANCE = 6.8;
/** A motorway through a town runs this high over its streets, m. */
const VIADUCT = 8.5;

interface Cut {
  /** Whole segments before it, plus the share of its own. */
  at: number;
  node: number;
}

/** Everything the 3D view needs: streets joined at junctions, with heights. */
export function planRoads(towns: readonly TownSpec[], roads: readonly RoadSpec[], mapW: number, mapH: number, ground: Ground = FLAT): RoadPlan {
  const { strokes, cells } = sketch(towns, roads, mapW, mapH, ground);
  const inTown = (x: number, z: number) => cellNear(cells, x, z) !== null;

  const segStroke: number[] = [];
  const segAt: number[] = [];
  const hash = new SegmentHash();
  const index = (k: number) => {
    const p = strokes[k].pts;
    for (let q = 0; q + 3 < p.length; q += 2) {
      hash.add(segStroke.length, p[q], p[q + 1], p[q + 2], p[q + 3]);
      segStroke.push(k);
      segAt.push(q / 2);
    }
  };
  strokes.forEach((_, k) => index(k));

  // Loose ends of drawn roads reach for the street beside them.
  strokes.forEach((s, k) => {
    if (s.road < 0) return;
    for (const start of [true, false]) {
      const n = s.pts.length;
      const x = s.pts[start ? 0 : n - 2];
      const z = s.pts[start ? 1 : n - 1];
      const reach = inTown(x, z) ? 170 : 35;
      let best = reach;
      let bx = 0;
      let bz = 0;
      hash.near(x, z, reach, (id) => {
        const o = segStroke[id];
        if (o === k) return;
        const p = strokes[o].pts;
        const q = segAt[id] * 2;
        const [t, d] = nearest(p[q], p[q + 1], p[q + 2], p[q + 3], x, z);
        if (d < best) {
          best = d;
          bx = p[q] + (p[q + 2] - p[q]) * t;
          bz = p[q + 1] + (p[q + 3] - p[q + 1]) * t;
        }
      });
      if (best >= reach || best < 0.01) continue;
      if (start) s.pts.unshift(bx, bz);
      else s.pts.push(bx, bz);
      if (start) {
        // The places of its other segments have moved up by one.
        for (let id = 0; id < segStroke.length; id++) if (segStroke[id] === k) segAt[id]++;
      }
      const q = start ? 0 : s.pts.length / 2 - 2;
      hash.add(segStroke.length, s.pts[q * 2], s.pts[q * 2 + 1], s.pts[q * 2 + 2], s.pts[q * 2 + 3]);
      segStroke.push(k);
      segAt.push(q);
    }
  });

  const nodes: RoadNode[] = [];
  const spots = new Map<string, number[]>();
  const nodeAt = (x: number, z: number, within: number): number => {
    const G = 20;
    const ci = Math.floor(x / G);
    const cj = Math.floor(z / G);
    let best = -1;
    let near = within;
    for (let i = ci - 1; i <= ci + 1; i++)
      for (let j = cj - 1; j <= cj + 1; j++)
        for (const n of spots.get(`${i},${j}`) ?? []) {
          const d = Math.hypot(nodes[n].x - x, nodes[n].z - z);
          if (d < near) {
            near = d;
            best = n;
          }
        }
    if (best >= 0) return best;
    nodes.push({ x, z, y: 0, arms: [], rank: 0, signals: false, town: -1, merge: false });
    const key = `${ci},${cj}`;
    const list = spots.get(key);
    if (list) list.push(nodes.length - 1);
    else spots.set(key, [nodes.length - 1]);
    return nodes.length - 1;
  };
  const cuts: Cut[][] = strokes.map(() => []);

  interface Cross {
    x: number;
    z: number;
    a: number;
    at: number;
    b: number;
    bt: number;
  }
  const bridges: Cross[] = [];
  const joins: Cross[] = [];
  const seen = new Set<number>();
  for (const group of hash.groups()) {
    for (let p = 0; p < group.length; p++) {
      for (let q = p + 1; q < group.length; q++) {
        const i = Math.min(group[p], group[q]);
        const j = Math.max(group[p], group[q]);
        const a = segStroke[i];
        const b = segStroke[j];
        if (a === b && (strokes[a].road < 0 || Math.abs(segAt[i] - segAt[j]) < 3)) continue;
        const A = strokes[a].pts;
        const B = strokes[b].pts;
        const u = segAt[i] * 2;
        const v = segAt[j] * 2;
        const ex = A[u + 2] - A[u];
        const ez = A[u + 3] - A[u + 1];
        const fx = B[v + 2] - B[v];
        const fz = B[v + 3] - B[v + 1];
        const la = Math.hypot(ex, ez);
        const lb = Math.hypot(fx, fz);
        const det = ex * fz - ez * fx;
        if (la < 1e-6 || lb < 1e-6 || Math.abs(det) < 0.17 * la * lb) continue;
        const gx = B[v] - A[u];
        const gz = B[v + 1] - A[u + 1];
        let s = (gx * fz - gz * fx) / det;
        let t = (gx * ez - gz * ex) / det;
        if (s < -2 / la || s > 1 + 2 / la || t < -2 / lb || t > 1 + 2 / lb) continue;
        const key = i * 4194304 + j;
        if (seen.has(key)) continue;
        seen.add(key);
        s = Math.min(1, Math.max(0, s));
        t = Math.min(1, Math.max(0, t));
        const c = { x: A[u] + ex * s, z: A[u + 1] + ez * s, a, at: segAt[i] + s, b, bt: segAt[j] + t };
        (separate(c) ? bridges : joins).push(c);
      }
    }
  }
  /** Whether one road crosses over the other here instead of meeting it. */
  function separate(c: Cross): boolean {
    const A = strokes[c.a];
    const B = strokes[c.b];
    const atEnd = (s: Stroke, at: number) => at < 0.6 || at > s.pts.length / 2 - 1.6;
    if (atEnd(A, c.at) || atEnd(B, c.bt)) return false;
    if (A.crossing === "junction" || B.crossing === "junction") return false;
    if (A.crossing === "bridge" || B.crossing === "bridge") return true;
    return A.style.rank >= 7 || B.style.rank >= 7;
  }
  // The town's own corners first, so that a drawn road joins at them.
  joins.sort((p, q) => Number(strokes[p.a].road >= 0 || strokes[p.b].road >= 0) - Number(strokes[q.a].road >= 0 || strokes[q.b].road >= 0));
  for (const c of joins) {
    const drawn = strokes[c.a].road >= 0 || strokes[c.b].road >= 0;
    const n = nodeAt(c.x, c.z, drawn ? 16 : 4);
    cuts[c.a].push({ at: c.at, node: n });
    cuts[c.b].push({ at: c.bt, node: n });
  }

  // Which road goes over, and ramps between a motorway and the roads it meets.
  const overs: { x: number; z: number; over: number; under: number }[] = [];
  const raised = strokes.map(() => false);
  const spotOn = (k: number, at: number): [number, number] => {
    const p = strokes[k].pts;
    const q = Math.min(p.length / 2 - 2, Math.max(0, Math.floor(at)));
    const t = at - q;
    return [p[q * 2] + (p[q * 2 + 2] - p[q * 2]) * t, p[q * 2 + 1] + (p[q * 2 + 3] - p[q * 2 + 1]) * t];
  };
  /** Walks `dist` metres along a stroke; NaN when it ends before that. */
  const walk = (k: number, at: number, dist: number): number => {
    const p = strokes[k].pts;
    let q = at;
    let left = Math.abs(dist);
    const dir = Math.sign(dist);
    for (let guard = 0; guard < 4000 && left > 0; guard++) {
      const next = dir > 0 ? Math.floor(q + 1e-9) + 1 : Math.ceil(q - 1e-9) - 1;
      if (next < 0 || next > p.length / 2 - 1) return NaN;
      const [ax, az] = spotOn(k, q);
      const bx = p[next * 2];
      const bz = p[next * 2 + 1];
      const d = Math.hypot(bx - ax, bz - az);
      if (d >= left) return q + (dir * Math.abs(next - q) * left) / Math.max(d, 1e-6);
      left -= d;
      q = next;
    }
    return q;
  };
  for (const c of bridges) {
    const A = strokes[c.a];
    const B = strokes[c.b];
    let up = c.a;
    if (A.crossing === "bridge") up = c.a;
    else if (B.crossing === "bridge") up = c.b;
    else if (A.town >= 0 || B.town >= 0) up = A.town >= 0 ? c.b : c.a;
    else if (A.style.rank >= 7 && B.style.rank < 7) up = c.b;
    else if (A.style.rank < 7) up = c.a;
    else up = c.b;
    const down = up === c.a ? c.b : c.a;
    if (strokes[down].town >= 0) raised[up] = true;
    overs.push({ x: c.x, z: c.z, over: up, under: down });
    const fast = A.style.rank >= 7 ? c.a : c.b;
    const slow = fast === c.a ? c.b : c.a;
    const fAt = fast === c.a ? c.at : c.bt;
    const sAt = fast === c.a ? c.bt : c.at;
    const S = strokes[slow];
    const F = strokes[fast];
    if (F.style.rank < 7 || S.style.rank < 4 || S.style.rank >= 7 || S.town >= 0 || S.crossing === "bridge" || F.crossing === "bridge" || inTown(c.x, c.z)) continue;
    if (bridges.some((o) => o !== c && (o.a === fast || o.b === fast) && Math.hypot(o.x - c.x, o.z - c.z) < 700 && bridges.indexOf(o) < bridges.indexOf(c))) continue;
    const [fx, fz] = dirAt(F.pts, fAt);
    const [sx, sz] = dirAt(S.pts, sAt);
    if (Math.abs(fx * sz - fz * sx) < 0.55) continue;
    const out = F.style.half + 48;
    for (const side of [1, -1]) {
      const joint = walk(slow, sAt, side * out);
      if (!Number.isFinite(joint)) continue;
      const [jx, jz] = spotOn(slow, joint);
      // Which side of the motorway that is.
      const left = Math.sign((jx - c.x) * -fz + (jz - c.z) * fx);
      const node = nodeAt(jx, jz, 10);
      let used = false;
      for (const way of [1, -1]) {
        const line: number[] = [];
        for (const [far, off] of [[330, -1.9], [250, -1.5], [185, 5], [115, 17], [55, 30]]) {
          const at = walk(fast, fAt, way * far);
          if (!Number.isFinite(at)) break;
          const [px, pz] = spotOn(fast, at);
          const [dx, dz] = dirAt(F.pts, at);
          const o = (F.style.half + off) * left;
          line.push(px - dz * o, pz + dx * o);
        }
        if (line.length < 10) continue;
        used = true;
        line.push(nodes[node].x, nodes[node].z);
        const smooth = smoothLine(line);
        const style: RoadStyle = { ...F.style, half: 3.4, lanes: 1, laneWidth: 4, median: 0, shoulder: 1.4, walkL: 0, walkR: 0, lights: "none", barriers: false, trees: false, rank: 3.8, grade: 0.08, oneWay: true };
        strokes.push({ pts: smooth, style, town: -1, road: F.road, mergeStart: true, crossing: "auto" });
        raised.push(false);
        cuts.push([{ at: smooth.length / 2 - 1, node }]);
      }
      if (used) cuts[slow].push({ at: joint, node });
    }
  }

  // Strokes cut at their junctions.
  const edges: RoadEdge[] = [];
  const strokeEdges: number[][] = strokes.map(() => []);
  strokes.forEach((s, k) => {
    const last = s.pts.length / 2 - 1;
    const list = cuts[k].sort((p, q) => p.at - q.at);
    if (!list.length || list[0].at > 1e-6) {
      const [x, z] = [s.pts[0], s.pts[1]];
      const first = list[0];
      if (!first || lengthOf(s.pts, 0, first.at) > 6) {
        const n = nodeAt(x, z, 0.01);
        if (s.mergeStart) nodes[n].merge = true;
        list.unshift({ at: 0, node: n });
      }
    }
    if (last - list[list.length - 1].at > 1e-6 && lengthOf(s.pts, list[list.length - 1].at, last) > 6)
      list.push({ at: last, node: nodeAt(s.pts[last * 2], s.pts[last * 2 + 1], 0.01) });
    for (let c = 1; c < list.length; c++) {
      const p = list[c - 1];
      const q = list[c];
      if (p.node === q.node) {
        // Two crossings at one junction: carry on from it.
        if (lengthOf(s.pts, p.at, q.at) < 40) list[c] = { at: q.at, node: p.node };
        continue;
      }
      const e = makeEdge(s, p, q);
      strokeEdges[k].push(edges.length);
      edges.push(e);
    }
  });

  function makeEdge(s: Stroke, p: Cut, q: Cut): RoadEdge {
    const line: number[] = [nodes[p.node].x, nodes[p.node].z];
    for (let i = Math.floor(p.at + 1e-6) + 1; i < q.at - 1e-6; i++) line.push(s.pts[i * 2], s.pts[i * 2 + 1]);
    line.push(nodes[q.node].x, nodes[q.node].z);
    // Points almost on top of the junction would kink it.
    const tidy: number[] = [line[0], line[1]];
    for (let i = 2; i < line.length - 2; i += 2) {
      const far = (o: number) => Math.hypot(line[i] - line[o], line[i + 1] - line[o + 1]);
      if (far(0) > 5 && far(line.length - 2) > 5) tidy.push(line[i], line[i + 1]);
    }
    tidy.push(line[line.length - 2], line[line.length - 1]);
    // Close enough together to follow the ground.
    const most = s.town >= 0 ? 40 : 24;
    const xs: number[] = [tidy[0]];
    const zs: number[] = [tidy[1]];
    for (let i = 2; i < tidy.length; i += 2) {
      const ax = tidy[i - 2];
      const az = tidy[i - 1];
      const m = Math.max(1, Math.ceil(Math.hypot(tidy[i] - ax, tidy[i + 1] - az) / most));
      for (let h = 1; h <= m; h++) {
        xs.push(ax + ((tidy[i] - ax) * h) / m);
        zs.push(az + ((tidy[i + 1] - az) * h) / m);
      }
    }
    const n = xs.length;
    const along = new Float32Array(n);
    for (let i = 1; i < n; i++) along[i] = along[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
    return {
      a: p.node, b: q.node, x: Float32Array.from(xs), z: Float32Array.from(zs), y: new Float32Array(n), gap: new Float32Array(n),
      s: along, length: along[n - 1], style: s.style, trimA: 0, trimB: 0, town: s.town, road: s.road,
    };
  }

  // Heights: on the ground, over water and other roads, and never steeper than the road may climb.
  const ends: number[][] = nodes.map(() => []);
  edges.forEach((e, k) => {
    ends[e.a].push(k);
    ends[e.b].push(k);
  });
  strokeEdges.forEach((list, k) => {
    for (const id of list) {
      const e = edges[id];
      for (let i = 0; i < e.x.length; i++) {
        const g = ground.height(e.x[i], e.z[i]);
        const lift = ground.wet(e.x[i], e.z[i]) ? 6 : raised[k] && inTown(e.x[i], e.z[i]) ? VIADUCT : 0;
        e.y[i] = g + lift;
      }
    }
  });
  const queue = new Set<number>(edges.keys());
  const settle = () => {
    let guard = edges.length * 40 + 1000;
    for (const id of queue) {
      queue.delete(id);
      if (guard-- < 0) break;
      const e = edges[id];
      const n = e.y.length;
      const g = e.style.grade;
      e.y[0] = Math.max(e.y[0], nodes[e.a].y);
      e.y[n - 1] = Math.max(e.y[n - 1], nodes[e.b].y);
      for (let i = 1; i < n; i++) e.y[i] = Math.max(e.y[i], e.y[i - 1] - g * (e.s[i] - e.s[i - 1]));
      for (let i = n - 2; i >= 0; i--) e.y[i] = Math.max(e.y[i], e.y[i + 1] - g * (e.s[i + 1] - e.s[i]));
      for (const [node, y] of [[e.a, e.y[0]], [e.b, e.y[n - 1]]]) {
        if (y > nodes[node].y + 0.01) {
          nodes[node].y = y;
          for (const other of ends[node]) queue.add(other);
        }
      }
    }
    queue.clear();
  };
  for (const n of nodes) n.y = -1e9;
  settle();
  const heightOn = (k: number, x: number, z: number): { y: number; edge: number; i: number } | null => {
    let best: { y: number; edge: number; i: number } | null = null;
    let near = 30;
    for (const id of strokeEdges[k]) {
      const e = edges[id];
      for (let i = 1; i < e.x.length; i++) {
        const [t, d] = nearest(e.x[i - 1], e.z[i - 1], e.x[i], e.z[i], x, z);
        if (d < near) {
          near = d;
          best = { y: e.y[i - 1] + (e.y[i] - e.y[i - 1]) * t, edge: id, i };
        }
      }
    }
    return best;
  };
  // A ramp leaves the motorway at the motorway's own height.
  const level = () => {
    strokes.forEach((s, k) => {
      if (!s.mergeStart) return;
      const id = strokeEdges[k][0];
      const e = edges[id];
      if (!e) return;
      strokes.forEach((o, q) => {
        if (o.road !== s.road || o.mergeStart || q === k) return;
        for (let i = 0; i < e.x.length && e.s[i] < 100; i++) {
          const h = heightOn(q, e.x[i], e.z[i]);
          if (h && h.y > e.y[i]) {
            e.y[i] = h.y;
            queue.add(id);
          }
        }
      });
    });
  };
  for (let round = 0; round < 3; round++) {
    for (const o of overs) {
      const low = heightOn(o.under, o.x, o.z);
      const high = heightOn(o.over, o.x, o.z);
      if (!low || !high) continue;
      const e = edges[high.edge];
      const wide = strokes[o.under].style.half + 6;
      for (let i = 0; i < e.x.length; i++) {
        if (i !== high.i && i !== high.i - 1 && Math.hypot(e.x[i] - o.x, e.z[i] - o.z) > wide) continue;
        if (e.y[i] < low.y + CLEARANCE) {
          e.y[i] = low.y + CLEARANCE;
          queue.add(high.edge);
        }
      }
    }
    level();
    settle();
  }
  for (const e of edges) for (let i = 0; i < e.y.length; i++) e.gap[i] = e.y[i] - ground.height(e.x[i], e.z[i]);

  // Junctions.
  edges.forEach((e, k) => {
    for (const end of [0, 1] as const) {
      const node = nodes[end ? e.b : e.a];
      const [dx, dz] = away(e, end, 14);
      node.arms.push({ edge: k, end, dx, dz, angle: Math.atan2(dz, dx), trim: 0 });
      node.rank = Math.max(node.rank, e.style.rank);
      if (e.town >= 0) node.town = e.town;
    }
  });
  for (const n of nodes) {
    n.arms.sort((p, q) => p.angle - q.angle);
    trimNode(n, edges);
    const major = n.arms.filter((a) => edges[a.edge].style.rank >= 4).length;
    n.signals = n.arms.length > 2 && n.town >= 0 && major > 2 && n.arms.some((a) => edges[a.edge].style.rank >= 5);
    for (const a of n.arms) {
      const e = edges[a.edge];
      const t = Math.min(a.trim, e.length * 0.46);
      a.trim = t;
      if (a.end) e.trimB = t;
      else e.trimA = t;
    }
  }
  // No scrap of road between two junctions that nearly touch: they meet halfway.
  for (const e of edges) {
    const left = e.length - e.trimA - e.trimB;
    if (left <= 0 || left > 9 || nodes[e.a].arms.length < 3 || nodes[e.b].arms.length < 3) continue;
    e.trimA += left / 2 - 0.05;
    e.trimB += left / 2 - 0.05;
    for (const n of [e.a, e.b]) for (const a of nodes[n].arms) if (edges[a.edge] === e) a.trim = a.end ? e.trimB : e.trimA;
  }

  const drawn = new SegmentHash();
  const segs: [RoadEdge, number][] = [];
  for (const e of edges) {
    if (e.road < 0) continue;
    for (let i = 1; i < e.x.length; i++) {
      drawn.add(segs.length, e.x[i - 1], e.z[i - 1], e.x[i], e.z[i]);
      segs.push([e, i]);
    }
  }
  const clear = (x: number, z: number, most: number): number => {
    let best = most;
    drawn.near(x, z, most + 25, (id) => {
      const [e, i] = segs[id];
      const [, d] = nearest(e.x[i - 1], e.z[i - 1], e.x[i], e.z[i], x, z);
      best = Math.min(best, d - e.style.half - Math.max(e.style.walkL, e.style.walkR));
    });
    return best;
  };
  return { strokes, cells, nodes, edges, overs, clear };
}

function lengthOf(p: number[], from: number, to: number): number {
  let sum = 0;
  let [x, z] = [NaN, NaN];
  const step = (at: number) => {
    const q = Math.min(p.length / 2 - 2, Math.max(0, Math.floor(at)));
    const t = at - q;
    const nx = p[q * 2] + (p[q * 2 + 2] - p[q * 2]) * t;
    const nz = p[q * 2 + 1] + (p[q * 2 + 3] - p[q * 2 + 1]) * t;
    if (!Number.isNaN(x)) sum += Math.hypot(nx - x, nz - z);
    x = nx;
    z = nz;
  };
  step(from);
  for (let i = Math.floor(from) + 1; i < to; i++) step(i);
  step(to);
  return sum;
}

function dirAt(p: number[], at: number): [number, number] {
  const q = Math.min(p.length / 2 - 2, Math.max(0, Math.floor(at)));
  const dx = p[q * 2 + 2] - p[q * 2];
  const dz = p[q * 2 + 3] - p[q * 2 + 1];
  const l = Math.hypot(dx, dz) || 1;
  return [dx / l, dz / l];
}

/** Rounds the corners of a line by cutting them, twice over. */
function smoothLine(line: number[]): number[] {
  let p = line;
  for (let pass = 0; pass < 3; pass++) {
    const out = [p[0], p[1]];
    for (let i = 0; i + 3 < p.length; i += 2) {
      const at = (t: number) => out.push(p[i] + (p[i + 2] - p[i]) * t, p[i + 1] + (p[i + 3] - p[i + 1]) * t);
      if (i > 0) at(0.25);
      if (i + 5 < p.length) at(0.75);
    }
    out.push(p[p.length - 2], p[p.length - 1]);
    p = out;
  }
  return p;
}

/** The way an edge leaves one of its ends, looking `far` metres ahead. */
function away(e: RoadEdge, end: 0 | 1, far: number): [number, number] {
  const n = e.x.length;
  const from = end ? n - 1 : 0;
  const step = end ? -1 : 1;
  let i = from;
  while (i + step >= 0 && i + step < n && Math.abs(e.s[i] - e.s[from]) < far) i += step;
  const dx = e.x[i] - e.x[from];
  const dz = e.z[i] - e.z[from];
  const l = Math.hypot(dx, dz) || 1;
  return [dx / l, dz / l];
}

/** Width of an arm to its left and right as seen from the junction: carriageway, then with its sidewalk. */
export function armSides(e: RoadEdge, end: 0 | 1): { half: number; left: number; right: number } {
  const { half, walkL, walkR } = e.style;
  return end ? { half, left: half + walkR, right: half + walkL } : { half, left: half + walkL, right: half + walkR };
}

/** Where the edges of two neighbouring arms meet, as distances along each. */
export function cornerOf(a: Arm, b: Arm, wa: number, wb: number): [number, number] | null {
  // Turning from a to b by the angle between them.
  let th = b.angle - a.angle;
  if (th <= 0) th += Math.PI * 2;
  const s = Math.sin(th);
  if (th > Math.PI * 0.94 || s < 0.05) return null;
  const c = Math.cos(th);
  return [(wb + wa * c) / s, (wa + wb * c) / s];
}

function trimNode(n: RoadNode, edges: RoadEdge[]): void {
  const m = n.arms.length;
  if (m === 1) return;
  for (let k = 0; k < m; k++) {
    const a = n.arms[k];
    const b = n.arms[(k + 1) % m];
    // Seen from above with z south, the next arm lies clockwise: to the right of a, the left of b.
    const wa = armSides(edges[a.edge], a.end).right;
    const wb = armSides(edges[b.edge], b.end).left;
    const at = cornerOf(a, b, wa, wb);
    const round = m === 2 ? 1 : 3.5;
    const cap = 34;
    if (at) {
      a.trim = Math.max(a.trim, Math.min(cap, at[0] + round));
      b.trim = Math.max(b.trim, Math.min(cap, at[1] + round));
    } else {
      a.trim = Math.max(a.trim, 1);
      b.trim = Math.max(b.trim, 1);
    }
  }
}

/** The town cell a place lies in, by its middle; null out in the country. */
export function cellNear(cells: readonly TownCell[], x: number, z: number): TownCell | null {
  let best: TownCell | null = null;
  let near = Infinity;
  for (const c of cells) {
    const d = Math.hypot(c.x - x, c.z - z);
    if (d < near && d < 0.72 * Math.max(c.w, c.h)) {
      near = d;
      best = c;
    }
  }
  return best;
}
