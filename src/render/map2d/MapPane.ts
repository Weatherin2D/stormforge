/** One map: colours, overlays, title, and legend. Several can share a view. */
import { MAP_PRODUCTS, type MapProductId } from "../../sim/mapProducts";
import { isSatellite, mapBytes } from "../../sim/satelliteScene";
import { windLevelOf, type SurfaceWindSample } from "../../sim/surfaceWinds";
import type { DrawnFront } from "../../sim/synoptic";
import { bandLevels, fillCss, legendTicks, makeFill, onLegend, type Fill } from "./bands";
import { ChartImage, PLAIN_LAND, type ChartMode, type LandSheet } from "./chart";
import { contourLevels, thinLevels, traceContour } from "./contours";
import { paintCells, paintSmooth, smoothFactor } from "./fieldImage";
import { MapHistory } from "./history";
import type { MapDisplay } from "./MapSettings";
import {
  drawCoast,
  drawPlaces,
  type MapPlace,
  drawContours,
  drawCentres,
  drawCross,
  drawFronts,
  drawGrid,
  drawLightning,
  drawNestBox,
  drawPin,
  drawRadarRings,
  drawScaleBar,
  drawSectionLine,
  drawSignatures,
  drawTornadoes,
  drawWindBarbs,
  sampleGap,
  MAP_FONT,
  type LightningMark,
  type MapBox,
  type TornadoOverlay,
} from "./overlays";
import { drawBubble, drawViewer } from "../spotMap";
import { Palette, formatValue } from "./palette";
import { SatelliteImage } from "./satellite";
import { RadarScan, isRadarProduct, needsEcho, type ScanVortex } from "./radarScan";

/** `chart`: filled in steps of round values with thin lines between, like printed weather charts. */
export type MapStyle = "chart" | "smooth" | "cells";
/** Radar products can also be drawn as the gates a radar would record. */
export type RadarStyle = "smooth" | "cells" | "gates";
/** Satellite products can also be drawn as the photograph a satellite would take. */
export type SatelliteStyle = "smooth" | "cells" | "photo";

export interface Cell {
  i: number;
  j: number;
}

/** What every open map has in common. */
export interface MapShared {
  nx: number;
  ny: number;
  extentX: number;
  extentY: number;
  /** 1 fits the whole domain. */
  zoom: number;
  /** Map point in the middle of the pane, 0..1 from the west and north. */
  centerX: number;
  centerY: number;
  style: MapStyle;
  radarStyle: RadarStyle;
  satelliteStyle: SatelliteStyle;
  display: MapDisplay;
  grid: boolean;
  winds: boolean;
  contours: boolean;
  showFronts: boolean;
  showLightning: boolean;
  showTornadoes: boolean;
  /** Southern hemisphere: wind barb feathers swap sides. */
  south: boolean;
  /** Cells between the wind barbs that are drawn. */
  barbStride: number;
  /** Pointer position in map coordinates, 0..1 from the west and north. */
  pointer: { x: number; y: number } | null;
  pin: Cell | null;
  /** Where the viewer of the 3D view stands, 0..1 from the west and north of the area shown in 3D, and the way they face. */
  viewer: { x: number; y: number; facingDeg: number } | null;
  showViewer: boolean;
  secA: Cell | null;
  secB: Cell | null;
  /** Placing warm bubbles: the pointer carries the outline of one. */
  placing: boolean;
  /** Radius of a placed bubble, metres. */
  bubbleRadius: number;
  /** Bubbles placed a moment ago, in parent-domain coordinates (y from the north). */
  bubbles: { x: number; y: number }[];
  /** Shoreline in parent-domain coordinates. */
  coast: number[][];
  /** Drawn roads, in shares of the map from its top left, and towns with their size likewise. */
  roads: number[][];
  places: MapPlace[];
  /** Heights and cover of the parent domain, or null for plain land. */
  land: LandSheet | null;
  nestBox: { x0: number; y0: number; x1: number; y1: number } | null;
  inNest: boolean;
  /** The maps are closed: new pictures are kept, but not painted until they open. */
  hidden: boolean;
  lightning: LightningMark[];
  tornadoes: TornadoOverlay;
  /** Replay time in simulation seconds, or null for live. */
  replay: number | null;
}

