import { roadLine } from "../town/plan";
import { MAP_PRODUCTS, MapProductId } from "../sim/mapProducts";
import {
  VIEW_LEVEL_LABELS,
  VIEW_PROVENANCE_LABELS,
  liveViewsByProduct,
} from "../sim/viewCatalog";
import type {
  ColumnProbe,
  ProbeRequest,
  SectionImage,
  SectionRequest,
} from "../sim/inspect";
import { formatSolarClock } from "../sim/SurfaceRadiation";
import { isSatellite, mapBytes } from "../sim/satelliteScene";
import type { MapSpot } from "../sim/InitFromSounding";
import type { SurfaceWindSample } from "../sim/surfaceWinds";
import type { SurfaceSpec } from "../sim/surface";
import type { DrawnFront } from "../sim/synoptic";
import { landSheet } from "./map2d/chart";
import { traceContour } from "./map2d/contours";
import { MapPane, paletteFor, type Cell, type MapShared, type MapStyle, type RadarStyle, type SatelliteStyle } from "./map2d/MapPane";
import { MapSettings, readDisplay, type MapDisplay } from "./map2d/MapSettings";
import { MAP_FONT, type LightningMark, type TornadoOverlay } from "./map2d/overlays";
import { ProbePanel } from "./map2d/ProbePanel";
import { isRadarProduct } from "./map2d/radarScan";
import { SectionView } from "./map2d/SectionView";
import { ViewBrowser, cleanUnits } from "./map2d/ViewBrowser";

type Tool = "pan" | "probe" | "section" | "bubble";
type Layer = "grid" | "contours" | "winds" | "showFronts" | "showLightning" | "showTornadoes" | "showViewer";
type PaneCount = 1 | 2 | 4;

interface GridInfo {
  nx: number;
  ny: number;
  xExtent: number;
  yExtent: number;
}

interface Prefs {
  panes: PaneCount;
  products: MapProductId[];
  /** How maps other than radar and satellite are filled. */
  fill: MapStyle;
  radarStyle: RadarStyle;
  satelliteStyle: SatelliteStyle;
  display: MapDisplay;
  grid: boolean;
  contours: boolean;
  showFronts: boolean;
  showLightning: boolean;
  showTornadoes: boolean;
  showViewer: boolean;
}

const PREFS_KEY = "stormforge.map2d.view.v1";
const MAX_ZOOM = 24;
/** Most wind barbs along one side. More would slow down every update. */
const MAX_BARBS = 80;
/** Screen distance between barbs when the mesh follows the zoom. */
const AUTO_BARB_PX = 34;
/** Storm, fuel, rotation, and ground: what a forecaster keeps open together. */
const DEFAULT_PRODUCTS: MapProductId[] = ["refl", "cape", "wmax", "tsfc"];

/**
 * 2D maps: one, two, or four linked views of the same moment, with a list of
 * every product, column probe, cross-section, and a replay of the run so far.
 */
export class Radar2DView {
  readonly root: HTMLElement;
  private readonly shared: MapShared;
  private readonly panes: MapPane[];
  private readonly browser = new ViewBrowser();
  private readonly section = new SectionView();
  private readonly probe = new ProbePanel();
  private readonly prefs = loadPrefs();
  private readonly live = liveViewsByProduct();
  private readonly aboutEl: HTMLElement;
  private readonly sideEl: HTMLElement;
  private readonly clockEl: HTMLElement;
  private readonly cursorEl: HTMLElement;
  private readonly scrub: HTMLInputElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly liveBtn: HTMLButtonElement;
  private count: PaneCount;
  private active = 0;
  private tool: Tool = "pan";
  private domain: "parent" | "nest" = "parent";
  private parentGrid: GridInfo = { nx: 1, ny: 1, xExtent: 1, yExtent: 1 };
  private nestGridInfo: GridInfo | null = null;
  private winds: SurfaceWindSample[] = [];
  private fronts: DrawnFront[] = [];
  private inspectGen = 0;
  private recordedOnly = false;
  private aboutOpen = false;
  private settingsOpen = false;
  private readonly settings: MapSettings;
  private time = 0;
  private hour = 0;
  private playTimer = 0;
  private frame = 0;
  private dirtyBase = false;
  private dirtyTop = false;
  private readonly ro: ResizeObserver;
  private onProductChange: ((id: MapProductId) => void) | null = null;
  private onClose: (() => void) | null = null;
  private onWinds: ((on: boolean) => void) | null = null;
  private onBubble: ((at: MapSpot) => void) | null = null;
  private onPlacing: ((on: boolean) => void) | null = null;

