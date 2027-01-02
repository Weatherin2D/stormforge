/**
 * Tornadoes.
 *
 * A tornado is a few hundred metres wide, far smaller than a grid cell, so the
 * solver cannot draw one. What it does produce is the storm around it: a
 * rotating updraft, and later a tight swirl near the ground underneath. This
 * module looks for that swirl and works out the vortex it would feed.
 *
 *   spin       Air drawn inward keeps its angular momentum M = r·v, so the wind
 *              is M / core radius.
 *   core       The low-level updraft stretches the column and pulls the core in
 *              until turbulence stops it.
 *   ceiling    The wind cannot pass a limit set by how strong the storm is. A
 *              storm with more spin than that makes a wider tornado instead.
 *   roof       A tornado hangs from the low cloud of its storm. Its foot stays
 *              close under that cloud, and it dies when the cloud is gone.
 *   death      Without inflow under an updraft the supply stops: the core
 *              shrinks to a rope, leans over in the outflow and dies.
 *
 * Nothing here is random. A storm without low-level rotation never makes one.
 */
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { HOLD_ON, MAX_ROOF, ROOF_REACH, cloudRoof, type RoofMap } from "./cloudRoof";
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { columnBaseK } from "./surface";

export type TornadoStage = "forming" | "mature" | "dying";

export interface TornadoState {
  id: number;
  /** Position on the ground, metres from the south-west corner of the map. */
  x: number;
  y: number;
  /** Where the funnel meets the cloud. */
  topX: number;
  topY: number;
  /** Cloud base above the ground, m. */
  base: number;
  /** Motion, m/s east and north. */
  u: number;
  v: number;
  /** Strongest wind around the core, m/s. */
  wind: number;
  peakWind: number;
  /** Radius of the strongest wind, m. */
  core: number;
  /** Width of damaging wind on the ground, m. 0 while it is only a funnel. */
  width: number;
  /** 1 turns anticlockwise seen from above, -1 clockwise. */
  spin: 1 | -1;
  stage: TornadoStage;
  onGround: boolean;
  /** Seconds since touchdown. */
  age: number;
  /** Share of the horizon around it that rain hides, 0 to 1. */
  rain: number;
}

export interface TrackPoint {
  t: number;
  /** Metres from the south-west corner, over the ground. */
  x: number;
  y: number;
  wind: number;
  width: number;
}

export interface TornadoTrack {
  id: number;
  /** 1 turned anticlockwise seen from above, -1 clockwise. */
  spin: 1 | -1;
  /** Strongest wind (m/s), widest damage and distance along the ground (m). */
  peakWind: number;
  maxWidth: number;
  length: number;
  onGround: boolean;
  /** Storm time of touchdown is the first point's, and of lifting the last one's. */
  points: TrackPoint[];
}

export interface TornadoReport {
  active: TornadoState[];
  tracks: TornadoTrack[];
}

/** Lowest wind of each class on the enhanced Fujita scale, m/s (65, 86, 111, 136, 166 and 200 mph). */
const EF_MIN = [29, 38, 49.6, 60.8, 74.2, 89.4];
/** Wind that starts to do damage, m/s. */
const DAMAGING_WIND = EF_MIN[0];
/** A funnel becomes visible around this wind, m/s. */
const FUNNEL_WIND = 16;

/** Enhanced Fujita class of a wind, or -1 below damaging strength. */
export function efClass(wind: number): number {
  let c = -1;
  for (const w of EF_MIN) if (wind >= w) c++;
  return c;
}

/** Wind of a vortex at an offset from its centre (east, north): around the core and in toward it. */
export function vortexWind(
  s: Pick<TornadoState, "wind" | "core" | "spin">,
  east: number,
  north: number,
): { u: number; v: number } {
  const r = Math.hypot(east, north);
  if (r < 1e-3 || s.wind <= 0) return { u: 0, v: 0 };
  const swirl = (s.wind * 2 * r * s.core) / (r * r + s.core * s.core);
  const inward = r > s.core ? 0.35 * swirl : 0;
  const e = east / r;
  const n = north / r;
  return {
    u: -n * swirl * s.spin - e * inward,
    v: e * swirl * s.spin - n * inward,
  };
}

/** How many core radii out the wind of vortexWind is still at least `least`. */
export function swathFactor(wind: number, least = DAMAGING_WIND): number {
  const q = Math.max(1, wind / least);
  return q + Math.sqrt(q * q - 1);
}

/** Core radius of a tornado with this wind and width of damage, m. */
export function coreOf(wind: number, width: number): number {
  return width / 2 / swathFactor(wind);
}

/** Coarsest grid whose storms still show a low-level mesocyclone, m. */
const MAX_CELL = 3000;
/** Angular momentum near the ground a storm needs before a vortex starts, m²/s. */
const GENESIS_SPIN = 7000;
/**
 * 2 to 5 km updraft helicity that marks a rotating storm on 1 km cells, m²/s².
 * Finer cells hold tighter and stronger updrafts, so the same storm scores
 * higher there: the limit goes up as the cells get smaller.
 */
