/** Draws the synoptic model's weather over the coastlines of the world. */
import { niceStep, traceContour } from "../render/map2d/contours";
import { MAP_FONT } from "../render/map2d/overlays";
import { coastRings, landShare } from "./earth";
import type { StormReport } from "./ChannelModel";
import type { MapState } from "./synoptic.worker";

export type WorldLayer = "rain" | "cloud" | "temp" | "upper" | "jet" | "storm";

type Rgb = [number, number, number];
type Stop = [number, Rgb];

export interface LayerInfo {
  id: WorldLayer;
  label: string;
  title: string;
  unit: string;
  stops: Stop[];
  /** Values marked under the legend. */
  ticks: number[];
}

export const WORLD_LAYERS: LayerInfo[] = [
  {
    id: "rain", label: "Rain and pressure", title: "Rain and snow, cloud, and sea-level pressure every 4 hPa",
    unit: "mm/h",
    stops: [[0.05, [92, 142, 176]], [0.3, [74, 156, 214]], [0.8, [63, 190, 160]], [1.6, [232, 206, 88]], [3, [226, 112, 62]], [5, [196, 52, 84]]],
    ticks: [0.05, 1, 2, 3, 4, 5],
  },
  {
    id: "cloud", label: "Clouds", title: "Share of the sky under cloud, with sea-level pressure", unit: "%",
    stops: [[0, [40, 52, 66]], [40, [104, 116, 130]], [75, [176, 184, 192]], [100, [240, 243, 246]]],
    ticks: [0, 25, 50, 75, 100],
  },
  {
    id: "temp", label: "Temperature", title: "Temperature about 1.5 km up, where fronts show best, with sea-level pressure",
    unit: "°C",
    stops: [[-35, [122, 78, 160]], [-20, [66, 92, 180]], [-8, [74, 160, 206]], [0, [150, 206, 200]], [8, [236, 220, 140]], [16, [232, 150, 72]], [26, [190, 56, 52]]],
    ticks: [-30, -20, -10, 0, 10, 20],
  },
  {
    id: "upper", label: "Upper air", title: "Height of the 500 hPa surface, about 5.5 km up. Troughs dip toward the equator, ridges bulge toward the pole",
    unit: "m",
    stops: [[4950, [92, 70, 150]], [5200, [66, 110, 186]], [5400, [84, 176, 196]], [5600, [196, 214, 150]], [5750, [232, 178, 92]], [5900, [198, 88, 60]]],
    ticks: [5000, 5200, 5400, 5600, 5800],
  },
  {
    id: "jet", label: "Jet stream", title: "Wind about 10 km up", unit: "m/s",
    stops: [[12, [40, 58, 78]], [25, [48, 116, 150]], [35, [84, 186, 164]], [48, [236, 214, 110]], [65, [226, 110, 70]], [85, [184, 48, 110]]],
    ticks: [20, 35, 50, 65, 80],
  },
  {
    id: "storm", label: "Storm energy", title: "Energy that low air would gain by rising (CAPE), with sea-level pressure. High values feed strong thunderstorms",
    unit: "J/kg",
    stops: [[100, [58, 88, 92]], [500, [92, 156, 108]], [1200, [226, 206, 92]], [2200, [228, 122, 58]], [3500, [192, 46, 66]], [5000, [150, 40, 130]]],
    ticks: [500, 1500, 2500, 3500, 4500],
  },
];

const INK = "#f3f5f6";
const HALO = "rgba(8, 10, 12, 0.85)";
const SEA: Rgb = [30, 38, 48];
const LAND: Rgb = [62, 66, 66];

export function legendCss(l: LayerInfo): string {
  const lo = l.stops[0][0];
  const hi = l.stops[l.stops.length - 1][0];
  return `linear-gradient(90deg, ${l.stops.map(([v, c]) => `rgb(${c.join(",")}) ${(((v - lo) / (hi - lo)) * 100).toFixed(1)}%`).join(", ")})`;
}

