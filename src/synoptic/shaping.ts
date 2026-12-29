/**
 * Weather made by hand: what can be put on the map and which sliders it has. The model
 * (ChannelModel.shape) turns each piece into pressure, heat, moisture and the wind in balance.
 */

export interface Slider {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  /** Value of a new piece, or of weather that is left alone. */
  start: number;
  unit: string;
  title?: string;
}

export type PieceKind =
  | "low" | "high" | "cyclone" | "front" | "dryline" | "jet" | "lowjet" | "trough" | "ridge"
  | "warm" | "cold" | "moist" | "dry";

/** One piece of hand-made weather. */
export interface Piece {
  id: number;
  kind: PieceKind;
  lon: number;
  lat: number;
  /** Compass direction the piece points to, degrees: along a front, downwind for a jet. */
  dir: number;
  /** Goes along with the wind while it is kept going. */
  moves: boolean;
  /** Slider values by key. */
  v: Record<string, number>;
}

export interface PieceInfo {
  kind: PieceKind;
  label: string;
  title: string;
  group: string;
  /** Drawn as a line that is dragged out, not as a round patch. */
  line: boolean;
  moves: boolean;
  color: string;
  sliders: Slider[];
}

const s = (key: string, label: string, min: number, max: number, step: number, start: number, unit: string, title?: string): Slider =>
  ({ key, label, min, max, step, start, unit, title });

const size = (start: number, min = 300, max = 2500) => s("size", "Radius", min, max, 50, start, "km");
const stretch = s("stretch", "Stretch", 1, 3, 0.1, 1, "×", "Longer in the direction it points to");
const moist = (start: number) => s("moist", "Moisture", -60, 60, 5, start, "%", "Relative humidity added to or taken from the lower half of the air");
const top = (start: number) => s("top", "Reaches up to", 1, 12, 0.5, start, "km");
const time = (keep: number) => [
  s("grow", "Builds up over", 0, 48, 1, 0, "h", "At 0 it is there at once"),
  s("keep", "Kept going for", 0, 168, 6, keep, "h", "Afterwards the weather does with it what it likes"),
];
const line = (length: number, width: number) => [
  s("length", "Length", 400, 6000, 100, length, "km"),
  s("width", "Width", 100, 1500, 50, width, "km"),
];

