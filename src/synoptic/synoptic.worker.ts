/** Runs the synoptic model beside the storm simulation and the screen. */
import { Levels, type LayerPlan } from "../sim/levels";
import type { LargeScaleFrame } from "../sim/largeScale";
import type { SoundingLevel } from "../sim/thermo";
import { areaFrame, areaRows, soundingAt, type Area } from "./area";
import { type Piece, type Shape, type ShapeEvent, type Tuning } from "./shaping";
import { openCard, GpuChannel, TooLarge } from "./gpuChannel";
import { gridFor, kmOf, type Grid } from "./grids";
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
  /** Width of a cell, km. */
  km: number;
  /** Changes of the clock on the way: hours of weather, and the hour at 0° of longitude from then on. */
  suns: [number, number][];
  /** Hours of weather at which this grid takes over from coarser ones. */
  from: number;
}

/** The clock of the storm simulation: the sun over the middle of its area at storm time `time`. */
export interface StormSun {
  time: number;
  hour: number;
  /** How many times faster than nature the day goes by. */
  rate: number;
  month: number;
}

export type ToModel =
  | { type: "world"; id: number; setup: WorldSetup }
  | { type: "play"; on: boolean }
  | { type: "watch"; on: boolean }
  | { type: "sounding"; ask: number; lon: number; lat: number; zTop: number }
  /** Give the air over an area from now on, or once more from where it last began. */
  | { type: "follow"; ask: number; area: Area; nz: number; zTop: number; plan: LayerPlan | null; time: number; again: boolean; sun: StormSun }
  | { type: "reach"; time: number; area: Area; sun: StormSun }
  /** The hour at 0° of longitude that the weather of now has. */
  | { type: "sun"; utc: number }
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
  | { type: "status"; id: number; ready: boolean; progress: number; hours: number; failed: boolean; utc: number; suns: [number, number][]; km: number }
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
/** The weather grows on coarse grids first. This long before it is ready each finer one takes over, so that fronts sharpen, s. */
const SHARPEN: [nx: number, time: number][] = [[384, 1.5 * 86400], [576, 64800], [768, 43200], [1152, 32400], [1536, 21600], [2304, 14400]];
/** Most steps on the graphics card between two looks at the mail, and how long they may take, ms. */
const ROUND = 96;
const ROUND_MS = 250;
/** Weather time between two frames for the storm simulation, s. */
const FRAME_EVERY = 300;
/** Work between two looks at the mail, ms. */
const SLICE = 40;
/** Fastest showing: weather time per real second, s. */
const PLAY_RATE = 6 * 3600;
const MAP_EVERY = 120;
/** While a storm runs, its graphics card has better things to do. */
const MAP_EVERY_LIVE = 1000;
/** Weather time between two looks whether the numbers are still those of weather, s. */
const CHECK_EVERY = 3 * 3600;
/** Maps are no finer than this many columns. */
const MAP_COLUMNS = 1200;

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
/** The grids on the way to the first weather, each with the weather time at which it hands over to the next. */
let stages: (Grid & { until: number })[] = [];
let stage = 0;
let suns: [number, number][] = [];
let sunAt = 0;
let checkedAt = 0;
let mapCost = 0;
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
  month: number;
}
let follow: Follow | null = null;
/** What the storm simulation last said about its clock. */
let newSun: StormSun | null = null;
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

/** Share of the work done that it takes to grow the weather. */
function progress(): number {
  const t = model?.time ?? 0;
  let from = world?.calm ? SPIN_UP - CALM_UP : 0;
  let all = 0;
  let done = 0;
  for (const [n, g] of stages.entries()) {
    const to = n === stages.length - 1 ? goal() : g.until;
    const work = Math.max(0, to - from) * g.nx ** 3;
    all += work;
    if (n < stage) done += work;
    else if (n === stage && to > from) done += (work * Math.min(to - from, Math.max(0, t - from))) / (to - from);
    from = Math.max(from, to);
  }
  return all > 0 ? done / all : 1;
}