/** Pressure and height charts are read by their lines, so these always have them. */
const LINED = new Set<MapProductId>(["mslp", "z500", "thickness"]);
const MOST_CENTRES = 8;
/** Charts on which highs and lows are marked, with the least they must stand out. */
const CENTRES: Partial<Record<MapProductId, number>> = { mslp: 0.4, psfc: 0.4, z500: 12 };
/** Maps that stay empty over land without water. */
const NEEDS_WATER = new Set<MapProductId>(["sst", "coast"]);

const palettes = new Map<MapProductId, Palette>();

export function paletteFor(id: MapProductId): Palette {
  let p = palettes.get(id);
  if (!p) palettes.set(id, (p = new Palette(MAP_PRODUCTS[id])));
  return p;
}

export class MapPane {
  readonly root: HTMLElement;
  readonly view: HTMLElement;
  readonly history = new MapHistory();
  product: MapProductId = "refl";
  /** Output interval this map was last filled for. -1 asks for a new one. */
  bucket = -1;
  /** The same for the reflectivity behind a velocity map. */
  echoBucket = -1;
  /** A map has arrived since the product or grid changed. */
  filled = false;

  private readonly base: HTMLCanvasElement;
  private readonly top: HTMLCanvasElement;
  private readonly nameEl: HTMLElement;
  private readonly unitsEl: HTMLElement;
  private readonly rangeEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  private readonly barEl: HTMLElement;
  private readonly ticksEl: HTMLElement;
  private readonly markEl: HTMLElement;
  private readonly image = document.createElement("canvas");
  private field = new Float32Array(1);
  private liveRgba: Uint8Array | null = null;
  private liveTime = 0;
  private liveEcho: Uint8Array | null = null;
  /** Reflectivity under the velocity map that is shown. */
  private echo: Float32Array | null = null;
  private time = 0;
  private scan: RadarScan | null = null;
  private stale = false;
  private chart: ChartImage | null = null;
  /** The chart still has to take in the newest field or colours. */
  private chartNew = true;
  private fill: Fill | null = null;
  private legendKey = "";
  private centres: { x: number; y: number; high: boolean; label: string }[] = [];
  private photo: SatelliteImage | null = null;
  /** Newest satellite scene, and whether `photo` still has to take it in. */
  private scene: Uint8Array | null = null;
  private sceneNew = false;
  private vortices: ScanVortex[] = [];
  private winds: SurfaceWindSample[] = [];
  private levelWinds: SurfaceWindSample[] | null = null;
  private fronts: DrawnFront[] = [];
  private lines: { label: string; paths: number[][] }[] = [];
  private lo = 0;
  private hi = -1;
  private paintedStyle = "";
  private w = 0;
  private h = 0;
  private dpr = 1;

  constructor(private readonly shared: MapShared) {
    this.root = document.createElement("section");
    this.root.className = "map-pane";
    this.root.innerHTML = `
      <header class="map-pane__head">
        <button type="button" class="map-pane__title" title="Choose a view for this map">
          <span class="map-pane__name"></span><span class="map-pane__units"></span>
        </button>
        <span class="map-pane__range" title="Lowest and highest value on this map now"></span>
      </header>
      <div class="map-pane__view">
        <canvas class="map-pane__base"></canvas>
        <canvas class="map-pane__top"></canvas>
        <p class="map-pane__empty"></p>
      </div>
      <div class="map-pane__legend" aria-hidden="true">
        <div class="map-pane__bar"><i class="map-pane__mark"><b></b></i></div>
        <div class="map-pane__ticks"></div>
      </div>
    `;
    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    this.view = q(".map-pane__view");
    this.base = q<HTMLCanvasElement>(".map-pane__base");
    this.top = q<HTMLCanvasElement>(".map-pane__top");
    this.nameEl = q(".map-pane__name");
    this.unitsEl = q(".map-pane__units");
    this.rangeEl = q(".map-pane__range");
    this.emptyEl = q(".map-pane__empty");
    this.barEl = q(".map-pane__bar");
    this.ticksEl = q(".map-pane__ticks");
    this.markEl = q(".map-pane__mark");
    this.setProduct("refl");
  }

