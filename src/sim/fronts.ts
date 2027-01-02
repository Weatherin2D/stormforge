import { getAdvanced } from "./AdvancedSettings";
import type { Grid3D } from "./Grid3D";
import type { Levels } from "./levels";

/**
 * Drawn fronts as sloping boundaries between two air masses.
 *
 * The sounding is the warm air. Behind the line at the ground lies a wedge of colder air
 * that gets deeper with distance: steep and blunt at a cold front, a long thin ramp under the
 * warm air at a warm front. The cold air moves with the front and the warm air comes toward
 * the line, so the warm air has to climb over the wedge. Nothing writes a vertical wind: the
 * pressure solver finds it.
 *
 * All lengths are metres, so a front is as wide and as steep on a 50 km map as on a 5000 km one.
 *
 * Sides: symbols point to the right of the drawn direction, the way the front moves. The cold (or
 * hot and dry) air is on the left, and at a warm front on the right, where it draws back.
 */

export type FrontKind = "cold" | "warm" | "stationary" | "occluded" | "dryline" | "outflow";

export interface MapPoint {
  /** 0 = west, 1 = east */
  x: number;
  /** 0 = south, 1 = north */
  y: number;
}

export interface DrawnFront {
  id: string;
  kind: FrontKind;
  enabled: boolean;
  points: MapPoint[];
  /** How strong the front is meant to be, as a share of a typical one of its kind. Absent: 1. */
  force?: number;
  /**
   * Contrast across the front as a share of its full strength. The running simulation measures it, so
   * sun, rain and mixing weaken a front or sharpen it. Absent on a front that has not run yet.
   */
  strength?: number;
  /** 0..1 while a generated front fades in or out beyond the edge of the map. */
  weight?: number;
  /** A generated front on its way out. */
  leaving?: boolean;
  /** Speed each point is corrected with toward the front in the simulated air, m/s toward the warm side. */
  pull?: number[];
}

export interface FrontSpec {
  /** Potential temperature of the air behind the front against the sounding (K). */
  dTheta: number;
  /** Share of the vapour that air lacks. */
  qDrop: number;
  /** Depth of the cold air far behind the line (m). */
  depth: number;
  /** Distance over which it gets that deep (m). */
  run: number;
  /** Rises steeply at the line and levels off, instead of a gentle ramp. */
  blunt: boolean;
  /** Depth of the cold air at the line itself (m). */
  nose: number;
  /** Half of the width of the change at the ground (m). */
  width: number;
  /** Speed as a share of the set front speed. */
  pace: number;
  /** The warm air comes at least this much faster toward the cold air than the front moves (m/s). */
  converge: number;
  /** Wind along the front in the warm air (m/s), the low-level jet ahead of a cold front. */
  along: number;
  /** How readily it sets off showers on maps too coarse for updrafts. */
  lift: number;
}

export const FRONT_SPEC: Record<FrontKind, FrontSpec> = {
  cold: {
    dTheta: -7.5, qDrop: 0.5, depth: 2600, run: 90e3, blunt: true, nose: 400, width: 3000,
    pace: 1, converge: 2.5, along: 5, lift: 1,
  },
  warm: {
    dTheta: -5, qDrop: 0.22, depth: 2600, run: 350e3, blunt: false, nose: 350, width: 8000,
    pace: 0.55, converge: 2, along: 3, lift: 0.5,
  },
  stationary: {
    dTheta: -4.5, qDrop: 0.3, depth: 2000, run: 150e3, blunt: false, nose: 350, width: 6000,
    pace: 0, converge: 1, along: 3, lift: 0.5,
  },
  // The cold half of an occluded front. OCCLUDED_AHEAD is the cool air it runs into.
  occluded: {
    dTheta: -6.5, qDrop: 0.45, depth: 3000, run: 90e3, blunt: true, nose: 700, width: 5000,
    pace: 0.8, converge: 1.5, along: 3, lift: 0.5,
  },
  // No wedge: hot dry air, mixed deep, beside moist air.
  dryline: {
    dTheta: 2.4, qDrop: 0.65, depth: 2600, run: 1, blunt: false, nose: 2600, width: 2000,
    pace: 0.5, converge: 2, along: 2, lift: 0.8,
  },
  // Rain-cooled air that spreads by its own weight.
  outflow: {
    dTheta: -4.8, qDrop: 0.15, depth: 900, run: 12e3, blunt: true, nose: 300, width: 1000,
    pace: 0, converge: 1, along: 0, lift: 0.8,
  },
};

const OCCLUDED_AHEAD: FrontSpec = {
  ...FRONT_SPEC.warm, dTheta: -4, nose: 700, width: 5000, pace: 0.8, converge: 0, along: 0, lift: 0,
};

/** The front kinds, in a fixed order. */
export const FRONT_KINDS: FrontKind[] = ["cold", "warm", "stationary", "dryline", "outflow", "occluded"];

/** Front colours shared by the setup map and the live map overlay. */
export const FRONT_COLORS: Record<FrontKind, string> = {
  cold: "#4db8ff",
  warm: "#ff5d5d",
  stationary: "#c084fc",
  occluded: "#b57bff",
  dryline: "#e0a15a",
  outflow: "#d070e0",
};

