/** Runs the synoptic model beside the storm simulation and the screen. */
import { Levels, type LayerPlan } from "../sim/levels";
import type { LargeScaleFrame } from "../sim/largeScale";
import type { SoundingLevel } from "../sim/thermo";
import { areaFrame, soundingAt, type Area } from "./area";
import { type Piece, type Shape, type ShapeEvent, type Tuning } from "./shaping";
import { openCard, GpuChannel } from "./gpuChannel";
import type { WebGPUDevice } from "../sim/WebGPUDevice";
import { ChannelModel, type ModelMaps, type ModelSnapshot, type StormReport } from "./ChannelModel";

export interface WorldSetup {
  seed: number;
  south: boolean;
  month: number;
  /** Hours of weather after the first developed day. */
  hours: number;
  /** Start under a sky without highs and lows. */
  calm: boolean;
  /** What was made by hand on the way, in order. */
  script: ShapeEvent[];
}

export type ToModel =
  | { type: "world"; id: number; setup: WorldSetup }
  | { type: "play"; on: boolean }
  | { type: "watch"; on: boolean }
  | { type: "sounding"; ask: number; lon: number; lat: number; zTop: number }
  /** Give the air over an area from now on, or once more from where it last began. */
  | { type: "follow"; ask: number; area: Area; nz: number; zTop: number; plan: LayerPlan | null; time: number; again: boolean }
  | { type: "reach"; time: number; area: Area }
  /** Weather made by hand. Until time moves on, each one replaces the one before. */
  | { type: "shape"; rev: number; shape: Shape }
  /** Rain of the storm simulation inside. */
  | { type: "storm"; report: StormReport }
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
  /** What is made by hand now. `draft`: time has not moved on since, so all of it can still be changed. */
  | {
      type: "shape"; id: number; rev: number; tuning: Tuning; pieces: Piece[]; draft: boolean; script: ShapeEvent[];
      /** It was more than the model can carry, and was taken back. */
      tooMuch: boolean;
    }
  | { type: "sounding"; ask: number; levels: SoundingLevel[] }
  | { type: "first"; ask: number; frame: LargeScaleFrame }
  | { type: "frame"; frame: LargeScaleFrame }
  | { type: "reached"; time: number };

/** Highs and lows need this long to grow from the first weak ones. A coarse grid is enough for that, s. */
const SPIN_UP = 9 * 86400;
/** A calm sky only has to settle over sea and land, s. */
const CALM_UP = 43200;
/**
 * Grids to grow the weather on and to go on with, and the last part of the growing that is done on the
 * fine one so that fronts sharpen, s. On the graphics card the cells are 75 km wide at 45° latitude.
 */
const ON_CARD = { coarse: { nx: 192, ny: 44 }, fine: { nx: 384, ny: 88 }, sharpen: 1.5 * 86400 };
const ON_PROCESSOR = { coarse: { nx: 108, ny: 28 }, fine: { nx: 192, ny: 54 }, sharpen: 0 };
/** Most steps on the graphics card between two looks at the mail. */
const ROUND = 96;
/** Weather time between two frames for the storm simulation, s. */
const FRAME_EVERY = 300;
/** Work between two looks at the mail, ms. */
const SLICE = 40;
/** Fastest showing: weather time per real second, s. */
const PLAY_RATE = 6 * 3600;
const MAP_EVERY = 120;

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
/** The graphics card, if it can do the work, and the model on it for each grid. */
const opening: Promise<WebGPUDevice | null> = openCard();
let card: WebGPUDevice | null = null;
let engine: GpuChannel | null = null;
const engines: GpuChannel[] = [];
/** Wall time and weather time at which the present showing began. */
let playFrom = { wall: 0, time: 0 };
let waiting: ToModel[] = [];

interface Follow {
  area: Area;
  lv: Levels;
  /** Weather time that belongs to storm time 0. */
  zero: number;
  target: number;
  next: number;
}
let follow: Follow | null = null;
let origin: { snap: ModelSnapshot; script: number } | null = null;
/** The weather before the changes that can still be taken back. */
let draft: { snap: ModelSnapshot; shape: Shape } | null = null;
let script: ShapeEvent[] = [];
/** Next event of a saved script to replay. */
let replay = 0;
let rev = 0;
/** Weather to go back to when a shape was too much. */
let safe: ModelSnapshot | null = null;
const SAFE_EVERY = 3 * 3600;

function goal(): number {
  return SPIN_UP + (world?.hours ?? 0) * 3600;
}

function sendStatus(force = false): void {
  const now = performance.now();
  if (!force && now - statusAt < 120) return;
  statusAt = now;
  const t = model?.time ?? 0;
  const from = world?.calm ? SPIN_UP - CALM_UP : 0;
  post({ type: "status", id, ready, failed, progress: Math.min(1, Math.max(0, (t - from) / (goal() - from))), hours: Math.max(0, (t - SPIN_UP) / 3600) });
}