  setProduct(id: MapProductId): void {
    const meta = MAP_PRODUCTS[id];
    if (!meta) return;
    if (id !== this.product || !this.filled) this.forget();
    this.product = id;
    this.nameEl.textContent = meta.title;
    this.unitsEl.textContent = /^[—–]$/.test(meta.units) ? "" : meta.units;
    this.fill = null;
    this.rangeEl.textContent = "";
    this.syncLegend();
  }

  /** Drop the picture, because it belongs to another product or grid. */
  forget(): void {
    this.filled = false;
    this.bucket = -1;
    this.echoBucket = -1;
    this.liveRgba = null;
    this.liveEcho = null;
    this.echo = null;
    this.scene = null;
    this.lines = [];
    this.centres = [];
    this.levelWinds = null;
    this.rangeEl.textContent = "";
    this.history.clear();
  }

  /** A new map from the simulation. */
  accept(
    rgba: Uint8Array,
    time: number,
    hour: number,
    winds: SurfaceWindSample[],
    fronts: DrawnFront[],
    record: boolean,
    levelWinds: SurfaceWindSample[] | null = null,
  ): void {
    if (rgba.length !== mapBytes(this.product, this.shared.nx, this.shared.ny)) return;
    this.filled = true;
    this.liveRgba = rgba;
    this.liveTime = time;
    // Barbs belong to the height of the map, not always to the ground.
    if (windLevelOf(this.product)) winds = levelWinds ?? [];
    this.levelWinds = levelWinds;
    if (record) {
      const vortices = isRadarProduct(this.product) ? this.shared.tornadoes.radar : undefined;
      this.history.add({ time, hour, rgba, echo: this.liveEcho ?? undefined, vortices, winds, fronts });
    }
    if (this.shared.replay === null && !this.shared.hidden) this.showLive(winds, fronts);
  }

  /** Colours of the newest map, also while the maps are closed. */
  latest(): Uint8Array | null {
    return this.liveRgba;
  }

  /** Velocity drawn as gates also needs to know where the echoes are. */
  wantsEcho(): boolean {
    return this.gated() && needsEcho(this.product);
  }

  acceptEcho(rgba: Uint8Array): void {
    if (rgba.length !== this.shared.nx * this.shared.ny * 4) return;
    this.liveEcho = rgba;
    if (this.shared.replay === null && !this.shared.hidden && this.liveRgba) {
      this.load(this.liveRgba, this.liveEcho, this.liveTime, this.shared.tornadoes.radar);
    }
  }

  private gated(): boolean {
    return this.shared.radarStyle === "gates" && isRadarProduct(this.product);
  }

  /** The satellite photograph, or null when this map is drawn another way. */
  private photograph(): SatelliteImage | null {
    if (!this.scene || this.shared.satelliteStyle !== "photo" || !isSatellite(this.product)) return null;
    if (this.photo?.lost) this.photo = null;
    if (!this.photo) {
      this.photo = SatelliteImage.create();
      this.sceneNew = true;
    }
    if (this.photo && this.sceneNew) {
      const s = this.shared;
      this.photo.load(this.scene, this.field, s.nx, s.ny, s.extentX, s.extentY, paletteFor(this.product).lut);
      this.sceneNew = false;
    }
    return this.photo;
  }

  private style(): MapStyle {
    const s = this.shared;
    if (isSatellite(this.product)) return s.satelliteStyle === "cells" ? "cells" : "smooth";
    if (!isRadarProduct(this.product)) return s.style;
    return s.radarStyle === "cells" ? "cells" : "smooth";
  }

  private lined(): boolean {
    return this.shared.contours || (LINED.has(this.product) && this.style() === "chart");
  }

  showLive(winds: SurfaceWindSample[], fronts: DrawnFront[]): void {
    this.winds = windLevelOf(this.product) ? (this.levelWinds ?? []) : winds;
    this.fronts = fronts;
    if (this.liveRgba) this.load(this.liveRgba, this.liveEcho, this.liveTime, this.shared.tornadoes.radar);
  }

  setLiveOverlays(winds: SurfaceWindSample[], fronts: DrawnFront[]): void {
    if (this.shared.replay !== null) return;
    if (!windLevelOf(this.product)) this.winds = winds;
    this.fronts = fronts;
  }