const ROTATING_UPDRAFT = 250;
/** Cloud base above which the air under it is too dry and cold to be drawn up, m. */
const MAX_BASE = MAX_ROOF;
/** The same for a new tornado: most form under a cloud base lower than this, in moist air, m. */
const GENESIS_BASE = 1500;
/** Updraft one kilometre up that a new tornado needs to stretch its spin, m/s. */
const GENESIS_LIFT = 5;
/** How long a storm has to hold all of this together in one place before a vortex starts, s. */
const GENESIS_TIME = 240;
/** How far such a place moves between two looks at most, m. */
const GENESIS_REACH = 2500;
/** After a tornado its storm is wrapped in rain-cooled air, and needs this long to build the next one, s. */
const RECOVERY = 1200;
const RECOVERY_REACH = 8000;
/** How far a tornado leans at most: sideways distance from foot to cloud, as a share of the cloud base. */
const LEAN = 0.8;
/** How long a vortex lasts once there is no cloud over it, s. */
const BARE_TIME = 40;
/** Air colder than this next to the ground is too heavy to lift, K. Most storms fail here. */
const MAX_COLD = -6;
/** Turbulent mixing that stops the core from shrinking, m²/s. */
const MIXING = 15;
const START_CORE = 500;
/** Share of the inflow's spin left after rubbing along the ground. */
const GROUND_LOSS = 0.5;
const MAX_VORTICES = 4;
const MAX_TRACKS = 40;
/** Seconds between two points of a path. */
const TRACK_STEP = 10;
/**
 * Time a vortex takes to close the gap to the swirl that feeds it, s. The grid
 * shows the swirl a few hundred metres off from one look to the next, and a real
 * tornado does not jump about like that.
 */
const STEER = 90;
/** The same for a vortex that only has the cloud over it to follow, and for a foot that leans too far, s. */
const CLOUD_STEER = 60;
const FOOT_STEER = 30;

/** A spot of rotating inflow at the ground under a rotating updraft. */
export interface Swirl {
  x: number;
  y: number;
  spin: 1 | -1;
  /** Radius times swirling wind, m²/s. */
  momentum: number;
  radius: number;
  inflow: number;
  /** Updraft one kilometre up, m/s. */
  lift: number;
  /** Strongest updraft of the storm, m/s. */
  storm: number;
  /** Base of the low cloud it hangs from, m above the ground. 4000 when there is none. */
  base: number;
  /** Where it meets that cloud. */
  topX: number;
  topY: number;
  /** Mean wind of the lowest 6 km and wind next to the ground, m/s. */
  meanU: number;
  meanV: number;
  sfcU: number;
  sfcV: number;
  /** Updraft helicity of the storm, as it would be on cells of 1 km or its own if wider, m²/s². */
  helicity: number;
  cold: number;
}

/** A place that could make a tornado, or a storm that has just made one. */
interface Spot {
  x: number;
  y: number;
  u: number;
  v: number;
  spin: 1 | -1;
  /** Seconds it has held together, or still has to wait. */
  time: number;
}

interface Vortex extends TornadoState {
  momentum: number;
  feed: Swirl | null;
  /** Whether there was a swirl to follow at the last look, strong enough to feed it or not. */
  led: boolean;
  /** Seconds since the storm last fed it. */
  starved: number;
  /** Wind next to the ground, which carries the foot away once it is dying. */
  driftU: number;
  driftV: number;
  /** Distance still to be moved toward the swirl that feeds it, m. */
  pullX: number;
  pullY: number;
  /** Time the pull takes, s. */
  pullTime: number;
  /** Seconds without low cloud over it. */
  bare: number;
  /** Remaining seconds of a vortex the user asked for, and the wind asked for. */
  forced: number;
  forcedWind: number;
}

/** Updraft helicity of a layer in every column, m²/s². Negative turns clockwise. */
export function updraftHelicity(grid: Grid3D, f: SimFields, from = 2000, to = 5000): Float32Array {
  const { nx, ny, nz, lv } = grid;
  const out = new Float32Array(nx * ny);
  const k0 = Math.max(0, Math.floor(lv.faceOf(from)));
  const k1 = Math.min(nz - 2, Math.ceil(lv.faceOf(to)));
  const rim = grid.wrap ? 0 : 1;
  for (let k = k0; k <= k1; k++) {
    for (let j = rim; j < ny - rim; j++) {
      for (let i = rim; i < nx - rim; i++) {
        const w = grid.wCenter(f.w, i, j, k);
        if (w > 0) out[i + nx * j] += w * vorticity(grid, f, i, j, k) * lv.h[k];
      }
    }
  }
  return out;
}

function vorticity(g: Grid3D, f: SimFields, i: number, j: number, k: number): number {
  return (
    (g.vCenter(f.v, g.nearI(i + 1), j, k) - g.vCenter(f.v, g.nearI(i - 1), j, k)) / (2 * g.dx) -
    (g.uCenter(f.u, i, g.nearJ(j + 1), k) - g.uCenter(f.u, i, g.nearJ(j - 1), k)) / (2 * g.dy)
  );
}