  constructor(host: HTMLElement) {
    this.count = this.prefs.panes;
    this.shared = {
      nx: 1,
      ny: 1,
      extentX: 50_000,
      extentY: 50_000,
      zoom: 1,
      centerX: 0.5,
      centerY: 0.5,
      style: this.prefs.fill,
      radarStyle: this.prefs.radarStyle,
      satelliteStyle: this.prefs.satelliteStyle,
      display: this.prefs.display,
      barbStride: 1,
      grid: this.prefs.grid,
      winds: false,
      contours: this.prefs.contours,
      showFronts: this.prefs.showFronts,
      showLightning: this.prefs.showLightning,
      showTornadoes: this.prefs.showTornadoes,
      viewer: null,
      showViewer: this.prefs.showViewer,
      south: false,
      pointer: null,
      pin: null,
      secA: null,
      secB: null,
      placing: false,
      bubbleRadius: 0,
      bubbles: [],
      coast: [],
      roads: [],
      places: [],
      land: null,
      nestBox: null,
      inNest: false,
      hidden: true,
      lightning: [],
      tornadoes: { tracks: [], now: [] },
      replay: null,
    };
    this.settings = new MapSettings(this.shared.display);
    this.settings.onChange = () => this.restyle();
    this.panes = [0, 1, 2, 3].map(() => new MapPane(this.shared));
    this.panes.forEach((p, i) => p.setProduct(this.prefs.products[i]));

    this.root = document.createElement("div");
    this.root.className = "map2d hidden";
    this.root.innerHTML = `
      <div class="map2d__tools" role="toolbar" aria-label="Map tools">
        <button type="button" class="map2d__browse" id="map2d-browse" aria-expanded="false">Views</button>
        <div class="seg" role="group" aria-label="Pointer tool">
          <button type="button" class="tool-btn active" data-tool="pan" title="Drag to move, scroll to zoom, double-click to fit">Move</button>
          <button type="button" class="tool-btn" data-tool="probe" title="Click a point for its sounding">Probe</button>
          <button type="button" class="tool-btn" data-tool="section" title="Click two points for a vertical slice">Cross-section</button>
          <button type="button" class="tool-btn" data-tool="bubble" title="Click the map to use the chosen tool there">Tools</button>
        </div>
        <div class="seg" role="group" aria-label="Number of maps">
          <button type="button" data-panes="1" title="One map">${paneIcon(1)}</button>
          <button type="button" data-panes="2" title="Two maps">${paneIcon(2)}</button>
          <button type="button" data-panes="4" title="Four maps">${paneIcon(4)}</button>
        </div>
        <div class="seg" role="group" aria-label="Map style">
          <button type="button" data-style="gates" title="Range gates and beams, as a radar records them">Gates</button>
          <button type="button" data-style="photo" title="As a satellite would see it, with sunlight, shadows and fine cloud detail">Photo</button>
          <button type="button" data-style="chart" title="Filled in steps of round values, as on weather charts">Chart</button>
          <button type="button" data-style="smooth" title="Smooth between cells. Cell centres keep their exact value">Smooth</button>
          <button type="button" data-style="cells" title="Show each simulation cell">Cells</button>
        </div>
        <div class="map2d__layers" role="group" aria-label="Map layers">
          <button type="button" data-layer="contours">Contours</button>
          <button type="button" data-layer="winds" title="Wind barbs in knots: at the ground, or at the height the map shows">Wind</button>
          <button type="button" data-layer="showFronts">Fronts</button>
          <button type="button" data-layer="showLightning">Lightning</button>
          <button type="button" data-layer="showTornadoes" title="Tornadoes and their paths, coloured by EF class">Tornadoes</button>
          <button type="button" data-layer="grid">Grid</button>
          <button type="button" data-layer="showViewer" title="A dot where you stand in the 3D view, with a beam to the side you face">${LOCATION}</button>
        </div>
        <div class="seg hidden" id="map2d-domain" role="group" aria-label="Map area">
          <button type="button" class="active" data-domain="parent">Whole area</button>
          <button type="button" data-domain="nest">Nest</button>
        </div>
        <span class="map2d__cursor" id="map2d-cursor"></span>
        <button type="button" id="map2d-settings-btn" aria-expanded="false" title="Ground, wind barb mesh, and radar and satellite imagery">Map settings</button>
        <button type="button" id="map2d-about-btn" aria-expanded="false" title="What this view shows and how it is worked out">About</button>
        <button type="button" id="map2d-save" title="Save the open maps as a PNG">Save image</button>
      </div>
      <div class="map2d__body">
        <div class="map2d__main">
          <div class="map2d__panes" id="map2d-panes"></div>
          <div class="map2d__time">
            <button type="button" class="icon-btn" id="map2d-play" aria-label="Play the replay">${PLAY}</button>
            <input id="map2d-scrub" type="range" min="0" max="0" value="0" step="1" aria-label="Replay time" />
            <output class="map2d__clock" id="map2d-clock"></output>
            <button type="button" id="map2d-live" class="map2d__live on">Live</button>
          </div>
        </div>
        <aside class="map2d__side hidden" aria-label="Details">
          <button type="button" class="icon-btn map2d__side-close" aria-label="Close details">×</button>
          <section class="map-about hidden" id="map2d-about"></section>
        </aside>
      </div>
    `;
    host.appendChild(this.root);
    const q = <T extends HTMLElement>(s: string) => this.root.querySelector(s) as T;
    q(".map2d__body").prepend(this.browser.root);
    q("#map2d-panes").append(...this.panes.map((p) => p.root));
    q("#map2d-panes").after(this.section.root);
    this.sideEl = q(".map2d__side");
    this.sideEl.append(this.settings.root, this.probe.root);
    this.aboutEl = q("#map2d-about");
    this.clockEl = q("#map2d-clock");
    this.cursorEl = q("#map2d-cursor");
    this.scrub = q<HTMLInputElement>("#map2d-scrub");
    this.playBtn = q<HTMLButtonElement>("#map2d-play");
    this.liveBtn = q<HTMLButtonElement>("#map2d-live");

    this.bindToolbar();
    this.panes.forEach((p, i) => this.bindPane(p, i));
    this.browser.onPick = (id) => this.chooseProduct(id);
    this.section.onVariable = () => {
      this.inspectGen++;
    };
    this.section.onClose = () => {
      this.shared.secA = null;
      this.shared.secB = null;
      this.section.show(false);
      this.inspectGen++;
      this.redraw();
    };
    window.addEventListener("keydown", this.onKeyDown);
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(q("#map2d-panes"));
    this.ro.observe(this.section.root);
    this.syncButtons();
    this.applyPanes();
    this.renderAbout();
  }

  // -- Wiring ------------------------------------------------------------------

