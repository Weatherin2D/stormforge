/**
 * Land and water map: one relief map that always shows everything on it, one
 * set of brushes, ready-made landscapes, and undo.
 */
import { BuildTools, type BuildTool } from "./BuildTools";
import { readRoads, readTowns } from "../town/specs";
import { drawEditorGrid } from "./editorGrid";
import { drawLandRelief, legendCss, type LandView } from "./landRelief";
import {
  COVER_LAKE,
  COVER_LAND,
  COVER_OCEAN,
  SURFACE_N,
  crestCap,
  fillSoutheastSea,
  normalizeNest,
  type NestRect,
} from "../sim/surface";
import { clearLand, drawLandscape, type LandFields, type LandscapeId } from "../sim/landShapes";
import {
  downloadTerrain,
  parseTerrainFile,
  type SurfaceExport,
} from "../sim/TerrainFile";

export type { SurfaceExport };

type Tool =
  | "raise" | "lower" | "smooth" | "level"
  | "sea" | "lake" | "land" | "temp"
  | "veg" | "soil"
  | BuildTool
  | "nest";

interface MapPoint {
  x: number;
  y: number;
}

/** What the slider under the brushes sets for a tool. */
interface Amount {
  label: string;
  min: number;
  max: number;
  step: number;
  show: (v: number) => string;
}

const CELLS = SURFACE_N * SURFACE_N;
const UNDO_STEPS = 40;
const FIELD_KEYS = ["terrain", "water", "kind", "waterTemp", "soil", "veg"] as const;

const percent = (v: number): string => `${Math.round(v * 100)}%`;
const SPEED: Amount = { label: "Speed", min: 50, max: 2000, step: 50, show: (v) => `${v} m a second` };
const WARMTH: Amount = { label: "Water temperature", min: 2, max: 32, step: 1, show: (v) => `${v} °C` };
const AMOUNTS: Partial<Record<Tool, Amount>> = {
  raise: SPEED,
  lower: SPEED,
  sea: WARMTH,
  lake: WARMTH,
  temp: WARMTH,
  veg: { label: "How dense", min: 0, max: 1, step: 0.05, show: (v) => (v === 0 ? "Clear the plants" : percent(v)) },
  soil: { label: "How wet", min: 0, max: 1, step: 0.05, show: (v) => (v === 0 ? "Dry" : percent(v)) },
};

const TOOL_HINTS: Record<Tool, string> = {
  raise: "Hold and drag to build hills. Hold Shift to lower instead.",
  lower: "Hold and drag to dig down. Hold Shift to raise instead.",
  smooth: "Drag over rough ground to soften it.",
  level: "Drag to bring ground to the height where you started.",
  sea: "Drag to paint ocean. It lies at height 0.",
  lake: "Drag to paint a lake. It lies level, at the lowest ground it covers.",
  land: "Drag over water to turn it back into land.",
  temp: "Drag over water to change its temperature.",
  veg: "Drag to plant grass, scrub or forest. 100% is dense forest.",
  soil: "Drag to set how wet the soil is. Wet soil makes the air above it moister and cooler.",
  town: "Click empty land to place a city. Click a city to open its menu, or drag it to move it.",
  road: "",
  nest: "Drag a box around the area that should get finer detail.",
};

const TOOL_GROUPS: { name: string; tools: [Tool, string][] }[] = [
  { name: "Height", tools: [["raise", "Raise"], ["lower", "Lower"], ["smooth", "Smooth"], ["level", "Level"]] },
  { name: "Water", tools: [["sea", "Ocean"], ["lake", "Lake"], ["temp", "Warmth"], ["land", "Remove"]] },
  { name: "Ground", tools: [["veg", "Plants"], ["soil", "Soil moisture"]] },
  { name: "Build", tools: [["town", "City or town"], ["road", "Road"]] },
];

const LANDSCAPES: [LandscapeId, string][] = [
  ["range", "Mountain range"],
  ["peak", "Lone mountain"],
  ["hills", "Hills"],
  ["valley", "Valley"],
  ["coast", "Coast"],
  ["island", "Island"],
  ["lakes", "Lakes"],
  ["forest", "Forest"],
];

const isBuild = (t: Tool): t is BuildTool => t === "town" || t === "road";
/** How far the map can be enlarged. */
const MOST_ZOOM = 60;

/** What undo goes back to. */
interface Moment {
  land: LandFields;
  build: ReturnType<BuildTools["copy"]>;
}

const VIEWS: [LandView, string][] = [
  ["land", "Land"],
  ["veg", "Plants"],
  ["soil", "Soil"],
  ["temp", "Sea warmth"],
];
const LEGENDS: Record<LandView, [string, string]> = {
  land: ["0 m", "3,400 m"],
  veg: ["Bare", "Forest"],
  soil: ["Dry", "Wet"],
  temp: ["2 °C", "32 °C"],
};