/** Mean vertical vorticity of the lowest kilometre, 1/s. */
export function lowLevelRotation(grid: Grid3D, f: SimFields): Float32Array {
  const { nx, ny, nz, lv } = grid;
  const out = new Float32Array(nx * ny);
  const rim = grid.wrap ? 0 : 1;
  for (let j = rim; j < ny - rim; j++) {
    for (let i = rim; i < nx - rim; i++) {
      const k0 = columnBaseK(nx, i, j);
      const k1 = Math.min(nz - 1, k0 + Math.max(1, Math.round(lv.span(k0, 1000))));
      let sum = 0;
      for (let k = k0; k < k1; k++) sum += vorticity(grid, f, i, j, k) * lv.h[k];
      out[i + nx * j] = k1 > k0 ? sum / (lv.zf[k1] - lv.zf[k0]) : 0;
    }
  }
  return out;
}

/** Every place where a rotating storm also has a swirl of inflow at the ground, strongest first. */
export function findSwirls(
  grid: Grid3D,
  f: SimFields,
  helicity = updraftHelicity(grid, f),
  clouds = lowClouds(grid, f),
): Swirl[] {
  const { nx, ny, nz, dx, dy, lv } = grid;
  const cell = Math.max(dx, dy);
  if (cell > MAX_CELL) return [];
  const spinLow = lowLevelRotation(grid, f);
  const found: Swirl[] = [];
  const edge = grid.wrap ? 0 : 3;
  const near = Math.max(2, Math.round(5000 / cell));
  const radius = Math.max(1500, 2 * cell);

  for (let j = edge; j < ny - edge; j++) {
    for (let i = edge; i < nx - edge; i++) {
      const ij = i + nx * j;
      const zeta = spinLow[ij];
      if (Math.abs(zeta) < 1.2e-3) continue;
      const spin = zeta > 0 ? 1 : -1;
      let isPeak = true;
      let sw = 0;
      let sx = 0;
      let sy = 0;
      // Two cells each way, so a swirl half-way between two rows is not put on either of them.
      for (let b = -2; b <= 2; b++) {
        for (let a = -2; a <= 2; a++) {
          const z = Math.max(0, spinLow[grid.nearI(i + a) + nx * grid.nearJ(j + b)] * spin);
          if (z > zeta * spin && Math.max(Math.abs(a), Math.abs(b)) < 2) isPeak = false;
          sw += z * z;
          sx += z * z * a;
          sy += z * z * b;
        }
      }
      if (!isPeak) continue;

      // The storm above: rotating the same way, and its strongest updraft.
      let uh = 0;
      let core = -1;
      for (let b = j - near; b <= j + near; b++) {
        for (let a = i - near; a <= i + near; a++) {
          const at = grid.nearI(a) + nx * grid.nearJ(b);
          const h = helicity[at] * spin;
          if (h > uh) {
            uh = h;
            core = at;
          }
        }
      }
      uh /= Math.max(1, 1000 / cell);
      if (uh < ROTATING_UPDRAFT * 0.5) continue;
      let storm = 0;
      for (let k = 0; k < nz; k++) storm = Math.max(storm, f.w[core + nx * ny * k]);

      const fi = i + sx / sw;
      const fj = j + sy / sw;
      const kg = columnBaseK(nx, i, j);
      const kr = Math.min(nz - 2, kg + Math.floor(lv.span(kg, 400)));
      const inner = ring(grid, f, fi, fj, kr, radius);
      const outer = ring(grid, f, fi, fj, kr, radius * 1.5);
      const momentum = Math.max(inner.swirl * spin * radius, outer.swirl * spin * radius * 1.5);
      if (momentum <= 0) continue;

      // The updraft just above it.
      const k1 = Math.min(nz - 1, kg + Math.max(1, Math.round(lv.span(kg, 1000))));
      const reach = Math.max(1, Math.round(1500 / cell));
      let lift = 0;
      for (let b = -reach; b <= reach; b++) {
        for (let a = -reach; a <= reach; a++) {
          const ii = grid.nearI(i + a);
          const jj = grid.nearJ(j + b);
          lift = Math.max(lift, f.w[ii + nx * (jj + ny * k1)]);
        }
      }

      let meanU = 0;
      let meanV = 0;
      const k6 = Math.min(nz - 1, kg + Math.round(lv.span(kg, 6000)));
      for (let q = kg; q <= k6; q++) {
        const share = lv.h[q] / (lv.zf[k6 + 1] - lv.zf[kg]);
        meanU += grid.uCenter(f.u, i, j, q) * share;
        meanV += grid.vCenter(f.v, i, j, q) * share;
      }
      const x = (fi + 0.5) * dx;
      const y = (fj + 0.5) * dy;
      const roof = cloudRoof(clouds, x, y);
      const foot = roof ? footUnder(roof, x, y) : { x, y };
      found.push({
        ...foot,
        spin,
        momentum,
        radius,
        inflow: Math.max(inner.inward, outer.inward),
        lift,
        storm,
        base: roof?.base ?? 4000,
        topX: roof?.x ?? x,
        topY: roof?.y ?? y,
        meanU,
        meanV,
        sfcU: grid.uCenter(f.u, i, j, kg),
        sfcV: grid.vCenter(f.v, i, j, kg),
        helicity: uh,
        cold: f.theta[i + nx * (j + ny * kg)] - f.theta0[kg],
      });
    }
  }
  found.sort((a, b) => b.momentum - a.momentum);
  return found.filter((s, n) =>
    found.slice(0, n).every((o) => {
      const x = grid.wrap ? shortWay(o.x - s.x, grid.xExtent) : o.x - s.x;
      const y = grid.wrap ? shortWay(o.y - s.y, grid.yExtent) : o.y - s.y;
      return o.spin !== s.spin || Math.hypot(x, y) > 4000;
    }),
  );
}

