/**
 * How the sea and the lakes answer to the wind.
 *
 * The energy of the waves is kept per map square, split by frequency and by the direction the waves
 * run in. Three things change it, as in the models used for real sea forecasts:
 * - Wind feeds the waves that run with it, up to what its strength and the open water upwind allow
 *   (JONSWAP growth curves), the short ones first.
 * - The energy travels in the direction of the waves at their group speed, g / (4 pi f): long swell runs
 *   away from the wind that raised it, ahead of the shorter waves, until it meets a coast.
 * - Waves the wind does not feed die down, short ones within minutes, long swell over many hours.
 * So a storm sends swell to calm water and shores it never touches, and when the wind turns, the old sea
 * fades while a new one builds across it. Past the edge of the map lies open sea under the mean wind.
 *
 * Only for the picture: the simulation does not read it.
 */

/** Squares along each side of the map. */
export const SEA_N = 24;
/** Wave directions, evenly round the compass. Direction d runs toward (cos, sin) of d * 2 pi / SEA_DIRS (east, north). */
export const SEA_DIRS = 16;
/** Wave frequencies, Hz: from 620 m storm swell (20 s) to 2 m chop. */
export const SEA_FREQS: readonly number[] = Array.from({ length: 13 }, (_, i) => 0.05 * Math.pow(17.5, i / 12));
export const SEA_BINS = SEA_DIRS * SEA_FREQS.length;
/** The view draws the waves in three bands. The first frequency (by number) of the middle and of the short one. */
export const SEA_BANDS: readonly [number, number] = [4, 8];

const G = 9.81;
const NF = SEA_FREQS.length;
const FREQ_RATIO = SEA_FREQS[1] / SEA_FREQS[0];
const DIR_E = Array.from({ length: SEA_DIRS }, (_, d) => Math.cos((d * 2 * Math.PI) / SEA_DIRS));
const DIR_N = Array.from({ length: SEA_DIRS }, (_, d) => Math.sin((d * 2 * Math.PI) / SEA_DIRS));
/** Open water past the edge of the map, m. */
const BEYOND = 400e3;
/** Waves start from this share of what they can grow to. */
const SEED = 1e-3;
const GROW = Math.log(1 / SEED);
/** How long the wind has already blown when a run starts, s. */
const BEFORE_START = 6 * 3600;
/** Waves move on once they have this share of a square to go: often enough to look steady, seldom enough to stay sharp. */
const HOP = 0.25;
/** The square that stands for the sea past the edge of the map. */
const OUTER = SEA_N * SEA_N;

/** Wind at 10 m from the wind at height z, over water. */
export function windAt10(z: number): number {
  const rough = 2e-4;
  return Math.log(10 / rough) / Math.log(Math.max(10, z) / rough);
}

/** Share of the sea covered by white water for a 10 m wind (Monahan and O'Muircheartaigh 1980). */
export function whitecapShare(u10: number): number {
  return Math.min(0.35, 3.84e-6 * Math.pow(Math.max(0, u10), 3.41));
}

/** How fast the energy of waves of a frequency travels over deep water, m/s. */
export function groupSpeed(f: number): number {
  return G / (4 * Math.PI * f);
}

/** Per frequency: the parts of the growth curves that do not depend on the wind. */
const TAIL = SEA_FREQS.map((f) => {
  const band = Math.sqrt(FREQ_RATIO) - 1 / Math.sqrt(FREQ_RATIO);
  // Energy per Hz times the width of the bin, spread over the directions as cos squared.
  return ((G * G) / Math.pow(2 * Math.PI, 4)) * Math.pow(f, -5) * ((f * band * 4) / SEA_DIRS);
});
const SLOW = SEA_FREQS.map((f) => (65.9 / G) * Math.pow((3.5 * G) / f, 2.02));

/** How long waves outlive the wind that raised them, s. */
function fadeTime(f: number): number {
  return 18000 * Math.pow(0.1 / f, 2.1);
}

const FADE = SEA_FREQS.map(fadeTime);

export interface SeaView {
  /** Significant wave height, m. */
  height: number;
  /** Period of the strongest waves, s. */
  period: number;
  /** Mean direction the waves run in, east and north; shorter than 1 when seas cross. */
  east: number;
  north: number;
}