export class TerrainEditor {
  readonly root: HTMLElement;
  /** Southeast-sea checkbox on the fronts map follows this. */
  onMarine: ((on: boolean) => void) | null = null;
  /** The map went from empty to painted, or back. */
  onPainted: ((painted: boolean) => void) | null = null;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** The relief, kept so that moving the pointer does not redraw it. */
  private readonly relief = document.createElement("canvas");
  private reliefStale = true;
  private drawQueued = false;
  private readonly fields: LandFields = {
    terrain: new Float32Array(CELLS),
    water: new Float32Array(CELLS),
    kind: new Float32Array(CELLS),
    waterTemp: new Float32Array(CELLS),
    soil: new Float32Array(CELLS),
    veg: new Float32Array(CELLS),
  };
  private readonly amounts: Partial<Record<Tool, number>> = { raise: 1000, veg: 0.9, soil: 0.7 };
  private sstC = 22;
  /** Brush radius in editor cells. */
  private brush = 10;
  private tool: Tool = "raise";
  private view: LandView = "land";
  private nest: NestRect | null = null;
  private ceiling = 4800;
  private spanKm = 64;
  private painted = false;
  private fixed = false;
  private seed = 1;

  private readonly undoStack: Moment[] = [];
  private readonly redoStack: Moment[] = [];
  /** Cities and roads. */
  private readonly build: BuildTools;
  /** Enlarged so many times, with this place in the top left corner. */
  private zoom = 1;
  private corner: MapPoint = { x: 0, y: 1 };
  private pan: { x: number; y: number; corner: MapPoint } | null = null;

  private stroke: { at: MapPoint; to: MapPoint; ms: number; flip: boolean; level: number } | null = null;
  private lakeCells: Uint8Array | null = null;
  private nestDrag = false;
  private hover: MapPoint | null = null;

  private readonly amountInput: HTMLInputElement;
  private readonly brushInput: HTMLInputElement;
  private readonly refineInput: HTMLSelectElement;
  private readonly followInput: HTMLInputElement;

