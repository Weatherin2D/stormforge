/** Renderer5 bolt tree: midpoint-displacement channel + forks, in world metres. */

import { isCgKind, type LightningKind } from "../../sim/FluidSolver";

export interface BoltSeg3 {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  bright: number;
  width: number;
  /** Seconds after the strike before this segment is drawn. */
  born: number;
}

export interface BoltTree {
  segs: BoltSeg3[];
  /** 6 light samples: xyz + weight. */
  lights: Float32Array;
  mid: [number, number, number];
  strength: number;
}

const MAX_SEGS = 240;

/** Channel propagation time in seconds, from Renderer5. */
export function boltGrowSeconds(kind: LightningKind): number {
  if (kind === "spider" || kind === "anvil") return 1.1;
  if (kind === "ic") return 0.12;
  if (kind === "ribbon") return 0.09;
  if (kind === "poscg") return 0.05;
  if (kind === "ca" || kind === "sprite") return 0.05;
  return 0.035;
}

export interface Renderer5Flash {
  dur: number;
  dk: number;
  grow: number;
  cc: number;
  ccDec: number;
  strokes: { at: number; amp: number }[];
}

/** Stroke train and continuing current from Renderer5, keyed by Stormforge kind. */
export function renderer5Flash(
  kind: LightningKind,
  strength: number,
  seed: number,
): Renderer5Flash {
  const R = mulberry32((seed * 1e9) | 0);
  const s = Math.min(1, Math.max(0, strength));
  const crawl = kind === "spider" || kind === "anvil";
  const ic = kind === "ic" || kind === "sprite";
  const dur = crawl ? 2.6 : kind === "poscg" ? 2 : kind === "ca" || kind === "ribbon" ? 1.4 : 1.5;
  const dk = crawl ? 8 : kind === "poscg" ? 14 : ic ? 26 : kind === "ca" ? 20 : 22;
  const grow = boltGrowSeconds(kind);
  const cc = kind === "poscg" ? 0.55 : crawl || ic ? 0.1 : 0.12 + 0.25 * s;
  const ccDec = kind === "poscg" ? 3 : crawl ? 2.5 : 5;
  const gap: [number, number] =
    kind === "poscg" ? [0.08, 0.12] : crawl ? [0.12, 0.16] : ic ? [0.03, 0.04] : [0.04, 0.09];
  const n = crawl
    ? 7 + Math.floor(R() * 3)
    : kind === "poscg"
      ? 1 + Math.floor(R() * 2)
      : ic
        ? 4 + Math.floor(R() * 4)
        : kind === "ca" || kind === "ribbon"
          ? 1 + Math.floor(R() * 3)
          : 2 + Math.floor(R() * (2 + 4 * s));
  const strokes: { at: number; amp: number }[] = [];
  let t = 0;
  for (let k = 0; k < n; k++) {
    const amp = k
      ? ic || crawl
        ? 0.4 + 0.45 * R()
        : 0.45 + 0.45 * R()
      : 1;
    strokes.push({ at: t, amp });
    t += gap[0] + R() * gap[1];
  }
  return { dur, dk, grow, cc, ccDec, strokes };
}

export function renderer5Intensity(flash: Renderer5Flash, age: number): number {
  let I = 0;
  for (const stroke of flash.strokes) {
    if (age >= stroke.at) I += stroke.amp * Math.exp(-(age - stroke.at) * flash.dk);
  }
  if (age >= 0 && age < 1.4) I += flash.cc * Math.exp(-age * flash.ccDec);
  return I;
}

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type P3 = [number, number, number];

function chain(
  R: () => number,
  a: P3,
  b: P3,
  disp: number,
  lv: number,
  out: P3[],
  yJitter = 0.4,
): void {
  if (lv === 0) {
    out.push(b);
    return;
  }
  const m: P3 = [
    (a[0] + b[0]) / 2 + (R() - 0.5) * disp,
    (a[1] + b[1]) / 2 + (R() - 0.5) * disp * yJitter,
    (a[2] + b[2]) / 2 + (R() - 0.5) * disp,
  ];
  chain(R, a, m, disp * 0.58, lv - 1, out, yJitter);
  chain(R, m, b, disp * 0.58, lv - 1, out, yJitter);
}

