/**
 * Every lasting and single sound of the storm but thunder, made from nothing. The colours and the
 * liveliness follow measurements of real recordings of rain, wind, surf and insects; the recordings
 * themselves are not used. Levels are all alike here: StormAudio decides how loud each one plays.
 */
import {
  add, clamp, colouredNoise, dB, dull, gauss, level, Scatter, seeded, smooth, TAU,
  type Colour, type Rand, type Stereo,
} from "./dsp";

/** Loops, about 12 seconds each. */
export const BEDS = [
  "drizzle", "steady", "downpour", "core", "leaves", "puddles", "roofs", "shaft", "drips",
  "air", "gale", "howl", "trees", "grass", "snow",
  "stones", "bigStones", "panels", "hailRoar",
  "tornado", "torrent", "debris",
  "surf", "crickets", "cicadas", "frogs", "city", "siren",
] as const;
export type Bed = (typeof BEDS)[number];

/** Single sounds, several takes of each. */
export const HITS = ["turf0", "turf1", "turf2", "turf3", "hard0", "hard1", "hard2", "hard3", "panel0", "panel1", "panel2", "panel3", "birds"] as const;
export type Hits = (typeof HITS)[number];
/** Stone sizes of turf0 .. turf3 and so on, cm. */
export const STONE_CM = [0.8, 2, 4.5, 8];

/** A ringing tone that dies away: `tau` seconds to a third. */
function ring(d: Float32Array, rate: number, at: number, f: number, tau: number, amp: number, bend = 0): void {
  const from = Math.max(0, Math.floor(at * rate));
  const len = Math.min(d.length - from, Math.ceil(tau * 7 * rate));
  const soft = Math.max(2, 0.0003 * rate);
  let ph = 0;
  for (let i = 0; i < len; i++) {
    const t = i / rate;
    ph += (TAU * f * (1 + bend * Math.min(1, t / (2 * tau)))) / rate;
    d[from + i] += amp * Math.sin(ph) * Math.exp(-t / tau) * Math.min(1, i / soft);
  }
}

/** A puff of noise between two tones that dies away. */
function puff(d: Float32Array, rate: number, R: Rand, at: number, low: number, high: number, tau: number, amp: number, attack = 0.0002): void {
  const from = Math.max(0, Math.floor(at * rate));
  const len = Math.min(d.length - from, Math.ceil(tau * 7 * rate));
  const kh = 1 - Math.exp((-TAU * high) / rate);
  const kl = 1 - Math.exp((-TAU * low) / rate);
  // Narrower noise is quieter: evened out, so `amp` means the same everywhere.
  const g = amp / Math.sqrt(clamp(kh, 0.01, 1));
  let a = 0;
  let b = 0;
  for (let i = 0; i < len; i++) {
    a += kh * (R() * 2 - 1 - a);
    b += kl * (a - b);
    d[from + i] += g * (a - b) * Math.exp(-i / (tau * rate)) * Math.min(1, (i + 1) / (attack * rate));
  }
}

const sec = (rate: number, s: number) => new Float32Array(Math.ceil(s * rate));
const many = (n: number, make: (i: number) => Float32Array) => Array.from({ length: n }, (_, i) => make(i));
const between = (R: Rand, a: number, b: number) => a + (b - a) * R();
/** Evenly spread over octaves instead of over Hz. */
const pitch = (R: Rand, a: number, b: number) => a * Math.pow(b / a, R());

// -------------------------------------------------------------------- drops
type Drop = "grass" | "leaf" | "puddle" | "roof" | "street";