export const FRONT_LABELS: Record<FrontKind, string> = {
  cold: "Cold front",
  warm: "Warm front",
  stationary: "Stationary",
  occluded: "Occluded",
  dryline: "Dryline",
  outflow: "Outflow",
};

/** What a front on the map is worked out with. */
export interface FrontSetting {
  /** Sides of the map (m). */
  width: number;
  height: number;
  /** Longest side of a cell (m), 0 when there is no grid. */
  cell: number;
  /** Set speed of the fronts (m/s), 0 when they stand still. */
  speed: number;
  /** 1 in the northern hemisphere, -1 in the southern. */
  hemisphere: number;
  /** Makes every front stronger or weaker. */
  force: number;
  /** Wind of the sounding over the ground near 500 m (m/s). */
  lowU: number;
  lowV: number;
  /** Centres of the lows that carry the ends of their fronts along, 0..1. */
  lows: MapPoint[];
  /** Wind of the highs and lows near the ground at a map position (m/s). */
  turning: ((xn: number, yn: number) => { u: number; v: number }) | null;
}

/** One side of a front, ready to be looked up. An occluded front has two. */
export interface FrontShape {
  spec: FrontSpec;
  dry: boolean;
  closed: boolean;
  n: number;
  x: Float64Array;
  y: Float64Array;
  /** Unit vector toward the warm air at every point. */
  nx: Float64Array;
  ny: Float64Array;
  /** Speed of the front toward the warm air at every point (m/s). */
  speed: Float64Array;
  /** Velocity of the front as a whole (m/s). */
  goU: number;
  goV: number;
  /** 1 when the cold air is on the left of the line. */
  left: number;
  half: number;
  /** The cold air reaches this far past the line (m). */
  reach: number;
  amp: number;
  endFade: number;
  /** How far ahead the warm air is drawn in (m). */
  warmReach: number;
  /**
   * Share of the contrast that no balanced wind holds up. It weighs on the air below and drives the
   * cold air forward against the warm air, just enough for the speed of the front.
   */
  loose: number;
}

/** A front over one map position. */
export interface FrontFoot {
  shape: FrontShape;
  /** Weight of the cold air, 0..1 times the strength. */
  cold: number;
  /** The same without the strength, for the wind. */
  wind: number;
  /** Weight of the warm air drawn toward the line. */
  warm: number;
  /** Height of the top of the cold air, and half the thickness of the layer between (m). */
  top: number;
  soft: number;
  /** Toward the warm air. */
  nx: number;
  ny: number;
  speed: number;
  lift: number;
}

export interface FrontAir {
  dTheta: number;
  qScale: number;
  du: number;
  dv: number;
  /** The same temperature and vapour without the loose share: what the front is balanced at. */
  heldTheta: number;
  heldScale: number;
}

export function smoothstep(t: number): number {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

export function isClosed(points: MapPoint[]): boolean {
  if (points.length < 4) return false;
  const a = points[0];
  const b = points[points.length - 1];
  return Math.hypot(a.x - b.x, a.y - b.y) < 0.04;
}

/** A smooth line through the points, as fronts are analysed, with points at even distances. */
export function smoothLine(points: MapPoint[], count?: number): MapPoint[] {
  if (points.length < 2) return points.map((p) => ({ x: p.x, y: p.y }));
  const last = points.length - 1;
  const ring = isClosed(points);
  const at = (i: number) =>
    ring ? points[((i % last) + last) % last] : points[Math.max(0, Math.min(last, i))];
  const fine: MapPoint[] = [];
  for (let i = 0; i < last; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let s = 0; s < 8; s++) {
      const t = s / 8;
      const mix = (k: "x" | "y") =>
        0.5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t * t +
          (3 * b[k] - a[k] - 3 * c[k] + d[k]) * t ** 3);
      fine.push({ x: mix("x"), y: mix("y") });
    }
  }
  fine.push({ ...(ring ? points[0] : points[last]) });
  const along = [0];
  for (let i = 1; i < fine.length; i++) {
    along.push(along[i - 1] + Math.hypot(fine[i].x - fine[i - 1].x, fine[i].y - fine[i - 1].y));
  }
  const total = along[along.length - 1];
  if (total < 1e-6) return points.map((p) => ({ x: p.x, y: p.y }));
  const n = count ?? Math.max(5, Math.min(32, Math.ceil(total / 0.04) + 1));
  const out: MapPoint[] = [];
  for (let m = 0, i = 0; m < n; m++) {
    const want = (total * m) / (n - 1);
    while (i < fine.length - 2 && along[i + 1] < want) i++;
    const step = along[i + 1] - along[i];
    const t = step > 1e-12 ? Math.min(1, (want - along[i]) / step) : 0;
    out.push({ x: fine[i].x + t * (fine[i + 1].x - fine[i].x), y: fine[i].y + t * (fine[i + 1].y - fine[i].y) });
  }
  return out;
}

/** Take the kinks out of a line. The ends stay where they are. */
function easeLine(points: MapPoint[], share: number): void {
  const ring = isClosed(points);
  const n = points.length;
  const old = points.map((p) => ({ x: p.x, y: p.y }));
  for (let i = ring ? 0 : 1; i < n - 1; i++) {
    const a = old[i > 0 ? i - 1 : n - 2];
    const b = old[i + 1];
    points[i].x += share * (0.5 * (a.x + b.x) - old[i].x);
    points[i].y += share * (0.5 * (a.y + b.y) - old[i].y);
  }
  if (ring) Object.assign(points[n - 1], points[0]);
}

