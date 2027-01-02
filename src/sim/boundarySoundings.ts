/**
 * Per-edge soundings that feed lateral inflow.
 *
 * The domain interior keeps the sounding the run was started with.
 * Updating an edge sounding changes only the air that later flows in
 * through that edge. With the synoptic-model feed on, each point on an
 * edge builds its sounding from that background plus the live pattern
 * (fronts, pressure centers, marine layer, jetstream). An edge nobody has
 * edited does the same, so the air entering matches the air already inside.
 *
 * New weather does not arrive as a wall. When the soundings of a running
 * simulation change, the air at the edges goes over to them little by little
 * (`changeTime`), at some places sooner than at others, and the surroundings
 * that the whole map is measured against follow (`followEdges`).
 * The moist and dry patches of unevenAir.ts come in with the air.
 */

import {
  SoundingLevel,
  TFromTheta,
  humidityLimit,
  interpolateProfile,
  mixingRatio,
  qsat,
  soundingVapour,
  thetaFromT,
} from "./thermo";
import {
  getActiveSynoptic,
  patternColumn,
  patternStep,
  PatternSampler,
  setPatternFrame,
  type PatternColumn,
} from "./synoptic";
import { cloudFits, hasLargeScale, iceShare, largeScaleAir, largeScaleVersion, snowShare } from "./largeScale";
import { Levels } from "./levels";
import type { Grid3D } from "./Grid3D";
import { ensureBalancedWind, type SimFields } from "./InitFromSounding";
import { moveUnevenAir, unevenAt, unevenShare, unevenStrength, unevenVapour, type Uneven } from "./unevenAir";

export const DOMAIN_EDGES = ["west", "east", "south", "north"] as const;
export type DomainEdge = (typeof DOMAIN_EDGES)[number];

export interface BoundarySoundingSetup {
  /** When true, inflow follows the drawn fronts, highs and lows. */
  synopticModel: boolean;
  west: SoundingLevel[];
  east: SoundingLevel[];
  south: SoundingLevel[];
  north: SoundingLevel[];
}

export interface BoundaryState {
  theta: number;
  qv: number;
  u: number;
  v: number;
  /** Cloud water, rain, cloud ice and snow that drift in with the air, kg/kg. */
  qc: number;
  qr: number;
  qi: number;
  qs: number;
}

interface EdgeProfile {
  theta: Float32Array;
  qv: Float32Array;
  u: Float32Array;
  v: Float32Array;
  p: Float32Array;
}

function cloneLevels(levels: SoundingLevel[]): SoundingLevel[] {
  return levels.map((l) => ({ ...l }));
}

function emptyProfile(nz: number): EdgeProfile {
  return {
    theta: new Float32Array(nz),
    qv: new Float32Array(nz),
    u: new Float32Array(nz),
    v: new Float32Array(nz),
    p: new Float32Array(nz),
  };
}

/** Same column the domain initializer builds from a sounding. */
export function profileFromSounding(
  sounding: SoundingLevel[],
  lv: Levels,
): EdgeProfile {
  const { nz } = lv;
  const profile = emptyProfile(nz);
  for (let k = 0; k < nz; k++) {
    const z = lv.zc[k];
    const lvl = interpolateProfile(sounding, z);
    profile.theta[k] = thetaFromT(lvl.T, lvl.p);
    profile.qv[k] = soundingVapour(lvl);
    profile.u[k] = lvl.u;
    profile.v[k] = lvl.v;
    profile.p[k] = lvl.p;
  }
  return profile;
}

export function defaultBoundarySoundings(
  sounding: SoundingLevel[],
): BoundarySoundingSetup {
  const copy = cloneLevels(sounding);
  return {
    synopticModel: false,
    west: cloneLevels(copy),
    east: cloneLevels(copy),
    south: cloneLevels(copy),
    north: cloneLevels(copy),
  };
}

export function cloneBoundarySoundings(
  setup: BoundarySoundingSetup,
): BoundarySoundingSetup {
  return {
    synopticModel: !!setup.synopticModel,
    west: cloneLevels(setup.west),
    east: cloneLevels(setup.east),
    south: cloneLevels(setup.south),
    north: cloneLevels(setup.north),
  };
}