function branchOut(
  R: () => number,
  add: (a: P3, b: P3, br: number, w: number) => void,
  P0: P3,
  v: P3,
  bl: number,
  groundY: number,
  U: number,
  br0: number,
  w0: number,
  lv: number,
): P3 {
  const vl = Math.hypot(v[0], v[1], v[2]) || 1;
  const dir: P3 = [v[0] / vl, v[1] / vl, v[2] / vl];
  const E: P3 = [
    P0[0] + dir[0] * bl,
    Math.max(groundY + 0.05 * U, P0[1] + dir[1] * bl),
    P0[2] + dir[2] * bl,
  ];
  const br: P3[] = [P0];
  chain(R, P0, E, bl * 0.25, lv, br);
  for (let i = 1; i < br.length; i++) {
    add(
      br[i - 1],
      br[i],
      br0 * (1 - (0.6 * i) / br.length),
      w0 * (1 - (0.45 * i) / br.length),
    );
  }
  return E;
}

export function genBoltTree(
  origin: P3,
  end: P3,
  strength: number,
  kind: LightningKind,
  unit: number,
  groundY: number,
  seed: number,
): BoltTree {
  const R = mulberry32((seed * 1e9) | 0);
  const U = Math.max(unit, 1);
  const s = Math.min(1, Math.max(0, strength));
  const ic = !isCgKind(kind) && kind !== "spider";
  const segs: BoltSeg3[] = [];
  const add = (a: P3, b: P3, br: number, w: number) => {
    if (segs.length >= MAX_SEGS) return;
    segs.push({
      ax: a[0],
      ay: a[1],
      az: a[2],
      bx: b[0],
      by: b[1],
      bz: b[2],
      bright: br * (0.8 + 0.4 * R()),
      width: w * (0.85 + 0.3 * R()),
      born: 0,
    });
  };

  const A: P3 = [origin[0], origin[1], origin[2]];
  const sprite = kind === "sprite";
  const B: P3 = sprite
    ? [end[0], Math.max(A[1] + 3.5 * U, end[1]), end[2]]
    : [end[0], kind === "ca" ? end[1] : Math.max(groundY, end[1]), end[2]];
  const len = Math.max(1e-3, Math.hypot(B[0] - A[0], B[1] - A[1], B[2] - A[2]));

  const main: P3[] = [A];
  if (kind === "anvil") {
    const mid: P3 = [
      A[0] * 0.35 + B[0] * 0.65,
      A[1] - (0.15 + R() * 0.2) * U,
      A[2] * 0.35 + B[2] * 0.65,
    ];
    chain(R, A, mid, len * 0.16, 5, main, 0.22);
    chain(R, mid, B, len * 0.22, 6, main, 0.45);
  } else if (kind === "spider") {
    chain(R, A, B, len * 0.12, 6, main, 0.12);
  } else if (kind === "ca") {
    chain(R, A, B, len * 0.18, 6, main, 0.55);
  } else if (sprite) {
    chain(R, A, B, len * 0.08, 5, main, 0.7);
  } else if (kind === "poscg") {
    chain(R, A, B, len * 0.14, 6, main, 0.32);
  } else if (kind === "ribbon") {
    chain(R, A, B, len * 0.16, 6, main, 0.28);
  } else {
    chain(R, A, B, len * (ic ? 0.22 : 0.2), 7, main);
  }

  const mainW = kind === "poscg" || kind === "anvil" ? 1.35 : sprite ? 0.55 : 1;
  const mainBr = sprite ? 0.42 : 1;
  for (let i = 1; i < main.length; i++) add(main[i - 1], main[i], mainBr, mainW);

  if (kind === "ribbon") {
    const ox = (R() - 0.5) * 0.55 * U;
    const oz = (R() - 0.5) * 0.55 * U;
    const twin: P3[] = [[A[0] + ox, A[1], A[2] + oz]];
    chain(
      R,
      twin[0],
      [B[0] + ox * 0.4, B[1] + (R() - 0.5) * 0.2 * U, B[2] + oz * 0.4],
      len * 0.14,
      6,
      twin,
      0.28,
    );
    for (let i = 1; i < twin.length; i++) add(twin[i - 1], twin[i], 0.78, 0.7);
  }

  if (kind === "bead") {
    for (let i = 4; i < main.length - 2; i += 6 + Math.floor(R() * 4)) {
      const P = main[i];
      const Q: P3 = [P[0], P[1] - 0.08 * U, P[2]];
      add(P, Q, 1.15, 1.7);
    }
  }

  const d: P3 = [(B[0] - A[0]) / len, (B[1] - A[1]) / len, (B[2] - A[2]) / len];
  const nb = sprite
    ? 5 + Math.floor(3 * s)
    : kind === "spider"
      ? 8 + Math.floor(4 * s)
      : kind === "poscg"
        ? 2 + Math.floor(2 * s)
        : kind === "ca"
          ? 3 + Math.floor(3 * s)
          : ic
            ? 4 + Math.floor(3 * s)
            : 3 + Math.floor(4 * s);
  const tips: P3[] = [];
  for (let k = 0; k < nb; k++) {
    const idx =
      kind === "spider" || ic
        ? 1 + Math.floor(R() * Math.max(1, main.length - 2))
        : Math.floor(main.length * (0.25 + R() * 0.6));
    const P0 = main[Math.min(main.length - 1, Math.max(0, idx))];
    let v: P3;
    if (sprite) {
      v = [(R() - 0.5) * 1.2, 0.7 + R() * 0.8, (R() - 0.5) * 1.2];
    } else if (kind === "ca") {
      v = [d[0] * 0.5 + (R() - 0.5) * 1.4, 0.35 + R() * 0.8, d[2] * 0.5 + (R() - 0.5) * 1.4];
    } else if (kind === "spider") {
      v = [(R() - 0.5) * 2.2, -(0.05 + R() * 0.2), (R() - 0.5) * 2.2];
    } else if (kind === "poscg") {
      v = [d[0] * 0.3 + (R() - 0.5) * 1.2, -(0.4 + R() * 0.5), d[2] * 0.3 + (R() - 0.5) * 1.2];
    } else {
      v = [
        d[0] * 0.4 + (R() - 0.5) * 1.8,
        ic ? -(0.2 + R() * 0.7) : -(0.5 + R() * 0.7),
        d[2] * 0.4 + (R() - 0.5) * 1.8,
      ];
    }
    const bl =
      (kind === "spider" ? 2.2 + R() * 4.5 : sprite ? 1.2 + R() * 2.4 : 1.5 + R() * 3) *
      (0.6 + 0.8 * s) *
      U;
    const E = branchOut(R, add, P0, v, bl, sprite || kind === "ca" ? A[1] - 8 * U : groundY, U, sprite ? 0.28 : 0.55, sprite ? 0.35 : 0.65, kind === "spider" ? 3 : 4);
    tips.push(E);
    if (!sprite && R() < (kind === "spider" ? 0.8 : 0.65)) {
      const Q = main[Math.min(main.length - 1, idx + 2)] ?? P0;
      const w2: P3 = [v[0] + (R() - 0.5), v[1] - (kind === "spider" ? 0.05 : 0.2), v[2] + (R() - 0.5)];
      branchOut(R, add, Q, w2, bl * 0.45, groundY, U, 0.32, 0.42, 3);
    }
  }

  const twigN = kind === "spider" ? 14 : sprite ? 6 : kind === "poscg" ? 4 : 8;
  for (let k = 0; k < twigN; k++) {
    const P0 = main[1 + Math.floor(R() * Math.max(1, main.length - 2))] ?? A;
    const an = R() * 6.283;
    const l = (kind === "spider" ? 0.7 + R() * 1.4 : 0.4 + R() * 0.9) * U;
    const E: P3 = [
      P0[0] + Math.cos(an) * l,
      sprite || kind === "ca"
        ? P0[1] + (0.15 + R() * 0.45) * l
        : Math.max(groundY + 0.05 * U, P0[1] - (0.1 + R() * 0.5) * l),
      P0[2] + Math.sin(an) * l,
    ];
    const q: P3[] = [P0];
    chain(R, P0, E, l * 0.3, 2, q);
    for (let i = 1; i < q.length; i++) add(q[i - 1], q[i], sprite ? 0.18 : 0.25, sprite ? 0.22 : 0.3);
  }

  if (isCgKind(kind)) {
    const nUp = kind === "poscg" ? 2 : 3;
    for (let k = 0; k < nUp; k++) {
      const E: P3 = [
        B[0] + (R() - 0.5) * 0.6 * U,
        B[1] + (0.3 + R() * 0.5) * U,
        B[2] + (R() - 0.5) * 0.6 * U,
      ];
      const q: P3[] = [B];
      chain(R, B, E, 0.15 * U, 1, q);
      for (let i = 1; i < q.length; i++) add(q[i - 1], q[i], 0.5, kind === "poscg" ? 0.7 : 0.5);
    }
  }

  const pick = (t: number) =>
    main[Math.min(main.length - 1, Math.floor(main.length * t))] ?? A;
  const lp = new Float32Array(24);
  const samples: [P3, number][] = [
    [A, sprite ? 0.55 : 1],
    [pick(0.25), 0.6],
    [pick(0.5), 0.5],
    [tips[0] ?? pick(0.75), 0.35],
    [tips[1] ?? pick(0.88), 0.3],
    [
      ic || sprite
        ? B
        : kind === "spider"
          ? pick(0.9)
          : [B[0], groundY + 1.2 * U, B[2]],
      ic || sprite ? 0.5 : 0.2,
    ],
  ];
  samples.forEach(([p, w], i) => {
    lp[i * 4] = p[0];
    lp[i * 4 + 1] = p[1];
    lp[i * 4 + 2] = p[2];
    lp[i * 4 + 3] = w;
  });

  const grow = boltGrowSeconds(kind);
  let maxD = 1e-6;
  for (const seg of segs) {
    const dx = (seg.ax + seg.bx) * 0.5 - A[0];
    const dy = (seg.ay + seg.by) * 0.5 - A[1];
    const dz = (seg.az + seg.bz) * 0.5 - A[2];
    maxD = Math.max(maxD, Math.hypot(dx, dy, dz));
  }
  for (const seg of segs) {
    const dx = (seg.ax + seg.bx) * 0.5 - A[0];
    const dy = (seg.ay + seg.by) * 0.5 - A[1];
    const dz = (seg.az + seg.bz) * 0.5 - A[2];
    seg.born = (Math.hypot(dx, dy, dz) / maxD) * grow;
  }

  return {
    segs,
    lights: lp,
    mid:
      ic || sprite
        ? [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2]
        : kind === "spider"
          ? [(A[0] + B[0]) / 2, A[1], (A[2] + B[2]) / 2]
          : [B[0], B[1], B[2]],
    strength: sprite ? s * 0.45 : s,
  };
}