const hourNow = () => (model!.time - SPIN_UP) / 3600;

function sendShape(tooMuch = false): void {
  if (!model) return;
  const now = model.aims();
  post({ type: "shape", id, rev, tuning: draft?.shape.tuning ?? now, pieces: model.working(), draft: !!draft, script, tooMuch });
}

/** Time is about to move on: what was made by hand is part of the weather from now on. */
function settle(): void {
  if (!draft || !model) return;
  script.push({ hour: hourNow(), gently: false, ...draft.shape });
  draft = null;
  safe = model.snapshot();
  sendShape();
}

function shapeNow(shape: Shape): void {
  if (!model) return;
  if (follow) {
    script.push({ hour: hourNow(), gently: true, ...shape });
    safe = model.snapshot();
    model.shape(shape, true);
  } else {
    if (draft) model.restore(draft.snap);
    draft = { snap: draft?.snap ?? model.snapshot(), shape };
    model.shape(shape, false);
    if (!model.healthy()) {
      model.restore(draft.snap);
      draft = null;
      sendShape(true);
      sendMap(true);
      return;
    }
  }
  mapTime = -1;
  sendShape();
  sendMap(true);
}

/** Go back to the last weather that was fine, and let go of what is being built. */
function takeBack(): boolean {
  if (!model || !safe || !script.length) return false;
  model.restore(safe);
  safe = null;
  model.letGo();
  const hour = hourNow();
  script = script.filter((e) => e.hour < hour - 1e-3);
  script.push({ hour, gently: true, tuning: model.aims(), pieces: [] });
  playFrom = { wall: performance.now(), time: model.time };
  sendShape(true);
  return true;
}

function sendMap(force = false): void {
  const now = performance.now();
  if (!watching || !model || mapTime === model.time || (!force && now - mapAt < MAP_EVERY)) return;
  mapAt = now;
  mapTime = model.time;
  const maps = model.maps();
  const { nx, ny, lat0, dLat } = model;
  post({ type: "map", id, state: { nx, ny, lat0, dLat, maps } }, Object.values(maps).map((a: Float32Array) => a.buffer));
  if (!draft && model.busyShaping()) sendShape();
}

function begin(setup: WorldSetup, next: number): void {
  world = setup;
  id = next;
  ready = failed = false;
  follow = null;
  origin = null;
  mapTime = -1;
  draft = safe = null;
  script = setup.script;
  replay = rev = 0;
  const grids = card ? ON_CARD : ON_PROCESSOR;
  engine = null;
  model = new ChannelModel({ ...(setup.calm ? grids.fine : grids.coarse), calm: setup.calm, south: setup.south, month: setup.month, seed: setup.seed });
  if (setup.calm) model.time = SPIN_UP - CALM_UP;
  sendStatus(true);
}

/** Weather time left until `to`, in steps. */
const stepsTo = (to: number) => Math.max(1, Math.ceil((to - model!.time) / model!.dt - 1e-6));

/** Take up to `most` steps: a round of them on the graphics card, or as many as fit in a slice of time. */
async function advance(most: number): Promise<void> {
  const m = model!;
  if (engine) {
    let count = Math.min(most, ROUND);
    if (m.needsShaping()) count = Math.min(count, m.stepsToShape());
    try {
      await engine.run(m, count);
      m.shapeIfDue();
      return;
    } catch (err) {
      console.error("Stormforge: the synoptic model goes on without the graphics card.", err);
      card = null;
      engine = null;
      for (const e of engines) e.dispose();
      engines.length = 0;
      // The fine grid is too much for the processor to grow weather on.
      if (!ready) {
        begin(world!, id);
        return;
      }
    }
  }
  const t0 = performance.now();
  for (let n = 0; n < most && performance.now() - t0 < SLICE; n++) m.step();
}

/** Put a model on its grid to work, on the graphics card when there is one. */
async function use(next: ChannelModel): Promise<void> {
  model = next;
  engine = null;
  if (!card) return;
  try {
    let found = engines.find((e) => e.nx === next.nx && e.ny === next.ny);
    if (!found) engines.push((found = await GpuChannel.create(card, next)));
    engine = found;
  } catch (err) {
    console.error("Stormforge: no synoptic model on the graphics card.", err);
    card = null;
    begin(world!, id);
  }
}