export function isDomainEdge(value: string): value is DomainEdge {
  return (DOMAIN_EDGES as readonly string[]).includes(value);
}

function edgeCoord(edge: DomainEdge, along: number): { xn: number; yn: number } {
  const a = Math.max(0, Math.min(1, along));
  if (edge === "west") return { xn: 0, yn: a };
  if (edge === "east") return { xn: 1, yn: a };
  if (edge === "south") return { xn: a, yn: 0 };
  return { xn: a, yn: 1 };
}

/** True when lateral inflow follows the drawn fronts, highs and lows. */
export function boundaryUsesSynopticModel(): boolean {
  return active.synopticModel;
}

/** Columns along each edge that track how the incoming air has changed. */
export const EDGE_COLUMNS = 8;

/** Change since the start at (column, level): index i + EDGE_COLUMNS * k. */
export interface EdgeEvolution {
  theta: Float32Array;
  qv: Float32Array;
  u: Float32Array;
  v: Float32Array;
}

const TABLE = 256;
/** Values in the table for each point: those of BoundaryState, in its order. */
const PER = 8;

/** Storm time between two looks at how the incoming air has changed, s. */
const EVERY = 60;
/** The last places change this much later than the first, as a share of the time the change takes. */
const LATE = 0.6;

/** The air at the edges before the last change of their soundings. */
interface EarlierAir {
  /** As `table`: what came in at every point of the edge when the change began. */
  table: Partial<Record<DomainEdge, Float32Array>>;
  /** Storm time since then, and until the change is complete, s. */
  since: number;
  time: number;
}

class ActiveBoundaries {
  synopticModel = false;
  /** Sides of the map, m. */
  width = 0;
  height = 0;
  earlier: EarlierAir | null = null;
  clock = 0;
  /** Change of the surroundings since the start: θ, vapour, u, v for each level. */
  surroundings: Float64Array | null = null;
  /** Sounding the run started with. */
  initial: SoundingLevel[] = [];
  /** Edges that still carry that sounding. */
  untouched: Record<DomainEdge, boolean> = { west: true, east: true, south: true, north: true };
  evolution: Partial<Record<DomainEdge, EdgeEvolution>> = {};
  /** Pattern values along each edge, filled on demand. */
  table: Partial<Record<DomainEdge, Float32Array>> = {};
  tableFor: unknown = null;
  sampler: PatternSampler | null = null;
  tableStep = -1;
  tableModel = -1;
  nz = 0;
  lv = new Levels(1, 1);
  frameU = 0;
  frameV = 0;
  levels: Record<DomainEdge, SoundingLevel[]> = {
    west: [],
    east: [],
    south: [],
    north: [],
  };
  /** Highest relative humidity (0..1 and above) let in at each level. */
  humidity: Float64Array = new Float64Array(0);
  profiles: Record<DomainEdge, EdgeProfile> = {
    west: emptyProfile(0),
    east: emptyProfile(0),
    south: emptyProfile(0),
    north: emptyProfile(0),
  };
}

let active = new ActiveBoundaries();

