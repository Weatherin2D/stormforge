import { drawEditorGrid } from "./editorGrid";
import {
  DrawnFront,
  FRONT_COLORS,
  FRONT_LABELS,
  FrontKind,
  MapPoint,
  PressureCenter,
  SynopticSetup,
  cloneSynoptic,
  defaultSynoptic,
  startSynoptic,
  generateSynopticSystems,
  PatternSampler,
} from "../sim/synoptic";
import { FORCE_MAX, FORCE_MIN, forceOf } from "../sim/fronts";
import { drawFronts } from "../render/map2d/overlays";
type Tool = "select" | FrontKind | "low" | "high";

const KIND_LABEL = FRONT_LABELS;
const KIND_COLOR = FRONT_COLORS;

export interface SynopticEditorOptions {
  /** Compact layout for the in-simulation panel. */
  compact?: boolean;
  /** Nested under sounding (setup or drawer) — not a standalone column card. */
  embedded?: boolean;
  /** Pattern to show when the editor opens. */
  setup?: SynopticSetup;
}

/**
 * Setup map where fronts are drawn and toggled, and surface
 * highs and lows are placed. North is up.
 */
export class SynopticEditor {
  readonly root: HTMLElement;
  /** Fired whenever the pattern changes, so the host can apply it. */
  onChange: ((setup: SynopticSetup) => void) | null = null;
  /** Latitude of the run, which decides the way lows turn. */
  latitude: (() => number) | null = null;
  /** Southeast-sea checkbox. The land map paints or clears the ocean. */
  onMarine: ((on: boolean) => void) | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private listEl: HTMLElement;
  private strengthRow: HTMLElement;
  private strengthVal: HTMLElement;
  private strengthInput: HTMLInputElement;
  private deleteBtn: HTMLButtonElement;
  private marineInput: HTMLInputElement;
  private synopticToggle: HTMLInputElement;
  private jetstreamToggle: HTMLInputElement;
  private jetstreamRow: HTMLElement;
  private jetstreamSlider: HTMLInputElement;
  private jetstreamVal: HTMLElement;
  private moveToggle: HTMLInputElement;
  private moveRow: HTMLElement;
  private moveSpeed: HTMLInputElement;
  private moveSpeedVal: HTMLElement;
  private setup: SynopticSetup = startSynoptic();
  private tool: Tool = "cold";
  private selectedId: string | null = null;
  private draft: MapPoint[] | null = null;
  private dragging: { id: string; dx: number; dy: number } | null = null;
  private seq = 10;
  private ro: ResizeObserver | null = null;
  /** Small picture of the air at the ground, drawn large under the fronts. */
  private tint: HTMLCanvasElement | null = null;
  /** When false, fronts are plain colored strokes (no triangles / scallops). */
  private showSymbols = true;

