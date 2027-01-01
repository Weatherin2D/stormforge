/**
 * Steers a map that moves with its storm.
 *
 * Updrafts are told apart as cells, and each cell is tracked over the ground with a
 * constant-velocity Kalman filter: a new updraft next to the storm, a pulse, or a
 * short lull does not look like motion. The map aims for the middle of the activity:
 * the point with the most storm around it, where near storms count most. That point is
 * among the storms, not in the empty gap between two far groups. Another group takes
 * over when it has clearly more activity for a while.
 *
 * The map takes the speed of the storms round that point, and is pulled to it like a
 * damped spring, with a small limit on its acceleration. Changing the speed of the map
 * takes the same amount off every wind, so the storm itself does not feel it.
 */
import type { Grid3D } from "./Grid3D";
import type { Levels } from "./levels";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { domainMotionFromProfile } from "./sounding";

export interface Vec {
  u: number;
  v: number;
}

/** An updraft on the map. x and y in metres from the south-west corner. */
export interface StormCell {
  x: number;
  y: number;
  /** Volume of rising air above the storm threshold, m³/s. */
  strength: number;
  /** Radius of a circle as large as its updraft, m. */
  radius: number;
}

/** A cell followed over the ground. */
interface Track {
  /** Position over the ground, m, and motion, m/s. */
  x: number;
  y: number;
  u: number;
  v: number;
  /** Filter covariance, the same for both directions. */
  pxx: number;
  pxv: number;
  pvv: number;
  strength: number;
  born: number;
  seen: number;
}

/** Seconds between two looks at the storms. */
const INTERVAL = 20;
/** Updrafts weaker than this are not a storm, m/s. */
const STORM_LIFT = 5;
/** Two updrafts closer than this are one storm, m. */
const CELL_SIZE = 6000;
/** Scatter of a measured storm position, m, and how fast storms change speed, m²/s³. */
const POSITION_SCATTER = 700;
const UNREST = 1e-3;
/** Without better knowledge a storm drifts back to the motion the wind suggests, s. */
const WIND_PULL = 1800;
/** Uncertainty of the motion of a storm just found, m/s. */
const NEW_SPEED = 6;
/** A storm is looked for this far from where it should be, m. */
const REACH = 4000;
/** A storm not seen for this long is gone, s. */
const PATIENCE = 420;
/** Another group takes over when it has this much more activity for this long, s. */
const STRONGER = 1.3;
const TAKEOVER = 240;
/** A storm this old counts half as much as one that has always been there, s. */
const MATURE = 600;
/** Time over which the strength is averaged, s. */
const STRENGTH_MEMORY = 300;
/** Time the map takes to settle on the activity, s. */
const SETTLE = 300;
/** Time in which the aim moves over to where the activity is now, s. */
const AIM = 60;
/** How far round the aim activity counts, as a share of the shorter side. */
const AROUND = 0.25;
/** The map is carried to the activity no faster than this, m/s. */
const CHASE = 15;
/** Largest acceleration, m/s², and speed, m/s, of the map. */
const MAX_PULL = 0.04;
const MAX_SPEED = 40;

/**
 * Speed the map starts with: the mean wind, moved to the side that the turn of the
 * wind with height favours. Straight shear favours neither.
 */
export function startingFrame(u0: Float32Array, v0: Float32Array, lv: Levels): Vec {
  const right = domainMotionFromProfile(u0, v0, lv);
  // The same profile in a mirror gives the storm that moves to the left.
  const mirror = domainMotionFromProfile(u0, v0.map((v) => -v), lv);
  const left = { u: mirror.u, v: -mirror.v };
  const mid = { u: (right.u + left.u) / 2, v: (right.v + left.v) / 2 };
  let turn = 0;
  for (let k = 0; k + 1 < u0.length && lv.zc[k + 1] <= 3000; k++) {
    turn += (u0[k + 1] - mid.u) * (v0[k] - mid.v) - (u0[k] - mid.u) * (v0[k + 1] - mid.v);
  }
  const side = Math.max(-1, Math.min(1, turn / 100));
  const gain = getToggles().enableFollowStormGain ? Math.max(0.2, getAdvanced().followStormGain) : 1;
  return {
    u: gain * (mid.u + (side * (right.u - left.u)) / 2),
    v: gain * (mid.v + (side * (right.v - left.v)) / 2),
  };
}

