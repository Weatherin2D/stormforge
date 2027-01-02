/** Tools for making weather by hand, and the pieces as they are drawn and held on the weather map. */
import { CHANNEL_LAT } from "./ChannelModel";
import { wrapLon } from "./area";
import {
  isNeutral, MOST_PIECES, neutral, newPiece, patternPieces, PATTERNS, pieceInfo, PIECES, TUNING, type Piece, type PieceKind, type Slider,
} from "./shaping";
import type { SynopticModel } from "./SynopticModel";
import { toPixel, toPlace, type WorldView } from "./worldMap";
import { MAP_FONT } from "../render/map2d/overlays";

const KM = 111.195;
type Tab = "draw" | "all" | "patterns";

function unitText(r: Slider, x: number): string {
  const plus = r.min < 0 && x > 0 ? "+" : "";
  const digits = r.step < 1 && !Number.isInteger(x) ? 1 : 0;
  return `${plus}${x.toFixed(digits)}${r.unit ? (r.unit === "°" || r.unit === "%" || r.unit === "×" ? r.unit : ` ${r.unit}`) : ""}`;
}

const compass = (d: number) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((d % 360) + 360) % 360) / 45) % 8];

export interface ShapeHost {
  model: SynopticModel;
  live: boolean;
  place: () => { lon: number; lat: number };
  redraw: () => void;
}

export class ShapePanel {
  readonly root = document.createElement("div");
  private tab: Tab = "draw";
  private armed: PieceKind | null = null;
  private chosen = 0;
  /** What the slider box shows, so that it is only built anew when that changes. */
  private built = "";
  private hold: { piece: Piece; how: "new" | "move" | "end"; from: { lon: number; lat: number }; x: number; y: number; far: boolean } | null = null;

  constructor(private readonly host: ShapeHost) {
    const groups = [...new Set(PIECES.map((p) => p.group))];
    this.root.className = "shape";
    this.root.innerHTML = `
      <div class="shape__head">
        <h3>Make your own weather</h3>
        ${host.live ? "" : `<button type="button" data-s="undo" title="Take back the last change">Undo</button>`}
        <button type="button" data-s="clear" title="Take away all pieces and set all sliders back">Clear</button>
      </div>
      <div class="seg" role="group" aria-label="Kind of change">
        <button type="button" data-tab-s="draw">Draw</button>
        <button type="button" data-tab-s="all">Whole map</button>
        <button type="button" data-tab-s="patterns">Patterns</button>
      </div>
      <p class="hint" data-s="note" aria-live="polite"></p>
      <div data-pane="draw">
        <div class="shape__list" data-s="list"></div>
        <div data-s="piece"></div>
        ${groups.map((g) => `<div class="shape__group"><h4>${g}</h4><div>${PIECES.filter((p) => p.group === g)
          .map((p) => `<button type="button" data-tool="${p.kind}" title="${p.title}"><i style="background:${p.color}"></i>${p.label}</button>`).join("")}</div></div>`).join("")}
      </div>
      <div data-pane="all">
        ${[...new Set(TUNING.map((t) => t.group))].map((g) => `<div class="shape__sliders"><h4>${g}</h4>${TUNING.filter((t) => t.group === g)
          .map((t) => slider(t, "tune")).join("")}</div>`).join("")}
      </div>
      <div data-pane="patterns" class="shape__patterns">
        ${PATTERNS.map((p) => `<button type="button" data-pattern="${p.id}"><strong>${p.label}</strong><span>${p.title}</span></button>`).join("")}
      </div>`;
    this.root.addEventListener("click", (e) => this.click(e));
    // One step back is one pull of a slider, however many values it passes.
    let pulled = "";
    this.root.addEventListener("input", (e) => {
      const el = e.target as HTMLInputElement;
      const { model } = host;
      const key = el.dataset.tune ?? el.dataset.value ?? el.dataset.s;
      if (!key) return;
      if (pulled !== key) model.mark();
      pulled = key;
      const piece = this.piece();
      if (el.dataset.tune) model.tuning = { ...model.tuning, [key]: Number(el.value) };
      else if (!piece) return;
      else if (el.dataset.value) piece.v[key] = Number(el.value);
      else if (key === "dir") piece.dir = Number(el.value);
      else if (key === "moves") piece.moves = el.checked;
      model.shape();
    });
    this.root.addEventListener("change", () => (pulled = ""));
    this.refresh();
  }

