/**
 * The hands-on tools of a running simulation: pick one, then click the 3D view, the small map
 * or a 2D map to use it there. It also draws the outline that shows where it would land.
 */
import { BUBBLE_RADIUS_FRAC, type MapSpot } from "../sim/InitFromSounding";
import type { Grid3D } from "../sim/Grid3D";
import { stirRadius, type StirAction, type StirKind } from "../sim/stir";
import type { NestRect, SurfaceSpec } from "../sim/surface";
import type { CloudRainRenderer } from "./CloudRainRenderer";
import { drawBubble, drawMapBase, drawViewer, spotAt, spotText } from "./spotMap";

export type ToolId = "bubble" | StirKind | "lightning" | "tornado";

interface Range {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  show: (v: number) => string;
}

interface Tool {
  name: string;
  about: string;
  /** Missing when the tool has no strength to set. */
  strength?: Range;
  /** Missing when its size cannot be changed. */
  sized?: boolean;
}

const percent = (v: number) => `${Math.round(v * 100)}%`;
const share = (label: string, value: number): Range => ({ label, min: 0.1, max: 1, step: 0.05, value, show: percent });
const speed = (value: number, max: number): Range => ({
  label: "Speed",
  min: 5,
  max,
  step: 1,
  value,
  show: (v) => `${v} m/s`,
});

const TOOLS: Record<ToolId, Tool> = {
  bubble: {
    name: "Warm bubble",
    about: "A pocket of warm, damp air. It rises and can grow into a storm.",
    strength: { label: "Warmth", min: 0.5, max: 8, step: 0.25, value: 3, show: (v) => `${v.toFixed(1)} K` },
    sized: true,
  },
  cold: {
    name: "Cold blast",
    about: "A downburst: cold air drops, hits the ground and spreads out as a gust front.",
    strength: { label: "Colder by", min: 2, max: 15, step: 0.5, value: 8, show: (v) => `${v.toFixed(1)} K` },
    sized: true,
  },
  moist: {
    name: "Add moisture",
    about: "Damper air in the lowest 3 km, which is fuel for storms.",
    strength: share("Amount", 0.7),
    sized: true,
  },
  dry: {
    name: "Dry air",
    about: "Takes moisture out of the lowest 7 km. Storms that pull it in weaken.",
    strength: share("Amount", 0.7),
    sized: true,
  },
  wind: {
    name: "Wind push",
    about: "A burst of wind in the lowest few kilometres.",
    strength: speed(20, 40),
    sized: true,
  },
  spin: {
    name: "Spin",
    about: "Sets the air turning, up to 7 km. Under a storm it can build rotation.",
    strength: speed(20, 40),
    sized: true,
  },
  seed: {
    name: "Seed cloud",
    about: "Freezes supercooled cloud water, so ice and snow grow and fall out. Needs cloud colder than -5 °C.",
    strength: share("Amount", 0.8),
    sized: true,
  },
  clear: {
    name: "Clear away",
    about: "Wipes out the cloud and rain inside the circle. A strong storm will grow back.",
    strength: share("Amount", 1),
    sized: true,
  },
  lightning: {
    name: "Lightning",
    about: "A flash from the storm cloud nearest the place you pick.",
    strength: share("Power", 0.6),
  },
  tornado: {
    name: "Tornado",
    about: "Drops a tornado at the place you pick. It needs low cloud there to hang from.",
  },
};

/** What the Clear away, Seed cloud and Tornado tools say when there was nothing to work on. */
const NOTHING: Partial<Record<ToolId, string>> = {
  seed: "No cloud cold enough to seed there.",
  clear: "There is no cloud or rain there.",
  tornado: "No low cloud there for a tornado to hang from.",
  lightning: "No storm cloud near there.",
};

/** One use of a tool, at a place on the whole map. */
export interface ToolUse {
  tool: ToolId;
  at: MapSpot;
  /** Missing for tools without a size. */
  radiusM: number;
  strength: number;
  fromDeg: number;
  spin: 1 | -1;
}

/** What the panel needs to know about the run. */
export interface ToolScene {
  grid: Grid3D;
  renderer: CloudRainRenderer;
  land: () => SurfaceSpec | null;
  /** Part of the map that the 3D view shows; null for all of it. */
  part: NestRect | null;
  echoes: () => HTMLCanvasElement | null | undefined;
  paused: boolean;
}

const WINDS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
/** How long the mark of a use stays, ms. */
const MARK_MS = 1500;
const WHOLE = { x0: 0, y0: 0, x1: 1, y1: 1 };

export function stirAction(use: ToolUse & { tool: StirKind }): StirAction {
  const { tool: kind, at, radiusM, strength, fromDeg, spin } = use;
  return { kind, at, radiusM, strength, fromDeg, spin };
}