export function setActiveBoundarySoundings(
  setup: BoundarySoundingSetup | undefined,
  lv: Levels,
  fallback: SoundingLevel[],
  /** Given when a running simulation gets new edge soundings. */
  upstream?: { restart(edge: DomainEdge): void } | null,
): void {
  const { nz } = lv;
  const src = setup ?? defaultBoundarySoundings(fallback);
  const next = new ActiveBoundaries();
  next.synopticModel = !!src.synopticModel;
  next.nz = nz;
  next.lv = lv;
  next.frameU = active.frameU;
  next.frameV = active.frameV;
  next.initial = upstream ? active.initial : cloneLevels(fallback);
  if (upstream) {
    next.width = active.width;
    next.height = active.height;
    next.clock = active.clock;
    next.surroundings = active.surroundings;
  }
  const old = active;
  const started = JSON.stringify(next.initial);
  const changed: DomainEdge[] = [];
  for (const edge of DOMAIN_EDGES) {
    const levels = src[edge]?.length ? src[edge] : fallback;
    const text = JSON.stringify(levels);
    next.untouched[edge] = text === started;
    if (upstream && text === JSON.stringify(old.levels[edge])) {
      next.evolution[edge] = old.evolution[edge];
    } else {
      changed.push(edge);
    }
    next.levels[edge] = cloneLevels(levels);
    next.profiles[edge] = profileFromSounding(levels, lv);
  }
  if (upstream && (changed.length || next.synopticModel !== old.synopticModel)) {
    const table: EarlierAir["table"] = {};
    for (const edge of DOMAIN_EDGES) {
      const t = (table[edge] = new Float32Array(PER * (TABLE + 1) * nz));
      for (let n = 0; n <= TABLE; n++) fillEdgeColumn(t, edge, n, false);
    }
    next.earlier = { table, since: 0, time: changeTime(next.width, next.height) };
    next.surroundings ??= new Float64Array(4 * nz);
  }
  // One new sounding for the whole map is the air that the drawn pattern lies in from now on.
  const first = JSON.stringify(next.levels.west);
  if (DOMAIN_EDGES.every((edge) => JSON.stringify(next.levels[edge]) === first)) {
    for (const edge of DOMAIN_EDGES) next.untouched[edge] = true;
  }
  next.humidity = new Float64Array(nz);
  for (const edge of DOMAIN_EDGES) {
    const { theta, qv, p } = next.profiles[edge];
    for (let k = 0; k < nz; k++) next.humidity[k] = Math.max(next.humidity[k], humidityLimit(theta[k], qv[k], p[k]));
  }
  if (next.earlier) for (let k = 0; k < nz; k++) next.humidity[k] = Math.max(next.humidity[k], old.humidity[k]);
  active = next;
  if (upstream) for (const edge of changed) upstream.restart(edge);
}

/** Tell the edges how large the map is. Call it when a run starts. */
export function setBoundaryMap(grid: Grid3D): void {
  active.width = grid.xExtent;
  active.height = grid.yExtent;
}

/**
 * Time in which the air at one place on an edge goes over to a new sounding, s: about half an hour on the
 * smallest maps. With wind of 10 m/s the change is then spread over some 20 km or more, as
 * between air masses without a front, and it is no steeper on larger maps.
 */
export function changeTime(width: number, height: number): number {
  return Math.min(4 * 3600, Math.max(1800, Math.min(width, height) / 25));
}

/** How far the change to a new sounding has come at a place on the edge, 0..1. */
function changed(xn: number, yn: number): number {
  const e = active.earlier;
  if (!e) return 1;
  // Waves of different length along the rim, so one place is ahead and the next one behind.
  const a = Math.sin(5.1 * xn + 2.3 * yn + 0.7) + Math.sin(11.7 * yn - 7.9 * xn + 2.1) + 0.7 * Math.sin(19.3 * (xn + yn) + 4.4);
  const late = LATE * e.time * (0.5 + a / 5.4);
  const t = Math.min(1, Math.max(0, (e.since - late) / e.time));
  return t * t * (3 - 2 * t);
}

/** Mean wind over the map of the air near the ground that is coming in, m/s. */
function lowWind(): { u: number; v: number } {
  const { nz, lv } = active;
  let u = 0;
  let v = 0;
  let n = 0;
  for (const edge of DOMAIN_EDGES) {
    for (const along of [0.25, 0.75]) {
      for (let k = 0; k < nz && (k === 0 || lv.zc[k] < 1500); k++) {
        const s = readEdge(edge, along, k);
        u += s.u;
        v += s.v;
        n++;
      }
    }
  }
  return { u: u / n, v: v / n };
}

/**
 * Let the air outside move on by dt seconds: the patches in it travel, and a change of soundings
 * goes on. True when the air at the edges is different now.
 */