function sendStatus(force = false): void {
  const now = performance.now();
  if (!force && now - statusAt < 120) return;
  statusAt = now;
  const t = model?.time ?? 0;
  post({
    type: "status", id, ready, failed, progress: progress(), hours: Math.max(0, (t - SPIN_UP) / 3600),
    utc: model?.utc() ?? 0, suns, km: kmOf(model?.nx ?? stages[stages.length - 1]?.nx ?? 384),
  });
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
    if (draft) {
      const utc = model.utc();
      model.restore(draft.snap);
      model.setSun(utc);
    }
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

/** Another hour for the weather of now. */
function sunNow(utc: number): void {
  if (!model) return;
  const hour = hourNow();
  const shape = draft?.shape;
  if (draft) model.restore(draft.snap);
  model.setSun(utc);
  suns = suns.filter((x) => x[0] < hour - 1e-3);
  suns.push([hour, utc]);
  if (suns.length > 200) suns.shift();
  if (draft && shape) model.shape(shape, false);
  mapTime = -1;
  sendStatus(true);
  sendMap(true);
}

/** The storm simulation has its own clock, which may run faster, and be changed by hand. */
async function stormSun(sun: StormSun): Promise<void> {
  if (!model || !follow) return;
  const rate = sun.rate;
  const at = follow.zero + sun.time;
  const wanted = sun.hour - follow.area.lon / 15;
  const off = ((((wanted - model.utc(at)) % 24) + 36) % 24) - 12;
  if (Math.abs(off) > 0.2 || model.sunRate !== rate) {
    await home();
    model.setSun(wanted + (rate * (model.time - at)) / 3600, rate);
  }
  if (sun.month !== follow.month) model.setMonth(sun.month);
  follow.month = sun.month;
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

const mapDue = () =>
  watching && !!model && mapTime !== model.time && performance.now() - mapAt >= Math.max(follow ? MAP_EVERY_LIVE : MAP_EVERY, 3 * mapCost);

/** Needs the air in memory. */
function sendMap(force = false): void {
  if (!model || !watching || mapTime === model.time || (!force && !mapDue())) return;
  const began = performance.now();
  mapTime = model.time;
  const every = model.nx > MAP_COLUMNS ? 2 : 1;
  const maps = model.maps(every);
  const { nx, ny, lat0, dLat } = model;
  post({ type: "map", id, state: { nx: nx / every, ny: ny / every, lat0, dLat: dLat * every, maps } }, Object.values(maps).map((a: Float32Array) => a.buffer));
  mapAt = performance.now();
  mapCost = mapAt - began;
  if (!draft && model.busyShaping()) sendShape();
}

/** The grids for cells of this width. Without a graphics card only coarse ones are quick enough. */
function plan(setup: WorldSetup): void {
  const want = gridFor(setup.km);
  const from = SPIN_UP + setup.from * 3600;
  stages = [];
  if (!card) {
    if (!setup.calm) stages.push({ nx: 108, ny: 28, until: from });
    stages.push(want.nx <= 144 ? { nx: 144, ny: 40, until: from } : { nx: 192, ny: 54, until: from });
    return;
  }
  const time = (nx: number) => SHARPEN.find((x) => nx <= x[0])![1];
  if (want.nx > 192 && !setup.calm) stages.push({ nx: 192, ny: 44, until: from - time(Math.min(384, want.nx)) });
  if (want.nx > 384) stages.push({ nx: 384, ny: 88, until: from - time(Math.min(1152, want.nx)) });
  if (want.nx > 1152) stages.push({ nx: 1152, ny: 264, until: from - time(want.nx) });
  stages.push({ ...want, until: from });
}

function begin(setup: WorldSetup, next: number): void {
  world = setup;
  id = next;
  ready = failed = false;
  follow = newSun = null;
  origin = null;
  mapTime = -1;
  draft = safe = null;
  script = setup.script;
  replay = rev = 0;
  suns = setup.suns;
  sunAt = checkedAt = 0;
  stage = 0;
  plan(setup);
  engine = null;
  // Large grids hold a lot of memory.
  for (const e of engines.splice(0)) {
    if (e.nx <= 384) engines.push(e);
    else e.dispose();
  }
  model = new ChannelModel({ nx: stages[0].nx, ny: stages[0].ny, calm: setup.calm, south: setup.south, month: setup.month, seed: setup.seed });
  if (setup.calm) model.time = SPIN_UP - CALM_UP;
  sendStatus(true);
}

/** Weather time left until `to`, in steps. */
const stepsTo = (to: number) => Math.max(1, Math.ceil((to - model!.time) / model!.dt - 1e-6));

/** Go on without the graphics card. */
function dropCard(err: unknown): void {
  console.error("Stormforge: the synoptic model goes on without the graphics card.", err);
  card = engine = null;
  for (const e of engines.splice(0)) e.dispose();
  if (!ready || !model) return begin(world!, id);
  // Fine grids are too much for the processor.
  const next = new ChannelModel({ nx: 192, ny: 54, south: model.south, month: model.month, seed: model.seed });
  next.takeFrom(model);
  model = next;
  origin = draft = safe = null;
  sendShape();
  sendStatus(true);
}

/** Have the air in memory. */
async function home(rows?: [number, number]): Promise<void> {
  try {
    await engine?.fetch(rows);
  } catch (err) {
    dropCard(err);
  }
}

/** Take up to `most` steps: a round of them on the graphics card, or as many as fit in a slice of time. */
async function advance(most: number): Promise<void> {
  const m = model!;
  if (engine) {
    let count = Math.min(most, ROUND, Math.max(3, Math.round(ROUND_MS / engine.stepMs)), m.stepsToSeason());
    if (m.needsShaping()) count = Math.min(count, m.stepsToShape());
    try {
      await engine.run(m, count);
      m.seasonIfDue();
      if (m.shapeDue()) {
        await engine.fetch();
        m.shapeIfDue();
      }
    } catch (err) {
      dropCard(err);
    }
    return;
  }
  const t0 = performance.now();
  for (let n = 0; n < most && performance.now() - t0 < SLICE; n++) m.step();
}

/** The model for a grid on the graphics card. */
async function engineFor(m: ChannelModel): Promise<GpuChannel> {
  let found = engines.find((e) => e.nx === m.nx && e.ny === m.ny);
  if (!found) engines.push((found = await GpuChannel.create(card!, m)));
  return found;
}

/** Hand the weather over to the next finer grid. Where there is no room for it, this one is the last. */
async function refine(): Promise<void> {
  await home();
  const from = model!;
  const { until } = stages[stage];
  try {
    const next = new ChannelModel({ nx: stages[stage + 1].nx, ny: stages[stage + 1].ny, south: world!.south, month: world!.month, seed: world!.seed });
    const on = card ? await engineFor(next) : null;
    next.takeFrom(from);
    // Time counts from here, whatever the steps of the coarse grid came to.
    next.time = until;
    model = next;
    engine = on;
    stage++;
  } catch (err) {
    if (!(err instanceof TooLarge || err instanceof RangeError)) return dropCard(err);
    console.warn(`Stormforge: no room for a synoptic grid of ${stages[stage + 1].nx} columns.`);
    stages.length = stage + 1;
  }
}

/** One piece of work. False when there is nothing to do until the next message. */
async function some(): Promise<boolean> {
  if (!model || !world || failed) return false;
  if (!ready) {
    if (!engine && card) {
      try {
        engine = await engineFor(model);
      } catch (err) {
        dropCard(err);
      }
      return true;
    }
    const last = stage === stages.length - 1;
    const end = last ? goal() : stages[stage].until;
    const due = (list: { length: number }, at: number, hour: () => number) => at < list.length && hourNow() >= hour() - 1e-3;
    if (due(suns, sunAt, () => suns[sunAt][0]) || due(script, replay, () => script[replay].hour)) await home();
    while (due(suns, sunAt, () => suns[sunAt][0])) model.setSun(suns[sunAt++][1]);
    while (replay < script.length && hourNow() >= script[replay].hour - 1e-3) {
      const e = script[replay++];
      model.shape(e, e.gently);
    }
    if (model.time < end) {
      const event = SPIN_UP + 3600 * Math.min(replay < script.length ? script[replay].hour : Infinity, sunAt < suns.length ? suns[sunAt][0] : Infinity);
      await advance(stepsTo(Math.min(end, event)));
      return true;
    }
    if (!last) {
      await refine();
      return true;
    }
    await home();
    if (!engine && card) return true;
    ready = true;
    safe = null;
    sendShape();
    playFrom = { wall: performance.now(), time: model.time };
    sendStatus(true);
    const held = waiting;
    waiting = [];
    for (const m of held) await handle(m);
    return true;
  }
  if (follow) {
    if (newSun) await stormSun(newSun);
    newSun = null;
    const end = follow.zero + follow.target;
    if (model.time >= end) return false;
    await advance(stepsTo(Math.min(end, follow.zero + follow.next)));
    const at = model.time - follow.zero;
    if (at >= follow.next - 1e-6) {
      await home(areaRows(model, follow.area));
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
    for (const m of mail.splice(0)) {
      if (m.type !== "reach" && m.type !== "storm" && m.type !== "world") await home();
      await handle(m);
    }
    const was = model;
    const busy = await some();
    const keep = busy && ready && script.length > 0 && (!safe || (model?.time ?? 0) - safe.time > SAFE_EVERY);
    const check = busy && !!model && Math.abs(model.time - checkedAt) > CHECK_EVERY;
    if (!busy || keep || check || mapDue()) {
      await home();
      if (model) checkedAt = model.time;
      if (busy && model && model === was && !failed && !model.healthy() && !(ready && takeBack())) {
        failed = true;
        sendStatus(true);
      }
      if (keep && model && !failed) safe = model.snapshot();
      sendMap(!busy);
    }
    sendStatus(!busy);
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

async function handle(m: ToModel): Promise<void> {
  if ((m.type === "sounding" || m.type === "follow" || m.type === "shape" || m.type === "sun") && !ready) {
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
    follow = { area: m.area, lv: new Levels(m.nz, m.zTop, m.plan), zero: model.time - m.time, target: m.time, next: m.time + FRAME_EVERY, month: m.sun.month };
    await stormSun(m.sun);
    const frame = areaFrame(model, m.area, follow.lv, m.time);
    post({ type: "first", ask: m.ask, frame }, [frame.data.buffer]);
  } else if (m.type === "reach" && follow) {
    follow.target = Math.max(follow.target, m.time);
    follow.area = m.area;
    newSun = m.sun;
  } else if (m.type === "sun") {
    sunNow(m.utc);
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