function drops(rate: number, R: Rand, kind: Drop, n = 48): Float32Array[] {
  return many(n, () => {
    if (kind === "grass") {
      const d = sec(rate, 0.014);
      puff(d, rate, R, 0, pitch(R, 700, 2600), pitch(R, 4000, 14000), between(R, 0.0006, 0.0018), 1);
      return d;
    }
    if (kind === "street") {
      const d = sec(rate, 0.02);
      puff(d, rate, R, 0, pitch(R, 500, 1500), pitch(R, 5000, 12000), between(R, 0.0005, 0.0012), 1);
      // The crown that the drop throws up.
      puff(d, rate, R, 0.0015, 2500, 11000, between(R, 0.0015, 0.0035), 0.35, 0.002);
      return d;
    }
    if (kind === "leaf") {
      // A leaf is a little drum: a tick, then a dull short note.
      const d = sec(rate, 0.06);
      puff(d, rate, R, 0, 1200, pitch(R, 4000, 11000), between(R, 0.0005, 0.0016), 0.9);
      const f = pitch(R, 320, 1500);
      ring(d, rate, 0, f, between(R, 0.003, 0.008), 0.5, -0.12);
      ring(d, rate, 0, f * between(R, 1.5, 2.3), between(R, 0.002, 0.005), 0.3, -0.1);
      return d;
    }
    if (kind === "puddle") {
      // The splash is nearly silent. What one hears is the bubble it traps, which rings and rises in pitch.
      const d = sec(rate, 0.09);
      puff(d, rate, R, 0, 2000, 9000, 0.0008, 0.25);
      const f = pitch(R, 900, 5200);
      ring(d, rate, between(R, 0.002, 0.012), f, clamp(14 / f, 0.0025, 0.014), 0.6, between(R, 0.03, 0.18));
      if (R() < 0.35) ring(d, rate, between(R, 0.015, 0.035), f * between(R, 1.2, 1.9), clamp(9 / f, 0.002, 0.008), 0.3, 0.1);
      return d;
    }
    // Roof tiles, sheet metal and gutters.
    const d = sec(rate, 0.09);
    puff(d, rate, R, 0, 400, pitch(R, 2500, 8000), between(R, 0.0008, 0.002), 0.8);
    const f = pitch(R, 260, 900);
    for (const [m, a] of [[1, 0.5], [1.58, 0.35], [2.43, 0.22], [3.7, 0.14]] as const) {
      ring(d, rate, 0, f * m * between(R, 0.94, 1.06), between(R, 0.004, 0.012) / Math.sqrt(m), a);
    }
    return d;
  });
}

interface Fall {
  kind: Drop;
  perSecond: number;
  near: number;
  far: number;
  /** Loudness against the other parts, dB. */
  db: number;
}

/** Rain: the blur of all distant drops, with the near ones on top. */
function rainBed(rate: number, R: Rand, blur: Colour, falls: Fall[], lively = 0.5): Stereo {
  const out = colouredNoise(19, rate, blur, R);
  for (const f of falls) {
    const s = new Scatter(1 << 19, rate);
    s.rain(R, drops(rate, R, f.kind), f.perSecond, f.near, f.far, lively);
    add(out, level(s.out, 0.1), dB(f.db));
  }
  return level(out, 0.1);
}

