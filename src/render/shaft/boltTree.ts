/**
 * The shape of a lightning flash, grown the way a leader grows: it feels its way from the charge it starts in, kinked
 * at every scale, forks forward at sharp angles, and what it leaves behind carries as much current as there is channel
 * hanging on it. So the way to the ground is bright and thick, and forks thin out toward their tips by themselves.
 *
 * In world metres, coarse: thunder and the light on the clouds use it as it is, boltMesh.ts roughens it for the picture.
 */

import { isCgKind, type LightningKind } from "../../sim/FluidSolver";

export type P3 = [number, number, number];

/** Which strokes of a flash run through a piece: all of them, only those to the first or the second place on the ground, or the leader and the first stroke alone. */
export const SHARED = 0;
export const FIRST_FOOT = 1;
export const SECOND_FOOT = 2;
export const SIDE = 3;

export interface BoltSeg3 {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  /** Share of the full current, 0..1. */
  bright: number;
  width: number;
  /** When the leader gets here, as a share of its whole way, 0..1, at both ends. */
  born: number;
  grown: number;
  /** The same for the place where it, or what it hangs on, left the main channel. */
  root: number;
  path: number;
}

export interface BoltTree {
  segs: BoltSeg3[];
  /** 6 light samples: xyz + weight. */
  lights: Float32Array;
  mid: P3;
  strength: number;
  /** How far the leader has to come until it is complete, m. */
  reach: number;
  /** How far down the channel it comes out of the cloud, 0..1. */
  exit: number;
  /**
   * Where each kind of segment ends, for the thunder engine:
   * [0, e0) main channel, [e0, e1) forks, [e1, e2) twigs, [e2, e3) streamers,
   * [e3, end) main channel again.
   */
  kindEdges: [number, number, number, number];
}

export interface BoltPlan {
  kind: LightningKind;
  from: P3;
  to: P3;
  /** Places it passes on its way, in order. */
  via?: P3[];
  /** How many of those places lie inside the cloud, where the channel itself stays hidden. */
  hidden?: number;
  /** 0..1. */
  strength: number;
  seed: number;
  widthScale?: number;
  /** Later strokes of it reach the ground somewhere else. */
  forked?: boolean;
  /** Runs to the ground, whatever its kind. */
  cg?: boolean;
  /** Height of the land, m. */
  ground: (x: number, z: number) => number;
}

/** Most pieces in a tree. */
const MAX_SEGS = 208;

export function rng32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bell-shaped chance, a little over half of it within 0.4 of 0. */
export const bell = (R: () => number): number => R() + R() + R() + R() - 2;

const away = (a: P3, b: P3): number => Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