  /** The pointer belongs to these tools now, not to the map. */
  get active(): boolean {
    return this.armed !== null || this.hold !== null;
  }

  private get(name: string): HTMLElement {
    return this.root.querySelector(`[data-s="${name}"]`) as HTMLElement;
  }

  private piece(): Piece | undefined {
    return this.host.model.pieces.find((p) => p.id === this.chosen);
  }

  private click(e: Event): void {
    const btn = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
    if (!btn) return;
    const { model } = this.host;
    if (btn.dataset.tabS) {
      this.tab = btn.dataset.tabS as Tab;
      this.armed = null;
    } else if (btn.dataset.tool) {
      const kind = btn.dataset.tool as PieceKind;
      this.armed = this.armed === kind ? null : kind;
      this.chosen = 0;
    } else if (btn.dataset.pattern) {
      const { lon, lat } = this.host.place();
      model.mark();
      model.pieces = [...model.pieces, ...patternPieces(btn.dataset.pattern, lon, lat).map((p) => this.fresh(p))].slice(-MOST_PIECES);
      this.tab = "draw";
      this.chosen = 0;
      model.shape();
    } else if (btn.dataset.piece) {
      this.chosen = this.chosen === Number(btn.dataset.piece) ? 0 : Number(btn.dataset.piece);
      this.armed = null;
    } else if (btn.dataset.s === "undo") model.undo();
    else if (btn.dataset.s === "clear") {
      model.mark();
      model.pieces = [];
      model.tuning = neutral();
      model.shape();
    } else if (btn.dataset.s === "remove") this.remove();
    else if (btn.dataset.s === "copy") {
      const p = this.piece();
      if (p) this.add({ ...newPiece(p.kind, wrapLon(p.lon + 8), p.lat, p.dir), moves: p.moves, v: { ...p.v } });
    }
    this.refresh();
    this.host.redraw();
  }

  /** In a running storm nothing may be there at once. */
  private fresh(p: Piece): Piece {
    if (this.host.live && p.v.grow < 1) p.v.grow = 1;
    return p;
  }

  private add(p: Piece): void {
    const { model } = this.host;
    model.mark();
    model.pieces = [...model.pieces, this.fresh(p)].slice(-MOST_PIECES);
    this.chosen = p.id;
    model.shape();
  }

  private remove(): void {
    const { model } = this.host;
    if (!this.piece()) return;
    model.mark();
    model.pieces = model.pieces.filter((p) => p.id !== this.chosen);
    this.chosen = 0;
    model.shape();
  }

  /** A key was pressed on the map. True when it was meant for a piece. */
  key(e: KeyboardEvent): boolean {
    if (e.key === "Escape" && (this.armed || this.chosen)) {
      this.armed = null;
      this.chosen = 0;
    } else if ((e.key === "Delete" || e.key === "Backspace") && this.chosen) this.remove();
    else return false;
    this.refresh();
    this.host.redraw();
    return true;
  }

  /** Take the pointer if a tool is picked up or a piece lies under it. */
  down(x: number, y: number, w: number, h: number, view: WorldView): boolean {
    const { model } = this.host;
    const at = toPlace(view, w, h, x, y);
    if (this.armed) {
      const piece = newPiece(this.armed, wrapLon(at.lon), this.inside(at.lat));
      this.add(piece);
      this.hold = { piece: this.piece()!, how: "new", from: at, x, y, far: false };
      this.armed = null;
      return true;
    }
    const now = this.piece();
    if (now) {
      const e = this.end(now, view, w, h);
      if (Math.hypot(e.x - x, e.y - y) < 11) return this.take(now, "end", at, x, y);
    }
    let best = 15;
    let hit: Piece | null = null;
    for (const p of model.pieces) {
      const c = toPixel(view, w, h, p.lon, p.lat);
      const d = Math.hypot(c.x - x, c.y - y) - (p.id === this.chosen ? 4 : 0);
      if (d < best) {
        best = d;
        hit = p;
      }
    }
    if (!hit) return false;
    this.chosen = hit.id;
    this.refresh();
    return this.take(hit, "move", at, x, y);
  }