/** One piece of work. False when there is nothing to do until the next message. */
async function some(): Promise<boolean> {
  if (!model || !world || failed) return false;
  if (!ready) {
    const { fine, sharpen } = card ? ON_CARD : ON_PROCESSOR;
    if (!engine && card) {
      const first = model;
      await use(model);
      if (model !== first) return true;
    }
    if (model.nx !== fine.nx) {
      const until = SPIN_UP - sharpen;
      if (model.time < until) {
        await advance(stepsTo(until));
        return true;
      }
      const next = new ChannelModel({ ...fine, south: world.south, month: world.month, seed: world.seed });
      next.takeFrom(model);
      // Time counts from here, whatever the steps of the coarse grid came to.
      next.time = until;
      model = next;
      await use(next);
      return true;
    }
    while (replay < script.length && hourNow() >= script[replay].hour - 1e-3) {
      const e = script[replay++];
      model.shape(e, e.gently);
    }
    if (model.time < goal()) {
      const event = replay < script.length ? SPIN_UP + script[replay].hour * 3600 : Infinity;
      await advance(stepsTo(Math.min(goal(), event)));
      return true;
    }
    ready = true;
    safe = null;
    sendShape();
    playFrom = { wall: performance.now(), time: model.time };
    sendStatus(true);
    const held = waiting;
    waiting = [];
    for (const m of held) handle(m);
    return true;
  }
  if (follow) {
    const end = follow.zero + follow.target;
    if (model.time >= end) return false;
    await advance(stepsTo(Math.min(end, follow.zero + follow.next)));
    const at = model.time - follow.zero;
    if (at >= follow.next - 1e-6) {
      const frame = areaFrame(model, follow.area, follow.lv, at);
      follow.next = at + FRAME_EVERY;
      post({ type: "frame", frame }, [frame.data.buffer]);
    }
    return true;
  }
  if (!playing) return false;
  const now = playFrom.time + ((performance.now() - playFrom.wall) / 1000) * PLAY_RATE;
  if (model.time > now) await new Promise((done) => setTimeout(done, 15));
  else {
    await advance(stepsTo(now));
    // Slower than the clock: what was missed is not made up for later.
    if (now - model.time > PLAY_RATE) playFrom = { wall: performance.now(), time: model.time };
  }
  return true;
}

async function work(): Promise<void> {
  card = await opening;
  for (;;) {
    for (const m of mail.splice(0)) handle(m);
    const was = model;
    const busy = await some();
    if (busy && model && model === was && !failed && !model.healthy() && !(ready && takeBack())) {
      failed = true;
      sendStatus(true);
    }
    if (busy && model && ready && script.length && !failed && (!safe || model.time - safe.time > SAFE_EVERY)) safe = model.snapshot();
    sendStatus(!busy);
    sendMap(!busy);
    if (busy) {
      // Let messages in.
      if (!engine) await new Promise((done) => setTimeout(done, 0));
      continue;
    }
    if (mail.length) continue;
    if (follow && model && ready) post({ type: "reached", time: model.time - follow.zero });
    break;
  }
}

/** Messages wait here while steps are being taken: nothing may change the air under them. */
const mail: ToModel[] = [];
let working = false;

async function wake(): Promise<void> {
  if (working) return;
  working = true;
  try {
    do await work();
    while (mail.length);
  } catch (err) {
    console.error("Stormforge synoptic model:", err);
    failed = true;
    sendStatus(true);
  } finally {
    working = false;
  }
}

function handle(m: ToModel): void {
  if ((m.type === "sounding" || m.type === "follow" || m.type === "shape") && !ready) {
    waiting.push(m);
    return;
  }
  if (m.type === "world") {
    waiting = [];
    begin(m.setup, m.id);
  } else if (m.type === "play") {
    if (m.on) settle();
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
    settle();
    model.stormInside(null);
    if (m.again && origin) {
      model.restore(origin.snap);
      script.length = origin.script;
      safe = null;
      mapTime = -1;
      sendShape();
    } else origin = { snap: model.snapshot(), script: script.length };
    follow = { area: m.area, lv: new Levels(m.nz, m.zTop, m.plan), zero: model.time - m.time, target: m.time, next: m.time + FRAME_EVERY };
    const frame = areaFrame(model, m.area, follow.lv, m.time);
    post({ type: "first", ask: m.ask, frame }, [frame.data.buffer]);
  } else if (m.type === "reach" && follow) {
    follow.target = Math.max(follow.target, m.time);
    follow.area = m.area;
  } else if (m.type === "shape") {
    rev = m.rev;
    shapeNow(m.shape);
  } else if (m.type === "storm") {
    if (follow) model?.stormInside(m.report);
  } else if (m.type === "release") {
    model?.stormInside(null);
    follow = null;
    playFrom = { wall: performance.now(), time: model?.time ?? 0 };
  }
}

self.onmessage = (ev: MessageEvent) => {
  mail.push(ev.data as ToModel);
  void wake();
};