/** Limits of the strength a user can give one front. */
export const FORCE_MIN = 0.25;
export const FORCE_MAX = 2;
/** Cold or dry air keeps at least a tenth of the vapour, however strong its front. */
const MOST_DRYING = 0.9;

/** The strength the user gave a front. */
export function forceOf(front: DrawnFront): number {
  const f = Number(front.force ?? 1);
  return Number.isFinite(f) ? Math.max(FORCE_MIN, Math.min(FORCE_MAX, f)) : 1;
}

/** Make a drawn front ready to run: even points that can move on their own. */
export function readyFront(front: DrawnFront): void {
  if (front.strength !== undefined || front.points.length < 2) return;
  const drawnByHand = front.points.length > 6;
  front.points = smoothLine(front.points);
  // A stroke of the hand shakes, and every kink would grow as the front moves.
  if (drawnByHand) for (let i = 0; i < 4; i++) easeLine(front.points, 0.5);
  else bendLine(front.points);
  front.strength = 1;
}

/** How far a front set down with a few points bends to either side, as a share of its length. */
const BENDS = 0.022;

/**
 * Real fronts bulge and lag over tens of kilometres, and storms form first where they bulge. A line through a
 * few points is ruler straight instead, and lifts one straight line of cloud. The bends
 * depend on where the line lies, so the same front always looks the same.
 */
function bendLine(points: MapPoint[]): void {
  const size = BENDS * Math.min(1.5, getAdvanced().unevenAir);
  const n = points.length - 1;
  if (size <= 0 || n < 4 || isClosed(points)) return;
  const old = points.map((p) => ({ x: p.x, y: p.y }));
  const dx = old[n].x - old[0].x;
  const dy = old[n].y - old[0].y;
  const length = Math.hypot(dx, dy);
  if (length < 0.05) return;
  const seed = 17 * old[0].x + 41 * old[0].y + 29 * old[n].x + 53 * old[n].y;
  for (let i = 1; i < n; i++) {
    const at = i / n;
    const bend =
      Math.sin(2 * Math.PI * 1.6 * at + seed) +
      0.7 * Math.sin(2 * Math.PI * 2.9 * at + 2.3 * seed) +
      0.45 * Math.sin(2 * Math.PI * 4.7 * at + 3.7 * seed);
    // The ends stay where they were put.
    const d = size * length * bend * Math.min(1, 6 * at, 6 * (1 - at));
    const a = old[i - 1];
    const b = old[i + 1];
    const step = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    points[i].x += (-d * (b.y - a.y)) / step;
    points[i].y += (d * (b.x - a.x)) / step;
  }
}

/** Cold air lies left of the line, except at a warm front. A ring of outflow holds it inside. */
function coldOnLeft(front: DrawnFront, ring: boolean): boolean {
  if (!ring) return front.kind !== "warm";
  let area = 0;
  for (let i = 0; i + 1 < front.points.length; i++) {
    const a = front.points[i];
    const b = front.points[i + 1];
    area += a.x * b.y - b.x * a.y;
  }
  return (area > 0) === (front.kind !== "warm");
}

/** Depth of the cold air `d` metres behind the foremost cold air. */
function depthBehind(spec: FrontSpec, d: number): number {
  if (d <= 0) return spec.nose;
  const filled = 1 - Math.exp(-d / spec.run);
  return spec.nose + (spec.depth - spec.nose) * (spec.blunt ? Math.sqrt(filled) : filled);
}

/** Speed of cold air that spreads by its own weight, as in tank experiments (m/s). */
function spreadingSpeed(spec: FrontSpec, amp: number): number {
  return 0.75 * Math.sqrt((9.81 * Math.abs(spec.dTheta) * amp * spec.depth) / 300);
}

/** How close to the centre of a low its fronts hang on to it, as a share of the map. */
const HOLD = 0.14;

/** A front that starts at a low belongs to it, and travels with it. */
function belongsToLow(front: DrawnFront, set: FrontSetting): boolean {
  if (front.kind !== "cold" && front.kind !== "warm" && front.kind !== "occluded") return false;
  const ends = [front.points[0], front.points[front.points.length - 1]];
  return ends.some((p) => holdOfLow(p, set) > 0.4);
}

/** The place `far` metres along a line, from its start or back from its end. */
function pointAlong(x: Float64Array, y: Float64Array, far: number, back: boolean): MapPoint {
  const n = x.length;
  const at = (i: number) => (back ? n - 1 - i : i);
  let left = far;
  for (let i = 1; i < n; i++) {
    const a = at(i - 1);
    const b = at(i);
    const d = Math.hypot(x[b] - x[a], y[b] - y[a]);
    if (d >= left && d > 0) return { x: x[a] + (left / d) * (x[b] - x[a]), y: y[a] + (left / d) * (y[b] - y[a]) };
    left -= d;
  }
  return { x: x[at(n - 1)], y: y[at(n - 1)] };
}

