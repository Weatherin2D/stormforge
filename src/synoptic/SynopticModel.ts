/** The screen's side of the synoptic model: starts its worker when first needed, and passes on what it sends. */
import type { Levels } from "../sim/levels";
import type { AreaRain } from "../sim/areaRain";
import type { StormReport } from "./ChannelModel";
import type { LargeScaleFrame } from "../sim/largeScale";
import type { SoundingLevel } from "../sim/thermo";
import { clampLat, wrapLon, type Area } from "./area";
import { isNeutral, neutral, readEvents, type Piece, type ShapeEvent, type Tuning } from "./shaping";
import { DEFAULT_KM, kmIndex, MODEL_KM } from "./grids";
import { domainOf } from "./domains";
import type { FromModel, MapState, StormSun, ToModel, WorldSetup } from "./synoptic.worker";

export type { MapState, StormSun, WorldSetup };

/** The synoptic model as a run is saved with it. */
export interface SavedWorld {
  on: boolean;
  seed: number;
  /** Hours of weather when the run started. */
  hours: number;
  lon: number;
  lat: number;
  /** The run starts with the air of the model at that place, not with the sounding that was drawn. */
  air?: boolean;
  /** Started under a sky without highs and lows. */
  calm?: boolean;
  /** What was made by hand, in order. */
  script?: ShapeEvent[];
  /** Width of a cell, km. */
  km?: number;
  /** The continent or region that is run with finer cells. */
  domain?: string;
  /** Changes of the clock: hours of weather, and the hour at 0° of longitude from then on. */
  suns?: [number, number][];
  /** Hours of weather at which these cells took over from larger ones. */
  from?: number;
}

/** A saved world with every number in its bounds, or nothing. */
export function readWorld(x: unknown): SavedWorld | null {
  if (typeof x !== "object" || x === null) return null;
  const w = x as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number, or: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or;
  const lat = num(w.lat, -90, 90, -34);
  return {
    on: w.on === true,
    seed: Math.round(num(w.seed, 1, 1e6, 1)),
    hours: num(w.hours, 0, 24 * 60, 0),
    lon: wrapLon(num(w.lon, -360, 360, 150)),
    lat: clampLat(lat, lat < 0),
    air: w.air === true,
    calm: w.calm === true,
    script: readEvents(w.script),
    km: MODEL_KM[kmIndex(num(w.km, 1, 1000, DEFAULT_KM))],
    domain: domainOf(typeof w.domain === "string" ? w.domain : "")?.id ?? "",
    suns: (Array.isArray(w.suns) ? w.suns.slice(-200) : [])
      .filter((s): s is [number, number] => Array.isArray(s) && s.length === 2 && s.every((v) => typeof v === "number" && Number.isFinite(v)))
      .map(([at, utc]): [number, number] => [at, utc])
      .sort((a, b) => a[0] - b[0]),
    from: num(w.from, 0, 24 * 60, 0),
  };
}

const copyPieces = (p: Piece[]): Piece[] => p.map((x) => ({ ...x, v: { ...x.v } }));

export function newSeed(): number {
  return 1 + Math.floor(Math.random() * 1e6);
}

export class SynopticModel {
  setup: WorldSetup | null = null;
  ready = false;
  failed = false;
  /** Share of the way to the first weather that can be used. */
  progress = 0;
  hours = 0;
  /** Hour of the day at 0° of longitude. */
  utc = 0;
  /** Changes of the clock so far, and those before the running simulation began. */
  suns: [number, number][] = [];
  startSuns: [number, number][] = [];
  /** Another hour was asked for and has not arrived yet. */
  sunWaits = false;
  /** Width of the cells that the weather runs on now, km. */
  km = DEFAULT_KM;
  /** When the weather was asked for, ms. */
  private begun = 0;
  /** Weather hours at which the running simulation began. */
  startHours = 0;
  playing = false;
  following = false;
  map: MapState | null = null;
  /** Weather made by hand: sliders for the whole map, and the pieces that can still be changed. */
  tuning: Tuning = neutral();
  pieces: Piece[] = [];
  /** What is part of the weather already, for saves. */
  script: ShapeEvent[] = [];
  /** The script when the running simulation began. */
  startScript: ShapeEvent[] = [];
  /** Time has not moved on since the last change. */
  draft = false;
  /** The last change was more than the model can carry. */
  tooMuch = false;
  /** Goes up with every change that has arrived in the weather. */
  shaped = 0;
  /** Rain of the storm simulation inside, for the map. */
  storm: StormReport | null = null;
  /** Next frame for the storm simulation. */
  onFrame: ((frame: LargeScaleFrame) => void) | null = null;

  private worker: Worker | null = null;
  private id = 0;
  private asks = 0;
  private answers = new Map<number, { done: (m: FromModel) => void; no: (e: Error) => void }>();
  private listeners = new Set<() => void>();
  private watchers = new Set<object>();
  private rev = 0;
  /** A change is being worked in; what comes meanwhile waits here. */
  private shaping = false;
  private shapeWaits = false;
  private past: { tuning: Tuning; pieces: Piece[] }[] = [];
  private reached: { time: number; done: () => void } | null = null;