export class StirPanel {
  readonly root: HTMLElement;
  private readonly marker: SVGSVGElement;
  private tool: ToolId = "bubble";
  private readonly strengths = new Map<ToolId, number>();
  private readonly sizes = new Map<ToolId, number>();
  private fromDeg = 270;
  private spinDir: 1 | -1 = 1;
  private readonly base = document.createElement("canvas");
  private baseMs = 0;
  private hover: MapSpot | null = null;
  private mark: { at: MapSpot; until: number } | null = null;
  /** Pointer over the 3D view, in client pixels. */
  private aim: { x: number; y: number } | null = null;
  private down: { x: number; y: number } | null = null;

  constructor(
    viewport: HTMLElement,
    private readonly scene: () => ToolScene | null,
    private readonly onUse: (use: ToolUse) => void,
    private readonly onChange: () => void,
    onClose: () => void,
  ) {
    for (const [id, t] of Object.entries(TOOLS)) {
      this.strengths.set(id as ToolId, t.strength?.value ?? 0);
      this.sizes.set(id as ToolId, 1);
    }
    this.marker = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.marker.setAttribute("class", "stir-marker hidden");
    this.marker.setAttribute("aria-hidden", "true");

    this.root = document.createElement("div");
    this.root.className = "stir-panel teleport-card hidden";
    this.root.innerHTML = `
      <div class="teleport-card__head">
        <h3>Tools</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">×</button>
      </div>
      <div class="stir-tools" role="group" aria-label="Tool">
        ${Object.entries(TOOLS)
          .map(([id, t]) => `<button type="button" class="sf-chip" data-tool="${id}">${t.name}</button>`)
          .join("")}
      </div>
      <p class="hint" data-about></p>
      <label class="teleport-alt" data-row="strength">
        <span></span><input type="range" data-strength /><span></span>
      </label>
      <label class="teleport-alt" data-row="size">
        <span>Radius</span><input type="range" data-size min="0.5" max="4" step="0.25" /><span></span>
      </label>
      <label class="stir-pick" data-row="from">
        <span>Blows from the</span>
        <select data-from>
          ${WINDS.map((w, i) => `<option value="${i * 45}"${i * 45 === this.fromDeg ? " selected" : ""}>${w}</option>`).join("")}
        </select>
      </label>
      <label class="stir-pick" data-row="spin">
        <span>Turns</span>
        <select data-spin>
          <option value="1">anticlockwise</option>
          <option value="-1">clockwise</option>
        </select>
      </label>
      <p class="stir-said" data-said aria-live="polite"></p>
      <p class="hint" data-how></p>
      <canvas data-map width="280" height="280" aria-label="Map for choosing where to use the tool"></canvas>
      <button type="button" data-middle>Use in the middle</button>
    `;
    viewport.append(this.marker, this.root);

    this.root.querySelector("[data-close]")!.addEventListener("click", onClose);
    this.root.querySelector(".stir-tools")!.addEventListener("click", (e) => {
      const id = (e.target as HTMLElement).closest("button")?.dataset.tool;
      if (id) this.choose(id as ToolId);
    });
    this.q<HTMLInputElement>("[data-strength]").addEventListener("input", (e) => {
      this.strengths.set(this.tool, Number((e.target as HTMLInputElement).value));
      this.sync();
    });
    this.q<HTMLInputElement>("[data-size]").addEventListener("input", (e) => {
      this.sizes.set(this.tool, Number((e.target as HTMLInputElement).value));
      this.sync();
    });
    this.q<HTMLSelectElement>("[data-from]").addEventListener("change", (e) => {
      this.fromDeg = Number((e.target as HTMLSelectElement).value);
      this.drawMap();
    });
    this.q<HTMLSelectElement>("[data-spin]").addEventListener("change", (e) => {
      this.spinDir = (e.target as HTMLSelectElement).value === "-1" ? -1 : 1;
    });
    const map = this.q<HTMLCanvasElement>("[data-map]");
    map.addEventListener("pointermove", (e) => {
      this.hover = spotAt(map, e);
      this.drawMap();
    });
    map.addEventListener("pointerleave", () => {
      this.hover = null;
      this.drawMap();
    });
    map.addEventListener("click", (e) => {
      const at = spotAt(map, e);
      if (at) this.useAt(at);
    });
    this.q("[data-middle]").addEventListener("click", () => this.useAt({ x: 0.5, y: 0.5 }));

    // A click on the 3D view uses the tool; a drag still looks around.
    const onView = (e: PointerEvent) => e.target === this.scene()?.renderer.canvas;
    viewport.addEventListener("pointerdown", (e) => {
      this.down = this.open && e.button === 0 && onView(e) ? { x: e.clientX, y: e.clientY } : null;
    });
    viewport.addEventListener("pointermove", (e) => {
      this.aim = onView(e) ? { x: e.clientX, y: e.clientY } : null;
      if (this.down && Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > 5) this.down = null;
    });
    viewport.addEventListener("pointerleave", () => (this.aim = null));
    viewport.addEventListener("pointerup", (e) => {
      const click = this.down;
      this.down = null;
      if (!click || !this.open) return;
      const s = this.scene();
      const at = s?.renderer.aimSpot(e.clientX, e.clientY);
      if (at) this.useAt({ x: at.xn, y: at.yn });
      else this.say("Point at the ground or a cloud inside the map.");
    });
    this.sync();
  }

