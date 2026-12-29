/**
 * Colour scale of one map product, read back from its legend.
 *
 * The solver hands the map over as painted RGBA. Every product is painted from
 * the same colour stops its legend shows, so a pixel can be turned back into
 * its position on the scale. That gives the map real numbers to interpolate,
 * contour, and read out, without blending colours into shades that are not on
 * the scale.
 */
import type { MapProductId, MapProductMeta } from "../../sim/mapProducts";
import { CLEAR } from "../../sim/mapRamps";

/** Scale position of a cell with no data. Exact in a Float32Array. */
export const NO_DATA = -0.0625;

const BG = CLEAR;
export const LUT_SIZE = 1024;

/** Classes and compass directions: the space between two values means nothing. */
const DISCRETE = new Set<MapProductId>([
  "preciptype",
  "hydrometeor",
  "stormmode",
  "wkind",
  "wdir",
  "aspect",
]);

/** Directions: the scale runs in a circle. */
const CIRCULAR = new Set<MapProductId>(["wdir", "aspect"]);

interface Stop {
  t: number;
  r: number;
  g: number;
  b: number;
}

export class Palette {
  readonly discrete: boolean;
  readonly circular: boolean;
  /** Below `clearTo` there is nothing to show; from `solidFrom` on the colours are full. */
  readonly clearTo: number;
  readonly solidFrom: number;
  /** Two signs with a pale zero in the middle. */
  readonly signed: boolean;
  /** RGB for 0..1 in LUT_SIZE steps. */
  readonly lut: Uint8Array;
  private readonly stops: Stop[];
  private readonly cache = new Map<number, number>();
  /** The background colour is part of this scale rather than "no data". */
  private readonly bgOnScale: boolean;

  constructor(readonly meta: MapProductMeta) {
    this.stops = parseStops(meta.legendCss);
    this.discrete = DISCRETE.has(meta.id);
    this.circular = CIRCULAR.has(meta.id);
    const solid = this.stops.findIndex((p) => !isBackground(p));
    this.solidFrom = solid > 0 ? this.stops[solid].t : 0;
    this.clearTo = solid > 0 ? this.stops[solid - 1].t : 0;
    const mid = this.stops.find((p) => Math.abs(p.t - 0.5) < 1e-3);
    this.signed =
      !!meta.scale && Math.abs(meta.scale.min + meta.scale.max) < 1e-6 && !!mid && Math.min(mid.r, mid.g, mid.b) > 225;
    this.lut = buildLut(this.stops);
    const first = this.stops[0];
    this.bgOnScale = !!first && isBackground(first);
  }

  /** Positions of the colour stops above the empty end. */
  marks(): number[] {
    const out = this.stops.filter((p) => p.t >= this.solidFrom).map((p) => p.t);
    return out.filter((t, i) => i === 0 || t > out[i - 1]);
  }

  /** Position of every class, for maps that show kinds of things. */
  classes(): number[] {
    const s = this.meta.scale;
    return s ? s.values.map((v) => (v - s.min) / (s.max - s.min)) : this.stops.map((p) => p.t);
  }

  /** The class that stands for "none". */
  isClear(t: number): boolean {
    return this.bgOnScale && !this.circular && t < this.classes()[1] / 2;
  }

  /** Scale position (0..1) of every pixel, or NO_DATA. */
  decode(rgba: ArrayLike<number>, out: Float32Array): void {
    for (let i = 0, o = 0; i < out.length; i++, o += 4) {
      const key = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
      let t = this.cache.get(key);
      if (t === undefined) {
        t = this.locate(rgba[o], rgba[o + 1], rgba[o + 2]);
        if (this.cache.size > 60_000) this.cache.clear();
        this.cache.set(key, t);
      }
      out[i] = t;
    }
  }

  /** Physical value at a scale position, or null when the product has no scale. */
  value(t: number): number | null {
    const s = this.meta.scale;
    if (!s || t < 0) return null;
    return s.min + t * (s.max - s.min);
  }

