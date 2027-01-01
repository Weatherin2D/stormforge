/**
 * Roads, junctions, sidewalks and plots as triangles, and what stands along them: street lights,
 * traffic lights, crash barriers, bridge piers, parked cars and street trees.
 */
import { HOLD } from "./harm";
import { M, SURFACE, addCar, pack, type Built, type GroundPatch } from "./buildings";
import { armSides, cornerOf, type Ground, type RoadEdge, type RoadNode, type RoadPlan } from "./plan";
import { ROAD_KINDS, type TownSpec } from "./specs";

/** Kinds of road surface after the eight road types. Those of plots start at 20, see SURFACE. */
export const ROAD_SURFACE = { joint: 8, walk: 9, kerb: 10, verge: 11, bank: 13, bridge: 14, loose: 15, rail: 16 } as const;
/** Bits of the flags every road vertex carries. */
export const FLAG = { lines: 1, crossA: 2, crossB: 4, stopA: 8, stopB: 16, lampL: 32, lampR: 64, oneWay: 128, town: 256 } as const;

/** Numbers per vertex: place (3), normal (3), across, along, length, kind, half width, lanes, median, condition, lane width, flags, lamp gap, layer + seed. */
export const GROUND_VERTEX = 18;

/** Street lights hang this high, m. */
export function lampHeight(rank: number): number {
  return rank >= 6 ? 11 : rank >= 4 ? 8.5 : 6.5;
}

interface Section {
  x: number;
  z: number;
  y: number;
  /** From the end of the junction, m. */
  s: number;
  /** To the right. */
  rx: number;
  rz: number;
  gap: number;
}

const cache = new WeakMap<RoadEdge, Section[]>();

/** Cross-sections of an edge between its junctions. */
export function sections(e: RoadEdge): Section[] {
  const known = cache.get(e);
  if (known) return known;
  const from = e.trimA;
  const to = Math.max(from + 0.01, e.length - e.trimB);
  const at = (s: number): Omit<Section, "rx" | "rz" | "s"> => {
    let i = 1;
    while (i < e.s.length - 1 && e.s[i] < s) i++;
    const t = Math.min(1, Math.max(0, (s - e.s[i - 1]) / Math.max(1e-6, e.s[i] - e.s[i - 1])));
    const mix = (a: Float32Array) => a[i - 1] + (a[i] - a[i - 1]) * t;
    return { x: mix(e.x), z: mix(e.z), y: mix(e.y), gap: mix(e.gap) };
  };
  const stops = [from];
  for (let i = 1; i < e.s.length - 1; i++) if (e.s[i] > from + 1.5 && e.s[i] < to - 1.5) stops.push(e.s[i]);
  stops.push(to);
  const out = stops.map((s) => ({ ...at(s), s: s - from, rx: 0, rz: 0 }));
  for (let i = 0; i < out.length; i++) {
    const a = out[Math.max(0, i - 1)];
    const b = out[Math.min(out.length - 1, i + 1)];
    let dx = b.x - a.x;
    let dz = b.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    dx /= l;
    dz /= l;
    out[i].rx = -dz;
    out[i].rz = dx;
  }
  cache.set(e, out);
  return out;
}

export interface Glow {
  x: number;
  y: number;
  z: number;
  /** r, g, b */
  c: [number, number, number];
  /** Radius of the lamp itself, m. */
  size: number;
  /** Foot of its pole. */
  fx: number;
  fz: number;
}

export class GroundMesh {
  readonly v: number[] = [];
  readonly index: number[] = [];

  /** The middle of the chunk is taken off every place, so that single precision is enough. */
  constructor(private readonly ox: number, private readonly oz: number) {}

  /** Look shared by the vertices that follow: from the half width to layer + seed. */
  look: [number, number, number, number, number, number, number, number] = [0, 0, 0, 1, 0, 0, 0, 0];

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, across: number, along: number, length: number, kind: number): number {
    this.v.push(x - this.ox, y, z - this.oz, nx, ny, nz, across, along, length, kind, ...this.look);
    return this.v.length / GROUND_VERTEX - 1;
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.index.push(a, b, c, a, c, d);
  }
}