  constructor() {
    this.root = document.createElement("section");
    this.root.className = "terrain-editor";
    this.root.innerHTML = `
      <div class="terrain-map">
        <div class="land-bar">
          <div class="seg" id="sf-land-view" role="group" aria-label="What the map shows">
            ${VIEWS.map(([id, name]) => `<button type="button" data-view="${id}">${name}</button>`).join("")}
          </div>
          <div class="land-bar__actions">
            <button type="button" id="sf-land-out" title="Show more of the map" aria-label="Zoom out">−</button>
            <button type="button" id="sf-land-fit" title="Show the whole map">Whole map</button>
            <button type="button" id="sf-land-in" title="Enlarge the map. Or scroll on it, and drag with the right mouse button to move it" aria-label="Zoom in">+</button>
            <button type="button" id="sf-land-undo" title="Undo (Ctrl+Z)">Undo</button>
            <button type="button" id="sf-land-redo" title="Redo (Ctrl+Y)">Redo</button>
            <button type="button" id="sf-land-clear">Clear map</button>
          </div>
        </div>
        <canvas id="sf-terrain-canvas" aria-label="Land and water map, north up"></canvas>
        <div class="land-foot">
          <span id="sf-land-readout"></span>
          <span class="land-legend"><span id="sf-land-lo"></span><i id="sf-land-ramp"></i><span id="sf-land-hi"></span></span>
        </div>
      </div>
      <div class="surface-block">
        <section class="land-group">
          <h2>Start from a landscape</h2>
          <div class="land-grid" id="sf-surface-presets">
            ${LANDSCAPES.map(([id, name]) => `<button type="button" data-preset="${id}">${name}</button>`).join("")}
          </div>
          <p class="hint">Replaces the map. Press again for a different one.</p>
        </section>
        <section class="land-group" id="sf-surface-tools">
          <h2>Tools</h2>
          ${TOOL_GROUPS.map(
            (g) => `<div class="land-tools" role="group" aria-label="${g.name}"><span>${g.name}</span><div>${g.tools
              .map(([id, name]) => `<button type="button" data-tool="${id}">${name}</button>`)
              .join("")}</div></div>`,
          ).join("")}
          <p class="hint" id="sf-tool-hint"></p>
          <label class="slide" id="sf-amount-row">
            <span class="slide__name" id="sf-cover-label"></span>
            <span class="slide__val" id="sf-sst-val"></span>
            <input id="sf-sst" type="range" />
          </label>
          <div id="sf-build" hidden></div>
          <label class="slide" id="sf-brush-row">
            <span class="slide__name">Brush width</span>
            <span class="slide__val" id="sf-brush-val"></span>
            <input id="sf-brush" type="range" min="1.5" max="40" step="0.5" value="10" />
          </label>
        </section>
        <section class="land-group">
          <h2>Map file</h2>
          <div class="front-tools">
            <button type="button" id="sf-terrain-save" title="Save the land and water map to a .sft file">Save map</button>
            <label class="file-btn" title="Load a .sft map, or the map inside a .sfz save">
              Load map
              <input id="sf-terrain-load" type="file" accept=".sft,.sfz,.json" hidden />
            </label>
          </div>
          <p class="hint" id="sf-terrain-io-msg" hidden></p>
        </section>
        <details class="land-group" id="sf-nest-group">
          <summary>Finer detail in one area</summary>
          <div class="front-tools">
            <button type="button" data-tool="nest">Draw box</button>
            <button type="button" id="sf-nest-remove" disabled>Remove box</button>
          </div>
          <label class="surface-field">
            Detail
            <select id="sf-nest-refine">
              <option value="2" selected>2× finer</option>
              <option value="3">3× finer</option>
            </select>
          </label>
          <label class="check-inline" title="Keep the box on the storm as it moves">
            <input id="sf-nest-follow" type="checkbox" checked />
            Follow the storm
          </label>
        </details>
      </div>
    `;
    this.canvas = this.el<HTMLCanvasElement>("#sf-terrain-canvas");
    this.ctx = this.canvas.getContext("2d")!;
    this.amountInput = this.el<HTMLInputElement>("#sf-sst");
    this.brushInput = this.el<HTMLInputElement>("#sf-brush");
    this.refineInput = this.el<HTMLSelectElement>("#sf-nest-refine");
    this.followInput = this.el<HTMLInputElement>("#sf-nest-follow");
    this.fields.waterTemp.fill(this.sstC);
    this.build = new BuildTools({ remember: () => this.remember(), changed: () => this.changed(), draw: () => this.draw() });

    this.root.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn) return;
      if (btn.dataset.tool) this.setTool(btn.dataset.tool as Tool);
      else if (btn.dataset.view) this.setView(btn.dataset.view as LandView);
      else if (btn.dataset.preset) this.applyLandscape(btn.dataset.preset as LandscapeId);
    });
    this.el("#sf-land-undo").addEventListener("click", () => this.step(this.undoStack, this.redoStack));
    this.el("#sf-land-redo").addEventListener("click", () => this.step(this.redoStack, this.undoStack));
    this.el("#sf-land-clear").addEventListener("click", () => {
      this.remember();
      clearLand(this.fields, this.sstC);
      this.build.set([], []);
      this.changed();
    });
    this.amountInput.addEventListener("input", () => {
      this.setAmount(Number(this.amountInput.value));
      this.syncAmount();
    });
    this.brushInput.addEventListener("input", () => {
      this.brush = Math.max(1, Number(this.brushInput.value));
      this.syncBrush();
    });
    this.followInput.addEventListener("change", () => {
      if (this.nest) this.nest.follow = this.followInput.checked;
    });
    this.refineInput.addEventListener("change", () => {
      if (this.nest) this.nest.refinement = this.refinement();
    });
    this.el("#sf-nest-remove").addEventListener("click", () => {
      this.nest = null;
      if (this.tool === "nest") this.setTool("raise");
      this.syncNest();
      this.draw();
    });
    this.el("#sf-terrain-save").addEventListener("click", () => {
      downloadTerrain(this.exportSurface());
      this.setIoMessage("Map saved.", true);
    });
    const loadInput = this.el<HTMLInputElement>("#sf-terrain-load");
    loadInput.addEventListener("change", () => {
      const file = loadInput.files?.[0];
      if (!file) return;
      file
        .text()
        .then((text) => {
          const surface = parseTerrainFile(text);
          this.remember();
          this.importSurface(surface);
          this.setIoMessage(`Loaded ${file.name}.`, true);
        })
        .catch((err) => this.setIoMessage(err instanceof Error ? err.message : String(err), false))
        .finally(() => {
          loadInput.value = "";
        });
    });
    this.canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.onUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this.onUp(e));
    this.el("#sf-land-in").addEventListener("click", () => this.zoomBy(1.8));
    this.el("#sf-land-out").addEventListener("click", () => this.zoomBy(1 / 1.8));
    this.el("#sf-land-fit").addEventListener("click", () => this.zoomBy(0));
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      this.zoomBy(Math.exp(-Math.sign(e.deltaY) * Math.min(0.4, Math.abs(e.deltaY) * 0.0025)), (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    }, { passive: false });
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      this.build.move(null, this.wide());
      this.syncReadout();
      this.draw();
    });
    window.addEventListener("keydown", (e) => {
      if (this.root.offsetParent === null || document.querySelector("dialog[open]")) return;
      const t = e.target;
      // Text boxes have an undo of their own.
      if (t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && t.type !== "range" && t.type !== "checkbox")) return;
      if (!(e.ctrlKey || e.metaKey)) {
        const onButton = t instanceof HTMLButtonElement && e.key === "Enter";
        if (isBuild(this.tool) && !onButton && !(t instanceof HTMLSelectElement) && this.build.key(this.tool, e.key)) e.preventDefault();
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) this.step(this.undoStack, this.redoStack);
      else if (key === "y" || key === "z") this.step(this.redoStack, this.undoStack);
      else return;
      e.preventDefault();
    });
    this.setTool("raise");
    this.syncBrush();
    this.syncHistory();
    this.syncReadout();
  }

  private el<T extends HTMLElement = HTMLElement>(sel: string): T {
    return this.root.querySelector(sel) as T;
  }

  resize(): void {
    this.draw();
  }

  /** Real size of the map, so the brush and the slopes are in true sizes. */
  setExtent(eastKm: number, northKm: number): void {
    const km = Math.sqrt(Math.max(1, eastKm) * Math.max(1, northKm));
    this.build.setExtent(Math.max(1, eastKm) * 1000, Math.max(1, northKm) * 1000);
    if (km === this.spanKm) {
      if (this.build.any) this.draw();
      return;
    }
    this.spanKm = km;
    this.syncBrush();
    this.redrawLand();
  }

  setTerrainCeiling(zTop: number): void {
    this.ceiling = crestCap(zTop);
    const h = this.fields.terrain;
    for (let i = 0; i < CELLS; i++) if (h[i] > this.ceiling) h[i] = this.ceiling;
    this.redrawLand();
  }

  /** Paint the southeast ocean when the fronts checkbox is turned on. */
  paintSoutheast(): void {
    this.remember();
    const sea = new Float32Array(CELLS);
    fillSoutheastSea(sea);
    for (let i = 0; i < CELLS; i++) if (sea[i] > 0.5) this.flood(i, COVER_OCEAN, 0);
    this.changed();
  }

  /** Take the ocean away when that checkbox is turned off. Lakes stay. */
  clearOcean(): void {
    if (!this.hasOcean()) return;
    this.remember();
    for (let i = 0; i < CELLS; i++) if (this.fields.kind[i] >= 1.5) this.drain(i);
    this.changed();
  }

  hasOcean(): boolean {
    return this.fields.kind.some((k) => k >= 1.5);
  }

  /** Anything on the map besides plain flat land. */
  isPainted(): boolean {
    const f = this.fields;
    for (let i = 0; i < CELLS; i++) {
      if (f.terrain[i] > 1 || f.kind[i] >= 0.5 || f.soil[i] > 0.02 || f.veg[i] > 0.02) return true;
    }
    return false;
  }

  /** Whether the ground has to stay where it is while the storm moves. */
  isFixed(): boolean {
    return this.build.any || this.isPainted();
  }

  exportSurface(): SurfaceExport {
    const f = this.fields;
    const out: SurfaceExport = {};
    if (f.terrain.some((v) => v > 1)) out.terrain = Array.from(f.terrain);
    if (f.kind.some((v) => v >= 0.5)) {
      out.water = Array.from(f.water);
      out.kind = Array.from(f.kind);
      out.waterTemp = Array.from(f.waterTemp);
      out.sstC = this.sstC;
    }
    if (f.soil.some((v) => v > 0.02)) out.soil = Array.from(f.soil);
    if (f.veg.some((v) => v > 0.02)) out.veg = Array.from(f.veg);
    if (this.nest) out.nest = { ...this.nest };
    const { towns, roads } = this.build.copy();
    if (towns.length) out.towns = towns;
    if (roads.length) out.roads = roads;
    return out;
  }

  /**
   * Replace painted maps from a .sft / extracted .sfz surface.
   * Pass syncMarine: false when a full setup restore will set the fronts checkbox.
   */
  importSurface(data: SurfaceExport, opts?: { syncMarine?: boolean }): void {
    const f = this.fields;
    this.sstC = typeof data.sstC === "number" && Number.isFinite(data.sstC) ? data.sstC : 22;
    clearLand(f, this.sstC);
    copyField(f.terrain, data.terrain);
    copyField(f.water, data.water);
    copyField(f.kind, data.kind);
    copyField(f.waterTemp, data.waterTemp);
    copyField(f.soil, data.soil);
    copyField(f.veg, data.veg);
    this.build.set(readTowns(data.towns), readRoads(data.roads));
    for (let i = 0; i < CELLS; i++) {
      // Maps from before there were lakes have only a water share, which meant ocean.
      if (!data.kind && f.water[i] > 0.5) f.kind[i] = COVER_OCEAN;
      f.water[i] = f.kind[i] >= 0.5 ? 1 : 0;
      f.terrain[i] = f.kind[i] >= 1.5 ? 0 : Math.min(this.ceiling, Math.max(0, f.terrain[i]));
    }
    this.nest = data.nest
      ? normalizeNest({
          ...data.nest,
          refinement: data.nest.refinement >= 3 ? 3 : 2,
          follow: data.nest.follow !== false,
        })
      : null;
    this.refineInput.value = String(this.nest?.refinement ?? 2);
    this.followInput.checked = this.nest?.follow !== false;
    this.syncNest();
    this.syncAmount();
    this.changed(opts?.syncMarine !== false);
  }

  // Tools -------------------------------------------------------------------

  private setTool(tool: Tool): void {
    if (isBuild(this.tool) && tool !== this.tool) this.build.leave();
    this.tool = tool;
    this.stroke = null;
    this.nestDrag = false;
    for (const b of this.root.querySelectorAll<HTMLButtonElement>("button[data-tool]")) {
      b.classList.toggle("active", b.dataset.tool === tool);
      b.setAttribute("aria-pressed", String(b.dataset.tool === tool));
    }
    const hint = this.el("#sf-tool-hint");
    hint.textContent = TOOL_HINTS[tool];
    hint.hidden = !TOOL_HINTS[tool];
    const options = this.el("#sf-build");
    options.hidden = !isBuild(tool);
    options.replaceChildren(...(tool === "town" ? [this.build.townPanel] : tool === "road" ? [this.build.panel] : []));
    this.el("#sf-brush-row").hidden = isBuild(tool) || tool === "nest";
    // Show what the brush changes where the landscape alone would hide it.
    this.setView(tool === "temp" ? "temp" : tool === "soil" ? "soil" : "land");
    this.syncAmount();
  }

  private setView(view: LandView): void {
    this.view = view;
    for (const b of this.root.querySelectorAll<HTMLButtonElement>("button[data-view]")) {
      b.classList.toggle("active", b.dataset.view === view);
      b.setAttribute("aria-pressed", String(b.dataset.view === view));
    }
    this.el("#sf-land-lo").textContent = LEGENDS[view][0];
    this.el("#sf-land-hi").textContent = LEGENDS[view][1];
    this.el("#sf-land-ramp").style.background = legendCss(view);
    this.redrawLand();
  }

  private amount(): number {
    if (AMOUNTS[this.tool] === WARMTH) return this.sstC;
    return this.amounts[this.tool === "lower" ? "raise" : this.tool] ?? 0;
  }

  private setAmount(v: number): void {
    if (AMOUNTS[this.tool] === WARMTH) this.sstC = v;
    else this.amounts[this.tool === "lower" ? "raise" : this.tool] = v;
  }

  private syncAmount(): void {
    const a = AMOUNTS[this.tool];
    this.el("#sf-amount-row").hidden = !a;
    if (!a) return;
    const input = this.amountInput;
    input.min = String(a.min);
    input.max = String(a.max);
    input.step = String(a.step);
    input.value = String(this.amount());
    this.el("#sf-cover-label").textContent = a.label;
    this.el("#sf-sst-val").textContent = a.show(this.amount());
  }

  private syncBrush(): void {
    const km = (2 * this.brush * this.spanKm) / SURFACE_N;
    this.el("#sf-brush-val").textContent = `${km < 10 ? km.toFixed(1) : Math.round(km).toLocaleString("en")} km`;
  }

  private syncNest(): void {
    this.el<HTMLButtonElement>("#sf-nest-remove").disabled = !this.nest;
  }

  private refinement(): number {
    return Number(this.refineInput.value) >= 3 ? 3 : 2;
  }

  // Undo --------------------------------------------------------------------

  private copyFields(): LandFields {
    const out = {} as LandFields;
    for (const k of FIELD_KEYS) out[k] = this.fields[k].slice();
    return out;
  }

  /** Call before a change, so it can be undone. */
  private remember(): void {
    this.undoStack.push({ land: this.copyFields(), build: this.build.copy() });
    if (this.undoStack.length > UNDO_STEPS) this.undoStack.shift();
    this.redoStack.length = 0;
    this.syncHistory();
  }

  private step(from: Moment[], to: Moment[]): void {
    if (this.stroke) return;
    const f = from.pop();
    if (!f) return;
    to.push({ land: this.copyFields(), build: this.build.copy() });
    for (const k of FIELD_KEYS) this.fields[k].set(f.land[k]);
    this.build.set(f.build.towns, f.build.roads);
    this.syncHistory();
    this.changed();
  }

  private syncHistory(): void {
    this.el<HTMLButtonElement>("#sf-land-undo").disabled = !this.undoStack.length;
    this.el<HTMLButtonElement>("#sf-land-redo").disabled = !this.redoStack.length;
  }

  /** After a finished change: redraw, and tell the rest of the setup screen. */
  private changed(syncMarine = true): void {
    if (syncMarine) this.onMarine?.(this.hasOcean());
    this.painted = this.isPainted();
    const painted = this.isFixed();
    if (painted !== this.fixed) {
      this.fixed = painted;
      this.onPainted?.(painted);
    }
    this.syncReadout();
    this.redrawLand();
  }

  private applyLandscape(id: LandscapeId): void {
    this.remember();
    drawLandscape(id, this.fields, {
      seed: this.seed++,
      ceiling: this.ceiling,
      cellM: (this.spanKm * 1000) / (SURFACE_N - 1),
      waterC: this.sstC,
    });
    this.setView("land");
    this.changed();
  }

  // Painting ----------------------------------------------------------------

  private flood(s: number, kind: number, height: number): void {
    const f = this.fields;
    f.kind[s] = kind;
    f.water[s] = 1;
    f.waterTemp[s] = this.sstC;
    f.soil[s] = 0;
    f.veg[s] = 0;
    f.terrain[s] = height;
  }

  private drain(s: number): void {
    this.fields.kind[s] = COVER_LAND;
    this.fields.water[s] = 0;
  }

  private norm(e: PointerEvent): MapPoint {
    const r = this.canvas.getBoundingClientRect();
    const clip = (v: number) => Math.min(1, Math.max(0, v));
    return {
      x: clip(this.corner.x + (e.clientX - r.left) / Math.max(1, r.width) / this.zoom),
      y: clip(this.corner.y - (e.clientY - r.top) / Math.max(1, r.height) / this.zoom),
    };
  }

  /** Width the whole map would have at this enlargement, pixels. */
  private wide(): number {
    return Math.max(1, this.canvas.clientWidth) * this.zoom;
  }

  /** Enlarges round a place of the picture, in shares of it from its top left; 0 shows the whole map. */
  private zoomBy(by: number, u = 0.5, v = 0.5): void {
    const z = Math.min(MOST_ZOOM, Math.max(1, this.zoom * by));
    this.moveTo({ x: this.corner.x + u / this.zoom - u / z, y: this.corner.y - v / this.zoom + v / z }, z);
  }

  private moveTo(corner: MapPoint, zoom = this.zoom): void {
    this.zoom = zoom;
    const part = 1 / zoom;
    this.corner = { x: Math.min(1 - part, Math.max(0, corner.x)), y: Math.min(1, Math.max(part, corner.y)) };
    this.draw();
  }

  private cellAt(p: MapPoint): number {
    return Math.round(p.x * (SURFACE_N - 1)) + SURFACE_N * Math.round(p.y * (SURFACE_N - 1));
  }

  private onDown(e: PointerEvent): void {
    if (this.stroke || this.pan) return;
    this.canvas.setPointerCapture(e.pointerId);
    if (e.button !== 0) {
      this.pan = { x: e.clientX, y: e.clientY, corner: { ...this.corner } };
      return;
    }
    const p = this.norm(e);
    this.hover = p;
    if (isBuild(this.tool)) {
      this.build.move(p, this.wide());
      this.build.down(this.tool, p, this.wide());
      return;
    }
    if (this.tool === "nest") {
      this.nestDrag = true;
      this.nest = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, refinement: this.refinement(), follow: this.followInput.checked };
      this.draw();
      return;
    }
    this.remember();
    this.lakeCells = this.tool === "lake" ? new Uint8Array(CELLS) : null;
    this.stroke = {
      at: p,
      to: p,
      ms: performance.now(),
      flip: e.shiftKey,
      level: this.tool === "lake" ? Infinity : this.fields.terrain[this.cellAt(p)],
    };
    // The first touch already marks the map, so a single click is enough.
    this.stamp(p, 0.1);
    this.runStroke();
  }

  private onMove(e: PointerEvent): void {
    if (this.pan) {
      const w = this.wide();
      this.moveTo({ x: this.pan.corner.x - (e.clientX - this.pan.x) / w, y: this.pan.corner.y + (e.clientY - this.pan.y) / w });
      return;
    }
    const p = this.norm(e);
    this.hover = p;
    if (isBuild(this.tool)) this.build.move(p, this.wide());
    if (this.stroke) this.stroke.to = p;
    if (this.nestDrag && this.nest) {
      this.nest.x1 = p.x;
      this.nest.y1 = p.y;
    }
    this.syncReadout();
    this.draw();
  }

  private onUp(e: PointerEvent): void {
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (this.pan) {
      this.pan = null;
      return;
    }
    if (isBuild(this.tool)) this.build.up();
    if (this.stroke) {
      this.advanceStroke();
      this.stroke = null;
      this.lakeCells = null;
      this.changed();
    }
    if (this.nestDrag && this.nest) {
      this.nestDrag = false;
      this.nest = normalizeNest(this.nest);
      this.syncNest();
      this.draw();
    }
  }

  /** The brush works by time, not by mouse events: holding still keeps building. */
  private runStroke(): void {
    if (!this.stroke) return;
    this.advanceStroke();
    this.syncReadout();
    this.redrawLand();
    requestAnimationFrame(() => this.runStroke());
  }

  private advanceStroke(): void {
    const st = this.stroke;
    if (!st) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - st.ms) / 1000);
    st.ms = now;
    const far = Math.hypot(st.to.x - st.at.x, st.to.y - st.at.y) * (SURFACE_N - 1);
    // Close enough together that a quick drag leaves no gaps.
    const steps = Math.max(1, Math.ceil(far / Math.max(0.5, this.brush * 0.3)));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      this.stamp({ x: st.at.x + (st.to.x - st.at.x) * t, y: st.at.y + (st.to.y - st.at.y) * t }, dt / steps);
    }
    st.at = st.to;
  }

  private stamp(p: MapPoint, dt: number): void {
    const st = this.stroke;
    if (!st) return;
    const n = SURFACE_N;
    const f = this.fields;
    const R = this.brush;
    const cx = p.x * (n - 1);
    const cy = p.y * (n - 1);
    const i0 = Math.max(0, Math.floor(cx - R));
    const i1 = Math.min(n - 1, Math.ceil(cx + R));
    const j0 = Math.max(0, Math.floor(cy - R));
    const j1 = Math.min(n - 1, Math.ceil(cy + R));
    const v = this.amount();
    const up = (this.tool === "raise") !== st.flip;
    const pull = 1 - Math.exp(-dt * 7);
    const before = this.tool === "smooth" ? f.terrain.slice() : null;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const d = Math.hypot(i - cx, j - cy);
        if (d > R) continue;
        const s = i + n * j;
        const wet = f.kind[s] >= 0.5;
        const soft = 0.5 + 0.5 * Math.cos((Math.PI * d) / R);
        switch (this.tool) {
          case "raise":
          case "lower":
            if (up) {
              // Ground raised out of the water becomes an island.
              if (wet && soft < 0.3) break;
              if (wet) this.drain(s);
              f.terrain[s] = Math.min(this.ceiling, f.terrain[s] + v * dt * soft);
            } else if (!wet) f.terrain[s] = Math.max(0, f.terrain[s] - v * dt * soft);
            break;
          case "smooth": {
            if (wet) break;
            let sum = 0;
            let count = 0;
            for (let b = Math.max(0, j - 1); b <= Math.min(n - 1, j + 1); b++) {
              for (let a = Math.max(0, i - 1); a <= Math.min(n - 1, i + 1); a++) {
                sum += before![a + n * b];
                count++;
              }
            }
            f.terrain[s] += (sum / count - f.terrain[s]) * Math.min(1, pull * 4) * soft;
            break;
          }
          case "level":
            if (!wet) f.terrain[s] += (st.level - f.terrain[s]) * pull * soft;
            break;
          case "sea":
            this.flood(s, COVER_OCEAN, 0);
            break;
          case "lake":
            st.level = Math.min(st.level, f.terrain[s]);
            this.lakeCells![s] = 1;
            this.flood(s, COVER_LAKE, f.terrain[s]);
            break;
          case "land":
            if (wet) this.drain(s);
            break;
          case "temp":
            if (wet) f.waterTemp[s] = this.sstC;
            break;
          case "veg":
          case "soil": {
            if (wet) break;
            const a = this.tool === "veg" ? f.veg : f.soil;
            // Full strength in the middle, blending in at the rim.
            a[s] += (v - a[s]) * Math.min(1, soft * 2.5) * Math.min(1, pull * 6);
            if (v === 0 && a[s] < 0.03) a[s] = 0;
            break;
          }
        }
      }
    }
    // Water finds its level: the whole lake drops to the lowest ground it reaches.
    if (this.lakeCells) for (let s = 0; s < CELLS; s++) if (this.lakeCells[s]) f.terrain[s] = st.level;
  }

  // Drawing -----------------------------------------------------------------

  private setIoMessage(text: string, ok: boolean): void {
    const el = this.el("#sf-terrain-io-msg");
    el.hidden = !text;
    el.textContent = text;
    el.style.color = ok ? "var(--ok)" : "var(--danger)";
  }

  private syncReadout(): void {
    const el = this.el("#sf-land-readout");
    const f = this.fields;
    if (!this.hover) {
      let top = 0;
      let wet = 0;
      for (let i = 0; i < CELLS; i++) {
        if (f.terrain[i] > top) top = f.terrain[i];
        if (f.kind[i] >= 0.5) wet++;
      }
      el.textContent = this.painted
        ? `Highest point ${Math.round(top).toLocaleString("en")} m, ${Math.round((100 * wet) / CELLS)}% water`
        : "Flat land. Pick a landscape or start painting.";
      return;
    }
    const s = this.cellAt(this.hover);
    const height = `${Math.round(f.terrain[s]).toLocaleString("en")} m`;
    el.textContent =
      f.kind[s] >= 0.5
        ? `${f.kind[s] >= 1.5 ? "Ocean" : `Lake at ${height}`}, ${Math.round(f.waterTemp[s])} °C`
        : `Height ${height}, plants ${percent(f.veg[s])}, soil moisture ${percent(f.soil[s])}`;
  }

  private redrawLand(): void {
    this.reliefStale = true;
    this.draw();
  }

  /** Draws at the next frame, however often it is asked for. */
  private draw(): void {
    if (this.drawQueued) return;
    this.drawQueued = true;
    requestAnimationFrame(() => {
      this.drawQueued = false;
      this.paint();
    });
  }

  private paint(): void {
    const room = this.canvas.parentElement?.clientWidth ?? 0;
    // Hidden tab: nothing to measure yet.
    if (room < 2) return;
    const css = Math.round(Math.min(room, Math.max(320, window.innerHeight - 190)));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(css * dpr);
    if (this.canvas.width !== w || this.canvas.height !== w) {
      this.canvas.style.width = this.canvas.style.height = `${css}px`;
      this.canvas.width = this.canvas.height = w;
      this.relief.width = this.relief.height = w;
      this.reliefStale = true;
    }
    if (this.reliefStale) {
      this.reliefStale = false;
      drawLandRelief(this.relief.getContext("2d")!, w, w, this.fields, this.view, this.spanKm * 1000);
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const wide = css * this.zoom;
    const left = -this.corner.x * wide;
    const top = -(1 - this.corner.y) * wide;
    ctx.drawImage(this.relief, left * dpr, top * dpr, w * this.zoom, w * this.zoom);
    ctx.setTransform(dpr, 0, 0, dpr, left * dpr, top * dpr);
    drawEditorGrid(ctx, wide, wide);
    this.build.paint(ctx, wide, isBuild(this.tool) ? this.tool : null);
    this.paintNest(wide);
    this.paintBrush(wide);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.paintCompass(css);
  }

  private paintNest(w: number): void {
    if (!this.nest) return;
    const x0 = Math.min(this.nest.x0, this.nest.x1) * w;
    const x1 = Math.max(this.nest.x0, this.nest.x1) * w;
    const top = (1 - Math.max(this.nest.y0, this.nest.y1)) * w;
    const bottom = (1 - Math.min(this.nest.y0, this.nest.y1)) * w;
    this.ctx.strokeStyle = "#fff2c4";
    this.ctx.lineWidth = 2;
    this.ctx.strokeRect(x0, top, Math.max(2, x1 - x0), Math.max(2, bottom - top));
  }

  private paintBrush(w: number): void {
    if (!this.hover || this.tool === "nest" || isBuild(this.tool)) return;
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.arc(this.hover.x * w, (1 - this.hover.y) * w, Math.max(3, (this.brush / (SURFACE_N - 1)) * w), 0, Math.PI * 2);
    // Two tones, so the ring shows on snow and on deep water alike.
    ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  private paintCompass(w: number): void {
    const ctx = this.ctx;
    ctx.font = "600 12px Hanken Grotesk, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
    ctx.fillStyle = "#ffffff";
    for (const [t, x, y] of [["N", w / 2, 13], ["S", w / 2, w - 12], ["W", 13, w / 2], ["E", w - 13, w / 2]] as const) {
      ctx.strokeText(t, x, y);
      ctx.fillText(t, x, y);
    }
  }
}

function copyField(dst: Float32Array, src: number[] | undefined): void {
  if (!src || src.length !== dst.length) return;
  for (let i = 0; i < dst.length; i++) {
    const v = Number(src[i]);
    dst[i] = Number.isFinite(v) ? v : 0;
  }
}