  /** True when the barbs wanted now are closer together than those that came with the map. */
  lacksWinds(): boolean {
    if (!this.shared.winds || this.shared.hidden || !windLevelOf(this.product) || !this.filled) return false;
    if (!this.levelWinds) return true;
    return this.levelWinds.length > 1 && sampleGap(this.levelWinds) > this.shared.barbStride;
  }

  showAt(time: number): void {
    const frame = this.history.at(time);
    if (!frame) return;
    this.winds = frame.winds;
    this.fronts = frame.fronts;
    this.load(frame.rgba, frame.echo ?? null, frame.time, frame.vortices);
  }

  /** Scale position under a map point, matching what is painted there. */
  sample(cell: Cell): number | null {
    if (!this.filled) return null;
    return this.field[cell.i + (this.shared.ny - 1 - cell.j) * this.shared.nx] ?? null;
  }

  readout(cell: Cell): string {
    const t = this.sample(cell);
    return t === null ? "—" : paletteFor(this.product).format(t);
  }

  private load(rgba: Uint8Array, echo: Uint8Array | null, time: number, vortices: ScanVortex[] = []): void {
    const n = this.shared.nx * this.shared.ny;
    const full = mapBytes(this.product, this.shared.nx, this.shared.ny);
    if (rgba.length !== full) return;
    this.scene = full > n * 4 ? rgba : null;
    this.sceneNew = true;
    if (this.field.length !== n) this.field = new Float32Array(n);
    paletteFor(this.product).decode(rgba, this.field);
    this.echo = null;
    if (echo?.length === n * 4) {
      this.echo = new Float32Array(n);
      paletteFor("refl").decode(echo, this.echo);
    }
    this.time = time;
    this.vortices = vortices;
    this.readField();
    this.paintField();
    this.traceLines();
  }

  /** Redo the parts that depend on the display options. */
  restyle(): void {
    if (!this.filled) return;
    if (this.paintedStyle !== this.styleKey()) this.paintField();
    this.traceLines();
  }

  private styleKey(): string {
    return this.gated() ? `gates ${this.shared.display.clutter}` : this.style();
  }

