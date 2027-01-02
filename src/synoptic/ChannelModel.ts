/**
 * Synoptic model: the large-scale weather of one hemisphere.
 *
 * Hydrostatic primitive equations on a sphere, all the way round between two
 * latitudes, on an Arakawa C-grid with twelve layers that follow the surface
 * pressure up to 100 hPa, about 16 km. Highs, lows, fronts and the jet stream are not drawn:
 * they grow out of the temperature contrast between low and high latitudes
 * (baroclinic instability), and the sea, the land and condensation feed them.
 *
 * Air that becomes saturated makes cloud, which drifts with the wind, rains out
 * and evaporates again in drier air. Where a storm simulation runs inside, its
 * storms take the place of the guessed ones (`stormInside`).
 *
 * The sun is that of the season, the latitude and the hour: land warms by day and
 * cools at night, less so under cloud, and the climate moves on through the year.
 *
 * Kept simple on purpose: flat ground, and radiation in the free air as a slow
 * pull toward the climate of the season.
 *
 * A model can also cover a window of a coarser one with finer cells (`Nest`). Along its edges it then
 * takes the air of that one, and inside it goes its own way. Nothing goes back to the coarser one.
 *
 * Layers count upward from the ground, rows from south to north.
 */
import { CP, G, LV, RD, exnerFromP, esatFast } from "../sim/thermo";
import { daySwing, landShare, landTempK, seaTempK } from "./earth";
import { neutral, partsOf, TUNING, type Part, type Piece, type Shape, type Tuning } from "./shaping";

const R_EARTH = 6.371e6;
const OMEGA = 7.2921e-5;
/** Pressure at the top of the model, Pa: about 16 km up. */
export const PT = 10000;
/** Layer edges, as share of the way from the top to the ground. */
export const EDGES = [1, 0.975, 0.93, 0.87, 0.79, 0.69, 0.58, 0.47, 0.36, 0.26, 0.17, 0.09, 0];
export const NZ = EDGES.length - 1;
/** Where the winds of the lowest latitudes would no longer balance. */
const F_FLOOR = 4.5e-5;
/** Steps of the flow between two updates of heating, rain and mixing. */
export const PHYS_EVERY = 3;
/** Weather time between two rounds of what is made by hand, and in which a piece comes close to its strength, s. */
const SHAPE_EVERY = 900;
const SHAPE_PULL = 3600;
/** While a storm runs, sliders for the whole map go from one end to the other in this time, s. */
const TUNE_TIME = 8 * 3600;
/** Latitude around which the contrast between tropics and pole is stretched, degrees. */
const TURN_LAT = 42;
/** Cloud rains out at most this fast (1/s), and little of it while it is thinner than this (kg/kg).
 *  The thin sheets on top of the lowest air drizzle sooner. */
export const RAIN_OUT = 6e-4;
export const RAIN_FROM = 2.5e-4;
export const DRIZZLE_FROM = 1e-4;
/** Share of the rain of thunderstorms that stays up as their anvils. */
export const ANVIL = 0.08;
/** What a storm simulation reported last counts for this long, s. */
const STORM_KEEPS = 3600;
/** Days from the start of a model to the day its month stands for. */
export const LEAD_DAYS = 9;
const MONTH_DAYS = 30.44;
/** How much of the day's warming of the ground the layers above it show, and how much later, hours. */
const AIR_SWING = [0.2, 0.18, 0.12, 0.04];
const AIR_LAG = 2;
/** Share of the sun's warming and the night's cooling that thick cloud takes away, and how much cloud is thick, kg/m². */
export const SHADE = 0.75;
export const SHADE_FROM = 0.06;
/** Strongest wind that shaping may leave, m/s. */
export const MOST_WIND = 105;

/** Lowest and highest latitude of the channel, degrees from the equator. */
export const CHANNEL_LAT = [12, 72] as const;

export interface ChannelOptions {
  nx: number;
  ny: number;
  south: boolean;
  /** 1–12. */
  month: number;
  seed: number;
  /** Start without highs and lows, for weather that is made by hand. */
  calm?: boolean;
  nest?: Nest;
}

/** Where a model with finer cells lies inside a coarser one. */
export interface Nest {
  /** The model that goes all the way round, and the one right around this window. */
  root: ChannelModel;
  in: ChannelModel;
  /** Cells of the one around it that lie west and south of the window. */
  i0: number;
  j0: number;
  /** Cells along each side of one of its cells. */
  ratio: number;
}

/** Cells along the edges of a window in which the air of the model around it takes over. */
export const RING = 10;
/** How much of it a step brings in, `d` cells from the edge. */
export const ringShare = (d: number) => (d < 3 ? 1 : 0.5 * Math.exp(-0.5 * (d - 3)));
/** Cells of the ring: the south side, the north side, then the west and the east one. */
export const ringSize = (nx: number, ny: number) => 2 * RING * (nx + ny);
function ringCell(nx: number, ny: number, i: number, j: number): number {
  if (j < RING) return j * nx + i;
  if (j >= ny - RING) return (j - ny + 2 * RING) * nx + i;
  return 2 * RING * nx + (i < RING ? 0 : RING * ny) + j * RING + (i < RING ? i : i - nx + RING);
}

/** A hand-made piece that the model still builds up or keeps going. */
interface Held {
  piece: Piece;
  born: number;
  /** Strength of each part that the weather had there already. */
  before: number[];
}

/** The air over one place. All arrays run upward, one value per layer. */
export interface ModelColumn {
  /** Surface pressure, Pa. */
  ps: number;
  z: Float64Array;
  p: Float64Array;
  theta: Float64Array;
  q: Float64Array;
  u: Float64Array;
  v: Float64Array;
  /** Cloud water and ice, and falling rain and snow, kg/kg. */
  cloud: Float64Array;
  fall: Float64Array;
  /** Wind that balances the pressure pattern. */
  ug: Float64Array;
  vg: Float64Array;
}

/** What the map can show: nx × ny values each, south row first. */
export interface ModelMaps {
  /** Sea-level pressure, hPa. */
  mslp: Float32Array;
  /** Temperature near the ground, °C. */
  t2: Float32Array;
  /** Temperature at 850 hPa, °C. */
  t850: Float32Array;
  /** Height of the 500 hPa surface, m. */
  z500: Float32Array;
  /** Rain and snow over the last hours, mm/h. */
  rain: Float32Array;
  /** Cloud cover, 0–1. */
  cloud: Float32Array;
  /** Wind near the ground and at 250 hPa, m/s. */
  u10: Float32Array;
  v10: Float32Array;
  u250: Float32Array;
  v250: Float32Array;
  /** Energy a rising parcel of low-level air would gain, J/kg. */
  cape: Float32Array;
}

/** What the storm simulation inside has done lately: rain in mm/h on n × n fields of its area, south-west first. */
export interface StormReport {
  lon: number;
  lat: number;
  xExtent: number;
  yExtent: number;
  n: number;
  rain: Float32Array;
}

/** Where the sun stands: the hour at 0° of longitude at one moment, and how fast the day goes from there. */
export interface Sun {
  at: number;
  utc: number;
  rate: number;
}

export interface ModelSnapshot {
  sun: Sun;
  monthFrom: number;
  mu: Float32Array;
  cloud: Float32Array;
  fall: Float32Array;
  th: Float32Array;
  q: Float32Array;
  u: Float32Array;
  v: Float32Array;
  rainRate: Float32Array;
  time: number;
  uClim: Float64Array;
  tuning: Tuning;
  aim: Tuning;
  held: Held[];
  used: number[];
  steps: number;
  shapedAt: number;
}

/** Exner function by pressure, read from a fine table: it is needed at every layer edge. */
const EX_STEP = 50;
const EX_TABLE = new Float64Array(2300);
for (let i = 0; i < EX_TABLE.length; i++) EX_TABLE[i] = exnerFromP(Math.max(1, i * EX_STEP));
function exner(p: number): number {
  const x = p / EX_STEP;
  const i = x | 0;
  return EX_TABLE[i] + (EX_TABLE[i + 1] - EX_TABLE[i]) * (x - i);
}

