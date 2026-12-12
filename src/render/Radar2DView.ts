import {
  MAP_PRODUCTS,
  MapProductId,
  MapProductMeta,
  paintLegend,
} from "../sim/mapProducts";
import {
  CatalogView,
  VIEW_LEVEL_LABELS,
  VIEW_PROVENANCE_LABELS,
  catalogStats,
  liveViewsByProduct,
  searchCatalog,
} from "../sim/viewCatalog";
import { upsampleRgba } from "./upsampleRgba";
import {
  paintRealisticRadar,
  radarRingStepKm,
} from "./realisticRadar";
import {
  SurfaceWindSample,
  windSpeedScale,
} from "../sim/surfaceWinds";
import { DrawnFront, FRONT_COLORS } from "../sim/synoptic";
import type { LightningKind } from "../sim/FluidSolver";
import type {
  ColumnProbe,
  ProbeRequest,
  SectionImage,
  SectionRequest,
  SectionVariable,
} from "../sim/inspect";
import {
  drawHodograph,
  drawSkewT,
  readCreatorCss,
} from "../skewt/creator/creatorDraw";
import { calcDiagnostics } from "../skewt/creator/creatorPhysics";
import type { CreatorLevel } from "../skewt/creator/types";
import { spdDirFromUv } from "../sim/thermo";

/** Instrument chrome colours — read from shared CSS tokens with fallbacks. */
function instrumentColors(): {
  bg: string;
  bar: string;
  grid: string;
  gridStrong: string;
  label: string;
  text: string;
} {
  const s = getComputedStyle(document.documentElement);
  const g = (n: string, fb: string) => s.getPropertyValue(n).trim() || fb;
  return {
    bg: g("--instrument-bg", "#0c1118"),
    bar: g("--instrument-bar", "#0c1118"),
    grid: g("--instrument-grid", "rgba(160,190,200,.12)"),
    gridStrong: g("--instrument-grid-strong", "rgba(160,190,200,.24)"),
    label: g("--instrument-label", "#8fa0b0"),
    text: g("--text", "#e8eef6"),
  };
}

/** Fresh token snapshot for canvas draws. */
const INST = {
  get bg() {
    return instrumentColors().bg;
  },
  get bar() {
    return instrumentColors().bar;
  },
  get grid() {
    return instrumentColors().grid;
  },
  get gridStrong() {
    return instrumentColors().gridStrong;
  },
  get label() {
    return instrumentColors().label;
  },
  get text() {
    return instrumentColors().text;
  },
};

/**
 * Flat top-down map display — MeteoLAB instrument shell over the 3D view
 * (ibar + screen + side panel, Pivotal/RadarScope palettes, Cartesian grid / cursor readout).
 */
export class Radar2DView {
  readonly root: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private titleEl: HTMLElement;
  private unitsEl: HTMLElement;
  private provenanceEl: HTMLElement;
  private fieldProductEl: HTMLElement;
  private fieldUnitsEl: HTMLElement;
  private fieldLayerEl: HTMLElement;
  private captionEl: HTMLElement;
  private readoutEl: HTMLElement;
  private legendBar: HTMLElement;
  private legendTicks: HTMLElement;
  private tabsEl: HTMLElement;
  private pinnedEl: HTMLElement;
  private searchInput: HTMLInputElement;
  private searchResultsEl: HTMLElement;
  private searchDetailEl: HTMLElement | null = null;
  private aboutEl: HTMLElement;
  private aboutBodyEl: HTMLElement;
  private image: ImageData | null = null;
  private nx = 0;
  private ny = 0;
  /** Domain width / depth in meters (for km grid + scale bar). */
  private extentX = 50_000;
  private extentY = 50_000;
  private product: MapProductId = "refl";
  private onProductChange: ((id: MapProductId) => void) | null = null;
  private onClose: (() => void) | null = null;
  private ro: ResizeObserver | null = null;
  /** When true, only reflectivity is available (batch review recordings). */
  private recordedOnly = false;
  private windsVisible = false;
  private windSamples: SurfaceWindSample[] = [];
  /** Fronts drawn on the map (normalized 0..1 map coordinates). */
  private fronts: DrawnFront[] = [];
  private lightning: { i: number; j: number; alpha: number; kind: LightningKind }[] = [];
  private blitCanvas: HTMLCanvasElement | null = null;
  private blitCtx: CanvasRenderingContext2D | null = null;
  private upImage: ImageData | null = null;
  /** Display samples per grid cell. 1 keeps the view pixelated. */
  private detail = 2;
  /** Polar PPI presentation of the current map image. On unless the viewer turns it off. */
  private realisticRadar = true;
  private polarImage: ImageData | null = null;
  private captionProduct = "COLUMN-MAX REFLECTIVITY";
  private captionUnits = "dBZ";
  private onDetailChange: ((scale: number) => void) | null = null;
  private detailVal: HTMLElement | null = null;
  /** Zoom factor applied to the map image. */
  private zoom = 1;
  /** Pan offset in canvas display pixels. */
  private panX = 0;
  private panY = 0;
  private isPanning = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private pointerMoved = false;
  /** Cursor over the map in grid indices, or null when off-screen. */
  private hover: { i: number; j: number } | null = null;
  private pinned: Set<MapProductId> = new Set();
  /** Live catalog entry for each implemented product, used for provenance. */
  private readonly liveViews = liveViewsByProduct();
  private searchHits: CatalogView[] = [];
  private searchActive = -1;
  private onDocPointerDown: ((e: PointerEvent) => void) | null = null;
  private onKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private tool: "pan" | "probe" | "section" = "pan";
  private domain: "parent" | "nest" = "parent";
  private nestBox: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private parentGrid = { nx: 1, ny: 1, xExtent: 1, yExtent: 1 };
  private nestGridInfo: { nx: number; ny: number; xExtent: number; yExtent: number } | null = null;
  private pin: { i: number; j: number } | null = null;
  private secA: { i: number; j: number } | null = null;
  private secB: { i: number; j: number } | null = null;
  private sectionVar: SectionVariable = "refl";
  private inspectGen = 0;
  private seriesKey = "";
  private series: { t: number; dbz: number; w: number; rain: number }[] = [];
  private columnEl!: HTMLElement;
  private columnStats!: HTMLElement;
  private skewCanvas!: HTMLCanvasElement;
  private hodoCanvas!: HTMLCanvasElement;
  private sparkCanvas!: HTMLCanvasElement;
  private sectionStrip!: HTMLElement;
  private sectionLenEl!: HTMLElement;
  private curtainCanvas!: HTMLCanvasElement;

  private static readonly PIN_KEY = "stormforge.map2d.pins.v3";
  /** Older pin stores are discarded so the view starts with no stars. */
  private static readonly LEGACY_PIN_KEYS = [
    "stormforge.map2d.pins.v1",
    "stormforge.map2d.pins.v2",
  ];
  /** Products pinned by default; everything else starts hidden. */
  private static readonly DEFAULT_PINNED: MapProductId[] = [
    "refl",
    "cape",
    "mucape",
    "shear06",
    "tsfc",
    "td",
    "rh",
    "vis",
    "ctop",
    "snowaccum",
    "hailaccum",
    "hailsize",
  ];

  private static readonly PRODUCT_ORDER: MapProductId[] = [
    "refl",
    "refl1k",
    "echotop",
    "vil",
    "precip",
    "paccum",
    "snowaccum",
    "hailaccum",
    "preciptype",
    "graupel",
    "snowice",
    "hailsize",
    "doppler",
    "ltg",
    "cape",
    "cin",
    "cape03",
    "lcl",
    "lfc",
    "el",
    "frz",
    "pwat",
    "tsfc",
    "elev",
    "slope",
    "aspect",
    "orog",
    "sst",
    "coast",
    "wkind",
    "soilm",
    "vegc",
    "albedo",
    "rough",
    "td",
    "rh",
    "thetae",
    "t500",
    "t700",
    "t850",
    "t925",
    "td500",
    "td700",
    "td850",
    "td925",
    "psfc",
    "mslp",
    "wspd",
    "wdir",
    "w850",
    "w3k",
    "wmax",
    "shear01",
    "shear03",
    "shear06",
    "conv",
    "div",
    "vort",
    "mconv",
    "uh25",
    "scp",
    "stp",
    "ehi",
    "ship",
    "mburst",
    "cfr",
    "clwc",
    "lwp",
    "ctop",
    "cbase",
    "vis",
    "ir",
    "mlcape",
    "mucape",
    "li",
    "showalter",
    "kindex",
    "totaltotals",
    "lapse700500",
    "lapse03",
    "wbz",
    "convtemp",
    "dcape",
    "capeshear",
    "dptdep",
    "qsfc",
    "mixratio",
    "mflux",
    "dryint",
    "blrh",
    "wetbulb",
    "evappot",
    "cice",
    "iwp",
    "cttemp",
    "cdepth",
    "overshoot",
    "ctdiv",
    "downdraft",
    "w925",
    "w700",
    "w500",
    "w300",
    "w200",
    "omega",
    "shear08",
    "srh01",
    "srh03",
    "srw",
    "brn",
    "llj",
    "ulj",
    "ucomp",
    "vcomp",
    "virga",
    "vildensity",
    "hydrometeor",
    "rainrate",
    "snowrate",
    "z500",
    "thickness",
    "tropopause",
    "vortadv",
    "coldpool",
    "pgrad",
    "tgrad",
    "tdgrad",
    "theta",
    "tv",
    "density",
    "n2",
    "tempadv",
    "absvort",
    "bunkers",
    "charge",
    "chargepos",
    "chargeneg",
    "hailconc",
    "anvil",
    "optdepth",
    "solarinc",
    "olr",
    "gustpot",
    "stormmot",
    "lpi",
    "cfl",
    "horyort",
    "dryline",
    "gustfront",
    "cipot",
    "precipeff",
    "fallspd",
    "thundel",
    "energybal",
    "staticstab",
    "efield",
    "seabreeze",
    "outflow",
    "boundary",
    "hailrate",
    "evapcool",
    "runoff",
    "dropSize",
    "derecho",
    "bowecho",
    "stormmode",
    "frontogen",
    "pv",
    "et",
    "masserr",
  ];

