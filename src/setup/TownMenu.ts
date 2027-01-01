/** The menu that opens for one city: a plan of it to drag suburbs around on, and its settings. */
import { census, drawTowns, label, mapPlan, type MapScale, SUBURB_COLOURS } from "../town/drawMap";
import {
  MAX_RADIUS,
  MIN_RADIUS,
  SUBURB_HINTS,
  SUBURB_KINDS,
  SUBURB_NAMES,
  TOWN_SIZES,
  TOWN_STYLES,
  dice,
  placeName,
  usualSuburbs,
  usualTallest,
  type RoadSpec,
  type Suburb,
  type SuburbKind,
  type TownSpec,
} from "../town/specs";
import { button, check, choice, condition, make, metres, percent, slider, words, type Field } from "./fields";

export interface TownMenuHost {
  mapW: number;
  mapH: number;
  roads: readonly RoadSpec[];
  /** Before the first change since the menu opened. */
  before(): void;
  changed(): void;
  remove(): void;
  closed(): void;
}

const MOST_SUBURBS = 24;

export class TownMenu {
  private readonly dialog = make("dialog", "town-menu");
  private readonly canvas = make("canvas");
  private readonly facts = make("p", "town-menu__facts");
  private readonly list = make("div", "town-menu__suburbs");
  private readonly detail = make("div", "town-menu__suburb");
  private readonly fields: Field[] = [];
  private suburbFields: Field[] = [];
  private picked: number | null = null;
  private touched = false;
  private queued = false;
  private drag: { id: number; how: "move" | "size"; dx: number; dy: number } | null = null;

  constructor(private readonly town: TownSpec, private readonly host: TownMenuHost) {
    const t = town;
    const d = this.dialog;
    d.setAttribute("aria-label", "City settings");
    const group = (name: string, ...items: (Field | HTMLElement)[]) => {
      const g = make("section", "land-group");
      g.append(make("h2", "", name));
      for (const i of items) {
        if (i instanceof HTMLElement) g.append(i);
        else {
          this.fields.push(i);
          g.append(i.root);
        }
      }
      return g;
    };
    const slide = (name: string, range: [number, number, number], show: (v: number) => string, key: "turn" | "spacing" | "tallest" | "density" | "trees" | "cars" | "quality") =>
      slider(name, range, show, () => t[key], (v) => this.edit(() => (t[key] = v)));

    const sizes = make("div", "land-grid");
    for (const [name, r] of TOWN_SIZES)
      sizes.append(
        button(name, () =>
          this.edit(() => {
            t.radius = this.fit(r);
            t.tallest = usualTallest(t.radius);
            t.suburbs = usualSuburbs(t.radius, t.seed);
            this.picked = null;
          }, true),
        ),
      );
    const most = this.fit(MAX_RADIUS);
    // The slider runs by shares, as a village needs finer steps than a big city.
    const span = Math.log(Math.max(most, MIN_RADIUS + 1) / MIN_RADIUS);
    const size = slider("Size", [0, 1, 0.01], () => `${metres(2 * t.radius)} across`, () => Math.log(t.radius / MIN_RADIUS) / span, (v) =>
      this.edit(() => {
        const r = Math.round((MIN_RADIUS * Math.exp(v * span)) / 10) * 10;
        const k = r / t.radius;
        t.radius = r;
        for (const s of t.suburbs) {
          s.x *= k;
          s.y *= k;
          s.radius = Math.max(60, s.radius * k);
        }
      }),
    );
    const settings = make("div", "town-menu__settings");
    settings.append(
      group(
        "City",
        words("Name", () => t.name, (v) => this.edit(() => (t.name = v))),
        sizes,
        size,
        choice("Street layout", [["grid", "Grid"], ["organic", "Winding"], ["radial", "Rings and spokes"]], () => t.layout, (v) => this.edit(() => (t.layout = v))),
        slide("Turn", [-45, 45, 1], (v) => `${v}°`, "turn"),
        slide("Distance between main streets", [280, 800, 10], metres, "spacing"),
      ),
      group(
        "Buildings",
        slide("Tallest tower", [8, 400, 2], metres, "tallest"),
        slide("Built up", [0.2, 1, 0.02], percent, "density"),
        choice("Style", TOWN_STYLES, () => t.style, (v) => this.edit(() => (t.style = v))),
        choice("Outside the suburbs", SUBURB_KINDS.map((k) => [k, SUBURB_NAMES[k]] as const), () => t.base, (v) => this.edit(() => (t.base = v))),
      ),
      group(
        "Streets",
        slide("Road condition", [0, 1, 0.05], condition, "quality"),
        slide("Trees", [0, 1, 0.05], percent, "trees"),
        slide("Parked cars", [0, 1, 0.05], percent, "cars"),
        check("Street lights", () => t.streetlights, (v) => this.edit(() => (t.streetlights = v))),
        check("Sidewalks", () => t.sidewalks, (v) => this.edit(() => (t.sidewalks = v))),
      ),
    );

    const add = make("select");
    add.setAttribute("aria-label", "Add a suburb");
    add.append(new Option("Add a suburb…", ""));
    for (const k of SUBURB_KINDS) add.append(new Option(SUBURB_NAMES[k], k));
    add.addEventListener("change", () => {
      if (add.value) this.addSuburb(add.value as SuburbKind);
      add.value = "";
    });
    const side = make("section", "land-group town-menu__side");
    side.append(make("h2", "", "Suburbs"), this.list, add, this.detail);

    const plan = make("div", "town-menu__plan");
    plan.append(this.canvas, this.facts);
    const body = make("div", "town-menu__body");
    body.append(settings, plan, side);

    const foot = make("div", "town-menu__foot");
    const remove = button("Delete city", () => {
      this.host.remove();
      this.dialog.close();
    });
    remove.className = "danger";
    const reroll = button(
      "New random layout",
      () =>
        this.edit(() => {
          t.seed = Math.floor(Math.random() * 1e6);
          t.suburbs = usualSuburbs(t.radius, t.seed);
          this.picked = null;
        }, true),
      "Other streets, buildings and suburbs with the same settings",
    );
    const done = button("Done", () => this.dialog.close());
    done.className = "primary";
    foot.append(remove, reroll, done);
    d.append(body, foot);

    d.addEventListener("close", () => {
      d.remove();
      window.removeEventListener("resize", this.draw);
      this.host.closed();
    });
    // The page behind has shortcuts of its own.
    d.addEventListener("keydown", (e) => e.stopPropagation());
    this.canvas.addEventListener("pointerdown", this.down);
    this.canvas.addEventListener("pointermove", this.move);
    this.canvas.addEventListener("pointerup", () => (this.drag = null));
    this.canvas.addEventListener("pointercancel", () => (this.drag = null));
    window.addEventListener("resize", this.draw);
  }