// -------------------------------------------------------------------- hail
/** One stone landing, with the hops after it. */
export function stone(rate: number, R: Rand, on: "turf" | "hard" | "panel", cm: number): Float32Array {
  const d = sec(rate, on === "panel" ? 0.55 : on === "hard" ? 0.7 : 0.35);
  const big = clamp(cm / 5, 0.1, 1.8);
  const hit = (at: number, a: number) => {
    if (on === "turf") {
      // Soil gives way: a dull knock, lower for a heavy stone, with torn grass over it.
      const f = (260 / Math.sqrt(0.4 + big)) * between(R, 0.8, 1.25);
      ring(d, rate, at, f, 0.008 + 0.012 * big, 0.9 * a * smooth(0.1, 0.8, big), -0.35);
      puff(d, rate, R, at, 90, 1900 / (0.6 + big), 0.005 + 0.006 * big, 1.1 * a, 0.0006);
      puff(d, rate, R, at, 1800, 7500, 0.0016 + 0.0012 * R(), a * (0.75 - 0.3 * Math.min(1, big)));
    } else if (on === "hard") {
      // Ice on stone or on other ice: a click as short as the touch itself, then a few brittle notes.
      puff(d, rate, R, at, 900 / (0.5 + big), 15000 / (0.7 + 0.5 * big), 0.0008 + 0.0008 * big, 1.5 * a, 0.00005);
      const f = (2900 / Math.sqrt(0.5 + big)) * between(R, 0.75, 1.3);
      for (const m of [1, 1.47, 2.09, 2.8]) ring(d, rate, at, f * m * between(R, 0.96, 1.04), between(R, 0.002, 0.005), (0.3 * a) / m);
      ring(d, rate, at, 330 / Math.sqrt(0.4 + big), 0.006 + 0.005 * big, 0.5 * a * big);
    } else {
      // A car bonnet or a tin roof: many notes at once, the high ones gone first.
      puff(d, rate, R, at, 500, 9000, 0.0014, 0.9 * a, 0.0001);
      const f = (between(R, 105, 190) / Math.sqrt(0.6 + 0.4 * big)) * 1.2;
      for (let m = 0; m < 11; m++) {
        const q = f * (1 + 0.83 * m + 0.11 * m * m) * between(R, 0.95, 1.05);
        ring(d, rate, at, q, (0.075 / (1 + 0.45 * m)) * between(R, 0.7, 1.3), ((0.5 * a) / (1 + 0.28 * m)) * between(R, 0.5, 1.2), 0.01);
      }
    }
  };
  hit(0.0004, 1);
  let gap = (on === "turf" ? 0.07 : 0.17) * between(R, 0.7, 1.4);
  let a = on === "turf" ? 0.16 : 0.34;
  let at = gap;
  for (let hop = 0; hop < (on === "turf" ? 1 : 3) && at < d.length / rate - 0.08; hop++) {
    hit(at, a * between(R, 0.6, 1.2));
    gap *= between(R, 0.4, 0.65);
    a *= 0.42;
    at += gap;
  }
  return d;
}

function hailBed(rate: number, R: Rand, mix: ["turf" | "hard" | "panel", number, number][], near: number): Stereo {
  const s = new Scatter(1 << 19, rate);
  for (const [on, cm, perSecond] of mix) s.rain(R, many(14, () => stone(rate, R, on, cm)), perSecond, near, 26, 0.55);
  return level(s.out, 0.1);
}

// -------------------------------------------------------------------- tornado
function debrisBed(rate: number, R: Rand): Stereo {
  const s = new Scatter(1 << 19, rate);
  // Timber snapping: a crack and its splinters.
  const wood = many(8, () => {
    const d = sec(rate, 0.5);
    let at = 0;
    for (let i = 0; i < 9; i++) {
      puff(d, rate, R, at, 220, pitch(R, 1800, 6000), between(R, 0.003, 0.014), Math.exp(-i * 0.28));
      ring(d, rate, at, pitch(R, 220, 800), 0.012, 0.5 * Math.exp(-i * 0.3), -0.2);
      at += between(R, 0.006, 0.07);
    }
    return d;
  });
  // Sheet metal flapping and tearing along.
  const metal = many(6, () => {
    const d = sec(rate, 1.1);
    let at = 0;
    for (let i = 0; i < 7; i++) {
      const p = stone(rate, R, "panel", between(R, 2, 9));
      const g = between(R, 0.3, 1);
      const from = Math.floor(at * rate);
      for (let k = 0; k < p.length && from + k < d.length; k++) d[from + k] += g * p[k];
      at += between(R, 0.05, 0.2);
    }
    return d;
  });
  const thud = many(8, () => {
    const d = sec(rate, 0.4);
    ring(d, rate, 0, pitch(R, 55, 130), 0.05, 1, -0.3);
    puff(d, rate, R, 0, 60, 900, 0.03, 0.9, 0.002);
    return d;
  });
  const grit = many(24, () => stone(rate, R, "hard", between(R, 0.3, 1.5)));
  s.rain(R, wood, 1.6, 4, 40, 0.6);
  s.rain(R, metal, 0.7, 5, 40, 0.5);
  s.rain(R, thud, 1.5, 4, 40, 0.5);
  s.rain(R, grit, 28, 4, 40, 0.6);
  return level(s.out, 0.1);
}

