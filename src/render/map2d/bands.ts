/**
 * How a map is filled: in steps of round values, as weather charts are, or in
 * flowing colours. Where a scale starts at "nothing", and around the zero of a
 * scale with two signs, the fill thins out and the ground shows.
 */
import type { MapProductMeta } from "../../sim/mapProducts";
import { LUT_SIZE, type Palette } from "./palette";

export interface Fill {
  /** RGBA for scale positions 0..1, not premultiplied. */
  rgba: Uint8Array;
  /** Scale positions below and above every step, for the thin lines between steps. */
  edges: Float32Array;
  /** Band limits in map units, rising. Empty for flowing colours. */
  levels: number[];
}

/** Steps that read well: 1, 2, 2.5 and 5 times a power of ten. */
const NICE = [1, 2, 2.5, 5, 10];

function niceNear(raw: number): number {
  const ten = 10 ** Math.floor(Math.log10(Math.max(1e-9, raw)));
  let best = ten;
  for (const n of NICE) if (Math.abs(Math.log((n * ten) / raw)) < Math.abs(Math.log(best / raw))) best = n * ten;
  return best;
}

/** Bands on the whole scale, and the fewest across what is on the map. */
const BANDS = 16;
const FEWEST = 6;
/** Finest step, as a share of the scale. Painted colours hold no more than this. */
const FINEST = 1 / 80;

/**
 * Limits of the bands. Scales whose colours crowd together at the low end (rain,
 * accumulations) get finer steps there. `lo` and `hi` are the values on the map:
 * a map with little contrast gets finer steps, so its pattern still shows.
 */
export function bandLevels(palette: Palette, lo: number, hi: number): number[] {
  const scale = palette.meta.scale;
  if (!scale || palette.discrete) return [];
  const span = scale.max - scale.min;
  const marks = palette.marks().map((t) => scale.min + t * span);
  const gaps = marks.slice(1).map((v, i) => v - marks[i]);
  const crowded = gaps[gaps.length - 1] > 5 * gaps[0];
  const out: number[] = [];
  const add = (from: number, to: number, step: number) => {
    for (let n = Math.ceil(from / step - 1e-6); n * step <= to + step * 1e-6; n++) {
      const v = Number((n * step).toPrecision(8));
      if (!out.length || v > out[out.length - 1] + span * 1e-4) out.push(v);
    }
  };
  if (crowded) {
    for (let i = 0; i + 1 < marks.length; i++) {
      if (!out.length || marks[i] > out[out.length - 1] + span * 1e-4) out.push(Number(marks[i].toPrecision(3)));
      add(marks[i], marks[i + 1], niceNear(gaps[i] / 3));
    }
  } else {
    let step = niceNear(span / BANDS);
    const there = hi - lo;
    if (there > 0 && there / step < FEWEST) step = Math.max(span * FINEST, Math.min(step, there / FEWEST));
    add(scale.min, scale.max, niceNear(step));
  }
  // Where the colours start at one stroke, so does the first band.
  if (palette.clearTo > 0) out.push(scale.min + palette.solidFrom * span);
  return [...new Set(out)]
    .sort((a, b) => a - b)
    .filter((v) => v > scale.min + span * 1e-4 && v < scale.max - span * 1e-4);
}

/** Share of the ground a scale position covers, and the position its colour comes from. */
function cover(palette: Palette, t: number): { alpha: number; from: number } {
  const { clearTo, solidFrom, signed } = palette;
  if (signed) {
    const off = Math.abs(t - 0.5);
    return { alpha: clamp01((off - 0.012) / 0.1), from: 0.5 + Math.sign(t - 0.5) * Math.max(off, 0.14) };
  }
  if (solidFrom <= 0 || t >= solidFrom) return { alpha: 1, from: t };
  const alpha = solidFrom > clearTo ? clamp01((t - clearTo) / (solidFrom - clearTo)) : 0;
  return { alpha, from: solidFrom };
}

/** The band next to "none" stays empty, as on printed charts. */
function holdsNothing(palette: Palette, below: number, above: number): boolean {
  if (palette.signed) return Math.abs(below - 0.5) < 1e-4 || Math.abs(above - 0.5) < 1e-4;
  return palette.solidFrom > 0 && below < 0;
}