  private bindToolbar(): void {
    this.root.querySelector(".map2d__tools")!.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn || btn.disabled) return;
      const d = btn.dataset;
      if (d.tool) this.setTool(d.tool as Tool);
      else if (d.panes) this.setPanes(Number(d.panes) as PaneCount);
      else if (d.style) {
        if (isRadarProduct(this.getProduct())) this.shared.radarStyle = d.style as RadarStyle;
        else if (isSatellite(this.getProduct())) this.shared.satelliteStyle = d.style as SatelliteStyle;
        else this.shared.style = d.style as MapStyle;
        this.restyle();
      } else if (d.layer) this.toggleLayer(d.layer as Layer);
      else if (d.domain) this.useDomain(d.domain as "parent" | "nest");
      else if (btn.id === "map2d-about-btn") {
        this.aboutOpen = !this.aboutOpen;
        this.settingsOpen = false;
        this.syncSide();
      } else if (btn.id === "map2d-settings-btn") {
        this.settingsOpen = !this.settingsOpen;
        this.aboutOpen = false;
        this.syncSide();
      } else if (btn.id === "map2d-save") this.saveImage();
      else if (btn.id === "map2d-browse") this.toggleBrowser();
    });
    this.root.querySelector(".map2d__side-close")!.addEventListener("click", () => {
      this.aboutOpen = false;
      this.settingsOpen = false;
      if (this.shared.pin) {
        this.shared.pin = null;
        this.inspectGen++;
      }
      this.syncSide();
      this.redraw();
    });
    this.scrub.addEventListener("input", () => {
      // Stopping redraws the timeline, which moves the handle back.
      const index = Number(this.scrub.value);
      this.stopPlay();
      this.seek(index);
    });
    this.playBtn.addEventListener("click", () => {
      if (this.playTimer) this.stopPlay();
      else this.startPlay();
    });
    this.liveBtn.addEventListener("click", () => this.goLive());
  }

  private bindPane(pane: MapPane, index: number): void {
    const el = pane.view;
    let from: { x: number; y: number } | null = null;
    let moved = false;
    pane.root.addEventListener("pointerdown", () => this.setActive(index), true);
    pane.root.querySelector(".map-pane__title")!.addEventListener("click", () => {
      this.toggleBrowser(true);
      this.browser.focusSearch();
    });
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      const step = Math.min(1.5, Math.exp(Math.abs(e.deltaY) * 0.0016));
      this.zoomAt(pane, e.clientX, e.clientY, e.deltaY < 0 ? step : 1 / step);
    }, { passive: false });
    el.addEventListener("dblclick", () => {
      if (this.tool !== "pan") return;
      this.shared.zoom = 1;
      this.shared.centerX = 0.5;
      this.shared.centerY = 0.5;
      this.redraw();
    });
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      from = { x: e.clientX, y: e.clientY };
      moved = false;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", (e) => {
      this.shared.pointer = pane.locate(e.clientX, e.clientY);
      if (from) {
        const dx = e.clientX - from.x;
        const dy = e.clientY - from.y;
        if (moved || Math.hypot(dx, dy) > 3) {
          moved = true;
          const box = pane.box();
          // Start from where the map really is, not from a centre past its edge.
          const r = el.getBoundingClientRect();
          this.shared.centerX = (r.width / 2 - box.x - dx) / box.w;
          this.shared.centerY = (r.height / 2 - box.y - dy) / box.h;
          from = { x: e.clientX, y: e.clientY };
          this.dirtyBase = true;
        }
      }
      this.dirtyTop = true;
      this.schedule();
    });
    const end = (e: PointerEvent) => {
      const click = from && !moved && e.type === "pointerup";
      from = null;
      if (!click) return;
      this.shared.pointer = pane.locate(e.clientX, e.clientY);
      if (this.tool === "bubble") {
        this.placeBubble();
        return;
      }
      const cell = this.pointerCell();
      if (cell) this.placePoint(cell);
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", () => {
      this.shared.pointer = null;
      this.dirtyTop = true;
      this.schedule();
    });
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (this.root.classList.contains("hidden")) return;
    e.preventDefault();
    if (this.browser.clearSearch()) return;
    if (this.root.classList.contains("browsing")) this.toggleBrowser(false);
    else if (this.tool === "bubble") this.setTool("pan");
    else this.onClose?.();
  };

  setOnProductChange(cb: (id: MapProductId) => void): void {
    this.onProductChange = cb;
  }

  setOnClose(cb: () => void): void {
    this.onClose = cb;
  }

  /** The Wind button. The app owns that setting because the 3D view shares it. */
  setOnWindsToggle(cb: (on: boolean) => void): void {
    this.onWinds = cb;
  }

  /** A warm bubble was placed: 0..1 from the west and south of the whole area. */
  setOnBubble(cb: (at: MapSpot) => void): void {
    this.onBubble = cb;
  }

  /** Radius of the circle carried by the placing tool, metres. */
  setBubbleRadius(m: number): void {
    this.shared.bubbleRadius = m;
    this.dirtyTop = true;
    this.schedule();
  }

  /** The placing tool was picked up or put down here; the app shows its panel to match. */
  setOnPlacing(cb: (on: boolean) => void): void {
    this.onPlacing = cb;
  }

  /** Pick up the placing tool, or put it down again. */
  setPlacing(on: boolean): void {
    if (on) this.setTool("bubble");
    else if (this.tool === "bubble") this.setTool("pan");
  }

  // -- Views shown ---------------------------------------------------------------

  private visiblePanes(): MapPane[] {
    return this.panes.slice(0, this.recordedOnly ? 1 : this.count);
  }

  private setPanes(count: PaneCount): void {
    this.count = count;
    if (this.active >= count) this.setActive(0);
    this.applyPanes();
    this.syncButtons();
    this.savePrefs();
    // A map that was closed may be behind the replay or the live picture.
    for (const p of this.visiblePanes()) this.showMoment(p);
    this.layout();
  }

  private applyPanes(): void {
    const n = this.visiblePanes().length;
    const host = this.root.querySelector("#map2d-panes") as HTMLElement;
    host.dataset.count = String(n);
    this.panes.forEach((p, i) => {
      p.root.classList.toggle("hidden", i >= n);
      p.root.classList.toggle("active", n > 1 && i === this.active);
    });
  }

  private setActive(index: number): void {
    if (index === this.active) return;
    this.active = index;
    this.applyPanes();
    this.browser.setCurrent(this.getProduct());
    this.renderAbout();
    this.syncButtons();
    this.syncTimeline();
    this.onProductChange?.(this.getProduct());
  }

  private chooseProduct(id: MapProductId): void {
    this.setProduct(id);
    this.toggleBrowser(false);
    this.onProductChange?.(id);
  }

  setProduct(id: MapProductId): void {
    const next = this.recordedOnly && id !== "refl" ? "refl" : id;
    const pane = this.panes[this.active];
    if (!MAP_PRODUCTS[next]) return;
    if (pane.product !== next) {
      pane.setProduct(next);
      if (!this.recordedOnly) this.savePrefs();
      this.renderAbout();
      this.redraw();
      if (this.shared.replay !== null) this.goLive();
    }
    this.browser.setCurrent(next);
    this.syncButtons();
    this.syncTimeline();
  }

  getProduct(): MapProductId {
    return this.panes[this.active].product;
  }

  /** 3D radar plane sharpness, unchanged from the map's default. */
  getDetail(): number {
    return 2;
  }

  /**
   * Next product to ask the simulation for, one per message. Open maps take
   * turns, so four maps cost no more per message than one. They go on taking turns
   * while the maps are closed.
   */
  nextMap(bucket: number): MapProductId | null {
    // The stalest map first, so a slow machine still fills all four in turn.
    let next: MapProductId | null = null;
    let oldest = Infinity;
    const offer = (id: MapProductId, have: number) => {
      if (have === bucket || have >= oldest) return;
      oldest = have;
      next = id;
    };
    for (const p of this.visiblePanes()) {
      if (p.lacksWinds()) p.bucket = -1;
      // Echoes first: a velocity map shows nothing without them.
      if (p.wantsEcho()) offer("refl", p.echoBucket);
      offer(p.product, p.bucket);
    }
    return next;
  }

  acceptMap(id: MapProductId, rgba: Uint8Array, bucket: number, time: number, hour: number, levelWinds: SurfaceWindSample[] | null = null): void {
    if (rgba.length !== mapBytes(id, this.shared.nx, this.shared.ny)) return;
    this.time = time;
    this.hour = hour;
    for (const p of this.visiblePanes()) {
      if (id === "refl" && p.wantsEcho() && p.echoBucket !== bucket) {
        p.echoBucket = bucket;
        p.acceptEcho(rgba);
      }
      if (p.product !== id || p.bucket === bucket) continue;
      p.bucket = bucket;
      p.accept(rgba, time, hour, this.winds, this.fronts, !this.recordedOnly, levelWinds);
    }
    if (this.shared.hidden) return;
    this.syncTimeline();
    this.dirtyBase = true;
    this.schedule();
  }

  /** Fill the open map directly, for recorded runs. */
  update(pack: (out: Uint8Array) => void, time = this.time, hour = this.hour): void {
    const out = new Uint8Array(this.shared.nx * this.shared.ny * 4);
    pack(out);
    this.time = time;
    this.hour = hour;
    this.panes[0].accept(out, time, hour, this.winds, this.fronts, false);
    this.syncTimeline();
    this.dirtyBase = true;
    this.schedule();
  }

  /** Batch review: recordings hold reflectivity only. */
  setRecordedOnly(on: boolean): void {
    if (on === this.recordedOnly) return;
    this.recordedOnly = on;
    this.browser.setRecordedOnly(on);
    this.root.classList.toggle("recorded", on);
    if (on) {
      this.setTool("pan");
      this.clearInspect();
      this.setActive(0);
      this.goLive();
      this.setProduct("refl");
    }
    this.applyPanes();
    this.syncButtons();
    this.layout();
  }

  // -- Replay ------------------------------------------------------------------------

  private frames() {
    return this.panes[this.active].history.frames;
  }

  private seek(index: number): void {
    const frames = this.frames();
    if (!frames.length) return;
    const i = Math.max(0, Math.min(frames.length - 1, index));
    this.shared.replay = frames[i].time;
    for (const p of this.visiblePanes()) p.showAt(frames[i].time);
    this.syncTimeline();
    this.redraw();
  }

  private startPlay(): void {
    if (this.frames().length < 2) return;
    let i =
      this.shared.replay === null || Number(this.scrub.value) >= this.frames().length - 1
        ? 0
        : Number(this.scrub.value);
    this.seek(i);
    let hold = 0;
    this.playTimer = window.setInterval(() => {
      const last = this.frames().length - 1;
      i = Math.min(Number(this.scrub.value), last);
      // Pause on the newest map before starting over.
      if (i >= last && hold++ < 6) return;
      hold = 0;
      this.seek(i >= last ? 0 : i + 1);
    }, 140);
    this.syncTimeline();
  }

  private stopPlay(): void {
    if (this.playTimer) window.clearInterval(this.playTimer);
    this.playTimer = 0;
    this.syncTimeline();
  }

  private goLive(): void {
    this.stopPlay();
    this.shared.replay = null;
    for (const p of this.visiblePanes()) this.showMoment(p);
    this.syncTimeline();
    this.redraw();
  }

  private showMoment(p: MapPane): void {
    if (this.shared.replay === null) p.showLive(this.winds, this.fronts);
    else p.showAt(this.shared.replay);
  }

  private syncTimeline(): void {
    const frames = this.frames();
    const replay = this.shared.replay;
    let shown = frames.length - 1;
    if (replay !== null) {
      shown = 0;
      frames.forEach((f, i) => {
        if (f.time <= replay + 1e-6) shown = i;
      });
    }
    this.scrub.max = String(Math.max(0, frames.length - 1));
    this.scrub.value = String(Math.max(0, shown));
    this.scrub.disabled = frames.length < 2;
    this.scrub.style.setProperty(
      "--fill",
      `${frames.length > 1 ? (shown / (frames.length - 1)) * 100 : 100}%`,
    );
    this.playBtn.disabled = frames.length < 2;
    this.playBtn.innerHTML = this.playTimer ? PAUSE : PLAY;
    this.playBtn.setAttribute("aria-label", this.playTimer ? "Pause the replay" : "Play the replay");
    this.liveBtn.classList.toggle("on", replay === null);
    const frame = replay === null ? null : frames[shown];
    const time = frame?.time ?? this.time;
    const hour = frame?.hour ?? this.hour;
    this.clockEl.textContent = `${formatElapsed(time)} in, ${formatSolarClock(hour).slice(0, 5)} local`;
  }

  // -- Layers and layout -------------------------------------------------------------

  private toggleLayer(layer: Layer): void {
    if (layer === "winds") {
      this.onWinds?.(!this.shared.winds);
      return;
    }
    this.shared[layer] = !this.shared[layer];
    this.restyle();
  }

  private restyle(): void {
    for (const p of this.visiblePanes()) p.restyle();
    this.syncButtons();
    this.savePrefs();
    this.redraw();
  }

  private syncButtons(): void {
    const set = (sel: string, on: (d: DOMStringMap) => boolean) => {
      for (const b of this.root.querySelectorAll<HTMLElement>(`.map2d__tools ${sel}`)) {
        b.classList.toggle("active", on(b.dataset));
        b.setAttribute("aria-pressed", String(on(b.dataset)));
      }
    };
    const radar = isRadarProduct(this.getProduct());
    set("[data-tool]", (d) => d.tool === this.tool);
    set("[data-panes]", (d) => Number(d.panes) === this.visiblePanes().length);
    const satellite = isSatellite(this.getProduct());
    const s = this.shared;
    set("[data-style]", (d) => d.style === (radar ? s.radarStyle : satellite ? s.satelliteStyle : s.style));
    this.root.querySelector("[data-style='photo']")!.classList.toggle("hidden", !satellite);
    this.root.querySelector("[data-style='chart']")!.classList.toggle("hidden", radar || satellite);
    this.root.querySelector("[data-style='gates']")!.classList.toggle("hidden", !radar);
    set("[data-layer]", (d) => this.shared[d.layer as Layer]);
    set("[data-domain]", (d) => d.domain === this.domain);
    for (const b of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-tool='probe'],[data-tool='section'],[data-tool='bubble'],[data-panes='2'],[data-panes='4'],[data-layer='winds']",
    )) {
      b.disabled = this.recordedOnly;
    }
  }

  setVisible(on: boolean): void {
    const was = !this.root.classList.contains("hidden");
    this.root.classList.toggle("hidden", !on);
    this.shared.hidden = !on;
    if (on && !was) {
      // Paint what arrived while the maps were closed.
      for (const p of this.visiblePanes()) this.showMoment(p);
      this.syncTimeline();
      this.layout();
    }
    if (!on) this.stopPlay();
  }

  private layout(): void {
    if (this.root.classList.contains("hidden")) return;
    for (const p of this.visiblePanes()) {
      p.measure();
      p.restyle();
    }
    this.section.draw();
    this.dirtyBase = true;
    // Drawn now, not next frame: resizing a canvas clears it.
    this.flush();
  }

  private redraw(): void {
    this.dirtyBase = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.frame || this.root.classList.contains("hidden")) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.flush();
    });
  }

  private flush(): void {
    if (this.dirtyBase) this.spaceBarbs();
    const cell = this.pointerCell();
    for (const p of this.visiblePanes()) {
      if (this.dirtyBase) p.drawBase();
      p.drawTop(cell);
    }
    this.dirtyBase = false;
    this.dirtyTop = false;
    const at = this.shared.pointer;
    this.cursorEl.textContent = at
      ? `${((at.x * this.shared.extentX) / 1000).toFixed(1)} km E, ` +
        `${(((1 - at.y) * this.shared.extentY) / 1000).toFixed(1)} km N`
      : "";
  }

  private zoomAt(pane: MapPane, clientX: number, clientY: number, factor: number): void {
    const s = this.shared;
    const next = Math.min(MAX_ZOOM, Math.max(1, s.zoom * factor));
    if (next === s.zoom) return;
    const r = pane.view.getBoundingClientRect();
    const before = pane.box();
    // The point under the cursor stays under the cursor.
    const u = (clientX - r.left - before.x) / before.w;
    const v = (clientY - r.top - before.y) / before.h;
    const scale = next / s.zoom;
    s.zoom = next;
    s.centerX = u + (r.width / 2 - (clientX - r.left)) / (before.w * scale);
    s.centerY = v + (r.height / 2 - (clientY - r.top)) / (before.h * scale);
    this.redraw();
  }

  // -- Overlays from the simulation -----------------------------------------------------

  setWindsVisible(on: boolean): void {
    if (this.shared.winds === on) return;
    this.shared.winds = on;
    this.syncButtons();
    this.redraw();
  }

  /** Cells between wind samples the simulation should send. */
  windStride(): number {
    return this.shared.barbStride;
  }

  private spaceBarbs(): void {
    const s = this.shared;
    const box = this.panes[0].box();
    const finest = Math.max(1, Math.ceil(Math.max(s.nx, s.ny) / MAX_BARBS));
    const px = Math.max(0.01, Math.min(box.w / s.nx, box.h / s.ny));
    const auto = Math.max(finest, Math.ceil((AUTO_BARB_PX * s.display.barbSize) / px));
    s.barbStride = s.display.barbCells ? Math.max(finest, s.display.barbCells) : auto;
    this.settings.describe(s.extentX / s.nx / 1000, finest, auto);
  }

  updateWinds(samples: SurfaceWindSample[]): void {
    this.winds = samples;
    this.pushOverlays();
  }

  setFronts(fronts: DrawnFront[]): void {
    this.fronts = fronts.filter((f) => f.enabled && f.points.length >= 2);
    this.pushOverlays();
  }

  private pushOverlays(): void {
    for (const p of this.panes) p.setLiveOverlays(this.winds, this.fronts);
    this.redraw();
  }

  setLightning(marks: LightningMark[]): void {
    const idle = !marks.length && !this.shared.lightning.length;
    this.shared.lightning = marks;
    if (idle) return;
    this.dirtyTop = true;
    this.schedule();
  }

  /** Where the viewer stands in the 3D view: 0..1 from the west and south of its area, and the compass bearing they face. */
  setViewer(xn: number, yn: number, facingDeg: number): void {
    const old = this.shared.viewer;
    const y = 1 - yn;
    if (old && old.x === xn && old.y === y && old.facingDeg === facingDeg) return;
    this.shared.viewer = { x: xn, y, facingDeg };
    this.dirtyTop = true;
    this.schedule();
  }

  setTornadoes(overlay: TornadoOverlay): void {
    const old = this.shared.tornadoes;
    this.shared.tornadoes = overlay;
    if (!overlay.tracks.length && !overlay.now.length && !old.tracks.length && !old.now.length) return;
    this.dirtyTop = true;
    this.schedule();
  }

  /** The painted land of the whole area, row 0 at the south: hills, woods and water under the maps. */
  setLand(land: Pick<SurfaceSpec, "terrain" | "water" | "veg" | "towns" | "roads"> | null, eastM = 1, northM = 1): void {
    const s = this.shared;
    s.roads = (land?.roads ?? []).map((r) => roadLine(r.points, r.curve, eastM, northM, 200).map((m, k) => 0.5 + m / (k % 2 ? northM : eastM)));
    s.places = (land?.towns ?? []).map((t) => ({ name: t.name, x: t.x, y: 1 - t.y, rx: t.radius / eastM, ry: t.radius / northM }));
    s.coast = [];
    s.land = landSheet(land?.terrain, land?.water, land?.veg);
    const water = land?.water;
    const side = water ? Math.round(Math.sqrt(water.length)) : 0;
    if (water && side * side === water.length) {
      const flipped = new Float32Array(water.length);
      for (let j = 0; j < side; j++) {
        for (let i = 0; i < side; i++) flipped[i + (side - 1 - j) * side] = water[i + j * side];
      }
      s.coast = traceContour(flipped, side, side, 0.5);
    }
    this.redraw();
  }

  setLatitude(deg: number): void {
    const south = deg < 0;
    if (south === this.shared.south) return;
    this.shared.south = south;
    this.redraw();
  }

  setDepth(zTop: number): void {
    this.section.setDepth(zTop);
  }

  // -- Areas ---------------------------------------------------------------------------

  /** Parent map, plus the nest rectangle when a run has one. */
  setDomains(
    parent: GridInfo,
    nest: (GridInfo & { x0: number; y0: number; x1: number; y1: number }) | null,
  ): void {
    this.parentGrid = parent;
    this.nestGridInfo = nest;
    this.shared.nestBox = nest ? { x0: nest.x0, y0: nest.y0, x1: nest.x1, y1: nest.y1 } : null;
    this.root.querySelector("#map2d-domain")?.classList.toggle("hidden", !nest);
    this.useDomain(this.domain === "nest" && nest ? "nest" : "parent");
  }

  mapDomain(): "parent" | "nest" {
    return this.nestGridInfo && this.domain === "nest" ? "nest" : "parent";
  }

  selectDomain(domain: "parent" | "nest"): void {
    this.useDomain(domain);
  }

  private useDomain(domain: "parent" | "nest"): void {
    const nest = domain === "nest" ? this.nestGridInfo : null;
    const g = nest ?? this.parentGrid;
    const next = nest ? "nest" : "parent";
    const s = this.shared;
    const same =
      next === this.domain &&
      g.nx === s.nx &&
      g.ny === s.ny &&
      g.xExtent === s.extentX &&
      g.yExtent === s.extentY;
    this.domain = next;
    s.inNest = !!nest;
    // A moving nest reports its position with every step. That is not a new map.
    if (!same) this.setGrid(g.nx, g.ny, g.xExtent, g.yExtent);
    else this.redraw();
    this.syncButtons();
  }

  setGrid(nx: number, ny: number, extentX = 50_000, extentY = 50_000): void {
    const s = this.shared;
    s.nx = Math.max(1, nx);
    s.ny = Math.max(1, ny);
    s.extentX = Math.max(1, extentX);
    s.extentY = Math.max(1, extentY);
    s.zoom = 1;
    s.centerX = 0.5;
    s.centerY = 0.5;
    s.replay = null;
    s.pointer = null;
    this.winds = [];
    this.stopPlay();
    this.clearInspect();
    for (const p of this.panes) p.forget();
    this.syncTimeline();
    this.layout();
  }

  /** The run started over: old maps no longer belong to it. */
  restart(): void {
    this.shared.replay = null;
    this.stopPlay();
    for (const p of this.panes) p.forget();
    this.syncTimeline();
    this.redraw();
  }

  // -- Probe and cross-section ---------------------------------------------------------

  private pointerCell(): Cell | null {
    const at = this.shared.pointer;
    if (!at) return null;
    const { nx, ny } = this.shared;
    return {
      i: Math.min(nx - 1, Math.floor(at.x * nx)),
      j: Math.min(ny - 1, Math.floor((1 - at.y) * ny)),
    };
  }

  private setTool(tool: Tool): void {
    const was = this.tool === "bubble";
    this.tool = tool;
    this.root.dataset.tool = tool;
    this.shared.placing = tool === "bubble";
    // A bubble goes into the storm as it is now, not into the replay.
    if (tool === "bubble" && this.shared.replay !== null) this.goLive();
    if (was !== (tool === "bubble")) this.onPlacing?.(tool === "bubble");
    this.syncButtons();
    this.dirtyTop = true;
    this.schedule();
  }

  private placeBubble(): void {
    const s = this.shared;
    if (this.recordedOnly || !s.pointer) return;
    if (s.replay !== null) this.goLive();
    let { x, y } = s.pointer;
    if (s.inNest && s.nestBox) {
      const n = s.nestBox;
      x = n.x0 + x * (n.x1 - n.x0);
      y = 1 - (n.y0 + (1 - y) * (n.y1 - n.y0));
    }
    this.onBubble?.({ x, y: 1 - y });
    // The mark says where it went; the air then carries the bubble off.
    const mark = { x, y };
    s.bubbles = [...s.bubbles, mark];
    window.setTimeout(() => {
      s.bubbles = s.bubbles.filter((b) => b !== mark);
      this.dirtyTop = true;
      this.schedule();
    }, 4000);
    this.dirtyTop = true;
    this.schedule();
  }

  /** Rain and hail of the whole area on a clear ground, for the small place map. */
  echoes(): HTMLCanvasElement | null {
    const { nx, ny, inNest } = this.shared;
    const rgba = this.visiblePanes().find((p) => p.product === "refl")?.latest();
    if (inNest || !rgba || rgba.length !== nx * ny * 4) return null;
    const palette = paletteFor("refl");
    const level = new Float32Array(nx * ny);
    palette.decode(rgba, level);
    const out = document.createElement("canvas");
    out.width = nx;
    out.height = ny;
    const ctx = out.getContext("2d")!;
    const image = ctx.createImageData(nx, ny);
    for (let n = 0; n < level.length; n++) {
      if ((palette.value(level[n]) ?? 0) < 15) continue;
      for (let c = 0; c < 3; c++) image.data[n * 4 + c] = rgba[n * 4 + c];
      image.data[n * 4 + 3] = 215;
    }
    ctx.putImageData(image, 0, 0);
    return out;
  }

  private placePoint(cell: Cell): void {
    if (this.recordedOnly || this.tool === "pan") return;
    const s = this.shared;
    if (this.tool === "probe") {
      s.pin = cell;
      this.syncSide();
    } else if (!s.secA || s.secB) {
      s.secA = cell;
      s.secB = null;
      this.section.show(false);
    } else {
      s.secB = cell;
      this.section.show(true);
      this.section.draw();
    }
    this.inspectGen++;
    this.redraw();
  }

  private clearInspect(): void {
    this.shared.pin = null;
    this.shared.secA = null;
    this.shared.secB = null;
    this.section.show(false);
    this.syncSide();
    this.inspectGen++;
  }

  /** Bumps when the pin, section, or section variable changes. */
  inspectGeneration(): number {
    return this.inspectGen;
  }

  probeRequest(): ProbeRequest | null {
    return this.recordedOnly ? null : this.shared.pin;
  }

  sectionRequest(): SectionRequest | null {
    const { secA, secB } = this.shared;
    if (this.recordedOnly || !secA || !secB) return null;
    return {
      i0: secA.i,
      j0: secA.j,
      i1: secB.i,
      j1: secB.j,
      variable: this.section.variable,
    };
  }

  setProbe(sample: ColumnProbe): void {
    const pin = this.shared.pin;
    if (!pin || sample.i !== pin.i || sample.j !== pin.j) return;
    this.probe.set(sample, this.shared.south);
  }

  setSection(image: SectionImage): void {
    if (image.variable !== this.section.variable || !this.shared.secB) return;
    this.section.set(image);
  }

  // -- Side panels ---------------------------------------------------------------------

  private toggleBrowser(open = !this.root.classList.contains("browsing")): void {
    // Only narrow screens hide the list; on wide ones it is always there.
    this.root.classList.toggle("browsing", open);
    this.root.querySelector("#map2d-browse")!.setAttribute("aria-expanded", String(open));
  }

  private syncSide(): void {
    const pin = !!this.shared.pin;
    this.probe.show(pin);
    this.aboutEl.classList.toggle("hidden", !this.aboutOpen);
    this.sideEl.classList.toggle("hidden", !pin && !this.aboutOpen && !this.settingsOpen);
    this.settings.show(this.settingsOpen);
    const gear = this.root.querySelector("#map2d-settings-btn")!;
    gear.classList.toggle("active", this.settingsOpen);
    gear.setAttribute("aria-expanded", String(this.settingsOpen));
    const btn = this.root.querySelector("#map2d-about-btn")!;
    btn.classList.toggle("active", this.aboutOpen);
    btn.setAttribute("aria-expanded", String(this.aboutOpen));
  }

  private renderAbout(): void {
    const id = this.getProduct();
    const meta = MAP_PRODUCTS[id];
    const view = this.live.get(id);
    this.aboutEl.replaceChildren();
    const add = (tag: string, text: string, cls = "") => {
      const el = document.createElement(tag);
      el.textContent = text;
      if (cls) el.className = cls;
      this.aboutEl.append(el);
    };
    add("h3", meta.title);
    if (!view) return;
    add("p", view.definition ?? "");
    const rows: [string, string | undefined][] = [
      ["Units", cleanUnits(meta.units) || undefined],
      ["Source", VIEW_PROVENANCE_LABELS[view.provenance]],
      ["Level", `${VIEW_LEVEL_LABELS[view.levelKind]}, ${view.level}`],
      ["Formula", view.formula],
      ["Parcel", view.parcelType],
      ["Limits", view.assumptions],
    ];
    for (const [k, v] of rows) {
      if (!v) continue;
      add("h4", k);
      add("p", v, k === "Formula" ? "formula" : "");
    }
  }

  // -- Saving --------------------------------------------------------------------------

  /** PNG of the open maps with their titles, scales, and time. */
  private saveImage(): void {
    this.flush();
    const host = this.root.querySelector("#map2d-panes") as HTMLElement;
    const r = host.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const out = document.createElement("canvas");
    out.width = Math.round(r.width * dpr);
    out.height = Math.round(r.height * dpr);
    const ctx = out.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#131416";
    ctx.fillRect(0, 0, r.width, r.height);
    const stamp = this.clockEl.textContent ?? "";
    for (const p of this.visiblePanes()) {
      const b = p.view.getBoundingClientRect();
      const x = b.left - r.left;
      const y = b.top - r.top;
      const top = p.root.getBoundingClientRect().top - r.top;
      p.composite(ctx, x, y, b.width, b.height);
      const meta = MAP_PRODUCTS[p.product];
      ctx.fillStyle = "#f3f5f6";
      ctx.font = `600 14px ${MAP_FONT}`;
      const units = cleanUnits(meta.units);
      ctx.fillText(`${meta.title}${units ? ` (${units})` : ""}`, x + 16, top + 25);
      ctx.font = `500 12px ${MAP_FONT}`;
      ctx.fillStyle = "#b4bcc1";
      ctx.textAlign = "right";
      ctx.fillText(stamp, x + b.width - 16, top + 25);
      p.drawLegend(ctx, x + 16, y + b.height + 10, b.width - 32);
      ctx.textAlign = "left";
    }
    out.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `stormforge-${this.visiblePanes().map((p) => p.product).join("-")}-${Math.round(this.shared.replay ?? this.time)}s.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }, "image/png");
  }

  private savePrefs(): void {
    const s = this.shared;
    const prefs: Prefs = {
      panes: this.count,
      products: this.panes.map((p) => p.product),
      fill: s.style,
      radarStyle: s.radarStyle,
      satelliteStyle: s.satelliteStyle,
      display: s.display,
      grid: s.grid,
      contours: s.contours,
      showFronts: s.showFronts,
      showLightning: s.showLightning,
      showTornadoes: s.showTornadoes,
      showViewer: s.showViewer,
    };
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* Private mode: the layout lasts for this visit. */
    }
  }

  dispose(): void {
    this.stopPlay();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.ro.disconnect();
    for (const p of this.panes) p.dispose();
    window.removeEventListener("keydown", this.onKeyDown);
    this.root.remove();
  }
}

const PLAY =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>';
const LOCATION =
  '<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14.2s4.8-4.6 4.8-8a4.8 4.8 0 0 0-9.6 0c0 3.4 4.8 8 4.8 8z"/><circle cx="8" cy="6.2" r="1.6"/></svg><span class="sr-only">My location</span>';
const PAUSE =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z"/></svg>';

function paneIcon(n: number): string {
  const split =
    n === 1 ? "" : n === 2 ? '<path d="M8 2.5v11"/>' : '<path d="M8 2.5v11M2.5 8h11"/>';
  return `<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/>${split}</svg><span class="sr-only">${n}</span>`;
}

/** 1:05:09 or 5:09 since the run began. */
export function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

function loadPrefs(): Prefs {
  const prefs: Prefs = {
    panes: 1,
    products: [...DEFAULT_PRODUCTS],
    fill: "chart",
    radarStyle: "gates",
    satelliteStyle: "photo",
    display: readDisplay(null),
    grid: true,
    contours: false,
    showFronts: true,
    showLightning: true,
    showTornadoes: true,
    showViewer: true,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as Partial<Prefs> | null;
    if (saved) {
      if (saved.panes === 2 || saved.panes === 4) prefs.panes = saved.panes;
      if (saved.fill === "smooth" || saved.fill === "cells") prefs.fill = saved.fill;
      if (saved.radarStyle === "smooth" || saved.radarStyle === "cells") {
        prefs.radarStyle = saved.radarStyle;
      }
      if (saved.satelliteStyle === "smooth" || saved.satelliteStyle === "cells") {
        prefs.satelliteStyle = saved.satelliteStyle;
      }
      prefs.display = readDisplay(saved.display);
      saved.products?.forEach?.((id, i) => {
        if (i < 4 && MAP_PRODUCTS[id]) prefs.products[i] = id;
      });
      for (const k of ["grid", "contours", "showFronts", "showLightning", "showTornadoes", "showViewer"] as const) {
        if (typeof saved[k] === "boolean") prefs[k] = saved[k];
      }
    }
  } catch {
    /* Unreadable settings fall back to the defaults. */
  }
  return prefs;
}