export function unit(v: P3): P3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Adds a kinked way from a to b to `out` (without a itself): 2 ** levels pieces, pushed sideways at every scale alike. */
export function wander(R: () => number, a: P3, b: P3, levels: number, amp: number, out: P3[], swing = 1, flat = 1): void {
  if (levels <= 0) {
    out.push(b);
    return;
  }
  const d: P3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const l2 = Math.max(1e-6, d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
  const t = 0.34 + 0.32 * R();
  const g: P3 = [bell(R), bell(R) * flat, bell(R)];
  const along = (g[0] * d[0] + g[1] * d[1] + g[2] * d[2]) / l2;
  const s = Math.sqrt(l2) * amp * swing;
  const m: P3 = [
    a[0] + d[0] * t + (g[0] - d[0] * along) * s,
    a[1] + d[1] * t + (g[1] - d[1] * along) * s,
    a[2] + d[2] * t + (g[2] - d[2] * along) * s,
  ];
  const next = 1 + (swing - 1) * 0.45;
  wander(R, a, m, levels - 1, amp, out, next, flat);
  wander(R, m, b, levels - 1, amp, out, next, flat);
}

/** A direction at `angle` from `d`, turned any way round it. */
export function turned(R: () => number, d: P3, angle: number): P3 {
  const r: P3 = [bell(R), bell(R), bell(R)];
  const k = r[0] * d[0] + r[1] * d[1] + r[2] * d[2];
  const side = unit([r[0] - d[0] * k, r[1] - d[1] * k, r[2] - d[2] * k]);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [d[0] * c + side[0] * s, d[1] * c + side[1] * s, d[2] * c + side[2] * s];
}

/** A channel with no goal: it keeps roughly to the way it set out, and ends where it runs out of charge or comes near the ground. */
export function feel(R: () => number, from: P3, dir: P3, length: number, steps: number, o: { turn: number; sink: number; flat: number; floor: number }): P3[] {
  const out: P3[] = [from];
  const st = length / steps;
  let p = from;
  let d = dir;
  for (let i = 0; i < steps; i++) {
    d = unit([
      d[0] * 0.66 + dir[0] * 0.34 + bell(R) * o.turn,
      (d[1] * 0.66 + dir[1] * 0.34 + bell(R) * o.turn) * o.flat - o.sink,
      d[2] * 0.66 + dir[2] * 0.34 + bell(R) * o.turn,
    ]);
    const s = st * (0.55 + 0.9 * R());
    const q: P3 = [p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s];
    if (q[1] < o.floor) break;
    out.push(q);
    p = q;
  }
  return out;
}

interface Limb {
  pts: P3[];
  /** What it grew out of, and where. */
  up: Limb | null;
  at: number;
  path: number;
  /** 0 main channel, 1 fork, 2 twig, 3 streamer. */
  rank: number;
  /** Way at which it left the main channel, m; none for a main channel itself. */
  left: number | null;
  /** Way the leader had come at each point, m. */
  way: number[];
  /** Channel hanging on each point, m. */
  load: number[];
}

/** Grows a flash. */
export function genBoltTree(plan: BoltPlan): BoltTree {
  const { kind, from: A, ground } = plan;
  const R = rng32((plan.seed * 1e9) | 0);
  const s = Math.min(1, Math.max(0, plan.strength));
  const W = Math.max(0.28, plan.widthScale ?? 1);
  const cg = plan.cg ?? isCgKind(kind);
  const positive = kind === "poscg" || kind === "anvil";
  // Slightly below the surface, so that the channel visibly meets the ground.
  const B: P3 = cg ? [plan.to[0], ground(plan.to[0], plan.to[2]) - 8, plan.to[2]] : plan.to;
  const limbs: Limb[] = [];
  const grow = (pts: P3[], up: Limb | null, at: number, path: number, rank: number): Limb => {
    const way = [up ? up.way[at] : 0];
    for (let i = 1; i < pts.length; i++) way.push(way[i - 1] + away(pts[i - 1], pts[i]));
    const limb: Limb = { pts, up, at, path, rank, left: rank && up ? up.left ?? way[0] : null, way, load: [] };
    limbs.push(limb);
    return limb;
  };
  const heading = (l: Limb, i: number): P3 => {
    const a = l.pts[Math.max(0, i - 2)];
    const b = l.pts[Math.min(l.pts.length - 1, i + 1)];
    return unit([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
  };

  // No two alike: how many forks, and how far off the straight way.
  const mood = R();
  const bushy = mood < 0.25 ? 1.5 + 0.7 * R() : mood < 0.45 ? 0.3 + 0.3 * R() : 0.75 + 0.6 * R();
  const swing = 0.8 + 1.5 * R() ** 1.7;
  const stops = [A, ...(plan.via ?? []), B];
  const hidden = plan.hidden ?? 0;
  const whole = stops.reduce((m, p, i) => (i ? m + away(stops[i - 1], p) : 0), 0);
  const trunk: P3[] = [A];
  /** Index of the first point of the trunk that is out of the cloud. */
  let out = 0;
  const flat = cg ? 0.8 : kind === "spider" ? 0.12 : 0.6;
  for (let i = 1; i < stops.length; i++) {
    const inside = i <= hidden;
    const share = away(stops[i - 1], stops[i]) / Math.max(1, whole);
    const levels = inside ? 3 : Math.max(2, Math.min(6, Math.round(5.4 + Math.log2(Math.max(0.05, hidden ? share * 2 : share)))));
    wander(R, stops[i - 1], stops[i], levels, positive ? 0.1 : 0.115, trunk, swing, flat);
    if (inside) out = trunk.length - 1;
  }

  if (cg) {
    const drop = Math.max(60, trunk[out][1] - B[1]);
    const seen = trunk.length - 1 - out;
    let first: Limb;
    if (plan.forked && seen > 8) {
      // The later strokes leave the old channel part of the way down and strike somewhere else.
      const at = out + Math.round(seen * (0.18 + 0.42 * R()));
      const stem = grow(trunk.slice(0, at + 1), null, 0, SHARED, 0);
      first = grow(trunk.slice(at), stem, at, FIRST_FOOT, 0);
      const q = trunk[at];
      const turn = R() * 6.283;
      const off = Math.max(60, q[1] - B[1]) * (0.3 + 0.75 * R());
      const ex = B[0] * 0.5 + q[0] * 0.5 + Math.cos(turn) * off;
      const ez = B[2] * 0.5 + q[2] * 0.5 + Math.sin(turn) * off;
      const foot: P3[] = [q];
      wander(R, q, [ex, ground(ex, ez) - 8, ez], 5, 0.115, foot, 1 + 0.6 * R(), 0.8);
      grow(foot, stem, at, SECOND_FOOT, 0);
    } else first = grow(trunk, null, 0, SHARED, 0);
    const mains = limbs.slice();
    const find = (i: number): [Limb, number] => (limbs[0] !== first && i > first.at ? [first, i - first.at] : [limbs[0], i]);

    // Forks: forward and down, longest from high up. A positive flash has next to none.
    const forks = positive ? Math.floor(2.4 * R() * bushy) : Math.round((5 + 7 * s) * bushy);
    const primary: Limb[] = [];
    for (let n = 0; n < forks; n++) {
      const i = out + Math.round(seen * (0.03 + 0.8 * ((n + R()) / forks)));
      const [limb, at] = find(Math.min(trunk.length - 3, Math.max(1, i)));
      const p = limb.pts[at];
      const room = p[1] - ground(p[0], p[2]);
      if (room < drop * 0.12) continue;
      const d = turned(R, heading(limb, at), 0.4 + 0.65 * R());
      if (d[1] > -0.12) d[1] = -0.12 - 0.3 * R();
      const long = room * (0.22 + 1.0 * R() ** 1.6) * (0.75 + 0.25 * bushy);
      const pts = feel(R, p, unit(d), long, Math.max(5, Math.min(13, Math.round((14 * long) / drop) + 4)), { turn: 0.3, sink: 0.05, flat: 1, floor: ground(p[0], p[2]) + room * (0.05 + 0.2 * R()) });
      if (pts.length > 2) primary.push(grow(pts, limb, at, SIDE, 1));
    }
    primary.sort((a, b) => b.pts.length - a.pts.length);
    for (const f of primary) {
      const own = f.way[f.way.length - 1] - f.way[0];
      for (let n = 0; n < Math.round((own / drop) * 7 * bushy * (0.5 + R())); n++) {
        const at = 1 + Math.floor(R() * (f.pts.length - 2));
        const p = f.pts[at];
        const floor = ground(p[0], p[2]);
        const d = turned(R, heading(f, at), 0.35 + 0.6 * R());
        if (d[1] > 0.05) d[1] *= -0.5;
        const left = f.way[f.way.length - 1] - f.way[at];
        const pts = feel(R, p, unit(d), left * (0.3 + 0.6 * R()), 3 + Math.floor(3 * R()), { turn: 0.32, sink: 0.05, flat: 1, floor: floor + (p[1] - floor) * 0.1 });
        if (pts.length > 1) grow(pts, f, at, SIDE, 2);
      }
    }
    // What came up from the ground to meet the leader, and did not.
    for (const m of mains) {
      const foot = m.pts[m.pts.length - 1];
      if (foot[1] > ground(foot[0], foot[2])) continue;
      for (let n = 0; n < (positive ? 1 : 2); n++) {
        const an = R() * 6.283;
        const r = drop * (0.01 + 0.03 * R());
        const x = foot[0] + Math.cos(an) * r;
        const z = foot[2] + Math.sin(an) * r;
        grow(feel(R, [x, ground(x, z) - 2, z], unit([bell(R) * 0.3, 1, bell(R) * 0.3]), drop * (0.015 + 0.035 * R()), 3, { turn: 0.25, sink: 0, flat: 1, floor: -Infinity }), m, m.pts.length - 1, SIDE, 3);
      }
    }
  } else if (kind === "sprite") {
    // A column high above the storm, spreading upward, with tendrils hanging from it.
    const stem = grow(trunk, null, 0, SHARED, 0);
    const high = away(A, B);
    for (let n = 0; n < 12; n++) {
      const up = n < 5;
      const at = Math.round((stem.pts.length - 2) * (up ? 0.5 + 0.45 * R() : 0.1 + 0.45 * R())) + 1;
      const d = unit([bell(R) * 0.8, up ? 1 : -1.1, bell(R) * 0.8]);
      grow(feel(R, stem.pts[at], d, high * (up ? 0.25 + 0.3 * R() : 0.3 + 0.5 * R()), 7, { turn: 0.1, sink: 0, flat: 1, floor: -Infinity }), stem, at, SIDE, 1);
    }
  } else {
    // In, under or out of the cloud: a fan that splits forward again and again, like a river seen from its mouth.
    const stem = grow(trunk, null, 0, SHARED, 0);
    const level = kind === "ca" ? 1 : kind === "spider" ? 0.1 : 0.3;
    const arms = kind === "spider" ? 7 + Math.round(4 * s * bushy) : kind === "ca" ? 5 + Math.round(4 * s) : 6;
    const length = stem.way[stem.way.length - 1];
    const first: Limb[] = [];
    for (let n = 0; n < arms; n++) {
      const t = kind === "ca" ? 0.3 + 0.66 * ((n + R()) / arms) : 0.02 + 0.86 * ((n + R()) / arms);
      const at = Math.max(1, Math.min(stem.pts.length - 2, Math.round(t * (stem.pts.length - 1))));
      // A leader grows from both its ends, so near the start some of them run back.
      const back = kind !== "ca" && n < 2 && R() < 0.7;
      const h = heading(stem, at);
      const d = turned(R, back ? [-h[0], -h[1], -h[2]] : h, 0.35 + 0.75 * R());
      d[1] = kind === "ca" ? Math.abs(d[1]) * 0.8 + 0.12 : d[1] * level;
      const long = length * (kind === "ca" ? 0.16 + 0.3 * R() : (0.2 + 0.5 * R()) * (back ? 0.7 : 1 - 0.45 * t));
      first.push(grow(feel(R, stem.pts[at], unit(d), long, 8 + Math.floor(5 * R()), { turn: 0.24, sink: 0, flat: level, floor: -Infinity }), stem, at, SIDE, 1));
    }
    for (const f of first) {
      const own = f.way[f.way.length - 1] - f.way[0];
      for (let n = 0; n < 1 + Math.round(2.2 * R() * bushy); n++) {
        const at = 1 + Math.floor((0.1 + 0.8 * R()) * (f.pts.length - 2));
        const d = turned(R, heading(f, at), 0.35 + 0.6 * R());
        d[1] *= level;
        grow(feel(R, f.pts[at], unit(d), own * (0.25 + 0.4 * R()), 4 + Math.floor(3 * R()), { turn: 0.26, sink: 0, flat: level, floor: -Infinity }), f, at, SIDE, 2);
      }
    }
  }

  // Current: each point carries what hangs on it. Children come after what they grew from, so count from the back.
  const hung = new Map<Limb, [number, number][]>();
  for (let l = limbs.length - 1; l >= 0; l--) {
    const limb = limbs[l];
    const n = limb.pts.length;
    const end = limb.way[n - 1];
    const on = hung.get(limb) ?? [];
    limb.load = limb.way.map((w, i) => on.reduce((m, [at, load]) => (at >= i ? m + load : m), end - w));
    if (limb.up && limb.rank < 3) {
      const list = hung.get(limb.up);
      if (list) list.push([limb.at, limb.load[0]]);
      else hung.set(limb.up, [[limb.at, limb.load[0]]]);
    }
  }
  const root = Math.max(1, limbs[0].load[0]);
  const drop = cg ? Math.max(60, trunk[out][1] - B[1]) : root;
  const current = (l: Limb, i: number): number => {
    if (l.rank === 3) return 0.3 * (1 - i / l.pts.length);
    if (kind === "sprite") return l.rank ? 0.3 * (1 - (0.9 * i) / l.pts.length) : 0.42;
    if (cg) return l.path === SIDE ? Math.min(0.6, 0.05 + 0.4 * Math.sqrt(l.load[i] / drop)) : 1;
    return 0.1 + 0.9 * (l.load[i] / root) ** 0.45;
  };

  // Main channels first, then the forks, then what grows on those: if there is not room for all, the smallest are left out.
  const segs: BoltSeg3[] = [];
  const edges: number[] = [];
  const reach = Math.max(1, ...limbs.filter((l) => (cg ? l.rank === 0 : l.rank < 3)).map((l) => l.way[l.way.length - 1]));
  const thick = positive ? 1.5 : kind === "sprite" ? 0.55 : 1.1;
  for (let rank = 0; rank < 4; rank++) {
    for (const l of limbs) {
      if (l.rank !== rank || segs.length + l.pts.length - 1 > MAX_SEGS) continue;
      for (let i = 1; i < l.pts.length; i++) {
        const a = l.pts[i - 1];
        const b = l.pts[i];
        const c = current(l, i - 1);
        segs.push({
          ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2],
          bright: c,
          width: thick * W * (0.3 + 0.7 * Math.sqrt(c)),
          // Streamers wait for the leader to come near.
          born: rank === 3 ? 0.9 : Math.min(1, l.way[i - 1] / reach),
          grown: rank === 3 ? 1 : Math.min(1, l.way[i] / reach),
          root: Math.min(1, (l.left ?? l.way[i - 1]) / reach),
          path: l.path,
        });
      }
    }
    edges.push(segs.length);
  }

  let exit = 0;
  for (let i = 1; i <= out; i++) exit += away(trunk[i - 1], trunk[i]);
  exit = Math.min(0.9, exit / reach);

  // Where its light comes from: a strike lights the cloud from inside and the rain from below it.
  const lights = new Float32Array(24);
  const on = (t: number): P3 => trunk[Math.max(0, Math.min(trunk.length - 1, Math.round(t * (trunk.length - 1))))];
  const tips = limbs.filter((l) => l.rank === 1).sort((a, b) => b.load[0] - a.load[0]).map((l) => l.pts[Math.floor(l.pts.length * 0.6)]);
  const gate = out / Math.max(1, trunk.length - 1);
  const samples: [P3, number][] = cg
    ? [[A, 0.8], [on(gate * 0.5), 0.8], [on(gate), 0.9], [on(gate + (1 - gate) * 0.35), 0.5], [on(gate + (1 - gate) * 0.75), 0.4], [tips[0] ?? on(gate + (1 - gate) * 0.55), 0.3]]
    : [[A, 0.8], [on(0.35), 0.7], [on(0.7), 0.6], [B, 0.5], [tips[0] ?? on(0.5), 0.5], [tips[1] ?? on(0.2), 0.5]];
  samples.forEach(([p, w], i) => lights.set([p[0], p[1], p[2], kind === "sprite" ? w * 0.5 : w], i * 4));

  return {
    segs,
    lights,
    mid: cg ? [B[0], B[1], B[2]] : [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2],
    strength: kind === "sprite" ? s * 0.45 : s,
    reach,
    exit,
    kindEdges: edges as BoltTree["kindEdges"],
  };
}

export const BOLT_SLOTS = 4;