export function layPatch(mesh: GroundMesh, p: GroundPatch, ground: Ground): void {
  const cols = p.across + 1;
  const rows = p.pts.length / 2 / cols;
  // A lawn lies level with the sidewalk; what is laid on it a little higher.
  const lift = 0.15 + p.layer * 0.03;
  mesh.look = [0, 0, 0, 1, 0, 0, 0, p.layer + Math.min(0.99, p.seed)];
  const first = mesh.v.length / GROUND_VERTEX;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const k = (c + cols * r) * 2;
      const x = p.pts[k];
      const z = p.pts[k + 1];
      mesh.vertex(x, ground.height(x, z) + lift, z, 0, 1, 0, (p.w * c) / p.across, (p.d * r) / (rows - 1), p.w + Math.floor(p.d) * 1000, p.kind);
    }
  }
  for (let r = 0; r + 1 < rows; r++) for (let c = 0; c + 1 < cols; c++) mesh.quad(first + c + cols * r, first + c + 1 + cols * r, first + c + 1 + cols * (r + 1), first + c + cols * (r + 1));
}

const UP = 0.05;
const KERB = 0.14;

export interface RoadParts {
  mesh: GroundMesh;
  built: Built;
  glows: Glow[];
  ground: Ground;
}

const WARM: Glow["c"] = [1, 0.72, 0.42];
const WHITE: Glow["c"] = [0.95, 0.93, 0.86];
const POLE = pack([0.2, 0.21, 0.22]);

