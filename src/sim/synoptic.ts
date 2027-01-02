import { cornerSea } from "./coast";
import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import type { Levels } from "./levels";
import { marineFractionAt, seaTempAt } from "./surface";
import { thetaFromT, TFromTheta, belowSaturation, exnerFromP, humidityLimit, qsat } from "./thermo";

import {
  BaseWind,
  evenOut,
  footAt,
  followAir,
  frontAir,
  frontMotion,
  frontShapes,
  makeFoot,
  readyFront,
  weightOfCold,
  FRONT_TOP,
  type DrawnFront,
  type FrontAir,
  type FrontFoot,
  type FrontSetting,
  type FrontShape,
  type GroundAir,
  type MapPoint,
} from "./fronts";
import { getAdvanced } from "./AdvancedSettings";

export { FRONT_COLORS, FRONT_KINDS, FRONT_LABELS } from "./fronts";
export type { DrawnFront, FrontKind, MapPoint } from "./fronts";

/**
 * Drawn fronts, pressure centers, sea air and the jet laid over the 1D sounding.
 * fronts.ts holds what a front is and how it moves.
 */

export interface PressureCenter {
  id: string;
  kind: "low" | "high";
  enabled: boolean;
  x: number;
  y: number;
  /** Strength magnitude in hPa. */
  hPa: number;
}

export interface SynopticSetup {
  fronts: DrawnFront[];
  centers: PressureCenter[];
  /** Southeast water and a shallow cool marine layer. */
  marine: boolean;
  /** Sign of the circulation around highs and lows. */
  latitudeDeg: number;
  /** Enable synoptic systems (highs/lows/fronts) to affect the simulation. */
  enabled?: boolean;
  /** Enable jetstream. */
  jetstream?: boolean;
  /** How far south the jetstream can reach, 0-1 normalized (higher = further south). */
  jetstreamSouth?: number;
  /** Let fronts advance the way their symbols point, and highs and lows drift east. */
  move?: boolean;
  /** Speed of a cold front and of the highs and lows in km/h. Other fronts are slower. */
  moveSpeed?: number;
  /** Continuously spawn fresh, non-repeating systems entering from the west. */
  autoGenerate?: boolean;
}

export interface SynopticSample {
  dTheta: number;
  qScale: number;
  du: number;
  dv: number;
}