  open(): void {
    document.body.append(this.dialog);
    this.dialog.showModal();
    this.sync();
    this.draw();
  }

  /** The largest radius that still suits this map. */
  private fit(r: number): number {
    return Math.min(r, Math.max(MIN_RADIUS + 50, 0.48 * Math.min(this.host.mapW, this.host.mapH)));
  }

  private edit(change: () => void, all = false): void {
    if (!this.touched) {
      this.touched = true;
      this.host.before();
    }
    change();
    if (all) this.sync();
    this.draw();
    this.host.changed();
  }

  private sync(): void {
    for (const f of this.fields) f.sync();
    this.list.replaceChildren(
      ...this.town.suburbs.map((s) => {
        const b = button("", () => this.pick(this.picked === s.id ? null : s.id), SUBURB_HINTS[s.kind]);
        const dot = make("i");
        dot.style.background = SUBURB_COLOURS[s.kind];
        b.append(dot, make("span", "", s.name || SUBURB_NAMES[s.kind]), make("small", "", SUBURB_NAMES[s.kind]));
        b.classList.toggle("active", s.id === this.picked);
        b.setAttribute("aria-pressed", String(s.id === this.picked));
        return b;
      }),
    );
    this.syncDetail();
  }

  private pick(id: number | null): void {
    this.picked = id;
    this.sync();
    this.draw();
  }

  private chosen(): Suburb | undefined {
    return this.town.suburbs.find((s) => s.id === this.picked);
  }

  private syncDetail(): void {
    const s = this.chosen();
    this.detail.replaceChildren();
    this.suburbFields = [];
    if (!s) {
      this.detail.append(make("p", "hint", "Pick a suburb to change it, or drag it on the plan. Drag its rim to resize it."));
      return;
    }
    const hint = make("p", "hint", SUBURB_HINTS[s.kind]);
    this.suburbFields = [
      words("Name", () => s.name, (v) => this.edit(() => (s.name = v))),
      choice("Kind", SUBURB_KINDS.map((k) => [k, SUBURB_NAMES[k]] as const), () => s.kind, (v) => this.edit(() => (s.kind = v), true)),
      slider("Size", [60, Math.max(300, Math.round(this.town.radius * 0.8)), 10], (v) => `${metres(2 * v)} across`, () => s.radius, (v) => this.edit(() => (s.radius = v))),
      slider("Building height", [0.3, 2, 0.05], percent, () => s.height, (v) => this.edit(() => (s.height = v))),
      slider("Built up", [0.2, 1, 0.02], percent, () => s.density, (v) => this.edit(() => (s.density = v))),
    ];
    this.detail.append(
      hint,
      ...this.suburbFields.map((f) => f.root),
      button("Remove suburb", () =>
        this.edit(() => {
          this.town.suburbs = this.town.suburbs.filter((o) => o !== s);
          this.picked = null;
        }, true),
      ),
    );
    for (const f of this.suburbFields) f.sync();
  }

