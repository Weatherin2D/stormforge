/**
 * Stormforge procedural sound: rain, wind, hail, footsteps and thunder, all
 * synthesised with Web Audio (nothing is downloaded).
 *
 * Ported from the Cloud & Rain Shaft Renderer demo.
 *
 * Output chain (speaker-safe):
 *   voices -> master -> 4th-order high-pass (95 Hz)  \
 *                    -> "psychoacoustic bass" branch  -> leveller -> soft clip -> limiter
 * Laptop and phone speakers cannot reproduce deep rumble; sending it anyway
 * makes them distort and cut in and out. The high-pass removes it and the
 * harmonic branch re-creates the *impression* of low bass with overtones a small
 * speaker can play. Peaks are kept under a limiter. Turn "speaker-safe" off for
 * headphones or a subwoofer.
 *
 * Thunder: every segment of the real bolt channel emits when it fires, travels
 * to the listener at the local speed of sound (slower in cold air aloft), is
 * dulled by distance, by the altitude it came from, and by the cloud and rain
 * between it and the listener (sampled from the live volume), and arrives from
 * its own direction. All distances are in KILOMETRES, heights above the ground.
 */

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

export interface AudioWeather {
  /** Rain rate at the listener, mm/h. */
  rate: number;
  /** Share of hail 0..1 (0 = none). */
  hs: number;
  hailCm: number;
  /** Faint hail roar of a nearby hail core, 0..1. */
  hr: number;
  hailMax: number;
  /** Wind speed, m/s. */
  wind: number;
  /** Stereo pan of the wind, -1 (left) .. 1 (right). */
  pan: number;
  /** 1 on the ground, falls to 0 with height. */
  air: number;
  /** Roar of rain falling nearby but not here, 0..1, and the side it is on, -1 .. 1. */
  far: number;
  farPan: number;
  /** How violent it is here, 0 = ordinary rain, 1 = the core of a severe storm or a blizzard. */
  force: number;
  /** Falling snow here, 0..1. */
  snow: number;
  /** Roar of a tornado on the ground nearby, 0..1, and the side it is on. */
  tor: number;
  torPan: number;
  /** Master volume 0..1. */
  vol: number;
  walk: boolean;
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

export class StormAudio {
  on = false;
  ctx: AudioContext | null = null;
  /** Smoothing time constant for the ambient layers. */
  tc = 0.12;
  safe = true;
  stats: Record<string, number | string> = {};
  lastThunder: ThunderInfo | null = null;
  onThunder: ((info: ThunderInfo) => void) | null = null;
  // Test / tuning hooks.
  noMedium = false;
  thGain = 1;
  sync = false;
  noDelay = false;
  clock: (() => number) | null = null;
  /** Thunder voices that may sound at once (each holds a long stereo buffer). */
  maxThunder = 6;