/** Shortest way from b to a along a side of the map. */
function apart(a: number, b: number, side: number, wrap: boolean): number {
  const d = a - b;
  return wrap ? d - side * Math.round(d / side) : d;
}

/** Tell the updrafts apart, strongest first. `lift` is the strongest updraft of a column. */
export function findCells(grid: Grid3D, lift: (column: number) => number): StormCell[] {
  const { nx, ny, dx, dy, xExtent, yExtent, wrap } = grid;
  const area = dx * dy;
  const weight = new Float32Array(nx * ny);
  const rising: number[] = [];
  for (let c = 0; c < weight.length; c++) {
    const w = lift(c) - STORM_LIFT;
    if (!(w > 0)) continue;
    weight[c] = w;
    rising.push(c);
  }
  rising.sort((a, b) => weight[b] - weight[a]);
  const at = (c: number) => ({ x: ((c % nx) + 0.5) * dx, y: (Math.floor(c / nx) + 0.5) * dy });
  // Strongest first: each column joins the nearest peak in reach, or is a new one.
  const cells: { px: number; py: number; sx: number; sy: number; s: number; n: number }[] = [];
  for (const c of rising) {
    const p = at(c);
    let best = null;
    let bestD = Math.max(CELL_SIZE, 2.5 * Math.max(dx, dy));
    for (const cell of cells) {
      const d = Math.hypot(apart(p.x, cell.px, xExtent, wrap), apart(p.y, cell.py, yExtent, wrap));
      if (d < bestD) {
        best = cell;
        bestD = d;
      }
    }
    if (!best) cells.push((best = { px: p.x, py: p.y, sx: 0, sy: 0, s: 0, n: 0 }));
    const w = weight[c] * area;
    best.sx += w * apart(p.x, best.px, xExtent, wrap);
    best.sy += w * apart(p.y, best.py, yExtent, wrap);
    best.s += w;
    best.n++;
  }
  const inside = (a: number, side: number) => (wrap ? a - side * Math.floor(a / side) : a);
  return cells
    .map((c) => ({
      x: inside(c.px + c.sx / c.s, xExtent),
      y: inside(c.py + c.sy / c.s, yExtent),
      strength: c.s,
      radius: Math.sqrt((c.n * area) / Math.PI),
    }))
    .sort((a, b) => b.strength - a.strength);
}

export class StormFollower {
  private looked: number | null = null;
  private tracks: Track[] = [];
  /** Middle of the activity, m over the ground, and its motion, m/s. */
  private aim: { x: number; y: number; u: number; v: number } | null = null;
  /** Since when another group has had clearly more activity. */
  private rival: number | null = null;
  private wind: Vec | null = null;

  /** Start afresh. `wind` is the storm motion that the wind profile suggests. */
  reset(wind: Vec | null = this.wind): void {
    this.wind = wind;
    this.looked = null;
    this.tracks = [];
    this.aim = null;
    this.rival = null;
  }

  due(time: number): boolean {
    if (this.looked === null || time < this.looked) {
      this.reset();
      this.looked = time;
    }
    return time - this.looked! >= INTERVAL;
  }

  /** The middle of the activity: position over the ground, m, and motion, m/s. */
  centre(): { x: number; y: number; u: number; v: number } | null {
    return this.aim && { ...this.aim };
  }