/** A distance on a map whose opposite sides are joined, taken the short way round. */
function shortWay(d: number, side: number): number {
  return d - side * Math.round(d / side);
}

/** Mean anticlockwise wind and inflow on a circle around a point (in cells). */
function ring(
  g: Grid3D,
  f: SimFields,
  ci: number,
  cj: number,
  k: number,
  radius: number,
): { swirl: number; inward: number } {
  const steps = 16;
  let swirl = 0;
  let inward = 0;
  for (let n = 0; n < steps; n++) {
    const c = Math.cos((n / steps) * 2 * Math.PI);
    const s = Math.sin((n / steps) * 2 * Math.PI);
    const x0 = ci + (c * radius) / g.dx;
    const y0 = cj + (s * radius) / g.dy;
    const x = g.wrap ? x0 : Math.min(g.nx - 1.001, Math.max(0, x0));
    const y = g.wrap ? y0 : Math.min(g.ny - 1.001, Math.max(0, y0));
    const i = Math.floor(x);
    const j = Math.floor(y);
    let u = 0;
    let v = 0;
    for (let b = 0; b < 2; b++) {
      for (let a = 0; a < 2; a++) {
        const w = (a ? x - i : 1 - x + i) * (b ? y - j : 1 - y + j);
        u += w * g.uCenter(f.u, g.nearI(i + a), g.nearJ(j + b), k);
        v += w * g.vCenter(f.v, g.nearI(i + a), g.nearJ(j + b), k);
      }
    }
    swirl += (v * c - u * s) / steps;
    inward -= (u * c + v * s) / steps;
  }
  return { swirl, inward };
}

/** Base of the lowest cloud at least 500 m deep in every column, m above the ground, or -1. */
export function lowClouds(g: Grid3D, f: SimFields): RoofMap {
  const { nx, ny, nz, dx, dy, lv } = g;
  const base = new Float32Array(nx * ny).fill(-1);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const kg = columnBaseK(nx, i, j);
      const roof = kg + Math.ceil(lv.span(kg, MAX_ROOF));
      const top = Math.min(nz - 1, roof + Math.ceil(lv.span(Math.min(nz - 1, roof), 500)));
      let foot = -1;
      for (let k = kg; k <= top; k++) {
        if (!(f.qc[i + nx * (j + ny * k)] > 1.5e-4)) foot = -1;
        else if (foot < 0) foot = k;
        if (foot < 0 || lv.zf[k + 1] - lv.zf[foot] < 499.99) continue;
        base[i + nx * j] = Math.max(250, lv.zf[foot] - lv.zf[kg]);
        break;
      }
    }
  }
  return { nx, ny, dx, dy, base, wrap: g.wrap };
}

/** The point nearest to x, y that a tornado under this cloud can stand on. */
function footUnder(
  roof: { x: number; y: number; base: number },
  x: number,
  y: number,
  lean = LEAN,
): { x: number; y: number } {
  const far = Math.hypot(x - roof.x, y - roof.y);
  const k = far > 0 ? Math.min(1, (lean * roof.base) / far) : 0;
  return { x: roof.x + (x - roof.x) * k, y: roof.y + (y - roof.y) * k };
}

export interface MapFrame {
  /** Corner of the analysed grid on the map, m (a nest sits inside its parent). */
  east: number;
  north: number;
  /** Distance the map has travelled over the ground, m. */
  groundEast: number;
  groundNorth: number;
  /** Speed of the map over the ground, m/s. */
  move?: { u: number; v: number };
  /** Opposite sides of the map are joined. */
  wrap?: boolean;
}

const STILL: MapFrame = { east: 0, north: 0, groundEast: 0, groundNorth: 0 };

/** Follows every vortex from the first funnel to the last rope. */
export class TornadoSystem {
  private vortices: Vortex[] = [];
  private ripe: Spot[] = [];
  private spent: Spot[] = [];
  private tracks: TornadoTrack[] = [];
  private nextId = 1;
  private time = 0;
  private lastSeen = -Infinity;
  private frame: MapFrame = STILL;
  private extentX = Infinity;
  private extentY = Infinity;