/** Colour table of 512 steps between the first and the last stop. */
function table(l: LayerInfo): Uint8Array {
  const out = new Uint8Array(512 * 3);
  const lo = l.stops[0][0];
  const hi = l.stops[l.stops.length - 1][0];
  let s = 0;
  for (let i = 0; i < 512; i++) {
    const v = lo + ((hi - lo) * i) / 511;
    while (s < l.stops.length - 2 && v > l.stops[s + 1][0]) s++;
    const [a, ca] = l.stops[s];
    const [b, cb] = l.stops[s + 1];
    const w = Math.min(1, Math.max(0, (v - a) / (b - a)));
    for (let c = 0; c < 3; c++) out[3 * i + c] = ca[c] + (cb[c] - ca[c]) * w;
  }
  return out;
}

export interface WorldView {
  /** Longitude in the middle, degrees. */
  lon: number;
  /** Latitude in the middle, degrees. */
  lat: number;
  /** Pixels per degree of latitude; longitude takes cos 45° of that. */
  zoom: number;
}

const SQUEEZE = Math.SQRT1_2;

export function toPixel(v: WorldView, w: number, h: number, lon: number, lat: number): { x: number; y: number } {
  const d = ((((lon - v.lon + 180) % 360) + 360) % 360) - 180;
  return { x: w / 2 + d * v.zoom * SQUEEZE, y: h / 2 - (lat - v.lat) * v.zoom };
}

export function toPlace(v: WorldView, w: number, h: number, x: number, y: number): { lon: number; lat: number } {
  const lon = v.lon + (x - w / 2) / (v.zoom * SQUEEZE);
  return { lon: ((((lon + 180) % 360) + 360) % 360) - 180, lat: v.lat - (y - h / 2) / v.zoom };
}

/** Field value at a place, straight between cells. */
export function valueAt(s: MapState, f: Float32Array, lon: number, lat: number): number {
  const x = ((((lon + 180) % 360) + 360) % 360) / (360 / s.nx) - 0.5;
  const y = Math.min(s.ny - 1, Math.max(0, (lat - s.lat0) / s.dLat - 0.5));
  const i = Math.floor(x);
  const j = Math.min(s.ny - 2, Math.floor(y));
  const fx = x - i;
  const fy = y - j;
  const a = ((i % s.nx) + s.nx) % s.nx;
  const b = (a + 1) % s.nx;
  const r = j * s.nx;
  return (f[r + a] * (1 - fx) + f[r + b] * fx) * (1 - fy) + (f[r + s.nx + a] * (1 - fx) + f[r + s.nx + b] * fx) * fy;
}

/** Part of the storm's area, along each edge, in which its rain passes over into that of the model. */
const SEAM = 0.12;

/** Rain at a place: that of the storm simulation inside its area, and `around` outside. */
function stormOver(r: StormReport | null, lon: number, lat: number, around: number): number {
  if (!r) return around;
  const perDeg = 111_195;
  const y = ((lat - r.lat) * perDeg) / r.yExtent + 0.5;
  if (y <= 0 || y >= 1) return around;
  const east = ((((lon - r.lon + 180) % 360) + 360) % 360) - 180;
  const x = (east * perDeg * Math.cos((r.lat * Math.PI) / 180)) / r.xExtent + 0.5;
  if (x <= 0 || x >= 1) return around;
  const { n, rain } = r;
  const px = Math.min(n - 1, Math.max(0, x * n - 0.5));
  const py = Math.min(n - 1, Math.max(0, y * n - 0.5));
  const i = Math.min(n - 2, Math.floor(px));
  const j = Math.min(n - 2, Math.floor(py));
  const fx = px - i;
  const fy = py - j;
  const o = i + j * n;
  const here = (rain[o] * (1 - fx) + rain[o + 1] * fx) * (1 - fy) + (rain[o + n] * (1 - fx) + rain[o + n + 1] * fx) * fy;
  const w = Math.min(1, Math.min(x, 1 - x, y, 1 - y) / SEAM);
  return around + (here - around) * w;
}

interface Centre {
  lon: number;
  lat: number;
  hPa: number;
  low: boolean;
}

