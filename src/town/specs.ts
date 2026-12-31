/**
 * Towns and roads as the user sets them: what the land map keeps, and what saves and .sft files hold.
 * Everything built from them (streets, junctions, houses) is worked out again from these few numbers.
 */

export const SUBURB_KINDS = [
  "downtown",
  "inner",
  "terrace",
  "leafy",
  "estate",
  "shops",
  "industrial",
  "campus",
  "park",
] as const;
export type SuburbKind = (typeof SUBURB_KINDS)[number];

export const SUBURB_NAMES: Record<SuburbKind, string> = {
  downtown: "City centre",
  inner: "Apartments",
  terrace: "Terraced houses",
  leafy: "Leafy suburb",
  estate: "New estate",
  shops: "Shopping district",
  industrial: "Industrial area",
  campus: "Campus or hospital",
  park: "Park",
};

export const SUBURB_HINTS: Record<SuburbKind, string> = {
  downtown: "Towers and offices on a tight grid",
  inner: "Mid-rise blocks with courtyards",
  terrace: "Narrow rows of old houses",
  leafy: "Family homes with big gardens",
  estate: "New homes on winding streets and dead ends",
  shops: "Big stores and car parks",
  industrial: "Warehouses, tanks and yards",
  campus: "Large buildings on lawns",
  park: "Grass, trees and paths",
};

export interface Suburb {
  id: number;
  name: string;
  kind: SuburbKind;
  /** Metres from the middle of the town, east and north. */
  x: number;
  y: number;
  /** m */
  radius: number;
  /** How tall it is built, 0.3 to 2; 1 is usual for its kind. */
  height: number;
  /** Share of the plots that are built on, 0.2 to 1. */
  density: number;
}

export type StreetLayout = "grid" | "organic" | "radial";
export type TownStyle = "mixed" | "brick" | "modern" | "timber" | "sandstone";
export const TOWN_STYLES: [TownStyle, string][] = [
  ["mixed", "Mixed"],
  ["brick", "Brick"],
  ["modern", "Modern"],
  ["timber", "Painted timber"],
  ["sandstone", "Sandstone"],
];

export interface TownSpec {
  id: number;
  name: string;
  /** Middle of the town on the map, 0 to 1 east and north. */
  x: number;
  y: number;
  /** m */
  radius: number;
  seed: number;
  layout: StreetLayout;
  /** Turn of the street grid, degrees. */
  turn: number;
  /** Distance between main streets, m. */
  spacing: number;
  /** Height of the tallest tower, m. */
  tallest: number;
  /** Share of the plots that are built on, 0.2 to 1. */
  density: number;
  /** 0 bare to 1 lush. */
  trees: number;
  /** Parked cars, 0 to 1. */
  cars: number;
  streetlights: boolean;
  sidewalks: boolean;
  /** Condition of the streets, 0 broken to 1 new. */
  quality: number;
  style: TownStyle;
  /** What fills the places no suburb covers. */
  base: SuburbKind;
  suburbs: Suburb[];
}

export const ROAD_KINDS = ["motorway", "highway", "avenue", "road", "lane", "gravel", "dirt", "path"] as const;
export type RoadKind = (typeof ROAD_KINDS)[number];
export type RoadSide = "none" | "one" | "both";
export type RoadCrossing = "auto" | "junction" | "bridge";

export interface RoadSpec {
  id: number;
  name: string;
  kind: RoadKind;
  /** Where it was drawn, 0 to 1 east and north. */
  points: { x: number; y: number }[];
  /** 0 straight from point to point, 1 flowing curves. */
  curve: number;
  /** Lanes in both directions together. */
  lanes: number;
  /** Lane width, m. */
  laneWidth: number;
  lights: RoadSide;
  /** Distance between street lights, m. */
  lightGap: number;
  sidewalk: RoadSide;
  /** 0 broken to 1 new. */
  quality: number;
  /** Strip between the two directions. */
  median: boolean;
  /** Painted lines. */
  markings: boolean;
  barriers: boolean;
  trees: boolean;
  crossing: RoadCrossing;
}