// -------------------------------------------------------------------- animals, sea and town
/** A whistled note: `f` and `a` give its pitch and loudness from start (0) to end (1). */
function note(d: Float32Array, rate: number, at: number, len: number, f: (u: number) => number, a: (u: number) => number, over = 0.12): void {
  const from = Math.floor(at * rate);
  const n = Math.floor(len * rate);
  let ph = 0;
  for (let i = 0; i < n && from + i < d.length; i++) {
    const u = i / n;
    ph += (TAU * f(u)) / rate;
    d[from + i] += a(u) * Math.sin(Math.PI * Math.min(1, u * 6, (1 - u) * 4) * 0.5) ** 2 * (Math.sin(ph) + over * Math.sin(2 * ph) + 0.4 * over * Math.sin(3 * ph));
  }
}

/** Trunks and ground hand back a soft trail of every call. */
function amongTrees(s: Float32Array, rate: number, R: Rand): Float32Array {
  const out = s.slice();
  const soft = dull(s, rate, 3500);
  for (let k = 0; k < 26; k++) {
    const t = between(R, 0.012, 0.42);
    const g = (R() < 0.5 ? -1 : 1) * 0.16 * Math.exp(-t / 0.16);
    const late = Math.floor(t * rate);
    for (let i = late; i < out.length; i++) out[i] += g * soft[i - late];
  }
  return out;
}

/** One phrase of one of five kinds of bird. */
function bird(rate: number, R: Rand, kind: number): Float32Array {
  const d = sec(rate, 2.8);
  const even = () => 1;
  if (kind === 0) {
    // Warbling flute-like notes that slide into each other.
    let at = 0;
    let f = pitch(R, 1100, 1700);
    for (let i = 0, n = 5 + Math.floor(R() * 5); i < n && at < 2; i++) {
      const g = clamp(f * between(R, 0.7, 1.45), 900, 2700);
      const len = between(R, 0.09, 0.24);
      const f0 = f;
      const sway = between(R, 0, 0.03);
      note(d, rate, at, len, (u) => f0 + (g - f0) * smooth(0, 1, u) + f0 * sway * Math.sin(u * 30), even, 0.22);
      at += len + between(R, 0.01, 0.07);
      f = g;
    }
  } else if (kind === 1) {
    // Short clear calls, the same one two to four times.
    const f = pitch(R, 2400, 3600);
    const way = R() < 0.5 ? -1 : 1;
    const len = between(R, 0.07, 0.14);
    for (let i = 0, n = 2 + Math.floor(R() * 3); i < n; i++) {
      note(d, rate, i * (len + 0.11), len, (u) => f * (1 + way * 0.22 * Math.sin(u * Math.PI * 0.9)), even);
      note(d, rate, i * (len + 0.11) + len * 0.55, len * 0.5, (u) => f * 1.28 * (1 - 0.2 * u), () => 0.6);
    }
  } else if (kind === 2) {
    // A fast falling trill.
    const f = pitch(R, 3800, 5400);
    const pace = between(R, 11, 17);
    const n = 9 + Math.floor(R() * 12);
    for (let i = 0; i < n; i++) {
      const g = f * (1 - 0.018 * i);
      note(d, rate, i / pace, 0.75 / pace, (u) => g * (1.16 - 0.34 * u), () => 0.35 + 0.65 * Math.sin((Math.PI * (i + 1)) / (n + 1)), 0.05);
    }
  } else if (kind === 3) {
    // A dove: three low soft notes.
    const f = between(R, 430, 560);
    let at = 0;
    for (const len of [0.22, 0.42, 0.3]) {
      note(d, rate, at, len, (u) => f * (0.96 + 0.07 * Math.sin(u * Math.PI)), (u) => 0.85 + 0.15 * Math.sin(u * 60), 0.16);
      at += len + 0.16;
    }
  } else {
    // Chirps, up and down within a twentieth of a second.
    let at = 0;
    for (let i = 0, n = 2 + Math.floor(R() * 5); i < n && at < 2.2; i++) {
      const f = pitch(R, 2900, 4300);
      note(d, rate, at, between(R, 0.045, 0.08), (u) => f * (1 + 0.38 * Math.sin(u * Math.PI)), even, 0.3);
      at += between(R, 0.14, 0.42);
    }
  }
  const out = amongTrees(d, rate, R);
  let peak = 1e-9;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  for (let i = 0; i < out.length; i++) out[i] /= peak;
  return out;
}

