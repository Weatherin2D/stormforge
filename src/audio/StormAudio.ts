/**
 * Stormforge sound: rain, wind, hail, tornado, thunder, footsteps and the quiet of the country and town,
 * all made by the program (nothing is downloaded). `beds.ts` makes the lasting sounds, `mix.ts` decides
 * how loud each is, this file plays them.
 *
 * Output chain:
 *   voices -> master -> volume -> high-pass (95 Hz when speaker-safe) + overtones of the lost bass
 *          -> soft ceiling -> speakers
 * Nothing on the way turns itself down. Compressors and limiters did, and every loud clap or stone took
 * the rain and wind with it. Instead the beds share a fixed loudness budget (`update`), thunder is
 * rounded off when it is made, and only the rare peak that is still too high is bent over.
 *
 * Thunder: every segment of the real bolt channel emits when it fires, travels
 * to the listener at the local speed of sound (slower in cold air aloft), is
 * dulled by distance, by the altitude it came from, and by the cloud and rain
 * between it and the listener (sampled from the live volume), and arrives from
 * its own direction. All distances are in KILOMETRES, heights above the ground.
 */
import { BEDS, HITS, makeBed, makeHits, STONE_CM, type Bed, type Hits } from "./beds";
import { mixFor, type AudioWeather } from "./mix";
import type { SoundMade } from "./sound.worker";

export type { AudioWeather };

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const ss = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const RND = Math.random;
const TAU = Math.PI * 2;

export type V3 = [number, number, number];

export type ThunderType = "CG-" | "CG+" | "MCG" | "CA" | "CC" | "IC" | "SHEET" | "CRAWL";

/**
 * A lightning event as the thunder engine hears it.
 * `segs` rows: [ax, ay, az, brightness, bx, by, bz, width, birth(s), kind, seed]
 * kind: 0 main channel, 1 fork, 2 sub-fork, 3 twig, 4 streamer.
 */
export interface ThunderEvent {
  type: ThunderType;
  /** Strength 0..1. */
  s: number;
  mid: V3;
  A?: V3;
  segs?: number[][];
  /** [time (s) since the flash started, relative amplitude] per return stroke. */
  strokes?: [number, number][];
  /** 6 light points, xyz + weight (used when there are no segments). */
  lp?: ArrayLike<number>;
}

export interface ThunderListener {
  /** Km from the domain centre, height above ground in km. */
  pos: V3;
  /** Heading as atan2(forward.x, forward.z). */
  yaw: number;
}

export interface ThunderInfo {
  name: string;
  delay: number;
  rmin: number;
  rbar: number;
  alt: number;
  cloud: number;
  rain: number;
  len: number;
  echo: boolean;
  peak: number;
  rms: number;
  strokes: number;
}

export interface AudioHost {
  /** Cloud and rain optical depth (km-equivalents) along a straight sound path. */
  medium(a: V3, b: V3): [number, number];
}

const TH: Record<string, number> = {
  "CG-": 1,
  "CG+": 1.35,
  MCG: 1.1,
  CA: 0.8,
  CC: 0.65,
  IC: 0.6,
  SHEET: 0.5,
  CRAWL: 0.7,
};
const CS0 = 0.3432; // km/s at 15 C
const TSR = 22050; // thunder render sample rate
const ED = 16; // envelope hop (samples)
const ER = TSR / ED;
const BC = [77, 274, 894, 3100]; // band centres, Hz
const BT = [1.5, 1.15, 0.8, 0.5]; // band weights
const BTAU = [0.4, 0.2, 0.1, 0.05]; // band decay (s)
const BATT = [0.025, 0.012, 0.006, 0.003]; // band attack (s)
const CKG = 6;
/** Sound is ~10% slower at 9 km than at the ground. */
const csAt = (y: number): number => CS0 * Math.sqrt(Math.max(0.62, 1 - (6.5 * Math.max(y, 0)) / 293));
const bandW = (fc: number, b: number): number => BT[b] / (1 + Math.pow(BC[b] / fc, 4));

type Buf = AudioBuffer;

function normalise(buf: Buf, rms: number): void {
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    let s = 0;
    for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    const k = rms / Math.sqrt(s / d.length + 1e-12);
    for (let i = 0; i < d.length; i++) d[i] *= k;
  }
}

function thName(
  ev: ThunderEvent,
  rmin: number,
  rbar: number,
  alt: number,
  ct: number,
  rt: number,
): string {
  const T = ev.type;
  const mut = ct + 1.6 * rt;
  const pre = mut > 5 ? "Muffled " : "";
  let n: string;
  if (T === "SHEET") n = rmin < 5 ? "Soft growl" : "Faint far-off mutter";
  else if (T === "CRAWL") n = "Long anvil growl";
  else if (T === "CG+") n = rmin < 3 ? "Booming peal" : "Deep, drawn-out boom";
  else if (T === "MCG") n = rmin < 3 ? "Stuttering cracks" : "Stuttering rumble";
  else if (T === "CG-")
    n =
      rmin < 0.35
        ? "Ear-splitting crack"
        : rmin < 1.5
          ? "Sharp crack and clap"
          : rmin < 4
            ? "Thunderclap, then roll"
            : rmin < 10
              ? "Rolling rumble"
              : "Distant mutter";
  else if (T === "CA") n = rmin < 4 ? "Ripping flutter" : "Rippling rumble";
  else
    n =
      rmin < 4
        ? "Crackling flutter"
        : rmin < 12
          ? alt > 6
            ? "High, long cloud rumble"
            : "Long cloud rumble"
          : "Distant grumble";
  return pre ? pre + n.charAt(0).toLowerCase() + n.slice(1) : n;
}

/** Loudness of the lasting sounds together, before the volume (root mean square). */
const BUDGET = { safe: 0.15, open: 0.17 };
const BED_RMS = 0.1;
/** The made sounds reach 16 kHz and no higher, which saves memory and time. */
const MADE_RATE = 32000;
/** Which group a bed sits in: each group has its own side, gusts and filter. */
type Group = "plain" | "wind" | "shaft" | "tornado" | "hail" | "water" | "snow";
const GROUP: Partial<Record<Bed, Group>> = {
  air: "wind", gale: "wind", howl: "wind", trees: "wind", grass: "wind",
  snow: "snow", shaft: "shaft", tornado: "tornado", torrent: "tornado", debris: "tornado",
  hailRoar: "hail", surf: "water",
};

/** One lasting sound. It only runs while it can be heard, which keeps the sound thread light. */
interface Layer {
  buf: Buf | null;
  g: GainNode;
  src: AudioBufferSourceNode[];
  /** When it was last asked for, s. */
  used: number;
}

