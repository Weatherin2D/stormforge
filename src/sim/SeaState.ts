/**
 * How the sea and the lakes answer to the wind.
 *
 * The energy of the waves is kept per map square, split by frequency and by the direction the waves
 * run in. Wind feeds the waves that run with it, up to what its strength and the open water upwind
 * allow (JONSWAP growth curves), the short ones first. Waves the wind no longer feeds die down, short ones
 * within minutes, long swell over hours. So when the wind turns, the old sea fades while a new one
 * builds in the new direction, and for a while the two cross.
 *
 * Only for the picture: the simulation does not read it.
 */

/** Squares along each side of the map. */
export const SEA_N = 24;
/** Wave directions, evenly round the compass. Direction d runs toward (cos, sin) of d * 2 pi / SEA_DIRS (east, north). */
export const SEA_DIRS = 16;
/** Wave frequencies, Hz: from 300 m swell to 2 m chop. */
export const SEA_FREQS: readonly number[] = Array.from({ length: 11 }, (_, i) => 0.07 * Math.pow(12.5, i / 10));
export const SEA_BINS = SEA_DIRS * SEA_FREQS.length;

const G = 9.81;
const NF = SEA_FREQS.length;
const FREQ_RATIO = SEA_FREQS[1] / SEA_FREQS[0];
/** Open water past the edge of the map, m. */
const BEYOND = 150e3;
/** Waves start from this share of what they can grow to. */
const SEED = 1e-3;
const GROW = Math.log(1 / SEED);
/** How long the wind has already blown when a run starts, s. */
const BEFORE_START = 6 * 3600;

/** Wind at 10 m from the wind at height z, over water. */
export function windAt10(z: number): number {
  const rough = 2e-4;
  return Math.log(10 / rough) / Math.log(Math.max(10, z) / rough);
}

/** Share of the sea covered by white water for a 10 m wind (Monahan and O'Muircheartaigh 1980). */
export function whitecapShare(u10: number): number {
  return Math.min(0.35, 3.84e-6 * Math.pow(Math.max(0, u10), 3.41));
}

/** Energy per Hz the wind can hold at a frequency, m2/Hz, with this much open water upwind. */
function spectrum(f: number, u: number, fetch: number): number {
  const chi = (G * fetch) / (u * u);
  const peak = Math.max((0.13 * G) / u, ((3.5 * G) / u) * Math.pow(chi, -0.33));
  const alpha = Math.min(0.03, Math.max(0.0081, 0.076 * Math.pow(chi, -0.22)));
  return ((alpha * G * G) / Math.pow(2 * Math.PI, 4)) * Math.pow(f, -5) * Math.exp(-1.25 * Math.pow(peak / f, 4));
}

/** How long the wind needs to raise waves of a frequency, s. */
function growTime(f: number, u: number): number {
  return ((65.9 * u) / G) * Math.pow((3.5 * G) / (f * u), 2.02);
}