/** Highs and lows: the deepest and highest points within about 800 km. */
function centres(s: MapState): Centre[] {
  const { nx, ny, lat0, dLat } = s;
  const p = s.maps.mslp;
  const out: Centre[] = [];
  for (let j = 2; j < ny - 2; j++) {
    const lat = lat0 + (j + 0.5) * dLat;
    const ry = Math.round(8 / dLat);
    const rx = Math.round((8 / Math.cos((lat * Math.PI) / 180)) / (360 / nx));
    for (let i = 0; i < nx; i++) {
      const here = p[i + j * nx];
      let low = true;
      let high = true;
      let sum = 0;
      let count = 0;
      for (let b = Math.max(0, j - ry); b <= Math.min(ny - 1, j + ry) && (low || high); b++) {
        for (let a = -rx; a <= rx; a++) {
          if (a === 0 && b === j) continue;
          const x = p[((i + a + nx) % nx) + b * nx];
          if (x <= here) low = false;
          if (x >= here) high = false;
          sum += x;
          count++;
        }
      }
      if ((low || high) && Math.abs(sum / count - here) > 1.5) {
        out.push({ lon: -180 + ((i + 0.5) * 360) / nx, lat, hPa: here, low });
      }
    }
  }
  return out;
}

export interface WorldPlace {
  lon: number;
  lat: number;
  xKm: number;
  yKm: number;
}

export class WorldPainter {
  private image = document.createElement("canvas");
  private coast = coastRings();
  private tables = new Map<WorldLayer, Uint8Array>();
  private land = { nx: 720, ny: 360, share: null as Float32Array | null };

  isLand(lon: number, lat: number): boolean {
    const { land } = this;
    land.share ??= landShare(land.nx, land.ny, -90, 0.5);
    return land.share[Math.min(land.nx - 1, Math.floor((lon + 180) * 2)) + Math.floor((lat + 90) * 2) * land.nx] > 0.5;
  }

  draw(canvas: HTMLCanvasElement, v: WorldView, s: MapState | null, layer: LayerInfo, arrows: boolean, place: WorldPlace | null, storm: StormReport | null = null, over?: (ctx: CanvasRenderingContext2D, w: number, h: number) => void): void {
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.paint(w, h, v, s, layer, storm);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(this.image, 0, 0, w, h);
    this.lines(ctx, w, h, v);
    if (s) {
      if (layer.id === "upper") this.contours(ctx, w, h, v, s, s.maps.z500, 60, false);
      else if (layer.id !== "jet") this.contours(ctx, w, h, v, s, s.maps.mslp, 4, layer.id !== "rain");
      if (arrows || layer.id === "jet") this.arrows(ctx, w, h, v, s, layer.id === "jet" || layer.id === "upper");
      if (layer.id !== "upper" && layer.id !== "jet") this.marks(ctx, w, h, v, s);
    }
    over?.(ctx, w, h);
    if (place) this.place(ctx, w, h, v, place);
  }