function cricketBed(rate: number, R: Rand): Stereo {
  const s = new Scatter(1 << 19, rate);
  const long = s.n / rate;
  // Each keeps its own pitch, pace and place. Whole numbers of chirps, so the loop has no seam.
  for (let k = 0; k < 9; k++) {
    const f = between(R, 3900, 4900);
    const far = k < 2 ? 1 : between(R, 2, 7);
    const pulses = 3 + Math.floor(R() * 2);
    const chirp = sec(rate, pulses * 0.027 + 0.01);
    for (let p = 0; p < pulses; p++) note(chirp, rate, p * 0.027, 0.018, (u) => f * (1.01 - 0.02 * u), () => 0.6 + 0.15 * p, 0.03);
    const n = Math.round(long / between(R, 0.42, 0.66));
    const from = R() * s.n;
    const side = between(R, -0.9, 0.9);
    for (let c = 0; c < n; c++) {
      if (k > 1 && Math.sin((TAU * 2 * c) / n + k * 2.4) < -0.45) continue; // now and then one falls silent
      s.put(chirp, (from + (c * s.n) / n + between(R, 0, 0.012) * rate) % s.n, between(R, 0.85, 1.1) / far, side);
    }
  }
  // Hundreds more, too far off to tell apart.
  return level(add(level(s.out, 0.1), colouredNoise(19, rate, [[2000, -40], [3600, -14], [4400, 0], [5400, -10], [9000, -34]], R), dB(-13)), 0.1);
}

function cicadaBed(rate: number, R: Rand): Stereo {
  const n = 1 << 19;
  const out = colouredNoise(19, rate, [[2000, -42], [4200, -8], [5600, 0], [7400, -5], [12000, -26]], R);
  const long = n / rate;
  for (let c = 0; c < 2; c++) {
    const a = Math.round(168 * long);
    const b = Math.round(181 * long);
    for (let i = 0; i < n; i++) {
      const u = i / n;
      // Two choirs, swelling and sinking in turns.
      const x = 0.5 + 0.5 * Math.sin(TAU * (2 * u + 0.25 * c));
      const one = Math.max(0, Math.sin(TAU * a * u)) ** 2 * x;
      const two = Math.max(0, Math.sin(TAU * b * u)) ** 2 * (1 - x);
      out[c][i] *= 0.25 + one + 0.8 * two;
    }
  }
  return level(out, 0.1);
}

function frogBed(rate: number, R: Rand): Stereo {
  const s = new Scatter(1 << 19, rate);
  for (let k = 0; k < 11; k++) {
    const small = k % 3 !== 0;
    const f = small ? between(R, 1900, 2900) : between(R, 520, 900);
    const clicks = small ? 5 + Math.floor(R() * 6) : 9 + Math.floor(R() * 5);
    const gap = small ? 0.013 : 0.021;
    const croak = sec(rate, clicks * gap + 0.05);
    for (let p = 0; p < clicks; p++) {
      const a = 0.4 + 0.6 * Math.sin((Math.PI * (p + 1)) / (clicks + 1));
      ring(croak, rate, p * gap, f * (1 + 0.012 * p), 0.0045, a);
      ring(croak, rate, p * gap, f * 1.9, 0.003, 0.3 * a);
    }
    const every = between(R, 0.5, 1.6);
    const n = Math.round(s.n / rate / every);
    const side = between(R, -0.9, 0.9);
    const amp = 1 / between(R, 1, 6);
    const from = R() * s.n;
    const spell = between(R, -0.5, 0.5);
    for (let c = 0; c < n; c++) {
      if (Math.sin((TAU * (1 + (k % 2)) * c) / n + k) < spell) continue;
      s.put(croak, (from + (c * s.n) / n + between(R, -0.06, 0.06) * rate + s.n) % s.n, amp * between(R, 0.7, 1.1), side);
    }
  }
  return level(s.out, 0.1);
}