export const PIECES: PieceInfo[] = [
  {
    kind: "low", label: "Low", title: "Falling pressure, wind around it, cloud and rain", group: "Pressure", line: false, moves: true, color: "#ff8f80",
    sliders: [
      s("strength", "Depth", 1, 50, 1, 16, "hPa"), size(900, 300, 2000), stretch,
      s("reach", "Strength aloft", 0, 150, 5, 100, "%", "0: a low near the ground only. 100: as strong high up. More: a cold low that is strongest aloft"),
      s("contrast", "Warm and cold side", 0, 15, 0.5, 5, "K", "Warm air east of it and cold air west of it, from which fronts form"),
      moist(20), ...time(0),
    ],
  },
  {
    kind: "high", label: "High", title: "Rising pressure and calm, dry weather. Kept going for days it blocks the way of lows", group: "Pressure", line: false, moves: false, color: "#8cc8f2",
    sliders: [
      s("strength", "Strength", 1, 40, 1, 14, "hPa"), size(1300, 300, 2000), stretch,
      s("reach", "Strength aloft", 0, 150, 5, 100, "%"), moist(-20), ...time(0),
    ],
  },
  {
    kind: "cyclone", label: "Tropical cyclone", title: "A deep, warm low. The eye itself is far smaller than a cell of the map", group: "Pressure", line: false, moves: true, color: "#ff6fae",
    sliders: [
      s("category", "Category", 1, 5, 1, 3, ""), size(450, 300, 900), moist(30), ...time(48),
    ],
  },
  {
    kind: "front", label: "Front", title: "A sharp step between cold and warm air. The wind decides which way it goes", group: "Fronts", line: true, moves: true, color: "#c9a2ff",
    sliders: [
      s("contrast", "Temperature step", -20, 20, 0.5, 9, "K", "Below 0 the cold air lies on the other side"),
      s("humid", "Humidity step", 0, 60, 5, 15, "%", "The warm side is moister"),
      s("trough", "Pressure dip along it", 0, 12, 0.5, 4, "hPa"), ...line(2200, 250), top(4), ...time(0),
    ],
  },
  {
    kind: "dryline", label: "Dry line", title: "Moist air beside dry air, where storms like to start", group: "Fronts", line: true, moves: false, color: "#d9a55f",
    sliders: [
      s("humid", "Humidity step", -80, 80, 5, 40, "%", "Below 0 the dry air lies on the other side"),
      s("contrast", "Dry side warmer by", 0, 10, 0.5, 3, "K"),
      s("trough", "Pressure dip along it", 0, 10, 0.5, 2, "hPa"), ...line(1200, 200), top(3), ...time(0),
    ],
  },
  {
    kind: "jet", label: "Jet stream", title: "A band of strong wind high up, with the cold and warm air that carry it", group: "Wind", line: true, moves: false, color: "#6fe0c0",
    sliders: [s("speed", "Wind added", 5, 70, 1, 30, "m/s"), s("height", "Strongest at", 5, 12, 0.5, 10, "km"), ...line(3500, 500), ...time(0)],
  },
  {
    kind: "lowjet", label: "Low-level jet", title: "A stream of wind in the lowest 2 km that feeds storms", group: "Wind", line: true, moves: false, color: "#a7e070",
    sliders: [
      s("speed", "Wind added", 2, 35, 1, 14, "m/s"), moist(20), s("warm", "Warmth it brings", -10, 10, 0.5, 2, "K"),
      ...line(1800, 350), ...time(12),
    ],
  },
  {
    kind: "trough", label: "Upper trough", title: "Cold air aloft: the wind high up bends around it and storms grow taller ahead of it", group: "Upper air", line: false, moves: true, color: "#8f9cff",
    sliders: [s("strength", "Depth at 5.5 km", 20, 400, 10, 140, "m"), size(1000), stretch, ...time(0)],
  },
  {
    kind: "ridge", label: "Upper ridge", title: "Warm air aloft that keeps storms down", group: "Upper air", line: false, moves: true, color: "#ffc27a",
    sliders: [s("strength", "Height at 5.5 km", 20, 400, 10, 120, "m"), size(1200), stretch, ...time(0)],
  },
  ...([
    ["warm", "Warm air", 8, 0, "#ff9d5c"], ["cold", "Cold air", -8, 0, "#6cb0ff"],
    ["moist", "Moist air", 0, 35, "#5fd0a0"], ["dry", "Dry air", 0, -35, "#d8bd74"],
  ] as const).map(([kind, label, heat, rh, color]): PieceInfo => ({
    kind, label, title: "A patch of other air, as large and as deep as you like", group: "Air", line: false, moves: true, color,
    sliders: [
      s("heat", "Temperature", -25, 25, 0.5, heat, "K"), s("moist", "Humidity", -80, 80, 5, rh, "%"),
      size(1000), stretch, top(heat ? 5 : 3), ...time(0),
    ],
  })),
];

export const pieceInfo = (kind: PieceKind): PieceInfo => PIECES.find((p) => p.kind === kind)!;

/** Sliders for the weather of the whole map. */
export const TUNING: (Slider & { group: string })[] = [
  { ...s("temp", "Air temperature", -20, 20, 0.5, 0, "K", "All air, sea and land warmer or colder"), group: "Temperature" },
  { ...s("sea", "Sea temperature", -10, 10, 0.5, 0, "K", "The air answers over a day or two"), group: "Temperature" },
  { ...s("land", "Land temperature", -20, 20, 0.5, 0, "K", "The air answers over a day or two"), group: "Temperature" },
  { ...s("upper", "Upper-air temperature", -10, 10, 0.5, 0, "K", "Colder air aloft makes storms stronger"), group: "Temperature" },
  { ...s("moist", "Precipitation", 0, 200, 5, 100, "%", "Moisture in the air and from the ground"), group: "Rain and storms" },
  { ...s("convection", "Thunderstorm rain", 0, 300, 10, 100, "%", "How fast storms use up energy. Less leaves more storm energy for your area"), group: "Rain and storms" },
  { ...s("storminess", "Variability", 0, 200, 5, 100, "%", "How strongly highs and lows stand out"), group: "Highs, lows and jet" },
  { ...s("contrast", "Tropics to pole contrast", 40, 170, 5, 100, "%", "A stronger contrast drives a stronger jet stream and deeper lows"), group: "Highs, lows and jet" },
  { ...s("track", "Storm track", -12, 12, 1, 0, "°", "Above 0 moves the jet stream toward the pole"), group: "Highs, lows and jet" },
  { ...s("friction", "Ground friction", 0, 300, 10, 100, "%", "Less lets lows live longer"), group: "Highs, lows and jet" },
];
export type Tuning = Record<string, number>;

