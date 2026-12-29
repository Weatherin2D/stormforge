/** The screen's side of the synoptic model: starts its worker when first needed, and passes on what it sends. */
import type { LargeScaleFrame } from "../sim/largeScale";
import type { SoundingLevel } from "../sim/thermo";
import { clampLat, wrapLon, type Area } from "./area";
import type { FromModel, MapState, ToModel, WorldSetup } from "./synoptic.worker";

export type { MapState, WorldSetup };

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
  };
}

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
  /** Weather hours at which the running simulation began. */
  startHours = 0;
  playing = false;
  following = false;
  map: MapState | null = null;
  /** Next frame for the storm simulation. */
  onFrame: ((frame: LargeScaleFrame) => void) | null = null;

  private worker: Worker | null = null;
  private id = 0;
  private asks = 0;
  private answers = new Map<number, { done: (m: FromModel) => void; no: (e: Error) => void }>();
  private listeners = new Set<() => void>();
  private watchers = new Set<object>();
  private reached: { time: number; done: () => void } | null = null;

  /** Called after every change; returns the way to stop. */
  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Whether this weather, at whatever hour, is the one that is there. */
  has(setup: Omit<WorldSetup, "hours">): boolean {
    const s = this.setup;
    return !!s && !this.failed && s.seed === setup.seed && s.south === setup.south && s.month === setup.month;
  }

  /** Make this weather, unless it is the one that is there. */
  begin(setup: WorldSetup): void {
    const now = this.ready ? this.hours : this.setup?.hours ?? 0;
    if (this.has(setup) && !this.following && Math.abs(now - setup.hours) < 0.001) return;
    this.setup = { ...setup };
    this.ready = this.failed = this.following = this.playing = false;
    this.progress = this.hours = 0;
    this.map = null;
    this.drop("The weather was started again.");
    this.send({ type: "world", id: ++this.id, setup });
    this.send({ type: "play", on: false });
    this.send({ type: "watch", on: this.watchers.size > 0 });
    this.tell();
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
  async follow(area: Area, nz: number, dz: number, time: number, again = false): Promise<LargeScaleFrame> {
    const m = await this.ask((ask) => ({ type: "follow", ask, area, nz, dz, time, again }));
    this.playing = false;
    this.following = true;
    if (!again) this.startHours = this.hours;
    this.tell();
    if (m.type !== "first") throw new Error("No answer from the synoptic model.");
    return m.frame;
  }

  /** Let the weather run on to a storm time. */
  reach(time: number, area: Area): void {
    if (this.following) this.send({ type: "reach", time, area });
  }

  /** The same, and wait until it is there. */
  async reachAndWait(time: number, area: Area): Promise<void> {
    if (!this.following) return;
    await new Promise<void>((done) => {
      this.reached = { time, done };
      this.reach(time, area);
    });
  }

  release(): void {
    this.following = false;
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
        if (m.failed) return this.fail();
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