export function advanceBoundaries(dt: number): boolean {
  const a = active;
  if (!a.nz || (!a.earlier && unevenStrength() <= 0)) return false;
  a.clock += dt;
  if (a.clock < EVERY - 1e-3) return false;
  const wind = lowWind();
  moveUnevenAir(wind.u, wind.v, a.clock);
  if (a.earlier) {
    a.earlier.since += a.clock;
    if (a.earlier.since > (1 + LATE) * a.earlier.time) a.earlier = null;
  }
  a.clock = 0;
  a.table = {};
  return true;
}

/**
 * The surroundings of the whole map follow the soundings at its edges: the air that buoyancy is
 * measured against, that the top of the map is held at, and the wind that is in balance. Otherwise
 * all of these would pull a run back to a sounding that has long been replaced. They follow at the
 * pace at which the new air spreads over the map. `dt`: storm time since the last call.
 * True when the fields of the surroundings have changed.
 */
export function followEdges(f: SimFields, dt: number): boolean {
  const { surroundings: now, nz } = active;
  if (!now || dt <= 0) return false;
  const start = profileFromSounding(active.initial, active.lv);
  const part = 1 - Math.exp(-dt / changeTime(active.width, active.height));
  const inward = { west: [1, 0], east: [-1, 0], south: [0, 1], north: [0, -1] } as const;
  const step = new Float64Array(4 * nz);
  let most = 0;
  for (let k = 0; k < nz; k++) {
    // Most of the new air comes from the sides that the wind blows from.
    let weight = 0;
    const aim = [0, 0, 0, 0];
    for (const edge of DOMAIN_EDGES) {
      const p = active.profiles[edge];
      const [x, y] = inward[edge];
      const w = 0.5 + Math.max(0, x * (p.u[k] + active.frameU) + y * (p.v[k] + active.frameV));
      weight += w;
      aim[0] += w * (p.theta[k] - start.theta[k]);
      aim[1] += w * (p.qv[k] - start.qv[k]);
      aim[2] += w * (p.u[k] - start.u[k]);
      aim[3] += w * (p.v[k] - start.v[k]);
    }
    for (let s = 0; s < 4; s++) {
      const d = (aim[s] / weight - now[4 * k + s]) * part;
      step[4 * k + s] = d;
      most = Math.max(most, Math.abs(d) * (s === 1 ? 1000 : 1));
    }
  }
  if (most < 1e-3) return false;
  ensureBalancedWind(f);
  const perU = f.uBal!.length / nz;
  const perV = f.vBal!.length / nz;
  for (let k = 0; k < nz; k++) {
    const [theta, qv, u, v] = step.subarray(4 * k, 4 * k + 4);
    f.theta0[k] += theta;
    f.qv0[k] = Math.max(1e-7, f.qv0[k] + qv);
    f.u0[k] += u;
    f.v0[k] += v;
    for (let c = k * perU; c < (k + 1) * perU; c++) f.uBal![c] += u;
    for (let c = k * perV; c < (k + 1) * perV; c++) f.vBal![c] += v;
  }
  for (let i = 0; i < now.length; i++) now[i] += step[i];
  return true;
}

export function edgeProfile(edge: DomainEdge): EdgeProfile {
  return active.profiles[edge];
}

/** Highest relative humidity (0..1 and above) that air blowing in at level k may have. */
export function inflowHumidity(k: number): number {
  return active.humidity[k] ?? 0.98;
}

/**
 * Relative humidity above which vapour is cut off. It only guards against runaway
 * values, so it lies above the moistest air that the soundings put into the run.
 */
export function vapourCeiling(f: { theta0: Float32Array; qv0: Float32Array; p0: Float32Array }): number {
  let most = 1;
  for (let k = 0; k < f.qv0.length; k++) most = Math.max(most, humidityLimit(f.theta0[k], f.qv0[k], f.p0[k]));
  for (const h of active.humidity) most = Math.max(most, h);
  return 1.05 * most;
}

export function setBoundaryEvolution(edge: DomainEdge, change: EdgeEvolution | null): void {
  if (change) active.evolution[edge] = change;
  else delete active.evolution[edge];
  active.table = {};
}

