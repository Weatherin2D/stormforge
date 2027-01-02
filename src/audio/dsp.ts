/**
 * Building blocks for the storm's sounds: seeded chance, noise with a given colour that loops without a
 * seam, and a mixer that scatters short sounds round a listener. No Web Audio here, so all of it runs in
 * a worker and in tests.
 */
export type Stereo = [Float32Array, Float32Array];
export type Rand = () => number;
/** Level of each octave band, as [middle of the band in Hz, dB]. */
export type Colour = readonly (readonly [number, number])[];

export const TAU = Math.PI * 2;
export const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
export const smooth = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const dB = (v: number): number => Math.pow(10, v / 20);

export function seeded(seed: number): Rand {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bell curve, mean 0 and spread 1. */
export function gauss(R: Rand): number {
  return Math.sqrt(-2 * Math.log(1 - R())) * Math.cos(TAU * R());
}

/** Fourier transform in place, from spectrum to sound. The length must be a power of two. */
function toSound(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = re[i];
      re[i] = re[j];
      re[j] = a;
      const b = im[i];
      im[i] = im[j];
      im[j] = b;
    }
  }
  const cos = new Float64Array(n >> 1);
  const sin = new Float64Array(n >> 1);
  for (let i = 0; i < n >> 1; i++) {
    cos[i] = Math.cos((TAU * i) / n);
    sin[i] = Math.sin((TAU * i) / n);
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let s = 0; s < n; s += size) {
      for (let k = 0, q = 0; k < half; k++, q += step) {
        const a = s + k;
        const b = a + half;
        const x = re[b] * cos[q] - im[b] * sin[q];
        const y = re[b] * sin[q] + im[b] * cos[q];
        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
}

/** Level at f, drawn straight between the given bands on a log scale and carried on past the ends. */
function levelAt(c: Colour, f: number): number {
  const x = Math.log2(f);
  let i = 1;
  while (i < c.length - 1 && f > c[i][0]) i++;
  const a = Math.log2(c[i - 1][0]);
  const b = Math.log2(c[i][0]);
  return c[i - 1][1] + ((c[i][1] - c[i - 1][1]) * (x - a)) / (b - a);
}

/**
 * Noise of 2^power samples with exactly this colour. It repeats without a seam. Low tones reach both
 * ears alike and high ones differ, the way a wide source sounds outdoors.
 */
export function colouredNoise(power: number, rate: number, colour: Colour, R: Rand, wide = 1): Stereo {
  const n = 1 << power;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  for (let k = 1; k < n / 2; k++) {
    const f = (k * rate) / n;
    if (f < 16) continue;
    // An octave higher holds twice as many tones, so each gets less.
    const m = dB(levelAt(colour, f)) / Math.sqrt(f);
    const both = 1 - wide * (1 - 0.92 * Math.exp(-f / 900) - 0.06);
    const own = Math.sqrt(Math.max(0, 1 - both * both));
    const ar = m * gauss(R);
    const ai = m * gauss(R);
    const br = both * ar + own * m * gauss(R);
    const bi = both * ai + own * m * gauss(R);
    // Two real sounds out of one transform: left in the real part, right in the imaginary one.
    re[k] = ar - bi;
    im[k] = ai + br;
    re[n - k] = ar + bi;
    im[n - k] = br - ai;
  }
  toSound(re, im);
  return level([re, im], 0.1);
}

/** Brings both channels together to this loudness (root mean square). */
export function level(s: Stereo, rms: number): Stereo {
  let e = 0;
  for (const d of s) for (let i = 0; i < d.length; i++) e += d[i] * d[i];
  const k = rms / Math.sqrt(e / (s[0].length * 2) + 1e-20);
  for (const d of s) for (let i = 0; i < d.length; i++) d[i] *= k;
  return s;
}

/** Adds b times k to a. */
export function add(a: Stereo, b: Stereo, k: number): Stereo {
  for (let c = 0; c < 2; c++) for (let i = 0; i < a[c].length; i++) a[c][i] += k * b[c][i % b[c].length];
  return a;
}

/** Softens everything above fc, 6 dB per octave. */
export function dull(d: Float32Array, rate: number, fc: number): Float32Array {
  const k = 1 - Math.exp((-TAU * fc) / rate);
  const out = new Float32Array(d.length);
  let y = 0;
  for (let i = 0; i < d.length; i++) out[i] = y += k * (d[i] - y);
  return out;
}

/** Short sounds laid over one another in a loop. */
export class Scatter {
  readonly out: Stereo;
  constructor(readonly n: number, private readonly rate: number) {
    this.out = [new Float32Array(n), new Float32Array(n)];
  }

  /** Puts one in at sample `at`, `side` -1 left to 1 right: louder in the near ear, and there a little sooner. */
  put(s: Float32Array, at: number, amp: number, side: number): void {
    const n = this.n;
    const a = ((side + 1) * Math.PI) / 4;
    const gains = [Math.cos(a) * amp, Math.sin(a) * amp];
    const late = Math.round(Math.abs(side) * 0.0006 * this.rate);
    for (let c = 0; c < 2; c++) {
      const o = this.out[c];
      const g = gains[c];
      const farEar = c === 0 ? side > 0 : side < 0;
      let i = (Math.floor(at) + (farEar ? late : 0)) % n;
      for (let k = 0; k < s.length; k++) {
        o[i] += g * s[k];
        if (++i === n) i = 0;
      }
    }
  }

  /**
   * `perSecond` sounds from `bank` fall evenly over the ground between `near` and `far` metres away.
   * The closest stand out and the rest melt together, which is what makes rain sound like a place.
   */
  rain(R: Rand, bank: readonly Float32Array[], perSecond: number, near: number, far: number, uneven = 0.5): void {
    const count = Math.round((perSecond * this.n) / this.rate);
    const banks = [bank, bank.map((s) => dull(s, this.rate, 7000)), bank.map((s) => dull(s, this.rate, 2800))];
    for (let i = 0; i < count; i++) {
      const r = Math.sqrt(near * near + (far * far - near * near) * R());
      const from = r < far * 0.3 ? 0 : r < far * 0.65 ? 1 : 2;
      const s = banks[from][Math.floor(R() * bank.length)];
      this.put(s, R() * this.n, (near / r) * Math.exp(uneven * gauss(R)), Math.sin(TAU * R()) * 0.92);
    }
  }
}
