/** Runs the synoptic model beside the storm simulation and the screen. */
import type { LargeScaleFrame } from "../sim/largeScale";
import type { SoundingLevel } from "../sim/thermo";
import { areaFrame, soundingAt, type Area } from "./area";
import { ChannelModel, type ModelMaps, type ModelSnapshot } from "./ChannelModel";

export interface WorldSetup {
  seed: number;
  south: boolean;
  month: number;
  /** Hours of weather after the first developed day. */
  hours: number;
}

export type ToModel =
  | { type: "world"; id: number; setup: WorldSetup }
  | { type: "play"; on: boolean }
  | { type: "watch"; on: boolean }
  | { type: "sounding"; ask: number; lon: number; lat: number; zTop: number }
  /** Give the air over an area from now on, or once more from where it last began. */
  | { type: "follow"; ask: number; area: Area; nz: number; dz: number; time: number; again: boolean }
  | { type: "reach"; time: number; area: Area }
  | { type: "release" };

export interface MapState {
  nx: number;
  ny: number;
  lat0: number;
  dLat: number;
  maps: ModelMaps;
}

export type FromModel =
  | { type: "status"; id: number; ready: boolean; progress: number; hours: number; failed: boolean }
  | { type: "map"; id: number; state: MapState }
  | { type: "sounding"; ask: number; levels: SoundingLevel[] }
  | { type: "first"; ask: number; frame: LargeScaleFrame }
  | { type: "frame"; frame: LargeScaleFrame }
  | { type: "reached"; time: number };

/** Highs and lows need this long to grow from the first weak ones. A coarse grid is enough for that, s. */
const SPIN_UP = 9 * 86400;
const COARSE = { nx: 108, ny: 28 };
const FINE = { nx: 192, ny: 54 };
/** Weather time between two frames for the storm simulation, s. */
const FRAME_EVERY = 900;
/** Work between two looks at the mail, ms. */
const SLICE = 40;
/** Fastest showing: weather time per real second, s. */
const PLAY_RATE = 6 * 3600;
const MAP_EVERY = 200;

const post = (m: FromModel, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(m, transfer);

let world: WorldSetup | null = null;
let id = 0;
let model: ChannelModel | null = null;
let ready = false;
let failed = false;
let playing = false;
let watching = false;
let mapAt = 0;
let mapTime = -1;
let statusAt = 0;
let scheduled = false;
/** Wall time and weather time at which the present showing began. */
let playFrom = { wall: 0, time: 0 };
let waiting: ToModel[] = [];

interface Follow {
  area: Area;
  nz: number;
  dz: number;
  /** Weather time that belongs to storm time 0. */
  zero: number;
  target: number;
  next: number;
}
let follow: Follow | null = null;
let origin: ModelSnapshot | null = null;

function goal(): number {
  return SPIN_UP + (world?.hours ?? 0) * 3600;
}

function sendStatus(force = false): void {
  const now = performance.now();
  if (!force && now - statusAt < 120) return;
  statusAt = now;
  const t = model?.time ?? 0;
  post({ type: "status", id, ready, failed, progress: Math.min(1, t / goal()), hours: Math.max(0, (t - SPIN_UP) / 3600) });
}

function sendMap(force = false): void {
  const now = performance.now();
  if (!watching || !model || mapTime === model.time || (!force && now - mapAt < MAP_EVERY)) return;
  mapAt = now;
  mapTime = model.time;
  const maps = model.maps();
  const { nx, ny, lat0, dLat } = model;
  post({ type: "map", id, state: { nx, ny, lat0, dLat, maps } }, Object.values(maps).map((a: Float32Array) => a.buffer));
}

function begin(setup: WorldSetup, next: number): void {
  world = setup;
  id = next;
  ready = failed = false;
  follow = null;
  origin = null;
  mapTime = -1;
  model = new ChannelModel({ ...COARSE, south: setup.south, month: setup.month, seed: setup.seed });
  sendStatus(true);
}

function work(): void {
  scheduled = false;
  if (!model || !world || failed) return;
  const t0 = performance.now();
  let busy = false;
  while (performance.now() - t0 < SLICE) {
    if (!ready) {
      if (model.nx === COARSE.nx && model.time >= SPIN_UP) {
        const fine = new ChannelModel({ ...FINE, south: world.south, month: world.month, seed: world.seed });
        fine.takeFrom(model);
        // Time counts from here, whatever the steps of the coarse grid came to.
        fine.time = SPIN_UP;
        model = fine;
      }
      if (model.nx === FINE.nx && model.time >= goal()) {
        ready = true;
        playFrom = { wall: performance.now(), time: model.time };
        sendStatus(true);
        const mail = waiting;
        waiting = [];
        for (const m of mail) handle(m);
        continue;
      }
      model.step();
      busy = true;
    } else if (follow) {
      if (model.time - follow.zero >= follow.target) break;
      model.step();
      const at = model.time - follow.zero;
      if (at >= follow.next) {
        const frame = areaFrame(model, follow.area, follow.nz, follow.dz, at);
        follow.next = at + FRAME_EVERY;
        post({ type: "frame", frame }, [frame.data.buffer]);
      }
      busy = true;
    } else if (playing) {
      if (model.time > playFrom.time + ((performance.now() - playFrom.wall) / 1000) * PLAY_RATE) {
        busy = true;
        break;
      }
      model.step();
      busy = true;
    } else break;
  }
  if (busy && !model.healthy()) {
    failed = true;
    sendStatus(true);
    return;
  }
  if (busy) {
    sendStatus();
    sendMap();
    schedule();
  } else {
    sendStatus(true);
    sendMap(true);
    if (follow) post({ type: "reached", time: model.time - follow.zero });
  }
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(work, 0);
}

function handle(m: ToModel): void {
  if ((m.type === "sounding" || m.type === "follow") && !ready) {
    waiting.push(m);
    return;
  }
  if (m.type === "world") {
    waiting = [];
    begin(m.setup, m.id);
  } else if (m.type === "play") {
    playing = m.on;
    playFrom = { wall: performance.now(), time: model?.time ?? 0 };
  } else if (m.type === "watch") {
    watching = m.on;
    mapTime = -1;
    sendMap(true);
  } else if (m.type === "sounding" && model) {
    post({ type: "sounding", ask: m.ask, levels: soundingAt(model, m.lon, m.lat, m.zTop) });
  } else if (m.type === "follow" && model) {
    playing = false;
    if (m.again && origin) model.restore(origin);
    else origin = model.snapshot();
    follow = { area: m.area, nz: m.nz, dz: m.dz, zero: model.time - m.time, target: m.time, next: m.time + FRAME_EVERY };
    const frame = areaFrame(model, m.area, m.nz, m.dz, m.time);
    post({ type: "first", ask: m.ask, frame }, [frame.data.buffer]);
  } else if (m.type === "reach" && follow) {
    follow.target = Math.max(follow.target, m.time);
    follow.area = m.area;
  } else if (m.type === "release") {
    follow = null;
    playFrom = { wall: performance.now(), time: model?.time ?? 0 };
  }
}

self.onmessage = (ev: MessageEvent) => {
  handle(ev.data as ToModel);
  schedule();
};
