/** Cities and roads on the land map: placing, drawing, dragging, and the settings of roads. */
import { drawTowns, label, mapPlan, mapScale } from "../town/drawMap";
import { roadLine } from "../town/plan";
import {
  MAX_ROADS,
  MAX_ROAD_POINTS,
  MAX_TOWNS,
  MIN_RADIUS,
  ROAD_KINDS,
  ROAD_TYPES,
  newRoad,
  newTown,
  type RoadKind,
  type RoadSpec,
  type TownSpec,
} from "../town/specs";
import { TownMenu } from "./TownMenu";
import { button, check, choice, condition, make, metres, slider, words, type Field } from "./fields";

export type BuildTool = "town" | "road";
export interface Spot {
  x: number;
  y: number;
}

export interface BuildHost {
  /** Before a change, so it can be undone. */
  remember(): void;
  /** After a finished change. */
  changed(): void;
  draw(): void;
}

const copy = <T>(v: T): T => structuredClone(v);
const nextId = (all: readonly { id: number }[]): number => 1 + Math.max(0, ...all.map((o) => o.id));
/** Pixels within which a click counts as on something. */
const REACH = 9;

export class BuildTools {
  towns: TownSpec[] = [];
  roads: RoadSpec[] = [];
  /** Settings of the picked road, or of the next one. */
  readonly panel = make("div", "build-panel");
  readonly townPanel = make("div", "build-panel");
  private mapW = 64000;
  private mapH = 64000;
  private next: RoadSpec = newRoad(0, "road");
  /** The road being drawn. */
  private draft: RoadSpec | null = null;
  private picked: number | null = null;
  private mode: "draw" | "edit" = "draw";
  private hover: Spot | null = null;
  private drag:
    | { sort: "town"; id: number; dx: number; dy: number; from: Spot; moved: boolean }
    | { sort: "point"; id: number; index: number; moved: boolean }
    | null = null;
  private fields: Field[] = [];
  /** Size of the map on screen, pixels. */
  private w = 600;

  constructor(private readonly host: BuildHost) {
    this.syncTownPanel();
    this.syncPanel();
  }

  get any(): boolean {
    return this.towns.length > 0 || this.roads.length > 0;
  }

  setExtent(eastM: number, northM: number): void {
    this.mapW = eastM;
    this.mapH = northM;
  }

  set(towns: readonly TownSpec[], roads: readonly RoadSpec[]): void {
    this.towns = copy([...towns]);
    this.roads = copy([...roads]);
    this.draft = null;
    this.drag = null;
    if (!this.road()) this.picked = null;
    this.syncPanel();
    this.syncTownPanel();
  }

  copy(): { towns: TownSpec[]; roads: RoadSpec[] } {
    return { towns: copy(this.towns), roads: copy(this.roads) };
  }

  /** Another tool was picked. */
  leave(): void {
    this.finish();
    this.drag = null;
    this.hover = null;
  }

  // Places --------------------------------------------------------------------

  /** Pixels between two places. */
  private apart(a: Spot, b: Spot): number {
    return Math.hypot(a.x - b.x, a.y - b.y) * this.w;
  }

  private townAt(p: Spot): TownSpec | null {
    let best: TownSpec | null = null;
    let near = 1;
    for (const t of this.towns) {
      const d = Math.hypot((p.x - t.x) * this.mapW, (p.y - t.y) * this.mapH) / Math.max(t.radius, (REACH * this.mapW) / this.w);
      if (d < near) {
        near = d;
        best = t;
      }
    }
    return best;
  }

