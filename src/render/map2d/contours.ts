/** Contour lines through a north-up grid, in 0..1 map coordinates. */
import type { MapProductMeta } from "../../sim/mapProducts";

export interface ContourLine {
  level: number;
  /** x0, y0, x1, y1, … with y measured down from the top. */
  points: number[];
}

/** About six round-numbered levels across the values that are on the map. */
export function contourLevels(meta: MapProductMeta, lo: number, hi: number): number[] {
  const scale = meta.scale;
  if (!scale || !(hi > lo)) return [];
  const span = scale.max - scale.min;
  const from = scale.min + Math.max(0, lo) * span;
  const to = scale.min + hi * span;
  const step = niceStep((to - from) / 6);
  const out: number[] = [];
  for (let v = Math.ceil(from / step) * step; v < to && out.length < 24; v += step) {
    if (v > from) out.push(Number(v.toPrecision(10)));
  }
  return out;
}

/** Every second, fifth or tenth level, so that at most `most` are left. */
export function thinLevels(levels: number[], most: number): number[] {
  if (levels.length <= most || levels.length < 2) return levels;
  let step = Infinity;
  for (let i = 1; i < levels.length; i++) step = Math.min(step, levels[i] - levels[i - 1]);
  for (const every of [2, 5, 10, 20, 50]) {
    // Counted from zero, so the lines carry round numbers.
    const left = levels.filter((v) => Math.abs(v / (step * every) - Math.round(v / (step * every))) < 1e-3);
    if (left.length <= most) return left;
  }
  return levels.filter((_, i) => i % Math.ceil(levels.length / most) === 0);
}

export function niceStep(raw: number): number {
  const exp = 10 ** Math.floor(Math.log10(Math.max(1e-9, raw)));
  for (const m of [1, 2, 5, 10]) if (m * exp >= raw * 0.99) return m * exp;
  return 10 * exp;
}

/** Cuts each corner once, so a line follows the smoothed colours. Ends stay put. */
function soften(p: number[]): number[] {
  const n = p.length;
  if (n < 8) return p;
  const closed = p[0] === p[n - 2] && p[1] === p[n - 1];
  const out: number[] = closed ? [] : [p[0], p[1]];
  for (let i = 0; i + 3 < n; i += 2) {
    const [ax, ay, bx, by] = [p[i], p[i + 1], p[i + 2], p[i + 3]];
    out.push(ax * 0.75 + bx * 0.25, ay * 0.75 + by * 0.25);
    out.push(ax * 0.25 + bx * 0.75, ay * 0.25 + by * 0.75);
  }
  if (closed) out.push(out[0], out[1]);
  else out.push(p[n - 2], p[n - 1]);
  return out;
}

/** Marching squares over cell centres, joined into polylines. */
export function traceContour(
  field: Float32Array,
  nx: number,
  ny: number,
  t: number,
): number[][] {
  // Each crossing sits on one grid edge. Two squares share an edge, so edge
  // ids are enough to join segments without comparing coordinates.
  const next = new Map<number, number[]>();
  const place = new Map<number, [number, number]>();
  const edge = (x: number, y: number, vertical: boolean): number => {
    const id = (y * nx + x) * 2 + (vertical ? 1 : 0);
    if (!place.has(id)) {
      const a = field[y * nx + x];
      const b = vertical ? field[(y + 1) * nx + x] : field[y * nx + x + 1];
      const u = Math.min(1, Math.max(0, (t - a) / (b - a || 1)));
      place.set(id, [
        (x + 0.5 + (vertical ? 0 : u)) / nx,
        (y + 0.5 + (vertical ? u : 0)) / ny,
      ]);
    }
    return id;
  };
  const link = (a: number, b: number): void => {
    (next.get(a) ?? next.set(a, []).get(a)!).push(b);
    (next.get(b) ?? next.set(b, []).get(b)!).push(a);
  };
  for (let y = 0; y + 1 < ny; y++) {
    for (let x = 0; x + 1 < nx; x++) {
      const a = field[y * nx + x] >= t;
      const b = field[y * nx + x + 1] >= t;
      const c = field[(y + 1) * nx + x + 1] >= t;
      const d = field[(y + 1) * nx + x] >= t;
      if (a === b && b === c && c === d) continue;
      const cross: number[] = [];
      if (a !== b) cross.push(edge(x, y, false));
      if (b !== c) cross.push(edge(x + 1, y, true));
      if (c !== d) cross.push(edge(x, y + 1, false));
      if (d !== a) cross.push(edge(x, y, true));
      if (cross.length === 2) link(cross[0], cross[1]);
      else {
        // Saddle: the middle of the square decides which corners connect.
        const mid =
          (field[y * nx + x] +
            field[y * nx + x + 1] +
            field[(y + 1) * nx + x + 1] +
            field[(y + 1) * nx + x]) / 4 >= t;
        if (mid === a) {
          link(cross[0], cross[1]);
          link(cross[2], cross[3]);
        } else {
          link(cross[3], cross[0]);
          link(cross[1], cross[2]);
        }
      }
    }
  }
  const lines: number[][] = [];
  const walk = (start: number): void => {
    const line: number[] = [];
    let at: number | undefined = start;
    while (at !== undefined) {
      const p: [number, number] = place.get(at)!;
      line.push(p[0], p[1]);
      const links: number[] = next.get(at)!;
      const to: number | undefined = links.pop();
      if (to === undefined) break;
      const back = next.get(to)!;
      back.splice(back.indexOf(at), 1);
      at = to;
    }
    if (line.length >= 4) lines.push(soften(soften(line)));
  };
  // Open lines first, from an end on the map edge, then closed loops.
  for (const [id, links] of next) if (links.length === 1) walk(id);
  for (const [id, links] of next) if (links.length > 0) walk(id);
  return lines;
}