/** Amber → yellow → white → blue-white → pale violet by channel strength. */
export function strikeColor(s: number): [number, number, number] {
  const keys: [number, [number, number, number]][] = [
    [0, [1, 0.76, 0.52]],
    [0.2, [1, 0.87, 0.66]],
    [0.42, [1, 0.97, 0.92]],
    [0.68, [0.84, 0.91, 1]],
    [1, [0.77, 0.72, 1]],
  ];
  const t = Math.min(1, Math.max(0, s));
  for (let i = 0; i < keys.length - 1; i++) {
    const [a, A] = keys[i];
    const [b, B] = keys[i + 1];
    if (t <= b) {
      const u = (t - a) / Math.max(1e-6, b - a);
      return [
        A[0] + (B[0] - A[0]) * u,
        A[1] + (B[1] - A[1]) * u,
        A[2] + (B[2] - A[2]) * u,
      ];
    }
  }
  return keys[4][1];
}

/** Rayleigh-style far-strike reddening (per km, RGB). */
export const BETA_KM: [number, number, number] = [0.0029, 0.0067, 0.0166];

export const BOLT_SLOTS = 4;
export const BOLT_SEGS_PER_SLOT = MAX_SEGS;
export const BOLT_TEX_W = BOLT_SLOTS * BOLT_SEGS_PER_SLOT;