  /** Lowest and highest value of the map, and the highs and lows on it. */
  private readField(): void {
    const { nx, ny } = this.shared;
    const { field } = this;
    const palette = paletteFor(this.product);
    let lo = Infinity;
    let hi = -Infinity;
    for (const t of field) {
      if (t < 0) continue;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    this.lo = lo;
    this.hi = hi;
    const known = hi >= lo && !!palette.meta.scale && !palette.discrete && !isSatellite(this.product);
    const nothing = known && palette.solidFrom > 0 && hi <= palette.clearTo;
    this.rangeEl.textContent = !known || nothing
      ? ""
      : palette.solidFrom > 0 || isRadarProduct(this.product) && !palette.signed
        ? `max ${palette.format(hi, false)}`
        : `${palette.format(lo, false)} to ${palette.format(hi, false)}`;

    this.centres = [];
    const least = CENTRES[this.product];
    const scale = palette.meta.scale;
    if (!least || !scale || !known) return;
    const reach = Math.max(3, Math.round(Math.max(nx, ny) / 9));
    const span = scale.max - scale.min;
    const found: { x: number; y: number; high: boolean; t: number; by: number }[] = [];
    for (let y = 2; y < ny - 2; y++) {
      for (let x = 2; x < nx - 2; x++) {
        const here = field[x + y * nx];
        if (here < 0) continue;
        let low = true;
        let high = true;
        let sum = 0;
        let count = 0;
        for (let b = Math.max(0, y - reach); b <= Math.min(ny - 1, y + reach) && (low || high); b++) {
          for (let a = Math.max(0, x - reach); a <= Math.min(nx - 1, x + reach); a++) {
            const t = field[a + b * nx];
            if (t < 0 || (a === x && b === y)) continue;
            // Of equal cells the first one counts.
            const before = b < y || (b === y && a < x);
            if (t < here || (t === here && before)) low = false;
            if (t > here || (t === here && before)) high = false;
            sum += t;
            count++;
          }
        }
        const by = count ? Math.abs(sum / count - here) * span : 0;
        if ((low || high) && by >= least) found.push({ x, y, high, t: here, by });
      }
    }
    // The strongest first, and none on top of another.
    found.sort((a, b) => b.by - a.by);
    const kept: typeof found = [];
    for (const f of found) {
      if (kept.length < MOST_CENTRES && kept.every((k) => Math.hypot(k.x - f.x, k.y - f.y) > reach * 1.6)) kept.push(f);
    }
    this.centres = kept.map((k) => ({
      x: (k.x + 0.5) / nx,
      y: (k.y + 0.5) / ny,
      high: k.high,
      label: palette.format(k.t, false),
    }));
  }

  private traceLines(): void {
    this.lines = [];
    const palette = paletteFor(this.product);
    const scale = palette.meta.scale;
    if (!this.lined() || palette.discrete || !scale || !(this.hi > this.lo)) return;
    const from = scale.min + Math.max(0, this.lo) * (scale.max - scale.min);
    const to = scale.min + this.hi * (scale.max - scale.min);
    // On a chart the lines run along the steps of the fill.
    const levels = this.fill?.levels.length
      ? thinLevels(this.fill.levels.filter((v) => v > from && v < to), LINED.has(this.product) ? 14 : 8)
      : contourLevels(palette.meta, this.lo, this.hi);
    for (const level of levels) {
      const t = (level - scale.min) / (scale.max - scale.min);
      this.lines.push({
        label: trimZeros(formatValue(level, palette.meta)),
        paths: traceContour(this.field, this.shared.nx, this.shared.ny, t),
      });
    }
  }

  /** Work out the colours, and paint the picture where no graphics card does it. */
  private paintField(): void {
    const { nx, ny } = this.shared;
    const style = this.style();
    const palette = paletteFor(this.product);
    this.paintedStyle = this.styleKey();
    this.stale = true;
    this.chartNew = true;
    const levels = style === "chart" && this.hi >= this.lo
      ? bandLevels(palette, palette.value(this.lo) ?? 0, palette.value(this.hi) ?? 0)
      : [];
    if (!this.fill || levels.join() !== this.fill.levels.join()) this.fill = makeFill(palette, levels);
    this.syncLegend();
    if (this.gated() || this.openChart()) return;
    const whole = style === "cells" || palette.discrete;
    const f = whole ? 1 : smoothFactor(nx, ny);
    this.image.width = nx * f;
    this.image.height = ny * f;
    const ctx = this.image.getContext("2d")!;
    const out = ctx.createImageData(nx * f, ny * f);
    if (whole) paintCells(this.field, this.fill.rgba, out.data);
    else paintSmooth(this.field, nx, ny, this.fill.rgba, f, out.data);
    ctx.putImageData(out, 0, 0);
  }

  private openChart(): ChartImage | null {
    if (this.chart?.lost) this.chart = null;
    if (!this.chart) {
      this.chart = ChartImage.create();
      this.chartNew = true;
    }
    return this.chart;
  }

  /** The ground of the area with the map over it, or the ground alone. */
  private drawChart(ctx: CanvasRenderingContext2D, box: MapBox, mode: ChartMode): boolean {
    const part = this.onScreen(box);
    const { x, y, w, h } = part;
    if (w < 1 || h < 1) return true;
    const chart = this.openChart();
    if (!chart) return false;
    const s = this.shared;
    if (this.chartNew && this.filled && this.fill) {
      this.chartNew = false;
      chart.load(this.field, s.nx, s.ny);
      chart.setFill(this.fill);
    }
    const n = s.inNest ? s.nestBox : null;
    const canvas = chart.draw(
      mode,
      part,
      s.display.ground ? s.land : null,
      n ? { x: n.x0, y: 1 - n.y1, w: n.x1 - n.x0, h: n.y1 - n.y0 } : { x: 0, y: 0, w: 1, h: 1 },
      this.style() === "chart" ? 0.42 : 0,
    );
    const d = this.dpr;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas, 0, canvas.height - h, w, h, x / d, y / d, w / d, h / d);
    return true;
  }

  private chartMode(): ChartMode {
    const palette = paletteFor(this.product);
    if (this.style() === "cells") return "cells";
    return palette.circular ? "directions" : palette.discrete ? "classes" : "smooth";
  }