export const neutral = (): Tuning => Object.fromEntries(TUNING.map((t) => [t.key, t.start]));
export const isNeutral = (t: Tuning): boolean => TUNING.every((x) => t[x.key] === x.start);

export interface Shape {
  tuning: Tuning;
  pieces: Piece[];
}

/** A change to the weather at an hour, for saved runs. */
export interface ShapeEvent extends Shape {
  hour: number;
  /** Made while a storm ran inside, so it came in slowly. */
  gently: boolean;
}

export const MOST_PIECES = 40;

let lastId = Date.now() % 1e9;

export function newPiece(kind: PieceKind, lon: number, lat: number, dir = 90): Piece {
  const info = pieceInfo(kind);
  return {
    id: ++lastId, kind, lon, lat, dir, moves: info.moves,
    v: Object.fromEntries(info.sliders.map((x) => [x.key, x.start])),
  };
}

const within = (x: unknown, r: Slider): number =>
  typeof x === "number" && Number.isFinite(x) ? Math.min(r.max, Math.max(r.min, x)) : r.start;

/** Events of a save, with every number in its bounds. */
export function readEvents(x: unknown): ShapeEvent[] {
  if (!Array.isArray(x)) return [];
  const out: ShapeEvent[] = [];
  for (const e of x.slice(0, 500) as Record<string, unknown>[]) {
    if (typeof e !== "object" || e === null || typeof e.hour !== "number" || !Number.isFinite(e.hour)) continue;
    const t = (e.tuning ?? {}) as Record<string, unknown>;
    const pieces: Piece[] = [];
    for (const p of (Array.isArray(e.pieces) ? e.pieces : []).slice(0, MOST_PIECES) as Record<string, unknown>[]) {
      const info = PIECES.find((i) => i.kind === p?.kind);
      if (!info) continue;
      const v = (p.v ?? {}) as Record<string, unknown>;
      const num = (n: unknown, or: number) => (typeof n === "number" && Number.isFinite(n) ? n : or);
      pieces.push({
        id: num(p.id, ++lastId), kind: info.kind, lon: num(p.lon, 0), lat: Math.min(72, Math.max(-72, num(p.lat, 40))),
        dir: num(p.dir, 90), moves: p.moves === true, v: Object.fromEntries(info.sliders.map((r) => [r.key, within(v[r.key], r)])),
      });
    }
    out.push({ hour: Math.max(0, e.hour), gently: e.gently === true, tuning: Object.fromEntries(TUNING.map((r) => [r.key, within(t[r.key], r)])), pieces });
  }
  return out.sort((a, b) => a.hour - b.hour);
}

const KM = 111.195;

/** A place some way east of and toward the pole from another. */
function off(lon: number, lat: number, east: number, pole: number): { lon: number; lat: number } {
  const sign = lat < 0 ? -1 : 1;
  const to = sign * Math.min(66, Math.max(16, Math.abs(lat) + pole / KM));
  return { lon: ((((lon + east / (KM * Math.cos((to * Math.PI) / 180)) + 180) % 360) + 360) % 360) - 180, lat: to };
}

export interface Pattern {
  id: string;
  label: string;
  title: string;
  /** Pieces around the area: kind, km east, km toward the pole, direction as in the northern hemisphere, sliders. */
  pieces: [PieceKind, number, number, number, Record<string, number>][];
}

