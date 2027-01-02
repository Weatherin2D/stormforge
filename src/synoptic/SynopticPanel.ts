/** The synoptic model on screen: its switch, the weather map, and the place of the storm simulation. */
import { clampLat, worldObstacle, wrapLon } from "./area";
import { MONTHS } from "./earth";
import { DEFAULT_KM, kmIndex, MODEL_KM } from "./grids";
import { domainOf, DOMAINS, planBytes, planGrids, type Domain } from "./domains";
import { ShapePanel } from "./ShapePanel";
import { newSeed, type SavedWorld, type SynopticModel } from "./SynopticModel";
import { legendCss, sample, toPixel, toPlace, valueAt, WORLD_LAYERS, WorldPainter, type WorldLayer, type WorldView } from "./worldMap";

export interface Place {
  lon: number;
  lat: number;
}

export interface SynopticPanelOptions {
  model: SynopticModel;
  /** Inside the running simulation: the weather follows the storm clock and the place is fixed. */
  live: boolean;
  onToggle?: (on: boolean) => void;
  onPlace?: (place: Place) => void;
  /** The weather ran on to another hour of the day at the place. */
  onHour?: (hour: number) => void;
  /** The air at the place is another than before, and can be asked for. */
  onAir?: () => void;
}

/** Hours that the clock of the weather may be off from the start time of the run: its slider has steps of a quarter. */
const CLOCK_SLACK = 0.13;
/** Hours from b to a, the short way round the clock. */
const hoursApart = (a: number, b: number) => ((((a - b) % 24) + 36) % 24) - 12;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Where a first run lies in each hemisphere: the storm belts of North America and Australia. */
const FIRST_PLACE = { north: { lon: -97, lat: 36 }, south: { lon: 150, lat: -34 } };

export class SynopticPanel {
  readonly root: HTMLElement;
  on = false;
  place: Place = { ...FIRST_PLACE.south };
  /** Size of the storm simulation, km. */
  private size = { x: 64, y: 64 };
  private seed = newSeed();
  private hours = 0;
  private calm = false;
  private month = 11;
  private km = DEFAULT_KM;
  /** The continent or region with finer cells, or "". */
  private domain = "";
  /** Hour of the day at the place when the run starts. */
  private hour = 15;
  /** Hours of weather at the storm's clock, which moves the date while a run goes on. */
  private liveHours: number | null = null;
  private wrapped = false;
  private readonly model: SynopticModel;
  private readonly live: boolean;
  private layer: WorldLayer = "rain";
  private arrows = false;
  private readonly shaping: ShapePanel;
  private readonly painter = new WorldPainter();
  private view: WorldView = { lon: 150, lat: -42, zoom: 0 };
  private readonly canvas: HTMLCanvasElement;
  private shown = false;
  private drawAsked = false;
  private startTimer = 0;
  private airAt = "";
  private locked = false;
  private readonly unlisten: () => void;
  private readonly ro: ResizeObserver;