  get open(): boolean {
    return !this.root.classList.contains("hidden");
  }

  setOpen(open: boolean): void {
    this.root.classList.toggle("hidden", !open);
    this.hover = null;
    this.mark = null;
    this.baseMs = 0;
    if (!open) this.marker.classList.add("hidden");
    else {
      this.say("");
      this.sync();
    }
  }

  /** The warmth of a run's first bubble is where the added ones start. */
  setWarmth(k: number): void {
    this.strengths.set("bubble", k > 0 ? Math.max(0.5, k) : 3);
    this.sync();
  }

  choose(id: ToolId): void {
    this.tool = id;
    this.say("");
    this.sync();
  }

  /** Radius of the chosen tool on the running grid, m. 0 before there is one. */
  radiusM(): number {
    const g = this.scene()?.grid;
    if (!g) return 0;
    const set = BUBBLE_RADIUS_FRAC * Math.min(g.xExtent, g.yExtent, g.zTop) * (this.sizes.get(this.tool) ?? 1);
    if (this.tool === "lightning" || this.tool === "tornado") return 500;
    return stirRadius(g, this.tool === "bubble" ? "cold" : this.tool, set);
  }

  say(text: string): void {
    this.q("[data-said]").textContent = text;
  }

  /** The simulation's answer about a use. */
  answered(tool: ToolId, changed: boolean): void {
    if (!changed) this.say(NOTHING[tool] ?? "Nothing there to change.");
  }

  /** Use the chosen tool at a place on the whole map. */
  useWhole(at: MapSpot): void {
    const s = this.scene();
    if (!s) return;
    const p = s.part ?? WHOLE;
    const place = spotText(at, s.grid.xExtent / 1000, s.grid.yExtent / 1000);
    this.say(`${TOOLS[this.tool].name}: ${place}.${s.paused ? " It moves once you resume." : ""}`);
    this.onUse({
      tool: this.tool,
      at,
      radiusM: this.radiusM(),
      strength: this.strengths.get(this.tool) ?? 0,
      fromDeg: this.fromDeg,
      spin: this.spinDir,
    });
    this.mark = { at: { x: (at.x - p.x0) / (p.x1 - p.x0), y: (at.y - p.y0) / (p.y1 - p.y0) }, until: performance.now() + MARK_MS };
    this.drawMap();
  }

  /** `at` is on the area that the 3D view shows, which can be a nest inside the whole one. */
  private useAt(at: MapSpot): void {
    const p = this.scene()?.part ?? WHOLE;
    this.useWhole({ x: p.x0 + at.x * (p.x1 - p.x0), y: p.y0 + at.y * (p.y1 - p.y0) });
  }

  /** Called every frame: the small map and the outline follow the view. */
  frame(view3d: boolean): void {
    if (!this.open) return;
    this.root.classList.toggle("stir-panel--maps", !view3d);
    this.marker.classList.toggle("hidden", !view3d);
    if (!view3d) return;
    this.drawMap();
    this.drawMarker();
  }

  private q<T extends Element = HTMLElement>(s: string): T {
    return this.root.querySelector(s) as T;
  }

  private sync(): void {
    const t = TOOLS[this.tool];
    for (const b of this.root.querySelectorAll<HTMLElement>("[data-tool]")) {
      b.classList.toggle("active", b.dataset.tool === this.tool);
      b.setAttribute("aria-pressed", String(b.dataset.tool === this.tool));
    }
    this.q("[data-about]").textContent = t.about;
    this.q("[data-how]").textContent = "Click the 3D view or this map. North is up, and the yellow dot is you.";
    const row = (name: string, on: boolean) => this.q(`[data-row="${name}"]`).classList.toggle("hidden", !on);
    row("strength", !!t.strength);
    row("size", !!t.sized);
    row("from", this.tool === "wind");
    row("spin", this.tool === "spin" || this.tool === "tornado");
    if (t.strength) {
      const [name, value] = this.q('[data-row="strength"]').querySelectorAll("span");
      const input = this.q<HTMLInputElement>("[data-strength]");
      const v = this.strengths.get(this.tool)!;
      Object.assign(input, { min: String(t.strength.min), max: String(t.strength.max), step: String(t.strength.step) });
      input.value = String(v);
      name.textContent = t.strength.label;
      value.textContent = t.strength.show(v);
    }
    if (t.sized) {
      this.q<HTMLInputElement>("[data-size]").value = String(this.sizes.get(this.tool));
      const km = this.radiusM() / 1000;
      this.q('[data-row="size"] span:last-child').textContent = `${km < 10 ? km.toFixed(1) : km.toFixed(0)} km`;
    }
    this.onChange();
    this.drawMap();
  }