  /** Colours, one dot for every 2 × 2 pixels. */
  private paint(w: number, h: number, v: WorldView, s: MapState | null, layer: LayerInfo, storm: StormReport | null): void {
    const iw = Math.ceil(w / 2);
    const ih = Math.ceil(h / 2);
    const { image } = this;
    if (image.width !== iw || image.height !== ih) {
      image.width = iw;
      image.height = ih;
    }
    const ctx = image.getContext("2d")!;
    const px = ctx.createImageData(iw, ih);
    const { land } = this;
    land.share ??= landShare(land.nx, land.ny, -90, 0.5);
    let lut = this.tables.get(layer.id);
    if (!lut) this.tables.set(layer.id, (lut = table(layer)));
    const lo = layer.stops[0][0];
    const span = layer.stops[layer.stops.length - 1][0] - lo;
    const m = s?.maps;
    for (let y = 0; y < ih; y++) {
      const lat = toPlace(v, w, h, 0, 2 * y + 1).lat;
      const out = !s || lat < s.lat0 || lat > s.lat0 + s.ny * s.dLat;
      const row = Math.min(land.ny - 1, Math.max(0, Math.floor((lat + 90) * 2)));
      for (let x = 0; x < iw; x++) {
        const lon = toPlace(v, w, h, 2 * x + 1, 0).lon;
        const o = 4 * (x + y * iw);
        const g = land.share[Math.min(land.nx - 1, Math.floor((lon + 180) * 2)) + row * land.nx];
        let r0 = SEA[0] + (LAND[0] - SEA[0]) * g;
        let g0 = SEA[1] + (LAND[1] - SEA[1]) * g;
        let b0 = SEA[2] + (LAND[2] - SEA[2]) * g;
        if (!out && m) {
          let value: number;
          let cover: number;
          if (layer.id === "rain") {
            const c = Math.max(0, valueAt(s, m.cloud, lon, lat) - 0.3) * 0.55;
            r0 += (176 - r0) * c;
            g0 += (184 - g0) * c;
            b0 += (192 - b0) * c;
            value = stormOver(storm, lon, lat, valueAt(s, m.rain, lon, lat));
            cover = Math.min(1, Math.max(0, (value - 0.04) / 0.2)) * 0.9;
          } else if (layer.id === "cloud") {
            value = 100 * valueAt(s, m.cloud, lon, lat);
            cover = Math.min(0.95, value / 85);
          } else if (layer.id === "temp") {
            value = valueAt(s, m.t850, lon, lat);
            cover = 0.86 - 0.12 * g;
          } else if (layer.id === "upper") {
            value = valueAt(s, m.z500, lon, lat);
            cover = 0.82 - 0.12 * g;
          } else if (layer.id === "jet") {
            value = Math.hypot(valueAt(s, m.u250, lon, lat), valueAt(s, m.v250, lon, lat));
            cover = Math.min(0.88, Math.max(0, (value - 10) / 12));
          } else {
            value = valueAt(s, m.cape, lon, lat);
            cover = Math.min(0.86, Math.max(0, (value - 60) / 300));
          }
          const t = 3 * Math.round(511 * Math.min(1, Math.max(0, (value - lo) / span)));
          r0 += (lut[t] - r0) * cover;
          g0 += (lut[t + 1] - g0) * cover;
          b0 += (lut[t + 2] - b0) * cover;
        } else {
          r0 *= 0.6;
          g0 *= 0.6;
          b0 *= 0.6;
        }
        px.data[o] = r0;
        px.data[o + 1] = g0;
        px.data[o + 2] = b0;
        px.data[o + 3] = 255;
      }
    }
    ctx.putImageData(px, 0, 0);
  }

  /** Runs `path` for each copy of the world that is in view. */
  private worlds(w: number, v: WorldView, path: (shift: number) => void): void {
    const half = w / 2 / (v.zoom * SQUEEZE);
    const from = Math.floor((v.lon - half + 180) / 360);
    const to = Math.floor((v.lon + half + 180) / 360);
    for (let n = from; n <= to; n++) path(360 * n);
  }

  private lines(ctx: CanvasRenderingContext2D, w: number, h: number, v: WorldView): void {
    ctx.save();
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(12, 14, 16, 0.75)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    this.worlds(w, v, (shift) => {
      for (const r of this.coast) {
        let pen = false;
        for (let i = 0; i < r.length; i += 2) {
          // The edge of the map cuts the land of eastern Asia and Antarctica: no coast there.
          if (Math.abs(r[i]) > 179.9) {
            pen = false;
            continue;
          }
          const x = w / 2 + (r[i] + shift - v.lon) * v.zoom * SQUEEZE;
          const y = h / 2 - (r[i + 1] - v.lat) * v.zoom;
          if (pen) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          pen = true;
        }
      }
    });
    ctx.stroke();
    ctx.restore();
  }