  /** Called after every change; returns the way to stop. */
  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Whether this weather, at whatever hour, is the one that is there. */
  has(setup: Pick<WorldSetup, "seed" | "south" | "month" | "calm" | "km" | "domain">): boolean {
    const s = this.setup;
    return !!s && !this.failed && s.seed === setup.seed && s.south === setup.south && s.month === setup.month && s.calm === setup.calm && s.km === setup.km && s.domain === setup.domain;
  }

  /** Make this weather, unless it is the one that is there. */
  begin(setup: WorldSetup): void {
    const s = this.setup;
    const now = this.ready ? this.hours : this.setup?.hours ?? 0;
    const same = JSON.stringify(this.savedScript()) === JSON.stringify(setup.script);
    if (this.has(setup) && !this.following && same && Math.abs(now - setup.hours) < 0.001) return;
    // Other half of the Earth, or a saved script: what is on the map now does not belong there.
    if (setup.script.length || (s && s.south !== setup.south)) this.pieces = [];
    if (setup.script.length) this.tuning = neutral();
    this.script = setup.script;
    this.rev = 0;
    this.draft = this.tooMuch = this.shaping = this.shapeWaits = false;
    this.past = [];
    this.setup = { ...setup };
    this.ready = this.failed = this.following = this.playing = false;
    this.progress = this.hours = 0;
    this.suns = setup.suns;
    this.sunWaits = false;
    this.begun = performance.now();
    this.map = null;
    this.drop("The weather was started again.");
    this.send({ type: "world", id: ++this.id, setup });
    this.send({ type: "play", on: false });
    this.send({ type: "watch", on: this.watchers.size > 0 });
    this.tell();
  }

  /** The storm simulation is to lie elsewhere; the finest cells go there too. */
  place(area: Area): void {
    const s = this.setup;
    if (!s || this.following || JSON.stringify(s.at) === JSON.stringify(area)) return;
    s.at = area;
    this.send({ type: "place", area });
  }

  /** Seconds until the weather is there, as far as can be told, or 0. */
  secondsLeft(): number {
    const gone = (performance.now() - this.begun) / 1000;
    return this.ready || this.progress < 0.04 || gone < 3 ? 0 : (gone * (1 - this.progress)) / this.progress;
  }

  /** Give the weather of now another hour of the day, as it is at 0° of longitude. */
  setSun(utc: number): void {
    if (!this.ready || this.following || this.sunWaits) return;
    this.sunWaits = true;
    this.send({ type: "sun", utc: ((utc % 24) + 24) % 24 });
  }

  /** Settles once there is weather to use, or none to be had. */
  whenReady(): Promise<boolean> {
    if (this.ready || this.failed) return Promise.resolve(this.ready);
    const { id } = this;
    return new Promise((done) => {
      const stop = this.listen(() => {
        if (!this.ready && !this.failed && id === this.id) return;
        stop();
        done(this.ready && id === this.id);
      });
    });
  }