  clear(time = 0): void {
    this.vortices = [];
    this.ripe = [];
    this.spent = [];
    this.tracks = [];
    this.nextId = 1;
    this.time = time;
    this.lastSeen = -Infinity;
  }

  /**
   * End every vortex at once, for when tornadoes are switched off. Nothing of
   * them acts on the air any more. The paths they left on the ground stay.
   */
  stop(): void {
    for (const s of this.vortices) {
      if (!s.onGround) continue;
      s.onGround = false;
      this.mark(s, this.time, true);
    }
    this.vortices = [];
    this.ripe = [];
    this.spent = [];
  }

  /** Winds are measured against the map, so they change when its speed does. */
  private enter(frame: MapFrame): void {
    const du = (frame.move?.u ?? 0) - (this.frame.move?.u ?? 0);
    const dv = (frame.move?.v ?? 0) - (this.frame.move?.v ?? 0);
    for (const s of this.vortices) {
      s.u -= du;
      s.v -= dv;
      s.driftU -= du;
      s.driftV -= dv;
    }
    for (const s of this.spent) {
      s.u -= du;
      s.v -= dv;
    }
    this.frame = frame;
  }

  /** How far a point is from a vortex, the short way round on a wrapped map. */
  private gap(s: { x: number; y: number }, c: { x: number; y: number }): { x: number; y: number } {
    const x = c.x - s.x;
    const y = c.y - s.y;
    if (!this.frame.wrap) return { x, y };
    return { x: shortWay(x, this.extentX), y: shortWay(y, this.extentY) };
  }