/** Slow swelling for a loop: `bumps` of [when, how long it takes to come, to go, height], as shares of the loop. */
function swell(n: number, bumps: readonly (readonly [number, number, number, number])[], floor: number): Float32Array {
  const e = new Float32Array(n).fill(floor);
  for (const [at, up, down, h] of bumps) {
    for (let i = 0; i < n; i++) {
      let u = i / n - at;
      u -= Math.round(u);
      e[i] += h * (u < 0 ? Math.exp(-((u / up) ** 2)) : Math.exp(-u / down) * (1 - Math.exp(-(u + up * 0.2) / (up * 0.2))) + Math.exp(-((u / up) ** 2)) * Math.exp(-u / (up * 0.2)));
    }
  }
  return e;
}

function surfBed(rate: number, R: Rand): Stereo {
  const n = 1 << 20;
  const out: Stereo = [new Float32Array(n), new Float32Array(n)];
  // The body of the breaking wave, then the hiss of foam running up the sand and back.
  const body = colouredNoise(18, rate, [[63, -9], [125, -5], [250, 0], [500, -1], [1000, -4], [2000, -9], [4000, -17], [8000, -28]], R);
  const foam = colouredNoise(18, rate, [[250, -24], [500, -12], [1000, -3], [2000, 0], [4000, -1], [8000, -6], [14000, -14]], R);
  const waves = [0.04, 0.33, 0.58, 0.83].map((t) => [t + between(R, -0.03, 0.03), between(R, 0.35, 1)] as const);
  for (let c = 0; c < 2; c++) {
    // It breaks along the beach, not everywhere at once.
    const shift = c * 0.012;
    const b = swell(n, waves.map(([t, h]) => [t + shift, 0.022, 0.035, h]), 0.05);
    const f = swell(n, waves.map(([t, h]) => [t + 0.028 + shift, 0.03, 0.06, h * 0.75]), 0.035);
    for (let i = 0; i < n; i++) out[c][i] = b[i] * body[c][i & 0x3ffff] + f[i] * foam[c][i & 0x3ffff];
  }
  return level(out, 0.1);
}

function cityBed(rate: number, R: Rand): Stereo {
  const n = 1 << 20;
  const out = colouredNoise(20, rate, [[63, -2], [125, 0], [250, -4], [500, -8], [1000, -11], [2000, -20], [4000, -34]], R, 0.8);
  // Cars on wet or dry streets a few blocks away.
  const tyres = colouredNoise(18, rate, [[125, -12], [250, -7], [500, -3], [1000, 0], [2000, -7], [4000, -20]], R);
  for (let k = 0; k < 5; k++) {
    const e = swell(n, [[(k + R() * 0.7) / 5, 0.05, 0.04, between(R, 0.25, 0.8)]], 0);
    const way = R() < 0.5 ? -1 : 1;
    for (let i = 0; i < n; i++) {
      if (e[i] < 1e-4) continue;
      let u = i / n - (k + 0.35) / 5;
      u -= Math.round(u);
      const a = ((1 + way * clamp(u * 9, -0.9, 0.9)) * Math.PI) / 4;
      out[0][i] += e[i] * Math.cos(a) * tyres[0][i & 0x3ffff];
      out[1][i] += e[i] * Math.sin(a) * tyres[1][i & 0x3ffff];
    }
  }
  return level(out, 0.1);
}