export function makeFill(palette: Palette, levels: number[]): Fill {
  const rgba = new Uint8Array(LUT_SIZE * 4);
  const edges = new Float32Array(LUT_SIZE * 2);
  const scale = palette.meta.scale;
  const at = scale ? levels.map((v) => (v - scale.min) / (scale.max - scale.min)) : [];
  let n = 0;
  for (let i = 0; i < LUT_SIZE; i++) {
    const t = i / (LUT_SIZE - 1);
    while (n < at.length && t >= at[n]) n++;
    const below = n > 0 ? at[n - 1] : -9;
    const above = n < at.length ? at[n] : 9;
    const shown = at.length ? (Math.max(0, below) + Math.min(1, above)) / 2 : t;
    const { alpha, from } = palette.discrete
      ? { alpha: palette.isClear(t) ? 0 : 1, from: t }
      : at.length && holdsNothing(palette, below, above)
        ? { alpha: 0, from: shown }
        : cover(palette, shown);
    const c = Math.round(from * (LUT_SIZE - 1)) * 3;
    rgba[i * 4] = palette.lut[c];
    rgba[i * 4 + 1] = palette.lut[c + 1];
    rgba[i * 4 + 2] = palette.lut[c + 2];
    rgba[i * 4 + 3] = Math.round(alpha * 255);
    edges[i * 2] = below;
    edges[i * 2 + 1] = above;
  }
  return { rgba, edges, levels };
}

/** The fill as a legend bar, drawn over the colour of plain land. */
export function fillCss(palette: Palette, fill: Fill): string {
  const colour = (i: number) => {
    const o = i * 4;
    return `rgba(${fill.rgba[o]},${fill.rgba[o + 1]},${fill.rgba[o + 2]},${(fill.rgba[o + 3] / 255).toFixed(3)})`;
  };
  const parts: string[] = [];
  if (palette.discrete && !palette.circular) {
    const classes = palette.classes();
    classes.forEach((t, i) => {
      const c = colour(Math.round(t * (LUT_SIZE - 1)));
      parts.push(`${c} ${pct(i / classes.length)}`, `${c} ${pct((i + 1) / classes.length)}`);
    });
  } else if (fill.levels.length) {
    const scale = palette.meta.scale!;
    let from = 0;
    for (const v of [...fill.levels, scale.max]) {
      const to = (v - scale.min) / (scale.max - scale.min);
      const c = colour(Math.round(((from + to) / 2) * (LUT_SIZE - 1)));
      parts.push(`${c} ${pct(from)}`, `${c} ${pct(to)}`);
      from = to;
    }
  } else {
    for (let i = 0; i <= 64; i++) parts.push(`${colour(Math.round((i / 64) * (LUT_SIZE - 1)))} ${pct(i / 64)}`);
  }
  return `linear-gradient(90deg,${parts.join(",")})`;
}

/** Where a scale position stands on the legend bar, 0..1. */
export function onLegend(palette: Palette, t: number): number {
  if (!palette.discrete || palette.circular) return Math.min(1, Math.max(0, t));
  const classes = palette.classes();
  let best = 0;
  classes.forEach((c, i) => {
    if (Math.abs(c - t) < Math.abs(classes[best] - t)) best = i;
  });
  return (best + 0.5) / classes.length;
}

/** Tick labels with their place on the bar. Those without room are left out, the ends last. */
export function legendTicks(
  palette: Palette,
  width: number,
  measure: (text: string) => number,
): { text: string; at: number; shift: number }[] {
  const { meta } = palette;
  const all = meta.ticks.map((text, i) => ({ text, ...place(palette, meta, i) }));
  const order = all.map((_, i) => i).sort((a, b) => rank(a, all.length) - rank(b, all.length));
  const kept: { from: number; to: number; i: number }[] = [];
  for (const i of order) {
    const w = measure(all[i].text);
    const from = all[i].at * width - w * all[i].shift;
    if (kept.some((k) => from < k.to + 7 && from + w > k.from - 7)) continue;
    kept.push({ from, to: from + w, i });
  }
  return kept.sort((a, b) => a.i - b.i).map((k) => all[k.i]);
}

/** Ends first, then every other one, so gaps stay even. */
function rank(i: number, n: number): number {
  return i === 0 || i === n - 1 ? 0 : i % 2 === 0 ? 1 : 2;
}

function place(palette: Palette, meta: MapProductMeta, i: number): { at: number; shift: number } {
  const n = meta.ticks.length;
  if (palette.discrete && !palette.circular) return { at: (i + 0.5) / n, shift: 0.5 };
  const s = meta.scale;
  const at = s ? (s.values[i] - s.min) / Math.max(1e-6, s.max - s.min) : i / Math.max(1, n - 1);
  return { at, shift: at <= 0.01 ? 0 : at >= 0.99 ? 1 : 0.5 };
}

const pct = (v: number): string => `${(v * 100).toFixed(2)}%`;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