  constructor(private readonly opts: SynopticPanelOptions) {
    this.model = opts.model;
    this.live = opts.live;
    this.root = document.createElement("div");
    this.root.className = "world";
    this.root.innerHTML = `
      <div class="world__head">
        <label class="switch">
          <input type="checkbox" role="switch" data-w="on" />
          <span class="switch__track" aria-hidden="true"></span>
          <span>Synoptic model</span>
        </label>
        <span class="world__state" data-w="state" aria-live="polite"></span>
      </div>
      <p class="hint" data-w="about"></p>
      <div data-w="body" hidden>
        <div class="world__bar">
          <div class="seg" role="group" aria-label="Map layer">
            ${WORLD_LAYERS.map((l) => `<button type="button" data-layer="${l.id}" title="${l.title}">${l.label}</button>`).join("")}
          </div>
          <button type="button" data-w="arrows" aria-pressed="false" title="Wind near the ground, or high up on the Upper air layer">Wind</button>
        </div>
        ${opts.live ? "" : `
        <div class="world__grid">
          <label class="world__domain">
            <span class="slide__name">Domain</span>
            <select data-w="domain">
              <option value="">Whole hemisphere</option>
              ${(["continent", "region"] as const).map((kind) => `
              <optgroup label="${kind === "continent" ? "Continents" : "Regions"}">
                ${DOMAINS.filter((d) => d.kind === kind).map((d) => `<option value="${d.id}">${d.label}</option>`).join("")}
              </optgroup>`).join("")}
            </select>
          </label>
          <label class="slide">
            <span class="slide__name">Resolution</span>
            <span class="slide__val" data-w="km-val"></span>
            <input type="range" data-w="km" min="0" max="${MODEL_KM.length - 1}" step="1" />
          </label>
          <p class="hint" data-w="km-hint"></p>
        </div>`}
        <div class="world__work">
        <div class="world__map">
          <canvas data-w="map" tabindex="0" aria-label="Weather map of the world. Drag to move, scroll to zoom${opts.live ? "" : ", click to choose the place of the simulation"}."></canvas>
          <div class="world__wait" data-w="wait" hidden>
            <span data-w="wait-text">Growing highs and lows</span>
            <div class="world__track"><div data-w="wait-bar"></div></div>
          </div>
          <div class="world__legend">
            <div data-w="legend"></div>
            <div class="world__ticks" data-w="ticks"></div>
          </div>
        </div>
        <div data-w="shape"></div>
        </div>
        <div class="world__bar">
          ${opts.live ? "" : `
          <button type="button" data-w="play" title="Let the weather run until it looks right">Run the weather</button>
          <button type="button" data-w="new" title="Start again with other highs and lows">New weather</button>
          <button type="button" data-w="calm" title="An empty sky without highs and lows, to fill with your own">Empty sky</button>
          <button type="button" data-w="find" title="Move your area to where storms are most likely right now">Find storm weather</button>
          <div class="seg" role="group" aria-label="Hemisphere">
            <button type="button" data-half="north">North</button>
            <button type="button" data-half="south">South</button>
          </div>`}
          <button type="button" data-w="centre" title="Show your area in the middle of the map">Show my area</button>
        </div>
        <dl class="world__here" data-w="here"></dl>
      </div>`;
    this.canvas = this.get("map") as HTMLCanvasElement;
    this.shaping = new ShapePanel({ model: this.model, live: this.live, place: () => this.place, redraw: () => this.ask() });
    this.get("shape").append(this.shaping.root);
    (this.get("on") as HTMLInputElement).addEventListener("change", (e) => {
      const on = (e.target as HTMLInputElement).checked;
      // In a running simulation the app switches, since the air has to follow.
      if (!this.live) this.setOn(on);
      this.opts.onToggle?.(on);
    });
    this.root.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
      if (!btn || this.shaping.root.contains(btn)) return;
      if (btn.dataset.layer) this.layer = btn.dataset.layer as WorldLayer;
      else if (btn.dataset.half) this.setHalf(btn.dataset.half === "south");
      else if (btn.dataset.w === "arrows") this.arrows = !this.arrows;
      else if (btn.dataset.w === "play") this.model.play(!this.model.playing);
      else if (btn.dataset.w === "new") this.renew(false);
      else if (btn.dataset.w === "calm") this.renew(true);
      else if (btn.dataset.w === "find") this.findStorms();
      else if (btn.dataset.w === "centre") {
        // While a storm runs, close enough to see its rain in the weather around it.
        const deg = Math.max(this.size.x, this.size.y) / 111;
        if (this.live) this.view.zoom = Math.max(this.view.zoom, Math.min(this.canvas.clientWidth, this.canvas.clientHeight) / (4 * deg));
        this.fit();
        this.centre();
      }
      this.refresh();
    });
    const km = this.root.querySelector<HTMLInputElement>('[data-w="km"]');
    km?.addEventListener("input", () => {
      this.km = MODEL_KM[Number(km.value)];
      this.startSoon();
      this.refresh();
    });
    const domain = this.root.querySelector<HTMLSelectElement>('[data-w="domain"]');
    domain?.addEventListener("change", () => this.setDomain(domain.value));
    this.bindMap();
    this.unlisten = this.model.listen(() => this.refresh());
    this.ro = new ResizeObserver(() => this.ask());
    this.ro.observe(this.canvas);
    this.refresh();
  }

  dispose(): void {
    this.show(false);
    this.unlisten();
    this.ro.disconnect();
    this.root.remove();
  }

  private get(name: string): HTMLElement {
    return this.root.querySelector(`[data-w="${name}"]`) as HTMLElement;
  }

  /** On screen or not. Maps are only made for someone who looks. */
  show(on: boolean): void {
    this.shown = on;
    if (on && this.on && !this.live && !this.startTimer) this.start();
    this.model.watch(this, on && this.on);
    if (on) this.ask();
  }

  setOn(on: boolean): void {
    this.on = on;
    (this.get("on") as HTMLInputElement).checked = on;
    if (on) this.start();
    else if (!this.live) this.model.play(false);
    this.airAt = "";
    this.model.watch(this, this.shown && on);
    this.refresh();
  }

  /** Season, size and edges of the simulation as they are set now. */
  setRun(run: { month: number; hour: number; xKm: number; yKm: number; wrapped: boolean }): void {
    this.size = { x: run.xKm, y: run.yKm };
    this.wrapped = run.wrapped;
    if (run.month !== this.month) {
      this.month = run.month;
      this.hours = 0;
      this.startSoon();
    }
    if (Math.abs(hoursApart(run.hour, this.hour)) > CLOCK_SLACK) {
      this.hour = run.hour;
      this.alignSun();
    }
    this.refresh();
  }

  /** A slider passes many values on its way. */
  private startSoon(): void {
    window.clearTimeout(this.startTimer);
    if (this.on) this.startTimer = window.setTimeout(() => this.flush(), 400);
  }

  /** Hour of the day at the place, in the weather of now. */
  private localHour(): number {
    return (((this.model.utc + this.place.lon / 15) % 24) + 24) % 24;
  }

  /** Put the sun of the weather where the start time of the run has it. */
  private alignSun(): void {
    if (this.live || !this.on || !this.model.ready || !this.mine()) return;
    if (Math.abs(hoursApart(this.hour, this.localHour())) > CLOCK_SLACK) this.model.setSun(this.hour - this.place.lon / 15);
  }

  /** Start the weather that was asked for, if that is still to be done. */
  flush(): void {
    if (!this.startTimer) return;
    window.clearTimeout(this.startTimer);
    this.startTimer = 0;
    if (this.on) this.start();
  }

  /** Recorded runs cannot be switched. */
  setLocked(on: boolean): void {
    this.locked = on;
    this.refresh();
  }

  /** The latitude was changed elsewhere. */
  setLatitude(lat: number): void {
    if (Math.abs(lat - this.place.lat) < 0.75) return;
    const south = lat < 0;
    if (south !== this.place.lat < 0) this.setHalf(south, false);
    this.place.lat = clampLat(lat, south);
    this.refresh();
  }

  /** What a save needs to bring this weather back. */
  save(): SavedWorld {
    const hours = this.mine() && this.model.ready ? this.model.hours : this.hours;
    // Rounded down, so that the same step reaches it again.
    return {
      on: this.on, seed: this.seed, hours: Math.floor(hours * 1e4) / 1e4, ...this.place,
      calm: this.calm, script: this.mine() ? this.model.savedScript() : [],
      km: this.km, domain: this.domain, suns: this.mine() ? this.model.suns : [],
      from: this.mine() ? this.model.setup?.from : 0,
    };
  }

  /** Show a saved world, or one that a run has started already. */
  restore(w: SavedWorld, month: number): void {
    this.seed = w.seed;
    this.hours = w.hours;
    this.calm = w.calm === true;
    this.km = w.km ?? DEFAULT_KM;
    this.domain = w.domain ?? "";
    this.month = month;
    this.place = { lon: w.lon, lat: w.lat };
    this.centre();
    if (w.on && !this.live) this.model.begin({ seed: w.seed, south: w.lat < 0, month, hours: w.hours, calm: this.calm, script: w.script ?? [], km: this.km, domain: this.domain, at: this.area(), suns: w.suns ?? [], from: w.from ?? 0 });
    this.setOn(w.on);
  }

  /** The area travels with its storm. */
  moveTo(lon: number, lat: number, hour: number): void {
    // The storm has its own clock, which may run faster, and the weather keeps to it, a little ahead.
    if (Math.abs(hoursApart(hour, this.hour)) > 1 / 60) {
      if (this.model.following) this.liveHours = (this.liveHours ?? this.model.startHours) + hoursApart(hour, this.hour);
      this.hour = hour;
      this.showState();
    }
    if (Math.abs(lon - this.place.lon) + Math.abs(lat - this.place.lat) < 0.01) return;
    this.place = { lon, lat };
    this.refresh();
  }

  /** Why the model cannot drive this run, or nothing. */
  obstacle(): string {
    return worldObstacle(this.wrapped, this.size.x, this.size.y);
  }

  /** On, and the run can use it. */
  get drives(): boolean {
    return this.on && !this.obstacle() && !this.model.failed;
  }

  private mine(): boolean {
    return this.model.has({ seed: this.seed, south: this.place.lat < 0, month: this.month, calm: this.calm, km: this.km, domain: this.domain });
  }

  private start(): void {
    if (this.mine()) return;
    const { model } = this;
    const was = model.setup;
    const setup = { seed: this.seed, south: this.place.lat < 0, month: this.month, calm: this.calm, km: this.km, domain: this.domain };
    // Only the cells are of another size: everything that was done to this weather is done again.
    const same = !!was && model.ready && model.has({ ...setup, km: was.km, domain: was.domain });
    if (same) this.hours = Math.floor(model.hours * 1e4) / 1e4;
    model.begin({ ...setup, at: this.area(), hours: this.hours, script: same && model.script.length ? model.savedScript() : [], suns: same ? model.suns : [], from: same ? this.hours : 0 });
  }

  private area() {
    return { ...this.place, xExtent: this.size.x * 1000, yExtent: this.size.y * 1000 };
  }

  /** Another continent or region: the place moves into it, and the weather is grown for its grids. */
  private setDomain(id: string): void {
    const d = domainOf(id);
    this.domain = d?.id ?? "";
    if (d) {
      if (d.south !== this.place.lat < 0) this.hours = 0;
      this.place = this.within(d, this.place.lon, this.place.lat);
      this.view.zoom = 0;
      this.centre();
      this.opts.onPlace?.(this.place);
    }
    this.start();
    this.refresh();
  }

  /** The place, or the closest one inside a domain where the storm simulation can lie. */
  private within(d: Domain, lon: number, lat: number): Place {
    const half = (d.east - d.west) / 2;
    const off = ((((lon - d.west - half + 180) % 360) + 360) % 360) - 180;
    const inLat = d.south === lat < 0 && Math.abs(lat) > d.near && Math.abs(lat) < d.far;
    if (Math.abs(off) < half - 2 && inLat) return { lon, lat };
    const mid = (d.near + d.far) / 2;
    return { lon: wrapLon(d.west + half), lat: clampLat(d.south ? -mid : mid, d.south) };
  }

  private renew(calm: boolean): void {
    this.calm = calm;
    this.seed = newSeed();
    this.hours = 0;
    this.start();
  }

  private setHalf(south: boolean, tell = true): void {
    if (south === this.place.lat < 0) return;
    if (domainOf(this.domain) && domainOf(this.domain)!.south !== south) this.domain = "";
    this.place = { ...(south ? FIRST_PLACE.south : FIRST_PLACE.north) };
    this.hours = 0;
    this.centre();
    if (this.on) this.start();
    if (tell) this.opts.onPlace?.(this.place);
  }

  /** The place with the most energy and shear for storms, on land. */
  private findStorms(): void {
    const s = this.model.map;
    if (!s) return;
    let best = 0;
    for (let lat = 21; lat < 58; lat += 1) {
      const y = this.place.lat < 0 ? -lat : lat;
      for (let lon = -180; lon < 180; lon += 1.5) {
        const cape = valueAt(s, s.maps.cape, lon, y);
        if (cape < 200 || !this.painter.isLand(lon, y)) continue;
        const shear = Math.hypot(
          valueAt(s, s.maps.u250, lon, y) - valueAt(s, s.maps.u10, lon, y),
          valueAt(s, s.maps.v250, lon, y) - valueAt(s, s.maps.v10, lon, y),
        );
        const score = Math.sqrt(cape) * Math.min(35, shear);
        if (score > best) {
          best = score;
          this.place = { lon, lat: clampLat(y, y < 0) };
          const d = domainOf(this.domain);
          if (d) this.place = this.within(d, this.place.lon, this.place.lat);
        }
      }
    }
    if (!best) return;
    this.layer = "storm";
    this.centre();
    this.opts.onPlace?.(this.place);
  }

  private centre(): void {
    this.view.lon = this.place.lon;
    this.view.lat = this.place.lat;
    this.ask();
  }

  private bindMap(): void {
    const { canvas } = this;
    let held: { x: number; y: number; lon: number; lat: number; moved: boolean } | null = null;
    const spot = (e: PointerEvent): [number, number, number, number] => {
      const box = canvas.getBoundingClientRect();
      return [e.clientX - box.left, e.clientY - box.top, box.width, box.height];
    };
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (!this.locked && this.shaping.down(...spot(e), this.view)) {
        canvas.setPointerCapture(e.pointerId);
        return;
      }
      held = { x: e.clientX, y: e.clientY, lon: this.view.lon, lat: this.view.lat, moved: false };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!held) return this.shaping.move(...spot(e), this.view);
      const dx = e.clientX - held.x;
      const dy = e.clientY - held.y;
      if (!held.moved && Math.hypot(dx, dy) < 5) return;
      held.moved = true;
      this.view.lon = wrapLon(held.lon - dx / (this.view.zoom * Math.SQRT1_2));
      this.view.lat = held.lat + dy / this.view.zoom;
      this.ask();
    });
    canvas.addEventListener("pointercancel", () => {
      this.shaping.up();
      held = null;
    });
    canvas.addEventListener("pointerup", (e) => {
      if (this.shaping.up()) return;
      const click = held && !held.moved;
      held = null;
      if (!click || this.live) return;
      const box = canvas.getBoundingClientRect();
      const at = toPlace(this.view, box.width, box.height, e.clientX - box.left, e.clientY - box.top);
      this.choose(at.lon, at.lat);
    });
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const box = canvas.getBoundingClientRect();
      const x = e.clientX - box.left;
      const y = e.clientY - box.top;
      const under = toPlace(this.view, box.width, box.height, x, y);
      this.view.zoom *= Math.exp(-e.deltaY * 0.0015);
      this.fit();
      const now = toPixel(this.view, box.width, box.height, under.lon, under.lat);
      this.view.lon = wrapLon(this.view.lon + (now.x - x) / (this.view.zoom * Math.SQRT1_2));
      this.view.lat -= (now.y - y) / this.view.zoom;
      this.ask();
    }, { passive: false });
    canvas.addEventListener("keydown", (e) => {
      if (!this.locked && this.shaping.key(e)) {
        e.preventDefault();
        return;
      }
      const step = e.shiftKey ? 5 : 1;
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
      if (!move || this.live) return;
      e.preventDefault();
      this.choose(this.place.lon + move[0], this.place.lat + move[1]);
    });
  }

  private choose(lon: number, lat: number): void {
    this.place = { lon: wrapLon(lon), lat: clampLat(lat, this.place.lat < 0) };
    const d = domainOf(this.domain);
    if (d) this.place = this.within(d, this.place.lon, this.place.lat);
    this.opts.onPlace?.(this.place);
    this.refresh();
  }

  /** Keep the zoom in bounds and the map over the hemisphere it shows. */
  private fit(): void {
    const h = this.canvas.clientHeight || 1;
    const all = h / 62;
    if (!this.view.zoom) this.view.zoom = all * 1.15;
    this.view.zoom = Math.min(all * 40, Math.max(all, this.view.zoom));
    const half = h / 2 / this.view.zoom;
    const mid = this.place.lat < 0 ? -42 : 42;
    const room = Math.max(0, 31 - half);
    this.view.lat = Math.min(mid + room, Math.max(mid - room, this.view.lat));
  }

  private ask(): void {
    if (this.drawAsked || !this.shown || !this.on) return;
    this.drawAsked = true;
    requestAnimationFrame(() => {
      this.drawAsked = false;
      this.fit();
      const info = WORLD_LAYERS.find((l) => l.id === this.layer)!;
      this.painter.draw(this.canvas, this.view, this.model.map, info, this.arrows, {
        ...this.place, xKm: this.size.x, yKm: this.size.y,
      }, this.model.storm, (ctx, w, h) => this.shaping.draw(ctx, w, h, this.view));
    });
  }

  private refresh(): void {
    const { model } = this;
    const why = this.obstacle();
    this.get("body").hidden = !this.on;
    (this.get("on") as HTMLInputElement).disabled = this.locked || (this.live && !!why);
    this.get("about").textContent = why
      ? why
      : this.on
        ? this.live
          ? "Air, clouds and rain of this weather come in through the edges, and the rain of your storms acts back on it. Drawn fronts, highs and lows are left out while it is on."
          : "Click the map to place your area. The run starts with the air and the clouds there, and the weather keeps moving around it. Drawn fronts, highs and lows are left out."
        : "Surrounds your area with a whole hemisphere of moving weather: highs, lows, fronts and a jet stream that form on their own and bring their air, clouds and rain into it.";
    this.showState();
    if (!this.live) {
      this.describeGrid();
      if (this.on && this.mine()) model.place(this.area());
    }
    const wait = this.get("wait");
    wait.hidden = model.ready || model.failed;
    (this.get("wait-bar") as HTMLElement).style.width = `${(model.progress * 100).toFixed(1)}%`;
    for (const btn of this.root.querySelectorAll<HTMLButtonElement>("button[data-layer]")) this.press(btn, btn.dataset.layer === this.layer);
    for (const btn of this.root.querySelectorAll<HTMLButtonElement>("button[data-half]")) this.press(btn, (btn.dataset.half === "south") === this.place.lat < 0);
    this.press(this.get("arrows") as HTMLButtonElement, this.arrows);
    if (!this.live) {
      const play = this.get("play") as HTMLButtonElement;
      play.textContent = model.playing ? "Stop the weather" : "Run the weather";
      this.press(play, model.playing);
      play.disabled = (this.get("find") as HTMLButtonElement).disabled = !model.ready;
    }
    const info = WORLD_LAYERS.find((l) => l.id === this.layer)!;
    this.get("legend").style.background = legendCss(info);
    const lo = info.stops[0][0];
    const hi = info.stops[info.stops.length - 1][0];
    this.get("ticks").innerHTML =
      info.ticks.map((t) => `<span style="left:${(((t - lo) / (hi - lo)) * 100).toFixed(1)}%">${t < 1 && t > 0 ? "0" : t}</span>`).join("") +
      `<em>${info.unit}</em>`;
    this.describe();
    this.shaping.refresh();
    this.shaping.root.toggleAttribute("inert", this.locked);
    this.canvas.style.cursor = this.shaping.active ? "copy" : "";
    this.ask();
    if (!this.on || !model.ready || !this.mine()) return;
    if (model.playing && !this.live && !model.sunWaits) {
      this.hour = this.localHour();
      this.opts.onHour?.(this.hour);
    }
    if (model.playing) return;
    this.alignSun();
    if (model.sunWaits) return;
    const airAt = `${this.seed} ${this.month} ${this.calm} ${model.hours} ${model.shaped} ${this.km} ${model.suns.at(-1)} ${this.place.lon} ${this.place.lat}`;
    if (airAt === this.airAt) return;
    this.airAt = airAt;
    this.opts.onAir?.();
  }

  private showState(): void {
    const { model } = this;
    this.get("state").textContent = !this.on
      ? ""
      : model.failed
        ? "Stopped. Switch it off and on to start again."
        : model.ready
          ? this.clock(this.live && model.following ? this.liveHours ?? model.startHours : model.hours)
          : `Growing highs and lows, ${Math.floor(model.progress * 100)}%${this.timeLeft()}`;
  }

  private press(btn: HTMLButtonElement, on: boolean): void {
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  }

  private clock(hours: number): string {
    const here = this.live ? this.hour : this.localHour();
    // The weather of a month begins in its middle.
    let day = 15 + Math.floor((hours + ((((here - hours) % 24) + 24) % 24)) / 24 + 1e-6);
    let month = this.month - 1;
    for (; day > MONTH_LENGTHS[month]; month = (month + 1) % 12) day -= MONTH_LENGTHS[month];
    return `${day} ${MONTHS[month]}, ${String(Math.floor(here)).padStart(2, "0")}:${String(Math.floor((here % 1) * 60)).padStart(2, "0")} in your area, ${this.model.km} km cells`;
  }

  private timeLeft(): string {
    const s = this.model.secondsLeft();
    return s < 10 ? "" : s < 90 ? `, about ${Math.round(s / 10) * 10} s left` : `, about ${Math.round(s / 60)} min left`;
  }

  /** What the chosen size of the cells means. */
  private describeGrid(): void {
    (this.get("km") as HTMLInputElement).value = String(kmIndex(this.km));
    (this.get("domain") as HTMLSelectElement).value = this.domain;
    (this.get("domain") as HTMLSelectElement).disabled = this.locked;
    this.get("km-val").textContent = `${this.km} km cells`;
    const d = domainOf(this.domain);
    const p = planGrids({
      km: this.km, domain: d, south: this.place.lat < 0, card: true,
      lon: this.place.lon, lat: this.place.lat, areaKm: Math.max(this.size.x, this.size.y),
    });
    const mb = planBytes(p) / 1e6;
    const size = mb < 950 ? `${mb < 20 ? Math.ceil(mb) : Math.round(mb / 10) * 10} MB` : `${(mb / 1000).toFixed(1)} GB`;
    // Width of the cells of each grid, from the hemisphere inward.
    const widths = [28_300 / p.root.nx, ...p.windows.map((w) => w.km)].map((km) => (km < 10 ? Math.round(km) : Math.round(km / 5) * 5));
    const inner = p.windows.filter((w) => w.around).at(-1);
    const over = p.windows.filter((w) => !w.around).at(-1);
    const parts = [`Hemisphere at ${widths[0]} km`];
    if (d && over) parts.push(`${d.label} at ${Math.round(over.km)} km`);
    if (inner) parts.push(`the ${Math.round((inner.nx * inner.km) / 10) * 10} km around your area at ${this.km} km`);
    const { model } = this;
    this.get("km-hint").textContent = this.on && model.ready && this.mine() && model.km > this.km * 1.35
      ? `This computer runs it with ${model.km} km cells: finer ones need WebGPU on a graphics card with enough memory.`
      : `${parts.join(", then ")}. About ${size} on the graphics card. ${mb > 250 || this.km < 40 ? "The weather takes longer to grow and runs slower." : "Smaller cells show sharper fronts and take longer."}`;
  }

  /** The weather over the area, in numbers. */
  private describe(): void {
    const s = this.model.map;
    const { lon, lat } = this.place;
    const rows: [string, string][] = [["Your area", `${Math.abs(lat).toFixed(1)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lon).toFixed(1)}° ${lon < 0 ? "W" : "E"}`]];
    if (s) {
      const at = (key: keyof typeof s.maps) => sample(s, key, lon, lat);
      const wind = (a: keyof typeof s.maps, b: keyof typeof s.maps) => {
        const u = at(a);
        const v = at(b);
        const from = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) / 45) % 8];
        return `${from} ${Math.hypot(u, v).toFixed(0)} m/s`;
      };
      rows.push(
        ["Pressure", `${at("mslp").toFixed(0)} hPa`],
        ["Temperature", `${at("t2").toFixed(0)} °C`],
        ["Wind", wind("u10", "v10")],
        ["Wind at 10 km", wind("u250", "v250")],
        ["Storm energy", `${Math.round(at("cape") / 10) * 10} J/kg`],
      );
    }
    this.get("here").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
  }
}
