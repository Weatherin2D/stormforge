/**
 * Towns and roads for looking at from afar: one plain box for a building, one flat piece for a block,
 * and the middle line of every road. All of a city comes to a few lists that are drawn in one go each.
 */
import { M, PART, type Built } from "./buildings";
import { HOLD } from "./harm";
import type { Ground, RoadPlan, TownCell } from "./plan";
import { sections } from "./roadMesh";
import { ROAD_KINDS, SUBURB_KINDS, type RoadKind, type SuburbKind } from "./specs";

/** Numbers per box: x, y, z, turn | width, height, depth, material | wall, roof, piece, hold | x and z of its building. */
export const MASS = 14;
/** Lower than this a building is left out first, m. */
export const LOW = 9;

/** The boxes of a piece, with what it is made of; `piece` is its number. */
export function masses(built: Built, piece: number, out: number[]): void {
  const roofs = new Map<string, { color: number; high: number }>();
  const main = new Map<string, number>();
  const { box, gable, hip, drum } = built.parts;
  const key = (p: number[], q: number) => `${p[q + 12]},${p[q + 13]}`;
  for (const p of [gable, hip])
    for (let q = 0; q < p.length; q += PART) {
      const k = key(p, q);
      const old = roofs.get(k);
      if (!old || p[q + 5] > old.high) roofs.set(k, { color: p[q + 8], high: p[q + 5] });
    }
  const size = (p: number[], q: number) => p[q + 4] * p[q + 5] * p[q + 6];
  const push = (p: number[], q: number, high: number, roof: number) =>
    out.push(p[q], p[q + 1], p[q + 2], p[q + 3], p[q + 4], high, p[q + 6], p[q + 7], p[q + 8], roof, piece, p[q + 14], p[q + 12], p[q + 13]);
  for (const p of [box, drum])
    for (let q = 0; q < p.length; q += PART) {
      if (p[q + 14] > HOLD.tower || p[q + 4] < 3 || p[q + 6] < 3 || p[q + 5] < 2.4) continue;
      // The parts of a tower stand on each other and all show.
      if (p[q + 5] + p[q + 11] > 14 && p[q + 5] > 6) push(p, q, p[q + 5], -1);
      else if (p[q + 11] < 0.01 && p[q + 7] === M.terrace) push(p, q, p[q + 5] + 0.5 * (roofs.get(key(p, q))?.high ?? 0), roofs.get(key(p, q))?.color ?? -1);
      else if (p === box && p[q + 11] < 0.01 && !(size(box, main.get(key(p, q)) ?? q) > size(p, q))) main.set(key(p, q), q);
    }
  for (const [k, q] of main) {
    if (box[q + 7] === M.terrace) continue;
    const roof = roofs.get(k);
    // A roof looks about half as high as its ridge.
    push(box, q, box[q + 5] + 0.5 * (roof?.high ?? 0), roof?.color ?? -1);
  }
}

/** Numbers per corner of the ground: x, y, z | kind (-1: streets between the blocks), piece. */
export const SHEET = 5;

export interface Sheets {
  v: number[];
  index: number[];
}

/** The ground of a cell: streets below, blocks on top. */
export function sheets(c: TownCell, piece: number, ground: Ground, out: Sheets): void {
  const lay = (s0: number, s1: number, t0: number, t1: number, kind: number, lift: number) => {
    const cols = Math.max(1, Math.ceil(((s1 - s0) * c.w) / 170));
    const rows = Math.max(1, Math.ceil(((t1 - t0) * c.h) / 170));
    const first = out.v.length / SHEET;
    for (let r = 0; r <= rows; r++)
      for (let q = 0; q <= cols; q++) {
        const [x, z] = c.at(s0 + ((s1 - s0) * q) / cols, t0 + ((t1 - t0) * r) / rows);
        out.v.push(x, ground.height(x, z) + lift, z, kind, piece);
      }
    for (let r = 0; r < rows; r++)
      for (let q = 0; q < cols; q++) {
        const a = first + q + (cols + 1) * r;
        out.index.push(a, a + 1, a + cols + 2, a, a + cols + 2, a + cols + 1);
      }
  };
  lay(0, 1, 0, 1, -1, 0.2);
  for (const b of c.blocks) lay(b.s0 + b.gap[0] / c.w, b.s1 - b.gap[1] / c.w, b.t0 + b.gap[2] / c.h, b.t1 - b.gap[3] / c.h, kindOf(c.kind), 0.6);
}

const kindOf = (k: SuburbKind) => SUBURB_KINDS.indexOf(k);

/** Numbers per stretch of road: from x, y, z, half width | to x, y, z, kind | lamps (0 none, 1 warm, 2 white), spare, drawn by hand, spare. */
export const LINE = 12;
/** Roads may leave their true line by this much, m. */
const ASTRAY = 2;

export function roadLines(plan: RoadPlan, edge: number, put: (x: number, z: number) => number[] | null): void {
  const e = plan.edges[edge];
  const all = sections(e);
  const st = e.style;
  const kind = ROAD_KINDS.indexOf(st.kind as RoadKind);
  const lamps = st.lights === "none" ? 0 : st.rank >= 6 ? 2 : 1;
  const nodes = [plan.nodes[e.a], ...all, plan.nodes[e.b]];
  let i = 0;
  while (i < nodes.length - 1) {
    // As far as one straight line will do.
    let j = i + 1;
    while (j + 1 < nodes.length && j - i < 24 && Math.hypot(nodes[j + 1].x - nodes[i].x, nodes[j + 1].z - nodes[i].z) < 400 && straight(nodes, i, j + 1)) j++;
    const a = nodes[i];
    const b = nodes[j];
    put((a.x + b.x) / 2, (a.z + b.z) / 2)?.push(a.x, a.y + 0.5, a.z, st.half + 0.4 * (st.walkL + st.walkR), b.x, b.y + 0.5, b.z, kind, lamps, 0, e.road >= 0 ? 1 : 0, 0);
    i = j;
  }
}

function straight(p: readonly { x: number; y: number; z: number }[], i: number, j: number): boolean {
  const a = p[i];
  const b = p[j];
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const l2 = Math.max(1e-6, dx * dx + dz * dz);
  for (let k = i + 1; k < j; k++) {
    const t = Math.min(1, Math.max(0, ((p[k].x - a.x) * dx + (p[k].z - a.z) * dz) / l2));
    if (Math.hypot(a.x + dx * t - p[k].x, a.z + dz * t - p[k].z) > ASTRAY || Math.abs(a.y + (b.y - a.y) * t - p[k].y) > ASTRAY) return false;
  }
  return true;
}