  M!: GainNode;
  V!: GainNode;
  comp!: DynamicsCompressorNode;
  lim!: DynamicsCompressorNode;
  og!: GainNode;
  private hp1!: BiquadFilterNode;
  private hp2!: BiquadFilterNode;
  private pbG!: GainNode;
  private TN4: Float32Array[] | null = null;
  private NB!: { white: Buf; pink: Buf; brown: Buf };
  private rainG: GainNode[] = [];
  private rainOut!: GainNode;
  /** Everything but thunder and single impacts, so a close strike can push it down for a moment. */
  private bed!: GainNode;
  private pourG!: GainNode;
  private farPan!: StereoPannerNode | GainNode;
  private wBus!: GainNode;
  private howlG: GainNode[] = [];
  private howlF: BiquadFilterNode[] = [];
  private grassG!: GainNode;
  private snowG!: GainNode;
  private torG!: GainNode;
  private torPan!: StereoPannerNode | GainNode;
  /** How deep gusts (slow) and buffeting (fast) cut into the rain, the wind and the snow. */
  private depth: Record<"rain" | "windGust" | "windBuffet" | "snow", GainNode> = {} as never;
  private hissG!: GainNode;
  private farG!: GainNode;
  private farLP!: BiquadFilterNode;
  private wG: GainNode[] = [];
  private wPan!: StereoPannerNode | GainNode;
  private hailG!: GainNode;
  private hailBP!: BiquadFilterNode;
  private hailS!: GainNode;
  private hailL!: GainNode;
  private windBP!: BiquadFilterNode;
  private windWh!: BiquadFilterNode;
  private lastHail = 0;
  private hailBudget = 0;
  private bodyAcc = 0;
  private lastUpd = 0;
  private thunderVoices = 0;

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
   * Granular rain: droplets on grass, earth and puddles. density = drops per
   * second, bright = click brightness, plink = share of watery 'plop' blobs.
   */
  private mkRain(sec: number, density: number, bright: number, plink: number, rms: number): Buf {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const n = Math.floor(sec * sr);
    const b = ctx.createBuffer(2, n, sr);
    const att = Math.max(2, Math.floor(0.0006 * sr));
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      const cnt = Math.floor(density * sec);
      for (let g = 0; g < cnt; g++) {
        const t0 = Math.floor(RND() * n);
        const a = Math.pow(RND(), 2.4) * (0.2 + 0.8 * RND());
        const tau = ((0.0007 + 0.0024 * RND()) * sr) / bright;
        const len = Math.min(n, Math.floor(tau * 6));
        const k = 0.25 + 0.75 * Math.pow(RND(), 0.7);
        let y = 0;
        // Every drop is a filtered noise burst (soft pat .. sharp tick), never a tone.
        for (let i = 0; i < len; i++) {
          y += k * (Math.random() * 2 - 1 - y);
          d[(t0 + i) % n] += a * y * Math.exp(-i / tau) * Math.min(1, (i + 1) / att);
        }
        if (RND() < plink) {
          // Soft water 'plop': a low-passed noise blob, no tone at all.
          const tp = (0.01 + 0.022 * RND()) * sr;
          const lp = Math.min(n, Math.floor(tp * 4));
          const k2 = 0.05 + 0.07 * RND();
          const ap = a * 0.9;
          let y1 = 0;
          let y2 = 0;
          for (let i = 0; i < lp; i++) {
            y1 += k2 * (Math.random() * 2 - 1 - y1);
            y2 += k2 * (y1 - y2);
            d[(t0 + i) % n] += ap * 3 * y2 * Math.exp(-i / tp) * Math.min(1, (i + 1) / att);
          }
        }
      }
    }
    normalise(b, rms);
    return b;
  }