export class StormAudio {
  on = false;
  ctx: AudioContext | null = null;
  /** Smoothing time constant for the ambient layers. */
  tc = 0.35;
  safe = true;
  stats: Record<string, number | string> = {};
  lastThunder: ThunderInfo | null = null;
  onThunder: ((info: ThunderInfo) => void) | null = null;
  // Test / tuning hooks.
  noMedium = false;
  thGain = 1;
  /** Make and render everything at once instead of off the page's thread. */
  sync = false;
  noDelay = false;
  clock: (() => number) | null = null;
  /** Thunder voices that may sound at once (each holds a long stereo buffer). */
  maxThunder = 5;

  M!: GainNode;
  V!: GainNode;
  private hp1!: BiquadFilterNode;
  private hp2!: BiquadFilterNode;
  private pbG!: GainNode;
  private out!: GainNode;
  private TN4: Float32Array[] | null = null;
  private NB!: { white: Buf; pink: Buf; brown: Buf };
  private layers = new Map<Bed, Layer>();
  private hits = new Map<Hits, Buf[]>();
  private worker: Worker | null = null;
  private pans: Partial<Record<Group, StereoPannerNode | GainNode>> = {};
  private shaftLP!: BiquadFilterNode;
  private torLP!: BiquadFilterNode;
  private hailLP!: BiquadFilterNode;
  private howlF: BiquadFilterNode[] = [];
  private gustG: GainNode[] = [];
  private buffetG: GainNode[] = [];
  private lastHail = 0;
  private hailBudget = 0;
  private lastHit = 0;
  private bodyAcc = 0;
  private lastUpd = 0;
  private thunderVoices = 0;
  /** How wet things still are from earlier rain, 0..1. */
  private wet = 0;
  private town = 0;
  private birdAt = 0;
  private sirenOn = 0;
  private offTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: AudioHost) {}

  private t0(): number {
    return this.clock ? this.clock() : this.ctx!.currentTime;
  }

  // ---------------------------------------------------------------- helpers
  private noise(kind: "white" | "pink" | "brown", sec: number, rms: number): Buf {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const n = Math.floor(sec * sr);
    const b = ctx.createBuffer(2, n, sr);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      const w = new Float32Array(n);
      for (let i = 0; i < n; i++) w[i] = Math.random() * 2 - 1;
      if (kind === "white") {
        d.set(w);
        continue;
      }
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
      // Two passes: the loop point is seamless.
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < n; i++) {
          const x = w[i];
          let y: number;
          if (kind === "pink") {
            b0 = 0.99886 * b0 + x * 0.0555179;
            b1 = 0.99332 * b1 + x * 0.0750759;
            b2 = 0.969 * b2 + x * 0.153852;
            b3 = 0.8665 * b3 + x * 0.3104856;
            b4 = 0.55 * b4 + x * 0.5329522;
            b5 = -0.7616 * b5 - x * 0.016898;
            y = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + x * 0.5362) * 0.11;
            b6 = x * 0.115926;
          } else {
            last = (last + 0.02 * x) / 1.02;
            y = last * 3.5;
          }
          if (pass) d[i] = y;
        }
      }
    }
    normalise(b, rms);
    return b;
  }

  /**
   * A slow random signal between -1 and 1 wandering at roughly `hz`: brown noise played very slowly.
   * It can never pass those ends, so a gain it moves never falls to nothing.
   */
  private wander(hz: number): AudioNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = this.NB.brown;
    s.loop = true;
    s.playbackRate.value = hz / 150;
    const lp = this.biq("lowpass", Math.max(1, hz * 4), 0.5);
    const bound = this.ctx!.createWaveShaper();
    const curve = new Float32Array(257);
    for (let i = 0; i < 257; i++) curve[i] = Math.tanh(2 * (i / 128 - 1));
    bound.curve = curve;
    s.connect(lp);
    lp.connect(bound);
    s.start(0, RND() * 20);
    return bound;
  }

  private biq(type: BiquadFilterType, f: number, q?: number): BiquadFilterNode {
    const b = this.ctx!.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    if (q != null) b.Q.value = q;
    // Pitches move slowly here: working them out every 3 ms instead of every sample saves most of the cost.
    for (const p of [b.frequency, b.detune, b.Q, b.gain]) {
      if (p.automationRate) p.automationRate = "k-rate";
    }
    return b;
  }

  private gain(v: number): GainNode {
    const g = this.ctx!.createGain();
    g.gain.value = v;
    return g;
  }

  private panner(p: number): StereoPannerNode | GainNode {
    const ctx = this.ctx!;
    if (ctx.createStereoPanner) {
      const n = ctx.createStereoPanner();
      n.pan.value = clamp(p, -1, 1);
      return n;
    }
    return this.gain(1);
  }

  /** Band-limited noise carriers for thunder (40-150 / 150-500 / 500-1600 / 1600-6000 Hz). */
  private mkThunderNoise(): Float32Array[] {
    const n = TSR * 16;
    const out: Float32Array[] = [];
    for (const [fl, fh] of [
      [40, 150],
      [150, 500],
      [500, 1600],
      [1600, 6000],
    ]) {
      const w = new Float32Array(n);
      for (let i = 0; i < n; i++) w[i] = Math.random() * 2 - 1;
      const ah = 1 - Math.exp((-TAU * fh) / TSR);
      const al = 1 - Math.exp((-TAU * fl) / TSR);
      let h1 = 0, h2 = 0, l1 = 0, l2 = 0, e = 0;
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < n; i++) {
          const x = w[i];
          h1 += ah * (x - h1);
          h2 += ah * (h1 - h2);
          l1 += al * (x - l1);
          l2 += al * (l1 - l2);
          if (pass) {
            const y = h2 - l2;
            w[i] = y;
            e += y * y;
          }
        }
      }
      const k = 1 / Math.sqrt(e / n + 1e-12);
      for (let i = 0; i < n; i++) w[i] *= k;
      out.push(w);
    }
    return out;
  }

  // -------------------------------------------------------------------- init
  init(existing?: AudioContext): AudioContext {
    const Ctor: typeof AudioContext =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    // A longer buffer than for a game: the storm keeps the computer busy, and a short one stutters.
    const ctx = existing ?? new Ctor({ latencyHint: "playback" });
    this.ctx = ctx;
    this.layers = new Map();
    this.hits = new Map();
    this.gustG = [];
    this.buffetG = [];
    this.howlF = [];
    this.lastHail = this.hailBudget = this.lastHit = this.bodyAcc = this.lastUpd = 0;
    this.thunderVoices = this.wet = this.birdAt = this.sirenOn = 0;
    const gain = (v: number) => this.gain(v);
    const biq = (t: BiquadFilterType, f: number, q?: number) => this.biq(t, f, q);

    // Output stage.
    const M = gain(0);
    const V = gain(0.5);
    M.connect(V);
    this.M = M;
    this.V = V;
    const hp1 = biq("highpass", this.safe ? 95 : 20, 0.5412);
    const hp2 = biq("highpass", this.safe ? 95 : 20, 1.3066);
    V.connect(hp1);
    hp1.connect(hp2); // 4th-order high-pass (Butterworth)
    this.hp1 = hp1;
    this.hp2 = hp2;
    // The deep rumble re-created as harmonics a small speaker CAN play.
    const bl = biq("lowpass", 115, 0.7);
    const pre = gain(2);
    const bsh = ctx.createWaveShaper();
    const bh = biq("highpass", 125, 0.7);
    const bl2 = biq("lowpass", 400, 0.7);
    const pbG = gain(this.safe ? 0.45 : 0);
    this.pbG = pbG;
    const cv = new Float32Array(2049);
    for (let i = 0; i < 2049; i++) cv[i] = Math.tanh(2.4 * (i / 1024 - 1)) / Math.tanh(2.4);
    bsh.curve = cv;
    V.connect(bl);
    bl.connect(pre);
    pre.connect(bsh);
    bsh.connect(bh);
    bh.connect(bl2);
    bl2.connect(pbG);
    const mix = gain(0.5); // the ceiling's curve covers -2 .. 2
    hp2.connect(mix);
    pbG.connect(mix);
    const ceiling = ctx.createWaveShaper();
    const cc = new Float32Array(4097);
    for (let i = 0; i < 4097; i++) {
      const x = (i / 2048 - 1) * 2;
      const a = Math.abs(x);
      cc[i] = Math.sign(x) * (a < 0.6 ? a : 0.6 + 0.3 * Math.tanh((a - 0.6) / 0.3));
    }
    ceiling.curve = cc;
    const out = gain(this.safe ? 0.86 : 0.96);
    this.out = out;
    mix.connect(ceiling);
    ceiling.connect(out);
    out.connect(ctx.destination);

    this.NB = { white: this.noise("white", 2.5, 0.3), pink: this.noise("pink", 6, 0.3), brown: this.noise("brown", 22, 0.3) };
    this.TN4 = this.mkThunderNoise();

    // Groups: side, distance filter, and the gusts that move them.
    const gust = this.wander(0.28);
    const buffet = this.wander(3.5);
    const moved = (mod: AudioNode, list: GainNode[] | null, depth: number, to: GainNode) => {
      const g = gain(depth);
      mod.connect(g);
      g.connect(to.gain);
      list?.push(g);
    };
    const into = {} as Record<Group, AudioNode>;
    const group = (name: Group, before?: AudioNode) => {
      const bus = gain(1);
      const pan = this.panner(0);
      if (before) {
        bus.connect(before);
        before.connect(pan);
      } else bus.connect(pan);
      pan.connect(M);
      into[name] = bus;
      this.pans[name] = pan;
      return bus;
    };
    group("plain");
    const wind = group("wind");
    moved(gust, this.gustG, 0.25, wind);
    moved(buffet, this.buffetG, 0, wind);
    moved(gust, this.gustG, 0.25, group("snow"));
    this.shaftLP = biq("lowpass", 900, 0.5);
    group("shaft", this.shaftLP);
    this.torLP = biq("lowpass", 400, 0.6);
    const tor = group("tornado", this.torLP);
    // It throbs like a goods train going by.
    moved(buffet, null, 0.3, tor);
    moved(this.wander(0.6), null, 0.2, tor);
    this.hailLP = biq("lowpass", 2600, 0.5);
    group("hail", this.hailLP);
    group("water");

    // The howl of a gale: two narrow voices and a whistle that slide with the gusts.
    const voice = gain(1);
    const slide = gain(600);
    gust.connect(slide);
    for (const [f, q, k] of [[370, 9, 2.6], [560, 12, 1.9], [1150, 22, 1.4]]) {
      const b = biq("bandpass", f, q);
      slide.connect(b.detune);
      const g = gain(k);
      voice.connect(b);
      b.connect(g);
      g.connect(into.wind);
      this.howlF.push(b);
    }

    for (const name of BEDS) {
      const g = gain(0);
      if (name === "howl") g.connect(voice);
      else g.connect(into[GROUP[name] ?? "plain"]);
      this.layers.set(name, { buf: null, g, src: [], used: 0 });
    }
    // Neighbouring roofs and trees gust on their own.
    for (const [name, hz] of [["trees", 0.5], ["downpour", 0.22], ["core", 0.4]] as const) {
      const layer = this.layers.get(name)!;
      const swell = gain(1);
      layer.g.disconnect();
      layer.g.connect(swell);
      swell.connect(into[GROUP[name] ?? "plain"]);
      moved(this.wander(hz), null, 0.24, swell);
    }
    this.load(ctx);
    return ctx;
  }

  private took(ctx: AudioContext, m: SoundMade): void {
    if (this.ctx !== ctx) return;
    const rate = MADE_RATE;
    if ("bed" in m) {
      const layer = this.layers.get(m.bed);
      if (!layer) return;
      const b = ctx.createBuffer(2, m.data[0].length, rate);
      b.getChannelData(0).set(m.data[0]);
      b.getChannelData(1).set(m.data[1]);
      layer.buf = b;
    } else {
      this.hits.set(
        m.hits,
        m.data.map((d) => {
          const b = ctx.createBuffer(1, d.length, rate);
          b.getChannelData(0).set(d);
          return b;
        }),
      );
    }
  }

  /** Gets the sounds made, in a worker where there is one. */
  private load(ctx: AudioContext): void {
    const rate = MADE_RATE;
    if (!this.sync && typeof Worker !== "undefined") {
      const w = new Worker(new URL("./sound.worker.ts", import.meta.url), { type: "module" });
      this.worker = w;
      let left = BEDS.length + HITS.length;
      w.onmessage = (e: MessageEvent<SoundMade>) => {
        this.took(ctx, e.data);
        if (--left === 0) {
          w.terminate();
          if (this.worker === w) this.worker = null;
        }
      };
      w.postMessage({ rate });
    } else {
      BEDS.forEach((bed, i) => this.took(ctx, { bed, data: makeBed(bed, rate, 101 + i * 7919) }));
      HITS.forEach((hits, i) => this.took(ctx, { hits, data: makeHits(hits, rate, 501 + i * 7919) }));
    }
  }

  /** Sets one bed's loudness, starting or stopping it as needed. */
  private play(name: Bed, level: number, t: number, tc: number): void {
    const layer = this.layers.get(name)!;
    if (level > 0.001 && layer.buf) {
      layer.used = t;
      if (!layer.src.length) {
        // Twice, at speeds that never line up, so the ear finds no loop. A siren and the sea keep their own time.
        const once = name === "siren" || name === "surf" || name === "city" || name === "howl";
        const mix = this.gain(once ? 1 : 0.72);
        mix.connect(layer.g);
        for (const speed of once ? [1] : [1, 0.887]) {
          const s = this.ctx!.createBufferSource();
          s.buffer = layer.buf;
          s.loop = true;
          s.playbackRate.value = speed;
          s.connect(mix);
          s.start(0, RND() * layer.buf.duration);
          layer.src.push(s);
        }
        layer.src[0].onended = () => mix.disconnect();
      }
    }
    layer.g.gain.setTargetAtTime(level, t, tc);
    if (layer.src.length && t - layer.used > 6) {
      for (const s of layer.src) s.stop();
      layer.src = [];
    }
  }

  setSafe(on: boolean): void {
    this.safe = !!on;
    if (!this.ctx) return;
    const t = this.t0();
    this.hp1.frequency.setTargetAtTime(on ? 95 : 20, t, 0.15);
    this.hp2.frequency.setTargetAtTime(on ? 95 : 20, t, 0.15);
    this.pbG.gain.setTargetAtTime(on ? 0.45 : 0, t, 0.15);
    this.out.gain.setTargetAtTime(on ? 0.86 : 0.96, t, 0.15);
  }

  /** Must be called from a user gesture the first time (browser autoplay rule). */
  toggle(on: boolean): boolean {
    if (on && !this.ctx) {
      try {
        this.init();
      } catch (e) {
        console.error("Stormforge sound failed to start", e);
        this.on = false;
        return false;
      }
    }
    this.on = on;
    const ctx = this.ctx;
    if (ctx) {
      if (this.offTimer) clearTimeout(this.offTimer);
      this.offTimer = null;
      if (on && ctx.resume) ctx.resume().catch(() => undefined);
      this.M.gain.setTargetAtTime(on ? 1 : 0, this.t0(), 0.2);
      // Once faded out, the sound thread can rest.
      if (!on && ctx.suspend && !this.clock) this.offTimer = setTimeout(() => void ctx.suspend().catch(() => undefined), 1500);
    }
    return on;
  }

  dispose(): void {
    this.on = false;
    if (this.offTimer) clearTimeout(this.offTimer);
    this.worker?.terminate();
    this.worker = null;
    const c = this.ctx;
    this.ctx = null;
    this.layers = new Map();
    this.hits = new Map();
    if (c && c.state !== "closed") void c.close().catch(() => undefined);
  }

  // ------------------------------------------------------------------ update
  update(s: AudioWeather): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    const t = this.t0();
    // A headset plugged in or a sleeping computer can stop the sound; start it again.
    if (!this.clock && ctx.state !== "running") ctx.resume().catch(() => undefined);
    const k = this.safe ? this.tc * 1.4 : this.tc;
    const set = (p: AudioParam, v: number, tc = k) => p.setTargetAtTime(v, t, tc);
    const dt = clamp(t - (this.lastUpd || t), 0, 0.5);
    this.lastUpd = t;
    const soaking = s.rate > 0.5 || s.hs > 0.1;
    this.wet = soaking ? Math.min(1, this.wet + dt / 20) : Math.max(0, this.wet - dt / 150);
    this.town = s.town;
    const m = mixFor(s, this.wet);
    set(this.V.gain, 1.5 * s.vol * s.vol, 0.1);

    // Everything shares one budget, so a wild storm is full without ever running into the ceiling.
    let power = 0;
    for (const name of BEDS) power += (m.beds[name] ?? 0) ** 2;
    const budget = this.safe ? BUDGET.safe : BUDGET.open;
    const fit = Math.min(1, budget / (BED_RMS * Math.sqrt(power) + 1e-9));
    for (const name of BEDS) {
      let v = (m.beds[name] ?? 0) * fit;
      if (name === "siren") {
        // It takes a while to wind up, then its horn turns round: louder each time it faces this way.
        this.sirenOn = clamp(this.sirenOn + (v > 0 ? dt / 7 : -dt / 10), 0, 1);
        const turn = 0.62 + 0.38 * Math.sin((t * Math.PI * 2) / 5.8);
        v = Math.max(v, this.sirenOn > 0 ? 0.35 * fit : 0) * this.sirenOn * turn;
        const pitch = 0.45 + 0.55 * Math.sqrt(this.sirenOn);
        for (const src of this.layers.get("siren")!.src) set(src.playbackRate, pitch * (1 + 0.008 * Math.sin((t * Math.PI * 2) / 5.8)), 0.2);
      }
      // Wildlife comes and goes slowly; the weather can change in a few tenths of a second.
      const slow = name === "crickets" || name === "cicadas" || name === "frogs" || name === "city" ? 2 : k;
      this.play(name, v, t, slow);
    }

    const pan = (g: Group, v: number) => {
      const p = (this.pans[g] as StereoPannerNode | undefined)?.pan;
      if (p) set(p, clamp(v || 0, -0.85, 0.85), 0.5);
    };
    pan("wind", s.pan);
    pan("snow", s.pan);
    pan("shaft", s.farPan);
    pan("tornado", s.torPan);
    pan("water", s.waterPan);
    set(this.shaftLP.frequency, m.shaftHz);
    set(this.torLP.frequency, m.tornadoHz);
    set(this.hailLP.frequency, m.hailHz);
    const steady = this.safe ? 0.65 : 1;
    for (const g of this.gustG) set(g.gain, m.gust * steady, 1);
    for (const g of this.buffetG) set(g.gain, m.buffet * steady, 1);
    const w = clamp(s.wind / 32, 0, 1);
    set(this.howlF[0].frequency, 270 + 270 * w, 0.8);
    set(this.howlF[1].frequency, 410 + 420 * w, 0.8);
    set(this.howlF[2].frequency, 850 + 800 * w, 0.8);

    this.callBirds(m.birds, t);

    // Stones landing on you: a thump on hood or shoulder now and then.
    const hs = s.hs > 0.01 ? s.hs : 0;
    if (s.walk && s.air > 0.9 && hs > 0.05) {
      this.bodyAcc += dt * hs * (0.5 + 0.4 * s.hailCm);
      if (this.bodyAcc >= 1) {
        this.bodyAcc -= 1;
        this.thwack(s.hailCm);
      }
    } else this.bodyAcc = 0;
  }

  /** A single sound from one side, done and gone. */
  private once(buf: Buf, amp: number, pan: number, speed = 1): void {
    const ctx = this.ctx!;
    const s = ctx.createBufferSource();
    s.buffer = buf;
    s.playbackRate.value = speed;
    const g = this.gain(amp);
    const p = this.panner(pan);
    s.connect(g);
    g.connect(p);
    p.connect(this.M);
    s.onended = () => p.disconnect();
    s.start(this.t0());
  }

  private callBirds(activity: number, t: number): void {
    const takes = this.hits.get("birds");
    if (!takes || activity < 0.03) {
      this.birdAt = Math.max(this.birdAt, t + 2);
      return;
    }
    if (t < this.birdAt) return;
    const far = RND();
    this.once(takes[Math.floor(RND() * takes.length)], (0.16 - 0.13 * far) * Math.min(1, 0.4 + activity), RND() * 1.6 - 0.8, 0.94 + 0.12 * RND());
    this.birdAt = t + (0.6 + 5 * RND()) / activity;
  }

  /** One stone landing near by; the rest of them are the roar of the beds. */
  hail(Dcm: number, vin: number, dx: number, dz: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    // Stones land all around; the close ones are what one makes out.
    if (RND() * (dx * dx + dz * dz) > 16) return;
    const t = this.t0();
    this.hailBudget = Math.min(6, this.hailBudget + (t - this.lastHail) * 22);
    this.lastHail = t;
    if (this.hailBudget < 1 || t - this.lastHit < 0.012) return;
    const dist = Math.hypot(dx, dz);
    const a = (clamp(vin / 22, 0.12, 1.4) * Math.pow(Dcm, 0.5) * 0.12) / (1 + dist * 0.2);
    if (a < 0.004) return;
    let size = 0;
    while (size < STONE_CM.length - 1 && Dcm > (STONE_CM[size] + STONE_CM[size + 1]) / 2) size++;
    const roll = RND();
    const on = roll < this.town * 0.45 ? "panel" : roll < 0.4 + this.town * 0.5 ? "hard" : "turf";
    const takes = this.hits.get(`${on}${size}` as Hits);
    if (!takes) return;
    this.hailBudget--;
    this.lastHit = t;
    const pan = clamp((dx / (Math.abs(dx) + Math.abs(dz) + 1e-3)) * 0.9, -0.9, 0.9) * Math.min(1, dist);
    this.once(takes[Math.floor(RND() * takes.length)], Math.min(this.safe ? 0.2 : 0.32, a), pan, 0.9 + 0.2 * RND());
    this.stats.hail = ((this.stats.hail as number) || 0) + 1;
  }

  /** A stone hitting you or your hood: dull thump with a short cloth tap. */
  thwack(Dcm: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    this.stats.thwack = ((this.stats.thwack as number) || 0) + 1;
    const t = this.t0();
    const a = clamp(0.25 + 0.12 * Dcm, 0.2, 0.8) * (0.7 + 0.6 * RND());
    const pn = this.panner((RND() - 0.5) * 0.6);
    pn.connect(this.M);
    const n = ctx.createBufferSource();
    n.buffer = this.NB.brown;
    const lp = this.biq("lowpass", 650 + 600 * RND(), 0.7);
    const g = this.gain(0);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(a * 1.5, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0005, t + 0.05 + 0.015 * Dcm);
    n.connect(lp);
    lp.connect(g);
    g.connect(pn);
    n.start(t, RND() * 10);
    n.stop(t + 0.25);
    const o = ctx.createOscillator();
    const og = this.gain(0);
    o.frequency.setValueAtTime(190, t);
    o.frequency.exponentialRampToValueAtTime(95, t + 0.05);
    og.gain.setValueAtTime(0.0001, t);
    og.gain.linearRampToValueAtTime(a * 0.5, t + 0.003);
    og.gain.exponentialRampToValueAtTime(0.0004, t + 0.07);
    o.connect(og);
    og.connect(pn);
    o.start(t);
    o.stop(t + 0.1);
    const w = ctx.createBufferSource();
    w.buffer = this.NB.white;
    const bp = this.biq("bandpass", 2300, 0.8);
    const wg = this.gain(0);
    wg.gain.setValueAtTime(a * 0.3, t);
    wg.gain.exponentialRampToValueAtTime(0.0004, t + 0.012);
    w.connect(bp);
    bp.connect(wg);
    wg.connect(pn);
    w.start(t, RND() * 2);
    w.stop(t + 0.05);
  }

  /** Wet footstep: squelch + splash that grows with rain. */
  step(rate: number, snowM = 0): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    const t = this.t0();
    if (snowM > 0.008) {
      // Snow underfoot: a run of tiny dry crunches as it packs, deeper snow slower and softer.
      const deep = clamp(snowM / 0.1, 0, 1);
      const n = 9 + Math.floor(5 * RND());
      const len = 0.15 + 0.10 * deep;
      for (let i = 0; i < n; i++) {
        const at = t + (len * (i + 0.7 * RND())) / n;
        const c = ctx.createBufferSource();
        c.buffer = this.NB.white;
        const bp = this.biq("bandpass", (1500 + 1900 * RND()) * (1 - 0.35 * deep), 1.1);
        const cg = this.gain(0);
        const pk = 0.17 * (0.4 + 0.6 * RND()) * Math.sin((Math.PI * (i + 0.7)) / (n + 0.6));
        cg.gain.setValueAtTime(0.0001, at);
        cg.gain.linearRampToValueAtTime(pk, at + 0.002);
        cg.gain.exponentialRampToValueAtTime(0.0004, at + 0.018 + 0.016 * RND());
        c.connect(bp);
        bp.connect(cg);
        cg.connect(this.M);
        c.start(at, RND() * 2);
        c.stop(at + 0.06);
      }
      return;
    }
    const wet = clamp(Math.log10(1 + rate) / 1.8, 0, 1);
    const n = ctx.createBufferSource();
    n.buffer = this.NB.brown;
    const lp = this.biq("lowpass", 420 + 500 * RND(), 0.8);
    const g = this.gain(0);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
    n.connect(lp);
    lp.connect(g);
    g.connect(this.M);
    n.start(t, RND() * 10);
    n.stop(t + 0.2);
    if (wet > 0.05) {
      const s = ctx.createBufferSource();
      s.buffer = this.NB.white;
      const bp = this.biq("bandpass", 2200 + 1800 * RND(), 0.9);
      const g2 = this.gain(0);
      g2.gain.setValueAtTime(0.0001, t);
      g2.gain.linearRampToValueAtTime(0.12 * wet, t + 0.012);
      g2.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      s.connect(bp);
      bp.connect(g2);
      g2.connect(this.M);
      s.start(t, RND() * 2);
      s.stop(t + 0.2);
    }
  }

  // ----------------------------------------------------------------- thunder
  thunder(ev: ThunderEvent, listener: ThunderListener): void {
    const ctx = this.ctx;
    if (!ctx || !this.on || !ev) return;
    if (this.thunderVoices >= this.maxThunder) return;
    const m = ev.mid ?? ev.A;
    if (!m) return;
    if (!this.TN4) this.TN4 = this.mkThunderNoise();
    const TN4 = this.TN4;
    const T = ev.type;
    const Lp = listener.pos;
    const yaw = listener.yaw;
    this.thunderVoices++; // released when the sound ends, or at once if it turns out inaudible
    const ground = T === "CG-" || T === "CG+" || T === "MCG";
    const diff = T === "SHEET" ? 0.3 : T === "IC" ? 0.08 : T === "CRAWL" ? 0.06 : 0;
    const KW = [1, 0.5, 0.22, 0.1, 0];
    // Sources: [x, y, z, weight, birth]
    const src: [number, number, number, number, number][] = [];
    if (ev.segs && ev.segs.length) {
      for (const g of ev.segs) {
        const w = KW[g[9] | 0];
        if (!w) continue;
        const l = Math.hypot(g[4] - g[0], g[5] - g[1], g[6] - g[2]);
        const my = (g[1] + g[5]) / 2;
        src.push([
          (g[0] + g[4]) / 2,
          my,
          (g[2] + g[6]) / 2,
          (l + 0.02) * g[3] * (0.5 + g[7]) * w * Math.exp(-my / 8),
          ground ? 0 : g[8],
        ]);
      }
    } else if (ev.lp) {
      for (let i = 0; i < 6; i++) {
        const w = ev.lp[i * 4 + 3];
        if (w > 0) src.push([ev.lp[i * 4], ev.lp[i * 4 + 1], ev.lp[i * 4 + 2], 0.5 * w, i * 0.03]);
      }
    }
    if (!src.length) {
      // Bare event {type, s, A, mid}: a jagged channel between the two points.
      const A = ev.A ?? ev.mid;
      const B = ev.mid ?? ev.A!;
      for (let k = 0; k < 24; k++) {
        const f = (k + 0.5) / 24;
        const j = (0.12 * Math.sin(k * 2.7) + 0.08 * Math.sin(k * 5.1)) * (Math.abs(A[1] - B[1]) + 0.4);
        src.push([
          A[0] + (B[0] - A[0]) * f + j,
          A[1] + (B[1] - A[1]) * f,
          A[2] + (B[2] - A[2]) * f - j,
          0.06 * (1 + 0.5 * Math.sin(k * 1.9)),
          0,
        ]);
      }
    }
    const N = src.length;
    const R = new Float32Array(N);
    const TAUt = new Float32Array(N);
    const AA = new Float32Array(N);
    const FC = new Float32Array(N);
    const CT = new Float32Array(N);
    const RTn = new Float32Array(N);
    const PAN = new Float32Array(N);
    let Amax = 1e-9;
    for (let i = 0; i < N; i++) {
      const q = src[i];
      const dx = q[0] - Lp[0];
      const dy = q[1] - Lp[1];
      const dz = q[2] - Lp[2];
      const r = Math.max(0.02, Math.hypot(dx, dy, dz));
      const [ct, rt] = this.noMedium ? [0, 0] : this.host.medium(Lp, [q[0], q[1], q[2]]);
      const cm = (csAt(q[1]) * 2 + csAt((q[1] + Lp[1]) / 2) * 4 + csAt(Lp[1])) / 7;
      R[i] = r;
      TAUt[i] = r / cm;
      CT[i] = ct;
      RTn[i] = rt;
      AA[i] = (q[3] * Math.exp(-0.06 * ct - 0.14 * rt)) / (r + 0.15);
      if (AA[i] > Amax) Amax = AA[i];
      // Distance, altitude (thin air = lower pitch) and cloud/rain all roll off the highs.
      FC[i] =
        (clamp(1900 / Math.pow(r + 0.05, 0.75), 150, 8000) * (0.55 + 0.45 * Math.exp(-q[1] / 6))) /
        (1 + 0.5 * ct + 0.9 * rt);
      const hd = Math.hypot(dx, dz);
      PAN[i] = Math.sin(Math.atan2(dx, dz) - yaw) * 0.9 * (hd / (hd + 0.12));
    }
    let rmin = 1e9, wS = 0, rbar = 0, altb = 0, ctb = 0, rtb = 0;
    for (let i = 0; i < N; i++) {
      if (AA[i] >= 0.03 * Amax) {
        rmin = Math.min(rmin, R[i]);
        const w = AA[i] * AA[i];
        wS += w;
        rbar += w * R[i];
        altb += w * src[i][1];
        ctb += w * CT[i];
        rtb += w * RTn[i];
      }
    }
    let tmin = 1e9;
    for (let i = 0; i < N; i++) if (AA[i] >= 0.03 * Amax) tmin = Math.min(tmin, TAUt[i]);
    rbar /= wS;
    altb /= wS;
    ctb /= wS;
    rtb /= wS;
    const st: [number, number][] = ev.strokes && ev.strokes.length ? ev.strokes.slice(0, 10) : [[0, 1]];
    const t00 = st[0][0];
    const MAXT = 44;
    let tmax = 0;
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < st.length; k++) {
        const at = TAUt[i] - tmin + (k ? st[k][0] - t00 : ground ? 0 : src[i][4]);
        if (AA[i] >= 0.03 * Amax && at < MAXT) tmax = Math.max(tmax, at);
      }
    }
    const echo = rbar > 1 && rbar < 9 && !diff && RND() < 0.3;
    const eD = [((0.9 + 2.2 * RND()) * TSR) | 0, ((2.6 + 2.8 * RND()) * TSR) | 0];
    const tail = 3.2 + (echo ? (eD[1] / TSR) * 0.8 : 0);
    const len = Math.min(Math.ceil((tmax + tail) * TSR), MAXT * TSR + TSR * 3);
    const NE = Math.ceil(len / ED) + 4;
    const EN: Float32Array[][] = [[], []];
    for (let c = 0; c < 2; c++) for (let b = 0; b < 4; b++) EN[c].push(new Float32Array(NE));
    // Near-field crackle: the tortuous channel's short sharp pulses.
    const cr: [number, number, number, number, number][] = [];
    for (let i = 0; i < N; i++) {
      if (AA[i] < 0.03 * Amax) continue;
      const wb = [0, 1, 2, 3].map((b) => bandW(FC[i], b));
      const pa = clamp(PAN[i], -1, 1);
      const wl = Math.cos(((pa + 1) * Math.PI) / 4);
      const wr = Math.sin(((pa + 1) * Math.PI) / 4);
      const spr = 0.015 + 0.01 * R[i] + 0.07 * CT[i] + 0.1 * RTn[i] + diff;
      for (let k = 0; k < st.length; k++) {
        const a = st[k][1] * (k && (T === "IC" || T === "CRAWL" || T === "SHEET" || T === "CC") ? 0.5 : 1);
        const at = TAUt[i] - tmin + (k ? st[k][0] - t00 : ground ? 0 : src[i][4]);
        if (at >= MAXT) continue;
        const E = (a * a * AA[i] * AA[i]) / 3;
        for (let u = 0; u < 3; u++) {
          const ix = Math.floor((at + spr * RND()) * ER);
          if (ix < 0 || ix >= NE) continue;
          for (let b = 0; b < 4; b++) {
            const e = E * wb[b];
            EN[0][b][ix] += e * wl * wl;
            EN[1][b][ix] += e * wr * wr;
          }
        }
        if (R[i] < 4.5 && k < 4 && wb[3] > 0.05) {
          cr.push([Math.floor((at + RND() * 0.004) * TSR), a * AA[i] * (0.8 + 0.4 * RND()), FC[i], wl, wr]);
        }
      }
    }
    // Thunder rolls in separate claps: the crooked channel throws the sound together in some places and
    // spreads it in others. Both ears and all pitches get the same lumps, the low ones less sharply.
    const lumps = new Float32Array(NE);
    {
      let at = 0;
      let from = 1;
      while (at < NE) {
        const len = Math.max(2, Math.floor((0.09 + 0.5 * RND() * RND()) * ER));
        const to = Math.exp(0.85 * (RND() + RND() + RND() - 1.5));
        for (let i = 0; i < len && at < NE; i++, at++) lumps[at] = from + (to - from) * ss(0, 1, i / len);
        from = to;
      }
    }
    // The first arrival stays as it is.
    const first = Math.floor(0.25 * ER);
    const rs = 1 + Math.min(1.3, 0.08 * rbar);
    for (let c = 0; c < 2; c++) {
      for (let b = 0; b < 4; b++) {
        const e = EN[c][b];
        const tau = BTAU[b] * rs * (1 + 0.12 * (ctb + rtb));
        const dec = Math.exp(-1 / (tau * ER));
        const att = Math.exp(-1 / (BATT[b] * ER));
        const kk = 1 / (tau * ER);
        let y = 0;
        let z = 0;
        for (let i = 0; i < NE; i++) {
          y = y * dec + e[i] * kk;
          z = att * z + (1 - att) * y;
          e[i] = Math.sqrt(z) * (1 + (lumps[i] - 1) * ss(first, first * 3, i) * (0.55 + 0.15 * b));
        }
      }
    }
    const buf = ctx.createBuffer(2, len, TSR);
    const outs = [buf.getChannelData(0), buf.getChannelData(1)];
    const no = TN4[0].length;
    const off = [0, 1].map(() => TN4.map(() => Math.floor(RND() * no)));
    // The render is split into short tasks so a strike never stalls a frame.
    const jobs: (() => void)[] = [];
    for (let c = 0; c < 2; c++) {
      for (let b = 0; b < 4; b++) {
        jobs.push(() => {
          const e = EN[c][b];
          const nz = TN4[b];
          const o = outs[c];
          let j = off[c][b];
          for (let k = 0, i0 = 0; i0 < len; k++, i0 += ED) {
            const e0 = e[k];
            const e1 = e[k + 1];
            const i1 = Math.min(len, i0 + ED);
            if (e0 < 1e-9 && e1 < 1e-9) {
              j = (j + ED) % no;
              continue;
            }
            const dv = (e1 - e0) / ED;
            let v = e0;
            for (let i = i0; i < i1; i++) {
              o[i] += v * nz[j];
              v += dv;
              if (++j >= no) j = 0;
            }
          }
        });
      }
    }
    jobs.push(() => {
      for (const [ix, amp, fc, wl, wr] of cr) {
        const nl = clamp(Math.round((0.8 * TSR) / fc) + 4, 5, 90);
        const k = Math.min(1, ((TAU * fc) / TSR) * 1.2);
        let y = 0;
        for (let j = 0; j < nl; j++) {
          const i = ix + j;
          if (i < 0 || i >= len) continue;
          y += k * (RND() * 2 - 1 - y);
          const v = amp * y * Math.exp((-3 * j) / nl) * CKG;
          outs[0][i] += v * wl;
          outs[1][i] += v * wr;
        }
      }
      // A close strike tears the air open: a rip of sharp clicks, thicker and louder, into the bang.
      if (ground && rmin < 2.5) {
        const near = 1 - rmin / 2.5;
        let peak = 1e-9;
        const head = Math.min(len, Math.floor(0.6 * TSR));
        for (let i = 0; i < head; i++) peak = Math.max(peak, Math.abs(outs[0][i]), Math.abs(outs[1][i]));
        const rip = Math.floor((0.05 + 0.22 * near) * TSR);
        let at = 0;
        while (at < rip + 0.05 * TSR) {
          const u = Math.min(1, at / rip);
          const big = at >= rip && at < rip + 0.012 * TSR;
          const amp = peak * near * (big ? 1.5 : 0.12 + 0.75 * u * u * RND());
          // The front of a shock: a jump up, then down.
          const n = big ? 60 + Math.floor(40 * RND()) : 5 + Math.floor(18 * RND());
          const side = 0.35 + 0.65 * RND();
          for (let k = 0; k < n && at + k < len; k++) {
            const v = amp * (1 - (2 * k) / n) * (0.75 + 0.5 * RND());
            outs[0][at + k] += v * side;
            outs[1][at + k] += v * (1.35 - side);
          }
          at += big ? n : Math.floor((0.0015 + 0.014 * RND() * (1.2 - u)) * TSR);
        }
      }
      // The boom in the chest, under the claps of a strike that is not too far away.
      {
        const deep = 0.9 * (1 - ss(2, 14, rbar)) * (diff ? 0.2 : 1);
        if (deep > 0.02) {
          for (let c = 0; c < 2; c++) {
            const e = EN[c][0];
            const nz = TN4[0];
            const o = outs[c];
            let low = 0;
            const k = 1 - Math.exp((-TAU * 90) / TSR);
            for (let i = 0; i < len; i++) {
              low += k * (nz[(i * 1 + off[c][0] + 7777) % nz.length] - low);
              o[i] += deep * e[Math.min(NE - 1, (i / ED) | 0)] * low * 2.2;
            }
          }
        }
      }
      // Ground, hills and cloud send it back again and again, duller every time.
      {
        const back = [0.23, 0.41, 0.67, 1.03].map((d) => Math.floor(d * (0.8 + 0.4 * RND()) * TSR));
        for (let c = 0; c < 2; c++) {
          const o = outs[c];
          let low = 0;
          for (let i = back[0]; i < len; i++) {
            let v = 0;
            for (let q = 0; q < back.length; q++) if (i >= back[q]) v += o[i - back[q]] * (q & 1 ? -1 : 1);
            low += 0.13 * (v - low);
            o[i] += low * (0.13 + 0.1 * ss(1, 8, rbar));
          }
        }
      }
      if (echo) {
        for (let e = 0; e < 2; e++) {
          const D = eD[e];
          const g = (e ? 0.14 : 0.28) * (0.8 + 0.4 * RND());
          let l0 = 0;
          let l1 = 0;
          for (let i = D; i < len; i++) {
            l0 += 0.1 * (outs[0][i - D] - l0);
            l1 += 0.1 * (outs[1][i - D] - l1);
            outs[0][i] += g * l0;
            outs[1][i] += g * l1;
          }
        }
      }
    });
    const reff = 0.5 * rmin + 0.5 * rbar;
    // A strike within a kilometre or two is the loudest thing in the storm, over any downpour.
    const close = 1 + 1.7 * (1 - ss(0.4, 3.5, reff));
    const RT =
      Math.min(
        0.75,
        close * Math.pow(
          10,
          (-8 - 14 * Math.log10(1 + reff / 0.5) + 20 * Math.log10(Math.max(0.05, ((0.28 + 0.72 * ev.s) * (TH[T] || 0.7)) / 0.856))) / 20,
        ),
      ) * this.thGain;
    const delay = this.noDelay ? 0 : tmin;
    const tStart = this.t0() + delay;
    const name = thName(ev, rmin, rbar, altb, ctb, rtb) + (echo ? ", echoing off the ridges" : "");
    // The roll after the first clap is held up: ears turn themselves down for the clap, speakers do not.
    jobs.push(() => {
      const B = Math.floor(0.12 * TSR);
      const e: number[] = [];
      let top = 1e-12;
      for (let i = 0; i < len; i += B) {
        let s2 = 0;
        for (let j = i; j < Math.min(len, i + B); j++) s2 += outs[0][j] ** 2 + outs[1][j] ** 2;
        e.push(Math.sqrt(s2 / (2 * B)));
        top = Math.max(top, e[e.length - 1]);
      }
      const lift = e.map((v) => Math.pow(Math.max(v / top, 0.02), -0.4));
      for (const o of outs) {
        for (let i = 0; i < len; i++) {
          const x = Math.max(0, i / B - 0.5);
          const k = Math.min(lift.length - 1, Math.floor(x));
          const next = Math.min(lift.length - 1, k + 1);
          o[i] *= lift[k] + (lift[next] - lift[k]) * Math.min(1, x - k);
        }
      }
    });
    jobs.push(() => {
      const B = Math.floor(0.3 * TSR);
      let pk = 1e-9;
      for (let i = 0; i + B <= len; i += B >> 1) {
        let s2 = 0;
        for (let j = 0; j < B; j++) {
          const a = outs[0][i + j];
          const b2 = outs[1][i + j];
          s2 += a * a + b2 * b2;
        }
        pk = Math.max(pk, Math.sqrt(s2 / (2 * B)));
      }
      // Thunder is rounded off here, so that nothing further on has to turn the whole storm down for it.
      const sc = RT / pk;
      const top = this.safe ? 0.62 : 0.9;
      const knee = 0.55 * top;
      const inAt = Math.floor((this.safe ? 0.004 : 0.001) * TSR);
      const outAt = Math.min(len, Math.floor(1.2 * TSR));
      let peak = 0;
      for (let c = 0; c < 2; c++) {
        const o = outs[c];
        for (let i = 0; i < len; i++) {
          let x = o[i] * sc;
          const ax = Math.abs(x);
          if (ax > knee) x = (x < 0 ? -1 : 1) * (knee + (top - knee) * Math.tanh((ax - knee) / (top - knee)));
          if (i < inAt) x *= i / inAt;
          if (i > len - outAt) x *= ss(0, 1, (len - i) / outAt);
          o[i] = x;
          if (Math.abs(x) > peak) peak = Math.abs(x);
        }
      }
      if (!this.ctx || this.ctx !== ctx) {
        this.thunderVoices = Math.max(0, this.thunderVoices - 1);
        return;
      }
      const sr = ctx.createBufferSource();
      sr.buffer = buf;
      sr.connect(this.M);
      sr.onended = () => {
        this.thunderVoices = Math.max(0, this.thunderVoices - 1);
      };
      const at = Math.max(tStart, this.t0());
      sr.start(at);
      this.lastThunder = {
        name,
        delay,
        rmin,
        rbar,
        alt: altb,
        cloud: ctb,
        rain: rtb,
        len: len / TSR,
        echo,
        peak,
        rms: RT,
        strokes: st.length,
      };
      this.onThunder?.(this.lastThunder);
    });
    if (RT < 0.004) {
      this.thunderVoices = Math.max(0, this.thunderVoices - 1);
      return;
    }
    if (rmin < 0.25 && T !== "SHEET") {
      // The 'zip' of the leader, heard at the flash itself when the strike is a few hundred metres away.
      const zb = ctx.createBuffer(1, Math.floor(0.03 * ctx.sampleRate), ctx.sampleRate);
      const zd = zb.getChannelData(0);
      for (let i = 0; i < zd.length; i++) zd[i] = (RND() * 2 - 1) * Math.exp(-i / (0.006 * ctx.sampleRate));
      const zs = ctx.createBufferSource();
      const zh = this.biq("highpass", 3000, 0.7);
      const zg = this.gain(0.55 * (1 - rmin / 0.25) * Math.min(1, RT * 2.5));
      zs.buffer = zb;
      zs.connect(zh);
      zh.connect(zg);
      zg.connect(this.M);
      zs.start(this.t0());
      zs.onended = () => zg.disconnect();
    }
    this.stats.thunder = ((this.stats.thunder as number) || 0) + 1;
    this.stats.lastDelay = delay;
    if (this.sync) jobs.forEach((j) => j());
    else {
      let q = 0;
      const stp = () => {
        jobs[q++]();
        if (q < jobs.length) setTimeout(stp, 0);
      };
      setTimeout(stp, 0);
    }
  }
}