function shapeOf(front: DrawnFront, spec: FrontSpec, ahead: boolean, set: FrontSetting): FrontShape {
  const n = front.points.length;
  const ring = isClosed(front.points);
  const left = coldOnLeft(front, ring) !== ahead ? 1 : 0;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  const speed = new Float64Array(n);
  let length = 0;
  for (let i = 0; i < n; i++) {
    x[i] = front.points[i].x * set.width;
    y[i] = front.points[i].y * set.height;
    if (i > 0) length += Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
  }
  const amp = Math.max(0, (front.strength ?? 1) * (front.weight ?? 1) * set.force * forceOf(front));
  const side = left ? 1 : -1;
  const own = front.kind === "outflow" && set.speed > 0 ? spreadingSpeed(spec, amp) : 0;
  // The line runs on past its ends the way its last part goes, not its last bit.
  const first = ring ? null : pointAlong(x, y, 0.2 * length, false);
  const last = ring ? null : pointAlong(x, y, 0.2 * length, true);
  for (let i = 0; i < n; i++) {
    const a = i > 0 ? i - 1 : ring ? n - 2 : 0;
    const b = i < n - 1 ? i + 1 : ring ? 1 : n - 1;
    let tx = x[b] - x[a];
    let ty = y[b] - y[a];
    if (first && i === 0) {
      tx = first.x - x[0];
      ty = first.y - y[0];
    } else if (last && i === n - 1) {
      tx = x[i] - last.x;
      ty = y[i] - last.y;
    }
    const len = Math.hypot(tx, ty) || 1;
    nx[i] = (side * ty) / len;
    ny[i] = (-side * tx) / len;
  }
  // A front keeps its shape as it travels: all of it goes the same way, with its low or square to
  // the line between its ends. Only the weather bends it.
  let goU = 0;
  let goV = 0;
  if (belongsToLow(front, set)) goU = set.speed;
  else if (!ring) {
    const len = Math.hypot(x[n - 1] - x[0], y[n - 1] - y[0]) || 1;
    // A warm front moves toward its cold air.
    const way = (ahead || front.kind === "warm" ? -side : side) * spec.pace * set.speed;
    goU = (way * (y[n - 1] - y[0])) / len;
    goV = (-way * (x[n - 1] - x[0])) / len;
  }
  let meanSpeed = 0;
  let meanLow = 0;
  for (let i = 0; i < n; i++) {
    const low = set.lowU * nx[i] + set.lowV * ny[i];
    speed[i] = goU * nx[i] + goV * ny[i] + (own > 0 ? own + 0.62 * low : 0);
    meanSpeed += speed[i] / n;
    meanLow += low / n;
  }
  const small = Math.min(set.width, set.height);
  const half = Math.max(2 * set.cell, Math.min(spec.width, 0.06 * small));
  // The cold air that pushes on the warm air, near the line.
  const deep = 0.5 * (spec.nose + depthBehind(spec, Math.min(40e3, 0.3 * small)));
  const push = Math.max(spec.converge, meanSpeed - Math.min(meanLow, meanSpeed - spec.converge));
  const weight = (9.81 * Math.abs(spec.dTheta) * Math.max(0.05, amp) * deep) / 300;
  const loose = front.kind === "outflow" ? 1
    : front.kind === "dryline" ? 0.25
      : Math.max(0.05, Math.min(1, (push / 0.9) ** 2 / weight));
  return {
    spec,
    dry: front.kind === "dryline",
    closed: ring,
    n, x, y, nx, ny, speed, goU, goV, left, half,
    reach: front.kind === "occluded" ? 1.5 * half : 0,
    amp,
    endFade: 0.5 * length + 4 * half,
    warmReach: Math.max(4 * half, Math.min(120e3, 0.3 * small)),
    loose,
  };
}

/** How firmly a point of a front hangs on to the nearest low, 0..1. */
function holdOfLow(p: MapPoint, set: FrontSetting): number {
  let hold = 0;
  for (const c of set.lows) hold = Math.max(hold, smoothstep(1 - Math.hypot(p.x - c.x, p.y - c.y) / HOLD));
  return hold;
}

/** The fronts of a pattern, ready to be looked up. Drylines come last: cold air cuts under them. */
export function frontShapes(fronts: DrawnFront[], set: FrontSetting): FrontShape[] {
  const out: FrontShape[] = [];
  for (const f of fronts) {
    if (!f.enabled || f.points.length < 2) continue;
    out.push(shapeOf(f, FRONT_SPEC[f.kind] ?? FRONT_SPEC.cold, false, set));
    if (f.kind === "occluded") out.push(shapeOf(f, OCCLUDED_AHEAD, true, set));
  }
  return out.filter((s) => !s.dry).concat(out.filter((s) => s.dry));
}

export function makeFoot(shape: FrontShape): FrontFoot {
  return { shape, cold: 0, wind: 0, warm: 0, top: 0, soft: 1, nx: 1, ny: 0, speed: 0, lift: 0 };
}

/** Where a map position lies against the nearest part of a front line. */
export interface LineSpot {
  /** Metres into the cold air. */
  behind: number;
  /** Metres past an end of the line. */
  over: number;
  nx: number;
  ny: number;
  speed: number;
  /** Number of the nearest piece of the line. */
  piece: number;
}

