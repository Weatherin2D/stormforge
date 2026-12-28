/** Draws the painted land as a shaded relief map: used by the editor and the teleport map. */
import { SURFACE_N, resolveEditorCover, type NestRect, type SurfaceSpec } from "../sim/surface";
import { layeredNoise, type LandFields } from "../sim/landShapes";

export type LandView = "land" | "temp" | "soil" | "veg";

type Rgb = [number, number, number];
type Stop = [number, Rgb];

const HEIGHTS: Stop[] = [
  [0, [112, 132, 82]],
  [300, [132, 146, 90]],
  [900, [158, 148, 100]],
  [1700, [146, 124, 98]],
  [2600, [166, 156, 148]],
  [3400, [236, 238, 242]],
];
const TEMPS: Stop[] = [
  [2, [58, 92, 190]],
  [13, [82, 168, 200]],
  [22, [232, 206, 120]],
  [32, [206, 70, 48]],
];
const SOILS: Stop[] = [
  [0, [196, 164, 112]],
  [0.5, [112, 142, 132]],
  [1, [38, 92, 176]],
];
const PLANTS: Stop[] = [
  [0, [188, 172, 122]],
  [0.5, [112, 150, 78]],
  [1, [26, 88, 42]],
];

const PIXELS = 512;
let sheet: HTMLCanvasElement | null = null;
let image: ImageData | null = null;
let grain: Float32Array | null = null;

function ramp(stops: Stop[], v: number, out: Rgb): void {
  let i = 0;
  while (i < stops.length - 2 && v > stops[i + 1][0]) i++;
  const [a, ca] = stops[i];
  const [b, cb] = stops[i + 1];
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  for (let k = 0; k < 3; k++) out[k] = ca[k] + (cb[k] - ca[k]) * t;
}

/** Colour ramp of a view, for its legend. */
export function legendCss(view: LandView): string {
  const stops = view === "temp" ? TEMPS : view === "soil" ? SOILS : view === "veg" ? PLANTS : HEIGHTS;
  const lo = stops[0][0];
  const span = stops[stops.length - 1][0] - lo;
  return `linear-gradient(90deg, ${stops
    .map(([v, c]) => `rgb(${c.join(",")}) ${Math.round(((v - lo) / span) * 100)}%`)
    .join(", ")})`;
}

/** North is up. `spanM` is the width of the map, which sets how steep a slope is. */
export function drawLandRelief(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  f: LandFields,
  view: LandView,
  spanM: number,
  part: Pick<NestRect, "x0" | "y0" | "x1" | "y1"> | null = null,
): void {
  const P = PIXELS;
  if (!sheet || !image || !grain) {
    sheet = document.createElement("canvas");
    sheet.width = sheet.height = P;
    image = new ImageData(P, P);
    grain = new Float32Array(P * P);
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) grain[x + P * y] = layeredNoise(x / 22, y / 22, 7, 4) - 0.5;
  }
  const px = image.data;
  const n = SURFACE_N;
  const k = (n - 1) / (P - 1);
  // Small maps have steep slopes and huge ones hardly any; eased, so both read as relief.
  const lift = 0.8 / Math.pow(spanM / n, 0.75);
  const { terrain, water, waterTemp, soil, veg } = f;
  const c: Rgb = [0, 0, 0];
  for (let y = 0; y < P; y++) {
    const fy = (P - 1 - y) * k;
    const j = Math.min(n - 2, Math.floor(fy));
    const v = fy - j;
    for (let x = 0; x < P; x++) {
      const fx = x * k;
      const i = Math.min(n - 2, Math.floor(fx));
      const u = fx - i;
      const s = i + n * j;
      const w00 = (1 - u) * (1 - v);
      const w10 = u * (1 - v);
      const w01 = (1 - u) * v;
      const w11 = u * v;
      const at = (a: Float32Array) => a[s] * w00 + a[s + 1] * w10 + a[s + n] * w01 + a[s + n + 1] * w11;
      const g = grain[x + P * y];
      const share = at(water);
      // Light from the north-west, as on printed maps.
      const dx = (terrain[s + 1] - terrain[s]) * (1 - v) + (terrain[s + n + 1] - terrain[s + n]) * v;
      const dy = (terrain[s + n] - terrain[s]) * (1 - u) + (terrain[s + n + 1] - terrain[s + 1]) * u;
      const shade = Math.min(1.5, Math.max(0.42, 1 + (dx - dy) * lift));
      if (share + g * 0.25 > 0.5) {
        if (view === "temp") ramp(TEMPS, at(waterTemp), c);
        else {
          const deep = Math.min(1, Math.max(0, (share - 0.5) * 2));
          c[0] = 74 - 40 * deep;
          c[1] = 136 - 46 * deep;
          c[2] = 164 - 28 * deep;
        }
      } else {
        if (view === "soil") ramp(SOILS, at(soil), c);
        else if (view === "veg") ramp(PLANTS, at(veg), c);
        else {
          ramp(HEIGHTS, at(terrain), c);
          if (view === "temp") for (let q = 0; q < 3; q++) c[q] = c[q] * 0.35 + 34;
          else {
            const trees = Math.min(1, Math.max(0, (at(veg) + g * 0.5 - 0.22) * 2.2));
            const damp = 1 - 0.18 * at(soil);
            c[0] = c[0] * damp * (1 - trees) + 44 * trees;
            c[1] = c[1] * (0.5 + 0.5 * damp) * (1 - trees) + 84 * trees;
            c[2] = c[2] * damp * (1 - trees) + 48 * trees;
          }
        }
        for (let q = 0; q < 3; q++) c[q] *= shade * (1 + 0.1 * g);
      }
      const o = (x + P * y) * 4;
      px[o] = c[0];
      px[o + 1] = c[1];
      px[o + 2] = c[2];
      px[o + 3] = 255;
    }
  }
  sheet.getContext("2d")!.putImageData(image, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  const p = part ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
  ctx.drawImage(sheet, p.x0 * P, (1 - p.y1) * P, (p.x1 - p.x0) * P, (p.y1 - p.y0) * P, 0, 0, w, h);
}

/** Relief map of a run's land, or of the part of it that the 3D area covers. */
export function drawSurfaceRelief(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  spec: SurfaceSpec,
  spanM: number,
  part: NestRect | null,
): void {
  const cover = resolveEditorCover(spec);
  const terrain = spec.terrain ? Float32Array.from(spec.terrain) : new Float32Array(SURFACE_N * SURFACE_N);
  drawLandRelief(ctx, w, h, { ...cover, terrain }, "land", spanM, part);
}