export function randomFrom(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sigF = EDGES;
const sig = new Float64Array(NZ);
const dSig = new Float64Array(NZ);
for (let k = 0; k < NZ; k++) {
  sig[k] = (EDGES[k] + EDGES[k + 1]) / 2;
  dSig[k] = EDGES[k] - EDGES[k + 1];
}

/** Saturation mixing ratio, bounded where the air is very thin. */
function qSat(T: number, p: number): number {
  const e = Math.min(esatFast(T), 0.3 * p);
  return (0.622 * e) / (p - e);
}

const limit = (x: number) => Math.min(MOST_WIND, Math.max(-MOST_WIND, x));
const step01 = (x: number) => 1 / (1 + Math.exp(-x));
const copyHeld = (h: Held[]): Held[] =>
  h.map((x) => ({ born: x.born, before: [...x.before], piece: { ...x.piece, v: { ...x.piece.v } } }));

/** Height of each layer in the standard atmosphere, m. */
const zStd = Array.from(sig, (s) => 44331 * (1 - ((PT + s * (101325 - PT)) / 101325) ** 0.19026));
/** A profile at the layers of the model, with nothing left in the topmost. */
function levels(f: Part["heat"]): number[] {
  return zStd.map((z, k) => (k === NZ - 1 ? 0 : f(z)));
}

const NONE = new Float32Array(0);

/** Value between four cells of a field with nx columns that begins at `base`. */
function between(a: Float32Array, nx: number, base: number, rows: number, x: number, y: number): number {
  const yy = Math.min(rows - 1, Math.max(0, y));
  const j = Math.min(rows - 2, Math.floor(yy));
  const fy = yy - j;
  const left = Math.floor(x);
  const fx = x - left;
  const i0 = ((left % nx) + nx) % nx;
  const i1 = (i0 + 1) % nx;
  const at = base + j * nx;
  return (a[at + i0] * (1 - fx) + a[at + i1] * fx) * (1 - fy) + (a[at + nx + i0] * (1 - fx) + a[at + nx + i1] * fx) * fy;
}

/** Fields of the air as a coarser model hands them on. */
type Air = Pick<ModelSnapshot, "mu" | "th" | "q" | "cloud" | "u" | "v">;
/** Rows along each wall in which the weather fades into the climate: as wide on fine grids as on that of 75 km. */
export const wallRows = (ny: number) => Math.max(4, Math.round(ny / 22));

export class ChannelModel {
  readonly nx: number;
  readonly ny: number;
  readonly south: boolean;
  readonly month: number;
  readonly seed: number;
  /** Latitude of the southern wall, degrees. */
  readonly lat0: number;
  /** Longitude of the western edge, degrees. */
  readonly lon0: number;
  readonly nest: Nest | null;
  readonly dLat: number;
  readonly dLon: number;
  /** Step of the flow, s. */
  readonly dt: number;
  /** Seconds since the start. */
  time = 0;
  readonly land: Float32Array;

  /** Mass of the column: surface pressure less the pressure at the top. */
  private mu: Float32Array;
  private th: Float32Array;
  private q: Float32Array;
  private u: Float32Array;
  private v: Float32Array;
  /** Cloud water and ice; falling rain and snow, kg/kg. */
  private cloud: Float32Array;
  private fall: Float32Array;
  /** Share of each cell that lies inside the storm simulation, and its rain there spread over the cell, mm/h. */
  private stormShare: Float32Array;
  private stormRain: Float32Array;
  private stormUntil = -1;
  /** Rain since `rainFrom`, mm. */
  private rainSum: Float32Array;
  private rainRate: Float32Array;

  private dMu: Float32Array;
  private dA: Float32Array;
  /** Pressure force on the wind. */
  private dU: Float32Array;
  private dV: Float32Array;
  /** Everything else that changes the wind, for this step and the two before. */
  private gU: Float32Array[];
  private gV: Float32Array[];
  private known = 0;
  private meanMu = 1e5;
  private phi: Float32Array;
  private pi: Float32Array;
  private mfx: Float32Array;
  private mfy: Float32Array;
  /** Mass flux down through the lower edge of each layer. */
  private sd: Float32Array;

  private fluxX: Float32Array;
  private fluxY: Float32Array;

  private dx: Float64Array;
  private cosC: Float64Array;
  private cosF: Float64Array;
  private tanC: Float64Array;
  private tanF: Float64Array;
  private fC: Float64Array;
  private fF: Float64Array;
  private readonly dy: number;
  private xm1: Int32Array;
  private xm2: Int32Array;
  private xp1: Int32Array;
  private xp2: Int32Array;
  /** Surface temperature, K, and how wet the surface is. */
  private ts: Float32Array;
  private wet: Float32Array;
  /** Climate of each row: potential temperature and wind. */
  private thClim: Float64Array;
  private uClim: Float64Array;
  private steps = 0;
  /** Ground and climate without any tuning. */
  private tsBase: Float32Array;
  /** How far each cell follows the land and not the sea. */
  private inland: Float32Array;
  /** The same for land wherever it lies, which finer windows read. */
  private milder: Float32Array;
  /** What the sliders add to the ground of each row. */
  private rowAdd: Float64Array;
  /** Air of the model around a window along its edges, at the two moments in `ringTime`. */
  private rings: Float32Array[] = [];
  ringTime: [number, number] = [0, 1];
  /** Swing of the ground through the day, by latitude: two waves, each as cosine and sine of the hour. */
  private day1c: Float64Array;
  private day1s: Float64Array;
  private day2c: Float64Array;
  private day2s: Float64Array;
  private sun: Sun = { at: 0, utc: 0, rate: 1 };
  /** Month at time 0, with its part, and the day the climate was worked out for. */
  private monthFrom: number;
  private seasonDay = NaN;
  private thBase: Float64Array;
  private tuning = neutral();
  private aim = neutral();
  private held: Held[] = [];
  /** Pieces that are part of the weather already. */
  private used = new Set<number>();
  private shapedAt = 0;

  constructor(o: ChannelOptions) {
    const { nx, ny } = o;
    this.nx = nx;
    this.ny = ny;
    this.south = o.south;
    this.month = o.month;
    this.seed = o.seed;
    const nest = (this.nest = o.nest ?? null);
    this.dLat = nest ? nest.in.dLat / nest.ratio : (CHANNEL_LAT[1] - CHANNEL_LAT[0]) / ny;
    this.dLon = nest ? nest.in.dLon / nest.ratio : 360 / nx;
    this.lat0 = nest ? nest.in.lat0 + nest.j0 * nest.in.dLat : o.south ? -CHANNEL_LAT[1] : CHANNEL_LAT[0];
    this.lon0 = nest ? nest.in.lon0 + nest.i0 * nest.in.dLon : -180;
    const n = nx * ny;
    const nv = nx * (ny + 1);
    const f = (len: number) => new Float32Array(len);
    this.monthFrom = o.month - LEAD_DAYS / MONTH_DAYS;
    this.mu = f(n); this.dMu = f(n);
    this.th = f(n * NZ); this.q = f(n * NZ); this.dA = NONE;
    this.cloud = f(n * NZ); this.fall = f(n * NZ);
    this.stormShare = f(n); this.stormRain = f(n);
    this.u = f(n * NZ); this.dU = f(n * NZ);
    this.v = f(nv * NZ); this.dV = f(nv * NZ);
    this.gU = this.gV = [];
    this.phi = f(n * NZ); this.pi = f(n * NZ);
    this.mfx = this.mfy = this.sd = this.fluxX = this.fluxY = NONE;
    this.rainSum = f(n); this.rainRate = f(n);
    this.ts = f(n); this.wet = f(n); this.milder = f(n);
    this.rowAdd = new Float64Array(ny);
    this.thClim = new Float64Array(ny * NZ);
    this.uClim = new Float64Array(ny * NZ);

    const rad = Math.PI / 180;
    this.dy = R_EARTH * this.dLat * rad;
    const row = () => new Float64Array(ny + 1);
    this.dx = row(); this.cosC = row(); this.cosF = row(); this.tanC = row(); this.tanF = row(); this.fC = row(); this.fF = row();
    this.day1c = row(); this.day1s = row(); this.day2c = row(); this.day2s = row();
    for (let j = 0; j <= ny; j++) {
      const c = (this.lat0 + (j + 0.5) * this.dLat) * rad;
      const s = (this.lat0 + j * this.dLat) * rad;
      this.cosC[j] = Math.cos(c);
      this.cosF[j] = Math.cos(s);
      this.tanC[j] = Math.tan(c) / R_EARTH;
      this.tanF[j] = Math.tan(s) / R_EARTH;
      this.fC[j] = 2 * OMEGA * Math.sin(c);
      this.fF[j] = 2 * OMEGA * Math.sin(s);
      this.dx[j] = R_EARTH * Math.cos(c) * this.dLon * rad;
    }
    const at = (d: number) => Int32Array.from({ length: nx }, (_, i) => (i + d + nx) % nx);
    this.xm1 = at(-1); this.xm2 = at(-2); this.xp1 = at(1); this.xp2 = at(2);

    // Sound-like gravity waves and the jet must not cross more than a cell in a step.
    let dxMin = Infinity;
    for (let j = 0; j < ny; j++) dxMin = Math.min(dxMin, this.dx[j]);
    const limit = 2 / (2 * 330 * Math.hypot(1 / dxMin, 1 / this.dy));
    if (nest) {
      // Whole rounds of steps between two that the model around it takes.
      const round = nest.in.dt * PHYS_EVERY;
      this.dt = round / (PHYS_EVERY * Math.ceil(round / (PHYS_EVERY * limit * 0.88)));
    } else this.dt = Math.floor((limit * 0.88) / 5) * 5;

    this.land = landShare(nx, ny, this.lat0, this.dLat, this.lon0, this.dLon);
    this.inland = this.farFromSea();
    for (let c = 0; c < n; c++) this.wet[c] = 1 - 0.62 * this.land[c];
    this.tsBase = f(n);
    this.thBase = new Float64Array(ny * NZ);
    if (nest) return;
    this.setSeason();
    this.setAir(o.calm === true);
  }

  /** Fields that only steps on the processor need. */
  private makeRoom(): void {
    if (this.dA.length) return;
    const n = this.nx * this.ny;
    const nv = n + this.nx;
    const f = (len: number) => new Float32Array(len);
    this.dA = f(n * NZ);
    this.gU = [f(n * NZ), f(n * NZ), f(n * NZ)];
    this.gV = [f(nv * NZ), f(nv * NZ), f(nv * NZ)];
    this.mfx = f(n * NZ); this.mfy = f(nv * NZ); this.sd = f(n * (NZ + 1));
    this.fluxX = f(n); this.fluxY = f(nv);
  }

  /** Land close to the sea is milder than land far inland. */
  private farFromSea(): Float32Array {
    const { nx, ny, land, nest } = this;
    if (nest) {
      const { root } = nest;
      const { ox, oy, sx, sy } = this.within(root);
      return land.map((share, c) => share * between(root.milder, root.nx, 0, root.ny, ox + ((c % nx) + 0.5) * sx - 0.5, oy + (Math.floor(c / nx) + 0.5) * sy - 0.5));
    }
    const reach = Math.max(1, Math.round(9 / this.dLon));
    const high = Math.max(1, Math.round(6.5 / this.dLat));
    const along = new Float32Array(nx * ny);
    const out = new Float32Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const r = j * nx;
      let sum = 0;
      for (let a = -reach; a <= reach; a++) sum += land[r + ((a + nx * reach) % nx)];
      for (let i = 0; i < nx; i++) {
        along[r + i] = sum / (2 * reach + 1);
        sum += land[r + ((i + reach + 1) % nx)] - land[r + ((i - reach + nx * reach) % nx)];
      }
    }
    const inside = (j: number) => Math.min(ny - 1, Math.max(0, j)) * nx;
    for (let i = 0; i < nx; i++) {
      let sum = 0;
      for (let b = -high; b <= high; b++) sum += along[i + inside(b)];
      for (let j = 0; j < ny; j++) {
        const c = i + j * nx;
        this.milder[c] = 0.35 + (0.65 * sum) / (2 * high + 1);
        out[c] = land[c] * this.milder[c];
        sum += along[i + inside(j + high + 1)] - along[i + inside(j - high)];
      }
    }
    return out;
  }

  /** Sea, land, air and sun of this day of the year. */
  private setSeason(): void {
    const { nx, ny, nest } = this;
    this.seasonDay = Math.floor(this.time / 86400);
    const month = this.monthFrom + this.seasonDay / MONTH_DAYS;
    const MU = 101300 - PT;
    const means = new Float64Array(ny);
    for (let j = 0; j < ny; j++) {
      const lat = this.lat0 + (j + 0.5) * this.dLat;
      const sea = seaTempK(lat, month);
      const ground = landTempK(lat, month);
      for (let c = j * nx; c < (j + 1) * nx; c++) {
        this.tsBase[c] = sea + (ground - sea) * this.inland[c];
        means[j] += this.tsBase[c] / nx;
      }
      [this.day1c[j], this.day1s[j], this.day2c[j], this.day2s[j]] = daySwing(lat, month);
    }
    if (nest) return this.climateOf(nest.root);
    // Coastlines make the means jump from row to row on a fine grid, which would give the climate narrow jets.
    const wide = Math.floor(1.1 / this.dLat);
    for (let j = 0; j < ny; j++) {
      const lat = this.lat0 + (j + 0.5) * this.dLat;
      let mean = 0;
      for (let b = -wide; b <= wide; b++) mean += means[Math.min(ny - 1, Math.max(0, j + b))] / (2 * wide + 1);
      const s2 = Math.sin((lat * Math.PI) / 180) ** 2;
      // Drier and more stable toward the pole, with a lower and warmer tropopause.
      const lapse = 0.0066 - 0.0018 * s2 - 0.0008 * Math.max(0, (273 - mean) / 25);
      const strat = 203 + 17 * s2;
      for (let k = 0; k < NZ; k++) {
        const p = PT + sig[k] * MU;
        const T0 = (mean - 1.5) * Math.pow(p / (PT + MU), (RD * lapse) / G);
        this.thBase[j + k * ny] = (strat + 4 * Math.log1p(Math.exp((T0 - strat) / 4))) / exnerFromP(p);
      }
    }
    this.setClimate(this.tuning);
  }

  /** Climate of a window: that of the whole map, over its own land and sea. */
  private climateOf(o: ChannelModel): void {
    const { nx, ny, tuning: t } = this;
    const { oy, sy } = this.within(o);
    this.groundEdits++;
    const row = (a: Float64Array, k: number, j: number) => {
      const y = Math.min(o.ny - 1, Math.max(0, oy + (j + 0.5) * sy - 0.5));
      const b = k * o.ny + Math.min(o.ny - 2, Math.floor(y));
      return a[b] + (a[b + 1] - a[b]) * (y + k * o.ny - b);
    };
    for (let j = 0; j < ny; j++) {
      this.rowAdd[j] = row(o.rowAdd, 0, j);
      for (let k = 0; k < NZ; k++) {
        this.thClim[j + k * ny] = row(o.thClim, k, j);
        this.uClim[j + k * ny] = row(o.uClim, k, j);
      }
    }
    for (let c = 0; c < nx * ny; c++) {
      this.ts[c] = this.tsBase[c] + this.rowAdd[(c / nx) | 0] + t.land * this.land[c] + t.sea * (1 - this.land[c]);
    }
  }

  /** Take the clock, the season and the sliders of the whole map. */
  followRoot(): void {
    const o = this.nest!.root;
    this.sun = { ...o.sun };
    this.monthFrom = o.monthFrom;
    this.tuning = { ...o.tuning };
    this.aim = { ...o.tuning };
    this.setSeason();
  }

  /** Where the cells of this model lie among those of a coarser one. */
  private within(o: ChannelModel): { ox: number; oy: number; sx: number; sy: number } {
    if (!this.nest) return { ox: 0, oy: 0, sx: o.nx / this.nx, sy: o.ny / this.ny };
    return { ox: (this.lon0 - o.lon0) / o.dLon, oy: (this.lat0 - o.lat0) / o.dLat, sx: this.dLon / o.dLon, sy: this.dLat / o.dLat };
  }

  /** Keep the air along the edges that the model around this window has now, as the first or the second moment. */
  takeRing(slot: 0 | 1): void {
    const { nx, ny } = this;
    const o = this.nest!.in;
    const { ox, oy, sx, sy } = this.within(o);
    const size = ringSize(nx, ny);
    if (!this.rings.length) this.rings = [new Float32Array(size * (1 + 5 * NZ)), new Float32Array(size * (1 + 5 * NZ))];
    const to = this.rings[slot];
    const no = o.nx * o.ny;
    this.ringTime[slot] = o.time;
    this.alongEdges((i, j) => {
      const r = ringCell(nx, ny, i, j);
      const xc = ox + (i + 0.5) * sx - 0.5;
      const yc = oy + (j + 0.5) * sy - 0.5;
      to[r] = between(o.mu, o.nx, 0, o.ny, xc, yc);
      for (let k = 0; k < NZ; k++) {
        const at = r + size * (1 + k);
        to[at] = between(o.th, o.nx, k * no, o.ny, xc, yc);
        to[at + NZ * size] = between(o.q, o.nx, k * no, o.ny, xc, yc);
        to[at + 2 * NZ * size] = between(o.cloud, o.nx, k * no, o.ny, xc, yc);
        to[at + 3 * NZ * size] = between(o.u, o.nx, k * no, o.ny, ox + i * sx, yc);
        to[at + 4 * NZ * size] = between(o.v, o.nx, k * (no + o.nx), o.ny + 1, xc, oy + j * sy);
      }
    });
  }

  private alongEdges(visit: (i: number, j: number, d: number) => void): void {
    const { nx, ny } = this;
    for (let j = 0; j < ny; j++) {
      const dj = Math.min(j, ny - 1 - j);
      for (let i = 0; i < nx; i++) {
        if (dj >= RING && i === RING) i = nx - RING;
        visit(i, j, Math.min(dj, i, nx - 1 - i));
      }
    }
  }

  /** How far `time` is from the first moment of the ring to the second, 0–1. */
  ringPart(time: number): number {
    const [a, b] = this.ringTime;
    return b > a ? Math.min(1, Math.max(0, (time - a) / (b - a))) : 1;
  }

  /** The air around the window comes in along its edges. */
  private border(): void {
    const { nx, ny, mu } = this;
    const [a, b] = this.rings;
    const f = this.ringPart(this.time);
    const size = ringSize(nx, ny);
    const n = nx * ny;
    const fields = [this.th, this.q, this.cloud, this.u, this.v];
    this.alongEdges((i, j, d) => {
      const r = ringCell(nx, ny, i, j);
      const c = i + j * nx;
      const w = ringShare(d);
      mu[c] += w * (a[r] + (b[r] - a[r]) * f - mu[c]);
      for (let m = 0; m < 5; m++) {
        const x = fields[m];
        for (let k = 0; k < NZ; k++) {
          const at = r + size * (1 + k + m * NZ);
          const id = c + k * (m === 4 ? n + nx : n);
          x[id] += w * (a[at] + (b[at] - a[at]) * f - x[id]);
        }
      }
    });
  }

  /** What has been changed by hand on the whole map since `was` is changed here too. */
  addChange(was: Air): void {
    const { nx, ny } = this;
    const o = this.nest!.root;
    const { ox, oy, sx, sy } = this.within(o);
    for (const key of ["mu", "th", "q", "cloud", "u", "v"] as const) {
      const now = o[key];
      const old = was[key];
      let any = false;
      const change = now.map((x, i) => {
        const d = x - old[i];
        any ||= d !== 0;
        return d;
      });
      if (!any) continue;
      this.edits++;
      const to = this[key];
      const rows = key === "v" ? ny + 1 : ny;
      const from = key === "v" ? o.ny + 1 : o.ny;
      const dx = key === "u" ? 0 : 0.5;
      const dy = key === "v" ? 0 : 0.5;
      for (let c = 0; c < to.length; c++) {
        const k = Math.floor(c / (nx * rows));
        const j = Math.floor(c / nx) - k * rows;
        to[c] += between(change, o.nx, k * o.nx * from, from, ox + ((c % nx) + dx) * sx - dx, oy + (j + dy) * sy - dy);
      }
      if (key === "q" || key === "cloud") for (let c = 0; c < to.length; c++) if (to[c] < 0) to[c] = 0;
    }
    this.known = 0;
  }

  /** Keep what another window of the same cells has where both lie, but for its edges. */
  keepFrom(o: ChannelModel): void {
    const { nx, ny } = this;
    const east = Math.round(((((this.lon0 - o.lon0 + 180) % 360) + 360) % 360 - 180) / this.dLon);
    const north = Math.round((this.lat0 - o.lat0) / this.dLat);
    const from = Math.max(0, RING - east);
    const to = Math.min(nx, o.nx - RING - east);
    if (to <= from) return;
    for (const key of ["mu", "th", "q", "cloud", "fall", "u", "v", "rainRate", "rainSum"] as const) {
      const extra = key === "v" ? 1 : 0;
      const layers = this[key].length / (nx * (ny + extra));
      for (let k = 0; k < layers; k++) {
        for (let j = Math.max(0, RING - north); j < Math.min(ny, o.ny - RING - north); j++) {
          const at = o.nx * (k * (o.ny + extra) + j + north) + east;
          this[key].set(o[key].subarray(at + from, at + to), nx * (k * (ny + extra) + j) + from);
        }
      }
    }
    this.steps = o.steps;
    this.edits++;
  }

  /** Whether an area lies inside, with this many cells to spare on every side. */
  holds(lon: number, lat: number, xExtent: number, yExtent: number, spare: number): boolean {
    if (!this.nest) return true;
    const perDeg = 111_195;
    const halfY = yExtent / 2 / perDeg;
    const halfX = xExtent / 2 / perDeg / Math.cos((lat * Math.PI) / 180);
    const x = ((((lon - this.lon0 - (this.nx * this.dLon) / 2 + 180) % 360) + 360) % 360) - 180 + (this.nx * this.dLon) / 2;
    const y = lat - this.lat0;
    return x - halfX >= spare * this.dLon && x + halfX <= (this.nx - spare) * this.dLon && y - halfY >= spare * this.dLat && y + halfY <= (this.ny - spare) * this.dLat;
  }

  /** Air at rest with its climate, wind in balance, and a first set of weak highs and lows. */
  private setAir(calm: boolean): void {
    const { nx, ny } = this;
    const n = nx * ny;
    const rnd = randomFrom(this.seed);
    const MU = 101300 - PT;
    for (let j = 0; j < ny; j++) {
      for (let k = 0; k < NZ; k++) {
        const p = PT + sig[k] * MU;
        const T = this.thClim[j + k * ny] * exnerFromP(p);
        const rh = 0.78 * Math.max(0.08, (sig[k] - 0.15) / 0.85);
        for (let i = 0; i < nx; i++) {
          const id = i + nx * (j + ny * k);
          this.th[id] = this.thClim[j + k * ny];
          this.q[id] = rh * qSat(T, p);
        }
      }
    }
    this.mu.fill(MU);
    this.balance();
    for (let k = 0; k < NZ; k++) for (let j = 0; j < ny; j++) this.uClim[j + k * ny] = this.u[nx * (j + ny * k)];

    // Highs and lows of a developed sky, with cold and warm air beside them.
    if (calm) return;
    const waves = Math.round(26 * (0.8 + 0.4 * rnd()));
    for (let w = 0; w < waves; w++) {
      const lon = rnd() * 360;
      const lat = 28 + 34 * rnd();
      const r = 700e3 + 700e3 * rnd();
      const hPa = (rnd() < 0.5 ? -1 : 1) * (4 + 7 * rnd());
      const warm = (rnd() < 0.5 ? -1 : 1) * (1.5 + 3 * rnd());
      for (let j = 0; j < ny; j++) {
        const here = this.lat0 + (j + 0.5) * this.dLat;
        const dy = ((Math.abs(here) - lat) * this.dy) / this.dLat;
        for (let i = 0; i < nx; i++) {
          const dLon = ((((i + 0.5) * this.dLon - lon + 540) % 360) - 180) / this.dLon;
          const dx = dLon * this.dx[j];
          const g = Math.exp(-(dx * dx + dy * dy) / (r * r));
          if (g < 1e-3) continue;
          const c = i + j * nx;
          this.mu[c] += hPa * 100 * g;
          // The warm and cold air lies a quarter wave to the side of the centre.
          const side = Math.exp(-((dx - 0.8 * r) ** 2 + dy * dy) / (r * r));
          for (let k = 0; k < 9; k++) this.th[c + k * n] += warm * side * (1 - k / 9);
        }
      }
    }
    this.balance();
  }

  /** Set the wind that balances the present pressure and temperature. */
  private balance(): void {
    this.prepareColumns();
    this.balancedWind(this.u, this.v);
  }

  /** The wind that balances the pressure force in dU and dV. */
  private balancedWind(u: Float32Array, v: Float32Array): void {
    const { nx, ny } = this;
    const n = nx * ny;
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < ny; j++) {
        const fc = this.floorF(this.fC[j]);
        const ff = this.floorF(this.fF[j]);
        for (let i = 0; i < nx; i++) {
          const id = i + nx * j + n * k;
          const vb = k * nx * (ny + 1);
          const e = i;
          const w = this.xm1[i];
          // The outer rows have no force across the wall: take the one inside.
          const lo = Math.max(1, j) * nx + vb;
          const hi = Math.min(ny - 1, j + 1) * nx + vb;
          const fy = 0.25 * (this.dV[lo + e] + this.dV[lo + w] + this.dV[hi + e] + this.dV[hi + w]);
          u[id] = fy / fc;
          if (j === 0) {
            v[i + vb] = 0;
            continue;
          }
          const r1 = this.xp1[i];
          const fx = 0.25 * (this.dU[id] + this.dU[id - nx] + this.dU[r1 + nx * j + n * k] + this.dU[r1 + nx * (j - 1) + n * k]);
          v[i + nx * j + vb] = -fx / ff;
        }
      }
      for (let i = 0; i < nx; i++) v[i + nx * ny + k * nx * (ny + 1)] = 0;
    }
  }

  private floorF(f: number): number {
    return Math.sign(f) * Math.max(F_FLOOR, Math.abs(f));
  }

  /** Exner function and height of every layer, integrated up from the ground. */
  private pressure(from = 0, to = this.ny - 1): void {
    const { nx, ny, mu, th, q, phi, pi } = this;
    const n = nx * ny;
    for (let c = from * nx; c < (to + 1) * nx; c++) {
      const m = mu[c];
      let below = exner(PT + m);
      let h = 0;
      for (let k = 0; k < NZ; k++) {
        const id = c + k * n;
        const mid = exner(PT + sig[k] * m);
        const above = exner(PT + sigF[k + 1] * m);
        const thv = CP * th[id] * (1 + 0.608 * q[id]);
        h += thv * (below - mid);
        phi[id] = h;
        pi[id] = mid;
        h += thv * (mid - above);
        below = above;
      }
    }
  }

  /** Adds the pressure force to the wind tendencies. */
  private pressureForce(from = 0, to = this.ny - 1): void {
    const { nx, ny, th, q, phi, pi, dU, dV, dx, dy, xm1 } = this;
    const n = nx * ny;
    const half = 0.5 * CP;
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      const vb = k * nx * (ny + 1);
      for (let j = from; j <= to; j++) {
        const rx = 1 / dx[j];
        const ry = 1 / dy;
        const r = b + j * nx;
        for (let i = 0; i < nx; i++) {
          const c = r + i;
          const w = r + xm1[i];
          const tc = th[c] * (1 + 0.608 * q[c]);
          dU[c] -= rx * (phi[c] - phi[w] + half * (tc + th[w] * (1 + 0.608 * q[w])) * (pi[c] - pi[w]));
          if (j === from) continue;
          const s = c - nx;
          dV[vb + j * nx + i] -= ry * (phi[c] - phi[s] + half * (tc + th[s] * (1 + 0.608 * q[s])) * (pi[c] - pi[s]));
        }
      }
    }
  }

  /** Air passing through every side of every cell. */
  private massFlow(): void {
    const { nx, ny, mu, u, v, dMu, mfx, mfy, sd, dx, dy, cosC, cosF, xm1, xp1 } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    // Air through the sides of every cell, and what that leaves to pass up and down.
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < ny; j++) {
        const r = j * nx;
        for (let i = 0; i < nx; i++) {
          const c = r + i;
          mfx[c + k * n] = 0.5 * (mu[c] + mu[r + xm1[i]]) * u[c + k * n];
          if (j > 0) mfy[c + k * nxv] = 0.5 * (mu[c] + mu[c - nx]) * v[c + k * nxv] * cosF[j];
        }
      }
    }
    for (let j = 0; j < ny; j++) {
      const rx = 1 / dx[j];
      const ry = 1 / (dy * cosC[j]);
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const e = xp1[i] + j * nx;
        let sum = 0;
        // From the top down: sd holds the mass going down through each edge.
        sd[c + NZ * n] = 0;
        for (let k = NZ - 1; k >= 0; k--) {
          const kv = k * nxv;
          sum += dSig[k] * (rx * (mfx[e + k * n] - mfx[c + k * n]) + ry * (mfy[c + nx + kv] - mfy[c + kv]));
          sd[c + k * n] = -sum;
        }
        dMu[c] = -sum;
        for (let k = 0; k < NZ; k++) sd[c + k * n] += sigF[k] * sum;
        sd[c] = 0;
      }
    }

  }

  /**
   * Heat or vapour carried by the air: what leaves one cell enters the next.
   * Third-order upwind in space and time (Hundsdorfer and Trompert 1994).
   */
  private carry(a: Float32Array, upwind: boolean): void {
    const { nx, ny, dA, mu, dMu, sd, dt } = this;
    const n = nx * ny;
    for (let k = 0; k < NZ; k++) {
      this.sideFluxes(a, k);
      this.gather(dA, k);
    }
    // Up and down. Mass going down leaves through the lower edge of a layer.
    for (let k = 1; k < NZ; k++) {
      const up = k * n;
      const lo = up - n;
      const ru = 1 / dSig[k];
      const rl = 1 / dSig[k - 1];
      const rate = (2 * dt) / (dSig[k] + dSig[k - 1]);
      for (let c = 0; c < n; c++) {
        const s = sd[up + c];
        const x = a[up + c];
        const y = a[lo + c];
        // Share of the layer that passes in this step; vapour leans further to the side it comes from.
        const cr = Math.min(1, Math.max(-1, (s * rate) / mu[c]));
        const lean = upwind ? (s > 0 ? 0.35 + 0.65 * cr : -0.35 + 0.65 * cr) : cr;
        const f = 0.5 * s * (x + y + lean * (x - y));
        dA[up + c] -= ru * f;
        dA[lo + c] += rl * f;
      }
    }
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      for (let c = 0; c < n; c++) a[b + c] = (mu[c] * a[b + c] + dt * dA[b + c]) / (mu[c] + dt * dMu[c]);
    }
  }

  /** Flux of `a` through the west and south face of each cell of one layer. */
  private sideFluxes(a: Float32Array, k: number): void {
    const { nx, ny, mfx, mfy, fluxX, fluxY, dx, dy, cosF, dt } = this;
    const b = k * nx * ny;
    const kv = k * nx * (ny + 1);
    const perMass = 1 / this.meanMu;
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      const r = b + row;
      const cx = (dt / dx[j]) * perMass;
      let a0 = a[r + nx - 2];
      let a1 = a[r + nx - 1];
      let a2 = a[r];
      for (let i = 0; i < nx; i++) {
        const a3 = a[i + 1 < nx ? r + i + 1 : r];
        const s = mfx[r + i];
        const cr = Math.abs(s) * cx;
        const d0 = ((2 - cr) * (1 - cr)) * (1 / 6);
        const d1 = (1 - cr * cr) * (1 / 6);
        fluxX[row + i] = s * (s >= 0 ? a1 + d0 * (a2 - a1) + d1 * (a1 - a0) : a2 + d0 * (a1 - a2) + d1 * (a2 - a3));
        a0 = a1;
        a1 = a2;
        a2 = a3;
      }
      if (j === 0) continue;
      const s2 = j > 1 ? r - 2 * nx : r - nx;
      const s1 = r - nx;
      const n1 = j < ny - 1 ? r + nx : r;
      const v = kv + row;
      const cy = (dt / (dy * cosF[j])) * perMass;
      for (let i = 0; i < nx; i++) {
        const s = mfy[v + i];
        const lo = a[s1 + i];
        const hi = a[r + i];
        const cr = Math.abs(s) * cy;
        const d0 = ((2 - cr) * (1 - cr)) * (1 / 6);
        const d1 = (1 - cr * cr) * (1 / 6);
        fluxY[row + i] = s * (s >= 0 ? lo + d0 * (hi - lo) + d1 * (lo - a[s2 + i]) : hi + d0 * (lo - hi) + d1 * (hi - a[n1 + i]));
      }
    }
  }

  private gather(out: Float32Array, k: number): void {
    const { nx, ny, fluxX, fluxY, dx, dy, cosC } = this;
    const b = k * nx * ny;
    for (let j = 0; j < ny; j++) {
      const rx = 1 / dx[j];
      const ry = 1 / (dy * cosC[j]);
      const row = j * nx;
      for (let i = 0; i < nx; i++) {
        const c = row + i;
        const e = i + 1 < nx ? c + 1 : row;
        out[b + c] = -(rx * (fluxX[e] - fluxX[c]) + ry * (fluxY[c + nx] - fluxY[c]));
      }
    }
  }

  /** Carrying of the wind by itself, and the turning of the Earth, for one row of one layer. */
  private windRow(j: number, k: number): void {
    const { nx, ny, u, v, mu, sd, dx, dy, xm1, xm2, xp1, xp2 } = this;
    const gU = this.gU[0];
    const gV = this.gV[0];
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const b = k * n;
    const row = j * nx;
    const r = b + row;
    const vr = row + k * nxv;
    const rs = 0.5 / dSig[k];
    const up = k < NZ - 1;
    const down = k > 0;
    const sixth = 1 / 6;
    const rx = sixth / dx[j];
    const ry = sixth / dy;
    const f = this.fC[j];
    const tan = this.tanC[j];
    const s1 = j > 0 ? -nx : 0;
    const s2 = j > 1 ? -2 * nx : s1;
    const n1 = j < ny - 1 ? nx : 0;
    const n2 = j < ny - 2 ? 2 * nx : n1;
    for (let i = 0; i < nx; i++) {
      const c = r + i;
      const w = xm1[i];
      const m1 = r + w;
      const uc = u[c];
      const vc = 0.25 * (v[vr + i] + v[vr + w] + v[vr + nx + i] + v[vr + nx + w]);
      // Third-order upwind differences: smooth where the flow is, and no grid noise.
      const ux = uc >= 0
        ? 2 * u[r + xp1[i]] + 3 * uc - 6 * u[m1] + u[r + xm2[i]]
        : -2 * u[m1] - 3 * uc + 6 * u[r + xp1[i]] - u[r + xp2[i]];
      const uy = vc >= 0
        ? 2 * u[c + n1] + 3 * uc - 6 * u[c + s1] + u[c + s2]
        : -2 * u[c + s1] - 3 * uc + 6 * u[c + n1] - u[c + n2];
      let du = (f + uc * tan) * vc - uc * ux * rx - vc * uy * ry;
      const rm = rs / (mu[row + i] + mu[row + w]);
      if (down) du += rm * (sd[c] + sd[m1]) * (u[c - n] - uc);
      if (up) du += rm * (sd[c + n] + sd[m1 + n]) * (uc - u[c + n]);
      gU[c] = du;
    }
    if (j === 0) return;
    const ff = this.fF[j];
    const tanF = this.tanF[j];
    const rxF = sixth / (0.5 * (dx[j] + dx[j - 1]));
    const vS = j > 1 ? -nx : 0;
    const vS2 = j > 2 ? -2 * nx : vS;
    const vN2 = j < ny - 1 ? 2 * nx : nx;
    for (let i = 0; i < nx; i++) {
      const c = r + i;
      const e = r + xp1[i];
      const vi = vr + i;
      const vv = v[vi];
      const uv = 0.25 * (u[c] + u[e] + u[c - nx] + u[e - nx]);
      const vx = uv >= 0
        ? 2 * v[vr + xp1[i]] + 3 * vv - 6 * v[vr + xm1[i]] + v[vr + xm2[i]]
        : -2 * v[vr + xm1[i]] - 3 * vv + 6 * v[vr + xp1[i]] - v[vr + xp2[i]];
      const vy = vv >= 0
        ? 2 * v[vi + nx] + 3 * vv - 6 * v[vi + vS] + v[vi + vS2]
        : -2 * v[vi + vS] - 3 * vv + 6 * v[vi + nx] - v[vi + vN2];
      let dv = -(ff + uv * tanF) * uv - uv * vx * rxF - vv * vy * ry;
      const rn = rs / (mu[row + i] + mu[row + i - nx]);
      if (down) dv += rn * (sd[c] + sd[c - nx]) * (v[vi - nxv] - vv);
      if (up) dv += rn * (sd[c + n] + sd[c + n - nx]) * (vv - v[vi + nxv]);
      gV[vi] = dv;
    }
  }

  /**
   * One step of the flow. Pressure, heat and vapour move first, with the wind as
   * it is; the wind then answers to the new pressure. The carrying of the wind is
   * taken from this step and the two before it (Adams-Bashforth).
   */
  step(): void {
    this.makeRoom();
    const { nx, ny, mu, q, u, v, dMu, dU, dV, dt } = this;
    const n = nx * ny;
    this.gU.unshift(this.gU.pop()!);
    this.gV.unshift(this.gV.pop()!);
    let sum = 0;
    for (let c = 0; c < n; c++) sum += mu[c];
    this.meanMu = sum / n;
    this.massFlow();
    for (let k = 0; k < NZ; k++) for (let j = 0; j < ny; j++) this.windRow(j, k);
    this.carry(this.th, false);
    this.carry(q, true);
    this.carry(this.cloud, true);
    for (let c = 0; c < n; c++) mu[c] += dt * dMu[c];
    for (let i = 0; i < q.length; i++) if (q[i] < 1e-9) q[i] = 0;
    const { cloud } = this;
    for (let i = 0; i < cloud.length; i++) if (cloud[i] < 1e-9) cloud[i] = 0;
    this.pressure();
    dU.fill(0);
    dV.fill(0);
    this.pressureForce();
    this.known = Math.min(3, this.known + 1);
    const [a, b, c] = this.known === 3 ? [23 / 12, -16 / 12, 5 / 12] : this.known === 2 ? [1.5, -0.5, 0] : [1, 0, 0];
    this.push(u, dU, this.gU, a, b, c);
    this.push(v, dV, this.gV, a, b, c);
    // Weather made by hand can ask for more wind than the step allows. Weather of its own never does.
    if (this.used.size || this.nest) for (const w of [u, v]) for (let i = 0; i < w.length; i++) if (w[i] > MOST_WIND || w[i] < -MOST_WIND) w[i] = limit(w[i]);
    this.calmDivergence();
    this.time += dt;
    if (++this.steps % PHYS_EVERY === 0) {
      this.physics(dt * PHYS_EVERY);
      this.seasonIfDue();
      this.shapeIfDue();
    }
    if (this.nest) this.border();
  }

  private push(w: Float32Array, force: Float32Array, g: Float32Array[], a: number, b: number, c: number): void {
    const { dt } = this;
    const [g0, g1, g2] = g;
    for (let i = 0; i < w.length; i++) w[i] += dt * (force[i] + a * g0[i] + b * g1[i] + c * g2[i]);
  }

  /** Damps gravity waves, which carry noise and no weather. */
  private calmDivergence(): void {
    const { nx, ny, u, v, dx, dy, cosC, cosF, xm1, xp1, phi } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      const vb = k * nxv;
      // Stronger near the top, so waves do not come back down from the lid.
      const top = k >= NZ - 2 ? 3 : 1;
      for (let j = 0; j < ny; j++) {
        const ry = 1 / (dy * cosC[j]);
        for (let i = 0; i < nx; i++) {
          phi[i + j * nx] =
            (u[b + j * nx + xp1[i]] - u[b + j * nx + i]) / dx[j] +
            (v[vb + (j + 1) * nx + i] * cosF[j + 1] - v[vb + j * nx + i] * cosF[j]) * ry;
        }
      }
      for (let j = 0; j < ny; j++) {
        const nu = 0.02 * top * Math.min(dx[j], dy) ** 2;
        for (let i = 0; i < nx; i++) {
          const c = i + j * nx;
          u[b + c] += (nu / dx[j]) * (phi[c] - phi[xm1[i] + j * nx]);
          if (j > 0) v[vb + c] += (nu / dy) * (phi[c] - phi[c - nx]);
        }
      }
    }
  }

  /** Everything but the flow: ground, mixing, rain, thunderstorms, radiation, and the walls. */
  private physics(dt: number): void {
    const { nx, ny, mu, th, q, u, v, ts, wet, land, xm1, xp1, rainSum, rainRate } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const T = new Float64Array(NZ);
    const Q = new Float64Array(NZ);
    const C = new Float64Array(NZ);
    const P = new Float64Array(NZ);
    const E = new Float64Array(NZ);
    const dm = new Float64Array(NZ);
    const { cloud, fall } = this;
    const storms = this.time < this.stormUntil;
    /** Drag at each column, used for the wind afterwards. */
    const drag = this.phi;
    const keep = Math.exp(-dt / (2 * 3600));
    const { tuning } = this;
    const damp = tuning.moist / 100;
    const rough = tuning.friction / 100;
    /** Pull of the humidity toward a drier or moister climate. */
    const wetter = (Math.abs(damp - 1) * dt) / (2 * 86400);
    const turn = this.sunTurn();
    const across = (this.dLon * Math.PI) / 180;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const m = mu[c];
        let sheets = 0;
        for (let k = 0; k < NZ; k++) {
          P[k] = PT + sig[k] * m;
          E[k] = exner(P[k]);
          T[k] = th[c + k * n];
          Q[k] = q[c + k * n];
          C[k] = cloud[c + k * n];
          dm[k] = (dSig[k] * m) / G;
          sheets += C[k] * dm[k];
        }
        const open = 1 - SHADE * (1 - Math.exp(-sheets / SHADE_FROM));
        const ground = ts[c] + land[c] * open * this.swing(j, turn + (i + 0.5) * across);
        // Heat and vapour from the ground.
        const uu = 0.5 * (u[c] + u[xp1[i] + j * nx]);
        const vv = 0.5 * (v[c] + v[c + nx]);
        const speed = Math.hypot(uu, vv);
        const ps = PT + m;
        const thG = ground / exner(ps);
        const unstable = thG > T[0] ? 1 : 0.35;
        const rho = P[0] / (RD * T[0] * E[0]);
        const ex = (rho * (speed + 3) * (0.0012 + 0.0012 * land[c]) * unstable * dt) / dm[0];
        const f = ex / (1 + ex);
        T[0] += f * (thG - T[0]);
        const qG = qSat(ground, ps);
        if (qG * 0.98 > Q[0]) Q[0] += Math.min(1, wet[c] * damp) * f * (0.98 * qG - Q[0]);
        drag[c] = 1 / (1 + (rough * rho * (speed + 1) * (0.0013 + 0.0032 * land[c]) * dt) / dm[0]);
        // Turbulence near the ground, and overturning wherever warm air lies under cold.
        for (let pass = 0; pass < 2; pass++) {
          for (let k = 0; k < NZ - 1; k++) {
            const lift = T[k] * (1 + 0.608 * Q[k]) - T[k + 1] * (1 + 0.608 * Q[k + 1]);
            const rate = lift > 0 ? 1 : k < 3 ? 0.5 * (dt / 7200) * Math.min(2, speed / 8) : 0;
            if (rate <= 0) continue;
            const share = dm[k] / (dm[k] + dm[k + 1]);
            const mT = T[k] * share + T[k + 1] * (1 - share);
            const mQ = Q[k] * share + Q[k + 1] * (1 - share);
            T[k] += rate * (mT - T[k]);
            T[k + 1] += rate * (mT - T[k + 1]);
            Q[k] += rate * (mQ - Q[k]);
            Q[k + 1] += rate * (mQ - Q[k + 1]);
          }
        }
        // Where a storm simulation runs, its own storms count and not the guessed ones.
        const inside = storms ? this.stormShare[c] : 0;
        let rain = inside < 1 ? this.convect(T, Q, P, E, dm, dt, 1 - inside) : 0;
        if (rain > 0) {
          const up = Math.max(1, this.lifted.top - 1);
          C[up] += (ANVIL * rain) / dm[up];
          rain -= ANVIL * rain;
        }
        // Cloud where the air is saturated. It rains out, and the rain dries up in the air below.
        let sheet = 0;
        for (let k = NZ - 1; k >= 0; k--) {
          const t = T[k] * E[k];
          const qs = qSat(t, P[k]);
          const limit = k < 2 ? 0.98 : 0.94;
          const gain = (LV / CP) * ((qs * 4303) / ((t - 29.65) * (t - 29.65)));
          const over = (Q[k] - limit * qs) / (1 + limit * gain);
          // Above the limit vapour turns to cloud, below it cloud turns to vapour.
          const out = Math.max(over, -C[k]);
          C[k] += out;
          let heat = out;
          if (C[k] > 0) {
            const thick = C[k] / (k < 4 ? DRIZZLE_FROM : RAIN_FROM);
            const drops = C[k] * (1 - Math.exp(-dt * RAIN_OUT * (1 - Math.exp(-thick * thick))));
            C[k] -= drops;
            sheet += drops * dm[k];
          }
          const dry = -over - (out < 0 ? -out : 0);
          if (sheet > 0 && dry > 0) {
            const lost = Math.min((sheet / dm[k]) * Math.min(1, (1.6 * dSig[k] * dry) / (0.2 * qs + 1e-9)), 0.5 * dry);
            sheet -= lost * dm[k];
            heat -= lost;
          }
          Q[k] -= heat;
          T[k] += ((LV / CP) * heat) / E[k];
          // Rain falls at about 5 m/s, snow at 1.
          const speedDown = t > 273 ? 5 : 1.2;
          fall[c + k * n] = (sheet * RD * t) / (dt * speedDown * P[k]);
        }
        if (inside > 0) rain += this.stormHeat(T, Q, E, dm, Math.max(0, (this.stormRain[c] * dt) / 3600 - inside * sheet));
        rain += sheet;
        rainSum[c] += rain;
        rainRate[c] = rainRate[c] * keep + ((rain * 3600) / dt) * (1 - keep);
        // Radiation: a slow pull toward the season's climate, slower near the ground where the surface rules.
        for (let k = 0; k < NZ; k++) {
          const tau = (sig[k] > 0.75 ? 25 : 16) * 86400;
          th[c + k * n] = T[k] + (dt / tau) * (this.thClim[j + k * ny] - T[k]);
          if (wetter > 0) {
            const rh = Math.min(0.92, 0.78 * damp * Math.max(0.08, (sig[k] - 0.15) / 0.85));
            const aim = rh * qSat(T[k] * E[k], P[k]);
            if (aim > Q[k] === damp > 1) Q[k] += wetter * (aim - Q[k]);
          }
          q[c + k * n] = Q[k];
          cloud[c + k * n] = C[k];
        }
      }
    }
    const walls = wallRows(ny);
    // Friction of the ground, shared with the layers it stirs.
    for (let j = 0; j < ny; j++) {
      const edge = Math.min(j, ny - 1 - j);
      const wall = edge < walls && !this.nest ? (dt / 21600) * (1 - edge / walls) : 0;
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const dU = 0.5 * (drag[c] + drag[xm1[i] + j * nx]);
        u[c] *= dU;
        if (j > 0) v[c] *= 0.5 * (drag[c] + drag[c - nx]);
        for (let k = 0; k < 3; k++) {
          const mix = (k === 2 ? 0.12 : 0.3) * Math.min(1, dt / 1800);
          const a = c + k * n;
          const share = dSig[k] / (dSig[k] + dSig[k + 1]);
          const mu1 = u[a] * share + u[a + n] * (1 - share);
          u[a] += mix * (mu1 - u[a]);
          u[a + n] += mix * (mu1 - u[a + n]);
          if (j === 0) continue;
          const d = c + k * nxv;
          const mv = v[d] * share + v[d + nxv] * (1 - share);
          v[d] += mix * (mv - v[d]);
          v[d + nxv] += mix * (mv - v[d + nxv]);
        }
        // Weather that reaches a wall fades into the climate there.
        const lid = dt / (1.5 * 86400);
        for (let k = 0; k < NZ; k++) {
          const w = Math.min(1, wall + (k === NZ - 1 ? lid : 0));
          if (w === 0) continue;
          const id = c + k * n;
          u[id] += w * (this.uClim[j + k * ny] - u[id]);
          if (j > 0) v[c + k * nxv] -= w * v[c + k * nxv];
          if (wall > 0) th[id] += wall * (this.thClim[j + k * ny] - th[id]);
        }
      }
    }
  }

  /**
   * Heat and dry the air over a cell as the storms of the simulation inside did with `mm` of rain:
   * the vapour comes from the lower half of the air, the heat goes to the middle and upper part.
   */
  private stormHeat(T: Float64Array, Q: Float64Array, E: Float64Array, dm: Float64Array, mm: number): number {
    let have = 0;
    let weight = 0;
    for (let k = 0; k < 6; k++) have += Q[k] * dm[k];
    const wet = Math.min(mm, 0.15 * have);
    if (!(wet > 0)) return 0;
    for (let k = 0; k < 6; k++) Q[k] *= 1 - wet / have;
    const shape = (k: number) => Math.sin((Math.PI * (k - 1)) / 8);
    for (let k = 2; k < 9; k++) weight += shape(k) * dm[k];
    for (let k = 2; k < 9; k++) T[k] += ((LV / CP) * wet * shape(k)) / (weight * E[k]);
    return wet;
  }

  /**
   * The storm simulation inside tells what it has done. Without a report the model goes on alone.
   * `pace`: hours of weather that pass in one hour of the storm, which spreads its rain over that many.
   */
  stormInside(r: StormReport | null, pace = 1): void {
    if (r && pace !== 1) r = { ...r, rain: r.rain.map((x) => x / pace) };
    this.stormEdits++;
    this.stormShare.fill(0);
    this.stormRain.fill(0);
    this.stormUntil = r ? this.time + STORM_KEEPS * pace : -1;
    if (!r) return;
    const { nx, ny, dx, dy } = this;
    const perDeg = 111_195;
    if (dy < r.yExtent / r.n) return this.stormOver(r);
    const piece = (r.xExtent * r.yExtent) / (r.n * r.n);
    for (let b = 0; b < r.n; b++) {
      const lat = r.lat + (((b + 0.5) / r.n - 0.5) * r.yExtent) / perDeg;
      for (let a = 0; a < r.n; a++) {
        const lon = r.lon + (((a + 0.5) / r.n - 0.5) * r.xExtent) / (perDeg * Math.cos((r.lat * Math.PI) / 180));
        const at = this.locate(lon, lat);
        const x = at.x - 0.5;
        const y = at.y - 0.5;
        const i = Math.floor(x);
        const j = Math.floor(y);
        for (let q = 0; q < 4; q++) {
          const w = (q & 1 ? x - i : 1 - x + i) * (q & 2 ? y - j : 1 - y + j);
          const jj = Math.min(ny - 1, Math.max(0, j + (q >> 1)));
          const c = ((((i + (q & 1)) % nx) + nx) % nx) + jj * nx;
          const share = (w * piece) / (dx[jj] * dy);
          this.stormShare[c] += share;
          this.stormRain[c] += share * r.rain[a + b * r.n];
        }
      }
    }
    for (let c = 0; c < nx * ny; c++) {
      const s = this.stormShare[c];
      if (s <= 1) continue;
      this.stormRain[c] /= s;
      this.stormShare[c] = 1;
    }
  }

  /** The same where the report has larger pieces than the cells. */
  private stormOver(r: StormReport): void {
    const { nx, ny } = this;
    const perDeg = 111_195;
    for (let j = 0; j < ny; j++) {
      const y = ((this.lat0 + (j + 0.5) * this.dLat - r.lat) * perDeg) / r.yExtent + 0.5;
      if (y <= 0 || y >= 1) continue;
      const py = Math.min(r.n - 1, Math.max(0, y * r.n - 0.5));
      for (let i = 0; i < nx; i++) {
        const east = ((((this.lon0 + (i + 0.5) * this.dLon - r.lon + 180) % 360) + 360) % 360) - 180;
        const x = (east * perDeg * Math.cos((r.lat * Math.PI) / 180)) / r.xExtent + 0.5;
        if (x <= 0 || x >= 1) continue;
        this.stormShare[i + j * nx] = 1;
        this.stormRain[i + j * nx] = between(r.rain, r.n, 0, r.n, Math.min(r.n - 1.001, Math.max(0, x * r.n - 0.5)), py);
      }
    }
  }

  /** Goes up when something other than a step has changed the air, the climate or the ground. */
  edits = 0;
  /** The same for the ground and the climate alone. */
  groundEdits = 0;
  /** The same for what the storms inside report. */
  stormEdits = 0;

  /** Everything a step works on, for the twin of `step` on the graphics card (gpuChannel.ts). */
  parts() {
    const { mu, th, q, cloud, fall, u, v, rainSum, rainRate, ts, wet, land, stormShare, stormRain, thClim, uClim } = this;
    const { dx, dy, cosC, cosF, tanC, tanF, fC, fF, tuning, day1c, day1s, day2c, day2s } = this;
    return {
      air: { mu, th, q, cloud, fall, u, v, rainSum, rainRate },
      ground: { ts, wet, land }, storms: { stormShare, stormRain }, climate: { thClim, uClim },
      rows: { dx, cosC, cosF, tanC, tanF, fC, fF }, days: { day1c, day1s, day2c, day2s }, dy, tuning, steps: this.steps,
      bounded: this.used.size > 0 || !!this.nest, stormsUntil: this.stormUntil,
    };
  }

  /** The twin has taken this many steps, and its air is in the fields again. */
  stepped(count: number): void {
    this.steps += count;
    this.time += count * this.dt;
    this.known = 0;
  }

  /** Mean mass of the columns. */
  meanMass(): number {
    let sum = 0;
    for (const m of this.mu) sum += m;
    return sum / this.mu.length;
  }

  /** Steps until the climate moves on by a day; the twin stops there. */
  stepsToSeason(): number {
    const left = Math.max(1, Math.ceil(((Math.floor(this.time / 86400) + 1) * 86400 - this.time) / this.dt - 1e-9));
    return left + ((PHYS_EVERY - ((this.steps + left) % PHYS_EVERY)) % PHYS_EVERY);
  }

  /** Move the climate on once a day. */
  seasonIfDue(): void {
    if (Math.floor(this.time / 86400) !== this.seasonDay) this.setSeason();
  }

  /** Hour of the day at 0° of longitude. */
  utc(time = this.time): number {
    const { at, utc, rate } = this.sun;
    return ((((utc + (rate * (time - at)) / 3600) % 24) + 24) % 24);
  }

  /** Angle of the sun from noon at the western edge. */
  sunTurn(time = this.time): number {
    return 2 * Math.PI * (this.utc(time) / 24) + ((this.lon0 + 180) * Math.PI) / 180;
  }

  /** How much warmer than its mean for the day bare land is, K. `h` is the angle of the sun from noon. */
  private swing(j: number, h: number): number {
    return this.day1c[j] * Math.cos(h) + this.day1s[j] * Math.sin(h) + this.day2c[j] * Math.cos(2 * h) + this.day2s[j] * Math.sin(2 * h);
  }

  /**
   * Put the sun where it stands at this hour (at 0° of longitude). The weather stays; only the low air over
   * land becomes as much warmer or cooler as that hour asks for.
   */
  setSun(utc: number, rate = 1): void {
    const { nx, ny } = this;
    const turn = (h: number) => 2 * Math.PI * ((h - AIR_LAG) / 24);
    const was = turn(this.utc());
    const now = turn(utc);
    this.sun = { at: this.time, utc, rate };
    if (Math.abs(Math.sin((was - now) / 2)) < 1e-4) return;
    this.edits++;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        if (!this.land[c]) continue;
        const lon = ((this.lon0 + 180 + (i + 0.5) * this.dLon) * Math.PI) / 180;
        const warmer = this.land[c] * (this.swing(j, now + lon) - this.swing(j, was + lon));
        for (let k = 0; k < AIR_SWING.length; k++) this.th[c + k * nx * ny] += AIR_SWING[k] * warmer;
      }
    }
    this.known = 0;
  }

  /** Another month while the weather runs: the ground follows at once, the air in its own time. */
  setMonth(month: number): void {
    this.monthFrom = month - this.time / 86400 / MONTH_DAYS;
    this.setSeason();
  }

  /** Whether hand-made weather or a slider on its way needs a look every now and then. */
  needsShaping(): boolean {
    // Only the whole map works on what is made by hand.
    if (this.nest) return false;
    return this.held.length > 0 || this.tuning.storminess !== 100 || TUNING.some((t) => this.tuning[t.key] !== this.aim[t.key]);
  }

  /** Steps until that look is due; the twin stops there. */
  stepsToShape(): number {
    const left = Math.max(1, Math.ceil((this.shapedAt + SHAPE_EVERY - this.time) / this.dt));
    const at = this.steps + left;
    return left + ((PHYS_EVERY - (at % PHYS_EVERY)) % PHYS_EVERY);
  }

  /** What `step` does once in a while, for the twin. */
  shapeIfDue(): void {
    if (this.shapeDue()) this.keepShape();
  }

  shapeDue(): boolean {
    return this.time - this.shapedAt >= SHAPE_EVERY && this.needsShaping();
  }

  get sunRate(): number {
    return this.sun.rate;
  }

  private tRef = new Float64Array(NZ);
  private qRef = new Float64Array(NZ);

  /**
   * Showers and thunderstorms, which are far smaller than a cell. Where low air
   * can rise freely, the column is brought toward the state such storms leave
   * behind (Betts and Miller 1986, as simplified by Frierson 2007).
   * T is potential temperature. Returns the rain, mm.
   */
  private convect(T: Float64Array, Q: Float64Array, P: Float64Array, E: Float64Array, dm: Float64Array, dt: number, part: number): number {
    const { tRef, qRef } = this;
    const from = T[1] * (1 + 0.61 * Q[1]) > T[0] * (1 + 0.61 * Q[0]) + 1 ? 1 : 0;
    const cape = this.lift(T, Q, P, E, from);
    if (cape.j < 150 || cape.cin > 60) return 0;
    const share = part * (1 - Math.exp((-dt * this.tuning.convection) / 100 / (3 * 3600)));
    let dq = 0;
    let dh = 0;
    let mass = 0;
    for (let k = from; k <= cape.top; k++) {
      const t = tRef[k];
      qRef[k] = Math.min(0.78 * qSat(t, P[k]), 1);
      dq += (Q[k] - qRef[k]) * dm[k];
      dh += (t - T[k] * E[k]) * dm[k];
      mass += dm[k];
    }
    if (dq <= 0) return 0;
    // Heating and rain must match: shift the target temperature until they do.
    const fix = ((LV / CP) * dq - dh) / mass;
    const cap = Math.min(1, 6 / Math.max(6, Math.abs(fix)));
    for (let k = from; k <= cape.top; k++) {
      const t = T[k] * E[k];
      T[k] = (t + share * cap * (tRef[k] + fix - t)) / E[k];
      Q[k] += share * cap * (qRef[k] - Q[k]);
    }
    return share * cap * dq;
  }

  private lifted = { j: 0, cin: 0, top: 0 };

  /** Lift air from layer `from`; leaves its temperature on the way up in tRef. */
  private lift(T: Float64Array, Q: Float64Array, P: Float64Array, E: Float64Array, from: number) {
    const { tRef, lifted } = this;
    let t = T[from] * E[from];
    let qp = Q[from];
    let j = 0;
    let cin = 0;
    let best = 0;
    let top = from;
    let dip = 0;
    tRef[from] = t;
    for (let k = from + 1; k < NZ - 1; k++) {
      // Dry ascent, then condense what is too much. Two rounds are enough.
      t *= E[k] / E[k - 1];
      for (let r = 0; r < 2; r++) {
        const qs = qSat(t, P[k]);
        if (qp <= qs && r === 0) break;
        const out = (qp - qs) / (1 + ((LV * LV) / (CP * 461.5)) * (qs / (t * t)));
        qp -= out;
        t += (LV / CP) * out;
      }
      tRef[k] = t;
      const env = T[k] * E[k] * (1 + 0.608 * Q[k]);
      const gain = RD * (t * (1 + 0.608 * qp) - env) * Math.log(P[k - 1] / P[k]);
      j += gain;
      if (j < dip) dip = j;
      if (j - dip > best) {
        best = j - dip;
        cin = -dip;
        top = k;
      }
      if (gain < 0 && best > 0 && j - dip < best * 0.6) break;
    }
    lifted.j = best;
    lifted.cin = cin;
    lifted.top = top;
    return lifted;
  }

  /** Step until `until` seconds. */
  runTo(until: number): void {
    while (this.time < until - 1e-6) this.step();
  }

  /** False once numbers have gone out of any weather's range. */
  healthy(): boolean {
    for (let c = 0; c < this.mu.length; c += 7) {
      const m = this.mu[c];
      if (!(m > 80000 && m < 112000)) return false;
    }
    for (let c = 0; c < this.u.length; c += 13) if (!(Math.abs(this.u[c]) < 180)) return false;
    return true;
  }

  /** A copy to come back to with `restore`. */
  snapshot(): ModelSnapshot {
    const { mu, th, q, u, v, cloud, fall, rainRate, time, uClim, steps, shapedAt, monthFrom } = this;
    return {
      sun: { ...this.sun }, monthFrom,
      cloud: cloud.slice(), fall: fall.slice(),
      mu: mu.slice(), th: th.slice(), q: q.slice(), u: u.slice(), v: v.slice(), rainRate: rainRate.slice(), time,
      uClim: uClim.slice(), tuning: { ...this.tuning }, aim: { ...this.aim }, held: copyHeld(this.held), used: [...this.used], steps, shapedAt,
    };
  }

  restore(s: ModelSnapshot): void {
    for (const key of ["mu", "th", "q", "u", "v", "cloud", "fall", "rainRate"] as const) this[key].set(s[key]);
    this.uClim.set(s.uClim);
    this.time = s.time;
    this.steps = s.steps;
    this.shapedAt = s.shapedAt;
    this.held = copyHeld(s.held);
    this.used = new Set(s.used);
    this.aim = { ...s.aim };
    this.sun = { ...s.sun };
    this.monthFrom = s.monthFrom;
    this.edits++;
    this.tuning = { ...s.tuning };
    this.setSeason();
    this.known = 0;
    // Zero times a number that has run away is not zero.
    for (const g of [...this.gU, ...this.gV]) g.fill(0);
  }

  /** Hand-made pieces the model is still working on, where they are now. */
  working(): Piece[] {
    return copyHeld(this.held).map((h) => h.piece);
  }

  /** Where the sliders of the whole map are, or are going. */
  aims(): Tuning {
    return { ...this.aim };
  }

  busyShaping(): boolean {
    return this.held.length > 0;
  }

  /**
   * Weather made by hand. `pieces` is the whole list: new ones are added, known ones that
   * are still kept going take their new values, and those left out are let go.
   * `gently`: a storm is running inside, so nothing may jump.
   */
  shape(to: Shape, gently: boolean): void {
    this.aim = { ...to.tuning };
    // Rounds are counted from here, so that a replay has them at the same moments.
    this.shapedAt = this.time;
    if (!gently) this.tuneTo(this.aim);
    const known = new Map(this.held.map((h) => [h.piece.id, h]));
    this.held = [];
    for (const given of to.pieces) {
      const piece: Piece = { ...given, v: { ...given.v } };
      const old = known.get(piece.id);
      if (old) {
        this.held.push({ ...old, piece });
        continue;
      }
      if (this.used.has(piece.id)) continue;
      this.used.add(piece.id);
      const grow = gently ? Math.max(0.5, piece.v.grow) : piece.v.grow;
      piece.v.grow = grow;
      const before = this.strengths(piece);
      if (grow === 0) this.imprint(piece, partsOf(piece).parts.map(() => 1));
      if (grow > 0 || piece.v.keep > 0) this.held.push({ piece, born: this.time, before });
    }
    this.known = 0;
  }

  /** Once in a while: the sliders of the whole map, and the pieces that are kept going. */
  private keepShape(): void {
    const dt = this.time - this.shapedAt;
    this.shapedAt = this.time;
    const { tuning, aim } = this;
    if (TUNING.some((t) => tuning[t.key] !== aim[t.key])) {
      const next = { ...tuning };
      for (const { key, min, max } of TUNING) {
        const most = ((max - min) * dt) / TUNE_TIME;
        next[key] += Math.min(most, Math.max(-most, aim[key] - tuning[key]));
      }
      this.tuneTo(next);
    }
    if (this.tuning.storminess !== 100) this.stir(dt);
    for (const h of this.held) {
      const { piece } = h;
      const age = (this.time - h.born) / 3600;
      const full = piece.v.grow > 0 ? Math.min(1, age / piece.v.grow) : 1;
      if (piece.moves) this.drift(piece, dt);
      const now = this.strengths(piece);
      const scales = now.map((x, i) => Math.min(1, Math.max(0, full + h.before[i] - x)) * Math.min(1, dt / SHAPE_PULL));
      if (scales.some((x) => x > 0.002)) this.imprint(piece, scales);
    }
    this.held = this.held.filter((h) => this.time - h.born < (h.piece.v.grow + h.piece.v.keep) * 3600);
  }

  /** Move a piece with the wind of the middle air around it. */
  private drift(p: Piece, dt: number): void {
    const { nx } = this;
    const n = nx * this.ny;
    let u = 0;
    let v = 0;
    let weight = 0;
    this.around(p, (c, x, y, r) => {
      const w = Math.exp(-(x * x + y * y) / (r * r));
      for (const k of [2, 4, 6]) {
        u += w * this.u[c + k * n];
        v += w * this.v[c + k * nx * (this.ny + 1)];
        weight += w;
      }
    });
    if (!weight) return;
    const perDeg = 111_195;
    p.lon = ((((p.lon + ((u / weight) * dt) / (perDeg * Math.cos((p.lat * Math.PI) / 180)) + 180) % 360) + 360) % 360) - 180;
    const lat = Math.min(CHANNEL_LAT[1] - 4, Math.max(CHANNEL_LAT[0] + 3, Math.abs(p.lat + ((v / weight) * dt) / perDeg)));
    p.lat = this.south ? -lat : lat;
  }

  /** Visit the cells a piece touches, with their place seen from it: x along its direction, y to the left, m. */
  private around(p: Piece, visit: (c: number, x: number, y: number, radius: number) => void): void {
    const { nx, ny, dx } = this;
    const { radius } = partsOf(p);
    const far = 2.4 * radius;
    const a = ((90 - p.dir) * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    for (let j = 0; j < ny; j++) {
      const north = ((this.lat0 + (j + 0.5) * this.dLat - p.lat) * this.dy) / this.dLat;
      if (Math.abs(north) > far) continue;
      for (let i = 0; i < nx; i++) {
        const deg = ((((this.lon0 + (i + 0.5) * this.dLon - p.lon + 180) % 360) + 360) % 360) - 180;
        const east = (deg / this.dLon) * dx[j];
        if (Math.abs(east) > far) continue;
        visit(i + j * nx, east * cos + north * sin, north * cos - east * sin, radius);
      }
    }
  }

  /** How strongly the weather shows each part of a piece now: 1 is as much as the piece asks for. */
  private strengths(p: Piece): number[] {
    const n = this.nx * this.ny;
    const { parts } = partsOf(p);
    this.pressure();
    return parts.map((part) => {
      const heat = levels(part.heat);
      const humid = levels(part.humid);
      const size = heat.reduce((sum, x, k) => sum + x * x * dSig[k], 0);
      const wet = humid.reduce((sum, x, k) => sum + x * x * dSig[k], 0);
      let count = 0;
      let g1 = 0;
      let g2 = 0;
      let f1 = 0;
      let gf = 0;
      this.around(p, (c, x, y) => {
        const g = part.at(x, y);
        let f = 0;
        // Pressure tells most. Without it the heat does, and then the vapour.
        if (part.pa) f = this.mu[c] / part.pa;
        else if (size > 0) {
          for (let k = 0; k < NZ; k++) if (heat[k]) f += (dSig[k] * heat[k] * this.th[c + k * n] * this.pi[c + k * n]) / size;
        } else if (wet > 0) {
          for (let k = 0; k < NZ; k++) {
            if (!humid[k]) continue;
            const id = c + k * n;
            f += (dSig[k] * humid[k] * this.q[id]) / qSat(this.th[id] * this.pi[id], PT + sig[k] * this.mu[c]) / wet;
          }
        }
        count++;
        g1 += g;
        g2 += g * g;
        f1 += f;
        gf += g * f;
      });
      const spread = g2 - (g1 * g1) / Math.max(1, count);
      return spread > 1e-6 ? (gf - (g1 * f1) / count) / spread : 0;
    });
  }

  /** Change the air with `change`, keep its relative humidity, and give the wind what balances the change. */
  private alter(change: () => void, bend?: (c: number, speed: number, f: number) => number): Float32Array {
    const { nx, ny } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    this.edits++;
    this.prepareColumns();
    const wasU = this.dU.slice();
    const wasV = this.dV.slice();
    let before = 0;
    let after = 0;
    let area = 0;
    for (let c = 0; c < n; c++) before += this.mu[c] * this.cosC[(c / nx) | 0];
    change();
    // Air taken from one place goes to all others, so the mass stays.
    for (let c = 0; c < n; c++) {
      after += this.mu[c] * this.cosC[(c / nx) | 0];
      area += this.cosC[(c / nx) | 0];
    }
    const back = (before - after) / area;
    for (let c = 0; c < n; c++) this.mu[c] = Math.min(108000, Math.max(84000, this.mu[c] + back));
    for (let i = 0; i < this.q.length; i++) if (!(this.q[i] > 0)) this.q[i] = 0;
    this.prepareColumns();
    for (let i = 0; i < wasU.length; i++) this.dU[i] -= wasU[i];
    for (let i = 0; i < wasV.length; i++) this.dV[i] -= wasV[i];
    const du = new Float32Array(this.u.length);
    const dv = new Float32Array(this.v.length);
    this.balancedWind(du, dv);
    for (let k = 0; k < NZ; k++) {
      for (let c = 0; c < n; c++) {
        const a = c + k * n;
        const b = c + k * nxv;
        let share = 1;
        const speed = Math.hypot(du[a], dv[b]);
        if (bend && speed > 1) share = bend(c, speed, Math.abs(this.floorF(this.fC[(c / nx) | 0])));
        this.u[a] = limit(this.u[a] + du[a] * share);
        if (c >= nx) this.v[b] = limit(this.v[b] + dv[b] * share);
      }
    }
    this.known = 0;
    return du;
  }

  /** Warm one bit of air. Its relative humidity stays, and then changes by `humid`. */
  private warm(c: number, k: number, kelvin: number, humid: number): void {
    const id = c + k * this.nx * this.ny;
    const p = PT + sig[k] * this.mu[c];
    const e = exner(p);
    const t = this.th[id] * e;
    const old = qSat(t, p);
    // Nothing warmer than the hottest desert air, nor colder than the air over Antarctica.
    kelvin = Math.min(Math.max(0, 318 * Math.pow(p / 1e5, 0.19) - t), Math.max(Math.min(0, 185 - t), kelvin));
    const now = qSat(t + kelvin, p);
    this.th[id] += kelvin / e;
    const rh = this.q[id] / old;
    this.q[id] = Math.min(Math.max(0.026, this.q[id]), now * Math.max(0.01, Math.min(Math.max(rh, 0.93), rh + humid)));
  }

  /** Put a piece into the weather, each part times its scale. */
  private imprint(p: Piece, scales: number[]): void {
    const { parts, spin } = partsOf(p);
    const profile = parts.map((x) => ({ heat: levels(x.heat), humid: levels(x.humid) }));
    const reach = new Map<number, number>();
    this.alter(
      () => {
        this.around(p, (c, x, y) => {
          if (spin) reach.set(c, Math.hypot(x, y));
          // Nothing piles up against the walls of the model.
          const row = (c / this.nx) | 0;
          const free = Math.min(1, ((Math.min(row, this.ny - 1 - row) + 0.5) * this.dLat) / 8);
          let pa = 0;
          for (let m = 0; m < parts.length; m++) pa += free * scales[m] * parts[m].pa * parts[m].at(x, y);
          this.mu[c] += pa;
          for (let k = 0; k < NZ; k++) {
            let kelvin = 0;
            let humid = 0;
            for (let m = 0; m < parts.length; m++) {
              if (!scales[m]) continue;
              const g = free * scales[m] * parts[m].at(x, y);
              kelvin += g * profile[m].heat[k];
              humid += g * profile[m].humid[k];
            }
            if (Math.abs(kelvin) > 1e-4 || Math.abs(humid) > 1e-5) this.warm(c, k, kelvin, humid);
          }
        });
      },
      // Air in a tight curve needs less wind around a low, and more around a high.
      spin
        ? (c, speed, f) => {
            const r = Math.max(60e3, reach.get(c) ?? Infinity);
            const x = (4 * spin * speed) / (f * r);
            return Math.min(1.6, 2 / (1 + Math.sqrt(Math.max(0.05, 1 + x))));
          }
        : undefined,
    );
  }

  /** Climate of the ground and of the air for these sliders. */
  private setClimate(t: Tuning): void {
    const { nx, ny } = this;
    this.groundEdits++;
    this.tuning = { ...t };
    const pole = this.south ? -1 : 1;
    const row = (a: Float64Array, k: number, y: number) => {
      const yy = Math.min(ny - 1, Math.max(0, y));
      const j = Math.min(ny - 2, Math.floor(yy));
      return a[j + k * ny] + (a[j + 1 + k * ny] - a[j + k * ny]) * (yy - j);
    };
    const means = new Float64Array(ny);
    for (let c = 0; c < nx * ny; c++) means[(c / nx) | 0] += this.tsBase[c] / nx;
    const turn = (pole * TURN_LAT - this.lat0) / this.dLat - 0.5;
    const shift = (pole * t.track) / this.dLat;
    const tuned = (a: Float64Array, k: number, j: number) => row(a, k, turn) + (t.contrast / 100) * (row(a, k, j - shift) - row(a, k, turn));
    for (let k = 0; k < NZ; k++) {
      const p = PT + sig[k] * (101300 - PT);
      const aloft = step01((62000 - p) / 12000);
      for (let j = 0; j < ny; j++) this.thClim[j + k * ny] = tuned(this.thBase, k, j) + (t.temp + t.upper * aloft) / exner(p);
    }
    for (let j = 0; j < ny; j++) this.rowAdd[j] = tuned(means, 0, j) - means[j] + t.temp;
    for (let c = 0; c < nx * ny; c++) {
      const j = (c / nx) | 0;
      this.ts[c] = this.tsBase[c] + this.rowAdd[j] + t.land * this.land[c] + t.sea * (1 - this.land[c]);
    }
  }

  /** Bring climate and air from the sliders as they were to these. */
  private tuneTo(t: Tuning): void {
    const { nx, ny } = this;
    const n = nx * ny;
    const old = this.tuning;
    if (TUNING.every(({ key }) => old[key] === t[key])) return;
    const was = this.thClim.slice();
    this.setClimate(t);
    const humid = (0.5 * (t.moist - old.moist)) / 100;
    const du = this.alter(() => {
      for (let k = 0; k < NZ; k++) {
        const ex = exner(PT + sig[k] * (101300 - PT));
        for (let c = 0; c < n; c++) {
          const j = (c / nx) | 0;
          const kelvin = (this.thClim[j + k * ny] - was[j + k * ny]) * ex;
          const rh = humid * Math.max(0.08, (sig[k] - 0.15) / 0.85);
          if (kelvin || rh) this.warm(c, k, kelvin, rh);
        }
      }
    });
    for (let i = 0; i < du.length; i++) this.uClim[((i / nx) | 0) % ny + ((i / n) | 0) * ny] += du[i] / nx;
    if (t.storminess !== old.storminess) this.scaleWaves(Math.min(6, Math.max(15, t.storminess) / Math.max(15, old.storminess)));
  }

  /** Let highs and lows fade, or grow while they are not extreme yet. */
  private stir(dt: number): void {
    const more = this.tuning.storminess / 100 - 1;
    if (more > 0) {
      let sum = 0;
      let mean = 0;
      for (const m of this.mu) mean += m / this.mu.length;
      for (const m of this.mu) sum += (m - mean) ** 2 / this.mu.length;
      if (sum > 1500 ** 2) return;
    }
    this.scaleWaves(1 + (more * dt) / ((more < 0 ? 2 : 6) * 86400));
  }

  /** Everything that differs from the mean of its circle of latitude, times `s`. */
  private scaleWaves(s: number): void {
    const { nx, ny } = this;
    this.edits++;
    for (const a of [this.mu, this.th, this.q, this.u, this.v]) {
      for (let r = 0; r < a.length; r += nx) {
        let mean = 0;
        for (let i = r; i < r + nx; i++) mean += a[i] / nx;
        for (let i = r; i < r + nx; i++) a[i] = mean + (a[i] - mean) * s;
      }
    }
    for (let c = 0; c < nx * ny; c++) this.mu[c] = Math.min(108000, Math.max(84000, this.mu[c]));
    for (let i = 0; i < this.u.length; i++) this.u[i] = limit(this.u[i]);
    for (let i = 0; i < this.v.length; i++) this.v[i] = limit(this.v[i]);
    for (let i = 0; i < this.q.length; i++) if (this.q[i] < 0) this.q[i] = 0;
    this.known = 0;
  }

  /** Let go of everything that is still being worked on. */
  letGo(): void {
    this.held = [];
    this.aim = { ...this.tuning };
  }

  /** Continue the weather of a coarser model on this grid. */
  takeFrom(o: ChannelModel): void {
    const { nx, ny } = this;
    const n = nx * ny;
    const no = o.nx * o.ny;
    const read = (a: Float32Array, base: number, rows: number, x: number, y: number) => between(a, o.nx, base, rows, x, y);
    const { ox, oy, sx, sy } = this.within(o);
    for (let j = 0; j <= ny; j++) {
      const yc = oy + (j + 0.5) * sy - 0.5;
      const yf = oy + j * sy;
      for (let i = 0; i < nx; i++) {
        const xc = ox + (i + 0.5) * sx - 0.5;
        const xf = ox + i * sx;
        const c = i + j * nx;
        if (j < ny) {
          this.mu[c] = read(o.mu, 0, o.ny, xc, yc);
          this.rainRate[c] = read(o.rainRate, 0, o.ny, xc, yc);
        }
        for (let k = 0; k < NZ; k++) {
          if (j < ny) {
            this.th[c + k * n] = read(o.th, k * no, o.ny, xc, yc);
            this.q[c + k * n] = read(o.q, k * no, o.ny, xc, yc);
            this.cloud[c + k * n] = read(o.cloud, k * no, o.ny, xc, yc);
            this.u[c + k * n] = read(o.u, k * no, o.ny, xf, yc);
          }
          this.v[c + k * nx * (ny + 1)] =
            !this.nest && (j === 0 || j === ny) ? 0 : read(o.v, k * o.nx * (o.ny + 1), o.ny + 1, xc, yf);
        }
      }
    }
    this.time = o.time;
    this.tuning = { ...o.tuning };
    this.aim = { ...o.aim };
    this.held = copyHeld(o.held);
    this.used = new Set(o.used);
    this.shapedAt = o.shapedAt;
    this.sun = { ...o.sun };
    this.monthFrom = o.monthFrom;
    if (this.nest) {
      // Only the whole map works on what is made by hand.
      this.held = [];
      this.followRoot();
    } else this.setSeason();
    this.edits++;
    this.known = 0;
  }

  /** Grid position of a place. */
  private locate(lon: number, lat: number): { x: number; y: number } {
    if (this.nest) {
      const half = (this.nx * this.dLon) / 2;
      const x = ((((lon - this.lon0 - half + 180) % 360) + 360) % 360) - 180 + half;
      return {
        x: Math.min(this.nx - 1.01, Math.max(1.01, x / this.dLon)),
        y: Math.min(this.ny - 1.01, Math.max(1.01, (lat - this.lat0) / this.dLat)),
      };
    }
    return {
      x: ((((lon + 180) % 360) + 360) % 360) / this.dLon,
      y: Math.min(this.ny - 1.01, Math.max(1.01, (lat - this.lat0) / this.dLat)),
    };
  }

  /** Get ready for a round of `column` calls: heights and pressure forces of this moment, in these rows. */
  prepareColumns(rows: [number, number] = [0, this.ny - 1]): void {
    const { nx, ny } = this;
    const [from, to] = rows;
    this.pressure(from, to);
    for (let k = 0; k < NZ; k++) {
      this.dU.fill(0, nx * (k * ny + from), nx * (k * ny + to + 1));
      this.dV.fill(0, nx * (k * (ny + 1) + from), nx * (k * (ny + 1) + to + 2));
    }
    this.pressureForce(from, to);
  }

  /** Rows of cells that the columns between two latitudes need. */
  rowsFor(south: number, north: number): [number, number] {
    const row = (lat: number) => Math.floor((lat - this.lat0) / this.dLat);
    return [Math.min(this.ny - 4, Math.max(0, row(south) - 3)), Math.max(3, Math.min(this.ny - 1, row(north) + 3))];
  }

  /** The air over a place. Call `prepareColumns` first. */
  column(lon: number, lat: number): ModelColumn {
    const { nx, ny } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const { x, y } = this.locate(lon, lat);
    const read = (a: Float32Array, base: number, px: number, py: number) => {
      const j = Math.min(ny - 2, Math.max(0, Math.floor(py)));
      const fy = Math.min(1, Math.max(0, py - j));
      const fl = Math.floor(px);
      const fx = px - fl;
      const i = ((fl % nx) + nx) % nx;
      const e = (i + 1) % nx;
      const at = base + j * nx;
      return (a[at + i] * (1 - fx) + a[at + e] * fx) * (1 - fy) + (a[at + nx + i] * (1 - fx) + a[at + nx + e] * fx) * fy;
    };
    const f = this.floorF(2 * OMEGA * Math.sin((lat * Math.PI) / 180));
    const make = () => new Float64Array(NZ);
    const out: ModelColumn = {
      ps: PT + read(this.mu, 0, x - 0.5, y - 0.5),
      z: make(), p: make(), theta: make(), q: make(), u: make(), v: make(), ug: make(), vg: make(),
      cloud: make(), fall: make(),
    };
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      out.z[k] = read(this.phi, b, x - 0.5, y - 0.5) / G;
      out.p[k] = PT + sig[k] * (out.ps - PT);
      out.theta[k] = read(this.th, b, x - 0.5, y - 0.5);
      out.q[k] = read(this.q, b, x - 0.5, y - 0.5);
      out.cloud[k] = read(this.cloud, b, x - 0.5, y - 0.5);
      out.fall[k] = read(this.fall, b, x - 0.5, y - 0.5);
      out.u[k] = read(this.u, b, x, y - 0.5);
      out.v[k] = read(this.v, k * nxv, x - 0.5, y);
      out.ug[k] = read(this.dV, k * nxv, x - 0.5, y) / f;
      out.vg[k] = -read(this.dU, b, x, y - 0.5) / f;
    }
    return out;
  }

  /** Fields for the map, from one of every so many cells each way. */
  maps(every = 1): ModelMaps {
    const { nx, ny, mu, th, q, u, v, xp1 } = this;
    const n = nx * ny;
    const mx = nx / every;
    const nxv = nx * (ny + 1);
    const f = () => new Float32Array((mx * ny) / every);
    const m: ModelMaps = {
      mslp: f(), t2: f(), t850: f(), z500: f(), rain: f(), cloud: f(),
      u10: f(), v10: f(), u250: f(), v250: f(), cape: f(),
    };
    this.pressure();
    const T = new Float64Array(NZ);
    const Q = new Float64Array(NZ);
    const P = new Float64Array(NZ);
    const E = new Float64Array(NZ);
    for (let o = 0; o < m.rain.length; o++) {
      const i = (o % mx) * every;
      const c = i + Math.floor(o / mx) * every * nx;
      m.rain[o] = this.rainRate[c];
      const e = c - i + xp1[i];
      let clear = 1;
      for (let k = 0; k < NZ; k++) {
        P[k] = PT + sig[k] * mu[c];
        E[k] = this.pi[c + k * n];
        T[k] = th[c + k * n];
        Q[k] = q[c + k * n];
        const rh = Q[k] / qSat(T[k] * E[k], P[k]);
        // Whole sheets of cloud, and broken cloud in air that is only close to making them.
        const sheet = 1 - Math.exp((-this.cloud[c + k * n] * dSig[k] * mu[c]) / (G * 0.03));
        const broken = k > 0 && k < NZ - 2 ? 0.45 * Math.min(1, Math.max(0, (rh - 0.76) / 0.2)) ** 2 : 0;
        clear *= 1 - Math.max(sheet, broken);
      }
      m.cloud[o] = 1 - clear;
      m.mslp[o] = (PT + mu[c]) / 100;
      m.t2[o] = T[0] * exner(PT + mu[c]) - 273.15;
      const level = (p: number) => {
        let k = 0;
        while (k < NZ - 2 && P[k + 1] > p) k++;
        return { k, w: Math.min(1.5, Math.max(-0.5, Math.log(P[k] / p) / Math.log(P[k] / P[k + 1]))) };
      };
      const a = level(85000);
      m.t850[o] = T[a.k] * E[a.k] * (1 - a.w) + T[a.k + 1] * E[a.k + 1] * a.w - 273.15;
      const b = level(50000);
      m.z500[o] = (this.phi[c + b.k * n] * (1 - b.w) + this.phi[c + (b.k + 1) * n] * b.w) / G;
      const h = level(25000);
      const uAt = (k: number) => 0.5 * (u[c + k * n] + u[e + k * n]);
      const vAt = (k: number) => 0.5 * (v[c + k * nxv] + v[c + nx + k * nxv]);
      m.u250[o] = uAt(h.k) * (1 - h.w) + uAt(h.k + 1) * h.w;
      m.v250[o] = vAt(h.k) * (1 - h.w) + vAt(h.k + 1) * h.w;
      m.u10[o] = uAt(0) * 0.8;
      m.v10[o] = vAt(0) * 0.8;
      m.cape[o] = this.lift(T, Q, P, E, 0).j;
    }
    return m;
  }

  /** Totals for the tests. */
  budget(): { mass: number; minP: number; maxP: number; maxWind: number; rainMmDay: number } {
    let mass = 0;
    let area = 0;
    let minP = Infinity;
    let maxP = -Infinity;
    let rain = 0;
    for (let c = 0; c < this.mu.length; c++) {
      const w = this.cosC[Math.floor(c / this.nx)];
      mass += this.mu[c] * w;
      rain += this.rainSum[c] * w;
      area += w;
      minP = Math.min(minP, this.mu[c]);
      maxP = Math.max(maxP, this.mu[c]);
    }
    let maxWind = 0;
    for (const x of this.u) maxWind = Math.max(maxWind, Math.abs(x));
    return {
      mass: mass / area,
      minP: (minP + PT) / 100,
      maxP: (maxP + PT) / 100,
      maxWind,
      rainMmDay: (rain / area / Math.max(1, this.time)) * 86400,
    };
  }
}