export function spotOnLine(s: FrontShape, px: number, py: number, out: LineSpot): void {
  const { x, y, n } = s;
  let best = Infinity;
  let at = 0;
  let share = 0;
  for (let i = 0; i < n - 1; i++) {
    const ax = x[i];
    const ay = y[i];
    const dx = x[i + 1] - ax;
    const dy = y[i + 1] - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-6) continue;
    const t = ((px - ax) * dx + (py - ay) * dy) / len2;
    const c = t < 0 ? 0 : t > 1 ? 1 : t;
    const ox = px - ax - c * dx;
    const oy = py - ay - c * dy;
    const d2 = ox * ox + oy * oy;
    if (d2 < best) {
      best = d2;
      at = i;
      share = t;
    }
  }
  const c = share < 0 ? 0 : share > 1 ? 1 : share;
  let ux = s.nx[at] + c * (s.nx[at + 1] - s.nx[at]);
  let uy = s.ny[at] + c * (s.ny[at + 1] - s.ny[at]);
  const len = Math.hypot(ux, uy) || 1;
  ux /= len;
  uy /= len;
  const ox = px - x[at] - c * (x[at + 1] - x[at]);
  const oy = py - y[at] - c * (y[at + 1] - y[at]);
  const ahead = ox * ux + oy * uy;
  const end = !s.closed && ((at === 0 && share < 0) || (at === n - 2 && share > 1));
  // Past an end the line runs on straight, so the two air masses meet there without a wall.
  out.behind = end ? -ahead : ahead > 0 ? -Math.sqrt(best) : Math.sqrt(best);
  out.over = end ? Math.sqrt(Math.max(0, best - ahead * ahead)) : 0;
  out.nx = ux;
  out.ny = uy;
  out.speed = s.speed[at] + c * (s.speed[at + 1] - s.speed[at]);
  out.piece = at;
}

/** The same for one end of the line, which runs on straight there. False when the position is not past that end. */
function spotAtEnd(s: FrontShape, last: boolean, px: number, py: number, out: LineSpot): boolean {
  const e = last ? s.n - 1 : 0;
  out.nx = s.nx[e];
  out.ny = s.ny[e];
  const ox = px - s.x[e];
  const oy = py - s.y[e];
  out.behind = -(ox * out.nx + oy * out.ny);
  // Along the line, away from it.
  const way = (last ? 1 : -1) * (s.left ? 1 : -1);
  const over = way * (-ox * out.ny + oy * out.nx);
  out.over = Math.max(0, over);
  out.speed = s.speed[e];
  out.piece = last ? s.n - 2 : 0;
  return over > 0;
}

const spot: LineSpot = { behind: 0, over: 0, nx: 1, ny: 0, speed: 0, piece: 0 };
const other: LineSpot = { behind: 0, over: 0, nx: 1, ny: 0, speed: 0, piece: 0 };

/** Look a front up at a map position in metres. False when it does nothing there. */
export function footAt(px: number, py: number, out: FrontFoot): boolean {
  const s = out.shape;
  spotOnLine(s, px, py, spot);
  standOn(s, spot, out);
  if (!s.closed) {
    // Halfway between the ends of a curved front neither may take over with a jump.
    const near = Math.hypot(px - s.x[0], py - s.y[0]) < Math.hypot(px - s.x[s.n - 1], py - s.y[s.n - 1]);
    const past = spotAtEnd(s, near, px, py, other);
    if (past || spot.over > 0) {
      const d = Math.hypot(spot.behind, spot.over);
      const far = Math.hypot(px - s.x[near ? s.n - 1 : 0], py - s.y[near ? s.n - 1 : 0]);
      const share = 0.5 * (1 - smoothstep((far - d) / (0.5 * d + s.half)));
      if (share > 0) {
        const { cold, wind, warm, top, lift } = out;
        standOn(s, other, out);
        out.cold = cold + share * (out.cold - cold);
        out.wind = wind + share * (out.wind - wind);
        out.warm = warm + share * (out.warm - warm);
        out.top = top + share * (out.top - top);
        out.lift = lift + share * (out.lift - lift);
        out.soft = Math.min(out.top, 200 + 0.15 * out.top);
        out.nx = spot.nx;
        out.ny = spot.ny;
        out.speed = spot.speed;
      }
    }
  }
  return out.cold > 1e-4 || out.warm > 1e-3 || out.lift > 1e-3;
}

function standOn(s: FrontShape, at: LineSpot, out: FrontFoot): void {
  const half = s.half + 0.35 * at.over;
  const end = at.over > 0 ? Math.exp(-((at.over / s.endFade) ** 2)) : 1;
  const d = at.behind + s.reach;
  const side = smoothstep((d + half) / (2 * half));
  const firm = Math.min(1, s.amp) * end;
  out.cold = side * s.amp * end;
  out.wind = side * firm;
  out.warm = firm * (1 - side) * Math.exp(Math.min(0, d) / s.warmReach);
  out.top = depthBehind(s.spec, d + half);
  out.soft = Math.min(out.top, 200 + 0.15 * out.top);
  out.nx = at.nx;
  out.ny = at.ny;
  out.speed = at.speed;
  const near = at.behind / (1.5 * half);
  out.lift = s.spec.lift * s.amp * end * Math.exp(-near * near);
}