export class SeaState {
  /** Wave energy, m2, per square and bin (frequency first, then direction). */
  readonly energy = new Float32Array((OUTER + 1) * SEA_BINS);
  /** Per square: wave height (m), mean direction east and north times how much they agree, white water share. */
  readonly map = new Float32Array(SEA_N * SEA_N * 4);
  /** Per square: height of the long waves and of the middle ones (m, see SEA_BANDS), mean direction of the long ones east and north. */
  readonly swell = new Float32Array(SEA_N * SEA_N * 4);
  readonly anyWater: boolean;
  /** Open water upwind of each square, m, for each direction the wind can blow. */
  private readonly fetch = new Float32Array((OUTER + 1) * SEA_DIRS);
  private readonly wet = new Uint8Array(SEA_N * SEA_N);
  private readonly wetList: number[] = [];
  /** Nearest square with water, for the squares without. */
  private readonly from = new Int32Array(SEA_N * SEA_N);
  private readonly wind = new Float32Array((OUTER + 1) * 2);
  /** Per square, from its wind: speed (at least 0.5 m/s), height of the spectrum's tail, peak^4, speed^-1.02. */
  private readonly drive = new Float64Array((OUTER + 1) * 4);
  /** Per square: how squarely the wind blows along each direction, -1 to 1. */
  private readonly cosines = new Float32Array((OUTER + 1) * SEA_DIRS);
  private started = false;
  private turn = 0;
  /** Time each frequency has still to grow and to travel, s. */
  private readonly owed = new Float64Array(NF);
  private readonly travel = new Float64Array(NF);
  /** Per square and frequency: energy, and energy times its direction east and north. */
  private readonly parts = new Float32Array(OUTER * NF * 3);
  private readonly before = new Float32Array(OUTER * SEA_DIRS);
  /** Per wet square and direction: how much of what comes from upwave gets past the land between. */
  private readonly open = new Float32Array(OUTER * SEA_DIRS);
  private readonly dx: number;
  private readonly dy: number;