/** The sections i0 to i1 of an edge, with everything that belongs to them. */
export function layEdge(plan: RoadPlan, id: number, i0: number, i1: number, towns: readonly TownSpec[], o: RoadParts): void {
  const e = plan.edges[id];
  const all = sections(e);
  const { mesh, built, ground } = o;
  const st = e.style;
  const length = all[all.length - 1].s;
  const nA = plan.nodes[e.a];
  const nB = plan.nodes[e.b];
  const kind = ROAD_KINDS.indexOf(st.kind);
  const gravel = !st.paved;
  const inTown = e.town >= 0;
  const seed = ((id * 0.618034) % 1) * 0.98;
  let flags = 0;
  if (st.markings) flags |= FLAG.lines;
  if (st.oneWay) flags |= FLAG.oneWay;
  if (inTown) flags |= FLAG.town;
  if (st.lights !== "none") flags |= FLAG.lampR;
  if (st.lights === "both") flags |= FLAG.lampL;
  const stops = (n: RoadNode) => n.arms.length > 2 && st.paved && (n.signals || st.rank < n.rank || (st.rank >= 4 && n.arms.length > 3));
  const crosses = (n: RoadNode) => n.arms.length > 2 && st.walkL + st.walkR > 0 && (n.signals || n.rank >= 4);
  if (length > 24) {
    if (stops(nA)) flags |= FLAG.stopA;
    if (stops(nB)) flags |= FLAG.stopB;
    if (crosses(nA)) flags |= FLAG.crossA;
    if (crosses(nB)) flags |= FLAG.crossB;
  }
  const layer = st.oneWay ? 0 : 1;
  const bridgeAt = (k: number) => {
    const p = all[Math.min(all.length - 1, k)];
    return p.gap > 4.2 || (p.gap > 1.2 && ground.wet(p.x, p.z));
  };

  /** A strip along the edge from `a` to `b` metres right of the middle. */
  const strip = (what: number, a: number, b: number, ya: (p: Section) => number, yb: (p: Section) => number, from = i0, to = i1, ua = a, ub = b) => {
    let last = -1;
    for (let i = from; i <= to; i++) {
      const p = all[i];
      const y0 = ya(p);
      const y1 = yb(p);
      const w = b - a;
      const l = Math.hypot(w, y1 - y0) || 1;
      const up = w === 0 ? 0 : Math.abs(w) / l;
      const out = w === 0 ? Math.sign(a) || 1 : (-Math.sign(w) * (y1 - y0)) / l;
      const v = mesh.vertex(p.x + p.rx * a, y0, p.z + p.rz * a, p.rx * out, up, p.rz * out, ua, p.s, length, what);
      mesh.vertex(p.x + p.rx * b, y1, p.z + p.rz * b, p.rx * out, up, p.rz * out, ub, p.s, length, what);
      if (last >= 0) mesh.quad(last, last + 1, v + 1, v);
      last = v;
    }
  };

  const top = (p: Section) => p.y + UP;
  const walkY = (p: Section) => p.y + UP + KERB;
  mesh.look = [st.half, st.lanes, st.median, st.quality, st.laneWidth, flags, st.lightGap, layer + seed];
  strip(kind, -st.half, st.half, top, top);
  const edgeL = st.half + st.walkL;
  const edgeR = st.half + st.walkR;
  mesh.look = [st.half, st.lanes, st.median, st.quality, st.laneWidth, flags, st.lightGap, 1 + seed];
  for (const [w, side] of [[st.walkL, -1], [st.walkR, 1]]) {
    if (w <= 0) continue;
    strip(ROAD_SURFACE.kerb, side * st.half, side * st.half, top, walkY, i0, i1, 0, KERB);
    strip(st.verge ? ROAD_SURFACE.verge : ROAD_SURFACE.walk, side * st.half, side * (st.half + w), walkY, walkY, i0, i1, 0, w);
  }
  if (st.median > 0.5) {
    const m = st.median / 2 - 0.3;
    strip(ROAD_SURFACE.kerb, -m, -m, top, walkY, i0, i1, 0, KERB);
    strip(ROAD_SURFACE.kerb, m, m, top, walkY, i0, i1, 0, KERB);
    mesh.look = [st.half, 1, 0, st.quality, 0, 0, 0, 1 + seed];
    strip(SURFACE.lawn, -m, m, walkY, walkY);
    if (st.kind === "motorway") strip(ROAD_SURFACE.bridge, 0, 0, walkY, (p) => p.y + 1.05, i0, i1, 0, 1);
  }

  // Sides: earth down to the ground, or a bridge on piers.
  mesh.look = [st.half, st.lanes, st.median, st.quality, st.laneWidth, 0, 0, seed];
  for (let i = i0; i < i1; i++) {
    const p = all[i];
    const q = all[i + 1];
    const bridge = bridgeAt(i) || bridgeAt(i + 1);
    if (!bridge) {
      if (inTown && p.gap < 0.5 && q.gap < 0.5) continue;
      for (const side of [-1, 1]) {
        const near = side < 0 ? edgeL : edgeR;
        const lift = (side < 0 ? st.walkL : st.walkR) > 0 ? UP + KERB : UP;
        const foot = (s: Section) => {
          const out = near + (gravel ? 0.8 : 1.4) + Math.max(0, s.gap) * 1.7;
          return [s.x + s.rx * out * side, s.z + s.rz * out * side, out];
        };
        const [ax, az, ao] = foot(p);
        const [bx, bz, bo] = foot(q);
        const lean = Math.min(0.8, Math.max(0, p.gap) * 0.3);
        const nx = p.rx * side * lean;
        const nz = p.rz * side * lean;
        const a = mesh.vertex(p.x + p.rx * near * side, p.y + lift, p.z + p.rz * near * side, nx, 1, nz, 0, p.s, length, ROAD_SURFACE.bank);
        mesh.vertex(ax, ground.height(ax, az) - 0.05, az, nx, 1, nz, ao - near, p.s, length, ROAD_SURFACE.bank);
        mesh.vertex(bx, ground.height(bx, bz) - 0.05, bz, nx, 1, nz, bo - near, q.s, length, ROAD_SURFACE.bank);
        mesh.vertex(q.x + q.rx * near * side, q.y + lift, q.z + q.rz * near * side, nx, 1, nz, 0, q.s, length, ROAD_SURFACE.bank);
        mesh.quad(a, a + 1, a + 2, a + 3);
      }
    } else {
      for (const [w, side] of [[edgeL, -1], [edgeR, 1]]) {
        strip(ROAD_SURFACE.bridge, side * (w + 0.25), side * (w + 0.25), (s) => s.y - 1.35, (s) => s.y + 1.05, i, i + 1, 0, 2.4);
        strip(ROAD_SURFACE.bridge, side * w, side * (w + 0.25), (s) => s.y + 1.05, (s) => s.y + 1.05, i, i + 1, 2.3, 2.4);
        strip(ROAD_SURFACE.bridge, side * w, side * w, (s) => s.y, (s) => s.y + 1.05, i, i + 1, 1.35, 2.4);
      }
      strip(ROAD_SURFACE.bridge, -edgeL - 0.25, edgeR + 0.25, (s) => s.y - 1.35, (s) => s.y - 1.35, i, i + 1, 0, 0.3);
    }
  }

  const parts = built.parts;
  const from = all[i0].s;
  const to = all[i1].s;
  /** A place on the road: `s` metres along it, `a` metres to the right. */
  const spot = (s: number, a: number): { x: number; y: number; z: number; yaw: number; gap: number } => {
    let i = i0 + 1;
    while (i < i1 && all[i].s < s) i++;
    const p = all[i - 1];
    const q = all[i];
    const t = Math.min(1, Math.max(0, (s - p.s) / Math.max(1e-6, q.s - p.s)));
    const m = (f: "x" | "z" | "y" | "rx" | "rz" | "gap") => p[f] + (q[f] - p[f]) * t;
    const rx = m("rx");
    const rz = m("rz");
    // The way ahead is a quarter turn left of the right-hand side.
    return { x: m("x") + rx * a, z: m("z") + rz * a, y: m("y") + UP, yaw: Math.atan2(-rx, rz), gap: m("gap") };
  };
  const each = (gap: number, start: number, f: (s: number, k: number) => void) => {
    for (let k = Math.max(0, Math.ceil((from - start) / gap)); start + gap * k < to; k++) f(start + gap * k, k);
  };
  let salt = id * 7919 + 13;
  const rnd = () => {
    salt = (Math.imul(salt, 48271) >>> 0) % 2147483647;
    return salt / 2147483647;
  };

  // Piers under bridges, clear of the road below.
  each(32, 16, (s) => {
    const p = spot(s, (edgeR - edgeL) / 2);
    if (p.gap < 3.6) return;
    if (plan.overs.some((v) => Math.hypot(v.x - p.x, v.z - p.z) < plan.strokes[v.under].style.half + 5)) return;
    const wide = edgeL + edgeR;
    const y = p.y - p.gap - 2;
    for (const q of wide > 14 ? [-0.27, 0.27] : [0]) {
      const c = spot(s, (edgeR - edgeL) / 2 + q * wide);
      parts.drum.push(c.x, y, c.z, p.yaw, 1.7, p.gap + 1.2, 1.7, M.concrete, pack([0.42, 0.41, 0.39]), 0.5, 0, 0, c.x, c.z, HOLD.fixed, 0);
    }
    parts.box.push(p.x, p.y - 2.3, p.z, p.yaw, 1.9, 1, wide * 0.86, M.concrete, pack([0.42, 0.41, 0.39]), 0.5, 0, 3, p.x, p.z, HOLD.fixed, 0);
  });

  if (st.lights !== "none") {
    const h = lampHeight(st.rank);
    const color = st.rank >= 6 || (inTown && towns[e.town].style === "modern") ? WHITE : WARM;
    for (const side of st.lights === "both" ? [1, -1] : [1]) {
      each(st.lightGap, st.lightGap * (side > 0 ? 0.5 : 1), (s) => {
        if (s > length - 3) return;
        const out = st.half + ((side > 0 ? st.walkR : st.walkL) > 0 ? 0.55 : 0.9);
        const p = spot(s, out * side);
        const base = p.y + KERB;
        parts.drum.push(p.x, base, p.z, 0, 0.17, h, 0.17, M.plant, POLE, 0.1, 0, 0, p.x, p.z, HOLD.pole, 0);
        const arm = spot(s, (out - 1.05) * side);
        parts.box.push(arm.x, base + h - 0.1, arm.z, arm.yaw, 0.09, 0.09, 2.1, M.plant, POLE, 0.1, 0, h - 0.1, p.x, p.z, HOLD.pole, 0);
        const lamp = spot(s, (out - 2) * side);
        parts.box.push(lamp.x, base + h - 0.16, lamp.z, lamp.yaw, 0.32, 0.13, 0.75, M.lamp, pack(color), 0.1, 0, h - 0.16, p.x, p.z, HOLD.pole, 0);
        o.glows.push({ x: lamp.x, y: base + h - 0.25, z: lamp.z, c: color, size: 0.3, fx: p.x, fz: p.z });
      });
    }
  }
  if (st.barriers) {
    mesh.look = [st.half, 0, 0, st.quality, 0, 0, 0, seed];
    for (const [w, side] of [[edgeL, -1], [edgeR, 1]]) strip(ROAD_SURFACE.rail, side * (w + 0.1), side * (w + 0.1), (p) => p.y + 0.42, (p) => p.y + 0.78, i0, i1, 0, 0.36);
    each(6, 3, (s) => {
      for (const [w, side] of [[edgeL, -1], [edgeR, 1]]) {
        const p = spot(s, side * (w + 0.2));
        if (p.gap < 4) parts.box.push(p.x, p.y - 0.5, p.z, p.yaw, 0.12, 1.25, 0.12, M.plant, POLE, 0.1, 0, 0, p.x, p.z, HOLD.fixed, 0);
      }
    });
  }

  const town = inTown ? towns[e.town] : null;
  const lush = town ? town.trees : 0.8;
  if (st.trees || (st.verge && town)) {
    const plant = (a: number, gap: number, tall: number) =>
      each(gap, gap * 0.4, (s) => {
        if (s < 9 || s > length - 9 || rnd() > lush) return;
        const p = spot(s + (rnd() - 0.5) * 3, a);
        if (p.gap < 1.5 && !ground.wet(p.x, p.z)) built.trees.push({ x: p.x, z: p.z, h: tall * (0.7 + 0.6 * rnd()), seed: rnd() });
      });
    if (st.median > 2 && st.kind !== "motorway") plant(0, 15, 9);
    if (st.walkL > 0 || !inTown) plant(-(st.half + (inTown ? 1 : 4.5)), 13, 7);
    if (st.walkR > 0 || !inTown) plant(st.half + (inTown ? 1 : 4.5), 13, 7);
  }
  if (town && st.shoulder >= 1.7 && town.cars > 0) {
    for (const side of [-1, 1])
      each(6.4, 14, (s) => {
        const r = rnd();
        if (s > length - 14 || r > town.cars * 0.75) return;
        const p = spot(s, side * (st.half - 1.15));
        addCar(parts, p.x, p.y, p.z, p.yaw + (side < 0 ? 0 : Math.PI), rnd());
      });
  }
}