  constructor(host: HTMLElement) {
    this.root = document.createElement("div");
    this.root.className = "radar2d-panel instrument-overlay hidden";
    this.root.dataset.theme = "dark";
    this.root.innerHTML = `
      <header class="ibar">
        <span class="ibar__name">STORMFORGE · MAPS 2D</span>
        <span class="ibar__sep"></span>
        <div class="ibar__tools" role="group" aria-label="Map tool">
          <button type="button" class="btn tool-btn active" data-tool="pan">Pan</button>
          <button type="button" class="btn tool-btn" data-tool="probe" title="Click a cell for its sounding">Probe</button>
          <button type="button" class="btn tool-btn" data-tool="section" title="Click two cells for a vertical slice">Section</button>
          <button type="button" class="btn" id="map2d-clear" title="Clear the probe and the cross-section">Clear</button>
        </div>
        <div class="ibar__tools hidden" id="map2d-domain" role="group" aria-label="Map domain">
          <button type="button" class="btn domain-btn active" data-domain="parent">Parent</button>
          <button type="button" class="btn domain-btn" data-domain="nest">Nest</button>
        </div>
        <span class="ibar__fields">
          <span>PRODUCT <b id="map2d-field-product">Column-max reflectivity</b></span>
          <span>UNITS <b id="map2d-field-units">dBZ</b></span>
          <span>LAYER <b id="map2d-field-layer">—</b></span>
        </span>
        <button type="button" class="btn ibar__snap" title="Save the map screen as a PNG">Snapshot</button>
        <button type="button" class="btn ibar__close" title="Back to 3D (Esc)">Close <span class="kbd">Esc</span></button>
      </header>
      <div class="instrument__body">
        <div class="instrument__screen radar2d-canvas-wrap">
          <canvas id="radar2d-canvas"></canvas>
          <div class="map2d-section hidden" id="map2d-section">
            <div class="map2d-section-bar">
              <span id="map2d-section-len">0 km</span>
              <button type="button" class="btn sec-var active" data-sec="refl">Refl</button>
              <button type="button" class="btn sec-var" data-sec="thetae">θe</button>
              <button type="button" class="btn sec-var" data-sec="w">w</button>
            </div>
            <canvas id="map2d-curtain"></canvas>
          </div>
          <div class="screen-caption" id="map2d-caption">
            <span>COLUMN-MAX REFLECTIVITY</span>
            <span>CARTESIAN · N ↑</span>
          </div>
          <div class="map2d-compass" aria-hidden="true">
            <span class="n">N</span>
            <span class="e">E</span>
            <span class="s">S</span>
            <span class="w">W</span>
          </div>
        </div>
        <aside class="instrument__side">
          <section class="psec">
            <h3 class="psec__title">Product</h3>
            <div class="map2d-search">
              <input id="map2d-search" type="search" placeholder="Search views…" autocomplete="off" spellcheck="false" aria-label="Search 2D views" aria-controls="map2d-search-results" aria-expanded="false" />
              <div class="map2d-results hidden" id="map2d-search-results" role="listbox" aria-label="2D view catalog"></div>
            </div>
            <div class="map2d-pinned" id="map2d-pinned" style="display:none"></div>
            <div class="map2d-tabs" id="map2d-tabs"></div>
            <div class="stat map2d-product-stat">
              <span class="radar2d-title">Column-max reflectivity</span>
              <span class="unit radar2d-units">dBZ</span>
            </div>
            <span class="map2d-provenance" id="map2d-provenance"></span>
          </section>
          <section class="psec">
            <h3 class="psec__title">Scale</h3>
            <div class="colorbar">
              <div class="colorbar__bar radar-legend-bar"></div>
              <div class="colorbar__ticks radar-legend-ticks"><span>5</span><span>30</span><span>50</span><span>70</span></div>
            </div>
            <label class="map2d-detail">
              View detail
              <input id="map2d-detail" type="range" min="1" max="4" step="1" value="2" />
              <span id="map2d-detail-val">2×</span>
            </label>
            <label class="map2d-realistic">
              <input id="map2d-realistic" type="checkbox" checked />
              Realistic radar display
            </label>
          </section>
          <section class="psec">
            <h3 class="psec__title">Cursor</h3>
            <dl class="kv" id="map2d-readout"></dl>
          </section>
          <section class="psec map2d-column hidden" id="map2d-column">
            <h3 class="psec__title">Column</h3>
            <p class="map2d-column-hint">Numbers match the maps. The chart uses the sounding editor’s parcel.</p>
            <dl class="kv" id="map2d-column-stats"></dl>
            <canvas id="map2d-skewt" class="map2d-chart"></canvas>
            <canvas id="map2d-hodo" class="map2d-chart"></canvas>
            <canvas id="map2d-spark" class="map2d-spark"></canvas>
          </section>
          <details class="map2d-about group" id="map2d-about" open>
            <summary><span class="group__title">About this view</span></summary>
            <div class="map2d-about-body group__body" id="map2d-about-body"></div>
          </details>
        </aside>
      </div>
    `;
    host.appendChild(this.root);
    this.canvas = this.root.querySelector("#radar2d-canvas") as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.ctx.imageSmoothingEnabled = false;
    this.canvas.addEventListener("wheel", (e) => this.onCanvasWheel(e), {
      passive: false,
    });
    this.canvas.addEventListener("pointerdown", (e) => this.onCanvasPointerDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.onCanvasPointerMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.onCanvasPointerUp(e));
    this.canvas.addEventListener("pointerleave", (e) => {
      this.onCanvasPointerUp(e, true);
      this.hover = null;
      this.renderReadout();
      this.draw();
    });
    this.canvas.addEventListener("pointercancel", (e) => this.onCanvasPointerUp(e));
    this.titleEl = this.root.querySelector(".radar2d-title") as HTMLElement;
    this.unitsEl = this.root.querySelector(".radar2d-units") as HTMLElement;
    this.fieldProductEl = this.root.querySelector(
      "#map2d-field-product",
    ) as HTMLElement;
    this.fieldUnitsEl = this.root.querySelector(
      "#map2d-field-units",
    ) as HTMLElement;
    this.fieldLayerEl = this.root.querySelector(
      "#map2d-field-layer",
    ) as HTMLElement;
    this.captionEl = this.root.querySelector("#map2d-caption") as HTMLElement;
    this.readoutEl = this.root.querySelector("#map2d-readout") as HTMLElement;
    this.provenanceEl = this.root.querySelector(
      "#map2d-provenance",
    ) as HTMLElement;
    this.legendBar = this.root.querySelector(
      ".radar-legend-bar",
    ) as HTMLElement;
    this.legendTicks = this.root.querySelector(
      ".radar-legend-ticks",
    ) as HTMLElement;
    this.tabsEl = this.root.querySelector("#map2d-tabs") as HTMLElement;
    this.pinnedEl = this.root.querySelector("#map2d-pinned") as HTMLElement;
    this.searchInput = this.root.querySelector("#map2d-search") as HTMLInputElement;
    this.searchResultsEl = this.root.querySelector(
      "#map2d-search-results",
    ) as HTMLElement;
    this.aboutEl = this.root.querySelector("#map2d-about") as HTMLElement;
    this.aboutBodyEl = this.root.querySelector(
      "#map2d-about-body",
    ) as HTMLElement;
    this.columnEl = this.root.querySelector("#map2d-column") as HTMLElement;
    this.columnStats = this.root.querySelector("#map2d-column-stats") as HTMLElement;
    this.skewCanvas = this.root.querySelector("#map2d-skewt") as HTMLCanvasElement;
    this.hodoCanvas = this.root.querySelector("#map2d-hodo") as HTMLCanvasElement;
    this.sparkCanvas = this.root.querySelector("#map2d-spark") as HTMLCanvasElement;
    this.sectionStrip = this.root.querySelector("#map2d-section") as HTMLElement;
    this.sectionLenEl = this.root.querySelector("#map2d-section-len") as HTMLElement;
    this.curtainCanvas = this.root.querySelector("#map2d-curtain") as HTMLCanvasElement;
    this.root.querySelector(".ibar__tools")?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn || (btn as HTMLButtonElement).disabled) return;
      const tool = btn.getAttribute("data-tool");
      if (tool === "pan" || tool === "probe" || tool === "section") {
        this.setTool(tool);
      }
      if (btn.id === "map2d-clear") this.clearInspect();
    });
    this.root.querySelector("#map2d-domain")?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button[data-domain]");
      if (!btn) return;
      const domain = btn.getAttribute("data-domain");
      if (domain !== "parent" && domain !== "nest") return;
      this.useDomain(domain);
    });
    this.sectionStrip.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button[data-sec]");
      if (!btn) return;
      const variable = btn.getAttribute("data-sec");
      if (variable !== "refl" && variable !== "thetae" && variable !== "w") return;
      if (variable === this.sectionVar) return;
      this.sectionVar = variable;
      this.inspectGen++;
      for (const el of this.sectionStrip.querySelectorAll(".sec-var")) {
        el.classList.toggle("active", el.getAttribute("data-sec") === variable);
      }
    });
    this.loadPins();
    this.buildTabs();
    this.renderReadout();

    const stats = catalogStats();
    this.searchInput.placeholder =
      `Search ${stats.total} views — ${stats.live} live, ${stats.planned} planned…`;

    this.searchInput.addEventListener("focus", () => this.openSearch());
    this.searchInput.addEventListener("input", () => {
      this.openSearch();
      this.renderSearch();
    });
    this.searchInput.addEventListener("keydown", (e) =>
      this.onSearchKeyDown(e),
    );
    this.searchResultsEl.addEventListener("click", (e) =>
      this.onSearchClick(e),
    );
    this.searchResultsEl.addEventListener("pointerover", (e) => {
      const row = (e.target as HTMLElement).closest(
        ".map2d-result",
      ) as HTMLElement | null;
      if (!row) return;
      const idx = Number(row.dataset.index);
      if (!Number.isFinite(idx) || idx === this.searchActive) return;
      this.setSearchActive(idx, false);
    });

    this.onDocPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (this.searchInput.contains(t) || this.searchResultsEl.contains(t)) {
        return;
      }
      this.closeSearch();
    };
    document.addEventListener("pointerdown", this.onDocPointerDown);

    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (this.root.classList.contains("hidden")) return;
      if (!this.searchResultsEl.classList.contains("hidden")) {
        this.closeSearch();
        this.searchInput.blur();
        e.preventDefault();
        return;
      }
      e.preventDefault();
      this.onClose?.();
    };
    window.addEventListener("keydown", this.onKeyDown);

    this.root.querySelector(".ibar__close")!.addEventListener("click", () => {
      this.onClose?.();
    });
    this.root.querySelector(".ibar__snap")!.addEventListener("click", () => {
      this.snapshot();
    });

    this.tabsEl.addEventListener("click", (e) => {
      const pin = (e.target as HTMLElement).closest(".map2d-pin") as HTMLElement | null;
      if (pin) {
        const btn = pin.closest("button[data-product]") as HTMLButtonElement | null;
        if (!btn) return;
        const id = btn.dataset.product as MapProductId;
        this.togglePin(id);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const btn = (e.target as HTMLElement).closest(
        "button[data-product]",
      ) as HTMLButtonElement | null;
      if (!btn || btn.disabled) return;
      const id = btn.dataset.product as MapProductId;
      this.setProduct(id);
      this.onProductChange?.(id);
    });

    this.pinnedEl.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest(
        ".map2d-pinned-btn",
      ) as HTMLButtonElement | null;
      if (!btn) return;
      const id = btn.dataset.product as MapProductId;
      if (!id) return;
      this.setProduct(id);
      this.onProductChange?.(id);
    });

    this.applyMeta(MAP_PRODUCTS.refl);

    this.detailVal = this.root.querySelector("#map2d-detail-val");
    const detailInput = this.root.querySelector(
      "#map2d-detail",
    ) as HTMLInputElement;
    detailInput.addEventListener("input", () => {
      const next = Math.max(1, Math.min(4, Number(detailInput.value) || 1));
      this.detail = next;
      if (this.detailVal) this.detailVal.textContent = `${next}×`;
      this.canvas.style.imageRendering = this.detail <= 1 ? "pixelated" : "auto";
      this.draw();
      this.onDetailChange?.(next);
    });

    const realisticInput = this.root.querySelector(
      "#map2d-realistic",
    ) as HTMLInputElement;
    this.realisticRadar = this.readRealisticPref();
    realisticInput.checked = this.realisticRadar;
    this.refreshCaption();
    realisticInput.addEventListener("change", () => {
      this.realisticRadar = realisticInput.checked;
      this.writeRealisticPref(this.realisticRadar);
      this.refreshCaption();
      this.draw();
    });

    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.root.querySelector(".instrument__screen") as HTMLElement);
  }

  setOnProductChange(cb: (id: MapProductId) => void): void {
    this.onProductChange = cb;
  }

  setOnClose(cb: () => void): void {
    this.onClose = cb;
  }

  setOnDetailChange(cb: (scale: number) => void): void {
    this.onDetailChange = cb;
  }

  getDetail(): number {
    return this.detail;
  }

  private openSearch(): void {
    this.renderSearch();
    this.searchResultsEl.classList.remove("hidden");
    this.searchInput.setAttribute("aria-expanded", "true");
  }

  private closeSearch(): void {
    this.searchResultsEl.classList.add("hidden");
    this.searchInput.setAttribute("aria-expanded", "false");
    this.searchActive = -1;
    this.searchDetailEl = null;
  }

  private renderSearch(): void {
    if (!this.searchResultsEl) return;
    this.searchHits = searchCatalog(this.searchInput.value);
    const stats = catalogStats();
    const q = this.searchInput.value.trim();
    this.searchResultsEl.innerHTML = "";

    const head = document.createElement("div");
    head.className = "map2d-search-head";
    head.textContent = q
      ? `${this.searchHits.length} match${this.searchHits.length === 1 ? "" : "es"} for “${q}” · ${stats.live} live / ${stats.planned} planned in the catalog`
      : `Showing ${this.searchHits.length} of ${stats.total} views · ${stats.live} live, ${stats.planned} planned — type to narrow`;
    this.searchResultsEl.appendChild(head);

    const list = document.createElement("div");
    list.className = "map2d-result-list";
    if (this.searchHits.length === 0) {
      const empty = document.createElement("div");
      empty.className = "map2d-search-empty";
      empty.textContent =
        "No catalog view matches. Try CAPE, shear, cloud base, reflectivity, satellite, or vorticity.";
      list.appendChild(empty);
    } else {
      this.searchHits.forEach((view, index) => {
        list.appendChild(this.buildSearchRow(view, index));
      });
    }
    this.searchResultsEl.appendChild(list);

    const detail = document.createElement("div");
    detail.className = "map2d-search-detail";
    this.searchDetailEl = detail;
    this.searchResultsEl.appendChild(detail);
    this.searchActive = -1;
    if (this.searchHits.length > 0) this.setSearchActive(0, false);
  }

  private buildSearchRow(view: CatalogView, index: number): HTMLElement {
    const row = document.createElement("div");
    row.className = "map2d-result";
    row.dataset.index = String(index);
    row.dataset.viewId = view.id;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", "false");
    const blocked =
      !!view.productId && this.recordedOnly && view.productId !== "refl";
    if (blocked) row.classList.add("blocked");

    const top = document.createElement("div");
    top.className = "map2d-result-top";
    const label = document.createElement("span");
    label.className = "map2d-result-label";
    label.textContent = view.label;
    top.appendChild(label);

    const actions = document.createElement("span");
    actions.className = "map2d-result-actions";
    if (view.productId) {
      const isPinned = this.pinned.has(view.productId);
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "map2d-result-pin";
      pin.dataset.pinProduct = view.productId;
      pin.title = isPinned ? "Unpin from top bar" : "Pin to top bar";
      pin.setAttribute(
        "aria-label",
        `${isPinned ? "Unpin" : "Pin"} ${view.label} ${isPinned ? "from" : "to"} the top bar`,
      );
      pin.setAttribute("aria-pressed", String(isPinned));
      pin.textContent = isPinned ? "★" : "☆";
      if (blocked) {
        pin.disabled = true;
        pin.title = "Only reflectivity is recorded in batch review";
      }
      actions.appendChild(pin);
    }
    top.appendChild(actions);
    row.appendChild(top);

    const badges = document.createElement("span");
    badges.className = "map2d-result-badges";
    badges.appendChild(
      this.badge(
        VIEW_PROVENANCE_LABELS[view.provenance],
        `prov-${view.provenance}`,
      ),
    );
    badges.appendChild(this.badge(view.level, "level"));
    badges.appendChild(this.badge(view.units, "units"));
    if (blocked) badges.appendChild(this.badge("Reflectivity only", "blocked"));
    else if (view.productId) badges.appendChild(this.badge("Live", "live"));
    else badges.appendChild(this.badge("Planned", "planned"));
    row.appendChild(badges);

    if (blocked) {
      row.title = "Batch review recordings contain reflectivity only.";
    } else if (!view.productId) {
      row.title =
        "Catalogued but not plotted until its inputs and formula are implemented and tested.";
    }
    return row;
  }

  private badge(text: string, cls: string): HTMLElement {
    const el = document.createElement("span");
    el.className = `map2d-badge ${cls}`;
    el.textContent = text;
    return el;
  }

  private setSearchActive(index: number, scroll: boolean): void {
    this.searchActive = index;
    for (const row of this.searchResultsEl.querySelectorAll(".map2d-result")) {
      const el = row as HTMLElement;
      const on = Number(el.dataset.index) === index;
      el.classList.toggle("active", on);
      el.setAttribute("aria-selected", String(on));
      if (on && scroll) el.scrollIntoView({ block: "nearest" });
    }
    const view = this.searchHits[index];
    if (view && this.searchDetailEl) {
      this.renderViewDetail(view, this.searchDetailEl);
    }
  }

  private renderViewDetail(view: CatalogView, host: HTMLElement): void {
    host.innerHTML = "";

    const title = document.createElement("div");
    title.className = "map2d-detail-title";
    title.textContent = view.label;
    host.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "map2d-detail-meta";
    meta.textContent =
      `${VIEW_PROVENANCE_LABELS[view.provenance]} · ` +
      `${VIEW_LEVEL_LABELS[view.levelKind]} · ${view.level} · ${view.units}`;
    host.appendChild(meta);

    const status = document.createElement("div");
    status.className = "map2d-detail-status";
    if (view.productId) {
      status.classList.add("live");
      status.textContent = `Live map product: ${MAP_PRODUCTS[view.productId].title}.`;
    } else {
      status.classList.add("planned");
      status.textContent =
        "Planned — not plotted. It stays searchable until its inputs, formula and assumptions are implemented and tested.";
    }
    host.appendChild(status);

    this.appendDetailLine(
      host,
      "Definition",
      view.definition ?? "No definition recorded.",
    );
    this.appendDetailLine(
      host,
      "Formula",
      view.formula ??
        (view.provenance === "derived"
          ? "Not implemented — no formula is evaluated for this view."
          : "Not applicable."),
    );
    if (view.parcelType) {
      this.appendDetailLine(host, "Parcel", view.parcelType);
    }
    this.appendDetailLine(
      host,
      "Assumptions",
      view.assumptions ?? "None documented.",
    );
    this.appendDetailLine(
      host,
      "Layer",
      `${view.level} (${VIEW_LEVEL_LABELS[view.levelKind]})`,
    );
  }

  private appendDetailLine(
    host: HTMLElement,
    key: string,
    value: string,
  ): void {
    const line = document.createElement("div");
    line.className = "map2d-detail-line";
    const k = document.createElement("span");
    k.className = "map2d-detail-key";
    k.textContent = key;
    const v = document.createElement("span");
    v.className = "map2d-detail-value";
    v.textContent = value;
    line.append(k, v);
    host.appendChild(line);
  }

  private onSearchKeyDown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      this.closeSearch();
      this.searchInput.blur();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (this.searchResultsEl.classList.contains("hidden")) this.openSearch();
      if (this.searchHits.length === 0) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next =
        this.searchActive < 0
          ? 0
          : (this.searchActive + step + this.searchHits.length) %
            this.searchHits.length;
      this.setSearchActive(next, true);
      return;
    }
    if (e.key !== "Enter") return;
    const view = this.searchHits[this.searchActive];
    if (!view) return;
    e.preventDefault();
    if (!view.productId) return;
    if (this.recordedOnly && view.productId !== "refl") return;
    this.chooseProduct(view.productId);
  }

  private onSearchClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const pin = target.closest(".map2d-result-pin") as HTMLButtonElement | null;
    if (pin) {
      e.preventDefault();
      e.stopPropagation();
      const id = pin.dataset.pinProduct as MapProductId | undefined;
      if (id) this.togglePin(id);
      return;
    }
    const row = target.closest(".map2d-result") as HTMLElement | null;
    if (!row) return;
    const index = Number(row.dataset.index);
    if (!Number.isFinite(index)) return;
    const view = this.searchHits[index];
    if (!view) return;
    if (!view.productId) {
      this.setSearchActive(index, true);
      return;
    }
    if (this.recordedOnly && view.productId !== "refl") return;
    this.chooseProduct(view.productId);
  }

  private chooseProduct(id: MapProductId): void {
    this.setProduct(id);
    this.onProductChange?.(id);
    this.searchInput.value = "";
    this.closeSearch();
    this.searchInput.blur();
  }

  private buildTabs(): void {
    this.tabsEl.innerHTML = "";
    for (const id of Radar2DView.PRODUCT_ORDER) {
      const meta = (MAP_PRODUCTS as Record<string, MapProductMeta>)[id];
      if (!meta || !this.pinned.has(id)) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.product = id;
      btn.className = "pinned";
      btn.innerHTML = `<span>${meta.title}</span><span class="map2d-pin" title="Unpin from top bar" aria-label="Unpin ${meta.title} from top bar">★</span>`;
      this.tabsEl.appendChild(btn);
    }
  }

  private loadPins(): void {
    try {
      if (typeof localStorage === "undefined") return;
      for (const key of Radar2DView.LEGACY_PIN_KEYS) {
        localStorage.removeItem(key);
      }
      const raw = localStorage.getItem(Radar2DView.PIN_KEY);
      if (!raw) {
        // Seed defaults on a fresh start; everything else stays hidden.
        for (const id of Radar2DView.DEFAULT_PINNED) {
          if (MAP_PRODUCTS[id]) this.pinned.add(id);
        }
        return;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this.pinned.clear();
      for (const value of parsed) {
        if (typeof value !== "string") continue;
        const id = value as MapProductId;
        if (MAP_PRODUCTS[id]) this.pinned.add(id);
      }
      // Saved bars predate snow and hail accumulation. Add them once.
      const added = Radar2DView.PIN_KEY + ".snowhail";
      if (!localStorage.getItem(added)) {
        let changed = false;
        for (const id of ["snowaccum", "hailaccum", "hailsize"] as const) {
          if (MAP_PRODUCTS[id] && !this.pinned.has(id)) {
            this.pinned.add(id);
            changed = true;
          }
        }
        localStorage.setItem(added, "1");
        if (changed) this.savePins();
      }
    } catch {
      /* Storage may be unavailable (private mode / tests); pins stay ephemeral. */
    }
  }

  private savePins(): void {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(
        Radar2DView.PIN_KEY,
        JSON.stringify(Array.from(this.pinned)),
      );
    } catch {
      /* Ignore quota/security errors. */
    }
  }

  private togglePin(id: MapProductId): void {
    if (!MAP_PRODUCTS[id]) return;
    if (this.recordedOnly && id !== "refl") return;
    if (this.pinned.has(id)) this.pinned.delete(id);
    else this.pinned.add(id);
    this.savePins();
    this.buildTabs();
    this.refreshPins();
    this.refreshSearchPin(id);
  }

  private refreshTabPins(): void {
    for (const btn of this.tabsEl.querySelectorAll("button[data-product]")) {
      const id = btn.getAttribute("data-product") as MapProductId;
      const isPinned = this.pinned.has(id);
      btn.classList.toggle("pinned", isPinned);
      const star = btn.querySelector(".map2d-pin");
      if (star) {
        star.textContent = isPinned ? "★" : "☆";
        star.setAttribute("aria-pressed", String(isPinned));
      }
    }
  }

  private refreshSearchPin(id: MapProductId): void {
    const isPinned = this.pinned.has(id);
    this.searchResultsEl
      .querySelectorAll(`.map2d-result-pin[data-pin-product="${id}"]`)
      .forEach((el) => {
        el.classList.toggle("pinned", isPinned);
        el.setAttribute("aria-pressed", String(isPinned));
        el.textContent = isPinned ? "★" : "☆";
      });
  }

  private refreshPins(): void {
    this.pinnedEl.innerHTML = "";
    for (const id of this.pinned) {
      const mp = MAP_PRODUCTS[id as MapProductId];
      if (!mp) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "map2d-pinned-btn";
      btn.dataset.product = id;
      btn.textContent = mp.title;
      btn.title = `Show ${mp.title}`;
      btn.classList.toggle("active", id === this.product);
      this.pinnedEl.appendChild(btn);
    }
    this.refreshTabPins();
    this.pinnedEl.style.display = this.pinned.size ? "flex" : "none";
    this.applyRecordedOnly();
  }

  setProduct(id: MapProductId): void {
    const next = this.recordedOnly && id !== "refl" ? "refl" : id;
    if (!MAP_PRODUCTS[next]) return;
    this.product = next;
    this.applyMeta(MAP_PRODUCTS[next]);
    for (const el of this.tabsEl.querySelectorAll("button[data-product]")) {
      el.classList.toggle(
        "active",
        el.getAttribute("data-product") === next,
      );
    }
    for (const el of this.pinnedEl.querySelectorAll(".map2d-pinned-btn")) {
      el.classList.toggle(
        "active",
        el.getAttribute("data-product") === next,
      );
    }
  }

  getProduct(): MapProductId {
    return this.product;
  }

  /** Batch review: lock Maps 2D to recorded reflectivity only. */
  setRecordedOnly(on: boolean): void {
    this.recordedOnly = on;
    this.applyRecordedOnly();
    if (!this.searchResultsEl.classList.contains("hidden")) this.renderSearch();
    if (on) {
      this.setTool("pan");
      this.clearInspect();
      this.setProduct("refl");
    }
  }

  /** Bumps when the pin, section, or curtain variable changes. */
  inspectGeneration(): number {
    return this.inspectGen;
  }

  probeRequest(): ProbeRequest | null {
    if (this.recordedOnly || !this.pin) return null;
    return { i: this.pin.i, j: this.pin.j };
  }

  sectionRequest(): SectionRequest | null {
    if (this.recordedOnly || !this.secA || !this.secB) return null;
    return {
      i0: this.secA.i,
      j0: this.secA.j,
      i1: this.secB.i,
      j1: this.secB.j,
      variable: this.sectionVar,
    };
  }

  setProbe(sample: ColumnProbe): void {
    if (!this.pin || sample.i !== this.pin.i || sample.j !== this.pin.j) return;
    this.columnEl.classList.remove("hidden");
    this.renderColumnStats(sample);
    this.pushSeries(sample);
    this.renderProbeCharts(sample);
  }

  setSection(image: SectionImage): void {
    if (image.variable !== this.sectionVar) return;
    if (!this.secA || !this.secB) return;
    this.sectionStrip.classList.remove("hidden");
    this.sectionLenEl.textContent = `${image.lengthKm.toFixed(1)} km`;
    const canvas = this.curtainCanvas;
    canvas.width = Math.max(1, image.width);
    canvas.height = Math.max(1, image.nz);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const copy = new Uint8ClampedArray(image.rgba);
    ctx.putImageData(new ImageData(copy, image.width, image.nz), 0, 0);
  }

  private applyRecordedOnly(): void {
    for (const btn of this.tabsEl.querySelectorAll("button[data-product]")) {
      const id = btn.getAttribute("data-product");
      const allowed = !this.recordedOnly || id === "refl";
      (btn as HTMLButtonElement).disabled = !allowed;
      (btn as HTMLButtonElement).title = allowed
        ? ""
        : "Not recorded in batch review (reflectivity only)";
    }
    for (const btn of this.pinnedEl.querySelectorAll(".map2d-pinned-btn")) {
      const id = btn.getAttribute("data-product");
      const allowed = !this.recordedOnly || id === "refl";
      (btn as HTMLButtonElement).disabled = !allowed;
      (btn as HTMLButtonElement).title = allowed
        ? `Show ${btn.textContent ?? ""}`
        : "Not recorded in batch review (reflectivity only)";
    }
    for (const btn of this.root.querySelectorAll(".tool-btn")) {
      const tool = btn.getAttribute("data-tool");
      const lock = this.recordedOnly && tool !== "pan";
      (btn as HTMLButtonElement).disabled = lock;
      if (lock) btn.setAttribute("title", "Available in live runs");
      else if (tool === "probe") btn.setAttribute("title", "Click a cell for its sounding");
      else if (tool === "section") btn.setAttribute("title", "Click two cells for a vertical slice");
      else btn.removeAttribute("title");
    }
  }

  private applyMeta(meta: MapProductMeta): void {
    this.titleEl.textContent = meta.title;
    this.unitsEl.textContent = meta.units;
    this.fieldProductEl.textContent = meta.title;
    this.fieldUnitsEl.textContent = meta.units;
    paintLegend(this.legendBar, this.legendTicks, meta);

    const view = this.liveViews.get(meta.id);
    const layer = view
      ? `${VIEW_PROVENANCE_LABELS[view.provenance]} · ${VIEW_LEVEL_LABELS[view.levelKind]}`
      : "—";
    this.provenanceEl.textContent = view
      ? `${VIEW_PROVENANCE_LABELS[view.provenance]} · ${VIEW_LEVEL_LABELS[view.levelKind]}`
      : "";
    this.provenanceEl.title = view?.level ? `Layer: ${view.level}` : "";
    this.fieldLayerEl.textContent = layer;

    this.captionProduct = meta.title.toUpperCase();
    this.captionUnits = meta.units;
    this.refreshCaption();

    const summary = this.aboutEl.querySelector(".group__title") as HTMLElement;
    if (view) {
      summary.textContent =
        `About — ${VIEW_PROVENANCE_LABELS[view.provenance]} · ` +
        `${view.units} · ${view.level}`;
      this.renderViewDetail(view, this.aboutBodyEl);
    } else {
      summary.textContent = "About this view";
      this.aboutBodyEl.innerHTML = "";
      this.appendDetailLine(
        this.aboutBodyEl,
        "Status",
        "No catalog entry is registered for this map product.",
      );
    }
    this.renderReadout();
  }

  setVisible(on: boolean): void {
    this.root.classList.toggle("hidden", !on);
    if (on) this.layout();
  }

  setWindsVisible(on: boolean): void {
    this.windsVisible = on;
    this.draw();
  }

  /** Overlay surface wind arrows (north-up, same as mapPix). */
  updateWinds(samples: SurfaceWindSample[]): void {
    this.windSamples = samples;
    this.draw();
  }

  /** Show the drawn fronts on the map so the pattern is visible while running. */
  setFronts(fronts: DrawnFront[]): void {
    this.fronts = fronts.filter((f) => f.enabled && f.points.length >= 2);
    if (!this.root.classList.contains("hidden")) this.draw();
  }

  /** Parent map, plus the nest rectangle when a run has one. */
  setDomains(
    parent: { nx: number; ny: number; xExtent: number; yExtent: number },
    nest: {
      nx: number;
      ny: number;
      xExtent: number;
      yExtent: number;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    } | null,
  ): void {
    this.parentGrid = parent;
    this.nestGridInfo = nest
      ? { nx: nest.nx, ny: nest.ny, xExtent: nest.xExtent, yExtent: nest.yExtent }
      : null;
    this.nestBox = nest ? { x0: nest.x0, y0: nest.y0, x1: nest.x1, y1: nest.y1 } : null;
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
    this.domain = nest ? "nest" : "parent";
    this.clearInspect();
    this.setGrid(g.nx, g.ny, g.xExtent, g.yExtent);
    for (const btn of this.root.querySelectorAll("#map2d-domain button")) {
      btn.classList.toggle("active", btn.getAttribute("data-domain") === this.domain);
    }
  }

  setGrid(nx: number, ny: number, extentX = 50_000, extentY = 50_000): void {
    this.nx = Math.max(1, nx);
    this.ny = Math.max(1, ny);
    this.extentX = Math.max(1, extentX);
    this.extentY = Math.max(1, extentY);
    this.image = new ImageData(this.nx, this.ny);
    this.windSamples = [];
    this.hover = null;
    this.layout();
    this.renderReadout();
  }

  /** Pack callback fills RGBA nx*ny; then we blit scaled. */
  update(pack: (out: Uint8Array) => void): void {
    if (!this.image || this.nx < 1) return;
    pack(this.image.data as unknown as Uint8Array);
    this.draw();
    this.renderReadout();
  }

  private layout(): void {
    if (this.root.classList.contains("hidden")) return;
    const wrap = this.root.querySelector(
      ".instrument__screen",
    ) as HTMLElement;
    const w = Math.max(1, wrap.clientWidth);
    const h = Math.max(1, wrap.clientHeight);
    if (h < 40) return;
    if (this.nx < 1 || this.ny < 1) return;

    // Fill the instrument screen (MeteoLAB: canvas inset 0 in overlay).
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.canvas.width = Math.max(1, Math.floor(w * dpr));
    this.canvas.height = Math.max(1, Math.floor(h * dpr));
    this.canvas.style.imageRendering = this.detail <= 1 ? "pixelated" : "auto";
    this.draw();
  }

  private onCanvasWheel(e: WheelEvent): void {
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const delta = -e.deltaY;
    const factor = delta > 0 ? 1.1 : delta < 0 ? 1 / 1.1 : 1;
    let next = Math.min(4, Math.max(0.5, this.zoom * factor));
    if (next === this.zoom) return;
    // Keep the point under the cursor stable: adjust pan so cursor maps to same image point.
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const beforeX = (mx - cx - this.panX) / this.zoom;
    const beforeY = (my - cy - this.panY) / this.zoom;
    this.zoom = next;
    this.panX = mx - cx - beforeX * this.zoom;
    this.panY = my - cy - beforeY * this.zoom;
    this.draw();
  }

  private onCanvasPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    this.isPanning = true;
    this.pointerMoved = false;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.canvas.setPointerCapture(e.pointerId);
  }

  private onCanvasPointerMove(e: PointerEvent): void {
    this.updateHover(e.clientX, e.clientY);
    if (this.isPanning) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) this.pointerMoved = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.panX += dx;
      this.panY += dy;
    }
    this.draw();
    this.renderReadout();
  }

  private onCanvasPointerUp(e?: PointerEvent, fromLeave = false): void {
    const click = this.isPanning && !this.pointerMoved && !fromLeave && !!e;
    this.isPanning = false;
    if (e) {
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    }
    if (click && e) {
      this.updateHover(e.clientX, e.clientY);
      if (this.hover) this.placeToolPoint(this.hover);
    }
  }

  private blitTarget(w: number, h: number): CanvasRenderingContext2D {
    if (
      !this.blitCanvas ||
      !this.blitCtx ||
      this.blitCanvas.width !== w ||
      this.blitCanvas.height !== h
    ) {
      this.blitCanvas = document.createElement("canvas");
      this.blitCanvas.width = w;
      this.blitCanvas.height = h;
      this.blitCtx = this.blitCanvas.getContext("2d");
    }
    return this.blitCtx!;
  }

  /** Map image rectangle in canvas pixels (after zoom/pan). */
  private mapFrame(): {
    x: number;
    y: number;
    w: number;
    h: number;
  } | null {
    if (!this.image || this.nx < 1 || this.ny < 1) return null;
    const f = this.detail;
    const tw = this.nx * f;
    const th = this.ny * f;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const fit = Math.min(cw / Math.max(1, tw), ch / Math.max(1, th));
    const dw = tw * fit * this.zoom;
    const dh = th * fit * this.zoom;
    const maxPanX = Math.max(0, (dw - cw) / 2);
    const maxPanY = Math.max(0, (dh - ch) / 2);
    this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
    return {
      x: cw / 2 + this.panX - dw / 2,
      y: ch / 2 + this.panY - dh / 2,
      w: dw,
      h: dh,
    };
  }

  private draw(): void {
    if (!this.image) return;
    const f = this.detail;
    const tw = this.nx * f;
    const th = this.ny * f;
    const tctx = this.blitTarget(tw, th);
    if (this.realisticRadar) {
      if (!this.polarImage || this.polarImage.width !== tw || this.polarImage.height !== th) {
        this.polarImage = new ImageData(tw, th);
      }
      paintRealisticRadar(this.image.data, tw, th, this.polarImage.data, {
        extentX: this.extentX,
        extentY: this.extentY,
        nx: this.nx,
        ny: this.ny,
      });
      tctx.putImageData(this.polarImage, 0, 0);
    } else if (f <= 1) {
      tctx.putImageData(this.image, 0, 0);
    } else {
      if (!this.upImage || this.upImage.width !== tw || this.upImage.height !== th) {
        this.upImage = new ImageData(tw, th);
      }
      upsampleRgba(this.image.data, this.nx, this.ny, f, this.upImage.data);
      tctx.putImageData(this.upImage, 0, 0);
    }

    const cw = this.canvas.width;
    const ch = this.canvas.height;
    this.ctx.fillStyle = INST.bg;
    this.ctx.fillRect(0, 0, cw, ch);
    // Discrete radar LUTs — never bilinear-filter in RGB (false fringe colors).
    this.ctx.imageSmoothingEnabled = false;

    const box = this.mapFrame();
    if (!box) return;
    this.ctx.drawImage(this.blitCanvas!, box.x, box.y, box.w, box.h);

    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.rect(box.x, box.y, box.w, box.h);
    this.ctx.clip();
    if (this.windsVisible && this.windSamples.length > 0) {
      this.drawWindArrows(box);
    }
    if (this.fronts.length > 0) this.drawFronts(box);
    if (this.lightning.length > 0) this.drawLightning(box);
    if (this.realisticRadar) this.drawRadarRings(box);
    else this.drawGrid(box);
    this.drawInspect(box);
    this.ctx.restore();

    this.ctx.strokeStyle = INST.gridStrong;
    this.ctx.lineWidth = 1;
    this.ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
    this.drawScaleBar(box);
    this.drawHoverMark(box);
  }

  /** Front lines from the front editor, drawn on top of the map. */
  private drawFronts(box: { x: number; y: number; w: number; h: number }): void {
    const ctx = this.ctx;
    const scale = Math.min(box.w, box.h);
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const front of this.fronts) {
      const color = FRONT_COLORS[front.kind] ?? "#ffffff";
      ctx.strokeStyle = "rgba(6, 12, 22, 0.85)";
      ctx.lineWidth = Math.max(3, scale * 0.006);
      this.strokeFront(front, box);
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1.5, scale * 0.0035);
      this.strokeFront(front, box);
    }
    ctx.restore();
  }

  private strokeFront(
    front: DrawnFront,
    box: { x: number; y: number; w: number; h: number },
  ): void {
    const ctx = this.ctx;
    ctx.beginPath();
    front.points.forEach((p, i) => {
      const x = box.x + p.x * box.w;
      const y = box.y + (1 - p.y) * box.h;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  /** Small bolt icons for live flashes. North is up, same as the map. */
  setLightning(marks: { i: number; j: number; alpha: number; kind: LightningKind }[]): void {
    this.lightning = marks;
    if (!this.root.classList.contains("hidden")) this.draw();
  }

  private drawLightning(box: {
    x: number;
    y: number;
    w: number;
    h: number;
  }): void {
    const { nx, ny } = this;
    const ctx = this.ctx;
    for (const m of this.lightning) {
      const cx = box.x + ((m.i + 0.5) / nx) * box.w;
      const cy = box.y + ((ny - 1 - m.j + 0.5) / ny) * box.h;
      const s = Math.max(7, (Math.min(box.w, box.h) / ny) * 0.55);
      const a = Math.max(0, Math.min(1, m.alpha));
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(s / 10, s / 10);
      if (m.kind === "sprite") {
        ctx.beginPath();
        ctx.moveTo(0, 8);
        ctx.lineTo(0, -2);
        ctx.moveTo(-3.5, -6);
        ctx.lineTo(0, -2);
        ctx.lineTo(3.5, -7);
        ctx.strokeStyle = `rgba(255, 72, 96, ${a})`;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (m.kind === "ic" || m.kind === "ribbon" || m.kind === "ca") {
        ctx.beginPath();
        for (let n = 0; n < 8; n++) {
          const r = n % 2 === 0 ? 8 : 3.2;
          const a2 = (n / 8) * Math.PI * 2 - Math.PI / 2;
          const x = Math.cos(a2) * r;
          const y = Math.sin(a2) * r;
          if (n === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fillStyle = `rgba(212, 236, 255, ${a * 0.9})`;
        ctx.strokeStyle = `rgba(60, 96, 140, ${a * 0.8})`;
        ctx.lineWidth = 1.1;
        ctx.fill();
        ctx.stroke();
      } else if (m.kind === "spider") {
        ctx.beginPath();
        ctx.moveTo(-8, -1);
        ctx.lineTo(-4, 2);
        ctx.lineTo(-1, -2);
        ctx.lineTo(3, 1.5);
        ctx.lineTo(8, -1);
        ctx.strokeStyle = `rgba(210, 226, 255, ${a})`;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-3, 2);
        ctx.lineTo(-4.5, 5);
        ctx.moveTo(2, 1.5);
        ctx.lineTo(4, 5);
        ctx.strokeStyle = `rgba(180, 200, 240, ${a * 0.85})`;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      } else if (m.kind === "poscg" || m.kind === "anvil") {
        ctx.beginPath();
        ctx.moveTo(0, -9);
        ctx.lineTo(-5, -1);
        ctx.lineTo(0.8, -1.4);
        ctx.lineTo(-1.8, 9);
        ctx.lineTo(5.2, 0.2);
        ctx.lineTo(-0.6, 0.6);
        ctx.closePath();
        ctx.fillStyle = `rgba(255, 150, 72, ${a})`;
        ctx.strokeStyle = `rgba(90, 24, 8, ${a * 0.85})`;
        ctx.lineWidth = 1.4;
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(0, -9);
        ctx.lineTo(-4.2, -1.2);
        ctx.lineTo(0.6, -1.6);
        ctx.lineTo(-1.4, 9);
        ctx.lineTo(4.4, 0.4);
        ctx.lineTo(-0.4, 0.8);
        ctx.closePath();
        ctx.fillStyle = `rgba(255, 236, 160, ${a})`;
        ctx.strokeStyle = `rgba(40, 30, 8, ${a * 0.85})`;
        ctx.lineWidth = 1.2;
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  private drawWindArrows(box: {
    x: number;
    y: number;
    w: number;
    h: number;
  }): void {
    const { nx, ny } = this;
    const spdScale = windSpeedScale(this.windSamples);
    const cell = Math.min(box.w / nx, box.h / ny);
    const maxLen = cell * 2.2;

    this.ctx.save();
    this.ctx.lineCap = "round";
    this.ctx.lineJoin = "round";
    this.ctx.strokeStyle = "rgba(255, 224, 138, 0.92)";
    this.ctx.fillStyle = "rgba(255, 224, 138, 0.92)";

    for (const s of this.windSamples) {
      // North-up: row 0 = j = ny-1
      const cx = box.x + ((s.i + 0.5) / nx) * box.w;
      const cy = box.y + ((ny - 1 - s.j + 0.5) / ny) * box.h;
      const len =
        maxLen * (0.3 + 0.7 * Math.min(1, s.spd / Math.max(1e-3, spdScale)));
      const ang = Math.atan2(-s.v, s.u); // +u east (+x), +v north (−y)
      const x2 = cx + Math.cos(ang) * len;
      const y2 = cy + Math.sin(ang) * len;
      const head = Math.max(4, len * 0.38);
      const ah = ang + Math.PI;

      this.ctx.lineWidth = Math.max(1.25, cell * 0.12);
      this.ctx.beginPath();
      this.ctx.moveTo(cx, cy);
      this.ctx.lineTo(x2, y2);
      this.ctx.stroke();

      this.ctx.beginPath();
      this.ctx.moveTo(x2, y2);
      this.ctx.lineTo(
        x2 + Math.cos(ah + 0.4) * head,
        y2 + Math.sin(ah + 0.4) * head,
      );
      this.ctx.lineTo(
        x2 + Math.cos(ah - 0.4) * head,
        y2 + Math.sin(ah - 0.4) * head,
      );
      this.ctx.closePath();
      this.ctx.fill();
    }
    this.ctx.restore();
  }

  private refreshCaption(): void {
    const mode = this.realisticRadar ? "POLAR PPI" : "CARTESIAN";
    this.captionEl.innerHTML =
      `<span>${this.captionProduct}</span>` +
      `<span>${mode} · N ↑ · ${this.captionUnits}</span>`;
  }

  private readRealisticPref(): boolean {
    try {
      // Missing preference means the display starts on.
      return localStorage.getItem("stormforge.map2d.realisticRadar") !== "0";
    } catch {
      return true;
    }
  }

  private writeRealisticPref(on: boolean): void {
    try {
      localStorage.setItem("stormforge.map2d.realisticRadar", on ? "1" : "0");
    } catch {
      /* private mode */
    }
  }

  /** Range rings, azimuth spokes, and the radar site for the polar PPI. */
  private drawRadarRings(box: { x: number; y: number; w: number; h: number }): void {
    const ctx = this.ctx;
    const cx = box.x + box.w * 0.5;
    const cy = box.y + box.h * 0.5;
    const pxPerMx = box.w / this.extentX;
    const pxPerMy = box.h / this.extentY;
    const maxRange = 0.5 * Math.hypot(this.extentX, this.extentY);
    const stepKm = radarRingStepKm(maxRange);

    ctx.save();
    ctx.lineWidth = 1;
    ctx.strokeStyle = INST.gridStrong;
    ctx.font = '11px "IBM Plex Mono", "Cascadia Mono", ui-monospace, monospace';
    ctx.fillStyle = INST.label;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";

    for (let km = stepKm; km * 1000 <= maxRange + 1; km += stepKm) {
      const rx = km * 1000 * pxPerMx;
      const ry = km * 1000 * pxPerMy;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
      const lx = cx + rx * 0.72;
      const ly = cy - ry * 0.72;
      if (lx > box.x + 8 && lx < box.x + box.w - 28 && ly > box.y + 16) {
        ctx.fillText(`${km}`, lx, ly);
      }
    }

    ctx.strokeStyle = INST.grid;
    for (let deg = 0; deg < 360; deg += 30) {
      const rad = (deg * Math.PI) / 180;
      const ex = cx + Math.sin(rad) * maxRange * pxPerMx;
      const ey = cy - Math.cos(rad) * maxRange * pxPerMy;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
    }

    ctx.strokeStyle = INST.text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 7, cy);
    ctx.lineTo(cx + 7, cy);
    ctx.moveTo(cx, cy - 7);
    ctx.lineTo(cx, cy + 7);
    ctx.stroke();
    ctx.restore();
  }

  /** Cartesian km grid over the domain (MeteoLAB instrument colours). */
  private drawGrid(box: { x: number; y: number; w: number; h: number }): void {
    const ctx = this.ctx;
    const kmX = this.extentX / 1000;
    const kmY = this.extentY / 1000;
    const stepKm = pickGridStep(Math.max(kmX, kmY));
    const pxPerKmX = box.w / kmX;
    const pxPerKmY = box.h / kmY;

    ctx.lineWidth = 1;
    ctx.font = '11px "IBM Plex Mono", "Cascadia Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let km = stepKm; km < kmX - 1e-6; km += stepKm) {
      const x = box.x + km * pxPerKmX;
      const major = Math.abs(km % (stepKm * 2)) < 1e-6;
      ctx.strokeStyle = major ? INST.gridStrong : INST.grid;
      ctx.beginPath();
      ctx.moveTo(x, box.y);
      ctx.lineTo(x, box.y + box.h);
      ctx.stroke();
    }
    for (let km = stepKm; km < kmY - 1e-6; km += stepKm) {
      const y = box.y + box.h - km * pxPerKmY;
      const major = Math.abs(km % (stepKm * 2)) < 1e-6;
      ctx.strokeStyle = major ? INST.gridStrong : INST.grid;
      ctx.beginPath();
      ctx.moveTo(box.x, y);
      ctx.lineTo(box.x + box.w, y);
      ctx.stroke();
    }

    // Tick labels along the south and west edges.
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeStyle = INST.bg;
    ctx.fillStyle = INST.label;
    const labelEvery = stepKm * pxPerKmX < 36 ? 2 : 1;
    for (let n = labelEvery, km = stepKm * n; km < kmX - 0.5; n += labelEvery, km = stepKm * n) {
      const x = box.x + km * pxPerKmX;
      const text = `${km}`;
      ctx.strokeText(text, x, box.y + box.h - 12);
      ctx.fillText(text, x, box.y + box.h - 12);
    }
    for (let n = labelEvery, km = stepKm * n; km < kmY - 0.5; n += labelEvery, km = stepKm * n) {
      const y = box.y + box.h - km * pxPerKmY;
      const text = `${km}`;
      ctx.strokeText(text, box.x + 14, y);
      ctx.fillText(text, box.x + 14, y);
    }
    ctx.textAlign = "start";
    ctx.textBaseline = "alphabetic";
  }

  private drawScaleBar(box: {
    x: number;
    y: number;
    w: number;
    h: number;
  }): void {
    const ctx = this.ctx;
    const kmX = this.extentX / 1000;
    const pxPerKm = box.w / kmX;
    const stepKm = pickGridStep(kmX);
    const barKm = Math.max(stepKm, pickNiceKm(kmX * 0.22));
    const barLen = barKm * pxPerKm;
    const bx = box.x + 14;
    const by = box.y + box.h - 22;
    ctx.save();
    ctx.strokeStyle = "rgba(11, 16, 19, 0.85)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(bx + barLen, by);
    ctx.stroke();
    ctx.strokeStyle = INST.text;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(bx + barLen, by);
    ctx.moveTo(bx, by - 4);
    ctx.lineTo(bx, by + 4);
    ctx.moveTo(bx + barLen, by - 4);
    ctx.lineTo(bx + barLen, by + 4);
    ctx.stroke();
    ctx.fillStyle = INST.text;
    ctx.font = '11px "IBM Plex Mono", "Cascadia Mono", ui-monospace, monospace';
    ctx.fillText(`${barKm} km`, bx, by - 8);
    ctx.restore();
  }

  private drawHoverMark(box: {
    x: number;
    y: number;
    w: number;
    h: number;
  }): void {
    if (!this.hover) return;
    const { i, j } = this.hover;
    const cx = box.x + ((i + 0.5) / this.nx) * box.w;
    const cy = box.y + ((this.ny - 1 - j + 0.5) / this.ny) * box.h;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = "#2f7d86";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - 7, cy);
    ctx.lineTo(cx + 7, cy);
    ctx.moveTo(cx, cy - 7);
    ctx.lineTo(cx, cy + 7);
    ctx.stroke();
    ctx.restore();
  }

  private setTool(tool: "pan" | "probe" | "section"): void {
    this.tool = tool;
    for (const btn of this.root.querySelectorAll(".tool-btn")) {
      btn.classList.toggle("active", btn.getAttribute("data-tool") === tool);
    }
  }

  private clearInspect(): void {
    this.pin = null;
    this.secA = null;
    this.secB = null;
    this.series = [];
    this.seriesKey = "";
    this.columnEl?.classList.add("hidden");
    this.sectionStrip?.classList.add("hidden");
    this.inspectGen++;
    this.draw();
  }

  private placeToolPoint(cell: { i: number; j: number }): void {
    if (this.recordedOnly || this.tool === "pan") return;
    if (this.tool === "probe") {
      if (!this.pin || this.pin.i !== cell.i || this.pin.j !== cell.j) {
        this.series = [];
        this.seriesKey = "";
      }
      this.pin = { i: cell.i, j: cell.j };
      this.columnEl.classList.remove("hidden");
    } else if (!this.secA || this.secB) {
      this.secA = { i: cell.i, j: cell.j };
      this.secB = null;
      this.sectionStrip.classList.add("hidden");
    } else {
      this.secB = { i: cell.i, j: cell.j };
      this.sectionStrip.classList.remove("hidden");
    }
    this.inspectGen++;
    this.draw();
  }

  private cellPoint(
    box: { x: number; y: number; w: number; h: number },
    i: number,
    j: number,
  ): { x: number; y: number } {
    return {
      x: box.x + ((i + 0.5) / this.nx) * box.w,
      y: box.y + ((this.ny - 1 - j + 0.5) / this.ny) * box.h,
    };
  }

  private drawInspect(box: { x: number; y: number; w: number; h: number }): void {
    const ctx = this.ctx;
    ctx.save();
    if (this.nestBox && this.domain === "parent") {
      const b = this.nestBox;
      const x = box.x + Math.min(b.x0, b.x1) * box.w;
      const y = box.y + (1 - Math.max(b.y0, b.y1)) * box.h;
      const w = Math.abs(b.x1 - b.x0) * box.w;
      const h = Math.abs(b.y1 - b.y0) * box.h;
      ctx.strokeStyle = "#f4e2a8";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, w, h);
    }
    if (this.secA) {
      const a = this.cellPoint(box, this.secA.i, this.secA.j);
      ctx.lineCap = "round";
      if (this.secB) {
        const b = this.cellPoint(box, this.secB.i, this.secB.j);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = "rgba(6, 12, 22, 0.85)";
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.strokeStyle = "#f4f7fb";
        ctx.lineWidth = 2;
        ctx.stroke();
        this.drawInspectDot(b.x, b.y);
      }
      this.drawInspectDot(a.x, a.y);
    }
    if (this.pin) {
      const p = this.cellPoint(box, this.pin.i, this.pin.j);
      ctx.strokeStyle = "#071018";
      ctx.lineWidth = 4;
      ctx.strokeRect(p.x - 8, p.y - 8, 16, 16);
      ctx.strokeStyle = "#e8b84a";
      ctx.lineWidth = 2;
      ctx.strokeRect(p.x - 8, p.y - 8, 16, 16);
    }
    ctx.restore();
  }

  private drawInspectDot(x: number, y: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = "#f4f7fb";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#071018";
    ctx.stroke();
  }

  private renderColumnStats(sample: ColumnProbe): void {
    const ix = sample.indices;
    const n = (v: number, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : "—");
    const rows: [string, string][] = [
      ["E", `${sample.xKm.toFixed(1)} km`],
      ["N", `${sample.yKm.toFixed(1)} km`],
      ["CAPE", `${n(ix.sbcape)} J/kg`],
      ["CIN", `${n(ix.sbcin)} J/kg`],
      ["LCL", `${n(ix.sblcl)} m`],
      ["SCP", n(ix.scp, 2)],
      ["STP", n(ix.stp, 2)],
      ["EHI", n(ix.ehi, 2)],
      ["SHIP", n(ix.ship, 2)],
      ["Microburst", n(ix.mburst, 2)],
    ];
    this.columnStats.innerHTML = rows
      .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
      .join("");
  }

  private pushSeries(sample: ColumnProbe): void {
    const key = `${sample.i},${sample.j}`;
    if (key !== this.seriesKey) {
      this.series = [];
      this.seriesKey = key;
    }
    const last = this.series[this.series.length - 1];
    if (last && last.t === sample.t) {
      this.drawSparks();
      return;
    }
    this.series.push({
      t: sample.t,
      dbz: sample.dbz,
      w: sample.w,
      rain: sample.rain,
    });
    if (this.series.length > 60) this.series.shift();
    this.drawSparks();
  }

  private drawSparks(): void {
    const c = this.sparkCanvas;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(80, c.clientWidth || 280);
    const h = 84;
    c.width = Math.floor(w * dpr);
    c.height = Math.floor(h * dpr);
    c.style.height = `${h}px`;
    const x = c.getContext("2d");
    if (!x) return;
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, w, h);
    const rows: { label: string; color: string; pick: (s: { t: number; dbz: number; w: number; rain: number }) => number }[] = [
      { label: "dBZ", color: "#e27b12", pick: (s) => s.dbz },
      { label: "w", color: "#7eb6ff", pick: (s) => s.w },
      { label: "rain", color: "#3dbe7a", pick: (s) => s.rain },
    ];
    const rowH = h / rows.length;
    rows.forEach((row, ri) => {
      const vals = this.series.map(row.pick);
      const lo = Math.min(0, ...vals, 0);
      const hi = Math.max(1e-3, ...vals, 0);
      const y0 = ri * rowH;
      x.strokeStyle = row.color;
      x.lineWidth = 1.5;
      x.beginPath();
      vals.forEach((v, i) => {
        const px = vals.length < 2 ? 4 : (i / (vals.length - 1)) * (w - 36);
        const py = y0 + rowH - 4 - ((v - lo) / (hi - lo)) * (rowH - 8);
        if (i === 0) x.moveTo(px, py);
        else x.lineTo(px, py);
      });
      if (vals.length) x.stroke();
      x.fillStyle = "#8fa0b0";
      x.font = "10px ui-sans-serif, system-ui, sans-serif";
      x.fillText(row.label, w - 32, y0 + 12);
    });
  }

  private renderProbeCharts(sample: ColumnProbe): void {
    const nz = sample.nz;
    if (nz < 2) return;
    const step = Math.max(1, Math.ceil(nz / 32));
    const levels: CreatorLevel[] = [];
    for (let k = 0; k < nz; k += step) levels.push(this.creatorLevel(sample, k));
    if ((nz - 1) % step !== 0) levels.push(this.creatorLevel(sample, nz - 1));
    const usable = levels.filter((l) => Number.isFinite(l.p) && l.p > 1);
    if (usable.length < 2) return;
    let diagnostics;
    try {
      diagnostics = calcDiagnostics(usable, "N");
    } catch {
      return;
    }
    const css = readCreatorCss(this.root);
    drawSkewT(this.skewCanvas, usable, diagnostics, "SB", css, { markers: false });
    const maxKt = Math.max(20, ...usable.map((l) => l.s));
    const hR = Math.max(40, Math.ceil(maxKt / 20) * 20);
    drawHodograph(this.hodoCanvas, usable, diagnostics, hR, css, { markers: false });
  }

  private creatorLevel(sample: ColumnProbe, k: number): CreatorLevel {
    const o = k * 6;
    const lv = sample.levels;
    const wind = spdDirFromUv(lv[o + 4] || 0, lv[o + 5] || 0);
    const t = lv[o + 2];
    const td = Math.min(t, lv[o + 3]);
    // Probe winds are m/s; CreatorLevel u/v/s are knots for the hodograph.
    const kt = 1.943844;
    return {
      z: lv[o],
      p: lv[o + 1],
      T: t,
      Td: td,
      d: wind.dir,
      s: wind.spd * kt,
      u: (lv[o + 4] || 0) * kt,
      v: (lv[o + 5] || 0) * kt,
    };
  }

  private updateHover(clientX: number, clientY: number): void {
    const box = this.mapFrame();
    if (!box || this.nx < 1 || this.ny < 1) {
      this.hover = null;
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const sx = ((clientX - rect.left) / Math.max(1e-6, rect.width)) * this.canvas.width;
    const sy = ((clientY - rect.top) / Math.max(1e-6, rect.height)) * this.canvas.height;
    if (sx < box.x || sy < box.y || sx > box.x + box.w || sy > box.y + box.h) {
      this.hover = null;
      return;
    }
    const u = (sx - box.x) / box.w;
    const v = (sy - box.y) / box.h;
    const i = Math.min(this.nx - 1, Math.max(0, Math.floor(u * this.nx)));
    const j = Math.min(
      this.ny - 1,
      Math.max(0, Math.floor((1 - v) * this.ny)),
    );
    this.hover = { i, j };
  }

  private renderReadout(): void {
    if (!this.readoutEl) return;
    const rows: [string, string][] = [];
    if (!this.hover || !this.image) {
      rows.push(["cursor", "off the screen"]);
    } else {
      const { i, j } = this.hover;
      const xKm = ((i + 0.5) / this.nx) * (this.extentX / 1000);
      const yKm = ((j + 0.5) / this.ny) * (this.extentY / 1000);
      const meta = MAP_PRODUCTS[this.product];
      const o = (i + (this.ny - 1 - j) * this.nx) * 4;
      const r = this.image.data[o];
      const g = this.image.data[o + 1];
      const b = this.image.data[o + 2];
      const sample = approxValueFromRgb(meta, r, g, b);
      rows.push(["E", `${xKm.toFixed(1)} km`]);
      rows.push(["N", `${yKm.toFixed(1)} km`]);
      rows.push(["cell", `${i}, ${j}`]);
      rows.push([
        meta.title.split(" (")[0] ?? meta.title,
        sample ?? "—",
      ]);
    }
    this.readoutEl.innerHTML = rows
      .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
      .join("");
  }

  private snapshot(): void {
    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    const ctx = out.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = INST.bg;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(this.canvas, 0, 0);
    out.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      const now = new Date();
      const two = (n: number) => String(n).padStart(2, "0");
      a.href = URL.createObjectURL(blob);
      a.download = `stormforge-maps2d-${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }, "image/png");
  }

  dispose(): void {
    this.ro?.disconnect();
    this.ro = null;
    if (this.onDocPointerDown) {
      document.removeEventListener("pointerdown", this.onDocPointerDown);
      this.onDocPointerDown = null;
    }
    if (this.onKeyDown) {
      window.removeEventListener("keydown", this.onKeyDown);
      this.onKeyDown = null;
    }
    this.root.remove();
  }
}

/** Nice km spacing for grid / scale (1, 2, 5 × 10^n). */
function pickGridStep(domainKm: number): number {
  const target = domainKm / 8;
  const exp = Math.pow(10, Math.floor(Math.log10(Math.max(1e-3, target))));
  for (const m of [1, 2, 5, 10]) {
    if (m * exp >= target * 0.7) return m * exp;
  }
  return 10 * exp;
}

function pickNiceKm(raw: number): number {
  const exp = Math.pow(10, Math.floor(Math.log10(Math.max(1e-3, raw))));
  for (const m of [1, 2, 5, 10]) {
    if (m * exp >= raw * 0.85) return m * exp;
  }
  return 10 * exp;
}

/** Rough value under the cursor from the legend gradient (display only). */
function approxValueFromRgb(
  meta: MapProductMeta,
  r: number,
  g: number,
  b: number,
): string | null {
  // Near map background → no data / empty.
  if (r <= 18 && g <= 24 && b <= 36) return "no data";
  const scale = meta.scale;
  if (!scale) return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  const css = meta.legendCss;
  const stops = parseLegendStops(css);
  if (stops.length < 2) return null;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    const d =
      (s.r - r) * (s.r - r) + (s.g - g) * (s.g - g) + (s.b - b) * (s.b - b);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  const t = stops[best].t;
  const value = scale.min + t * (scale.max - scale.min);
  const units = meta.units;
  if (units === "dBZ" || units === "J/kg" || units === "%") {
    return `${Math.round(value)} ${units}`;
  }
  if (units === "m/s" || units === "kg/m²" || units === "mm/h") {
    return `${value.toFixed(1)} ${units}`;
  }
  if (units === "km") return `${value.toFixed(1)} ${units}`;
  if (units === "°C" || units === "K") return `${value.toFixed(1)} ${units}`;
  return `${value.toFixed(1)} ${units}`;
}

function hex2(n: number): string {
  return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0");
}

function parseLegendStops(
  css: string,
): { t: number; r: number; g: number; b: number }[] {
  const out: { t: number; r: number; g: number; b: number }[] = [];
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