  constructor(opts: SynopticEditorOptions = {}) {
    const compact = opts.compact === true;
    const embedded = opts.embedded === true;
    this.root = document.createElement("aside");
    this.root.className = [
      "setup-fronts",
      compact ? "synoptic-compact" : "",
      embedded || compact ? "fronts-embedded" : "setup-card",
    ]
      .filter(Boolean)
      .join(" ");
    this.root.tabIndex = 0;
    this.root.innerHTML = `
      ${compact || embedded ? "" : "<h2>Fronts</h2>"}
      ${
        compact
          ? ""
          : `<p class="hint fronts-desc">
        Draw a front where it should sit. Its symbols point the way it moves, to the
        right of your stroke. Blue shade is cold air at the ground, brown is dry air.
        Warm air climbs over the cold air, and the running weather bends and weakens the front.
        The slider beside each front in the list sets how strong it is.
      </p>`
      }
      <div class="front-tools" id="sf-front-tools">
        <button type="button" data-tool="select">Select</button>
        <button type="button" data-tool="cold" class="active">Cold</button>
        <button type="button" data-tool="warm">Warm</button>
        <button type="button" data-tool="stationary">Stationary</button>
        <button type="button" data-tool="occluded">Occluded</button>
        <button type="button" data-tool="dryline">Dryline</button>
        <button type="button" data-tool="outflow">Outflow</button>
        <button type="button" data-tool="low">Low</button>
        <button type="button" data-tool="high">High</button>
      </div>
        <div class="front-map"><canvas id="sf-front-canvas"></canvas></div>
        <label class="front-marine">
          <input id="sf-front-symbols" type="checkbox" checked />
          Triangles and half-circles on fronts
        </label>
        <label class="front-marine">
          <input id="sf-front-marine" type="checkbox" checked />
          Southeast sea
        </label>
        <label class="front-marine">
          <input id="sf-synoptic-toggle" type="checkbox" />
          Use these highs, lows, and fronts
        </label>
        <label class="front-marine">
          <input id="sf-jetstream-toggle" type="checkbox" />
          Jet stream
        </label>
        <div class="front-strength" id="sf-jetstream-row" style="display:none;">
          Jetstream south extent
          <input id="sf-jetstream-south" type="range" min="0" max="1" step="0.01" value="0.5" />
          <span id="sf-jetstream-val">50%</span>
        </div>
        <label class="front-marine">
          <input id="sf-move-toggle" type="checkbox" checked />
          Let fronts, highs and lows move
        </label>
        <div class="front-strength" id="sf-move-row">
          Cold front speed (km/h)
          <input id="sf-move-speed" type="range" min="0" max="160" step="5" value="35" />
          <span id="sf-move-speed-val">35</span>
        </div>
        <div class="front-list" id="sf-front-list"></div>
        <label class="front-strength" id="sf-front-strength">
          Strength
          <input id="sf-front-hpa" type="range" min="2" max="12" step="1" value="6" />
          <span id="sf-front-hpa-val">6 hPa</span>
        </label>
       <div class="panel-actions">
         <button type="button" id="sf-front-delete" disabled>Delete</button>
         <button type="button" id="sf-front-reset">Reset pattern</button>
         <button type="button" id="sf-gen-systems">Generate systems</button>
       </div>
    `;

    this.canvas = this.root.querySelector("#sf-front-canvas") as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d")!;
    this.listEl = this.root.querySelector("#sf-front-list") as HTMLElement;
    this.strengthRow = this.root.querySelector("#sf-front-strength") as HTMLElement;
    this.strengthVal = this.root.querySelector("#sf-front-hpa-val") as HTMLElement;
    this.strengthInput = this.root.querySelector("#sf-front-hpa") as HTMLInputElement;
    this.deleteBtn = this.root.querySelector("#sf-front-delete") as HTMLButtonElement;
    this.marineInput = this.root.querySelector("#sf-front-marine") as HTMLInputElement;
    const symbolsInput = this.root.querySelector(
      "#sf-front-symbols",
    ) as HTMLInputElement | null;
    symbolsInput?.addEventListener("change", () => {
      this.showSymbols = symbolsInput.checked;
      this.draw();
    });
    this.synopticToggle = this.root.querySelector("#sf-synoptic-toggle") as HTMLInputElement;
    this.jetstreamToggle = this.root.querySelector("#sf-jetstream-toggle") as HTMLInputElement;
    this.jetstreamRow = this.root.querySelector("#sf-jetstream-row") as HTMLElement;
    this.jetstreamSlider = this.root.querySelector("#sf-jetstream-south") as HTMLInputElement;
    this.jetstreamVal = this.root.querySelector("#sf-jetstream-val") as HTMLElement;
    this.moveToggle = this.root.querySelector("#sf-move-toggle") as HTMLInputElement;
    this.moveRow = this.root.querySelector("#sf-move-row") as HTMLElement;
    this.moveSpeed = this.root.querySelector("#sf-move-speed") as HTMLInputElement;
    this.moveSpeedVal = this.root.querySelector("#sf-move-speed-val") as HTMLElement;

    this.root.querySelector("#sf-front-tools")!.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest(
        "button[data-tool]",
      ) as HTMLButtonElement | null;
      if (!btn) return;
      this.tool = btn.dataset.tool as Tool;
      this.draft = null;
      for (const b of this.root.querySelectorAll(".front-tools button")) {
        b.classList.toggle("active", b === btn);
      }
      this.canvas.classList.toggle("drawing", this.tool !== "select");
    });

    this.marineInput.addEventListener("change", () => {
      this.setup.marine = this.marineInput.checked;
      this.onMarine?.(this.marineInput.checked);
      this.draw();
      this.notify();
    });
    this.synopticToggle.addEventListener("change", () => {
      this.setup.enabled = this.synopticToggle.checked;
      this.draw();
      this.notify();
    });
    this.jetstreamToggle.addEventListener("change", () => {
      this.setup.jetstream = this.jetstreamToggle.checked;
      if (this.jetstreamRow) {
        this.jetstreamRow.style.display = this.jetstreamToggle.checked ? "grid" : "none";
      }
      this.draw();
      this.notify();
    });
    this.moveToggle.addEventListener("change", () => {
      this.setup.move = this.moveToggle.checked;
      if (this.moveRow) this.moveRow.style.display = this.moveToggle.checked ? "grid" : "none";
      this.draw();
      this.notify();
    });
    this.moveSpeed.addEventListener("input", () => {
      const v = Number(this.moveSpeed.value);
      this.setup.moveSpeed = v;
      if (this.moveSpeedVal) this.moveSpeedVal.textContent = String(Math.round(v));
      this.draw();
      this.notify();
    });

    this.strengthInput.addEventListener("input", () => {
      const center = this.selectedCenter();
      if (!center) return;
      center.hPa = Number(this.strengthInput.value);
      this.strengthVal.textContent = `${center.hPa} hPa`;
      this.renderList();
      this.draw();
      this.notify();
    });

    this.deleteBtn.addEventListener("click", () => this.deleteSelected());
    this.root.querySelector("#sf-front-reset")!.addEventListener("click", () => {
      this.setup = { ...defaultSynoptic(), enabled: this.setup.enabled };
      this.selectedId = null;
      this.draft = null;
      this.marineInput.checked = true;
      if (this.synopticToggle) this.synopticToggle.checked = this.setup.enabled === true;
      if (this.jetstreamToggle) {
        this.jetstreamToggle.checked = this.setup.jetstream === true;
        if (this.jetstreamRow) this.jetstreamRow.style.display = this.jetstreamToggle.checked ? "grid" : "none";
      }
      if (this.jetstreamSlider) {
        this.jetstreamSlider.value = String(this.setup.jetstreamSouth ?? 0.5);
        if (this.jetstreamVal) this.jetstreamVal.textContent = Math.round((this.setup.jetstreamSouth ?? 0.5) * 100) + "%";
      }
      if (this.moveToggle) {
        this.moveToggle.checked = this.setup.move !== false;
        if (this.moveRow) this.moveRow.style.display = this.moveToggle.checked ? "grid" : "none";
      }
      if (this.moveSpeed) {
        this.moveSpeed.value = String(this.setup.moveSpeed ?? 35);
        if (this.moveSpeedVal) this.moveSpeedVal.textContent = String(Math.round(this.setup.moveSpeed ?? 35));
      }
      this.syncSelectionUi();
      this.renderList();
      this.draw();
      this.notify();
    });
    this.root.querySelector("#sf-gen-systems")!.addEventListener("click", () => {
      this.setup = generateSynopticSystems({ latitudeDeg: this.latitude?.() ?? this.setup.latitudeDeg });
      this.selectedId = null;
      this.draft = null;
      if (this.marineInput) this.marineInput.checked = this.setup.marine !== false;
      if (this.synopticToggle) this.synopticToggle.checked = this.setup.enabled === true;
      if (this.jetstreamToggle) {
        this.jetstreamToggle.checked = this.setup.jetstream === true;
        if (this.jetstreamRow) this.jetstreamRow.style.display = this.jetstreamToggle.checked ? "grid" : "none";
      }
      if (this.jetstreamSlider) {
        this.jetstreamSlider.value = String(this.setup.jetstreamSouth ?? 0.5);
        if (this.jetstreamVal) this.jetstreamVal.textContent = Math.round((this.setup.jetstreamSouth ?? 0.5) * 100) + "%";
      }
      if (this.moveToggle) {
        this.moveToggle.checked = this.setup.move !== false;
        if (this.moveRow) this.moveRow.style.display = this.moveToggle.checked ? "grid" : "none";
      }
      if (this.moveSpeed) {
        this.moveSpeed.value = String(this.setup.moveSpeed ?? 35);
        if (this.moveSpeedVal) this.moveSpeedVal.textContent = String(Math.round(this.setup.moveSpeed ?? 35));
      }
      this.syncSelectionUi();
      this.renderList();
      this.draw();
      this.notify();
    });

    this.listEl.addEventListener("click", (e) => {
      const row = (e.target as HTMLElement).closest(
        "[data-id]",
      ) as HTMLElement | null;
      if (!row) return;
      const id = row.dataset.id!;
      if ((e.target as HTMLElement).matches("input[type=checkbox]")) {
        const on = (e.target as HTMLInputElement).checked;
        const front = this.setup.fronts.find((f) => f.id === id);
        const center = this.setup.centers.find((c) => c.id === id);
        if (front) front.enabled = on;
        if (center) center.enabled = on;
        this.draw();
        this.notify();
        return;
      }
      this.selectedId = id;
      this.syncSelectionUi();
      // Drawing the list anew would take the slider out of the hand that holds it.
      if ((e.target as HTMLElement).matches("input[type=range]")) {
        for (const r of this.listEl.querySelectorAll<HTMLElement>("[data-id]")) r.classList.toggle("selected", r === row);
      } else this.renderList();
      this.draw();
    });
    this.listEl.addEventListener("input", (e) => {
      const slider = e.target as HTMLInputElement;
      if (slider.type !== "range") return;
      const row = slider.closest("[data-id]") as HTMLElement;
      const front = this.setup.fronts.find((f) => f.id === row.dataset.id);
      if (!front) return;
      front.force = Number(slider.value) / 100;
      row.querySelector(".front-force-val")!.textContent = `${slider.value}%`;
      this.draw();
      this.notify();
    });

    this.root.addEventListener("keydown", (e) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (e.target instanceof HTMLInputElement) return;
      e.preventDefault();
      this.deleteSelected();
    });

    this.canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.onUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this.onUp(e));

    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(this.canvas);
    this.ro.observe(this.root);
    if (opts.setup) this.setup = cloneSynoptic(opts.setup);
    this.renderList();
    this.syncSelectionUi();
    // Initialize synoptic/jetstream UI state
    if (this.synopticToggle) this.synopticToggle.checked = this.setup.enabled === true;
    if (this.jetstreamToggle) {
      this.jetstreamToggle.checked = this.setup.jetstream === true;
      if (this.jetstreamRow) this.jetstreamRow.style.display = this.jetstreamToggle.checked ? "grid" : "none";
    }
    if (this.jetstreamSlider) {
      this.jetstreamSlider.value = String(this.setup.jetstreamSouth ?? 0.5);
      if (this.jetstreamVal) this.jetstreamVal.textContent = Math.round((this.setup.jetstreamSouth ?? 0.5) * 100) + "%";
    }
    if (this.moveToggle) {
      this.moveToggle.checked = this.setup.move !== false;
      if (this.moveRow) this.moveRow.style.display = this.moveToggle.checked ? "grid" : "none";
    }
    if (this.moveSpeed) {
      this.moveSpeed.value = String(this.setup.moveSpeed ?? 35);
      if (this.moveSpeedVal) this.moveSpeedVal.textContent = String(Math.round(this.setup.moveSpeed ?? 35));
    }
    if (this.marineInput) this.marineInput.checked = this.setup.marine !== false;
  }

  getSetup(): SynopticSetup {
    return cloneSynoptic(this.setup);
  }

  /** Load a pattern into the editor (used when a run starts). */
  setSetup(setup: SynopticSetup): void {
    this.setup = cloneSynoptic(setup);
    this.selectedId = null;
    this.draft = null;
    if (this.synopticToggle) this.synopticToggle.checked = this.setup.enabled === true;
    if (this.jetstreamToggle) {
      this.jetstreamToggle.checked = this.setup.jetstream === true;
      if (this.jetstreamRow) this.jetstreamRow.style.display = this.jetstreamToggle.checked ? "grid" : "none";
    }
    if (this.jetstreamSlider) {
      this.jetstreamSlider.value = String(this.setup.jetstreamSouth ?? 0.5);
      if (this.jetstreamVal) this.jetstreamVal.textContent = Math.round((this.setup.jetstreamSouth ?? 0.5) * 100) + "%";
    }
    if (this.moveToggle) {
      this.moveToggle.checked = this.setup.move !== false;
      if (this.moveRow) this.moveRow.style.display = this.moveToggle.checked ? "grid" : "none";
    }
    if (this.moveSpeed) {
      this.moveSpeed.value = String(this.setup.moveSpeed ?? 35);
      if (this.moveSpeedVal) this.moveSpeedVal.textContent = String(Math.round(this.setup.moveSpeed ?? 35));
    }
    if (this.marineInput) this.marineInput.checked = this.setup.marine !== false;
    this.renderList();
    this.syncSelectionUi();
    this.draw();
  }

  private notify(): void {
    this.onChange?.(this.getSetup());
  }

  resize(): void {
    this.draw();
  }

  private nextId(prefix: string): string {
    // An opened file or a made pattern can already use the next number.
    const taken = (id: string) => [...this.setup.fronts, ...this.setup.centers].some((x) => x.id === id);
    do this.seq += 1;
    while (taken(`${prefix}-${this.seq}`));
    return `${prefix}-${this.seq}`;
  }

  private selectedCenter(): PressureCenter | undefined {
    return this.setup.centers.find((c) => c.id === this.selectedId);
  }

  private deleteSelected(): void {
    if (!this.selectedId) return;
    this.setup.fronts = this.setup.fronts.filter((f) => f.id !== this.selectedId);
    this.setup.centers = this.setup.centers.filter((c) => c.id !== this.selectedId);
    this.selectedId = null;
    this.syncSelectionUi();
    this.renderList();
    this.draw();
    this.notify();
  }

  private syncSelectionUi(): void {
    const center = this.selectedCenter();
    this.deleteBtn.disabled = !this.selectedId;
    this.strengthRow.classList.toggle("visible", !!center);
    if (center) {
      this.strengthInput.value = String(center.hPa);
      this.strengthVal.textContent = `${center.hPa} hPa`;
    }
  }

  /** Keep the checkbox in step with the land map without painting again. */
  setMarine(on: boolean): void {
    this.setup.marine = on;
    this.marineInput.checked = on;
    this.draw();
    this.notify();
  }

  private renderList(): void {
    const rows: string[] = [];
    for (const f of this.setup.fronts) {
      rows.push(this.rowHtml(f.id, KIND_LABEL[f.kind], f.enabled, KIND_COLOR[f.kind], forceOf(f)));
    }
    for (const c of this.setup.centers) {
      const name = c.kind === "low" ? "Surface low" : "Surface high";
      const color = c.kind === "low" ? "#ff5d5d" : "#6eb6ff";
      rows.push(this.rowHtml(c.id, `${name} ${c.hPa}`, c.enabled, color));
    }
    this.listEl.innerHTML =
      rows.join("") || `<p class="hint">No fronts yet. Pick a tool and draw on the map.</p>`;
  }

  private rowHtml(id: string, label: string, enabled: boolean, color: string, force?: number): string {
    const sel = id === this.selectedId ? " selected" : "";
    const now = Math.round((force ?? 1) * 100);
    const slider = force === undefined ? "" : `
      <input class="front-force" type="range" min="${FORCE_MIN * 100}" max="${FORCE_MAX * 100}" step="5" value="${now}"
        title="Strength: how much colder or drier the air behind it is" aria-label="Strength of ${label}" />
      <span class="front-force-val">${now}%</span>`;
    return `<div class="front-row${sel}" data-id="${id}">
      <input type="checkbox" ${enabled ? "checked" : ""} aria-label="Enable ${label}" />
      <span class="front-swatch" style="background:${color}"></span>
      <span class="front-name">${label}</span>${slider}
    </div>`;
  }

  private norm(e: PointerEvent): MapPoint {
    const r = this.canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / Math.max(1, r.width);
    const y = 1 - (e.clientY - r.top) / Math.max(1, r.height);
    return {
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y)),
    };
  }

  private hitCenter(p: MapPoint): PressureCenter | null {
    let best: PressureCenter | null = null;
    let bestD = 0.045;
    for (const c of this.setup.centers) {
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < bestD) {
        best = c;
        bestD = d;
      }
    }
    return best;
  }

  private hitFront(p: MapPoint): DrawnFront | null {
    let best: DrawnFront | null = null;
    let bestD = 0.03;
    for (const f of this.setup.fronts) {
      const pts = f.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const abx = b.x - a.x, aby = b.y - a.y;
        const apx = p.x - a.x, apy = p.y - a.y;
        const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / Math.max(1e-9, abx * abx + aby * aby)));
        const px = a.x + t * abx, py = a.y + t * aby;
        const d = Math.hypot(p.x - px, p.y - py);
        if (d < bestD) { best = f; bestD = d; }
      }
    }
    return best;
  }

  private onDown(e: PointerEvent): void {
    this.canvas.setPointerCapture(e.pointerId);
    this.root.focus();
    const p = this.norm(e);
    if (this.tool === "low" || this.tool === "high") {
      const center: PressureCenter = {
        id: this.nextId(this.tool),
        kind: this.tool,
        enabled: true,
        x: p.x,
        y: p.y,
        hPa: 6,
      };
      this.setup.centers.push(center);
      this.selectedId = center.id;
      this.syncSelectionUi();
      this.renderList();
      this.draw();
      this.notify();
      return;
    }
    if (this.tool === "select") {
      const center = this.hitCenter(p);
      if (center) {
        this.selectedId = center.id;
        this.dragging = { id: center.id, dx: center.x - p.x, dy: center.y - p.y };
      } else {
        const front = this.hitFront(p);
        this.selectedId = front?.id ?? null;
        this.dragging = null;
      }
      this.syncSelectionUi();
      this.renderList();
      this.draw();
      return;
    }
    this.draft = [p];
    this.draw();
  }

  private onMove(e: PointerEvent): void {
    const p = this.norm(e);
    if (this.dragging) {
      const c = this.setup.centers.find((x) => x.id === this.dragging!.id);
      if (!c) return;
      c.x = Math.min(1, Math.max(0, p.x + this.dragging.dx));
      c.y = Math.min(1, Math.max(0, p.y + this.dragging.dy));
      this.draw();
      this.notify();
      return;
    }
    if (!this.draft) return;
    const last = this.draft[this.draft.length - 1];
    if (Math.hypot(last.x - p.x, last.y - p.y) < 0.02) return;
    this.draft.push(p);
    this.draw();
  }

  private onUp(e: PointerEvent): void {
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    this.dragging = null;
    if (!this.draft) return;
    const pts = this.draft;
    this.draft = null;
    if (pts.length < 2) {
      this.draw();
      return;
    }
    const kind = this.tool as FrontKind;
    if (
      kind === "outflow" &&
      pts.length >= 3 &&
      Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 0.08
    ) {
      pts.push({ ...pts[0] });
    }
    const front: DrawnFront = {
      id: this.nextId(kind),
      kind,
      enabled: true,
      points: pts,
    };
    this.setup.fronts.push(front);
    this.selectedId = front.id;
    this.syncSelectionUi();
    this.renderList();
    this.draw();
    this.notify();
  }

  /** A square map that fits its column and the window. */
  private frontCssSize(): { cssW: number; cssH: number } {
    const parentW = this.canvas.parentElement?.clientWidth || 640;
    const css = Math.round(Math.min(parentW, Math.max(320, window.innerHeight - 170)));
    return { cssW: css, cssH: css };
  }

  private draw(): void {
    const { cssW, cssH } = this.frontCssSize();
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(cssW * dpr);
    const h = Math.floor(cssH * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--map-ground")
        .trim() || "#222428";
    ctx.fillRect(0, 0, cssW, cssH);
    drawEditorGrid(ctx, cssW, cssH);
    this.paintTint(cssW, cssH);
    this.paintMarine(cssW, cssH);
    for (const f of this.setup.fronts) this.paintFront(f, cssW, cssH, false);
    if (
      this.draft &&
      this.draft.length > 0 &&
      (this.tool === "cold" ||
        this.tool === "warm" ||
        this.tool === "stationary" ||
        this.tool === "dryline" ||
        this.tool === "occluded" ||
        this.tool === "outflow")
    ) {
      this.paintFront(
        {
          id: "draft",
          kind: this.tool,
          enabled: true,
          points: this.draft,
        },
        cssW,
        cssH,
        true,
      );
    }
    for (const c of this.setup.centers) this.paintCenter(c, cssW, cssH);
    this.paintCompass(cssW, cssH);
  }

  private toPx(p: MapPoint, w: number, h: number): { x: number; y: number } {
    return { x: p.x * w, y: (1 - p.y) * h };
  }

  /** Shade the air at the ground as the run will have it: cold, dry, and under highs and lows. */
  private paintTint(w: number, h: number): void {
    const n = 64;
    this.tint ??= document.createElement("canvas");
    this.tint.width = n;
    this.tint.height = n;
    const ctx = this.tint.getContext("2d")!;
    const img = ctx.createImageData(n, n);
    // A map of a few hundred km shows the shape of every kind of front.
    const air = new PatternSampler(
      { ...this.setup, enabled: true, centers: [], marine: false, jetstream: false },
      { width: 250e3, height: 250e3 },
    );
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const xn = (i + 0.5) / n;
        const yn = 1 - (j + 0.5) / n;
        const a = air.sample(xn, yn, 100);
        let low = 0;
        for (const c of this.setup.centers) {
          if (!c.enabled) continue;
          const v = Math.exp(-((c.x - xn) ** 2 + (c.y - yn) ** 2) / 0.01) * Math.min(1, Math.abs(c.hPa) / 12);
          low += c.kind === "low" ? v : -v;
        }
        const layers: [number, number, number, number][] = [
          [80, 150, 220, 0.24 * Math.min(2, Math.max(0, -a.dTheta) / 7.5)],
          [210, 150, 70, a.dTheta > 0 ? 0.3 * (1 - a.qScale) : 0],
          [255, 80, 80, 0.2 * Math.max(0, low)],
          [80, 160, 255, 0.2 * Math.max(0, -low)],
        ];
        let all = 0;
        const mix = [0, 0, 0];
        for (const [r, g, b, s] of layers) {
          all += s;
          mix[0] += r * s;
          mix[1] += g * s;
          mix[2] += b * s;
        }
        const at = 4 * (i + n * j);
        for (let c = 0; c < 3 && all > 0; c++) img.data[at + c] = mix[c] / all;
        img.data[at + 3] = 255 * Math.min(0.5, all);
      }
    }
    ctx.putImageData(img, 0, 0);
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.drawImage(this.tint, 0, 0, w, h);
  }

  private paintMarine(w: number, h: number): void {
    if (!this.setup.marine) return;
    this.ctx.fillStyle = "rgba(40, 120, 170, 0.28)";
    this.ctx.beginPath();
    this.ctx.moveTo(0.7 * w, h);
    this.ctx.lineTo(w, h);
    this.ctx.lineTo(w, (1 - 0.3) * h);
    this.ctx.lineTo(0.8 * w, (1 - 0.2) * h);
    this.ctx.closePath();
    this.ctx.fill();
  }

  private paintFront(f: DrawnFront, w: number, h: number, draft: boolean): void {
    if (f.points.length < 2) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = f.enabled ? 1 : 0.35;
    const selected = f.id === this.selectedId;
    // Plain-line mode uses a heavier stroke so fronts stay readable without barbs.
    drawFronts(ctx, (x, y) => [x * w, y * h], [f], {
      raw: true,
      symbols: this.showSymbols && !draft,
      width: (this.showSymbols ? 2.5 : 3.5) + (selected ? 1.5 : 0),
    });
    ctx.restore();
  }

  private paintCenter(c: PressureCenter, w: number, h: number): void {
    const ctx = this.ctx;
    const p = this.toPx(c, w, h);
    ctx.save();
    ctx.globalAlpha = c.enabled ? 1 : 0.4;
    ctx.fillStyle = c.kind === "low" ? "#ff5d5d" : "#6eb6ff";
    ctx.font = "700 18px Hanken Grotesk, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(c.kind === "low" ? "L" : "H", p.x, p.y);
    ctx.font = "11px Hanken Grotesk, system-ui, sans-serif";
    ctx.fillText(String(c.hPa), p.x, p.y + 14);
    if (c.id === this.selectedId) {
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 16, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  private paintCompass(w: number, h: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = "rgba(232, 238, 248, 0.7)";
    ctx.font = "12px Hanken Grotesk, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText("N", w / 2, 6);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText("E", w - 16, h / 2);
    ctx.textAlign = "right";
    ctx.fillText("W", 16, h / 2);
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillText("S", w / 2, h - 6);
  }
}