/** Height above which no front changes the air (m). */
export const FRONT_TOP = 7000;

/** Air of the fronts at one height. u0 and v0: the wind of the sounding over the ground. */
export function frontAir(
  feet: FrontFoot[], count: number, z: number, u0: number, v0: number, hemisphere: number, out: FrontAir,
): void {
  let dTheta = 0;
  let held = 0;
  let qScale = 1;
  let heldScale = 1;
  let du = 0;
  let dv = 0;
  let coldest = 0;
  const shallow = z < FRONT_TOP ? Math.exp(-z / 1500) : 0;
  for (let i = 0; i < count; i++) {
    const f = feet[i];
    const { spec, loose, dry } = f.shape;
    const inside = z <= f.top - f.soft ? 1 : z >= f.top + f.soft ? 0
      : 1 - smoothstep((z - f.top + f.soft) / (2 * f.soft));
    if (inside > 0 && f.cold > 0) {
      const w = f.cold * inside;
      const sag = 1 - 0.25 * Math.min(1, z / f.top);
      if (!dry) {
        // Two fronts share one cold air mass: the colder one counts, they do not add up.
        const th = spec.dTheta * w * sag;
        const q = Math.min(MOST_DRYING, spec.qDrop * w);
        if (th < dTheta) dTheta = th;
        if ((1 - loose) * th < held) held = (1 - loose) * th;
        if (1 - q < qScale) qScale = 1 - q;
        if (1 - (1 - loose) * q < heldScale) heldScale = 1 - (1 - loose) * q;
        if (w > coldest) coldest = w;
      } else {
        const free = w * Math.max(0, 1 - coldest);
        dTheta += spec.dTheta * free * sag;
        held += (1 - loose) * spec.dTheta * free * sag;
        const q = Math.min(MOST_DRYING, spec.qDrop * free);
        qScale *= 1 - q;
        heldScale *= 1 - (1 - loose) * q;
      }
    }
    // The cold air moves with the front, the warm air toward it.
    const into = f.wind * inside;
    const from = f.warm * shallow;
    if (into > 1e-4 || from > 1e-4) {
      const un = (u0 + du) * f.nx + (v0 + dv) * f.ny;
      const meet = f.speed - spec.converge;
      const across = into * (f.speed - un) + from * (Math.min(un, meet) - un);
      // Cyclonic turn of the wind across the line.
      const along = hemisphere * spec.along * (from - 0.5 * into);
      du += across * f.nx - along * f.ny;
      dv += across * f.ny + along * f.nx;
    }
  }
  out.dTheta = dTheta;
  out.qScale = Math.max(0, qScale);
  out.du = du;
  out.dv = dv;
  out.heldTheta = held;
  out.heldScale = Math.max(0, heldScale);
}

/** Most that the wind of highs and lows adds to the speed of a front (m/s). */
const TURN_MAX = 6;

/** Velocity of every point of a front over the ground (m/s). */
export function frontMotion(front: DrawnFront, set: FrontSetting): { u: number; v: number }[] {
  const s = shapeOf(front, FRONT_SPEC[front.kind] ?? FRONT_SPEC.cold, false, set);
  // A cold front swings round its low slowly and catches up with the warm front, which hardly swings.
  const most = !belongsToLow(front, set) ? TURN_MAX : Math.min(TURN_MAX, (front.kind === "warm" ? 0.05 : 0.2) * set.speed);
  return front.points.map((p, i) => {
    if (!(set.speed > 0)) return { u: 0, v: 0 };
    const nx = s.nx[i];
    const ny = s.ny[i];
    const turn = set.turning?.(p.x, p.y);
    const push = turn ? 0.7 * (turn.u * nx + turn.v * ny) : 0;
    const own = s.speed[i] - s.goU * nx - s.goV * ny;
    // The simulated air has the last word, except where the line hangs on to its low.
    const bend = (own + Math.max(-most, Math.min(most, push)) + (front.pull?.[i] ?? 0)) * (1 - holdOfLow(p, set));
    return { u: s.goU + bend * nx, v: s.goV + bend * ny };
  });
}

/** Time in which points that drew together or apart are back at even distances (s). */
const EVEN_TIME = 900;

/** Keep the points of a moving line at even distances. Slowly, so the line never jumps. */
export function evenOut(front: DrawnFront, dt: number): void {
  const p = front.points;
  let least = Infinity;
  let most = 0;
  let widest = 1;
  let total = 0;
  for (let i = 1; i < p.length; i++) {
    const d = Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
    least = Math.min(least, d);
    if (d > most) widest = i;
    most = Math.max(most, d);
    total += d;
  }
  if (total / (p.length - 1) > 0.06 && p.length < 32) {
    // One more point, halfway along the widest gap.
    const a = p[widest - 1];
    const b = p[widest];
    p.splice(widest, 0, { x: 0.5 * (a.x + b.x), y: 0.5 * (a.y + b.y) });
    front.pull?.splice(widest, 0, 0.5 * (front.pull[widest - 1] + front.pull[widest]));
  } else if (most > 1.2 * least) {
    const share = Math.min(1, dt / EVEN_TIME);
    smoothLine(p, p.length).forEach((to, i) => {
      p[i].x += share * (to.x - p[i].x);
      p[i].y += share * (to.y - p[i].y);
    });
  }
}