  /**
   * Change of the map's speed, m/s. `lift` is the strongest updraft of a column,
   * `gone` how far the map has travelled over the ground, m.
   */
  steer(
    time: number,
    grid: Grid3D,
    lift: (column: number) => number,
    frame: Vec,
    gone: { east: number; north: number },
  ): Vec {
    const dt = Math.max(1, time - (this.looked ?? time));
    this.looked = time;
    this.follow(time, dt, grid, findCells(grid, lift), frame, gone);
    const middle = { x: gone.east + grid.xExtent / 2, y: gone.north + grid.yExtent / 2 };
    this.choose(time, dt, grid);
    if (!this.aim && !this.wind) return { u: 0, v: 0 };
    // With no storm in sight the map goes back to the motion the wind suggests.
    const s = this.aim ?? { ...middle, ...this.wind! };
    let offX = apart(s.x, middle.x, grid.xExtent, grid.wrap);
    let offY = apart(s.y, middle.y, grid.yExtent, grid.wrap);
    const slow = Math.min(1, (2 * SETTLE * CHASE) / Math.max(1, Math.hypot(offX, offY)));
    offX *= slow;
    offY *= slow;
    // A damped spring, taken implicitly so that a long step cannot overshoot.
    const k = dt / SETTLE;
    const pull = (off: number, speed: number, own: number) =>
      (k * (off / SETTLE + 2 * (speed - own))) / (1 + 2 * k + k * k);
    let du = pull(offX, s.u, frame.u);
    let dv = pull(offY, s.v, frame.v);
    const most = MAX_PULL * Math.min(dt, 60);
    const size = Math.hypot(du, dv);
    if (size > most) {
      du *= most / size;
      dv *= most / size;
    }
    const speed = Math.hypot(frame.u + du, frame.v + dv);
    const cap = Math.min(1, MAX_SPEED / Math.max(speed, 1e-6));
    return { u: (frame.u + du) * cap - frame.u, v: (frame.v + dv) * cap - frame.v };
  }