/** How long waves outlive the wind that raised them, s. */
function fadeTime(f: number): number {
  return 18000 * Math.pow(0.1 / f, 2.1);
}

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
  readonly energy = new Float32Array(SEA_N * SEA_N * SEA_BINS);
  /** Per square: wave height (m), mean direction east and north times how much they agree, white water share. */
  readonly map = new Float32Array(SEA_N * SEA_N * 4);
  readonly anyWater: boolean;
  private readonly fetch = new Float32Array(SEA_N * SEA_N * SEA_DIRS);
  private readonly wet = new Uint8Array(SEA_N * SEA_N);
  private readonly wetList: number[] = [];
  /** Nearest square with water, for the squares without. */
  private readonly from = new Int32Array(SEA_N * SEA_N);
  private readonly wind = new Float32Array(SEA_N * SEA_N * 2);
  private readonly limits = new Float64Array(NF);
  private readonly cosines = new Float64Array(SEA_DIRS);
  private started = false;
  private turn = 0;
  private readonly owed = new Float32Array(SEA_N * SEA_N);

  /** `isWater` takes a place on the map, 0 to 1 toward east and north; `spanM` is the map width in m. */
  constructor(isWater: (xn: number, yn: number) => boolean, spanX: number, spanY: number) {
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
   * the map. `share` spreads the work: 4 does a quarter of the squares per call and catches up later.
   */
  step(dt: number, windAt: (xn: number, yn: number) => { e: number; n: number }, share = 1): void {
    if (!this.anyWater) return;
    if (!this.started) {
      this.started = true;
      for (const c of this.wetList) {
        this.readWind(c, windAt);
        this.fill(c, BEFORE_START);
      }
      this.sum(this.wetList);
      return;
    }
    if (dt <= 0) return;
    const todo: number[] = [];
    this.turn = (this.turn + 1) % share;
    for (let q = 0; q < this.wetList.length; q++) {
      const c = this.wetList[q];
      this.owed[c] += dt;
      if (q % share === this.turn) todo.push(c);
    }
    for (const c of todo) {
      this.readWind(c, windAt);
      this.grow(c, this.owed[c]);
      this.owed[c] = 0;
    }
    this.sum(todo);
  }

  private readWind(c: number, windAt: (xn: number, yn: number) => { e: number; n: number }): void {
    const w = windAt(((c % SEA_N) + 0.5) / SEA_N, (Math.floor(c / SEA_N) + 0.5) / SEA_N);
    this.wind[c * 2] = Number.isFinite(w.e) ? w.e : 0;
    this.wind[c * 2 + 1] = Number.isFinite(w.n) ? w.n : 0;
  }

  /** Open water upwind, averaged a little over direction so narrow gaps do not flicker. */
  private fetchFor(c: number, angle: number): number {
    const x = (((angle / (2 * Math.PI)) * SEA_DIRS) % SEA_DIRS + SEA_DIRS) % SEA_DIRS;
    const a = Math.floor(x);
    const t = x - a;
    return this.fetch[c * SEA_DIRS + (a % SEA_DIRS)] * (1 - t) + this.fetch[c * SEA_DIRS + ((a + 1) % SEA_DIRS)] * t;
  }

  /** Works out what the wind over a square can raise: energy per frequency, and the cosine to each direction. */
  private aim(c: number): number {
    const e = this.wind[c * 2];
    const n = this.wind[c * 2 + 1];
    const u = Math.max(0.5, Math.hypot(e, n));
    const angle = Math.atan2(n, e);
    const run = this.fetchFor(c, angle);
    const band = Math.sqrt(FREQ_RATIO) - 1 / Math.sqrt(FREQ_RATIO);
    for (let k = 0; k < NF; k++) this.limits[k] = (spectrum(SEA_FREQS[k], u, run) * SEA_FREQS[k] * band * 4) / SEA_DIRS;
    for (let d = 0; d < SEA_DIRS; d++) this.cosines[d] = Math.cos((d * 2 * Math.PI) / SEA_DIRS - angle);
    return u;
  }

  private fill(c: number, seconds: number): void {
    const u = this.aim(c);
    for (let k = 0; k < NF; k++) {
      const grown = 1 / (1 + (1 / SEED - 1) * Math.exp((-GROW * 2 * seconds) / (growTime(SEA_FREQS[k], u) + 60)));
      for (let d = 0; d < SEA_DIRS; d++) {
        const cos = Math.max(0, this.cosines[d]);
        this.energy[c * SEA_BINS + k * SEA_DIRS + d] = this.limits[k] * cos * cos * grown;
      }
    }
  }

  private grow(c: number, dt: number): void {
    const E = this.energy;
    const u = this.aim(c);
    for (let k = 0; k < NF; k++) {
      const f = SEA_FREQS[k];
      // Logistic growth, solved exactly, so a long step is as good as many short ones.
      const x = Math.exp((-GROW * 2 * dt) / (growTime(f, u) + 60));
      const fade = dt / fadeTime(f);
      const calm = Math.exp(-fade);
      const beat = (4 * Math.PI * u * f) / G;
      for (let d = 0; d < SEA_DIRS; d++) {
        const s = c * SEA_BINS + k * SEA_DIRS + d;
        const cos = this.cosines[d];
        const limit = cos > 0 ? this.limits[k] * cos * cos : 0;
        const now = E[s];
        if (limit > now) {
          const from = Math.max(now, limit * SEED);
          E[s] = limit / (1 + (limit / from - 1) * x);
        } else if (now < 1e-9) {
          E[s] = limit;
        } else {
          // A wind against the waves beats them down faster.
          E[s] = limit + (now - limit) * (cos < 0 ? Math.exp(-fade * (1 - cos * beat)) : calm);
        }
      }
    }
  }

  /** Height, direction and white water of the squares that changed. */
  private sum(cells: number[]): void {
    const E = this.energy;
    for (const c of cells) {
      let m0 = 0;
      let e = 0;
      let n = 0;
      for (let d = 0; d < SEA_DIRS; d++) {
        let part = 0;
        for (let k = 0; k < NF; k++) part += E[c * SEA_BINS + k * SEA_DIRS + d];
        m0 += part;
        e += part * Math.cos((d * 2 * Math.PI) / SEA_DIRS);
        n += part * Math.sin((d * 2 * Math.PI) / SEA_DIRS);
      }
      const o = c * 4;
      this.map[o] = 4 * Math.sqrt(m0);
      this.map[o + 1] = m0 > 1e-9 ? e / m0 : 0;
      this.map[o + 2] = m0 > 1e-9 ? n / m0 : 0;
      this.map[o + 3] = whitecapShare(Math.hypot(this.wind[c * 2], this.wind[c * 2 + 1]));
    }
    for (let c = 0; c < this.from.length; c++) {
      const w = this.from[c];
      if (w !== c) for (let q = 0; q < 4; q++) this.map[c * 4 + q] = this.map[w * 4 + q];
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