export interface RoadType {
  name: string;
  hint: string;
  lanes: number;
  laneWidth: number;
  /** Paved strip outside the lanes on each side, m. */
  shoulder: number;
  /** Steepest climb, rise over run. */
  grade: number;
  /** Who gives way: the higher rank goes first. */
  rank: number;
  paved: boolean;
  medianWidth: number;
  set: Pick<RoadSpec, "curve" | "lights" | "lightGap" | "sidewalk" | "quality" | "median" | "markings" | "barriers" | "trees">;
}

const plain = {
  curve: 0.8,
  lights: "none",
  lightGap: 40,
  sidewalk: "none",
  quality: 0.8,
  median: false,
  markings: true,
  barriers: false,
  trees: false,
} as const;

export const ROAD_TYPES: Record<RoadKind, RoadType> = {
  motorway: {
    name: "Motorway",
    hint: "Fast, divided, and crosses other roads on bridges with ramps.",
    lanes: 6, laneWidth: 3.6, shoulder: 2.8, grade: 0.045, rank: 7, paved: true, medianWidth: 5,
    set: { ...plain, curve: 1, quality: 0.95, median: true, barriers: true, lights: "both", lightGap: 55 },
  },
  highway: {
    name: "Highway",
    hint: "A main route between towns, with wide shoulders.",
    lanes: 2, laneWidth: 3.6, shoulder: 2.2, grade: 0.06, rank: 6, paved: true, medianWidth: 3,
    set: { ...plain, curve: 1, quality: 0.9 },
  },
  avenue: {
    name: "Avenue",
    hint: "A broad city street with a planted strip in the middle.",
    lanes: 4, laneWidth: 3.3, shoulder: 0.6, grade: 0.07, rank: 5, paved: true, medianWidth: 3.2,
    set: { ...plain, lights: "both", lightGap: 36, sidewalk: "both", quality: 0.9, median: true, trees: true },
  },
  road: {
    name: "Normal road",
    hint: "Two lanes, for towns and the country.",
    lanes: 2, laneWidth: 3.3, shoulder: 0.5, grade: 0.09, rank: 4, paved: true, medianWidth: 2,
    set: plain,
  },
  lane: {
    name: "Country lane",
    hint: "Narrow and winding, one car wide with grassy edges.",
    lanes: 1, laneWidth: 3.9, shoulder: 0, grade: 0.12, rank: 3, paved: true, medianWidth: 0,
    set: { ...plain, quality: 0.5, markings: false },
  },
  gravel: {
    name: "Gravel road",
    hint: "Loose stone with worn wheel tracks.",
    lanes: 2, laneWidth: 2.9, shoulder: 0, grade: 0.12, rank: 2, paved: false, medianWidth: 0,
    set: { ...plain, quality: 0.6, markings: false },
  },
  dirt: {
    name: "Dirt road",
    hint: "Two wheel ruts with grass between them.",
    lanes: 1, laneWidth: 3.6, shoulder: 0, grade: 0.16, rank: 1, paved: false, medianWidth: 0,
    set: { ...plain, quality: 0.4, markings: false },
  },
  path: {
    name: "Walking and bike path",
    hint: "A narrow paved path for people.",
    lanes: 1, laneWidth: 2.8, shoulder: 0, grade: 0.12, rank: 0, paved: true, medianWidth: 0,
    set: { ...plain, markings: false },
  },
};

export function newRoad(id: number, kind: RoadKind, points: RoadSpec["points"] = []): RoadSpec {
  const t = ROAD_TYPES[kind];
  return { id, name: "", kind, points, lanes: t.lanes, laneWidth: t.laneWidth, crossing: "auto", ...t.set };
}

/** Half the width of the carriageway, median and shoulders included, m. */
export function halfWidth(r: Pick<RoadSpec, "kind" | "lanes" | "laneWidth" | "median">): number {
  const t = ROAD_TYPES[r.kind];
  return (r.lanes * r.laneWidth + (r.median && r.lanes > 1 ? t.medianWidth : 0)) / 2 + t.shoulder;
}