  /** Remember how things are, so that the change that follows can be undone. */
  mark(): void {
    this.past.push({ tuning: { ...this.tuning }, pieces: copyPieces(this.pieces) });
    if (this.past.length > 60) this.past.shift();
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  undo(): void {
    const was = this.past.pop();
    if (!was) return;
    this.tuning = was.tuning;
    this.pieces = was.pieces;
    this.shape();
  }

  /** Bring `tuning` and `pieces` into the weather. Quick changes in a row share one round trip. */
  shape(): void {
    this.tooMuch = false;
    if (!this.ready) return this.tell();
    if (this.shaping) this.shapeWaits = true;
    else this.sendShape();
    this.tell();
  }

  private sendShape(): void {
    this.shaping = true;
    this.shapeWaits = false;
    this.send({ type: "shape", rev: ++this.rev, shape: { tuning: { ...this.tuning }, pieces: copyPieces(this.pieces) } });
  }

  /** The script with the changes that time has not passed over yet. */
  savedScript(): ShapeEvent[] {
    const open = this.draft || (!this.ready && !this.script.length && (this.pieces.length > 0 || !isNeutral(this.tuning)));
    if (!open) return this.script;
    const hour = this.ready ? this.hours : this.setup?.hours ?? 0;
    return [...this.script, { hour, gently: false, tuning: { ...this.tuning }, pieces: copyPieces(this.pieces) }];
  }

  play(on: boolean): void {
    this.playing = on && !this.following;
    this.send({ type: "play", on: this.playing });
    this.tell();
  }

  /** Send maps as long as anyone looks at them. */
  watch(who: object, on: boolean): void {
    const was = this.watchers.size > 0;
    if (on) this.watchers.add(who);
    else this.watchers.delete(who);
    if (this.watchers.size > 0 !== was && this.setup) this.send({ type: "watch", on: !was });
  }

  async sounding(lon: number, lat: number, zTop: number): Promise<SoundingLevel[]> {
    const m = await this.ask((ask) => ({ type: "sounding", ask, lon, lat, zTop }));
    return m.type === "sounding" ? m.levels : [];
  }

  /**
   * Tie the weather to the storm simulation at storm time `time`. `again` goes back
   * to where the last run began.
   */
  async follow(area: Area, lv: Levels, sun: StormSun, again = false): Promise<LargeScaleFrame> {
    if (this.shapeWaits) this.sendShape();
    const m = await this.ask((ask) => ({ type: "follow", ask, area, nz: lv.nz, zTop: lv.zTop, plan: lv.plan, time: sun.time, again, sun }));
    this.playing = false;
    this.following = true;
    this.storm = null;
    if (!again) {
      this.startHours = this.hours;
      this.startScript = this.script.slice();
      this.startSuns = this.suns.slice();
    }
    this.tell();
    if (m.type !== "first") throw new Error("No answer from the synoptic model.");
    return m.frame;
  }

  /** Let the weather run on to a storm time. */
  reach(time: number, area: Area, sun: StormSun): void {
    if (this.following) this.send({ type: "reach", time, area, sun });
  }

  /** The same, and wait until it is there. */
  async reachAndWait(time: number, area: Area, sun: StormSun): Promise<void> {
    if (!this.following) return;
    await new Promise<void>((done) => {
      this.reached = { time, done };
      this.reach(time, area, sun);
    });
  }

  /** The storm simulation over `area` tells how much rain has come down. */
  stormRain(area: Area, seen: AreaRain): void {
    if (!this.following) return;
    this.storm = { ...area, ...seen };
    this.send({ type: "storm", report: this.storm });
    this.tell();
  }

  release(): void {
    this.following = false;
    this.storm = null;
    this.onFrame = null;
    if (this.worker) this.send({ type: "release" });
    this.tell();
  }

  private ask(make: (ask: number) => ToModel): Promise<FromModel> {
    if (this.failed) return Promise.reject(new Error("The synoptic model has stopped."));
    const ask = ++this.asks;
    return new Promise((done, no) => {
      this.answers.set(ask, { done, no });
      this.send(make(ask));
    });
  }

  private drop(why: string): void {
    for (const a of this.answers.values()) a.no(new Error(why));
    this.answers.clear();
    this.reached?.done();
    this.reached = null;
  }

  private send(m: ToModel): void {
    if (!this.worker) {
      this.worker = new Worker(new URL("./synoptic.worker.ts", import.meta.url), { type: "module" });
      this.worker.onmessage = (ev: MessageEvent) => this.receive(ev.data as FromModel);
      this.worker.onerror = (ev) => {
        console.error("Stormforge synoptic model:", ev.message);
        this.fail();
      };
    }
    this.worker.postMessage(m);
  }

  private fail(): void {
    this.failed = true;
    this.ready = this.following = this.playing = false;
    this.drop("The synoptic model has stopped.");
    this.tell();
  }

  private receive(m: FromModel): void {
    if (m.type === "status" || m.type === "map") {
      if (m.id !== this.id) return;
      if (m.type === "map") this.map = m.state;
      else {
        this.ready = m.ready;
        this.progress = m.progress;
        this.hours = m.hours;
        // An answer changes the list, whatever hour it is.
        if (m.suns.length !== this.suns.length || m.suns.some((x, i) => x[0] !== this.suns[i][0] || x[1] !== this.suns[i][1])) this.sunWaits = false;
        this.suns = m.suns;
        this.utc = m.utc;
        this.km = m.km;
        if (m.failed) return this.fail();
        // Things made while the first weather was still growing.
        if (m.ready && !this.rev && !this.script.length && (this.pieces.length || !isNeutral(this.tuning))) this.sendShape();
      }
      this.tell();
    } else if (m.type === "shape") {
      if (m.id !== this.id) return;
      if (m.rev !== this.rev) return;
      this.script = m.script;
      this.shaping = false;
      if (this.shapeWaits) {
        this.sendShape();
        return;
      }
      if (this.draft && !m.draft) this.past = [];
      if (m.draft !== this.draft || m.draft || m.tooMuch) this.shaped++;
      this.draft = m.draft;
      if (m.tooMuch) this.tooMuch = true;
      // What time has passed over is weather now. Only what is kept going is still on the list.
      if (!m.draft && (this.rev || this.script.length)) {
        this.pieces = m.pieces;
        this.tuning = m.tuning;
      }
      this.tell();
    } else if (m.type === "frame") {
      if (this.following) this.onFrame?.(m.frame);
    } else if (m.type === "reached") {
      if (this.reached && m.time >= this.reached.time) {
        this.reached.done();
        this.reached = null;
      }
    } else {
      this.answers.get(m.ask)?.done(m);
      this.answers.delete(m.ask);
    }
  }

  private tell(): void {
    for (const fn of this.listeners) fn();
  }
}