function smoothstep(t: number): number {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

/** The pattern a new run starts with: cold front, dryline, outflow, marine layer. */
export function defaultSynoptic(): SynopticSetup {
  return {
    marine: true,
    latitudeDeg: 35,
    enabled: true,
    jetstream: false,
    jetstreamSouth: 0.5,
    move: true,
    moveSpeed: 35,
    fronts: [
      {
        id: "front-cold",
        kind: "cold",
        enabled: true,
        points: [
          { x: 0.02, y: 0.2 },
          { x: 0.42, y: 0.6 },
          { x: 0.84, y: 0.98 },
        ],
      },
      {
        id: "front-dry",
        kind: "dryline",
        enabled: true,
        points: [
          { x: 0.4, y: 0.02 },
          { x: 0.4, y: 0.28 },
          { x: 0.4, y: 0.52 },
        ],
      },
      // Outflow is storm-generated — do not seed a convergent ring at t=0.
    ],
    centers: [],
  };
}

/**
 * The pattern on a new map before anybody has touched it. The fronts are drawn but not in use: a front
 * brings in its own, drier air, so a run would soon no longer show the chosen sounding.
 */
export function startSynoptic(): SynopticSetup {
  return { ...defaultSynoptic(), enabled: false };
}

export function cloneSynoptic(setup: SynopticSetup): SynopticSetup {
  return {
    marine: setup.marine,
    latitudeDeg: setup.latitudeDeg,
    enabled: setup.enabled,
    jetstream: setup.jetstream,
    jetstreamSouth: setup.jetstreamSouth,
    move: setup.move,
    moveSpeed: setup.moveSpeed,
    autoGenerate: setup.autoGenerate,
    fronts: setup.fronts.map((f) => ({
      ...f,
      points: f.points.map((p) => ({ x: p.x, y: p.y })),
      ...(f.pull && { pull: [...f.pull] }),
    })),
    centers: setup.centers.map((c) => ({ ...c })),
  };
}

let active: SynopticSetup = defaultSynoptic();

export function setActiveSynoptic(setup: SynopticSetup | undefined): void {
  active = cloneSynoptic(setup ?? defaultSynoptic());
  for (const front of active.fronts) readyFront(front);
}

export function getActiveSynoptic(): SynopticSetup {
  return active;
}

/** Counter for uniquely-id'd generated systems. */
let genCounter = 0;

function rnd(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function rndInt(min: number, max: number): number {
  return Math.floor(rnd(min, max + 1));
}

/**
 * One random system: a low with the cold front that trails from it and the warm front ahead of it,
 * or a high. Lows turn the other way south of the equator, so there the picture is upside down.
 */
function buildSystem(
  sysId: number, cx: number, cy: number, south: boolean, isLow = Math.random() < 0.7,
): { fronts: DrawnFront[]; centers: PressureCenter[] } {
  const kind = isLow ? "low" : "high";
  const centers: PressureCenter[] = [
    { id: `gen-${sysId}-${kind}`, kind, enabled: true, x: cx, y: cy, hPa: isLow ? rndInt(5, 10) : rndInt(4, 8) },
  ];
  if (!isLow) return { fronts: [], centers };
  const pole = south ? -1 : 1;
  /** An arc out of the low that starts at `from` and ends at `to` (degrees north of east). */
  const arc = (length: number, from: number, to: number) => {
    const points: MapPoint[] = [{ x: cx, y: cy }];
    for (let i = 1; i <= 5; i++) {
      const a = ((from + ((to - from) * (i - 0.5)) / 5) * Math.PI) / 180;
      const last = points[i - 1];
      points.push({ x: last.x + (length / 5) * Math.cos(a), y: last.y + (length / 5) * Math.sin(a) * pole });
    }
    return points;
  };
  const turn = rnd(-10, 10);
  // The cold air is west of this line and the front moves east: drawn from the tail to the low
  // in the north, and from the low to the tail in the south.
  const cold = arc(rnd(0.35, 0.6), -80 + turn, -135 + turn);
  if (!south) cold.reverse();
  const fronts: DrawnFront[] = [{ id: `gen-${sysId}-cold`, kind: "cold", enabled: true, points: cold }];
  if (Math.random() < 0.7) {
    // The cold air is on the side of the pole, and the front moves that way.
    const warm = arc(rnd(0.25, 0.4), -5 + turn, -40 + turn);
    if (!south) warm.reverse();
    fronts.push({ id: `gen-${sysId}-warm`, kind: "warm", enabled: true, points: warm });
  }
  return { fronts, centers };
}

/**
 * Generate a fresh, non-repeating synoptic setup: several realistic systems
 * entering from the west, drifting east. Each call produces a unique pattern.
 */
export function generateSynopticSystems(opts?: { count?: number; latitudeDeg?: number }): SynopticSetup {
  const count = opts?.count ?? rndInt(1, 2);
  const latitudeDeg = opts?.latitudeDeg ?? 35;
  const fronts: DrawnFront[] = [];
  const centers: PressureCenter[] = [];
  for (let i = 0; i < count; i++) {
    // A low in view to begin with. The next system follows well behind it.
    const x = i ? 0.2 - 0.85 * i : rnd(0.25, 0.45);
    const sys = buildSystem(++genCounter, x, latitudeDeg < 0 ? rnd(0.25, 0.45) : rnd(0.55, 0.75), latitudeDeg < 0, i === 0 || undefined);
    fronts.push(...sys.fronts);
    centers.push(...sys.centers);
  }
  return {
    marine: Math.random() < 0.5,
    latitudeDeg,
    enabled: true,
    jetstream: Math.random() < 0.4,
    jetstreamSouth: rnd(0.3, 0.7),
    move: true,
    moveSpeed: rnd(25, 45),
    autoGenerate: true,
    fronts,
    centers,
  };
}

let patternShift = 0;
/** Time the pattern still has to move (s). It moves in steps of a part of a cell, see due(). */
let waiting = 0;

/** Speed of the map over the ground, m/s, when it moves with a storm. */
let mapSpeed = { u: 0, v: 0 };

/** Drawn systems travel over the ground, so a moving map leaves them behind or meets them. */
export function setPatternFrame(u: number, v: number): void {
  mapSpeed = { u, v };
}

/** Goes up by one each time the pattern has moved 1/128 of the map. */
export function patternStep(): number {
  return Math.floor(patternShift * 128);
}

/** Set speed of the systems (m/s). */
function setSpeed(setup: SynopticSetup): number {
  return setup.move ? Math.max(0, setup.moveSpeed ?? 35) / 3.6 : 0;
}

/** Sides of a map, when it is not the one that runs (m). */
export interface MapSize {
  width: number;
  height: number;
}

function settingOf(setup: SynopticSetup, size?: MapSize): FrontSetting {
  const low = baseWind.at(500);
  const centers = setup.centers.filter((c) => c.enabled);
  return {
    width: (size ?? mapScale).width,
    height: (size ?? mapScale).height,
    cell: size ? 0 : mapScale.cell,
    speed: setSpeed(setup),
    hemisphere: setup.latitudeDeg >= 0 ? 1 : -1,
    force: Math.max(0, getAdvanced().frontForce),
    lowU: low.u,
    lowV: low.v,
    lows: centers.filter((c) => c.kind === "low"),
    turning: centers.length
      ? (xn, yn) => {
        const w = backgroundWeights({ ...setup, marine: false, jetstream: false }, xn, yn, { ...NO_BACKGROUND });
        return { u: w.du1600, v: w.dv1600 };
      }
      : null,
  };
}

/** Generated systems take this long to fade in or out beyond the edge (s), less on small maps. */
const FADE = 3 * 3600;

function fadeTime(setup: SynopticSetup): number {
  return Math.min(FADE, (0.4 * mapScale.width) / Math.max(1, setSpeed(setup)));
}

/**
 * Move a pattern by dt seconds: each point of a front with its own speed, highs and lows to the east.
 * Gives how far it went, as a share of the map.
 */
function movePattern(setup: SynopticSetup, dt: number): number {
  const set = settingOf(setup);
  const sx = dt / set.width;
  const sy = dt / set.height;
  let far = Math.abs(mapSpeed.u * sx) + Math.abs(mapSpeed.v * sy);
  for (const front of setup.fronts) {
    if (!front.enabled || front.points.length < 2) continue;
    // Far beyond the map nothing changes any more.
    const gone = front.points.every((p) => p.x > 2.5 || p.x < -1.5 || p.y > 2.5 || p.y < -1.5);
    const motion = frontMotion(front, set);
    front.points.forEach((p, i) => {
      const u = (gone ? 0 : motion[i].u) - mapSpeed.u;
      const v = (gone ? 0 : motion[i].v) - mapSpeed.v;
      p.x += u * sx;
      p.y += v * sy;
      far = Math.max(far, Math.abs(u * sx) + Math.abs(v * sy));
    });
    evenOut(front, dt);
    if (front.weight !== undefined) {
      const step = dt / fadeTime(setup);
      front.weight = Math.max(0, Math.min(1, front.weight + (front.leaving ? -step : step)));
    }
  }
  for (const c of setup.centers) {
    if (!c.enabled) continue;
    c.x += (set.speed - mapSpeed.u) * sx;
    c.y -= mapSpeed.v * sy;
    far = Math.max(far, set.speed * sx);
  }
  return far;
}

/** How long the pattern may wait before its next move, so that it moves a fifth of a cell at a time. */
function due(setup: SynopticSetup): number {
  const fading = setup.fronts.some((f) => f.weight !== undefined && (f.leaving || f.weight < 1));
  const fastest = setSpeed(setup) + Math.hypot(mapSpeed.u, mapSpeed.v);
  if (!(fastest > 0)) return Infinity;
  return Math.min(fading ? 60 : Infinity, (0.2 * mapScale.cell) / fastest);
}

/** Systems that have crossed the map fade out, and new ones come up from the west. */
function renewSystems(setup: SynopticSetup): void {
  const systemOf = (id: string) => (id.startsWith("gen-") ? id.split("-").slice(0, 2).join("-") : "");
  const ids = new Set([...setup.fronts, ...setup.centers].map((s) => systemOf(s.id)).filter(Boolean));
  for (const id of ids) {
    const fronts = setup.fronts.filter((f) => systemOf(f.id) === id);
    const centers = setup.centers.filter((c) => systemOf(c.id) === id);
    const leaving = fronts.some((f) => f.leaving);
    const faded = leaving && fronts.every((f) => (f.weight ?? 0) < 0.02);
    const near = (p: MapPoint) => p.x > -0.12 && p.x < 1.12 && p.y > -0.12 && p.y < 1.12;
    const past = centers.every((c) => c.x > 1.3) && !fronts.some((f) => f.points.some(near));
    if (past && !leaving) {
      const south = setup.latitudeDeg < 0;
      const next = buildSystem(++genCounter, rnd(-0.6, -0.45), south ? rnd(0.25, 0.55) : rnd(0.45, 0.75), south);
      for (const f of next.fronts) {
        readyFront(f);
        f.weight = 0;
      }
      setup.fronts.push(...next.fronts);
      setup.centers.push(...next.centers);
      for (const f of fronts) {
        f.weight ??= 1;
        f.leaving = true;
      }
    }
    if (faded || (past && !fronts.length)) {
      setup.fronts = setup.fronts.filter((f) => systemOf(f.id) !== id);
      setup.centers = setup.centers.filter((c) => systemOf(c.id) !== id);
    }
  }
}

/**
 * Where advanceSynoptic() will put the pattern after dt seconds, without moving
 * it. Null when that cannot be known, because new systems are drawn at random.
 */
export function nextSynoptic(dt: number): SynopticSetup | null {
  if (active.autoGenerate) return null;
  const next = cloneSynoptic(active);
  if (active.enabled !== false && waiting + dt >= due(active)) movePattern(next, waiting + dt);
  return next;
}

/** Let the pattern travel for dt seconds. */
export function advanceSynoptic(dt: number): void {
  if (active.enabled === false) return;
  waiting += dt;
  const wait = due(active);
  if (waiting < wait) {
    if (wait === Infinity) waiting = 0;
    return;
  }
  patternShift += movePattern(active, waiting);
  waiting = 0;
  if (active.autoGenerate) renewSystems(active);
}

/** Seconds of simulated time between two looks at the air near the ground. */
export const LOOK_EVERY = 60;

/** Whether the running pattern has fronts that move, and so need to be found in the air. */
export function frontsToFollow(): boolean {
  return active.enabled !== false && setSpeed(active) > 0 && active.fronts.some((f) => f.enabled && f.points.length >= 2);
}

/** Steer the fronts to where the simulated air has its changes of temperature or moisture. */
export function followFronts(air: GroundAir, dt: number): void {
  if (frontsToFollow()) followAir(active.fronts, air, settingOf(active), dt);
}

/**
 * Horizontal-only coefficients of the synoptic background (pressure centers,
 * marine layer, jetstream). Computed once per map cell and combined with the
 * vertical profiles for every height, so the running simulation can afford
 * to re-check the pattern every step.
 */
export interface BackgroundWeights {
  /** × exp(-z/1400) — cooling under a low, warming under a high. */
  dTheta1400: number;
  /** × exp(-z/450) — the cool marine layer. */
  dTheta450: number;
  /** × exp(-z/450) — the marine layer pulling vapor back to saturation. */
  qPull450: number;
  /** × exp(-z/1600) — circulation around highs and lows. */
  du1600: number;
  dv1600: number;
  /** × exp(-z/450) — the marine layer flow. */
  du450: number;
  dv450: number;
  /** × exp(-((z-9000)/2500)^2) — the jetstream. */
  duJet: number;
  dvJet: number;
}

/** Size of the map, its longest cell side and its surface air, which the drawn pattern scales with. */
const mapScale = { width: 320000, height: 320000, cell: 0, rho: 1.2, theta: 0, exner: 1 };
/** Wind of the sounding, which fronts have to work against. */
const baseWind = new BaseWind();

/** Call before painting a pattern on a new grid or sounding (not for nests). */
export function setPatternScale(
  width: number,
  height: number,
  surfaceT: number,
  surfaceP: number,
  cell = 0,
): void {
  mapScale.cell = cell;
  mapScale.width = Math.max(1, width);
  mapScale.height = Math.max(1, height);
  mapScale.rho = surfaceP / (287.05 * surfaceT);
  mapScale.exner = surfaceT / thetaFromT(surfaceT, surfaceP);
  mapScale.theta = surfaceT / mapScale.exner;
}

/** The numbers the drawn pattern is scaled with, to tell when they change. */
export function patternScaleStamp(): number[] {
  const s = mapScale;
  const low = baseWind.at(500);
  return [s.width, s.height, s.cell, s.rho, s.theta, s.exner, low.u, low.v];
}

const OMEGA = 7.2921e-5;

/**
 * Gradient wind speed (m/s): pressure force, Coriolis and curvature in balance
 * on a circle of radius r. A high has a largest possible speed, f·r/2, so a
 * strong small high is weaker than its drawn pressure alone suggests.
 */
export function gradientWind(low: boolean, force: number, r: number, f: number): number {
  const half = 0.5 * f * r;
  return low
    ? Math.sqrt(half * half + r * force) - half
    : half - Math.sqrt(Math.max(0, half * half - r * force));
}

export function backgroundWeights(
  setup: SynopticSetup,
  xn: number,
  yn: number,
  out: BackgroundWeights,
): BackgroundWeights {
  const w = out;
  // One map point. Callers reuse `out`, so a leftover sum from the previous
  // cell would cool or warm the rest of the domain and, once that anomaly
  // is buoyant, spin up a grid-scale storm over the whole map.
  w.dTheta1400 = 0;
  w.dTheta450 = 0;
  w.qPull450 = 0;
  w.du1600 = 0;
  w.dv1600 = 0;
  w.du450 = 0;
  w.dv450 = 0;
  w.duJet = 0;
  w.dvJet = 0;
  if (setup.enabled === false) return w;

  const hemi = setup.latitudeDeg >= 0 ? 1 : -1;
  const sigma = 0.16;
  const fCor = Math.max(
    1e-6,
    2 * OMEGA * Math.abs(Math.sin((setup.latitudeDeg * Math.PI) / 180)),
  );
  for (const c of setup.centers) {
    if (!c.enabled) continue;
    const rx = xn - c.x;
    const ry = yn - c.y;
    const g = Math.exp(-(rx * rx + ry * ry) / (2 * sigma * sigma));
    const low = c.kind === "low";
    // Slope of the drawn pressure over the ground, as force per kg.
    const slope = ((low ? 1 : -1) * Math.abs(c.hPa) * 100 * g) / (sigma * sigma * mapScale.rho);
    const fx = (slope * rx) / mapScale.width;
    const fy = (slope * ry) / mapScale.height;
    const force = Math.hypot(fx, fy);
    if (force > 1e-9) {
      const radius = Math.hypot(rx * mapScale.width, ry * mapScale.height);
      const spd = Math.min(60, gradientWind(low, force, radius, fCor));
      // Along the isobars. Ground friction adds the drift toward low pressure.
      w.du1600 += (hemi * spd * -fy) / force;
      w.dv1600 += (hemi * spd * fx) / force;
    }
    w.dTheta1400 += (c.kind === "low" ? 1.6 : -1.6) * g;
  }

  const painted = marineFractionAt(xn, yn);
  const coast =
    painted !== null
      ? painted
      : setup.marine
        ? cornerSea(xn, yn)
        : 0;
  if (coast > 0) {
    const sea = painted !== null ? seaTempAt(xn, yn) : null;
    w.qPull450 += coast * 0.55;
    if (sea !== null && mapScale.theta > 0) {
      // Air over open sea settles close to the water temperature.
      const gap = (sea + 273.15) / mapScale.exner - mapScale.theta;
      w.dTheta450 += coast * Math.max(-8, Math.min(4, 0.8 * gap));
    } else {
      // The unpainted corner sea has no water temperature.
      w.dTheta450 += coast * -2.6;
      w.du450 += coast * -5;
      w.dv450 += coast * 5;
    }
  }

  if (setup.jetstream) {
    const jetSouth =
      setup.jetstreamSouth !== undefined
        ? Math.max(0, Math.min(1, setup.jetstreamSouth))
        : 0.5;
    const jetLatitude = 0.6 + jetSouth * 0.3;
    const jetWidth = 0.15 + (1 - jetSouth) * 0.05;
    const distFromJet = Math.abs(yn - jetLatitude);
    const jetProfile = Math.exp(
      -(distFromJet * distFromJet) / (2 * jetWidth * jetWidth),
    );
    if (jetProfile > 0.01) {
      const jetSpeed = 40 + jetSouth * 30;
      w.duJet += jetSpeed * jetProfile * 1.2;
      w.dvJet += jetSpeed * jetProfile * 0.15 * (xn - 0.5);
    }
  }

  return w;
}

const NO_BACKGROUND: BackgroundWeights = {
  dTheta1400: 0, dTheta450: 0, qPull450: 0, du1600: 0, dv1600: 0, du450: 0, dv450: 0, duJet: 0, dvJet: 0,
};

/** The pattern over one map position, a value per model level. */
export interface PatternColumn {
  dTheta: Float64Array;
  qScale: Float64Array;
  du: Float64Array;
  dv: Float64Array;
  /** What buoyancy is measured against: the pattern without the loose share of the fronts. */
  heldTheta: Float64Array;
  heldScale: Float64Array;
  /** How readily the fronts set off showers here. */
  lift: number;
}

export function patternColumn(nz: number): PatternColumn {
  const row = () => new Float64Array(nz);
  return { dTheta: row(), qScale: row(), du: row(), dv: row(), heldTheta: row(), heldScale: row(), lift: 0 };
}

/** The factors of the background that depend on height only. */
interface HeightFactors {
  key: string;
  z450: Float64Array;
  z1400: Float64Array;
  z1600: Float64Array;
  zJet: Float64Array;
}

function factorsAt(key: string, zc: ArrayLike<number>): HeightFactors {
  const at = (fn: (z: number) => number) => Float64Array.from(zc, fn);
  return {
    key,
    z450: at((z) => Math.exp(-z / 450)),
    z1400: at((z) => Math.exp(-z / 1400)),
    z1600: at((z) => Math.exp(-z / 1600)),
    zJet: at((z) => Math.exp(-(((z - 9000) / 2500) ** 2))),
  };
}

let heightCache: HeightFactors | null = null;

/**
 * A pattern ready to be sampled at many map positions. Everything that reads the pattern goes through
 * here: the starting air, the balanced air, the edges and a change during the run.
 */
export class PatternSampler {
  private readonly on: boolean;
  private readonly shapes: FrontShape[];
  private readonly feet: FrontFoot[];
  private readonly near: FrontFoot[];
  private readonly hemisphere: number;
  private readonly weights: BackgroundWeights = { ...NO_BACKGROUND };
  private readonly air: FrontAir = { dTheta: 0, qScale: 1, du: 0, dv: 0, heldTheta: 0, heldScale: 1 };

  constructor(private readonly setup: SynopticSetup, private readonly size: MapSize = mapScale) {
    this.on = setup.enabled !== false;
    this.shapes = this.on ? frontShapes(setup.fronts, settingOf(setup, size === mapScale ? undefined : size)) : [];
    this.feet = this.shapes.map(makeFoot);
    this.near = [...this.feet];
    this.hemisphere = setup.latitudeDeg >= 0 ? 1 : -1;
  }

  /** The fronts that do something at a map position come first in `near`. */
  private stand(xn: number, yn: number): number {
    let count = 0;
    for (const foot of this.feet) {
      if (footAt(xn * this.size.width, yn * this.size.height, foot)) this.near[count++] = foot;
    }
    return count;
  }

  /** How many levels the pattern changes. Without highs, lows and a jet the air far up is the sounding. */
  levels(lv: Levels): number {
    if (!this.on) return 0;
    if (this.setup.jetstream || this.setup.centers.some((c) => c.enabled)) return lv.nz;
    let k = 0;
    while (k < lv.nz && lv.zc[k] < FRONT_TOP) k++;
    return k;
  }

  /** Every level over one map position. */
  column(xn: number, yn: number, lv: Levels, out: PatternColumn): void {
    if (heightCache?.key !== lv.key) heightCache = factorsAt(lv.key, lv.zc);
    this.fill(xn, yn, lv.zc, heightCache, baseWind.on(lv), out);
  }

  /** One height over one map position. */
  sample(xn: number, yn: number, z: number): SynopticSample {
    const c = patternColumn(1);
    const w = baseWind.at(z);
    this.fill(xn, yn, [z], factorsAt("", [z]), { u: [w.u], v: [w.v] }, c);
    return { dTheta: c.dTheta[0], qScale: c.qScale[0], du: c.du[0], dv: c.dv[0] };
  }

  /** Extra surface pressure under the cold air of the fronts (Pa). */
  coldWeight(xn: number, yn: number): number {
    return (9.81 * mapScale.rho * weightOfCold(this.near, this.stand(xn, yn))) / 300;
  }

  private fill(
    xn: number, yn: number, zc: ArrayLike<number>, h: HeightFactors,
    base: { u: ArrayLike<number>; v: ArrayLike<number> }, out: PatternColumn,
  ): void {
    const { dTheta, qScale, du, dv, heldTheta, heldScale } = out;
    dTheta.fill(0);
    qScale.fill(1);
    du.fill(0);
    dv.fill(0);
    heldTheta.fill(0);
    heldScale.fill(1);
    out.lift = 0;
    if (!this.on) return;
    const nz = zc.length;
    const count = this.stand(xn, yn);
    const { near, air } = this;
    for (let i = 0; i < count; i++) out.lift = Math.max(out.lift, near[i].lift);
    for (let k = 0; count > 0 && k < nz && zc[k] < FRONT_TOP; k++) {
      frontAir(near, count, zc[k], base.u[k], base.v[k], this.hemisphere, air);
      dTheta[k] = air.dTheta;
      qScale[k] = air.qScale;
      du[k] = air.du;
      dv[k] = air.dv;
      heldTheta[k] = air.heldTheta;
      heldScale[k] = air.heldScale;
    }
    const w = backgroundWeights(this.setup, xn, yn, this.weights);
    for (let k = 0; k < nz; k++) {
      const bg = w.dTheta1400 * h.z1400[k] + w.dTheta450 * h.z450[k];
      dTheta[k] = Math.max(-18, Math.min(8, dTheta[k] + bg));
      heldTheta[k] = Math.max(-18, Math.min(8, heldTheta[k] + bg));
      du[k] += w.du1600 * h.z1600[k] + w.du450 * h.z450[k] + w.duJet * h.zJet[k];
      dv[k] += w.dv1600 * h.z1600[k] + w.dv450 * h.z450[k] + w.dvJet * h.zJet[k];
      // The marine layer pulls the combined vapor ratio back toward saturation.
      const pull = w.qPull450 * h.z450[k];
      if (pull > 0) {
        qScale[k] += (1.02 - qScale[k]) * pull;
        heldScale[k] += (1.02 - heldScale[k]) * pull;
      }
    }
  }
}

/** Perturbation at a map position in the running pattern. */
export function sampleSynoptic(xn: number, yn: number, z: number): SynopticSample {
  return new PatternSampler(active).sample(xn, yn, z);
}

let pressureSampler: { sampler: PatternSampler; shift: number; of: SynopticSetup } | null = null;

/** Placed highs and lows and the weight of cold air behind fronts, in hPa, added on the surface pressure map. */
export function surfacePressureBiasHpa(xn: number, yn: number): number {
  let h = 0;
  const sigma = 0.16;
  if (active.enabled === false) return h;
  for (const c of active.centers) {
    if (!c.enabled) continue;
    const r = Math.hypot(xn - c.x, yn - c.y);
    const g = Math.exp(-(r * r) / (2 * sigma * sigma));
    h += (c.kind === "low" ? -c.hPa : c.hPa) * g;
  }
  if (!active.fronts.length) return h;
  if (pressureSampler?.shift !== patternShift || pressureSampler.of !== active) {
    pressureSampler = { sampler: new PatternSampler(active), shift: patternShift, of: active };
  }
  return h + pressureSampler.sampler.coldWeight(xn, yn) / 100;
}

/** The balanced air and the pattern wind at the cells, see fillSynopticEnvironment(). */
export interface PatternAir {
  theta: Float32Array;
  qv: Float32Array;
  du: Float32Array;
  dv: Float32Array;
  /** How readily the fronts set off showers, per column. */
  lift: Float32Array;
}

/**
 * Environment the anelastic buoyancy should be measured against.
 *
 * Fronts, highs, lows, and the marine layer are a balanced pattern. If all of it
 * counted as buoyancy, every degree would accelerate `w`, and cold air masses would
 * fall over like water from a bucket: in nature the wind and the turning of the Earth hold
 * them up. Only the loose share of a front (see FrontShape) is left out here, so that
 * much cold air does push under the warm air.
 */
export function fillSynopticEnvironment(
  grid: Grid3D,
  theta0: Float32Array,
  qv0: Float32Array,
  p0: Float32Array,
  out: PatternAir,
  setup: SynopticSetup = getActiveSynoptic(),
): void {
  const { nx, ny, nz, lv } = grid;
  const nxy = nx * ny;
  const xDen = Math.max(1, nx - 1);
  const yDen = Math.max(1, ny - 1);
  const sampler = new PatternSampler(setup);
  const column = patternColumn(nz);
  const exner = Array.from({ length: nz }, (_, k) => exnerFromP(p0[k]));
  const most = Array.from({ length: nz }, (_, k) => humidityLimit(theta0[k], qv0[k], p0[k]));
  const top = sampler.levels(lv);
  for (let k = top; k < nz; k++) {
    const T = theta0[k] * exner[k];
    out.theta.fill(theta0[k], k * nxy, (k + 1) * nxy);
    out.qv.fill(Math.min(qv0[k], qsat(T, p0[k]) * most[k]), k * nxy, (k + 1) * nxy);
    out.du.fill(0, k * nxy, (k + 1) * nxy);
    out.dv.fill(0, k * nxy, (k + 1) * nxy);
  }
  out.lift.fill(0);
  for (let j = 0; j < ny && top > 0; j++) {
    for (let i = 0; i < nx; i++) {
      const ij = i + j * nx;
      sampler.column(i / xDen, j / yDen, lv, column);
      out.lift[ij] = column.lift;
      for (let k = 0; k < top; k++) {
        const id = ij + k * nxy;
        const th = theta0[k] + column.heldTheta[k];
        out.theta[id] = th;
        out.du[id] = column.du[k];
        out.dv[id] = column.dv[k];
        const qv = qv0[k] * column.heldScale[k];
        const T = th * exner[k];
        // Most air is far from saturated, and there the exact limit is not needed.
        out.qv[id] = belowSaturation(qv, T, p0[k], 0.98)
          ? Math.max(0, qv)
          : Math.min(Math.max(0, qv), qsat(T, p0[k]) * most[k]);
      }
    }
  }
}

/** Put a wind given at the cells on the faces between them. Every face takes the mean of its two cells. */
export function windOnFaces(grid: Grid3D, du: Float32Array, dv: Float32Array, outU: Float32Array, outV: Float32Array): void {
  const { nx, ny, nz } = grid;
  for (let k = 0; k < nz; k++) {
    const base = k * nx * ny;
    for (let j = 0; j < ny; j++) {
      const row = base + j * nx;
      const at = grid.uIdx(0, j, k);
      for (let i = 0; i <= nx; i++) outU[at + i] = 0.5 * (du[row + Math.max(0, i - 1)] + du[row + Math.min(nx - 1, i)]);
    }
    for (let j = 0; j <= ny; j++) {
      const row0 = base + Math.max(0, j - 1) * nx;
      const row1 = base + Math.min(ny - 1, j) * nx;
      const at = grid.vIdx(0, j, k);
      for (let i = 0; i < nx; i++) outV[at + i] = 0.5 * (dv[row0 + i] + dv[row1 + i]);
    }
  }
}

/**
 * Paint enabled fronts, pressure centers, and the marine layer
 * onto a horizontally uniform sounding.
 */
export function applySynopticFeatures(
  grid: Grid3D,
  fields: SimFields,
  setup?: SynopticSetup,
): void {
  setActiveSynoptic(setup);
  baseWind.set(grid.lv, fields.u0, fields.v0);
  const { nx, ny, nz, lv } = grid;
  const xDen = Math.max(1, nx - 1);
  const yDen = Math.max(1, ny - 1);
  const nxny = nx * ny;
  const sampler = new PatternSampler(active);
  const column = patternColumn(nz);
  const most = Array.from({ length: nz }, (_, k) => humidityLimit(fields.theta0[k], fields.qv0[k], fields.p0[k]));
  const du = new Float32Array(grid.n);
  const dv = new Float32Array(grid.n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      sampler.column(i / xDen, j / yDen, lv, column);
      for (let k = 0; k < nz; k++) {
        const id = i + j * nx + k * nxny;
        const th = fields.theta0[k] + column.dTheta[k];
        fields.theta[id] = th;
        const p = fields.p0[k];
        const qv = fields.qv0[k] * column.qScale[k];
        const cap = qsat(TFromTheta(th, p), p) * most[k];
        fields.qv[id] = Math.min(Math.max(0, qv), cap);
        du[id] = column.du[k];
        dv[id] = column.dv[k];
      }
    }
  }
  // The wind is the sounding plus the pattern: the cold air of a front moves with it.
  const patternU = new Float32Array(grid.nu);
  const patternV = new Float32Array(grid.nv);
  windOnFaces(grid, du, dv, patternU, patternV);
  for (let k = 0; k < nz; k++) {
    const u0 = fields.u0[k];
    const v0 = fields.v0[k];
    for (let c = grid.uIdx(0, 0, k), n = c + (nx + 1) * ny; c < n; c++) fields.u[c] = u0 + patternU[c];
    for (let c = grid.vIdx(0, 0, k), n = c + nx * (ny + 1); c < n; c++) fields.v[c] = v0 + patternV[c];
  }
  fields.patternU = patternU;
  fields.patternV = patternV;
}
