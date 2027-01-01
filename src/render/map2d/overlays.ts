/** Everything drawn on top of the map colours. All sizes are CSS pixels. */
import type { LightningKind } from "../../sim/FluidSolver";
import type { SurfaceWindSample } from "../../sim/surfaceWinds";
import { chartFronts, DrawnFront, FRONT_COLORS } from "../../sim/fronts";
import { niceStep } from "./contours";
import type { ScanVortex, Signature } from "./radarScan";

/** The map rectangle on the canvas, after zoom and pan. */
export interface MapBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Size {
  w: number;
  h: number;
}

export interface Extent {
  xKm: number;
  yKm: number;
}

export interface LightningMark {
  i: number;
  j: number;
  alpha: number;
  kind: LightningKind;
}

export const MAP_FONT = '"Hanken Grotesk", system-ui, sans-serif';
const INK = "#f3f5f6";
const HALO = "rgba(8, 10, 12, 0.82)";

function haloText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fill = INK,
): void {
  ctx.lineJoin = "round";
  ctx.lineWidth = 3;
  ctx.strokeStyle = HALO;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

/** Kilometre grid. Labels stay on the visible edge when the map is zoomed. */
export function drawGrid(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  size: Size,
  extent: Extent,
): void {
  const pxX = box.w / extent.xKm;
  const pxY = box.h / extent.yKm;
  const step = niceStep(78 / Math.min(pxX, pxY));
  const left = Math.max(0, box.x);
  const right = Math.min(size.w, box.x + box.w);
  const top = Math.max(0, box.y);
  const bottom = Math.min(size.h, box.y + box.h);
  ctx.save();
  ctx.strokeStyle = "rgba(235, 240, 244, 0.13)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let km = step; km < extent.xKm - 1e-6; km += step) {
    const x = Math.round(box.x + km * pxX) + 0.5;
    if (x < left || x > right) continue;
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
  }
  for (let km = step; km < extent.yKm - 1e-6; km += step) {
    const y = Math.round(box.y + box.h - km * pxY) + 0.5;
    if (y < top || y > bottom) continue;
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
  }
  ctx.stroke();
  ctx.font = `500 11px ${MAP_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  const label = (km: number) => String(Number(km.toPrecision(6)));
  for (let km = step; km < extent.xKm - 1e-6; km += step) {
    const x = box.x + km * pxX;
    if (x < left + 40 || x > right - 24) continue;
    haloText(ctx, label(km), x, bottom - 4, "#c9d0d5");
  }
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (let km = step; km < extent.yKm - 1e-6; km += step) {
    const y = box.y + box.h - km * pxY;
    if (y < top + 16 || y > bottom - 26) continue;
    haloText(ctx, label(km), left + 5, y, "#c9d0d5");
  }
  haloText(ctx, "km", left + 5, bottom - 10, "#c9d0d5");
  ctx.restore();
}

function radarRingStepKm(rangeKm: number): number {
  if (rangeKm <= 8) return 2;
  if (rangeKm <= 20) return 5;
  if (rangeKm <= 60) return 10;
  if (rangeKm <= 160) return 25;
  if (rangeKm <= 400) return 50;
  return rangeKm <= 1200 ? 100 : 1000;
}

/** Range rings and spokes around the radar site in the middle of the map. */
export function drawRadarRings(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  extent: Extent,
): void {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const pxX = box.w / extent.xKm;
  const pxY = box.h / extent.yKm;
  const maxKm = Math.hypot(extent.xKm, extent.yKm) / 2;
  const step = radarRingStepKm(maxKm);
  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(235, 240, 244, 0.22)";
  ctx.font = `500 11px ${MAP_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let km = step; km <= maxKm; km += step) {
    ctx.beginPath();
    ctx.ellipse(cx, cy, km * pxX, km * pxY, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(235, 240, 244, 0.1)";
  ctx.beginPath();
  for (let deg = 0; deg < 360; deg += 30) {
    const a = (deg * Math.PI) / 180;
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.sin(a) * maxKm * pxX, cy - Math.cos(a) * maxKm * pxY);
  }
  ctx.stroke();
  for (let km = step; km * pxY < box.h / 2; km += step) {
    haloText(ctx, `${km} km`, cx, cy - km * pxY, "#c9d0d5");
  }
  ctx.fillStyle = INK;
  ctx.beginPath();
  ctx.arc(cx, cy, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** A closed loop too small on screen to say anything. */
function isSpeck(p: number[], box: MapBox): boolean {
  let x0 = 1, x1 = 0, y0 = 1, y1 = 0;
  for (let n = 0; n < p.length; n += 2) {
    x0 = Math.min(x0, p[n]);
    x1 = Math.max(x1, p[n]);
    y0 = Math.min(y0, p[n + 1]);
    y1 = Math.max(y1, p[n + 1]);
  }
  return (x1 - x0) * box.w < 12 && (y1 - y0) * box.h < 12;
}

/** Contours with a value on every line long enough to hold one. */
export function drawContours(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  size: Size,
  lines: { label: string; paths: number[][] }[],
): void {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.font = `600 11px ${MAP_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const labels: { text: string; x: number; y: number; a: number }[] = [];
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? "rgba(8, 10, 12, 0.55)" : "rgba(255, 255, 255, 0.86)";
    ctx.lineWidth = pass === 0 ? 2.6 : 1.1;
    for (const { label, paths } of lines) {
      for (const p of paths) {
        if (isSpeck(p, box)) continue;
        ctx.beginPath();
        let length = 0;
        for (let n = 0; n < p.length; n += 2) {
          const x = box.x + p[n] * box.w;
          const y = box.y + p[n + 1] * box.h;
          if (n === 0) ctx.moveTo(x, y);
          else {
            ctx.lineTo(x, y);
            length += Math.hypot((p[n] - p[n - 2]) * box.w, (p[n + 1] - p[n - 1]) * box.h);
          }
        }
        ctx.stroke();
        if (pass === 0 || length < 90) continue;
        const m = Math.max(2, Math.floor(p.length / 4) * 2);
        const x = box.x + p[m] * box.w;
        const y = box.y + p[m + 1] * box.h;
        if (x < 24 || y < 16 || x > size.w - 24 || y > size.h - 24) continue;
        if (labels.some((l) => Math.hypot(l.x - x, l.y - y) < 44)) continue;
        let a = Math.atan2((p[m + 1] - p[m - 1]) * box.h, (p[m] - p[m - 2]) * box.w);
        if (a > Math.PI / 2) a -= Math.PI;
        if (a < -Math.PI / 2) a += Math.PI;
        labels.push({ text: label, x, y, a });
      }
    }
  }
  for (const l of labels) {
    ctx.save();
    ctx.translate(l.x, l.y);
    ctx.rotate(l.a);
    haloText(ctx, l.text, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

/** Highs and lows with their value, as on a surface chart. */
export function drawCentres(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  marks: { x: number; y: number; high: boolean; label: string }[],
): void {
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const m of marks) {
    const x = box.x + m.x * box.w;
    const y = box.y + m.y * box.h;
    ctx.font = `700 22px ${MAP_FONT}`;
    haloText(ctx, m.high ? "H" : "L", x, y - 5, m.high ? "#8ec5ff" : "#ff9a8a");
    ctx.font = `600 11px ${MAP_FONT}`;
    haloText(ctx, m.label, x, y + 12);
  }
  ctx.restore();
}

/** Shoreline of painted lakes and sea. */
export function drawCoast(
  ctx: CanvasRenderingContext2D,
  toPx: (x: number, y: number) => [number, number],
  paths: number[][],
): void {
  ctx.save();
  ctx.lineJoin = "round";
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? HALO : "#d8dde0";
    ctx.lineWidth = pass === 0 ? 3 : 1.2;
    for (const p of paths) {
      ctx.beginPath();
      for (let n = 0; n < p.length; n += 2) {
        const [x, y] = toPx(p[n], p[n + 1]);
        if (n === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }
  ctx.restore();
}

export interface MapPlace {
  name: string;
  /** Middle and half its size, in shares of the map from its top left. */
  x: number;
  y: number;
  rx: number;
  ry: number;
}

/** Roads as thin lines, towns as a rim with their name. */
export function drawPlaces(
  ctx: CanvasRenderingContext2D,
  toPx: (x: number, y: number) => [number, number],
  roads: number[][],
  places: MapPlace[],
): void {
  ctx.save();
  ctx.lineJoin = "round";
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? HALO : "#c9b98f";
    ctx.lineWidth = pass === 0 ? 2.6 : 1;
    ctx.beginPath();
    for (const r of roads) for (let n = 0; n < r.length; n += 2) ctx[n ? "lineTo" : "moveTo"](...toPx(r[n], r[n + 1]));
    ctx.stroke();
    for (const p of places) {
      const [x0, y0] = toPx(p.x - p.rx, p.y - p.ry);
      const [x1, y1] = toPx(p.x + p.rx, p.y + p.ry);
      ctx.beginPath();
      ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.max(3, (x1 - x0) / 2), Math.max(3, (y1 - y0) / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.font = "600 11px Hanken Grotesk, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.lineWidth = 3;
  ctx.strokeStyle = HALO;
  ctx.fillStyle = "#f1ead6";
  for (const p of places) {
    const [x, y] = toPx(p.x, p.y + p.ry);
    ctx.strokeText(p.name, x, y + 5);
    ctx.fillText(p.name, x, y + 5);
  }
  ctx.restore();
}

/** What a set of fronts looks like on a chart, kept for the next frame. */
const charted = new WeakMap<DrawnFront[], DrawnFront[]>();

/**
 * Weather-chart fronts. Symbols sit on the right of the drawn direction, the side the front moves
 * to. A cold front that has caught up with a warm front is drawn as occluded there. `raw`: as drawn.
 */
export function drawFronts(
  ctx: CanvasRenderingContext2D,
  toPx: (x: number, y: number) => [number, number],
  fronts: DrawnFront[],
  { symbols = true, width = 2.5, raw = false } = {},
): void {
  let shown = raw ? fronts : charted.get(fronts);
  if (!shown) {
    shown = chartFronts(fronts);
    charted.set(fronts, shown);
  }
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const front of shown) {
    const pts = curve(front.points.map((p) => toPx(p.x, 1 - p.y)));
    const color = FRONT_COLORS[front.kind] ?? INK;
    const line = () => {
      ctx.beginPath();
      pts.forEach(([x, y], n) => (n === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.stroke();
    };
    ctx.strokeStyle = HALO;
    ctx.lineWidth = 2 * width;
    line();
    ctx.lineWidth = width;
    if (front.kind === "stationary") {
      // Blue under a triangle and red under a dome, which take turns every SYMBOL_GAP.
      ctx.strokeStyle = FRONT_COLORS.cold;
      line();
      ctx.strokeStyle = FRONT_COLORS.warm;
      ctx.lineCap = "butt";
      ctx.setLineDash([SYMBOL_GAP, SYMBOL_GAP]);
      ctx.lineDashOffset = SYMBOL_GAP;
    } else {
      ctx.strokeStyle = color;
      if (front.kind === "outflow") ctx.setLineDash([9, 6]);
    }
    line();
    ctx.setLineDash([]);
    ctx.lineCap = "round";
    if (symbols && front.kind !== "outflow") drawFrontSymbols(ctx, pts, front, color);
  }
  ctx.restore();
}

/** Distance between the symbols on a front (px). */
const SYMBOL_GAP = 38;

/** A smooth line through the drawn points, as fronts are analysed. */
function curve(pts: [number, number][]): [number, number][] {
  if (pts.length < 3) return pts;
  const out: [number, number][] = [];
  const at = (i: number) => pts[Math.min(pts.length - 1, Math.max(0, i))];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const parts = Math.min(24, Math.max(1, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / 8)));
    for (let n = 0; n < parts; n++) {
      const t = n / parts;
      const mix = (k: 0 | 1) =>
        0.5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t * t + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * t ** 3);
      out.push([mix(0), mix(1)]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function drawFrontSymbols(
  ctx: CanvasRenderingContext2D,
  pts: [number, number][],
  front: DrawnFront,
  color: string,
): void {
  const gap = front.kind === "dryline" ? 17 : SYMBOL_GAP;
  const r = front.kind === "dryline" ? 5 : 7.5;
  let along = gap / 2;
  let n = 0;
  for (let s = 0; s + 1 < pts.length; s++) {
    const [ax, ay] = pts[s];
    const [bx, by] = pts[s + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const a = Math.atan2(by - ay, bx - ax);
    for (; along < len; along += gap, n++) {
      // Stationary: cold triangles one way, warm domes the other. Occluded: both the same way.
      const dome =
        front.kind === "warm" ||
        front.kind === "dryline" ||
        ((front.kind === "stationary" || front.kind === "occluded") && n % 2 === 1);
      const flip = front.kind === "stationary" && dome ? -1 : 1;
      ctx.save();
      ctx.translate(ax + Math.cos(a) * along, ay + Math.sin(a) * along);
      ctx.rotate(a);
      ctx.scale(1, flip);
      ctx.beginPath();
      if (dome) ctx.arc(0, 0, r, 0, Math.PI);
      else {
        ctx.moveTo(-r, 0);
        ctx.lineTo(r, 0);
        ctx.lineTo(0, r * 1.35);
        ctx.closePath();
      }
      ctx.fillStyle =
        front.kind === "stationary"
          ? dome
            ? FRONT_COLORS.warm
            : FRONT_COLORS.cold
          : color;
      ctx.strokeStyle = HALO;
      ctx.lineWidth = 1;
      if (front.kind !== "dryline") {
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
    }
    along -= len;
  }
}

/**
 * Standard station barbs: half 5 kt, full 10 kt, pennant 50 kt. Feathers sit
 * on the low-pressure side, so they swap sides in the southern hemisphere.
 */
export function drawWindBarbs(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  size: Size,
  nx: number,
  ny: number,
  samples: SurfaceWindSample[],
  south: boolean,
  scale: number,
  stride: number,
): void {
  if (!samples.length) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // Samples kept for a replay can be closer together than the mesh asked for.
  const every = Math.max(1, Math.round(stride / sampleGap(samples)));
  const rows = new Map<number, number>();
  const cols = new Map<number, number>();
  for (const s of samples) {
    if (!cols.has(s.i)) cols.set(s.i, cols.size);
    if (!rows.has(s.j)) rows.set(s.j, rows.size);
  }
  const paths = new Path2D();
  const flags = new Path2D();
  for (const s of samples) {
    if (cols.get(s.i)! % every || rows.get(s.j)! % every) continue;
    const x = box.x + ((s.i + 0.5) / nx) * box.w;
    const y = box.y + ((ny - 0.5 - s.j) / ny) * box.h;
    if (x < -20 || y < -20 || x > size.w + 20 || y > size.h + 20) continue;
    addBarb(paths, flags, x, y, s, south ? -1 : 1, scale);
  }
  ctx.strokeStyle = HALO;
  const line = Math.max(0.8, 1.4 * Math.sqrt(scale));
  ctx.lineWidth = line + 2;
  ctx.stroke(paths);
  ctx.stroke(flags);
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  ctx.lineWidth = line;
  ctx.stroke(paths);
  ctx.fill(flags);
  ctx.restore();
}

/** Cells between neighbouring samples. */
export function sampleGap(samples: SurfaceWindSample[]): number {
  const first = samples[0].i;
  let gap = Infinity;
  for (const s of samples) {
    const d = Math.abs(s.i - first);
    if (d > 0 && d < gap) gap = d;
  }
  return Number.isFinite(gap) ? gap : 1;
}

function addBarb(
  paths: Path2D,
  flags: Path2D,
  x: number,
  y: number,
  s: SurfaceWindSample,
  side: number,
  k: number,
): void {
  let kt = Math.round((s.spd * 1.943844) / 5) * 5;
  if (kt < 5) {
    paths.moveTo(x + 2.5 * k, y);
    paths.arc(x, y, 2.5 * k, 0, Math.PI * 2);
    return;
  }
  // The staff points to where the wind comes from.
  const ux = -s.u / s.spd;
  const uy = s.v / s.spd;
  const L = 22 * k;
  const fx = -uy * side * k;
  const fy = ux * side * k;
  paths.moveTo(x, y);
  paths.lineTo(x + ux * L, y + uy * L);
  let d = L;
  for (; kt >= 50; kt -= 50, d -= 6 * k) {
    flags.moveTo(x + ux * d, y + uy * d);
    flags.lineTo(x + ux * (d - 2 * k) + fx * 9, y + uy * (d - 2 * k) + fy * 9);
    flags.lineTo(x + ux * (d - 5 * k), y + uy * (d - 5 * k));
    flags.closePath();
  }
  if (kt === 5 && d === L) d -= 4 * k;
  for (; kt >= 10; kt -= 10, d -= 4 * k) {
    paths.moveTo(x + ux * d, y + uy * d);
    paths.lineTo(x + ux * (d + 3 * k) + fx * 9, y + uy * (d + 3 * k) + fy * 9);
  }
  if (kt >= 5) {
    paths.moveTo(x + ux * d, y + uy * d);
    paths.lineTo(x + ux * (d + 1.5 * k) + fx * 5, y + uy * (d + 1.5 * k) + fy * 5);
  }
}

/** Colours of the enhanced Fujita classes, EF0 to EF5. */
const EF_COLORS = ["#7fd4ff", "#6fe07a", "#ffe14d", "#ff9a3d", "#ff4d4d", "#ff5de0"];

/** Tornado paths and where each tornado is, in map coordinates from the south-west. */
export interface TornadoOverlay {
  tracks: {
    spin: 1 | -1;
    onGround: boolean;
    /** Clock time of touchdown and of lifting. */
    from: string;
    to: string;
    /** `w`: width of the damage as a share of the map. */
    points: { t: number; x: number; y: number; ef: number; w: number }[];
  }[];
  now: { x: number; y: number; ef: number; onGround: boolean; spin: 1 | -1 }[];
  /** Their wind where the radar looks. */
  radar?: ScanVortex[];
}

/** A curved arrow that turns the way the tornado does, seen from above (north is up). */
function spinArrow(ctx: CanvasRenderingContext2D, x: number, y: number, spin: 1 | -1): void {
  const r = 5;
  const acw = spin > 0;
  const a0 = -0.4;
  const a1 = acw ? a0 - 4.6 : a0 + 4.6;
  const ex = x + r * Math.cos(a1);
  const ey = y + r * Math.sin(a1);
  const dir = a1 + (acw ? -1 : 1) * (Math.PI / 2);
  for (const [colour, w] of [[HALO, 4], [INK, 1.6]] as const) {
    ctx.strokeStyle = colour;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.arc(x, y, r, a0, a1, acw);
    ctx.moveTo(ex - 4.5 * Math.cos(dir - 0.6), ey - 4.5 * Math.sin(dir - 0.6));
    ctx.lineTo(ex, ey);
    ctx.lineTo(ex - 4.5 * Math.cos(dir + 0.6), ey - 4.5 * Math.sin(dir + 0.6));
    ctx.stroke();
  }
}

/** Paths as wide as the damage and coloured by strength, with a marker on each tornado. `until` cuts them off for a replay, and labels stay left of `right`. */
export function drawTornadoes(
  ctx: CanvasRenderingContext2D,
  toPx: (x: number, y: number) => [number, number],
  overlay: TornadoOverlay,
  until: number | null,
  right: number,
  /** Thin paths and small marks, so that the map under them stays visible. */
  slim = false,
): void {
  const marks = until === null ? [...overlay.now] : [];
  /** Where each path starts and stops, with its time. */
  const ends: [number, number, string][] = [];
  ctx.save();
  ctx.lineCap = "round";
  for (const track of overlay.tracks) {
    const pts = until === null ? track.points : track.points.filter((p) => p.t <= until);
    if (!pts.length) continue;
    const px = pts.map((p) => toPx(p.x, 1 - p.y));
    const scale = Math.abs(toPx(1, 0)[0] - toPx(0, 0)[0]);
    // First a dark outline, then the damage, then a thin line along the middle.
    for (const pass of [0, 1, 2]) {
      for (let n = 0; n < px.length; n++) {
        const [ax, ay] = px[Math.max(0, n - 1)];
        const wide = slim ? 2 : Math.max(3, pts[n].w * scale);
        if (pass === 2 && wide < 7) break;
        ctx.lineWidth = pass === 0 ? wide + 2.5 : pass === 1 ? wide : 1.5;
        ctx.strokeStyle = pass === 1 ? EF_COLORS[Math.max(0, pts[n].ef)] : HALO;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(px[n][0], px[n][1]);
        ctx.stroke();
      }
    }
    // In a replay a tornado is on the ground while its path is still growing.
    const last = pts[pts.length - 1];
    const live = until === null ? track.onGround : pts.length < track.points.length;
    if (until !== null && live) marks.push({ ...last, onGround: true, spin: track.spin });
    // Next to the tornado itself the time would run into its label.
    const now = toPx(last.x, 1 - last.y);
    const clear = !live || Math.hypot(now[0] - px[0][0], now[1] - px[0][1]) > 46;
    ends.push([...px[0], clear ? track.from : ""]);
    // Only a path long enough on screen has room for both times.
    const far = Math.hypot(px[px.length - 1][0] - px[0][0], px[px.length - 1][1] - px[0][1]);
    if (!live) ends.push([...px[px.length - 1], far > 46 ? track.to : ""]);
  }
  ctx.font = "600 12px Segoe UI, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.font = "500 11px Segoe UI, sans-serif";
  for (const [x, y, time] of ends) {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, 2 * Math.PI);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.strokeStyle = HALO;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    if (time) haloText(ctx, time, x + 6 + ctx.measureText(time).width > right ? x - 6 - ctx.measureText(time).width : x + 6, y + 9);
  }
  ctx.font = "600 12px Segoe UI, sans-serif";
  for (const m of marks) {
    const [x, py] = toPx(m.x, 1 - m.y);
    const s = m.onGround && !slim ? 8 : 6;
    // Above the pair of winds, not on it.
    const y = slim ? py - 14 : py;
    ctx.beginPath();
    ctx.moveTo(x - s, y - s * 1.6);
    ctx.lineTo(x + s, y - s * 1.6);
    ctx.lineTo(x, y);
    ctx.closePath();
    ctx.strokeStyle = HALO;
    ctx.lineWidth = 4;
    ctx.stroke();
    if (m.onGround) {
      ctx.fillStyle = EF_COLORS[Math.max(0, m.ef)];
      ctx.fill();
    }
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    const label = m.onGround ? `EF${Math.max(0, m.ef)}` : "funnel";
    const wide = ctx.measureText(label).width + 18;
    const at = x + s + 5 + wide > right ? x - s - 5 - wide : x + s + 5;
    spinArrow(ctx, at + 6, y - s, m.spin);
    haloText(ctx, label, at + 16, y - s);
  }
  ctx.restore();
}

/** Tornado vortex signatures the radar found: a ring round the pair and the jump in wind across it. */
export function drawSignatures(
  ctx: CanvasRenderingContext2D,
  toPx: (x: number, y: number) => [number, number],
  found: Signature[],
  left: number,
): void {
  ctx.save();
  ctx.font = "600 12px Segoe UI, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const km = Math.abs(toPx(1, 0)[0] - toPx(0, 0)[0]);
  for (const s of found) {
    const [x, y] = toPx(s.x, 1 - s.y);
    const r = Math.max(9, km * 0.012);
    for (const [colour, w] of [[HALO, 4.5], [INK, 1.8]] as const) {
      ctx.strokeStyle = colour;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.stroke();
    }
    const label = `TVS ${Math.round(s.shear)} m/s`;
    const wide = ctx.measureText(label).width;
    // On the left, because a tornado's own label is on the right of it.
    haloText(ctx, label, x - r - 4 - wide < left ? x + r + 4 : x - r - 4 - wide, y - 0.7 * r);
  }
  ctx.restore();
}

/** Live flashes: bolt to ground, star in cloud, red sprite above. */
export function drawLightning(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  nx: number,
  ny: number,
  marks: LightningMark[],
): void {
  for (const m of marks) {
    const x = box.x + ((m.i + 0.5) / nx) * box.w;
    const y = box.y + ((ny - 0.5 - m.j) / ny) * box.h;
    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, m.alpha));
    ctx.translate(x, y);
    ctx.lineJoin = "round";
    ctx.strokeStyle = HALO;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    if (m.kind === "sprite") {
      ctx.moveTo(0, 9);
      ctx.lineTo(0, -2);
      ctx.moveTo(-4, -7);
      ctx.lineTo(0, -2);
      ctx.lineTo(4, -8);
      ctx.strokeStyle = "#ff4860";
      ctx.lineWidth = 2;
      ctx.stroke();
    } else if (m.kind === "spider") {
      ctx.moveTo(-10, -1);
      ctx.lineTo(-5, 2.5);
      ctx.lineTo(-1, -2.5);
      ctx.lineTo(4, 2);
      ctx.lineTo(10, -1);
      ctx.moveTo(-4, 2.5);
      ctx.lineTo(-6, 7);
      ctx.moveTo(3, 2);
      ctx.lineTo(5, 7);
      ctx.strokeStyle = "#d2e2ff";
      ctx.lineWidth = 2;
      ctx.stroke();
    } else if (m.kind === "ic" || m.kind === "ribbon" || m.kind === "ca") {
      for (let n = 0; n < 8; n++) {
        const r = n % 2 === 0 ? 8 : 3.2;
        const a = (n / 8) * Math.PI * 2 - Math.PI / 2;
        if (n === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      ctx.closePath();
      ctx.fillStyle = "#d4ecff";
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.moveTo(1, -10);
      ctx.lineTo(-5, 1);
      ctx.lineTo(-0.5, 1);
      ctx.lineTo(-2, 10);
      ctx.lineTo(5, -2);
      ctx.lineTo(0.5, -2);
      ctx.closePath();
      const positive = m.kind === "poscg" || m.kind === "anvil";
      ctx.fillStyle = positive ? "#ff9648" : "#ffeca0";
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
}

export function drawScaleBar(
  ctx: CanvasRenderingContext2D,
  box: MapBox,
  size: Size,
  extent: Extent,
): void {
  const px = box.w / extent.xKm;
  const km = niceStep(70 / px);
  const w = km * px;
  const x = Math.min(size.w, box.x + box.w) - 14 - w;
  const y = Math.min(size.h, box.y + box.h) - 26;
  ctx.save();
  ctx.lineCap = "butt";
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? HALO : INK;
    ctx.lineWidth = pass === 0 ? 4.5 : 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y - 5);
    ctx.lineTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y - 5);
    ctx.stroke();
  }
  ctx.font = `600 11px ${MAP_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  haloText(ctx, `${Number(km.toPrecision(3))} km`, x + w / 2, y - 3);
  ctx.restore();
}

/** Cursor cross shared by every open map. */
export function drawCross(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  for (const pass of [0, 1]) {
    ctx.strokeStyle = pass === 0 ? HALO : INK;
    ctx.lineWidth = pass === 0 ? 3.5 : 1.4;
    ctx.beginPath();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.moveTo(x + dx * 4, y + dy * 4);
      ctx.lineTo(x + dx * 12, y + dy * 12);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function drawPin(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#0b0d0f";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.bezierCurveTo(x - 3, y - 7, x - 8, y - 10, x - 8, y - 15);
  ctx.arc(x, y - 15, 8, Math.PI, 0);
  ctx.bezierCurveTo(x + 8, y - 10, x + 3, y - 7, x, y);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#0b0d0f";
  ctx.beginPath();
  ctx.arc(x, y - 15, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Cross-section line with A and B at its ends. */
export function drawSectionLine(
  ctx: CanvasRenderingContext2D,
  a: [number, number],
  b: [number, number] | null,
): void {
  ctx.save();
  ctx.lineCap = "round";
  if (b) {
    for (const pass of [0, 1]) {
      ctx.strokeStyle = pass === 0 ? HALO : INK;
      ctx.lineWidth = pass === 0 ? 5 : 2;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }
  }
  ctx.font = `700 11px ${MAP_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const end = (p: [number, number], name: string) => {
    ctx.beginPath();
    ctx.arc(p[0], p[1], 8.5, 0, Math.PI * 2);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.strokeStyle = "#0b0d0f";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#0b0d0f";
    ctx.fillText(name, p[0], p[1] + 0.5);
  };
  if (b) end(b, "B");
  end(a, "A");
  ctx.restore();
}

export function drawNestBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  ctx.save();
  ctx.strokeStyle = HALO;
  ctx.lineWidth = 4;
  ctx.strokeRect(x, y, w, h);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(x, y, w, h);
  ctx.font = `600 11px ${MAP_FONT}`;
  ctx.textBaseline = "bottom";
  ctx.setLineDash([]);
  haloText(ctx, "Nest", x + 2, y - 4);
  ctx.restore();
}