/** Galilean frame shift applied to inflow winds while follow-storm is on. */
export function setBoundaryFrameShift(du: number, dv: number): void {
  active.frameU = du;
  active.frameV = dv;
  setPatternFrame(-du, -dv);
}

export function getActiveBoundarySoundings(): BoundarySoundingSetup {
  return {
    synopticModel: active.synopticModel,
    west: cloneLevels(active.levels.west),
    east: cloneLevels(active.levels.east),
    south: cloneLevels(active.levels.south),
    north: cloneLevels(active.levels.north),
  };
}

const patternScratch: { nz: number; column: PatternColumn } = { nz: 0, column: patternColumn(0) };

/** Cloud water, rain, ice and snow of the point being filled. */
const water = new Float32Array(4);

const patch: Uneven = { moist: 0, warm: 0, u: 0, v: 0 };

/** Sounding, pattern, and evolution over one table point, for every level. `uneven`: and the patches in the air. */
function fillEdgeColumn(t: Float32Array, edge: DomainEdge, n: number, uneven = true): void {
  const along = n / TABLE;
  const p = active.profiles[edge];
  const e = active.evolution[edge];
  const { nz, lv } = active;
  const follows = active.synopticModel || active.untouched[edge];
  if (patternScratch.nz !== nz) {
    patternScratch.nz = nz;
    patternScratch.column = patternColumn(nz);
  }
  const syn = patternScratch.column;
  const place = edgeCoord(edge, along);
  if (follows) {
    (active.sampler ??= new PatternSampler(getActiveSynoptic())).column(place.xn, place.yn, lv, syn);
  }
  const outer = hasLargeScale(nz);
  const x = along * (EDGE_COLUMNS - 1);
  const i = Math.min(EDGE_COLUMNS - 2, Math.floor(x));
  const w = x - i;
  const before = active.earlier?.table[edge];
  const part = before ? changed(place.xn, place.yn) : 1;
  const patches = uneven && active.width > 0 && unevenStrength() > 0;
  if (patches) unevenAt(place.xn * active.width, place.yn * active.height, patch);
  for (let k = 0; k < nz; k++) {
    const pressure = p.p[k] > 0 ? p.p[k] : 100000;
    const most = humidityLimit(p.theta[k], p.qv[k], pressure);
    let theta = p.theta[k];
    let qv = p.qv[k];
    let u = p.u[k];
    let v = p.v[k];
    water.fill(0);
    if (follows) {
      theta += syn.dTheta[k];
      const cap = qsat(TFromTheta(theta, pressure), pressure) * most;
      qv = Math.min(cap, Math.max(0, qv * syn.qScale[k]));
      u += syn.du[k];
      v += syn.dv[k];
    }
    if (e) {
      const o = i + EDGE_COLUMNS * k;
      theta += e.theta[o] * (1 - w) + e.theta[o + 1] * w;
      qv = Math.max(0, qv + e.qv[o] * (1 - w) + e.qv[o + 1] * w);
      u += e.u[o] * (1 - w) + e.u[o + 1] * w;
      v += e.v[o] * (1 - w) + e.v[o + 1] * w;
    }
    if (outer) {
      const m = largeScaleAir(place.xn, place.yn, k);
      theta += m.theta;
      const T = TFromTheta(theta, pressure);
      const qs = qsat(T, pressure);
      qv = Math.min(qs * most, Math.max(0, qv + m.qv));
      const fits = m.cloud + m.fall > 1e-7 ? cloudFits(qv / qs) : 0;
      if (fits > 0) {
        // Inside a cloud the air is saturated, or the cloud would be gone at the edge.
        qv += fits * Math.min(1, m.cloud / 5e-5) * Math.max(0, qs - qv);
        const ice = iceShare(T);
        const snow = snowShare(T);
        water[0] = fits * m.cloud * (1 - ice);
        water[1] = fits * m.fall * (1 - snow);
        water[2] = fits * m.cloud * ice;
        water[3] = fits * m.fall * snow;
      }
      u += m.u;
      v += m.v;
    }
    const at = PER * (n + (TABLE + 1) * k);
    if (before && part < 1) {
      theta = before[at] + (theta - before[at]) * part;
      qv = before[at + 1] + (qv - before[at + 1]) * part;
      u = before[at + 2] + (u - before[at + 2]) * part;
      v = before[at + 3] + (v - before[at + 3]) * part;
      for (let s = 0; s < 4; s++) water[s] = before[at + 4 + s] + (water[s] - before[at + 4 + s]) * part;
    }
    const share = patches ? unevenShare(lv.zc[k]) : 0;
    if (share > 0) {
      theta += patch.warm * share;
      qv = unevenVapour(qv, patch.moist * share, theta, pressure);
      u += patch.u * share;
      v += patch.v * share;
    }
    t[at] = theta;
    t[at + 1] = qv;
    t[at + 2] = u;
    t[at + 3] = v;
    t.set(water, at + 4);
  }
}