/** Curve from a to b that leaves toward c. */
function bend(ax: number, az: number, bx: number, bz: number, c: [number, number] | null, steps: number): [number, number][] {
  const out: [number, number][] = [];
  const [cx, cz] = c ?? [(ax + bx) / 2, (az + bz) / 2];
  for (let q = 0; q <= steps; q++) {
    const t = q / steps;
    const u = 1 - t;
    out.push([u * u * ax + 2 * u * t * cx + t * t * bx, u * u * az + 2 * u * t * cz + t * t * bz]);
  }
  return out;
}

export function layNode(plan: RoadPlan, id: number, o: RoadParts): void {
  const n = plan.nodes[id];
  const { mesh, built } = o;
  const m = n.arms.length;
  if (!m || n.merge) return;
  const seed = (id * 0.7548) % 1;
  const best = n.arms.reduce((a, b) => (plan.edges[b.edge].style.rank > plan.edges[a.edge].style.rank ? b : a));
  const st = plan.edges[best.edge].style;
  const surface = st.paved ? ROAD_SURFACE.joint : ROAD_SURFACE.loose;
  mesh.look = [st.half, st.lanes, 0, st.quality, st.laneWidth, st.lights === "none" ? 0 : FLAG.lampR, 0, 2 + seed * 0.98];
  const top = n.y + UP;
  if (m === 1) {
    const e = plan.edges[n.arms[0].edge];
    // A turning circle at the end of a street.
    if (e.town < 0 || e.style.rank >= 4) return;
    const R = 8.6;
    const walk = Math.max(e.style.walkL, e.style.walkR);
    const mid = mesh.vertex(n.x, top, n.z, 0, 1, 0, 0, 0, 0, surface);
    const open = Math.asin(Math.min(0.95, (e.style.half + 0.5) / R));
    const N = 28;
    for (let k = 0; k <= N; k++) {
      const a = n.arms[0].angle + open + ((Math.PI * 2 - 2 * open) * k) / N;
      const c = Math.cos(a);
      const s = Math.sin(a);
      mesh.vertex(n.x + c * R, top, n.z + s * R, 0, 1, 0, c * R, s * R, 0, surface);
      if (k) mesh.index.push(mid, mid + k, mid + k + 1);
    }
    mesh.index.push(mid, mid + N + 1, mid + 1);
    if (walk > 0) {
      let last = -1;
      for (let k = 0; k <= N; k++) {
        const a = n.arms[0].angle + open + ((Math.PI * 2 - 2 * open) * k) / N;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const v = mesh.vertex(n.x + c * R, top + KERB, n.z + s * R, 0, 1, 0, 0, a * R, 0, ROAD_SURFACE.walk);
        mesh.vertex(n.x + c * (R + walk), top + KERB, n.z + s * (R + walk), 0, 1, 0, walk, a * R, 0, ROAD_SURFACE.walk);
        if (last >= 0) mesh.quad(last, last + 1, v + 1, v);
        last = v;
      }
    }
    return;
  }

  interface End {
    x: number;
    z: number;
    y: number;
    dx: number;
    dz: number;
    half: number;
    left: number;
    right: number;
    e: RoadEdge;
  }
  const ends: End[] = n.arms.map((a) => {
    const e = plan.edges[a.edge];
    const all = sections(e);
    const p = all[a.end ? all.length - 1 : 0];
    // Away from the junction, square to the last cross-section, so that both fit without a gap.
    const f = a.end ? -1 : 1;
    return { x: p.x, z: p.z, y: p.y, dx: p.rz * f, dz: -p.rx * f, e, ...armSides(e, a.end) };
  });
  const mid = mesh.vertex(n.x, top, n.z, 0, 1, 0, 0, 0, 0, surface);
  const rim: number[] = [];
  const paths: [number, number, number][][] = [];
  const meet = (a: End, b: End, wa: number, wb: number, k: number): [number, number] | null => {
    const at = cornerOf(n.arms[k], n.arms[(k + 1) % m], wa, wb);
    if (!at) return null;
    // Where the two edges cross, worked out from the ends themselves.
    const ax = a.x - a.dz * wa;
    const az = a.z + a.dx * wa;
    const bx = b.x + b.dz * wb;
    const bz = b.z - b.dx * wb;
    const det = a.dx * b.dz - a.dz * b.dx;
    if (Math.abs(det) < 0.08) return null;
    const t = ((bx - ax) * b.dz - (bz - az) * b.dx) / det;
    return t > 0 || t < -60 ? null : [ax + a.dx * t, az + a.dz * t];
  };
  for (let k = 0; k < m; k++) {
    const a = ends[k];
    const b = ends[(k + 1) % m];
    const STEPS = 6;
    const inner = bend(a.x - a.dz * a.half, a.z + a.dx * a.half, b.x + b.dz * b.half, b.z - b.dx * b.half, meet(a, b, a.half, b.half, k), STEPS);
    // The arm's own width first, then round the corner.
    const at = (q: number) => a.y + ((b.y - a.y) * q) / STEPS + UP;
    if (k === 0) rim.push(mesh.vertex(a.x + a.dz * a.half, a.y + UP, a.z - a.dx * a.half, 0, 1, 0, a.x + a.dz * a.half - n.x, a.z - a.dx * a.half - n.z, 0, surface));
    inner.forEach(([x, z], q) => rim.push(mesh.vertex(x, at(q), z, 0, 1, 0, x - n.x, z - n.z, 0, surface)));
    if (a.right > a.half + 0.1 || b.left > b.half + 0.1) {
      const outer = bend(a.x - a.dz * a.right, a.z + a.dx * a.right, b.x + b.dz * b.left, b.z - b.dx * b.left, meet(a, b, a.right, b.left, k), STEPS);
      paths.push(inner.flatMap(([x, z], q) => [[x, at(q), z], [outer[q][0], at(q), outer[q][1]]] as [number, number, number][]));
    }
  }
  for (let q = 1; q < rim.length; q++) mesh.index.push(mid, rim[q - 1], rim[q]);
  for (const path of paths) {
    let along = 0;
    let last = -1;
    for (let q = 0; q < path.length; q += 2) {
      const [x, y, z] = path[q];
      const [ox, , oz] = path[q + 1];
      if (q) along += Math.hypot(x - path[q - 2][0], z - path[q - 2][2]);
      const w = Math.hypot(ox - x, oz - z);
      const nx = w > 0 ? (x - ox) / w : 0;
      const nz = w > 0 ? (z - oz) / w : 0;
      const v = mesh.vertex(x, y, z, nx, 0, nz, 0, along, 0, ROAD_SURFACE.kerb);
      mesh.vertex(x, y + KERB, z, nx, 0, nz, KERB, along, 0, ROAD_SURFACE.kerb);
      mesh.vertex(x, y + KERB, z, 0, 1, 0, 0, along, 0, ROAD_SURFACE.walk);
      mesh.vertex(ox, y + KERB, oz, 0, 1, 0, w, along, 0, ROAD_SURFACE.walk);
      if (last >= 0) {
        mesh.quad(last, last + 1, v + 1, v);
        mesh.quad(last + 2, last + 3, v + 3, v + 2);
      }
      last = v;
    }
  }

  if (n.signals) {
    ends.forEach((a, k) => {
      // On the far left corner of every arm, facing the cars that come along it.
      const out = a.half + 0.7;
      const x = a.x + a.dz * out;
      const z = a.z - a.dx * out;
      const yaw = Math.atan2(a.dz, a.dx);
      const y = a.y + UP + KERB;
      built.parts.drum.push(x, y, z, 0, 0.16, 5.6, 0.16, M.plant, POLE, 0.1, 0, 0, x, z, HOLD.pole, 0);
      const reach = Math.min(5.5, a.half * 0.6);
      const r = (d: number) => [x - a.dz * d, z + a.dx * d];
      const [bx, bz] = r(reach / 2);
      built.parts.box.push(bx, y + 5.5, bz, yaw, 0.12, 0.12, reach, M.plant, POLE, 0.1, 0, 5.5, x, z, HOLD.pole, 0);
      const go = k % 2;
      for (const [d, h] of [[reach, 4.8], [0, 2.8]]) {
        const [sx, sz] = r(d);
        built.parts.box.push(sx + a.dx * 0.1, y + h, sz + a.dz * 0.1, yaw, 0.28, 1, 0.36, M.signal, 0, go ? 0.75 : 0.25, 0, h, x, z, HOLD.pole, 0);
        o.glows.push({ x: sx + a.dx * 0.3, y: y + h + (go ? 0.17 : 0.83), z: sz + a.dz * 0.3, c: go ? [0.05, 0.9, 0.4] : [1, 0.08, 0.03], size: 0.12, fx: x, fz: z });
      }
    });
  }
}