/** Air near the ground, for finding the fronts in it. */
export interface GroundAir {
  nx: number;
  ny: number;
  theta: Float32Array;
  qv: Float32Array;
}

/** The air counts as near the ground up to here (m). */
export const GROUND_AIR = 500;

/** Mean air of the lowest 500 m over every column. */
export function groundAir(
  g: Grid3D, f: { theta: Float32Array; qv: Float32Array }, openK?: Uint16Array | null,
): GroundAir {
  const { nx, ny, nz, lv } = g;
  const nxy = nx * ny;
  const theta = new Float32Array(nxy);
  const qv = new Float32Array(nxy);
  for (let ij = 0; ij < nxy; ij++) {
    const k0 = openK ? Math.min(nz - 1, openK[ij]) : 0;
    let n = 0;
    for (let k = k0; k < nz && (n === 0 || lv.zc[k] - lv.zf[k0] < GROUND_AIR); k++, n++) {
      theta[ij] += f.theta[ij + k * nxy];
      qv[ij] += f.qv[ij + k * nxy];
    }
    theta[ij] /= n;
    qv[ij] /= n;
  }
  return { nx, ny, theta, qv };
}

/** Time in which a line closes in on the front in the simulated air (s). */
const CATCH_UP = 600;
/** Fastest correction (m/s). */
const PULL_MAX = 6;
/** Time over which the strength follows what is measured (s). */
const STRENGTH_TIME = 3600;
const LOOKS = 21;

/**
 * Find each front in the simulated air and steer its line there.
 *
 * Along a cut across the line the near-ground air goes from cold to warm. The share of cold air in the
 * cut says where the change lies. Cold pools of storms, sun, hills and the wind move it, and the
 * line follows.
 */
export function followAir(fronts: DrawnFront[], air: GroundAir, set: FrontSetting, dt: number): void {
  if (!(set.speed > 0) || dt <= 0) return;
  const read = (a: Float32Array, x: number, y: number) => {
    const gx = Math.max(0, Math.min(air.nx - 1.001, (x / set.width) * (air.nx - 1)));
    const gy = Math.max(0, Math.min(air.ny - 1.001, (y / set.height) * (air.ny - 1)));
    const i = Math.floor(gx);
    const j = Math.floor(gy);
    const u = gx - i;
    const v = gy - j;
    const at = i + j * air.nx;
    const up = air.ny > 1 ? air.nx : 0;
    return (1 - v) * ((1 - u) * a[at] + u * a[at + 1]) + v * ((1 - u) * a[at + up] + u * a[at + up + 1]);
  };
  const cut = new Float64Array(LOOKS);
  for (const front of fronts) {
    if (!front.enabled || front.points.length < 2 || front.kind === "occluded") continue;
    const shape = shapeOf(front, FRONT_SPEC[front.kind] ?? FRONT_SPEC.cold, false, set);
    const dry = front.kind === "dryline";
    const field = dry ? air.qv : air.theta;
    const radius = 3 * shape.half;
    const step = (2 * radius) / (LOOKS - 1);
    const n = front.points.length;
    const pull = new Array<number>(n).fill(NaN);
    let sum = 0;
    let seen = 0;
    for (let i = 0; i < n; i++) {
      const x0 = shape.x[i];
      const y0 = shape.y[i];
      const ex = radius * Math.abs(shape.nx[i]);
      const ey = radius * Math.abs(shape.ny[i]);
      if (x0 < ex || y0 < ey || x0 > set.width - ex || y0 > set.height - ey) continue;
      for (let m = 0; m < LOOKS; m++) {
        const d = m * step - radius;
        cut[m] = read(field, x0 + d * shape.nx[i], y0 + d * shape.ny[i]);
      }
      const cold = (cut[0] + cut[1] + cut[2] + cut[3]) / 4;
      const warm = (cut[LOOKS - 1] + cut[LOOKS - 2] + cut[LOOKS - 3] + cut[LOOKS - 4]) / 4;
      const gap = warm - cold;
      const force = set.force * forceOf(front);
      const full = dry ? Math.min(MOST_DRYING, shape.spec.qDrop * force) * warm : Math.abs(shape.spec.dTheta) * force;
      const share = full > 1e-6 ? Math.max(0, gap / full) : 0;
      sum += share;
      seen++;
      if (share < 0.3 * Math.max(0.3, front.strength ?? 1)) continue;
      let filled = 0;
      for (let m = 0; m < LOOKS; m++) {
        const c = Math.max(0, Math.min(1, (warm - cut[m]) / gap));
        filled += (m === 0 || m === LOOKS - 1 ? 0.5 : 1) * c;
      }
      const off = filled * step - radius;
      pull[i] = Math.max(-PULL_MAX, Math.min(PULL_MAX, off / CATCH_UP));
    }
    if (seen > 0) {
      const now = front.strength ?? 1;
      const aim = Math.max(0.05, Math.min(1.3, sum / seen));
      front.strength = now + (aim - now) * (1 - Math.exp(-dt / STRENGTH_TIME));
    }
    // Neighbours share their correction, so the line bends but does not fray.
    let eased = pull.map((v, i) => {
      let total = 0;
      let weight = 0;
      for (let o = -2; o <= 2; o++) {
        const v2 = pull[i + o];
        if (v2 === undefined || Number.isNaN(v2)) continue;
        const w = 3 - Math.abs(o);
        total += w * v2;
        weight += w;
      }
      return weight > 0 ? total / weight : Number.NaN;
    });
    eased = eased.map((v) => (Number.isNaN(v) ? 0 : v));
    const old = front.pull?.length === n ? front.pull : eased;
    front.pull = eased.map((v, i) => 0.5 * (v + old[i]));
    easeLine(front.points, 0.06);
  }
}