  /** Colour bar and labels, to match the way the map is filled. */
  private syncLegend(): void {
    const palette = paletteFor(this.product);
    this.fill ??= makeFill(palette, []);
    const width = this.barEl.clientWidth;
    const key = `${this.product} ${width} ${this.fill.levels.join()}`;
    if (key === this.legendKey) return;
    this.legendKey = key;
    this.barEl.style.background = `${fillCss(palette, this.fill)}, ${PLAIN_LAND}`;
    const ctx = this.top.getContext("2d")!;
    ctx.save();
    ctx.font = `500 12px ${MAP_FONT}`;
    const ticks = legendTicks(palette, width || 400, (text) => ctx.measureText(text).width);
    ctx.restore();
    this.ticksEl.replaceChildren(
      ...ticks.map((tick) => {
        const el = document.createElement("span");
        el.textContent = tick.text;
        el.style.left = `${(tick.at * 100).toFixed(2)}%`;
        el.style.transform = `translateX(${-tick.shift * 100}%)`;
        return el;
      }),
    );
  }

  /** Turn the radar once over the latest map. */
  private sweep(): RadarScan {
    const s = this.shared;
    this.scan ??= new RadarScan();
    this.scan.setArea(s.nx, s.ny, s.extentX, s.extentY);
    if (this.stale) {
      this.stale = false;
      this.scan.sweep({
        product: this.product,
        palette: paletteFor(this.product),
        field: this.field,
        echo: this.echo ? { field: this.echo, palette: paletteFor("refl") } : null,
        time: this.time,
        clutter: s.display.clutter,
        vortices: this.vortices,
      });
    }
    return this.scan;
  }

  /** The part of the map that is on screen, in canvas pixels. */
  private onScreen(box: MapBox) {
    const d = this.dpr;
    const x = Math.max(0, Math.floor(box.x * d));
    const y = Math.max(0, Math.floor(box.y * d));
    return {
      x,
      y,
      w: Math.min(this.base.width, Math.ceil((box.x + box.w) * d)) - x,
      h: Math.min(this.base.height, Math.ceil((box.y + box.h) * d)) - y,
      mapX: box.x * d,
      mapY: box.y * d,
      mapW: box.w * d,
      mapH: box.h * d,
    };
  }