function readEdge(edge: DomainEdge, along: number, k: number): BoundaryState {
  const kk = Math.max(0, Math.min(active.nz - 1, k | 0));
  if (!active.profiles[edge].theta.length) return { theta: 300, qv: 0.01, u: 0, v: 0, qc: 0, qr: 0, qi: 0, qs: 0 };
  const pattern = getActiveSynoptic();
  if (
    active.tableFor !== pattern ||
    active.tableStep !== patternStep() ||
    active.tableModel !== largeScaleVersion()
  ) {
    active.tableModel = largeScaleVersion();
    active.table = {};
    active.sampler = null;
    active.tableStep = patternStep();
    active.tableFor = pattern;
  }
  const t = (active.table[edge] ??= new Float32Array(PER * (TABLE + 1) * active.nz).fill(NaN));
  const n = Math.round(Math.max(0, Math.min(1, along)) * TABLE);
  const o = PER * (n + (TABLE + 1) * kk);
  if (Number.isNaN(t[o])) fillEdgeColumn(t, edge, n);
  return {
    theta: t[o],
    qv: t[o + 1],
    u: t[o + 2] + active.frameU,
    v: t[o + 3] + active.frameV,
    qc: t[o + 4],
    qr: t[o + 5],
    qi: t[o + 6],
    qs: t[o + 7],
  };
}

const STATE = ["theta", "qv", "u", "v", "qc", "qr", "qi", "qs"] as const;

/** Everything entering at one point on an edge. */
export function edgeAir(edge: DomainEdge, along: number, k: number): BoundaryState {
  return readEdge(edge, along, k);
}

/**
 * Inflow state for a lateral cell.
 * Corners average every edge that is actually flowing in.
 */
export function sampleBoundaryInflow(
  i: number,
  j: number,
  nx: number,
  ny: number,
  k: number,
  uu: number,
  vv: number,
): BoundaryState | null {
  const edges: { edge: DomainEdge; along: number }[] = [];
  // Positive u/v carries air into the domain from the west/south edges.
  if (i === 0 && uu > 0) edges.push({ edge: "west", along: j / Math.max(1, ny - 1) });
  if (i === nx - 1 && uu < 0) {
    edges.push({ edge: "east", along: j / Math.max(1, ny - 1) });
  }
  if (j === 0 && vv > 0) edges.push({ edge: "south", along: i / Math.max(1, nx - 1) });
  if (j === ny - 1 && vv < 0) {
    edges.push({ edge: "north", along: i / Math.max(1, nx - 1) });
  }
  if (!edges.length) return null;

  const sum: BoundaryState = { theta: 0, qv: 0, u: 0, v: 0, qc: 0, qr: 0, qi: 0, qs: 0 };
  for (const item of edges) {
    const s = readEdge(item.edge, item.along, k);
    for (const key of STATE) sum[key] += s[key] / edges.length;
  }
  return sum;
}

/** Dirichlet winds on the outer normal faces, from the matching edge sounding. */
export function edgeFaceWind(
  edge: DomainEdge,
  along: number,
  k: number,
): { u: number; v: number } {
  const s = readEdge(edge, along, k);
  return { u: s.u, v: s.v };
}