  private addSuburb(kind: SuburbKind): void {
    const t = this.town;
    if (t.suburbs.length >= MOST_SUBURBS) return;
    this.edit(() => {
      const id = 1 + Math.max(0, ...t.suburbs.map((s) => s.id));
      // Where the others leave most room.
      const rnd = dice(id * 97 + t.seed);
      const radius = Math.round(Math.max(90, t.radius * 0.18));
      let best = { x: 0, y: 0, free: -Infinity };
      for (let k = 0; k < 60; k++) {
        const a = rnd() * Math.PI * 2;
        const r = Math.sqrt(rnd()) * t.radius * 0.82;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        const free = Math.min(t.radius, ...t.suburbs.map((s) => Math.hypot(s.x - x, s.y - y) - s.radius));
        if (free > best.free) best = { x, y, free };
      }
      t.suburbs.push({ id, name: placeName(rnd), kind, x: best.x, y: best.y, radius, height: 1, density: 1 });
      this.picked = id;
    }, true);
  }

  // The plan ------------------------------------------------------------------

  /** Pixels in a metre, and the size of the plan. */
  private view(): { k: number; size: number } {
    const size = this.canvas.clientWidth || 300;
    return { k: size / (2 * this.town.radius * 1.12), size };
  }

  private place(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const { k, size } = this.view();
    return { x: (e.clientX - r.left - size / 2) / k, y: (size / 2 - (e.clientY - r.top)) / k };
  }

  private under(p: { x: number; y: number }): { s: Suburb; how: "move" | "size" } | null {
    const rim = 8 / this.view().k;
    const now = this.chosen();
    if (now && Math.abs(Math.hypot(p.x - now.x, p.y - now.y) - now.radius) < rim) return { s: now, how: "size" };
    let best: { s: Suburb; how: "move" } | null = null;
    let near = 1;
    for (const s of this.town.suburbs) {
      const d = Math.hypot(p.x - s.x, p.y - s.y) / s.radius;
      if (d < near) {
        near = d;
        best = { s, how: "move" };
      }
    }
    return best;
  }

  private readonly down = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    const p = this.place(e);
    const hit = this.under(p);
    this.pick(hit ? hit.s.id : null);
    if (!hit) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.drag = { id: hit.s.id, how: hit.how, dx: hit.s.x - p.x, dy: hit.s.y - p.y };
  };

  private readonly move = (e: PointerEvent): void => {
    const p = this.place(e);
    const drag = this.drag;
    if (!drag) {
      const hit = this.under(p);
      this.canvas.style.cursor = !hit ? "default" : hit.how === "size" ? "nwse-resize" : "grab";
      return;
    }
    const s = this.town.suburbs.find((o) => o.id === drag.id);
    if (!s) return;
    this.edit(() => {
      if (drag.how === "size") s.radius = Math.round(Math.min(this.town.radius * 0.8, Math.max(60, Math.hypot(p.x - s.x, p.y - s.y))));
      else {
        const x = p.x + drag.dx;
        const y = p.y + drag.dy;
        const far = Math.max(1, Math.hypot(x, y) / this.town.radius);
        s.x = x / far;
        s.y = y / far;
      }
    });
    for (const f of this.suburbFields) f.sync();
  };

  private readonly draw = (): void => {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      if (this.dialog.isConnected) this.paint();
    });
  };

  private paint(): void {
    const { mapW, mapH, roads } = this.host;
    const t = this.town;
    const { k, size } = this.view();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.canvas.width !== Math.round(size * dpr)) this.canvas.width = this.canvas.height = Math.round(size * dpr);
    const ctx = this.canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#4b6442";
    ctx.fillRect(0, 0, size, size);
    const plan = mapPlan([t], roads, mapW, mapH);
    const midX = (t.x - 0.5) * mapW;
    const midZ = (0.5 - t.y) * mapH;
    const at: MapScale = { x: (m) => (m - midX) * k + size / 2, y: (m) => (m - midZ) * k + size / 2, k };
    drawTowns(ctx, plan, at);
    for (const s of t.suburbs) {
      const on = s.id === this.picked;
      ctx.beginPath();
      ctx.arc(size / 2 + s.x * k, size / 2 - s.y * k, s.radius * k, 0, Math.PI * 2);
      ctx.lineWidth = on ? 4 : 2.5;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
      ctx.stroke();
      ctx.lineWidth = on ? 2.5 : 1.2;
      ctx.strokeStyle = on ? "#8cc8f2" : "rgba(255, 255, 255, 0.75)";
      ctx.stroke();
    }
    for (const s of t.suburbs) label(ctx, s.name || SUBURB_NAMES[s.kind], size / 2 + s.x * k, size / 2 - s.y * k, s.id === this.picked ? 13 : 12);
    const { people, streetKm } = census(plan, t, 0);
    const round = people < 1000 ? 50 : people < 20000 ? 500 : 5000;
    this.facts.textContent = `About ${(Math.round(people / round) * round).toLocaleString("en")} people, ${Math.round(streetKm).toLocaleString("en")} km of streets`;
  }
}