  /** The nearest place on a road, and after which of its points it lies. */
  private onRoad(r: RoadSpec, p: Spot): { at: Spot; px: number; after: number } {
    const line = roadLine(r.points, r.curve, this.mapW, this.mapH, 60);
    let best = { at: p, px: Infinity, after: 0 };
    const marks = r.points.map((q) => [(q.x - 0.5) * this.mapW, (0.5 - q.y) * this.mapH]);
    let after = 0;
    for (let q = 2; q < line.length; q += 2) {
      const a = { x: line[q - 2] / this.mapW + 0.5, y: 0.5 - line[q - 1] / this.mapH };
      const b = { x: line[q] / this.mapW + 0.5, y: 0.5 - line[q + 1] / this.mapH };
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const t = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / Math.max(1e-18, dx * dx + dy * dy)));
      const at = { x: a.x + dx * t, y: a.y + dy * t };
      const px = this.apart(at, p);
      if (px < best.px) best = { at, px, after };
      const m = marks[after + 1];
      if (m && after + 2 < marks.length && Math.hypot(line[q] - m[0], line[q + 1] - m[1]) < 0.5) after++;
    }
    return best;
  }

  /** Pulls a place onto a point, a city's middle or a road close by. */
  private snap(p: Spot, except: number | null = null): Spot {
    let best = p;
    let near = REACH + 1;
    const take = (q: Spot, extra = 0) => {
      const d = this.apart(p, q) + extra;
      if (d < near) {
        near = d;
        best = { x: q.x, y: q.y };
      }
    };
    for (const r of this.roads) if (r.id !== except) for (const q of r.points) take(q, -2);
    for (const t of this.towns) take(t);
    if (best === p) for (const r of this.roads) if (r.id !== except) take(this.onRoad(r, p).at);
    return best;
  }

  private road(): RoadSpec | undefined {
    return this.roads.find((r) => r.id === this.picked);
  }

  // Pointer and keys ----------------------------------------------------------

  down(tool: BuildTool, p: Spot, w: number): void {
    this.w = w;
    if (tool === "town") {
      const t = this.townAt(p);
      if (t) this.drag = { sort: "town", id: t.id, dx: t.x - p.x, dy: t.y - p.y, from: p, moved: false };
      else this.placeTown(p);
      return;
    }
    if (this.mode === "draw") {
      const at = this.snap(p);
      const d = this.draft;
      if (!d) {
        if (this.roads.length >= MAX_ROADS) return;
        this.draft = { ...copy(this.next), id: nextId(this.roads), points: [at] };
        this.picked = null;
      } else if (this.apart(d.points[d.points.length - 1], p) < 5) this.finish();
      else if (d.points.length < MAX_ROAD_POINTS) d.points.push(at);
      this.syncPanel();
      this.host.draw();
      return;
    }
    const r = this.road();
    if (r) {
      const index = r.points.findIndex((q) => this.apart(q, p) < REACH);
      if (index >= 0) {
        this.drag = { sort: "point", id: r.id, index, moved: false };
        return;
      }
      const on = this.onRoad(r, p);
      if (on.px < REACH && r.points.length < MAX_ROAD_POINTS) {
        this.host.remember();
        r.points.splice(on.after + 1, 0, on.at);
        this.drag = { sort: "point", id: r.id, index: on.after + 1, moved: true };
        this.host.draw();
        return;
      }
    }
    let best: number | null = null;
    let near = REACH;
    for (const o of this.roads) {
      const { px } = this.onRoad(o, p);
      if (px < near) {
        near = px;
        best = o.id;
      }
    }
    this.picked = best;
    this.syncPanel();
    this.host.draw();
  }

  move(p: Spot | null, w: number): void {
    this.w = w;
    this.hover = p;
    const d = this.drag;
    if (!d || !p) return;
    if (d.sort === "town") {
      if (!d.moved && this.apart(p, d.from) < 4) return;
      if (!d.moved) this.host.remember();
      d.moved = true;
      const t = this.towns.find((o) => o.id === d.id);
      if (!t) return;
      t.x = Math.min(1, Math.max(0, p.x + d.dx));
      t.y = Math.min(1, Math.max(0, p.y + d.dy));
      return;
    }
    const r = this.roads.find((o) => o.id === d.id);
    if (!r) return;
    if (!d.moved) this.host.remember();
    d.moved = true;
    r.points[d.index] = this.snap(p, r.id);
  }

  up(): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (d.moved) this.host.changed();
    else if (d.sort === "town") {
      const t = this.towns.find((o) => o.id === d.id);
      if (t) this.openTown(t);
    }
  }

  /** True when the key did something. */
  key(tool: BuildTool, key: string): boolean {
    if (tool !== "road") return false;
    const d = this.draft;
    if (d) {
      if (key === "Enter") this.finish();
      else if (key === "Escape") this.draft = null;
      else if (key === "Backspace" || key === "Delete") {
        d.points.pop();
        if (!d.points.length) this.draft = null;
      } else return false;
    } else if ((key === "Delete" || key === "Backspace") && this.road()) this.removeRoad();
    else if (key === "Escape" && this.picked !== null) this.picked = null;
    else return false;
    this.syncPanel();
    this.host.draw();
    return true;
  }

  private finish(): void {
    const d = this.draft;
    if (!d) return;
    this.draft = null;
    if (d.points.length > 1) {
      this.host.remember();
      this.roads.push(d);
      this.picked = d.id;
      this.host.changed();
    }
    this.syncPanel();
  }

  private removeRoad(): void {
    const r = this.road();
    if (!r) return;
    this.host.remember();
    this.roads = this.roads.filter((o) => o !== r);
    this.picked = null;
    this.syncPanel();
    this.host.changed();
  }

  // Cities --------------------------------------------------------------------

  private placeTown(p: Spot): void {
    if (this.towns.length >= MAX_TOWNS) return;
    const room = 0.3 * Math.min(this.mapW, this.mapH);
    const t = newTown(nextId(this.towns), p.x, p.y, Math.max(MIN_RADIUS, Math.min(1300, Math.round(room))));
    this.host.remember();
    this.towns.push(t);
    this.host.changed();
    this.syncTownPanel();
    this.openTown(t, false);
  }

  private openTown(t: TownSpec, remember = true): void {
    new TownMenu(t, {
      mapW: this.mapW,
      mapH: this.mapH,
      roads: this.roads,
      // Placing a city and setting it up is one step to undo.
      before: () => remember && this.host.remember(),
      changed: () => this.host.draw(),
      remove: () => {
        if (remember) this.host.remember();
        this.towns = this.towns.filter((o) => o !== t);
      },
      closed: () => {
        this.syncTownPanel();
        this.host.changed();
      },
    }).open();
  }

  private syncTownPanel(): void {
    const list = make("div", "town-menu__suburbs");
    for (const t of this.towns) {
      const b = button("", () => this.openTown(t), "Open the menu of this city");
      b.append(make("span", "", t.name || "City"), make("small", "", `${metres(2 * t.radius)} across`));
      list.append(b);
    }
    this.townPanel.replaceChildren(list);
    if (this.towns.length > 1)
      this.townPanel.append(button("Connect the cities with highways", () => this.connect(), "Draws highways so that every city can be reached"));
  }

  /** Highways along the shortest network that reaches every city. */
  private connect(): void {
    const T = this.towns;
    const far = (a: TownSpec, b: TownSpec) => Math.hypot((a.x - b.x) * this.mapW, (a.y - b.y) * this.mapH);
    const joined = [T[0]];
    const left = T.slice(1);
    const has = (a: TownSpec, b: TownSpec) =>
      this.roads.some((r) => [a, b].every((t) => [r.points[0], r.points[r.points.length - 1]].some((p) => Math.hypot(p.x - t.x, p.y - t.y) < 1e-6)));
    this.host.remember();
    while (left.length) {
      let best: [TownSpec, TownSpec] = [joined[0], left[0]];
      for (const a of joined) for (const b of left) if (far(a, b) < far(...best)) best = [a, b];
      const [a, b] = best;
      joined.push(b);
      left.splice(left.indexOf(b), 1);
      if (has(a, b) || this.roads.length >= MAX_ROADS) continue;
      // A gentle bend, as real highways have.
      const side = (b.id % 2 ? 1 : -1) * 0.05;
      const mid = { x: (a.x + b.x) / 2 + ((b.y - a.y) * this.mapH * side) / this.mapW, y: (a.y + b.y) / 2 - ((b.x - a.x) * this.mapW * side) / this.mapH };
      this.roads.push({ ...newRoad(nextId(this.roads), "highway", [{ x: a.x, y: a.y }, mid, { x: b.x, y: b.y }]), name: `${a.name} to ${b.name}` });
    }
    this.host.changed();
  }

  // Road settings -------------------------------------------------------------

  private syncPanel(): void {
    const panel = this.panel;
    const now = this.road();
    const r = this.draft ?? now ?? this.next;
    const edit = (change: (r: RoadSpec) => void, all = false) => {
      if (now && !this.draft) this.host.remember();
      change(r);
      // The next road starts out like the last one.
      this.next = { ...copy(r), id: 0, name: "", points: [] };
      if (all) this.syncPanel();
      if (now && !this.draft) this.host.changed();
      else this.host.draw();
    };
    const modes = make("div", "seg seg--fill");
    for (const [id, name] of [["draw", "Draw"], ["edit", "Change"]] as const) {
      const b = button(name, () => {
        this.finish();
        this.mode = id;
        this.syncPanel();
        this.host.draw();
      });
      b.classList.toggle("active", this.mode === id);
      b.setAttribute("aria-pressed", String(this.mode === id));
      modes.append(b);
    }
    const kinds = make("div", "land-grid");
    for (const k of ROAD_KINDS) {
      const b = button(ROAD_TYPES[k].name, () => edit((o) => Object.assign(o, { ...newRoad(o.id, k as RoadKind, o.points), name: o.name, curve: o.curve }), true), ROAD_TYPES[k].hint);
      b.classList.toggle("active", r.kind === k);
      b.setAttribute("aria-pressed", String(r.kind === k));
      kinds.append(b);
    }
    const type = ROAD_TYPES[r.kind];
    const sides = [["none", "None"], ["one", "One side"], ["both", "Both sides"]] as const;
    const S = (name: string, range: [number, number, number], show: (v: number) => string, key: "curve" | "lanes" | "laneWidth" | "lightGap" | "quality") =>
      slider(name, range, show, () => r[key], (v) => edit((o) => (o[key] = v)));
    const f: Field[] = [];
    if (now) f.push(words("Name", () => r.name, (v) => edit((o) => (o.name = v))));
    f.push(S("Curve", [0, 1, 0.05], (v) => (v < 0.05 ? "Straight" : v < 0.6 ? "Slight" : "Flowing"), "curve"));
    if (type.rank >= 2) f.push(S("Lanes", [1, 10, 1], String, "lanes"));
    f.push(S("Lane width", [2, 4.5, 0.1], (v) => `${v.toFixed(1)} m`, "laneWidth"));
    f.push(S("Condition", [0, 1, 0.05], condition, "quality"));
    f.push(choice("Street lights", sides, () => r.lights, (v) => edit((o) => (o.lights = v), true)));
    if (r.lights !== "none") f.push(S("Distance between lights", [15, 100, 5], metres, "lightGap"));
    f.push(choice("Sidewalk", sides, () => r.sidewalk, (v) => edit((o) => (o.sidewalk = v))));
    f.push(choice("Where it meets roads", [["auto", "Automatic"], ["junction", "Intersection"], ["bridge", "Bridge over"]], () => r.crossing, (v) => edit((o) => (o.crossing = v))));
    if (type.medianWidth > 0) f.push(check("Strip between directions", () => r.median, (v) => edit((o) => (o.median = v))));
    if (type.paved) f.push(check("Painted lines", () => r.markings, (v) => edit((o) => (o.markings = v))));
    f.push(check("Guard rails", () => r.barriers, (v) => edit((o) => (o.barriers = v))));
    f.push(check("Trees along it", () => r.trees, (v) => edit((o) => (o.trees = v))));
    this.fields = f;
    const say = this.draft
      ? "Click to add points. Double-click or press Enter to finish, Esc to cancel."
      : this.mode === "draw"
        ? "Click where the road should start. It joins roads and cities it touches."
        : now
          ? "Drag its points to move it. Click the road itself to add a point."
          : "Click a road to change it.";
    panel.replaceChildren(modes, make("p", "hint", say));
    if (this.mode === "draw" || now) {
      panel.append(kinds, make("p", "hint", type.hint), ...f.map((o) => o.root));
      if (now) {
        const b = button("Delete road", () => this.removeRoad());
        b.className = "danger";
        panel.append(b);
      }
    }
    for (const o of this.fields) o.sync();
  }

  // Drawing -------------------------------------------------------------------

  /** On a map `w` pixels wide and high; `tool`: the tool in hand, for handles. */
  paint(ctx: CanvasRenderingContext2D, w: number, tool: BuildTool | null): void {
    this.w = w;
    const at = mapScale(w, w, this.mapW, this.mapH);
    const px = (p: Spot): [number, number] => [p.x * w, (1 - p.y) * w];
    // Streets are laid out again once a drag ends.
    const busy = this.drag?.moved === true;
    const moving = busy && this.drag?.sort === "town" ? this.drag.id : null;
    const towns = this.towns.filter((t) => t.id !== moving);
    if (this.any) drawTowns(ctx, mapPlan(busy && moving === null ? [] : towns, moving === null ? this.roads : [], this.mapW, this.mapH), at);
    const rim = (t: TownSpec, strong: boolean) => {
      ctx.beginPath();
      ctx.arc(...px(t), Math.max(4, t.radius * at.k), 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.5)";
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = strong ? "#8cc8f2" : "rgba(255, 255, 255, 0.7)";
      ctx.stroke();
    };
    if (busy && moving === null) for (const t of this.towns) rim(t, false);
    if (moving !== null) {
      drawTowns(ctx, mapPlan([], this.roads, this.mapW, this.mapH), at);
      for (const t of this.towns) if (t.id === moving) rim(t, true);
    } else if (tool === "town") for (const t of this.towns) rim(t, this.hover !== null && this.townAt(this.hover) === t);
    if (tool === "town" && !this.drag && this.hover && !this.townAt(this.hover)) {
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(...px(this.hover), Math.max(4, 1300 * at.k), 0, Math.PI * 2);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const t of this.towns) {
      const [x, y] = px(t);
      label(ctx, t.name, x, y - Math.max(4, t.radius * at.k) - 9);
    }
    if (tool !== "road") return;
    const d = this.draft;
    if (d) {
      const points = this.hover ? [...d.points, this.snap(this.hover)] : d.points;
      const line = roadLine(points, d.curve, this.mapW, this.mapH);
      ctx.beginPath();
      for (let q = 0; q < line.length; q += 2) ctx.lineTo(at.x(line[q]), at.y(line[q + 1]));
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.lineWidth = 6;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
      ctx.stroke();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#8cc8f2";
      ctx.stroke();
    }
    const knob = (p: Spot, on = false) => {
      ctx.beginPath();
      ctx.arc(...px(p), on ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = on ? "#8cc8f2" : "#ffffff";
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#0b2233";
      ctx.stroke();
    };
    for (const p of (d ?? (this.mode === "edit" ? this.road() : undefined))?.points ?? []) knob(p, this.hover !== null && !d && this.apart(p, this.hover) < REACH);
    if (this.mode === "draw" && this.hover) knob(this.snap(this.hover), true);
  }
}