export const PATTERNS: Pattern[] = [
  {
    id: "outbreak", label: "Supercell outbreak", title: "Warm, moist air at your area under a strong jet, with a low and a dry line to the west",
    pieces: [
      ["low", -900, 500, 90, { strength: 18, size: 900, contrast: 6 }],
      ["moist", 100, -100, 0, { heat: 5, moist: 45, size: 900, top: 2 }],
      ["dryline", -500, -100, 0, { humid: 50, length: 1400 }],
      ["trough", -1000, 200, 0, { strength: 100, size: 900 }],
      ["jet", -200, 100, 60, { speed: 32, length: 3000 }],
      ["lowjet", 50, -300, 350, { speed: 10, moist: 25 }],
    ],
  },
  {
    id: "squall", label: "Squall line front", title: "A sharp cold front coming in from the west",
    pieces: [
      ["low", -500, 1000, 90, { strength: 22, size: 1100, contrast: 6 }],
      ["front", -350, 0, 25, { contrast: 13, humid: 25, trough: 6, length: 2200 }],
      ["moist", 350, -100, 0, { heat: 3, moist: 35, size: 800, top: 2.5 }],
      ["jet", -300, 200, 50, { speed: 25 }],
    ],
  },
  {
    id: "cold", label: "Cold outbreak", title: "Polar air pours toward the equator between a high and a deep low",
    pieces: [
      ["high", -1300, 300, 90, { strength: 22, size: 1300 }],
      ["low", 1200, 500, 90, { strength: 24, size: 1000 }],
      ["cold", -100, 300, 0, { heat: -14, size: 1200, top: 5 }],
      ["trough", 100, 200, 0, { strength: 120 }],
    ],
  },
  {
    id: "heat", label: "Heat wave", title: "A strong ridge that stays for days, hot and dry",
    pieces: [
      ["ridge", 0, 300, 90, { strength: 130, size: 1500, keep: 96 }],
      ["warm", 0, 0, 0, { heat: 10, moist: -20, size: 1200, top: 4, keep: 48 }],
      ["high", 300, 500, 90, { strength: 8, size: 1400, keep: 96 }],
    ],
  },
  {
    id: "coast", label: "Deep coastal low", title: "A fast-deepening low close to your area, with heavy rain and gales",
    pieces: [
      ["low", 350, -150, 60, { strength: 26, size: 650, contrast: 8, moist: 40, reach: 80 }],
      ["trough", -300, 0, 0, { strength: 110, size: 800 }],
      ["high", 300, 1300, 90, { strength: 14, size: 1300 }],
    ],
  },
  {
    id: "cyclone", label: "Tropical cyclone nearby", title: "A strong cyclone on the side of the equator, kept going for three days",
    pieces: [["cyclone", 600, -600, 0, { category: 4, keep: 72 }]],
  },
  {
    id: "block", label: "Blocking high", title: "A high toward the pole and a low toward the equator hold the weather in place",
    pieces: [
      ["high", 0, 1500, 90, { strength: 22, size: 1300, keep: 120 }],
      ["low", 0, -200, 90, { strength: 10, size: 800, reach: 140, contrast: 0, keep: 72 }],
    ],
  },
];

/** The pieces of a pattern around a place. South of the equator the pattern is mirrored. */
export function patternPieces(id: string, lon: number, lat: number): Piece[] {
  const pattern = PATTERNS.find((p) => p.id === id);
  if (!pattern) return [];
  return pattern.pieces.map(([kind, east, pole, dir, v]) => {
    const at = off(lon, lat, east, pole);
    const p = newPiece(kind, at.lon, at.lat, lat < 0 ? (540 - dir) % 360 : dir);
    Object.assign(p.v, v);
    return p;
  });
}

/** Part of a piece: one pattern on the map times one profile. */
export interface Part {
  /** Shape on the map, 1 where it is strongest. x along the piece and y to its left, m. */
  at: (x: number, y: number) => number;
  /** Pressure at the ground, Pa. */
  pa: number;
  /** Warming, K, at height z, m. */
  heat: (z: number) => number;
  /** Change of relative humidity, 0–1, at height z. */
  humid: (z: number) => number;
}

const none = () => 0;
const step = (x: number) => 1 / (1 + Math.exp(x));
/** 1 below `km`, fading out above. */
const below = (km: number) => (z: number) => step((z / 1000 - km) / Math.max(0.3, 0.15 * km));
/** Warming per hPa that brings the pressure change at the ground to nothing at about 9 km, K. */
const CANCEL = 0.227;
/** Deficit a cyclone of each category has at the size of the cells here, hPa. */
const DEFICIT = [14, 20, 28, 38, 50];