  private take(piece: Piece, how: "move" | "end", from: { lon: number; lat: number }, x: number, y: number): true {
    this.hold = { piece, how, from, x, y, far: false };
    return true;
  }

  move(x: number, y: number, w: number, h: number, view: WorldView): void {
    const { hold } = this;
    if (!hold) return;
    if (!hold.far && Math.hypot(x - hold.x, y - hold.y) < 6) return;
    const { model } = this.host;
    if (!hold.far && hold.how !== "new") model.mark();
    hold.far = true;
    const at = toPlace(view, w, h, x, y);
    // The list may have been taken over from the model meanwhile.
    const piece = model.pieces.find((p) => p.id === hold.piece.id);
    if (!piece) {
      this.hold = null;
      return;
    }
    const info = pieceInfo(piece.kind);
    if (hold.how === "move") {
      piece.lon = wrapLon(at.lon);
      piece.lat = this.inside(at.lat);
    } else {
      const from = hold.how === "new" ? hold.from : { lon: piece.lon, lat: piece.lat };
      const midLat = (from.lat + at.lat) / 2;
      const east = wrapLon(at.lon - from.lon) * KM * Math.cos((midLat * Math.PI) / 180);
      const north = (at.lat - from.lat) * KM;
      const far = Math.hypot(east, north);
      const set = (key: string, km: number) => {
        const r = info.sliders.find((q) => q.key === key)!;
        piece.v[key] = Math.min(r.max, Math.max(r.min, Math.round(km / r.step) * r.step));
      };
      if (far > 30) piece.dir = Math.round(((Math.atan2(east, north) * 180) / Math.PI + 360) % 360);
      if (!info.line) set("size", far / (piece.v.stretch ?? 1));
      else if (hold.how === "new") {
        set("length", far);
        piece.lon = wrapLon(from.lon + wrapLon(at.lon - from.lon) / 2);
        piece.lat = this.inside(midLat);
      } else set("length", 2 * far);
    }
    model.shape();
  }

  up(): boolean {
    const was = this.hold !== null;
    this.hold = null;
    if (was) this.refresh();
    return was;
  }

  private inside(lat: number): number {
    const south = this.host.place().lat < 0;
    const a = Math.min(CHANNEL_LAT[1] - 4, Math.max(CHANNEL_LAT[0] + 3, south ? -lat : lat));
    return south ? -a : a;
  }

  /** Pixels per km north and east at a piece. */
  private scale(p: Piece, view: WorldView): { sx: number; sy: number; dx: number; dy: number } {
    const a = (p.dir * Math.PI) / 180;
    return { sx: (view.zoom * Math.SQRT1_2) / (KM * Math.cos((p.lat * Math.PI) / 180)), sy: view.zoom / KM, dx: Math.sin(a), dy: -Math.cos(a) };
  }

  /** Where the handle for size and direction is. */
  private end(p: Piece, view: WorldView, w: number, h: number): { x: number; y: number } {
    const c = toPixel(view, w, h, p.lon, p.lat);
    const { sx, sy, dx, dy } = this.scale(p, view);
    const far = pieceInfo(p.kind).line ? p.v.length / 2 : p.v.size * (p.v.stretch ?? 1);
    return { x: c.x + dx * far * sx, y: c.y + dy * far * sy };
  }