  private contours(
    ctx: CanvasRenderingContext2D, w: number, h: number, v: WorldView, s: MapState, f: Float32Array, step: number, faint: boolean,
  ): void {
    // One column more on each side joins the lines across the date line.
    const nx = s.nx + 2;
    const wide = new Float32Array(nx * s.ny);
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = 0; j < s.ny; j++) {
      for (let i = 0; i < nx; i++) {
        const x = f[((i - 1 + s.nx) % s.nx) + j * s.nx];
        wide[i + j * nx] = x;
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
    }
    const dLon = 360 / s.nx;
    ctx.save();
    ctx.lineJoin = "round";
    ctx.strokeStyle = faint ? "rgba(243, 245, 246, 0.5)" : "rgba(243, 245, 246, 0.82)";
    ctx.lineWidth = faint ? 0.9 : 1.2;
    ctx.beginPath();
    for (let level = Math.ceil(lo / step) * step; level < hi; level += step) {
      for (const line of traceContour(wide, nx, s.ny, level)) {
        this.worlds(w, v, (shift) => {
          for (let i = 0; i < line.length; i += 2) {
            const lon = -180 + (line[i] * nx - 1) * dLon + shift;
            const lat = s.lat0 + line[i + 1] * s.ny * s.dLat;
            const x = w / 2 + (lon - v.lon) * v.zoom * SQUEEZE;
            const y = h / 2 - (lat - v.lat) * v.zoom;
            if (i) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
          }
        });
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private arrows(ctx: CanvasRenderingContext2D, w: number, h: number, v: WorldView, s: MapState, high: boolean): void {
    const u = high ? s.maps.u250 : s.maps.u10;
    const vv = high ? s.maps.v250 : s.maps.v10;
    const full = high ? 45 : 14;
    const gap = 34;
    // Arrows stay on the ground while the map is dragged.
    const step = niceStep(gap / v.zoom);
    const path = new Path2D();
    const from = toPlace(v, w, h, 0, h);
    const across = w / (v.zoom * SQUEEZE);
    const first = Math.ceil((v.lon - across / 2) / (step * 1.5)) * step * 1.5;
    for (let lat = Math.ceil(from.lat / step) * step; lat < from.lat + h / v.zoom; lat += step) {
      if (lat < s.lat0 + s.dLat || lat > s.lat0 + (s.ny - 1) * s.dLat) continue;
      for (let lon = first; lon < v.lon + across / 2; lon += step * 1.5) {
        const a = valueAt(s, u, lon, lat);
        const b = valueAt(s, vv, lon, lat);
        const spd = Math.hypot(a, b);
        if (spd < full * 0.08) continue;
        const len = Math.min(26, 5 + (20 * spd) / full);
        const dx = a / spd;
        const dy = -b / spd;
        const x = w / 2 + (lon - v.lon) * v.zoom * SQUEEZE + (dx * len) / 2;
        const y = h / 2 - (lat - v.lat) * v.zoom + (dy * len) / 2;
        path.moveTo(x - dx * len, y - dy * len);
        path.lineTo(x, y);
        path.moveTo(x - dx * 5 - dy * 3, y - dy * 5 + dx * 3);
        path.lineTo(x, y);
        path.lineTo(x - dx * 5 + dy * 3, y - dy * 5 - dx * 3);
      }
    }
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(8, 10, 12, 0.55)";
    ctx.lineWidth = 3;
    ctx.stroke(path);
    ctx.strokeStyle = "rgba(243, 245, 246, 0.9)";
    ctx.lineWidth = 1.2;
    ctx.stroke(path);
    ctx.restore();
  }

  private marks(ctx: CanvasRenderingContext2D, w: number, h: number, v: WorldView, s: MapState): void {
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const c of centres(s)) {
      const { x, y } = toPixel(v, w, h, c.lon, c.lat);
      if (x < 12 || x > w - 12 || y < 14 || y > h - 22) continue;
      ctx.font = `700 19px ${MAP_FONT}`;
      ctx.strokeStyle = HALO;
      ctx.lineWidth = 4;
      ctx.strokeText(c.low ? "L" : "H", x, y);
      ctx.fillStyle = c.low ? "#ff8f80" : "#8cc8f2";
      ctx.fillText(c.low ? "L" : "H", x, y);
      ctx.font = `600 11px ${MAP_FONT}`;
      ctx.lineWidth = 3;
      ctx.strokeText(c.hPa.toFixed(0), x, y + 15);
      ctx.fillStyle = INK;
      ctx.fillText(c.hPa.toFixed(0), x, y + 15);
    }
    ctx.restore();
  }

  private place(ctx: CanvasRenderingContext2D, w: number, h: number, v: WorldView, p: WorldPlace): void {
    const { x, y } = toPixel(v, w, h, p.lon, p.lat);
    const perDeg = 111.195;
    const bw = Math.max(9, (p.xKm / (perDeg * Math.cos((p.lat * Math.PI) / 180))) * v.zoom * SQUEEZE);
    const bh = Math.max(9, (p.yKm / perDeg) * v.zoom);
    ctx.save();
    const shape = () => {
      ctx.beginPath();
      ctx.rect(x - bw / 2, y - bh / 2, bw, bh);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        ctx.moveTo(x + dx * (bw / 2 + 3), y + dy * (bh / 2 + 3));
        ctx.lineTo(x + dx * (bw / 2 + 10), y + dy * (bh / 2 + 10));
      }
    };
    shape();
    ctx.strokeStyle = HALO;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = "#ffd84a";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }
}