  /** `isWater` takes a place on the map, 0 to 1 toward east and north; `spanM` is the map width in m. */
  constructor(isWater: (xn: number, yn: number) => boolean, spanX: number, spanY: number) {
    this.dx = spanX / SEA_N;
    this.dy = spanY / SEA_N;
    this.fetch.fill(BEYOND, OUTER * SEA_DIRS);
    const M = SEA_N * 6;
    const water = new Uint8Array(M * M);
    for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) water[i + M * j] = isWater((i + 0.5) / M, (j + 0.5) / M) ? 1 : 0;
    const stepX = spanX / M;
    const stepY = spanY / M;
    for (let c = 0; c < SEA_N * SEA_N; c++) {
      const ci = c % SEA_N;
      const cj = Math.floor(c / SEA_N);
      // Start from the water sample nearest the middle of the square.
      let best = 1e9;
      let bi = 0;
      let bj = 0;
      for (let j = 0; j < 6; j++) {
        for (let i = 0; i < 6; i++) {
          const q = (i - 2.5) ** 2 + (j - 2.5) ** 2;
          if (q < best && water[ci * 6 + i + M * (cj * 6 + j)]) {
            best = q;
            bi = ci * 6 + i;
            bj = cj * 6 + j;
          }
        }
      }
      if (best > 1e8) continue;
      this.wet[c] = 1;
      this.wetList.push(c);
      for (let d = 0; d < SEA_DIRS; d++) {
        const a = (d * 2 * Math.PI) / SEA_DIRS;
        const dx = -Math.cos(a);
        const dy = -Math.sin(a);
        const unit = Math.hypot(dx * stepX, dy * stepY);
        let k = 0;
        let run = 0;
        for (;;) {
          k++;
          const i = Math.round(bi + dx * k);
          const j = Math.round(bj + dy * k);
          if (i < 0 || j < 0 || i >= M || j >= M) {
            run = k * unit + BEYOND;
            break;
          }
          if (!water[i + M * j]) {
            run = (k - 0.5) * unit;
            break;
          }
        }
        this.fetch[c * SEA_DIRS + d] = Math.max(100, run);
        this.open[c * SEA_DIRS + d] = Math.min(1, run / Math.min(this.dx, this.dy));
      }
    }
    this.anyWater = this.wetList.length > 0;
    for (let c = 0; c < this.from.length; c++) {
      let best = 1e9;
      this.from[c] = c;
      if (this.wet[c]) continue;
      for (const w of this.wetList) {
        const q = ((w % SEA_N) - (c % SEA_N)) ** 2 + (Math.floor(w / SEA_N) - Math.floor(c / SEA_N)) ** 2;
        if (q < best) {
          best = q;
          this.from[c] = w;
        }
      }
    }
  }

  /**
   * Moves the sea on by dt seconds. `windAt` gives the 10 m wind (m/s, the way it blows) at a place on
   * the map. `share` spreads the work: 4 does a quarter of the frequencies per call and catches up later.
   */
  step(dt: number, windAt: (xn: number, yn: number) => { e: number; n: number }, share = 1): void {
    if (!this.anyWater) return;
    if (!this.started) {
      this.started = true;
      this.readWinds(windAt, 0, 1);
      for (const c of this.wetList) this.fill(c, BEFORE_START);
      this.fill(OUTER, BEFORE_START);
      for (let k = 0; k < NF; k++) this.addUp(k);
      this.sum();
      return;
    }
    if (dt <= 0) return;
    this.turn = (this.turn + 1) % share;
    this.readWinds(windAt, this.turn, share);
    for (let k = 0; k < NF; k++) {
      this.owed[k] += dt;
      this.travel[k] += dt;
      if (k % share !== this.turn) continue;
      for (const c of this.wetList) this.grow(c, k, this.owed[k]);
      this.grow(OUTER, k, this.owed[k]);
      this.owed[k] = 0;
      this.move(k);
      this.addUp(k);
    }
    this.sum();
  }

  private readWinds(windAt: (xn: number, yn: number) => { e: number; n: number }, first: number, every: number): void {
    for (let q = first; q < this.wetList.length; q += every) this.readWind(this.wetList[q], windAt);
    let e = 0;
    let n = 0;
    for (const c of this.wetList) {
      e += this.wind[c * 2];
      n += this.wind[c * 2 + 1];
    }
    this.setWind(OUTER, e / this.wetList.length, n / this.wetList.length);
  }

  /** Lets the waves of one frequency run on, once they have far enough to go. */
  private move(k: number): void {
    const cell = Math.min(this.dx, this.dy);
    const way = groupSpeed(SEA_FREQS[k]) * this.travel[k];
    if (way < HOP * cell) return;
    this.travel[k] = 0;
    // Never further than one square at a time, and no more hops than it takes to cross the map.
    const hops = Math.min(3 * SEA_N, Math.ceil(way / (0.7 * cell)));
    for (let h = 0; h < hops; h++) this.hop(k, Math.min(way / hops, 0.95 * cell));
  }

  private hop(k: number, way: number): void {
    const E = this.energy;
    const was = this.before;
    for (const c of this.wetList) for (let d = 0; d < SEA_DIRS; d++) was[c * SEA_DIRS + d] = E[c * SEA_BINS + k * SEA_DIRS + d];
    for (let d = 0; d < SEA_DIRS; d++) {
      const outer = E[OUTER * SEA_BINS + k * SEA_DIRS + d];
      const angle = (d * 2 * Math.PI) / SEA_DIRS;
      const sx = Math.abs(Math.cos(angle)) < 1e-6 ? 0 : -Math.sign(Math.cos(angle));
      const sy = Math.abs(Math.sin(angle)) < 1e-6 ? 0 : -Math.sign(Math.sin(angle));
      // A direction stands for a fan of them: its two halves spread, so swell from a small storm widens as it goes.
      let stay = 0;
      let side = 0;
      let up = 0;
      let both = 0;
      let side2 = 0;
      let up2 = 0;
      for (const off of [-0.25, 0.25]) {
        const a = angle + (off * 2 * Math.PI) / SEA_DIRS;
        const x = (-Math.cos(a) * way) / this.dx;
        const y = (-Math.sin(a) * way) / this.dy;
        const u = Math.abs(x);
        const v = Math.abs(y);
        stay += 0.5 * (1 - u) * (1 - v);
        // Along an axis the two halves lean to either side of it.
        if (sx === 0 && x > 0) side2 += 0.5 * u * (1 - v);
        else side += 0.5 * u * (1 - v);
        if (sy === 0 && y > 0) up2 += 0.5 * v * (1 - u);
        else up += 0.5 * v * (1 - u);
        both += 0.5 * u * v;
      }
      const ix = sx || -1;
      const iy = sy || -1;
      const from = (i: number, j: number) => {
        if (i < 0 || j < 0 || i >= SEA_N || j >= SEA_N) return outer;
        const q = i + SEA_N * j;
        return this.wet[q] ? was[q * SEA_DIRS + d] : 0;
      };
      for (const c of this.wetList) {
        const i = c % SEA_N;
        const j = (c - i) / SEA_N;
        let come = side * from(i + ix, j) + up * from(i, j + iy);
        if (sx === 0) come += side2 * from(i + 1, j) + 0.5 * both * (from(i - 1, j + iy) + from(i + 1, j + iy));
        else if (sy === 0) come += up2 * from(i, j + 1) + 0.5 * both * (from(i + ix, j - 1) + from(i + ix, j + 1));
        else come += both * from(i + ix, j + iy);
        E[c * SEA_BINS + k * SEA_DIRS + d] = stay * was[c * SEA_DIRS + d] + this.open[c * SEA_DIRS + d] * come;
      }
    }
  }

  private readWind(c: number, windAt: (xn: number, yn: number) => { e: number; n: number }): void {
    const w = windAt(((c % SEA_N) + 0.5) / SEA_N, (Math.floor(c / SEA_N) + 0.5) / SEA_N);
    this.setWind(c, Number.isFinite(w.e) ? w.e : 0, Number.isFinite(w.n) ? w.n : 0);
  }

  /** Works out once what all frequencies need to know about the wind over a square. */
  private setWind(c: number, e: number, n: number): void {
    const o = c * 4;
    const V = this.drive;
    if (V[o] > 0 && Math.fround(e) === this.wind[c * 2] && Math.fround(n) === this.wind[c * 2 + 1]) return;
    this.wind[c * 2] = e;
    this.wind[c * 2 + 1] = n;
    const u = Math.max(0.5, Math.hypot(e, n));
    const angle = Math.atan2(n, e);
    const ce = Math.cos(angle);
    const cn = Math.sin(angle);
    const chi = (G * this.fetchFor(c, angle)) / (u * u);
    const peak = Math.max((0.13 * G) / u, ((3.5 * G) / u) * Math.pow(chi, -0.33));
    V[o] = u;
    V[o + 1] = Math.min(0.03, Math.max(0.0081, 0.076 * Math.pow(chi, -0.22)));
    V[o + 2] = peak * peak * peak * peak;
    V[o + 3] = Math.pow(u, -1.02);
    for (let d = 0; d < SEA_DIRS; d++) this.cosines[c * SEA_DIRS + d] = DIR_E[d] * ce + DIR_N[d] * cn;
  }

  /** Energy the wind over a square can hold in the waves of a frequency that run straight with it, m2 (JONSWAP). */
  private limit(c: number, k: number): number {
    const f = SEA_FREQS[k];
    return this.drive[c * 4 + 1] * TAIL[k] * Math.exp((-1.25 * this.drive[c * 4 + 2]) / (f * f * f * f));
  }

  /** How long the wind over a square needs to raise the waves of a frequency, s. */
  private growTime(c: number, k: number): number {
    return SLOW[k] * this.drive[c * 4 + 3] + 60;
  }

  /** Open water upwind, averaged a little over direction so narrow gaps do not flicker. */
  private fetchFor(c: number, angle: number): number {
    const x = (((angle / (2 * Math.PI)) * SEA_DIRS) % SEA_DIRS + SEA_DIRS) % SEA_DIRS;
    const a = Math.floor(x);
    const t = x - a;
    return this.fetch[c * SEA_DIRS + (a % SEA_DIRS)] * (1 - t) + this.fetch[c * SEA_DIRS + ((a + 1) % SEA_DIRS)] * t;
  }

  private fill(c: number, seconds: number): void {
    for (let k = 0; k < NF; k++) {
      const most = this.limit(c, k) / (1 + (1 / SEED - 1) * Math.exp((-GROW * 2 * seconds) / this.growTime(c, k)));
      for (let d = 0; d < SEA_DIRS; d++) {
        const cos = Math.max(0, this.cosines[c * SEA_DIRS + d]);
        this.energy[c * SEA_BINS + k * SEA_DIRS + d] = most * cos * cos;
      }
    }
  }

  private grow(c: number, k: number, dt: number): void {
    const E = this.energy;
    const most = this.limit(c, k);
    // Logistic growth, solved exactly, so a long step is as good as many short ones.
    const x = Math.exp((-GROW * 2 * dt) / this.growTime(c, k));
    const fade = dt / FADE[k];
    const calm = Math.exp(-fade);
    const beat = (4 * Math.PI * this.drive[c * 4] * SEA_FREQS[k]) / G;
    for (let d = 0; d < SEA_DIRS; d++) {
      const s = c * SEA_BINS + k * SEA_DIRS + d;
      const cos = this.cosines[c * SEA_DIRS + d];
      const limit = cos > 0 ? most * cos * cos : 0;
      const now = E[s];
      if (limit > now) {
        const from = Math.max(now, limit * SEED);
        E[s] = limit / (1 + (limit / from - 1) * x);
      } else if (now < 1e-9) {
        E[s] = limit;
      } else {
        // A wind against the waves beats them down faster.
        E[s] = limit + (now - limit) * (cos < 0 ? calm / (1 - fade * cos * beat) : calm);
      }
    }
  }

  private addUp(k: number): void {
    const E = this.energy;
    for (const c of this.wetList) {
      let s = c * SEA_BINS + k * SEA_DIRS;
      let all = 0;
      let e = 0;
      let n = 0;
      for (let d = 0; d < SEA_DIRS; d++) {
        const v = E[s++];
        all += v;
        e += v * DIR_E[d];
        n += v * DIR_N[d];
      }
      const o = (c * NF + k) * 3;
      this.parts[o] = all;
      this.parts[o + 1] = e;
      this.parts[o + 2] = n;
    }
  }

  /** Height, direction and white water of every square. */
  private sum(): void {
    const P = this.parts;
    const [B1, B2] = SEA_BANDS;
    const m = new Float64Array(3);
    const e = new Float64Array(3);
    const n = new Float64Array(3);
    for (const c of this.wetList) {
      m.fill(0);
      e.fill(0);
      n.fill(0);
      let s = c * NF * 3;
      for (let k = 0; k < NF; k++) {
        const b = k < B1 ? 0 : k < B2 ? 1 : 2;
        m[b] += P[s++];
        e[b] += P[s++];
        n[b] += P[s++];
      }
      const m0 = m[0] + m[1] + m[2];
      const o = c * 4;
      this.map[o] = 4 * Math.sqrt(m0);
      this.map[o + 1] = m0 > 1e-9 ? (e[0] + e[1] + e[2]) / m0 : 0;
      this.map[o + 2] = m0 > 1e-9 ? (n[0] + n[1] + n[2]) / m0 : 0;
      this.map[o + 3] = whitecapShare(Math.hypot(this.wind[c * 2], this.wind[c * 2 + 1]));
      this.swell[o] = 4 * Math.sqrt(m[0]);
      this.swell[o + 1] = 4 * Math.sqrt(m[1]);
      this.swell[o + 2] = m[0] > 1e-9 ? e[0] / m[0] : 0;
      this.swell[o + 3] = m[0] > 1e-9 ? n[0] / m[0] : 0;
    }
    for (let c = 0; c < this.from.length; c++) {
      const w = this.from[c];
      if (w === c) continue;
      for (let q = 0; q < 4; q++) {
        this.map[c * 4 + q] = this.map[w * 4 + q];
        this.swell[c * 4 + q] = this.swell[w * 4 + q];
      }
    }
  }

  /** Energy per bin at a place on the map. */
  spectrumAt(xn: number, yn: number, out: Float32Array): void {
    const x = Math.min(SEA_N - 1.001, Math.max(0, xn * SEA_N - 0.5));
    const y = Math.min(SEA_N - 1.001, Math.max(0, yn * SEA_N - 0.5));
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = x - i;
    const v = y - j;
    out.fill(0, 0, SEA_BINS);
    const add = (ci: number, cj: number, w: number) => {
      const c = this.from[ci + SEA_N * cj] * SEA_BINS;
      if (w > 0) for (let b = 0; b < SEA_BINS; b++) out[b] += w * this.energy[c + b];
    };
    add(i, j, (1 - u) * (1 - v));
    add(i + 1, j, u * (1 - v));
    add(i, j + 1, (1 - u) * v);
    add(i + 1, j + 1, u * v);
  }

  /** Forget the waves, for a new run. */
  reset(): void {
    this.started = false;
    this.energy.fill(0);
    this.owed.fill(0);
    this.travel.fill(0);
    this.drive.fill(0);
  }
}

/** Height, period and direction of a set of bins. */
export function describeSea(bins: Float32Array): SeaView {
  let m0 = 0;
  let e = 0;
  let n = 0;
  let top = 0;
  let period = 3;
  for (let k = 0; k < NF; k++) {
    let part = 0;
    for (let d = 0; d < SEA_DIRS; d++) {
      const v = bins[k * SEA_DIRS + d];
      part += v;
      e += v * Math.cos((d * 2 * Math.PI) / SEA_DIRS);
      n += v * Math.sin((d * 2 * Math.PI) / SEA_DIRS);
    }
    m0 += part;
    if (part > top) {
      top = part;
      period = 1 / SEA_FREQS[k];
    }
  }
  return { height: 4 * Math.sqrt(m0), period, east: m0 > 1e-9 ? e / m0 : 0, north: m0 > 1e-9 ? n / m0 : 0 };
}