  /** Pieces on top of the map. */
  draw(ctx: CanvasRenderingContext2D, w: number, h: number, view: WorldView): void {
    for (const p of this.host.model.pieces) {
      const info = pieceInfo(p.kind);
      const c = toPixel(view, w, h, p.lon, p.lat);
      const on = p.id === this.chosen;
      const { sx, sy, dx, dy } = this.scale(p, view);
      const path = new Path2D();
      if (info.line) {
        const half = p.v.length / 2;
        const ex = dx * half * sx;
        const ey = dy * half * sy;
        path.moveTo(c.x - ex, c.y - ey);
        path.lineTo(c.x + ex, c.y + ey);
        const len = Math.hypot(ex, ey) || 1;
        const ux = ex / len;
        const uy = ey / len;
        if (info.group === "Wind") {
          path.moveTo(c.x + ex - 11 * ux - 7 * uy, c.y + ey - 11 * uy + 7 * ux);
          path.lineTo(c.x + ex, c.y + ey);
          path.lineTo(c.x + ex - 11 * ux + 7 * uy, c.y + ey - 11 * uy - 7 * ux);
        } else {
          // Teeth point to the warm or moist side.
          const side = warmSide(p);
          for (let d = -len + 14; d < len - 8; d += 26) {
            const x = c.x + ux * d;
            const y = c.y + uy * d;
            path.moveTo(x - ux * 6, y - uy * 6);
            path.lineTo(x - uy * 9 * side, y + ux * 9 * side);
            path.lineTo(x + ux * 6, y + uy * 6);
          }
        }
      } else {
        const long = p.v.size * (p.v.stretch ?? 1);
        for (let a = 0; a <= 48; a++) {
          const t = (a / 48) * 2 * Math.PI;
          const lx = long * Math.cos(t);
          const ly = p.v.size * Math.sin(t);
          const x = c.x + (dx * lx + dy * ly) * sx;
          const y = c.y + (dy * lx - dx * ly) * sy;
          if (a) path.lineTo(x, y);
          else path.moveTo(x, y);
        }
      }
      ctx.save();
      ctx.lineJoin = ctx.lineCap = "round";
      ctx.strokeStyle = "rgba(8, 10, 12, 0.7)";
      ctx.lineWidth = on ? 6 : 4.5;
      ctx.stroke(path);
      ctx.strokeStyle = info.color;
      ctx.lineWidth = on ? 3 : 1.8;
      if (!info.line) ctx.setLineDash(on ? [] : [6, 5]);
      ctx.stroke(path);
      ctx.setLineDash([]);
      const dot = (x: number, y: number, r: number, fill: string) => {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 2 * Math.PI);
        ctx.fillStyle = fill;
        ctx.strokeStyle = "#0b0d0f";
        ctx.lineWidth = 1.5;
        ctx.fill();
        ctx.stroke();
      };
      dot(c.x, c.y, on ? 6 : 4.5, info.color);
      if (on) {
        const e = this.end(p, view, w, h);
        dot(e.x, e.y, 6, "#ffffff");
      }
      ctx.font = `600 11px ${MAP_FONT}`;
      ctx.textAlign = "center";
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "rgba(8, 10, 12, 0.85)";
      // Room for the letter and the pressure that the map writes at a low or a high.
      const up = info.group === "Pressure" ? 24 : 11;
      ctx.strokeText(info.label, c.x, c.y - up);
      ctx.fillStyle = "#f3f5f6";
      ctx.fillText(info.label, c.x, c.y - up);
      ctx.restore();
    }
  }

  refresh(): void {
    const { model, live } = this.host;
    const now = this.piece();
    if (!now) this.chosen = 0;
    for (const b of this.root.querySelectorAll<HTMLButtonElement>("[data-tab-s]")) press(b, b.dataset.tabS === this.tab);
    for (const p of this.root.querySelectorAll<HTMLElement>("[data-pane]")) p.hidden = p.dataset.pane !== this.tab;
    for (const b of this.root.querySelectorAll<HTMLButtonElement>("[data-tool]")) press(b, b.dataset.tool === this.armed);
    const armed = this.armed && pieceInfo(this.armed);
    this.get("note").textContent = model.tooMuch
      ? "That was more than the weather can carry, so it went back to how it was."
      : armed
        ? armed.line ? `${armed.label}: drag a line on the map.` : `${armed.label}: click the map, or drag out its size.`
        : this.tab === "all"
          ? live ? "Changes come in over a few hours of storm time." : "The air changes at once. Sea and land work on it once the weather runs."
          : this.tab === "patterns"
            ? "Adds a ready-made pattern around your area. Each piece can be changed afterwards."
            : live
              ? "New pieces build up over an hour or more of the storm's clock."
              : "Pick something, then draw it on the map. Drag a piece to move it, and its white handle to turn or resize it.";
    const undo = this.root.querySelector('[data-s="undo"]') as HTMLButtonElement | null;
    if (undo) undo.disabled = !model.canUndo();
    (this.get("clear") as HTMLButtonElement).disabled = !model.pieces.length && isNeutral(model.tuning);
    const list = model.pieces.map((p) => `<button type="button" data-piece="${p.id}" aria-pressed="${p.id === this.chosen}" class="${p.id === this.chosen ? "active" : ""}"><i style="background:${pieceInfo(p.kind).color}"></i>${pieceInfo(p.kind).label}</button>`).join("");
    const shown = this.get("list");
    if (shown.dataset.is !== list) {
      shown.dataset.is = list;
      shown.innerHTML = list && `<h4>On the map</h4><div>${list}</div>`;
    }
    for (const t of TUNING) this.write(`[data-tune="${t.key}"]`, t, model.tuning[t.key]);
    const box = this.get("piece");
    const want = now ? String(now.id) : "";
    if (this.built !== want) {
      this.built = want;
      box.innerHTML = now ? this.pieceHtml(now) : "";
      box.hidden = !now;
      // Beside the map the tools scroll on their own: show what was just picked.
      if (now) this.root.scrollTop = 0;
    }
    if (!now) return;
    for (const r of pieceInfo(now.kind).sliders) this.write(`[data-value="${r.key}"]`, r, now.v[r.key]);
    const dir = this.root.querySelector('[data-s="dir"]') as HTMLInputElement;
    if (document.activeElement !== dir) dir.value = String(now.dir);
    this.get("dir-text").textContent = `${Math.round(now.dir)}° ${compass(now.dir)}`;
    (this.get("moves") as HTMLInputElement).checked = now.moves;
  }

  private pieceHtml(p: Piece): string {
    const info = pieceInfo(p.kind);
    return `<div class="shape__sliders">
      <h4>${info.label}</h4>
      <p class="hint">${info.title}.</p>
      ${info.sliders.map((r) => slider(r, "value")).join("")}
      <label class="slide"><span class="slide__name">Direction</span><span class="slide__val" data-s="dir-text"></span>
        <input type="range" data-s="dir" min="0" max="355" step="5" /></label>
      <label class="check-inline"><input type="checkbox" data-s="moves" /> Travels with the wind while it is kept going</label>
      <div class="shape__two"><button type="button" data-s="copy">Copy</button><button type="button" data-s="remove">Remove</button></div>
    </div>`;
  }

  private write(find: string, r: Slider, x: number): void {
    const el = this.root.querySelector(find) as HTMLInputElement | null;
    if (!el) return;
    if (Number(el.value) !== x) el.value = String(x);
    const text = el.parentElement!.querySelector(".slide__val") as HTMLElement;
    text.textContent = unitText(r, x);
    text.classList.toggle("shape__own", x !== r.start && el.dataset.tune !== undefined);
  }
}

/** Side of a drawn front with the warm or moist air, on the map: 1 is right of its direction. */
function warmSide(p: Piece): number {
  const sign = p.lat < 0 ? -1 : 1;
  const leftIs = ((p.dir - 90) * Math.PI) / 180;
  const left = sign * Math.cos(leftIs) * 1.0001 - 0.7 * Math.sin(leftIs) >= 0 ? 1 : -1;
  return left * ((p.kind === "dryline" ? p.v.humid : p.v.contrast) < 0 ? -1 : 1);
}

function slider(r: Slider, kind: "tune" | "value"): string {
  return `<label class="slide"${r.title ? ` title="${r.title}"` : ""}><span class="slide__name">${r.label}</span><span class="slide__val"></span>
    <input type="range" data-${kind}="${r.key}" min="${r.min}" max="${r.max}" step="${r.step}" value="${r.start}" /></label>`;
}

function press(btn: HTMLButtonElement, on: boolean): void {
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", String(on));
}