  /** Text for the cursor readout. */
  format(t: number, withUnits = true): string {
    if (t < 0) return "none";
    if (this.discrete && this.meta.id !== "wdir" && this.meta.id !== "aspect") {
      return this.className(t);
    }
    const v = this.value(t);
    if (v === null) return "—";
    const text = formatValue(v, this.meta);
    const edge = t >= 0.999 ? "≥ " : "";
    const units = this.meta.units;
    return !withUnits || units === "—" || units === "–"
      ? edge + text
      : `${edge}${text} ${units}`;
  }

  css(t: number): string {
    const n = clampIndex(t) * 3;
    return `rgb(${this.lut[n]},${this.lut[n + 1]},${this.lut[n + 2]})`;
  }

  private className(t: number): string {
    const scale = this.meta.scale;
    const v = this.value(t);
    if (!scale || v === null) return "—";
    let best = 0;
    scale.values.forEach((s, i) => {
      if (Math.abs(s - v) < Math.abs(scale.values[best] - v)) best = i;
    });
    return this.meta.ticks[best] ?? String(Math.round(v));
  }

  private locate(r: number, g: number, b: number): number {
    if (
      !this.bgOnScale &&
      Math.abs(r - BG[0]) + Math.abs(g - BG[1]) + Math.abs(b - BG[2]) < 3
    ) {
      return NO_DATA;
    }
    let bestD = Infinity;
    let best = 0;
    for (let n = 0; n + 1 < this.stops.length; n++) {
      const a = this.stops[n];
      const c = this.stops[n + 1];
      const dr = c.r - a.r;
      const dg = c.g - a.g;
      const db = c.b - a.b;
      const len = dr * dr + dg * dg + db * db;
      const u =
        len > 0
          ? Math.min(1, Math.max(0, ((r - a.r) * dr + (g - a.g) * dg + (b - a.b) * db) / len))
          : 0;
      const d =
        (r - a.r - u * dr) ** 2 + (g - a.g - u * dg) ** 2 + (b - a.b - u * db) ** 2;
      if (d < bestD) {
        bestD = d;
        best = a.t + (c.t - a.t) * u;
      }
    }
    return best;
  }
}

function isBackground(p: Stop): boolean {
  return p.r === BG[0] && p.g === BG[1] && p.b === BG[2];
}

function clampIndex(t: number): number {
  return Math.min(LUT_SIZE - 1, Math.max(0, Math.round(t * (LUT_SIZE - 1))));
}

/** Index into `Palette.lut` for a scale position. */
export function lutIndex(t: number): number {
  return clampIndex(t) * 3;
}

function buildLut(stops: Stop[]): Uint8Array {
  const lut = new Uint8Array(LUT_SIZE * 3);
  if (!stops.length) return lut;
  let n = 0;
  for (let i = 0; i < LUT_SIZE; i++) {
    const t = i / (LUT_SIZE - 1);
    while (n < stops.length - 2 && t > stops[n + 1].t) n++;
    const a = stops[n];
    const b = stops[Math.min(stops.length - 1, n + 1)];
    const u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 1;
    lut[i * 3] = Math.round(a.r + (b.r - a.r) * u);
    lut[i * 3 + 1] = Math.round(a.g + (b.g - a.g) * u);
    lut[i * 3 + 2] = Math.round(a.b + (b.b - a.b) * u);
  }
  return lut;
}

export function parseStops(css: string): Stop[] {
  const out: Stop[] = [];
  const re = /#([0-9a-fA-F]{6})\s+([\d.]+)%/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const hex = m[1];
    out.push({
      t: Number(m[2]) / 100,
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    });
  }
  return out;
}

/** Enough decimals for the span of the scale, never more than the colours hold. */
export function formatValue(v: number, meta: MapProductMeta): string {
  const span = meta.scale ? meta.scale.max - meta.scale.min : 100;
  const digits = span >= 150 ? 0 : span >= 12 ? 1 : span >= 1.5 ? 2 : 3;
  const step = span >= 2000 ? 10 : 1;
  const rounded = Math.round(v / step) * step;
  const text = (digits === 0 ? rounded : v).toFixed(digits);
  return text.replace(/^-(?=0(\.0*)?$)/, "").replace("-", "−");
}
