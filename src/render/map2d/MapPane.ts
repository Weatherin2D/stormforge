/** One map: colours, overlays, title, and legend. Several can share a view. */
import {
  MAP_PRODUCTS,
  legendTickHtml,
  type MapProductId,
} from "../../sim/mapProducts";
import { isSatellite, mapBytes } from "../../sim/satelliteScene";
import type { SurfaceWindSample } from "../../sim/surfaceWinds";
import type { DrawnFront } from "../../sim/synoptic";
import { contourLevels, traceContour } from "./contours";
import { paintCells, paintSmooth, smoothFactor } from "./fieldImage";
import { MapHistory } from "./history";
import type { MapDisplay } from "./MapSettings";
import {
  drawCoast,
  drawContours,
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
  type LightningMark,
  type MapBox,
  type TornadoOverlay,
} from "./overlays";
import { drawBubble } from "../spotMap";
import { Palette, formatValue } from "./palette";
import { SatelliteImage } from "./satellite";
import { RadarScan, isRadarProduct, needsEcho, type ScanVortex } from "./radarScan";

export type MapStyle = "smooth" | "cells";
/** Radar products can also be drawn as the gates a radar would record. */
export type RadarStyle = MapStyle | "gates";
/** Satellite products can also be drawn as the photograph a satellite would take. */
export type SatelliteStyle = MapStyle | "photo";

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
  nestBox: { x0: number; y0: number; x1: number; y1: number } | null;
  inNest: boolean;
  /** The maps are closed: new pictures are kept, but not painted until they open. */
  hidden: boolean;
  lightning: LightningMark[];
  tornadoes: TornadoOverlay;
  /** Replay time in simulation seconds, or null for live. */
  replay: number | null;
}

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
  private photo: SatelliteImage | null = null;
  /** Newest satellite scene, and whether `photo` still has to take it in. */
  private scene: Uint8Array | null = null;
  private sceneNew = false;
  private vortices: ScanVortex[] = [];
  private winds: SurfaceWindSample[] = [];
  private fronts: DrawnFront[] = [];
  private lines: { label: string; paths: number[][] }[] = [];
  private paintedStyle = "";
  private w = 0;
  private h = 0;
  private dpr = 1;

  constructor(private readonly shared: MapShared) {
    this.root = document.createElement("section");
    this.root.className = "map-pane";
    this.root.innerHTML = `
      <button type="button" class="map-pane__title" title="Choose a view for this map">
        <span class="map-pane__name"></span><span class="map-pane__units"></span>
      </button>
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
    this.barEl.style.background = meta.legendCss;
    this.ticksEl.innerHTML = legendTickHtml(meta);
    this.ticksEl.classList.toggle("scaled", !!meta.scale);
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
  ): void {
    if (rgba.length !== mapBytes(this.product, this.shared.nx, this.shared.ny)) return;
    this.filled = true;
    this.liveRgba = rgba;
    this.liveTime = time;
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

  showLive(winds: SurfaceWindSample[], fronts: DrawnFront[]): void {
    this.winds = winds;
    this.fronts = fronts;
    if (this.liveRgba) this.load(this.liveRgba, this.liveEcho, this.liveTime, this.shared.tornadoes.radar);
  }

  setLiveOverlays(winds: SurfaceWindSample[], fronts: DrawnFront[]): void {
    if (this.shared.replay !== null) return;
    this.winds = winds;
    this.fronts = fronts;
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
    this.traceLines();
    this.paintField();
  }

  /** Redo the parts that depend on the display options. */
  restyle(): void {
    if (!this.filled) return;
    this.traceLines();
    if (this.paintedStyle !== this.styleKey()) this.paintField();
  }

  private styleKey(): string {
    return this.gated() ? `gates ${this.shared.display.clutter}` : this.style();
  }

  private traceLines(): void {
    this.lines = [];
    const palette = paletteFor(this.product);
    if (!this.shared.contours || palette.discrete) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (const t of this.field) {
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    const scale = palette.meta.scale;
    if (!scale) return;
    for (const level of contourLevels(palette.meta, lo, hi)) {
      const t = (level - scale.min) / (scale.max - scale.min);
      this.lines.push({
        label: trimZeros(formatValue(level, palette.meta)),
        paths: traceContour(this.field, this.shared.nx, this.shared.ny, t),
      });
    }
  }

  private paintField(): void {
    const { nx, ny } = this.shared;
    const style = this.style();
    const palette = paletteFor(this.product);
    this.paintedStyle = this.styleKey();
    this.stale = true;
    if (this.gated()) {
      return;
    }
    const smooth = style === "smooth" && !palette.discrete;
    const f = style === "cells" || (style === "smooth" && palette.discrete) ? 1 : smoothFactor(nx, ny);
    this.image.width = nx * f;
    this.image.height = ny * f;
    const ctx = this.image.getContext("2d")!;
    const out = ctx.createImageData(nx * f, ny * f);
    if (smooth) paintSmooth(this.field, nx, ny, palette, f, out.data);
    else paintCells(this.field, palette, out.data);
    ctx.putImageData(out, 0, 0);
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
    ctx.fillStyle = "#0b1016";
    ctx.fillRect(box.x, box.y, box.w, box.h);
    this.emptyEl.textContent = this.filled ? "" : "Waiting for the first map…";
    const photo = this.filled ? this.photograph() : null;
    // Without its echoes a velocity map would fill clear air.
    if (this.filled && this.gated()) {
      if (this.echo || !needsEcho(this.product)) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();
        this.drawGates(ctx, box);
        ctx.restore();
      }
    } else if (this.filled && photo) {
      this.drawPhoto(ctx, box, photo);
    } else if (this.filled) {
      ctx.imageSmoothingEnabled = this.style() === "smooth" && !paletteFor(this.product).discrete;
      ctx.drawImage(this.image, box.x, box.y, box.w, box.h);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();
    if (s.coast.length) drawCoast(ctx, (x, y) => this.parentPx(box, x, y), s.coast);
    if (s.display.rangeRings && isRadarProduct(this.product)) drawRadarRings(ctx, box, extent);
    else if (s.grid) drawGrid(ctx, box, size, extent);
    if (s.contours && this.lines.length) drawContours(ctx, box, size, this.lines);
    if (s.winds) drawWindBarbs(ctx, box, size, s.nx, s.ny, this.winds, s.south, s.display.barbSize, s.barbStride);
    if (s.showFronts && this.fronts.length) {
      drawFronts(ctx, (x, y) => this.parentPx(box, x, y), this.fronts);
    }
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
  }

  /** Base and overlay together, for the saved picture. */
  composite(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.drawImage(this.base, x, y, w, h);
    ctx.drawImage(this.top, x, y, w, h);
  }

  /** Colour scale with its tick labels, for the saved picture. */
  drawLegend(ctx: CanvasRenderingContext2D, x: number, y: number, w: number): void {
    const { lut, meta } = paletteFor(this.product);
    const n = lut.length / 3;
    for (let px = 0; px < w; px++) {
      const o = Math.round((px / Math.max(1, w - 1)) * (n - 1)) * 3;
      ctx.fillStyle = `rgb(${lut[o]},${lut[o + 1]},${lut[o + 2]})`;
      ctx.fillRect(x + px, y, 1.5, 8);
    }
    ctx.fillStyle = "#f3f5f6";
    ctx.textAlign = "left";
    meta.ticks.forEach((tick, i) => {
      const s = meta.scale;
      const t = s
        ? (s.values[i] - s.min) / (s.max - s.min)
        : i / Math.max(1, meta.ticks.length - 1);
      ctx.fillText(tick, x + t * (w - ctx.measureText(tick).width), y + 22);
    });
  }

  private markLegend(cell: Cell | null): void {
    const t = cell ? this.sample(cell) : null;
    const on = t !== null;
    this.markEl.classList.toggle("on", on);
    if (!on) return;
    const p = Math.min(1, Math.max(0, t));
    this.markEl.style.left = `${p * 100}%`;
    const label = this.markEl.firstElementChild as HTMLElement;
    label.textContent = paletteFor(this.product).format(t);
    label.style.transform = `translateX(${-p * 100}%)`;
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