  /** Read the storms as they are now. */
  observe(
    grid: Grid3D,
    fields: SimFields,
    time: number,
    helicity?: Float32Array,
    frame: MapFrame = STILL,
    extent?: { x: number; y: number },
  ): void {
    this.advance(time);
    this.enter(frame);
    this.extentX = extent?.x ?? grid.xExtent;
    this.extentY = extent?.y ?? grid.yExtent;
    const dt = Math.min(120, Math.max(1, time - this.lastSeen));
    this.lastSeen = time;
    if (!getToggles().enableTornadoes) return;
    const clouds = lowClouds(grid, fields);
    const swirls = findSwirls(grid, fields, helicity, clouds).map((s) => ({
      ...s,
      x: s.x + frame.east,
      y: s.y + frame.north,
      topX: s.topX + frame.east,
      topY: s.topY + frame.north,
      momentum: s.momentum * getAdvanced().tornadoStrength,
    }));
    const taken = new Set<Swirl>();
    for (const s of this.vortices) {
      s.feed = null;
      s.led = false;
      if (s.stage === "dying") continue;
      let best: Swirl | null = null;
      let bestD = 3000 + Math.max(grid.dx, grid.dy);
      for (const c of swirls) {
        if (c.spin !== s.spin || taken.has(c)) continue;
        const to = this.gap(s, c);
        const d = Math.hypot(to.x, to.y);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (!best) continue;
      taken.add(best);
      if (canFeed(best, 0.6)) s.feed = best;
      s.led = true;
      const to = this.gap(s, best);
      const x = s.x + to.x;
      const y = s.y + to.y;
      follow(s, { ...best, x, y, topX: x + best.topX - best.x, topY: y + best.topY - best.y }, dt);
      if (frame.wrap) this.bringRound(s);
    }
    const ripe: Spot[] = [];
    for (const c of swirls) {
      if (this.vortices.length >= MAX_VORTICES) break;
      if (taken.has(c)) continue;
      // The spot has to last. A short lapse sets it back, and only a long one ends it.
      const away = (o: Spot): number => {
        const to = this.gap(o, c);
        return Math.hypot(to.x, to.y);
      };
      const old = this.ripe
        .filter((o) => o.spin === c.spin && away(o) < GENESIS_REACH)
        .sort((a, b) => away(a) - away(b))[0];
      const ready = canFeed(c, 1);
      const held = old ? old.time + (ready ? Math.min(60, dt) : -2 * dt) : 0;
      if (!ready && held <= 0) continue;
      if (held < GENESIS_TIME || !ready) {
        ripe.push({ x: c.x, y: c.y, u: 0, v: 0, spin: c.spin, time: Math.min(held, GENESIS_TIME) });
        continue;
      }
      if (this.spent.some((o) => away(o) < RECOVERY_REACH)) continue;
      // A storm that has just choked one off needs a fresh swirl away from its cold air.
      if (
        this.vortices.some((s) => {
          const to = this.gap(s, c);
          return Math.hypot(to.x, to.y) < 4000;
        })
      ) continue;
      this.vortices.push(this.make(c));
    }
    this.ripe = ripe;
    this.hang(clouds, frame, dt);
  }

  /** Hold every vortex to the cloud over it. Without cloud it starts to die. */
  private hang(clouds: RoofMap, frame: MapFrame, dt: number): void {
    for (const s of this.vortices) {
      const x = s.topX - frame.east;
      const y = s.topY - frame.north;
      // A finer grid inside the map says nothing about storms outside it.
      if (!clouds.wrap && (x < 0 || y < 0 || x > clouds.nx * clouds.dx || y > clouds.ny * clouds.dy)) continue;
      const roof = cloudRoof(clouds, x, y, ROOF_REACH, HOLD_ON);
      if (!roof) {
        s.bare += dt;
        if (s.bare > BARE_TIME) s.stage = "dying";
        continue;
      }
      s.bare = 0;
      if (s.feed) continue;
      // With no swirl to lead it, it learns the speed of the storm from its cloud.
      if (!s.led) steer(s, roof.x - x, roof.y - y, dt, CLOUD_STEER);
      const ease = 1 - Math.exp(-dt / 40);
      s.topX += ease * (roof.x - x);
      s.topY += ease * (roof.y - y);
      s.base += ease * (roof.base - s.base);
      if (s.stage === "dying") continue;
      // The updraft over a strong tornado holds it more upright.
      const lean = LEAN * (1 - 0.5 * Math.min(1, s.wind / 60));
      const foot = footUnder({ x: s.topX, y: s.topY, base: s.base }, s.x, s.y, lean);
      s.pullX = foot.x - s.x;
      s.pullY = foot.y - s.y;
      s.pullTime = FOOT_STEER;
    }
  }

  private make(c: Swirl): Vortex {
    return {
      id: this.nextId++,
      x: c.x,
      y: c.y,
      topX: c.topX,
      topY: c.topY,
      base: c.base,
      u: c.meanU,
      v: c.meanV,
      wind: 0,
      peakWind: 0,
      core: START_CORE,
      width: 0,
      spin: c.spin,
      stage: "forming",
      onGround: false,
      age: 0,
      rain: 0,
      momentum: c.momentum * GROUND_LOSS * 0.6,
      feed: c,
      led: true,
      starved: 0,
      bare: 0,
      driftU: c.sfcU,
      driftV: c.sfcV,
      pullX: 0,
      pullY: 0,
      pullTime: STEER,
      forced: 0,
      forcedWind: 0,
    };
  }

  /**
   * Put a 15 minute tornado under the strongest updraft that has low cloud, whatever
   * the weather. Returns false when the map has no low cloud for it to hang from.
   * It turns the way that storm turns, or as `usual` when the storm does not
   * rotate, unless `spin` says otherwise.
   */
  force(
    grid: Grid3D,
    f: SimFields,
    wind: number,
    frame: MapFrame = STILL,
    usual: 1 | -1 = 1,
    spin?: 1 | -1,
    /** Only look this close to a chosen place (metres on this grid). */
    near?: { x: number; y: number; reach: number },
  ): boolean {
    if (!getToggles().enableTornadoes) return false;
    const { nx, ny, nz, dx, dy, lv } = grid;
    const clouds = lowClouds(grid, f);
    const k3 = Math.min(nz - 1, Math.round(lv.faceOf(3000)));
    let i = nx >> 1;
    let j = ny >> 1;
    let best = 0;
    for (let b = 3; b < ny - 3; b++) {
      for (let a = 3; a < nx - 3; a++) {
        // A storm about to blow off the map would take the tornado with it.
        const u = grid.uCenter(f.u, a, b, k3);
        const v = grid.vCenter(f.v, a, b, k3);
        const roomX = (u > 0 ? nx - a : a) * dx - 600 * Math.abs(u);
        const roomY = (v > 0 ? ny - b : b) * dy - 600 * Math.abs(v);
        const stays = frame.wrap || Math.min(roomX, roomY) > 0;
        if (near && Math.hypot((a + 0.5) * dx - near.x, (b + 0.5) * dy - near.y) > near.reach) continue;
        const w = Math.max(0.1, f.w[grid.wIdx(a, b, k3)]) * (stays ? 1 : 0.2);
        if (w > best && cloudRoof(clouds, (a + 0.5) * dx, (b + 0.5) * dy, ROOF_REACH / 2)) {
          best = w;
          i = a;
          j = b;
        }
      }
    }
    const roof = best > 0 ? cloudRoof(clouds, (i + 0.5) * dx, (j + 0.5) * dy) : null;
    if (!roof) return false;
    const kg = columnBaseK(nx, i, j);
    const k6 = Math.min(nz - 1, kg + Math.round(lv.span(kg, 6000)));
    let meanU = 0;
    let meanV = 0;
    for (let k = kg; k <= k6; k++) {
      const share = lv.h[k] / (lv.zf[k6 + 1] - lv.zf[kg]);
      meanU += grid.uCenter(f.u, i, j, k) * share;
      meanV += grid.vCenter(f.v, i, j, k) * share;
    }
    // A little off to the side, as if the inflow held its foot back.
    const foot = footUnder(roof, roof.x - 250, roof.y - 150);
    const s = this.make({
      x: foot.x + frame.east,
      y: foot.y + frame.north,
      spin: spin ?? stormSpin(grid, f, i, j) ?? usual,
      momentum: 0,
      radius: 2000,
      inflow: 0,
      lift: 0,
      storm: 0,
      base: roof.base,
      topX: roof.x + frame.east,
      topY: roof.y + frame.north,
      meanU,
      meanV,
      sfcU: grid.uCenter(f.u, i, j, kg),
      sfcV: grid.vCenter(f.v, i, j, kg),
      helicity: 0,
      cold: 0,
    });
    s.feed = null;
    s.led = false;
    s.core = 400;
    s.forced = 900;
    s.forcedWind = wind;
    this.enter(frame);
    this.extentX = Math.max(this.extentX === Infinity ? 0 : this.extentX, frame.east + grid.xExtent);
    this.extentY = Math.max(this.extentY === Infinity ? 0 : this.extentY, frame.north + grid.yExtent);
    if (this.vortices.length >= MAX_VORTICES) this.vortices.shift();
    this.vortices.push(s);
    return true;
  }

  /** Carry every vortex forward to a storm time. */
  advance(time: number): void {
    // The clock only runs backwards when the storm was started again.
    if (time < this.time - 1) this.clear(time);
    if (!getToggles().enableTornadoes) this.stop();
    let left = Math.min(600, time - this.time);
    this.time = time;
    while (left > 1e-6) {
      const h = Math.min(5, left);
      left -= h;
      for (const s of this.spent) {
        s.x += s.u * h;
        s.y += s.v * h;
        s.time -= h;
      }
      for (const s of this.vortices) {
        this.stepVortex(s, h, time - left);
        if (this.frame.wrap) this.bringRound(s);
      }
    }
    this.spent = this.spent.filter((s) => s.time > 0);
    this.vortices = this.vortices.filter((s) => {
      if (s.x < 0 || s.y < 0 || s.x > this.extentX || s.y > this.extentY) return false;
      if (s.stage === "dying") {
        if (s.wind > 12 && s.core > 14) return true;
        // One the user asked for says nothing about the storm.
        if (s.peakWind > 0 && !s.forcedWind) {
          this.spent.push({ x: s.topX, y: s.topY, u: s.u, v: s.v, spin: s.spin, time: RECOVERY });
        }
        return false;
      }
      return s.onGround || s.starved < 240;
    });
  }

  /** Bring a vortex that left one side of a wrapped map in through the other. */
  private bringRound(s: Vortex): void {
    if (this.extentX === Infinity || this.extentY === Infinity) return;
    const x = -this.extentX * Math.floor(s.x / this.extentX);
    const y = -this.extentY * Math.floor(s.y / this.extentY);
    if (x === 0 && y === 0) return;
    s.x += x;
    s.topX += x;
    s.y += y;
    s.topY += y;
    // Its path carries on from the other side, not in a line across the map.
    if (!s.onGround) return;
    const old = this.tracks.filter((r) => r.id === s.id).pop();
    if (old) old.onGround = false;
    this.startTrack(s);
  }

  private startTrack(s: Vortex): void {
    this.tracks.push({
      id: s.id, spin: s.spin, peakWind: 0, maxWidth: 0, length: 0, onGround: true, points: [],
    });
    if (this.tracks.length > MAX_TRACKS) this.tracks.shift();
  }

  private stepVortex(s: Vortex, h: number, t: number): void {
    const c = s.feed;
    if (s.stage === "dying") {
      s.momentum *= Math.exp(-h / 180);
      s.core *= Math.exp(-h / 360);
    } else if (s.forced > 0) {
      s.forced -= h;
      const core = 50 + 2.2 * Math.max(0, s.forcedWind - 25);
      s.core += (core - s.core) * (1 - Math.exp(-h / 60));
      s.momentum += (s.forcedWind * core - s.momentum) * (1 - Math.exp(-h / 90));
      if (s.forced <= 0) s.stage = "dying";
    } else if (c) {
      s.starved = 0;
      const supply = Math.min(900, Math.max(240, c.radius / Math.max(0.5, c.inflow)));
      s.momentum += (c.momentum * GROUND_LOSS - s.momentum) * (1 - Math.exp(-h / supply));
      const stretch = Math.min(0.02, Math.max(0.002, c.lift / 1000));
      const ceiling = Math.min(110, Math.max(45, 1.7 * c.storm));
      const core = Math.max(2 * Math.sqrt(MIXING / stretch), s.momentum / ceiling);
      s.core += (core - s.core) * (1 - Math.exp((-stretch / 2) * h));
    } else {
      s.starved += h;
      if (s.starved > (s.onGround ? 90 : 240)) s.stage = "dying";
    }

    s.topX += s.u * h;
    s.topY += s.v * h;
    const pull = 1 - Math.exp(-h / s.pullTime);
    s.x += s.u * h + s.pullX * pull;
    s.y += s.v * h + s.pullY * pull;
    s.pullX *= 1 - pull;
    s.pullY *= 1 - pull;
    // While it dies the foot is swept off in the outflow and the top stays with the storm.
    if (s.stage === "dying" && Math.hypot(s.topX - s.x, s.topY - s.y) < 1.4 * s.base) {
      s.x += (s.driftU - s.u) * 0.4 * h;
      s.y += (s.driftV - s.v) * 0.4 * h;
    }

    s.wind = s.momentum / Math.max(1, s.core);
    // Lifting off needs a clear drop below the wind that put it down.
    if (!s.onGround && s.stage !== "dying" && s.wind >= DAMAGING_WIND) {
      s.onGround = true;
      s.stage = "mature";
      this.startTrack(s);
    } else if (s.onGround && s.wind < 0.75 * DAMAGING_WIND) {
      s.onGround = false;
      s.stage = "dying";
      this.mark(s, t, true);
    }
    s.width = s.onGround ? 2 * s.core * swathFactor(s.wind) : 0;
    if (!s.onGround) return;
    s.age += h;
    s.peakWind = Math.max(s.peakWind, s.wind);
    this.mark(s, t, false);
  }

  /** Add to the path a vortex leaves on the ground. `end` closes it. */
  private mark(s: Vortex, t: number, end: boolean): void {
    const track = this.tracks.filter((r) => r.id === s.id).pop();
    if (!track) return;
    track.peakWind = Math.max(track.peakWind, s.wind);
    track.maxWidth = Math.max(track.maxWidth, s.width);
    const last = track.points[track.points.length - 1];
    if (last && !end && t - last.t < TRACK_STEP) return;
    const p = {
      t,
      x: s.x + this.frame.groundEast,
      y: s.y + this.frame.groundNorth,
      wind: s.wind,
      width: end ? 0 : s.width,
    };
    if (last) track.length += Math.hypot(p.x - last.x, p.y - last.y);
    track.points.push(p);
  }

  report(): TornadoReport {
    return {
      active: this.vortices
        .filter((s) => s.wind >= FUNNEL_WIND)
        .map((s) => ({
          id: s.id,
          x: s.x,
          y: s.y,
          topX: s.topX,
          topY: s.topY,
          base: s.base,
          u: s.u,
          v: s.v,
          wind: s.wind,
          peakWind: s.peakWind,
          core: s.core,
          width: s.width,
          spin: s.spin,
          stage: s.stage,
          onGround: s.onGround,
          age: s.age,
          rain: s.rain,
        })),
      tracks: this.tracks.map((r) => ({
        ...r,
        onGround: this.vortices.some((s) => s.id === r.id && s.onGround),
      })),
    };
  }
}

/** Which way the updraft over a column turns, or null when it hardly does. */
function stormSpin(g: Grid3D, f: SimFields, i: number, j: number): 1 | -1 | null {
  const uh = updraftHelicity(g, f);
  const near = Math.max(1, Math.round(3000 / Math.max(g.dx, g.dy)));
  let best = 0;
  for (let b = Math.max(0, j - near); b <= Math.min(g.ny - 1, j + near); b++) {
    for (let a = Math.max(0, i - near); a <= Math.min(g.nx - 1, i + near); a++) {
      const h = uh[a + g.nx * b];
      if (Math.abs(h) > Math.abs(best)) best = h;
    }
  }
  return Math.abs(best) < 30 ? null : best > 0 ? 1 : -1;
}

/** Pick up the speed of what a vortex follows, from how far off that is. */
function steer(s: Vortex, ex: number, ey: number, dt: number, time: number): void {
  // Damped so that it settles on the storm's motion without swinging past it.
  const learn = Math.min(0.25, dt / (4 * time)) / time;
  s.u += learn * ex;
  s.v += learn * ey;
  const speed = Math.hypot(s.u, s.v);
  if (speed > 35) {
    s.u *= 35 / speed;
    s.v *= 35 / speed;
  }
}

/** Pull a vortex toward the swirl that feeds it. */
function follow(s: Vortex, c: Swirl, dt: number): void {
  s.pullX = c.x - s.x;
  s.pullY = c.y - s.y;
  s.pullTime = STEER;
  steer(s, s.pullX, s.pullY, dt, STEER);
  if (c.base <= MAX_BASE) {
    s.topX += 0.3 * (c.topX - s.topX);
    s.topY += 0.3 * (c.topY - s.topY);
    s.base += 0.25 * (c.base - s.base);
  }
  s.driftU = c.sfcU;
  s.driftV = c.sfcV;
}

/** Whether a swirl can start (`share` 1) or keep up (less) a tornado. */
function canFeed(s: Swirl, share: number): boolean {
  return (
    s.momentum >= GENESIS_SPIN * share &&
    s.helicity >= ROTATING_UPDRAFT * share &&
    s.inflow > (share < 1 ? -0.3 : 0.3) &&
    s.lift >= GENESIS_LIFT * share &&
    s.base <= (share < 1 ? MAX_BASE : GENESIS_BASE) &&
    s.cold >= MAX_COLD - (share < 1 ? 1.5 : 0)
  );
}