/**
 * The fronts as a chart shows them. Cold fronts run faster than warm ones. Where a cold front
 * has caught up with a warm front, the warm air is off the ground: that part is drawn as
 * one occluded front. Fronts that have faded away are left out.
 */
export function chartFronts(fronts: DrawnFront[]): DrawnFront[] {
  const shown = fronts.filter(
    (f) => f.enabled && f.points.length >= 2 && (f.strength ?? 1) * (f.weight ?? 1) > 0.2,
  );
  const set: FrontSetting = {
    width: 1e6, height: 1e6, cell: 0, speed: 0, hemisphere: 1, force: 1, lowU: 0, lowV: 0, lows: [], turning: null,
  };
  const colds = shown.filter((f) => f.kind === "cold");
  const warms = shown.filter((f) => f.kind === "warm");
  if (!colds.length || !warms.length) return shown;
  /** The points of a line that lie in the cold air of another front, close behind it. */
  const behind = (points: MapPoint[], other: DrawnFront): boolean[] => {
    const shape = shapeOf(other, FRONT_SPEC[other.kind], false, set);
    return points.map((p) => {
      spotOnLine(shape, p.x * set.width, p.y * set.height, spot);
      return spot.behind > 0.012 * set.width && spot.behind < 0.3 * set.width && spot.over < 0.02 * set.width;
    });
  };
  const lines = new Map([...colds, ...warms].map((f) => [f, smoothLine(f.points, Math.max(24, f.points.length))]));
  const covered = new Map([...lines].map(([f, line]) => [f, line.map(() => false)]));
  for (const c of colds) {
    for (const w of warms) {
      // Nothing is occluded until the cold front has reached the warm one.
      const passed = behind(lines.get(w)!, c);
      if (!passed.some(Boolean)) continue;
      passed.forEach((over, i) => { if (over) covered.get(w)![i] = true; });
      behind(lines.get(c)!, w).forEach((over, i) => { if (over) covered.get(c)![i] = true; });
    }
  }
  const out: DrawnFront[] = [];
  for (const f of shown) {
    const line = lines.get(f);
    if (!line) {
      out.push(f);
      continue;
    }
    const over = covered.get(f)!;
    for (let i = 0, part = 0; i < line.length - 1; part++) {
      let j = i + 1;
      while (j < line.length - 1 && over[j] === over[i]) j++;
      if (!over[i] || f.kind === "cold") {
        out.push({ ...f, id: part ? `${f.id}/${part}` : f.id, kind: over[i] ? "occluded" : f.kind, points: line.slice(i, j + 1) });
      }
      i = j;
    }
  }
  return out;
}

/** Surface pressure a front adds by the weight of its cold air, as a share of `rho g / theta` (K m). */
export function weightOfCold(feet: FrontFoot[], count: number): number {
  let most = 0;
  for (let i = 0; i < count; i++) {
    const f = feet[i];
    if (f.shape.dry) continue;
    most = Math.max(most, -f.shape.spec.dTheta * 0.875 * f.cold * f.top * (1 - f.shape.loose));
  }
  return most;
}

/** Wind of the sounding over the ground, by height. */
export class BaseWind {
  private z: number[] = [];
  private u: number[] = [];
  private v: number[] = [];
  private cached: { key: string; u: Float64Array; v: Float64Array } | null = null;

  set(lv: Levels, u: ArrayLike<number>, v: ArrayLike<number>): void {
    this.z = Array.from(lv.zc);
    this.u = Array.from(u);
    this.v = Array.from(v);
    this.cached = null;
  }

  at(z: number): { u: number; v: number } {
    const n = this.z.length;
    if (!n) return { u: 0, v: 0 };
    let i = 0;
    while (i < n - 2 && this.z[i + 1] < z) i++;
    const b = Math.min(n - 1, i + 1);
    const gap = this.z[b] - this.z[i];
    const t = gap > 0 ? Math.max(0, Math.min(1, (z - this.z[i]) / gap)) : 0;
    return { u: this.u[i] + t * (this.u[b] - this.u[i]), v: this.v[i] + t * (this.v[b] - this.v[i]) };
  }

  on(lv: Levels): { u: Float64Array; v: Float64Array } {
    if (this.cached?.key !== lv.key) {
      const at = Array.from(lv.zc, (z) => this.at(z));
      this.cached = { key: lv.key, u: Float64Array.from(at, (w) => w.u), v: Float64Array.from(at, (w) => w.v) };
    }
    return this.cached!;
  }
}