  private drawMap(): void {
    const s = this.scene();
    if (!s || !this.open) return;
    const map = this.q<HTMLCanvasElement>("[data-map]");
    const ctx = map.getContext("2d");
    if (!ctx) return;
    const { width: w, height: h } = map;
    const now = performance.now();
    if (!this.baseMs || now - this.baseMs > 1000) {
      this.baseMs = now;
      this.base.width = w;
      this.base.height = h;
      drawMapBase(this.base.getContext("2d")!, w, h, s.land(), s.grid.xExtent, s.part, s.part ? null : s.echoes(), s.part ? null : [s.grid.xExtent, s.grid.yExtent]);
    }
    ctx.drawImage(this.base, 0, 0);
    const me = s.renderer.playerState();
    drawViewer(ctx, me.xn * w, (1 - me.yn) * h, me.facingDeg);
    const p = s.part ?? WHOLE;
    const r = this.radiusM();
    const rx = (r / (s.grid.xExtent * (p.x1 - p.x0))) * w;
    const ry = (r / (s.grid.yExtent * (p.y1 - p.y0))) * h;
    if (this.mark && now > this.mark.until) this.mark = null;
    if (this.mark) drawBubble(ctx, this.mark.at.x * w, (1 - this.mark.at.y) * h, rx, ry);
    if (this.hover) {
      const x = this.hover.x * w;
      const y = (1 - this.hover.y) * h;
      drawBubble(ctx, x, y, rx, ry, false);
      if (this.tool === "wind") drawArrow(ctx, x, y, this.fromDeg, Math.max(24, rx));
    }
  }

  /** A ring on the ground and a post above it, where the pointer aims or a tool was just used. */
  private drawMarker(): void {
    const s = this.scene();
    if (!s) return;
    const p = s.part ?? WHOLE;
    const spanX = s.grid.xExtent * (p.x1 - p.x0);
    const spanY = s.grid.yExtent * (p.y1 - p.y0);
    const r = this.radiusM();
    const shape = (xn: number, yn: number, strong: boolean) => {
      const ring: string[] = [];
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * 2 * Math.PI;
        const at = s.renderer.screenOf(xn + (Math.cos(a) * r) / spanX, yn + (Math.sin(a) * r) / spanY, 5);
        // Break the line where the ring runs behind the viewer.
        if (at) ring.push(`${ring.length && ring[ring.length - 1] !== "" ? "L" : "M"}${at.x.toFixed(1)} ${at.y.toFixed(1)}`);
        else ring.push("");
      }
      const foot = s.renderer.screenOf(xn, yn, 0);
      const top = s.renderer.screenOf(xn, yn, 1500);
      const post = foot && top ? `M${foot.x.toFixed(1)} ${foot.y.toFixed(1)}L${top.x.toFixed(1)} ${top.y.toFixed(1)}` : "";
      return `<path class="${strong ? "strong" : ""}" d="${ring.join("")}${post}"/>`;
    };
    let out = "";
    if (this.mark && performance.now() < this.mark.until) out += shape(this.mark.at.x, this.mark.at.y, true);
    const aimed = this.aim && s.renderer.aimSpot(this.aim.x, this.aim.y);
    if (aimed) out += shape(aimed.xn, aimed.yn, false);
    this.marker.innerHTML = out;
  }
}

/** Which way the wind goes, from the middle of the circle. */
function drawArrow(ctx: CanvasRenderingContext2D, x: number, y: number, fromDeg: number, len: number): void {
  const a = (fromDeg * Math.PI) / 180;
  const dx = -Math.sin(a);
  const dy = Math.cos(a);
  const tip = [x + dx * len, y + dy * len];
  ctx.save();
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - dx * len, y - dy * len);
  ctx.lineTo(tip[0], tip[1]);
  for (const side of [1, -1]) {
    ctx.moveTo(tip[0], tip[1]);
    ctx.lineTo(tip[0] - dx * 9 - dy * 6 * side, tip[1] - dy * 9 + dx * 6 * side);
  }
  ctx.stroke();
  ctx.restore();
}