  private drawPhoto(ctx: CanvasRenderingContext2D, box: MapBox, photo: SatelliteImage): void {
    const d = this.dpr;
    const part = this.onScreen(box);
    const { x, y, w, h } = part;
    if (w < 1 || h < 1) return;
    const look = this.product === "ir" ? "infrared" : this.shared.display.trueColour ? "colour" : "grey";
    const canvas = photo.draw(look, part);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas, 0, canvas.height - h, w, h, x / d, y / d, w / d, h / d);
  }

  /** Gates are painted straight at screen resolution, so they stay sharp at any zoom. */
  private drawGates(ctx: CanvasRenderingContext2D, box: MapBox): void {
    const scan = this.sweep();
    const d = this.dpr;
    const part = this.onScreen(box);
    const { x, y, w, h } = part;
    if (w < 1 || h < 1) return;
    scan.paint(this.image.getContext("2d")!, part);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.image, x / d, y / d, w / d, h / d);
  }

  measure(): void {
    const w = this.view.clientWidth;
    const h = this.view.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    for (const c of [this.base, this.top]) {
      c.width = Math.max(1, Math.round(w * dpr));
      c.height = Math.max(1, Math.round(h * dpr));
    }
    this.syncLegend();
  }

  /** The map rectangle for the shared zoom and centre. */
  box(): MapBox {
    const s = this.shared;
    const pad = 6;
    const fit = Math.min((this.w - pad * 2) / s.extentX, (this.h - pad * 2) / s.extentY);
    const w = Math.max(1, s.extentX * fit * s.zoom);
    const h = Math.max(1, s.extentY * fit * s.zoom);
    // Never pan past the edge of the domain.
    const limit = (c: number, size: number, view: number) => {
      const half = Math.min(0.5, view / 2 / size);
      return Math.min(1 - half, Math.max(half, c));
    };
    const cx = limit(s.centerX, w, this.w);
    const cy = limit(s.centerY, h, this.h);
    return { x: this.w / 2 - cx * w, y: this.h / 2 - cy * h, w, h };
  }

  /** Map coordinates under a client point, or null outside the domain. */
  locate(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.view.getBoundingClientRect();
    const b = this.box();
    const x = (clientX - r.left - b.x) / b.w;
    const y = (clientY - r.top - b.y) / b.h;
    return x < 0 || y < 0 || x > 1 || y > 1 ? null : { x, y };
  }

  drawBase(): void {
    const ctx = this.base.getContext("2d")!;
    const s = this.shared;
    const box = this.box();
    const size = { w: this.w, h: this.h };
    const extent = { xKm: s.extentX / 1000, yKm: s.extentY / 1000 };
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.fillStyle = PLAIN_LAND;
    ctx.fillRect(box.x, box.y, box.w, box.h);
    this.emptyEl.textContent = !this.filled
      ? "Waiting for the first map…"
      : NEEDS_WATER.has(this.product) && this.hi < this.lo
        ? "There is no sea or lake in this area."
        : "";
    const photo = this.filled ? this.photograph() : null;
    if (photo) {
      this.drawPhoto(ctx, box, photo);
    } else if (!this.filled || this.gated()) {
      this.drawChart(ctx, box, "ground");
      // Without its echoes a velocity map would fill clear air.
      if (this.filled && (this.echo || !needsEcho(this.product))) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();
        this.drawGates(ctx, box);
        ctx.restore();
      }
    } else if (!this.drawChart(ctx, box, this.chartMode())) {
      ctx.imageSmoothingEnabled = this.style() !== "cells" && !paletteFor(this.product).discrete;
      ctx.drawImage(this.image, box.x, box.y, box.w, box.h);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();
    if (s.coast.length) drawCoast(ctx, (x, y) => this.parentPx(box, x, y), s.coast);
    if (s.roads.length || s.places.length) drawPlaces(ctx, (x, y) => this.parentPx(box, x, y), s.roads, s.places);
    if (s.display.rangeRings && isRadarProduct(this.product)) drawRadarRings(ctx, box, extent);
    else if (s.grid) drawGrid(ctx, box, size, extent);
    if (this.lines.length) drawContours(ctx, box, size, this.lines);
    if (s.winds) drawWindBarbs(ctx, box, size, s.nx, s.ny, this.winds, s.south, s.display.barbSize, s.barbStride);
    if (s.showFronts && this.fronts.length) {
      drawFronts(ctx, (x, y) => this.parentPx(box, x, y), this.fronts);
    }
    if (this.centres.length) drawCentres(ctx, box, this.centres);
    // The other styles do not draw the scan, but it still finds the signatures.
    if (s.showTornadoes && this.filled && needsEcho(this.product) && this.vortices.length && (this.echo || !this.gated())) {
      const found = this.sweep().signatures;
      drawSignatures(ctx, (x, y) => this.parentPx(box, x, y), found, Math.max(0, box.x));
    }
    if (s.nestBox && !s.inNest) {
      const b = s.nestBox;
      drawNestBox(
        ctx,
        box.x + Math.min(b.x0, b.x1) * box.w,
        box.y + (1 - Math.max(b.y0, b.y1)) * box.h,
        Math.abs(b.x1 - b.x0) * box.w,
        Math.abs(b.y1 - b.y0) * box.h,
      );
    }
    ctx.restore();
    ctx.strokeStyle = "rgba(235, 240, 244, 0.3)";
    ctx.lineWidth = 1;
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
    drawScaleBar(ctx, box, size, extent);
  }

  drawTop(cell: Cell | null): void {
    const ctx = this.top.getContext("2d")!;
    const s = this.shared;
    const box = this.box();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    const at = (c: Cell): [number, number] => [
      box.x + ((c.i + 0.5) / s.nx) * box.w,
      box.y + ((s.ny - 0.5 - c.j) / s.ny) * box.h,
    ];
    if (s.showLightning && s.replay === null) {
      drawLightning(ctx, box, s.nx, s.ny, s.lightning);
    }
    if (s.showTornadoes) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x, box.y, box.w, box.h);
      ctx.clip();
      drawTornadoes(ctx, (x, y) => this.parentPx(box, x, y), s.tornadoes, s.replay, Math.min(this.w, box.x + box.w), needsEcho(this.product));
      ctx.restore();
    }
    if (s.viewer && s.showViewer) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x, box.y, box.w, box.h);
      ctx.clip();
      drawViewer(ctx, ...this.viewerPx(box, s.viewer), s.viewer.facingDeg);
      ctx.restore();
    }
    if (s.secA) drawSectionLine(ctx, at(s.secA), s.secB ? at(s.secB) : null);
    if (s.pin) drawPin(ctx, ...at(s.pin));
    const rx = (s.bubbleRadius / s.extentX) * box.w;
    const ry = (s.bubbleRadius / s.extentY) * box.h;
    for (const b of s.bubbles) drawBubble(ctx, ...this.parentPx(box, b.x, b.y), rx, ry);
    if (s.pointer && s.placing) {
      drawBubble(ctx, box.x + s.pointer.x * box.w, box.y + s.pointer.y * box.h, rx, ry, false);
    }
    if (s.pointer) {
      drawCross(ctx, box.x + s.pointer.x * box.w, box.y + s.pointer.y * box.h);
    }
    this.markLegend(cell);
  }

  dispose(): void {
    this.photo?.dispose();
    this.photo = null;
    this.chart?.dispose();
    this.chart = null;
  }

  /** Base and overlay together, for the saved picture. */
  composite(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.drawImage(this.base, x, y, w, h);
    ctx.drawImage(this.top, x, y, w, h);
  }

  /** Colour scale with its tick labels, for the saved picture. */
  drawLegend(ctx: CanvasRenderingContext2D, x: number, y: number, w: number): void {
    const palette = paletteFor(this.product);
    const { rgba } = (this.fill ??= makeFill(palette, []));
    const n = rgba.length / 4;
    const classes = palette.discrete && !palette.circular ? palette.classes() : null;
    ctx.fillStyle = PLAIN_LAND;
    ctx.fillRect(x, y, w, 8);
    for (let px = 0; px < w; px++) {
      const u = px / Math.max(1, w - 1);
      const t = classes ? classes[Math.min(classes.length - 1, Math.floor(u * classes.length))] : u;
      const o = Math.round(t * (n - 1)) * 4;
      ctx.fillStyle = `rgba(${rgba[o]},${rgba[o + 1]},${rgba[o + 2]},${rgba[o + 3] / 255})`;
      ctx.fillRect(x + px, y, 1, 8);
    }
    ctx.fillStyle = "#f3f5f6";
    ctx.textAlign = "left";
    for (const tick of legendTicks(palette, w, (text) => ctx.measureText(text).width)) {
      ctx.fillText(tick.text, x + tick.at * w - tick.shift * ctx.measureText(tick.text).width, y + 22);
    }
  }

  private markLegend(cell: Cell | null): void {
    const t = cell ? this.sample(cell) : null;
    const on = t !== null;
    this.markEl.classList.toggle("on", on);
    if (!on) return;
    const p = onLegend(paletteFor(this.product), t);
    this.markEl.style.left = `${p * 100}%`;
    const label = this.markEl.firstElementChild as HTMLElement;
    label.textContent = paletteFor(this.product).format(t);
    label.style.transform = `translateX(${-p * 100}%)`;
  }

  /** The 3D view covers the nest when there is one, whichever area the map shows. */
  private viewerPx(box: MapBox, at: { x: number; y: number }): [number, number] {
    const n = this.shared.nestBox;
    if (!n) return this.parentPx(box, at.x, at.y);
    return this.parentPx(box, n.x0 + at.x * (n.x1 - n.x0), 1 - n.y1 + at.y * (n.y1 - n.y0));
  }

  /** Parent-domain coordinates (y from the north) to canvas pixels. */
  private parentPx(box: MapBox, x: number, y: number): [number, number] {
    const n = this.shared.inNest ? this.shared.nestBox : null;
    if (!n) return [box.x + x * box.w, box.y + y * box.h];
    const u = (x - n.x0) / (n.x1 - n.x0);
    const v = (1 - y - n.y0) / (n.y1 - n.y0);
    return [box.x + u * box.w, box.y + (1 - v) * box.h];
  }
}

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}