/** Two steady horn notes, five to six, as a rotor siren makes them at full speed. StormAudio runs it up and down. */
function sirenBed(rate: number): Stereo {
  const n = Math.round(rate * 2);
  const d = new Float32Array(n);
  for (const f of [465, 558]) {
    for (let h = 1; h <= 7; h++) {
      const g = (h % 2 ? 1 : 0.55) / Math.pow(h, 1.25);
      for (let i = 0; i < n; i++) d[i] += g * Math.sin((TAU * f * h * i) / rate + h * h * 0.7);
    }
  }
  return level([d, d.slice()], 0.1);
}

// -------------------------------------------------------------------- catalogue
/** Spectra measured from recordings, octave by octave. */
const LIGHT: Colour = [[63, -36], [125, -28], [250, -23], [500, -16], [1000, -8], [2000, -4], [4000, -1], [8000, 0], [14000, -3]];
const HEAVY: Colour = [[63, -22], [125, -12], [250, -7], [500, -3], [1000, 0], [2000, -0.5], [4000, -2], [8000, -3], [14000, -7]];

export function makeBed(name: Bed, rate: number, seed: number): Stereo {
  const R = seeded(seed);
  switch (name) {
    case "drizzle":
      return rainBed(rate, R, LIGHT, [
        { kind: "grass", perSecond: 260, near: 0.8, far: 12, db: -2 },
        { kind: "leaf", perSecond: 7, near: 1.2, far: 12, db: -11 },
      ]);
    case "steady":
      return rainBed(rate, R, [[63, -30], [125, -20], [250, -14], [500, -8], [1000, -3], [2000, -1], [4000, 0], [8000, -1], [14000, -5]], [
        { kind: "grass", perSecond: 1300, near: 0.7, far: 14, db: -2 },
        { kind: "street", perSecond: 120, near: 1, far: 12, db: -9 },
        { kind: "puddle", perSecond: 16, near: 1.2, far: 10, db: -16 },
      ], 0.55);
    case "downpour":
      return rainBed(rate, R, HEAVY, [
        { kind: "street", perSecond: 2600, near: 0.7, far: 16, db: -3 },
        { kind: "leaf", perSecond: 160, near: 0.9, far: 12, db: -11 },
      ], 0.65);
    case "core":
      // The heart of the storm: no drops any more, one pressing roar.
      return colouredNoise(19, rate, [[63, -11], [125, -5], [250, -1], [500, 0], [1000, -1], [2000, -4], [4000, -8], [8000, -14]], R);
    case "leaves":
      return rainBed(rate, R, [[63, -30], [125, -22], [250, -14], [500, -6], [1000, -1], [2000, 0], [4000, -1], [8000, -4], [14000, -10]], [
        { kind: "leaf", perSecond: 420, near: 0.9, far: 15, db: 1 },
      ], 0.6);
    case "puddles": {
      const s = new Scatter(1 << 19, rate);
      s.rain(R, drops(rate, R, "puddle", 90), 130, 0.8, 9, 0.6);
      return level(s.out, 0.1);
    }
    case "roofs":
      return rainBed(rate, R, [[63, -22], [125, -11], [250, -5], [500, 0], [1000, -3], [2000, -9], [4000, -11], [8000, -15]], [
        { kind: "roof", perSecond: 520, near: 1.5, far: 15, db: 1 },
        { kind: "street", perSecond: 700, near: 1, far: 14, db: -4 },
      ], 0.55);
    case "shaft":
      // Rain a kilometre off, like a waterfall behind a hill.
      return colouredNoise(19, rate, [[63, -16], [125, -9], [250, -4], [500, 0], [1000, -1], [2000, -6], [4000, -15], [8000, -30]], R, 0.6);
    case "drips": {
      const s = new Scatter(1 << 19, rate);
      s.rain(R, drops(rate, R, "leaf"), 7, 1, 7, 0.6);
      s.rain(R, drops(rate, R, "puddle"), 4, 1, 7, 0.5);
      return level(s.out, 0.1);
    }
    case "air":
      return colouredNoise(19, rate, [[63, -5], [125, -2], [250, 0], [500, -4], [1000, -11], [2000, -19], [4000, -29], [8000, -36]], R);
    case "gale":
      return colouredNoise(19, rate, [[63, -6], [125, -3], [250, 0], [500, 0], [1000, -3], [2000, -9], [4000, -16], [8000, -24]], R);
    case "howl":
      // Left flat: the moving filters in StormAudio give it its voice.
      return colouredNoise(18, rate, [[63, -30], [125, -12], [250, -2], [500, 0], [1000, 0], [2000, -3], [4000, -14]], R);
    case "trees": {
      const out = colouredNoise(19, rate, [[63, -24], [125, -17], [250, -11], [500, -6], [1000, -1.5], [2000, 0], [4000, -1.5], [8000, -3], [14000, -8]], R);
      const s = new Scatter(1 << 19, rate);
      // Leaf against leaf.
      s.rain(R, many(40, () => {
        const d = sec(rate, 0.05);
        puff(d, rate, R, 0, pitch(R, 900, 2500), pitch(R, 4000, 12000), between(R, 0.002, 0.007), 1, 0.002);
        return d;
      }), 420, 1.5, 16, 0.7);
      return level(add(out, level(s.out, 0.1), dB(-5)), 0.1);
    }
    case "grass":
      return colouredNoise(19, rate, [[250, -38], [500, -26], [1000, -14], [2000, -5], [4000, 0], [8000, -1], [14000, -6]], R);
    case "snow":
      return colouredNoise(19, rate, [[250, -34], [500, -24], [1000, -13], [2000, -5], [4000, 0], [8000, -4], [14000, -13]], R);
    case "stones":
      return hailBed(rate, R, [["turf", 0.8, 150], ["hard", 0.8, 110], ["hard", 1.6, 26], ["turf", 2, 45]], 0.9);
    case "bigStones":
      return hailBed(rate, R, [["turf", 4.5, 20], ["turf", 7, 7], ["hard", 4, 7], ["turf", 2, 30]], 1.4);
    case "panels":
      return hailBed(rate, R, [["panel", 1.2, 34], ["panel", 3, 12], ["hard", 1.5, 40]], 2);
    case "hailRoar":
      return colouredNoise(19, rate, [[63, -13], [125, -7], [250, -3], [500, 0], [1000, 0], [2000, -2], [4000, -6], [8000, -12]], R);
    case "tornado":
      return colouredNoise(20, rate, [[63, -1], [125, 0], [250, -1.5], [500, -6], [1000, -12], [2000, -20], [4000, -30], [8000, -42]], R, 0.8);
    case "torrent":
      return colouredNoise(19, rate, [[63, -10], [125, -5], [250, -1], [500, 0], [1000, -1], [2000, -4], [4000, -9], [8000, -16]], R);
    case "debris":
      return debrisBed(rate, R);
    case "surf":
      return surfBed(rate, R);
    case "crickets":
      return cricketBed(rate, R);
    case "cicadas":
      return cicadaBed(rate, R);
    case "frogs":
      return frogBed(rate, R);
    case "city":
      return cityBed(rate, R);
    case "siren":
      return sirenBed(rate);
  }
}

/** Takes of a single sound, all at full level. */
export function makeHits(name: Hits, rate: number, seed: number): Float32Array[] {
  const R = seeded(seed);
  if (name === "birds") return many(20, (i) => bird(rate, R, i % 5));
  const on = name.startsWith("turf") ? "turf" : name.startsWith("hard") ? "hard" : "panel";
  const cm = STONE_CM[Number(name.slice(-1))];
  return many(7, () => {
    const d = stone(rate, R, on, cm * between(R, 0.8, 1.2));
    let peak = 1e-9;
    for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
    for (let i = 0; i < d.length; i++) d[i] /= peak;
    return d;
  });
}