/** The parts of a piece, for a hemisphere where `f` has the sign of the Coriolis force. */
export function partsOf(p: Piece): { parts: Part[]; radius: number; spin: number } {
  const { v } = p;
  const sign = p.lat < 0 ? -1 : 1;
  const R = (v.size ?? 0) * 1000;
  const long = v.stretch ?? 1;
  const round = (x: number, y: number) => Math.exp(-(((x / long) ** 2 + y * y) / (R * R)));
  const lower = below(4);
  // Bump in the middle of the troposphere: its warmth lifts the pressure surfaces above.
  const bump = (z: number) => step((1200 - z) / 500) * step((z - 9500) / 700);
  if (p.kind === "low" || p.kind === "high" || p.kind === "cyclone") {
    const low = p.kind !== "high";
    const hPa = p.kind === "cyclone" ? DEFICIT[Math.round(v.category) - 1] : v.strength;
    const reach = (v.reach ?? 0) / 100;
    const warm = (low ? 1 : -1) * CANCEL * hPa * (1 - reach) * 1.2;
    const humid = (v.moist ?? 0) / 100;
    const deep = below(p.kind === "cyclone" ? 9 : 5);
    const parts: Part[] = [{ at: round, pa: (low ? -100 : 100) * hPa, heat: (z) => warm * bump(z), humid: (z) => humid * deep(z) }];
    if (v.contrast) {
      const half = v.contrast / 2;
      // East is found from the direction the piece points to.
      const a = ((90 - p.dir) * Math.PI) / 180;
      const side = (x: number, y: number) => {
        const east = x * Math.cos(a) - y * Math.sin(a);
        return ((1.414 * east) / R) * Math.exp(0.5 - (x * x + y * y) / (R * R));
      };
      parts.push({ at: side, pa: 0, heat: (z) => half * lower(z), humid: none });
    }
    return { parts, radius: R * long, spin: low ? 1 : -1 };
  }
  if (p.kind === "trough" || p.kind === "ridge") {
    const dT = ((p.kind === "ridge" ? 1 : -1) * 9.81 * v.strength) / (287 * Math.log(1.68));
    return { parts: [{ at: round, pa: 0, heat: (z) => dT * step((1500 - z) / 500) * step((z - 8000) / 700), humid: none }], radius: R * long, spin: p.kind === "ridge" ? -1 : 1 };
  }
  if (p.kind === "warm" || p.kind === "cold" || p.kind === "moist" || p.kind === "dry") {
    const up = below(v.top);
    return { parts: [{ at: round, pa: 0, heat: (z) => v.heat * up(z), humid: (z) => (v.moist / 100) * up(z) }], radius: R * long, spin: 0 };
  }
  const L = v.length * 500;
  const W = v.width * 1000;
  const ends = (x: number) => Math.exp(-((x / L) ** 4));
  /** Changes sign across the line, steepest on it. */
  const across = (x: number, y: number) => ends(x) * (y / W) * Math.exp(0.5 * (1 - (y / W) ** 2));
  const radius = Math.max(L, 3 * W);
  if (p.kind === "jet") {
    // Thermal wind: the cold air lies to the left of the wind in the north, to the right in the south.
    const f = 1.0e-4;
    const dT = ((f * v.speed * W) / (287 * Math.log(1000 / 280))) * Math.exp(-0.5);
    const h = v.height * 1000;
    const heat = (z: number) => -sign * dT * (step((z - h) / 500) * step((1500 - z) / 500) - 0.8 * step((h - z) / 500));
    return { parts: [{ at: across, pa: 0, heat, humid: none }], radius, spin: 0 };
  }
  if (p.kind === "lowjet") {
    const hPa = ((1.1 * 0.9e-4 * v.speed * W) / 100) * Math.exp(-0.5);
    const core = (x: number, y: number) => ends(x) * Math.exp(-((y / (1.6 * W)) ** 2));
    const warm = sign * CANCEL * hPa * 2.4;
    return {
      parts: [
        { at: across, pa: -sign * 100 * hPa, heat: (z) => warm * step((900 - z) / 300) * step((z - 4500) / 500), humid: none },
        { at: core, pa: 0, heat: (z) => v.warm * below(2.5)(z), humid: (z) => (v.moist / 100) * below(2.5)(z) },
      ],
      radius, spin: 0,
    };
  }
  // Front and dry line. Cold or dry air lies on the side of the pole, or in the west if the line runs north and south.
  const leftIs = ((p.dir - 90 + 360) % 360) * (Math.PI / 180);
  const poleward = sign * Math.cos(leftIs) * 1.0001 - 0.7 * Math.sin(leftIs);
  const left = poleward >= 0 ? 1 : -1;
  const change = (x: number, y: number) => ends(x) * Math.tanh((1.5 * y) / W) * Math.exp(-((y / Math.max(900e3, 4 * W)) ** 2));
  const dip = (x: number, y: number) => ends(x) * Math.exp(-((y / (1.3 * W)) ** 2));
  const up = below(v.top);
  const dry = p.kind === "dryline";
  const cold = (dry ? 1 : -1) * left * (v.contrast / 2) * (dry ? Math.sign(v.humid) || 1 : 1);
  const damp = -left * (v.humid / 200) * (dry ? 1 : Math.sign(v.contrast) || 1);
  return {
    parts: [
      { at: change, pa: 0, heat: (z) => cold * up(z), humid: (z) => damp * up(z) },
      { at: dip, pa: -100 * v.trough, heat: (z) => CANCEL * v.trough * bump(z), humid: none },
    ],
    radius, spin: 0,
  };
}