/** A small repeatable random number maker. */
export function dice(seed: number): () => number {
  let a = (Math.imul(seed | 0, 2654435761) ^ 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ["Ash", "Bar", "Cedar", "Dun", "Elder", "Fair", "Glen", "Har", "Iron", "King", "Lang", "Mar", "North", "Oak", "Pem", "Red", "Stan", "Thorn", "Wal", "West", "Wil", "Yar"];
const LAST = ["bridge", "brook", "bury", "dale", "field", "ford", "gate", "ham", "haven", "hill", "ley", "mont", "port", "ton", "view", "ville", "wood", "worth"];

export function placeName(rnd: () => number): string {
  return FIRST[Math.floor(rnd() * FIRST.length)] + LAST[Math.floor(rnd() * LAST.length)];
}

export const TOWN_SIZES: [string, number][] = [
  ["Village", 450],
  ["Town", 1300],
  ["City", 3200],
  ["Big city", 6500],
];
export const MIN_RADIUS = 200;
export const MAX_RADIUS = 10000;

/** Suburbs that suit a town of this size; another seed puts them elsewhere. */
export function usualSuburbs(radius: number, seed: number): Suburb[] {
  const rnd = dice(seed * 31 + 7);
  const out: Suburb[] = [];
  const add = (kind: SuburbKind, at: number, turn: number, size: number, height = 1, density = 1) =>
    out.push({
      id: out.length + 1,
      name: placeName(rnd),
      kind,
      x: Math.round(Math.cos(turn) * at * radius),
      y: Math.round(Math.sin(turn) * at * radius),
      radius: Math.round(size * radius),
      height,
      density,
    });
  const a = rnd() * Math.PI * 2;
  if (radius < 750) {
    add("shops", 0, 0, 0.4, 0.7, 0.8);
    out[0].name = "Main Street";
    if (radius > 400) add("park", 0.55, a, 0.3);
    return out;
  }
  add("downtown", 0, 0, radius < 2000 ? 0.24 : 0.2);
  out[0].name = "City Centre";
  if (radius > 2000) {
    add("inner", 0.3, a, 0.23);
    add("inner", 0.32, a + 2.3, 0.2);
  }
  add("terrace", 0.36, a + 4, 0.24);
  add("park", 0.42, a + 5.2, radius < 2000 ? 0.16 : 0.13);
  add("industrial", 0.72, a + 1.1, 0.27);
  add("shops", 0.6, a + 3.1, 0.15);
  add("estate", 0.76, a + 2.4, 0.3);
  if (radius > 2000) {
    add("campus", 0.52, a + 0.4, 0.13);
    add("estate", 0.78, a + 5.4, 0.28);
    add("shops", 0.66, a + 6, 0.1);
    add("park", 0.66, a + 3.9, 0.12);
  }
  return out;
}

export function newTown(id: number, x: number, y: number, radius = 1300): TownSpec {
  const seed = id * 17 + Math.round(x * 1000) + Math.round(y * 7000);
  const rnd = dice(seed);
  return {
    id,
    name: placeName(rnd),
    x,
    y,
    radius,
    seed,
    layout: "organic",
    turn: Math.round(rnd() * 60 - 30),
    spacing: 480,
    tallest: usualTallest(radius),
    density: 0.92,
    trees: 0.6,
    cars: 0.5,
    streetlights: true,
    sidewalks: true,
    quality: 0.8,
    style: "mixed",
    base: "leafy",
    suburbs: usualSuburbs(radius, seed),
  };
}

export function usualTallest(radius: number): number {
  return Math.round(Math.min(280, Math.max(12, (radius / 1000) * 48)) / 5) * 5;
}

// Reading files ---------------------------------------------------------------

type Loose = Record<string, unknown>;
const num = (v: unknown, lo: number, hi: number, otherwise: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : otherwise;
const text = (v: unknown, otherwise: string): string => (typeof v === "string" ? v.slice(0, 60) : otherwise);
const oneOf = <T extends string>(v: unknown, all: readonly T[], otherwise: T): T =>
  (all as readonly unknown[]).includes(v) ? (v as T) : otherwise;
const flag = (v: unknown, otherwise: boolean): boolean => (typeof v === "boolean" ? v : otherwise);
const rows = (v: unknown, most: number): Loose[] =>
  Array.isArray(v) ? v.filter((o): o is Loose => typeof o === "object" && o !== null).slice(0, most) : [];
const SIDES = ["none", "one", "both"] as const;

export const MAX_TOWNS = 40;
export const MAX_ROADS = 200;
export const MAX_ROAD_POINTS = 200;

/** Towns from a file, with everything out of range put right. */
export function readTowns(v: unknown): TownSpec[] {
  return rows(v, MAX_TOWNS).map((o, k) => {
    const id = Math.round(num(o.id, 1, 1e9, k + 1));
    const d = newTown(id, num(o.x, 0, 1, 0.5), num(o.y, 0, 1, 0.5), num(o.radius, MIN_RADIUS, MAX_RADIUS, 1300));
    return {
      ...d,
      name: text(o.name, d.name),
      seed: Math.round(num(o.seed, -2e9, 2e9, d.seed)),
      layout: oneOf(o.layout, ["grid", "organic", "radial"], d.layout),
      turn: num(o.turn, -180, 180, d.turn),
      spacing: num(o.spacing, 280, 800, d.spacing),
      tallest: num(o.tallest, 6, 500, d.tallest),
      density: num(o.density, 0.2, 1, d.density),
      trees: num(o.trees, 0, 1, d.trees),
      cars: num(o.cars, 0, 1, d.cars),
      streetlights: flag(o.streetlights, true),
      sidewalks: flag(o.sidewalks, true),
      quality: num(o.quality, 0, 1, d.quality),
      style: oneOf(o.style, TOWN_STYLES.map((s) => s[0]), d.style),
      base: oneOf(o.base, SUBURB_KINDS, d.base),
      suburbs: Array.isArray(o.suburbs)
        ? rows(o.suburbs, 40).map((s, q) => ({
            id: q + 1,
            name: text(s.name, "Suburb"),
            kind: oneOf(s.kind, SUBURB_KINDS, "leafy"),
            x: num(s.x, -MAX_RADIUS, MAX_RADIUS, 0),
            y: num(s.y, -MAX_RADIUS, MAX_RADIUS, 0),
            radius: num(s.radius, 50, MAX_RADIUS, 300),
            height: num(s.height, 0.3, 2, 1),
            density: num(s.density, 0.2, 1, 1),
          }))
        : d.suburbs,
    };
  });
}

export function readRoads(v: unknown): RoadSpec[] {
  const out: RoadSpec[] = [];
  rows(v, MAX_ROADS).forEach((o, k) => {
    const points = rows(o.points, MAX_ROAD_POINTS).map((p) => ({ x: num(p.x, 0, 1, 0.5), y: num(p.y, 0, 1, 0.5) }));
    if (points.length < 2) return;
    const d = newRoad(Math.round(num(o.id, 1, 1e9, k + 1)), oneOf(o.kind, ROAD_KINDS, "road"), points);
    out.push({
      ...d,
      name: text(o.name, ""),
      curve: num(o.curve, 0, 1, d.curve),
      lanes: Math.round(num(o.lanes, 1, 10, d.lanes)),
      laneWidth: num(o.laneWidth, 2, 5, d.laneWidth),
      lights: oneOf(o.lights, SIDES, d.lights),
      lightGap: num(o.lightGap, 15, 120, d.lightGap),
      sidewalk: oneOf(o.sidewalk, SIDES, d.sidewalk),
      quality: num(o.quality, 0, 1, d.quality),
      median: flag(o.median, d.median),
      markings: flag(o.markings, d.markings),
      barriers: flag(o.barriers, d.barriers),
      trees: flag(o.trees, d.trees),
      crossing: oneOf(o.crossing, ["auto", "junction", "bridge"], d.crossing),
    });
  });
  return out;
}