  /** Move every track on, and correct it with the cell seen there. */
  private follow(
    time: number, dt: number, grid: Grid3D, cells: StormCell[], frame: Vec,
    gone: { east: number; north: number },
  ): void {
    const { xExtent, yExtent, wrap } = grid;
    const hold = this.wind ? 1 - Math.exp(-dt / WIND_PULL) : 0;
    for (const t of this.tracks) {
      t.x += t.u * dt;
      t.y += t.v * dt;
      if (this.wind) {
        t.u += (this.wind.u - t.u) * hold;
        t.v += (this.wind.v - t.v) * hold;
      }
      t.pxx += dt * (2 * t.pxv + dt * t.pvv) + (UNREST * dt ** 3) / 3;
      t.pxv += dt * t.pvv + (UNREST * dt * dt) / 2;
      t.pvv += UNREST * dt;
    }
    const pairs: { t: Track; c: number; dx: number; dy: number; cost: number }[] = [];
    for (const t of this.tracks) {
      const reach = Math.max(REACH, 2.5 * Math.max(grid.dx, grid.dy), 10 * dt);
      cells.forEach((cell, c) => {
        const dx = apart(cell.x + gone.east, t.x, xExtent, wrap);
        const dy = apart(cell.y + gone.north, t.y, yExtent, wrap);
        const d = Math.hypot(dx, dy);
        // Near counts most, and a cell of like strength is more likely the same.
        const like = Math.abs(Math.log(cell.strength / t.strength));
        if (d < reach) pairs.push({ t, c, dx, dy, cost: d / reach + 0.15 * Math.min(like, 3) });
      });
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const used = new Set<number>();
    const met = new Set<Track>();
    for (const p of pairs) {
      if (used.has(p.c) || met.has(p.t)) continue;
      used.add(p.c);
      met.add(p.t);
      const { t } = p;
      const s = t.pxx + POSITION_SCATTER ** 2;
      const gx = t.pxx / s;
      const gv = t.pxv / s;
      t.x += gx * p.dx;
      t.y += gx * p.dy;
      t.u += gv * p.dx;
      t.v += gv * p.dy;
      t.pvv -= gv * t.pxv;
      t.pxv *= 1 - gx;
      t.pxx *= 1 - gx;
      t.strength += (cells[p.c].strength - t.strength) * (1 - Math.exp(-dt / STRENGTH_MEMORY));
      t.seen = time;
    }
    for (const t of this.tracks) if (!met.has(t)) t.strength *= Math.exp(-dt / STRENGTH_MEMORY);
    this.tracks = this.tracks.filter((t) => time - t.seen <= Math.min(PATIENCE, 60 + (t.seen - t.born)));
    // A new storm most likely moves like the ones the map follows.
    const lead = this.aim ?? frame;
    cells.forEach((cell, c) => {
      if (used.has(c) || this.tracks.length >= 60) return;
      this.tracks.push({
        x: cell.x + gone.east, y: cell.y + gone.north, u: lead.u, v: lead.v,
        pxx: POSITION_SCATTER ** 2, pxv: 0, pvv: NEW_SPEED ** 2,
        // Has to last to count: a short burst is not yet a storm.
        strength: 0.2 * cell.strength, born: time, seen: time,
      });
    });
  }

  /** Move the aim on, and towards the middle of the activity. */
  private choose(time: number, dt: number, grid: Grid3D): void {
    if (!this.tracks.length) {
      this.aim = null;
      this.rival = null;
      return;
    }
    const { xExtent, yExtent, wrap } = grid;
    const reach = AROUND * Math.min(xExtent, yExtent);
    // Lasting storms count for more than bursts.
    const worth = this.tracks.map((t) => (t.strength * (time - t.born + 60)) / (time - t.born + MATURE));
    const around = (p: { x: number; y: number }) => {
      let all = 0;
      let dx = 0;
      let dy = 0;
      let u = 0;
      let v = 0;
      this.tracks.forEach((t, i) => {
        const ox = apart(t.x, p.x, xExtent, wrap);
        const oy = apart(t.y, p.y, yExtent, wrap);
        const w = worth[i] * Math.exp(-(ox * ox + oy * oy) / (2 * reach * reach)) + 1e-9 * worth[i];
        all += w;
        dx += w * ox;
        dy += w * oy;
        u += w * t.u;
        v += w * t.v;
      });
      return { all, dx: dx / all, dy: dy / all, u: u / all, v: v / all };
    };
    /** Climb from a point to where the activity round it is densest. */
    const climb = (from: { x: number; y: number }) => {
      const p = { x: from.x, y: from.y };
      let a = around(p);
      for (let n = 0; n < 30 && Math.hypot(a.dx, a.dy) > 50; n++) {
        p.x += a.dx;
        p.y += a.dy;
        a = around(p);
      }
      return { ...p, ...a };
    };
    let best = this.aim ? climb(this.aim) : null;
    const here = best;
    const starts = this.tracks.map((_, i) => i).sort((a, b) => worth[b] - worth[a]).slice(0, 6);
    for (const i of starts) {
      const peak = climb(this.tracks[i]);
      if (!best || peak.all > best.all) best = peak;
    }
    if (!this.aim || !here || !best) {
      this.aim = best && { x: best.x, y: best.y, u: best.u, v: best.v };
      this.rival = null;
      return;
    }
    let goal = here;
    if (best.all < STRONGER * here.all) this.rival = null;
    else {
      this.rival ??= time;
      if (time - this.rival >= TAKEOVER) {
        goal = best;
        this.rival = null;
        // The map must not swing round slowly through the gap between the two.
        this.aim = { x: best.x, y: best.y, u: best.u, v: best.v };
      }
    }
    const part = 1 - Math.exp(-dt / AIM);
    const a = this.aim;
    a.u += (goal.u - a.u) * part;
    a.v += (goal.v - a.v) * part;
    a.x += a.u * dt;
    a.y += a.v * dt;
    a.x += apart(goal.x, a.x, xExtent, wrap) * part;
    a.y += apart(goal.y, a.y, yExtent, wrap) * part;
  }
}