  /**
   * Hail on the ground: crisp ticks of small stones, low knocks of big ones;
   * amplitudes are heavy-tailed so the odd stone stands out.
   */
  private mkHail(sec: number, density: number, heavy: number, rms: number): Buf {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const n = Math.floor(sec * sr);
    const b = ctx.createBuffer(2, n, sr);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      const cnt = Math.floor(density * sec);
      for (let g = 0; g < cnt; g++) {
        const t0 = Math.floor(RND() * n);
        const a = Math.pow(RND(), 3) * (0.15 + 0.85 * RND()) + 0.02;
        if (RND() < heavy) {
          const tau = (0.006 + 0.012 * RND()) * sr;
          const len = Math.min(n, Math.floor(tau * 5));
          const k = 0.05 + 0.12 * RND();
          let y = 0;
          let y2 = 0;
          for (let i = 0; i < len; i++) {
            y += k * (Math.random() * 2 - 1 - y);
            y2 += k * (y - y2);
            d[(t0 + i) % n] += a * 3 * y2 * Math.exp(-i / tau) * Math.min(1, (i + 1) / 20);
          }
        } else {
          const tau = (0.0005 + 0.0011 * RND()) * sr;
          const len = Math.min(n, Math.floor(tau * 6));
          const k = 0.35 + 0.6 * RND();
          let y = 0;
          for (let i = 0; i < len; i++) {
            y += k * (Math.random() * 2 - 1 - y);
            d[(t0 + i) % n] += a * y * Math.exp(-i / tau);
          }
        }
      }
    }
    normalise(b, rms);
    return b;
  }

  /**
   * A slow random signal (about -0.9..0.9) wandering at roughly `hz`: brown noise played very
   * slowly. Drives gains and pitches so nothing in the storm holds still.
   */
  private wander(hz: number): AudioNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = this.NB.brown;
    s.loop = true;
    s.playbackRate.value = hz / 150;
    const lp = this.biq("lowpass", Math.max(1, hz * 4), 0.5);
    s.connect(lp);
    s.start(0, RND() * 20);
    return lp;
  }

  private loopSrc(buf: Buf, node: AudioNode, rate = 1): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    s.connect(node);
    s.start(0, RND() * buf.duration);
    return s;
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
    const ctx = existing ?? new Ctor();
    this.ctx = ctx;
    this.rainG = [];
    this.wG = [];
    this.lastHail = 0;
    this.hailBudget = 0;
    this.bodyAcc = 0;
    this.lastUpd = 0;
    this.thunderVoices = 0;
    const gain = (v: number) => this.gain(v);
    const biq = (t: BiquadFilterType, f: number, q?: number) => this.biq(t, f, q);

    // Output stage: bass management for small speakers -> gentle leveller
    // (slow, so it never pumps) -> soft clip -> limiter.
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
    const bl = biq("lowpass", 115, 0.7);
    const pre = gain(3);
    const bsh = ctx.createWaveShaper();
    const bh = biq("highpass", 125, 0.7);
    const bl2 = biq("lowpass", 400, 0.7);
    const pbG = gain(this.safe ? 0.5 : 0);
    this.pbG = pbG;
    {
      const n = 2049;
      const cv = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1;
        cv[i] = Math.tanh(3.2 * x) / Math.tanh(3.2);
      }
      bsh.curve = cv;
    }
    // The deep rumble re-created as harmonics a small speaker CAN play.
    V.connect(bl);
    bl.connect(pre);
    pre.connect(bsh);
    bsh.connect(bh);
    bh.connect(bl2);
    bl2.connect(pbG);
    const mix = gain(1);
    hp2.connect(mix);
    pbG.connect(mix);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 30;
    comp.ratio.value = 2.5;
    comp.attack.value = 0.012;
    comp.release.value = 0.4;
    const sc = ctx.createWaveShaper();
    const cc = new Float32Array(4097);
    for (let i = 0; i < 4097; i++) {
      const x = Math.abs(i / 2048 - 1);
      const y = x < 0.6 ? x : 0.6 + 0.4 * Math.tanh((x - 0.6) / 0.4);
      cc[i] = (i < 2048 ? -1 : 1) * y;
    }
    sc.curve = cc;
    sc.oversample = "2x";
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -9;
    lim.knee.value = 4;
    lim.ratio.value = 20;
    lim.attack.value = 0.001;
    lim.release.value = 0.12;
    const og = gain(0.7);
    mix.connect(comp);
    comp.connect(sc);
    sc.connect(lim);
    lim.connect(og);
    og.connect(ctx.destination);
    this.comp = comp;
    this.lim = lim;
    this.og = og;

    this.NB = { white: this.noise("white", 2.5, 0.3), pink: this.noise("pink", 6, 0.3), brown: this.noise("brown", 22, 0.3) };
    this.TN4 = this.mkThunderNoise();

    this.bed = gain(1);
    this.bed.connect(M);
    const bed = this.bed;
    const gust = this.wander(0.35);
    const buffet = this.wander(4);
    const drive = (mod: AudioNode, to: AudioParam): GainNode => {
      const g = gain(0);
      mod.connect(g);
      g.connect(to);
      return g;
    };

    // Rain: three granular loops (drizzle / steady / downpour) cross-faded by
    // rain rate, plus a hiss for the downpour.
    this.rainOut = gain(1);
    const hp = biq("highpass", 200, 0.5);
    const lp = biq("lowpass", 10500, 0.5);
    this.rainOut.connect(hp);
    hp.connect(lp);
    lp.connect(bed);
    // Sheets of rain swell and thin out with the gusts.
    this.depth.rain = drive(gust, this.rainOut.gain);
    const loops: [number, number, number, number, number][] = [
      [5, 60, 0.8, 0.14, 0.16],
      [5, 380, 1, 0.08, 0.2],
      [4, 1500, 1.15, 0.03, 0.24],
    ];
    for (const a of loops) {
      const g = gain(0);
      g.connect(this.rainOut);
      this.rainG.push(g);
      // Played twice at speeds that never line up, so the ear finds no loop.
      const buf = this.mkRain(...a);
      const half = gain(0.72);
      half.connect(g);
      this.loopSrc(buf, half);
      this.loopSrc(buf, half, 0.871);
    }
    // The body of a downpour: thousands of drops too dense to tell apart, felt more than heard.
    this.pourG = gain(0);
    const pourB = biq("bandpass", 430, 0.35);
    this.pourG.connect(this.rainOut);
    pourB.connect(this.pourG);
    this.loopSrc(this.NB.pink, pourB, 0.93);
    // A rain shaft heard from outside: a low, breathing roar with no single drops in it.
    this.farG = gain(0);
    this.farLP = biq("lowpass", 700, 0.5);
    const fhp = biq("highpass", 130, 0.5);
    const fs = ctx.createBufferSource();
    fs.buffer = this.NB.pink;
    fs.loop = true;
    fs.connect(fhp);
    fhp.connect(this.farLP);
    this.farLP.connect(this.farG);
    this.farPan = this.panner(0);
    this.farG.connect(this.farPan);
    this.farPan.connect(bed);
    fs.start(0, 3.1);
    this.hissG = gain(0);
    const hb = biq("bandpass", 5800, 0.4);
    hb.connect(this.hissG);
    this.hissG.connect(this.rainOut);
    const hs = ctx.createBufferSource();
    hs.buffer = this.NB.white;
    hs.loop = true;
    hs.connect(hb);
    hs.start();

    // Wind: body (band-passed pink), rumble (low-passed) and a narrow whistle,
    // panned toward the upwind side.
    this.wPan = this.panner(0);
    this.wPan.connect(bed);
    this.wBus = gain(1);
    this.wBus.connect(this.wPan);
    this.depth.windGust = drive(gust, this.wBus.gain);
    this.depth.windBuffet = drive(buffet, this.wBus.gain);
    const ws = ctx.createBufferSource();
    ws.buffer = this.NB.pink;
    ws.loop = true;
    this.windBP = biq("bandpass", 380, 0.6);
    const lw = biq("lowpass", 140, 0.7);
    this.windWh = biq("bandpass", 900, 9);
    this.wG = [gain(0), gain(0), gain(0)];
    ws.connect(this.windBP);
    this.windBP.connect(this.wG[0]);
    ws.connect(lw);
    lw.connect(this.wG[1]);
    ws.connect(this.windWh);
    this.windWh.connect(this.wG[2]);
    for (const g of this.wG) g.connect(this.wBus);
    ws.start();
    // A gale howls: two soft resonances that slide up and down with the gusts, and the whistle too.
    const slide = gain(700);
    gust.connect(slide);
    slide.connect(this.windWh.detune);
    this.howlG = [];
    this.howlF = [];
    for (const f of [340, 510]) {
      const b = biq("bandpass", f, 7);
      slide.connect(b.detune);
      const g = gain(0);
      ws.connect(b);
      b.connect(g);
      g.connect(this.wBus);
      this.howlF.push(b);
      this.howlG.push(g);
    }
    // Grass and leaves: the light hiss that makes a breeze audible.
    this.grassG = gain(0);
    const gh = biq("highpass", 1700, 0.5);
    const gl = biq("lowpass", 5200, 0.5);
    ws.connect(gh);
    gh.connect(gl);
    gl.connect(this.grassG);
    this.grassG.connect(this.wBus);

    // Snow driven along by the wind: a dry, thin hiss that comes in waves.
    this.snowG = gain(0);
    const sb = biq("bandpass", 4300, 0.55);
    const sw = gain(1);
    this.loopSrc(this.NB.white, sb, 0.9);
    sb.connect(this.snowG);
    this.snowG.connect(sw);
    sw.connect(this.wPan);
    this.depth.snow = drive(gust, sw.gain);

    // Tornado: a deep, throbbing roar with a hollow edge, from its own direction.
    this.torG = gain(0);
    this.torPan = this.panner(0);
    const tp = gain(1);
    const throb = drive(buffet, tp.gain);
    throb.gain.value = 0.75;
    const tl = biq("lowpass", 230, 0.8);
    const tb = biq("bandpass", 420, 1.1);
    const tbG = gain(0.7);
    slide.connect(tb.detune);
    this.loopSrc(this.NB.brown, tl, 1.07);
    this.loopSrc(this.NB.pink, tb, 0.81);
    tl.connect(tp);
    tb.connect(tbG);
    tbG.connect(tp);
    tp.connect(this.torG);
    this.torG.connect(this.torPan);
    this.torPan.connect(bed);

    // Hail bed: crisp patter of small stones + heavy knocks of big ones, under
    // a low roar of the whole mass.
    this.hailS = gain(0);
    this.hailS.connect(bed);
    const small = this.mkHail(5, 95, 0.06, 0.2);
    const smallMix = gain(0.72);
    smallMix.connect(this.hailS);
    this.loopSrc(small, smallMix);
    this.loopSrc(small, smallMix, 0.83);
    this.hailL = gain(0);
    this.hailL.connect(bed);
    const large = this.mkHail(6, 26, 0.6, 0.22);
    const largeMix = gain(0.72);
    largeMix.connect(this.hailL);
    this.loopSrc(large, largeMix);
    this.loopSrc(large, largeMix, 0.79);
    this.hailG = gain(0);
    this.hailBP = biq("bandpass", 1500, 0.45);
    const hs2 = ctx.createBufferSource();
    hs2.buffer = this.NB.pink;
    hs2.loop = true;
    hs2.connect(this.hailBP);
    this.hailBP.connect(this.hailG);
    this.hailG.connect(bed);
    hs2.start();
    return ctx;
  }

  setSafe(on: boolean): void {
    this.safe = !!on;
    if (!this.ctx) return;
    const t = this.t0();
    this.hp1.frequency.setTargetAtTime(on ? 95 : 20, t, 0.05);
    this.hp2.frequency.setTargetAtTime(on ? 95 : 20, t, 0.05);
    this.pbG.gain.setTargetAtTime(on ? 0.5 : 0, t, 0.05);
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
    if (this.ctx) {
      if (on && this.ctx.resume) this.ctx.resume().catch(() => undefined);
      this.M.gain.setTargetAtTime(on ? 1 : 0, this.t0(), 0.2);
    }
    return on;
  }

  dispose(): void {
    this.on = false;
    const c = this.ctx;
    this.ctx = null;
    if (c && c.state !== "closed") void c.close().catch(() => undefined);
  }

  // ------------------------------------------------------------------ update
  update(s: AudioWeather): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    const t = this.t0();
    const k = this.tc;
    const set = (p: AudioParam, v: number) => p.setTargetAtTime(v, t, k);
    this.V.gain.value = 0.5 * s.vol * s.vol * 1.4;
    this.stats.gr =
      Math.round((this.comp.reduction || 0) * 10) / 10 + " / " + Math.round((this.lim.reduction || 0) * 10) / 10;
    const lv = clamp(Math.log10(1 + s.rate) / 2.3, 0, 1);
    const amp = Math.pow(lv, 0.95);
    set(this.rainG[0].gain, (1 - ss(0.12, 0.42, lv)) * amp * (lv > 0.002 ? 1 : 0));
    set(this.rainG[1].gain, ss(0.05, 0.3, lv) * (1 - ss(0.5, 0.85, lv)) * amp);
    set(this.rainG[2].gain, ss(0.4, 0.85, lv) * amp * 1.05);
    set(this.hissG.gain, ss(0.45, 1, lv) * 0.16 * amp);
    // In the core the rain stops being drops and becomes one roar, coming in waves.
    const force = clamp(s.force || 0, 0, 1);
    const raw = clamp(s.wind / 32, 0, 1);
    set(this.pourG.gain, (0.16 * ss(0.45, 0.8, lv) + 0.62 * force * ss(0.2, 0.6, lv)) * s.air);
    set(this.depth.rain.gain, ss(0.25, 0.6, lv) * Math.min(1.05, 0.25 + 0.6 * force + 0.35 * raw));
    const pans = (n: AudioNode, v: number) => {
      const p = (n as StereoPannerNode).pan;
      if (p) set(p, clamp(v || 0, -0.85, 0.85));
    };
    // Closer rain is louder and brighter; it swells and sinks slowly with the gusts.
    const far = clamp(s.far || 0, 0, 1);
    set(this.farG.gain, far * far * 0.34 * (0.85 + 0.15 * Math.sin(t * 0.7) * Math.sin(t * 0.31 + 1)));
    set(this.farLP.frequency, 420 + 1900 * far * far);
    pans(this.farPan, s.farPan);
    const w = clamp(s.wind / 32, 0, 1);
    const w2 = w * w;
    set(this.wG[0].gain, 0.06 + 0.75 * Math.pow(w, 1.4));
    set(this.wG[1].gain, 0.04 + 0.9 * w2);
    set(this.wG[2].gain, 1.1 * w2 * w);
    set(this.windBP.frequency, 260 + 620 * w);
    set(this.windWh.frequency, 520 + 900 * w);
    pans(this.wPan, s.pan);
    set(this.depth.windGust.gain, 0.25 + 0.35 * w);
    set(this.depth.windBuffet.gain, 0.75 * ss(0.3, 0.85, w));
    const howl = ss(0.38, 0.95, w);
    set(this.howlG[0].gain, 1.5 * howl);
    set(this.howlG[1].gain, 0.9 * howl * howl);
    set(this.howlF[0].frequency, 250 + 260 * w);
    set(this.howlF[1].frequency, 390 + 420 * w);
    // Lying close to the ground, and drowned out by real rain.
    set(this.grassG.gain, 0.34 * ss(0.05, 0.4, w) * (1 - 0.6 * howl) * s.air * (1 - 0.7 * lv));
    const snow = clamp(s.snow || 0, 0, 1);
    set(this.snowG.gain, 0.5 * Math.sqrt(snow) * ss(0.12, 0.7, w));
    set(this.depth.snow.gain, 0.7);
    const tor = clamp(s.tor || 0, 0, 1);
    set(this.torG.gain, 1.15 * Math.pow(tor, 1.4));
    pans(this.torPan, s.torPan);
    const hs = s.hs > 0.01 ? s.hs : 0;
    const hr = s.hr || 0;
    const cmE = hs > 0 ? s.hailCm : s.hailMax || 3;
    const sz = clamp(cmE / 5, 0, 1);
    const pt = clamp(1 - sz * 1.4, 0, 1); // small-stone share
    set(this.hailS.gain, hs * (0.4 + 0.55 * pt));
    set(this.hailL.gain, hs * 1.0 * ss(0.12, 0.7, sz));
    set(this.hailG.gain, hs * (0.2 + 0.3 * force) + hr * 0.16);
    set(this.hailBP.frequency, clamp(2600 / (1 + 0.45 * cmE), 700, 2600));
    const dtu = Math.min(0.1, Math.max(0, t - (this.lastUpd || t)));
    this.lastUpd = t;
    // Stones landing on you: a thump on hood or shoulder now and then.
    if (s.walk && s.air > 0.9 && hs > 0.05) {
      this.bodyAcc += dtu * hs * (0.5 + 0.4 * s.hailCm);
      if (this.bodyAcc >= 1) {
        this.bodyAcc -= 1;
        this.thwack(s.hailCm);
      }
    } else this.bodyAcc = 0;
  }

  /** One stone hitting the ground: a bright 'tik' plus a short body knock; bigger stones = lower, harder. */
  hail(Dcm: number, vin: number, dx: number, dz: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    // Stones land all around; the close ones are what one makes out, the rest is the roar.
    if (RND() * (dx * dx + dz * dz) > 16) return;
    const t = this.t0();
    this.hailBudget = Math.min(45, this.hailBudget + (t - this.lastHail) * 140);
    this.lastHail = t;
    if (this.hailBudget < 1) return;
    this.hailBudget--;
    const dist = Math.hypot(dx, dz);
    const a = (clamp(vin / 22, 0.12, 1.4) * Math.pow(Dcm, 0.6) * 0.4) / (1 + dist * 0.12);
    if (a < 0.004) return;
    const pan = clamp((dx / (Math.abs(dx) + Math.abs(dz) + 1e-3)) * 0.9, -0.9, 0.9) * (dist > 1 ? 1 : dist);
    const pn = this.panner(pan);
    pn.connect(this.M);
    const NB = this.NB;
    const burst = (buf: Buf, type: BiquadFilterType, f: number, q: number, peak: number, dec: number, att?: number) => {
      const n = ctx.createBufferSource();
      n.buffer = buf;
      const fl = this.biq(type, f, q);
      const g = this.gain(0);
      const at = att || 0.001;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + at);
      g.gain.exponentialRampToValueAtTime(0.0004, t + at + dec);
      n.connect(fl);
      fl.connect(g);
      g.connect(pn);
      n.start(t, RND() * (buf.duration - 0.5));
      n.stop(t + at + dec + 0.05);
    };
    const k = RND();
    const sm = clamp(1 - Dcm / 3, 0, 1);
    if (k < 0.58) {
      // Thud on wet turf: a body knock (lower for bigger stones) and a soft tick.
      burst(NB.brown, "lowpass", clamp((1500 / (1 + 0.5 * Dcm)) * (0.8 + 0.4 * RND()), 380, 1500), 0.7, a * (1.4 - 0.6 * sm), 0.022 + 0.012 * Dcm, 0.002);
      burst(NB.white, "bandpass", 2400 + 2800 * RND(), 0.7, a * (0.35 + 0.7 * sm), 0.004 + 0.002 * RND());
      if (Dcm > 2.2) {
        // Chest-low thump of a big stone, well below any squeak.
        const o = ctx.createOscillator();
        const og = this.gain(0);
        const f = 90 + 80 * RND();
        o.frequency.setValueAtTime(f * 1.5, t);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.06);
        og.gain.setValueAtTime(0.0001, t);
        og.gain.linearRampToValueAtTime(a * 0.45 * clamp(Dcm / 5, 0, 1), t + 0.004);
        og.gain.exponentialRampToValueAtTime(0.0004, t + 0.09);
        o.connect(og);
        og.connect(pn);
        o.start(t);
        o.stop(t + 0.12);
      }
    } else if (k < 0.83) {
      // Ice on ice: a short dry 'tk' from noise through a wide band, never a pure tone.
      burst(NB.white, "bandpass", (3000 + 3200 * RND()) / (1 + 0.1 * Dcm), 1.6, a * 0.8, 0.008 + 0.004 * Dcm);
      burst(NB.white, "highpass", 5000, 0.5, a * 0.25, 0.002);
    } else {
      // Into a puddle: splash hiss and a short bloop of filtered noise.
      burst(NB.white, "bandpass", 1400 + 1600 * RND(), 0.8, a * 0.6, 0.05 + 0.03 * RND(), 0.004);
      burst(NB.brown, "lowpass", 520 + 240 * RND(), 0.7, a * 1.1, 0.07 + 0.02 * RND(), 0.004);
    }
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
    const rs = 1 + Math.min(1, 0.05 * rbar);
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
          e[i] = Math.sqrt(z);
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
      const sc = RT / pk;
      let peak = 0;
      for (let c = 0; c < 2; c++) {
        const o = outs[c];
        for (let i = 0; i < len; i++) {
          let x = o[i] * sc;
          const ax = Math.abs(x);
          if (ax > 0.8) x = (x < 0 ? -1 : 1) * (0.8 + 0.2 * Math.tanh((ax - 0.8) / 0.2));
          o[i] = x;
          if (ax > peak) peak = ax;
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
      // The ear gives way to a close strike: rain and wind sink for a moment, so the crack stands out.
      const duck = 0.62 * ss(0.15, 0.5, RT);
      if (duck > 0.02) {
        const g = this.bed.gain;
        g.setTargetAtTime(1 - duck, Math.max(this.t0(), at - 0.02), 0.02);
        g.setTargetAtTime(1, at + 0.8, 0.6);
      }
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
