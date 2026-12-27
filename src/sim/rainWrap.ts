/**
 * Rain around a tornado.
 *
 * The storm's grid carries its rain round the mesocyclone, but the wind of a
 * tornado is finer than the grid, so on the grid it moves no rain. Around each
 * vortex a small patch of fine cells follows the rain further. Its drops come
 * from the storm's own rain, through the sides and from above. They
 *
 *  - go with the storm's wind, plus the part of the tornado's wind that the
 *    grid does not already have,
 *  - fall at the speed the storm's rain falls at,
 *  - are flung outward, because a drop is too heavy to follow a tight circle.
 *    It drifts out at its fall speed times v²/rg (Dowell et al. 2005), which
 *    keeps the middle of a strong tornado nearly free of rain,
 *  - dry up in air that is not saturated, as the storm's rain does.
 *
 * Nothing here says where the rain should be: with no rain near the storm's
 * rotation none is drawn in, and a tornado in clear inflow stays in the open.
 * The storm's grid does not feel the patch.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { getAdvanced } from "./AdvancedSettings";
import { rainFallSpeed } from "./Microphysics";
import { esatFast, mixingRatio } from "./thermo";
import type { MapFrame, TornadoState } from "./tornado";

/** Cells along each side of a patch, levels, and their sizes in m. */
export const PATCH_N = 80;
export const PATCH_NZ = 10;
export const PATCH_DX = 80;
export const PATCH_DZ = 300;
export const PATCH_HALF = (PATCH_N * PATCH_DX) / 2;
export const PATCH_TOP = PATCH_NZ * PATCH_DZ;
/** Patches the picture has room for. */
export const PATCH_SLOTS = 2;

/** Longest step, s, and the furthest a drop may turn in one leg of its way back, radians. */
const STEP = 6;
const TURN = 0.25;
/** After a longer pause a patch starts again from the storm's rain and catches up on this long, s. */
const GAP = 150;
const CATCH_UP = 180;
/** Optical depth of rain that leaves a tenth of the contrast of what is behind it. */
const HIDING = 2.3;
const G = 9.81;
/** Most rain the drying table covers, kg/kg. */
const MOST = 0.02;
const RINGS = Math.ceil((PATCH_HALF * Math.SQRT2) / PATCH_DX) + 2;
const LAYER = PATCH_N * PATCH_N;
const CELLS = LAYER * PATCH_NZ;

/** Rain of the patches as the picture takes it: x east, y up, z south, one patch after the other. */
export interface RainPatches {
  /** Centre of each patch on the map, m. */
  at: { id: number; x: number; y: number }[];
  rain: Uint8Array;
}

/** Rain water as the byte the cloud volume uses for it. */
function rainByte(q: number): number {
  return q > 0 ? Math.min(255, Math.pow(q / 0.0015, 0.65) * 255) | 0 : 0;
}

/** Klemp and Wilhelmson's evaporation without the part that depends on the air, by the root of the rain water. */
const DRYING = Float32Array.from({ length: 514 }, (_, n) => {
  const rq = 1.1e-3 * MOST * (n / 512) ** 2;
  return (1.6 + 124.9 * Math.pow(rq, 0.2046)) * Math.pow(rq, 0.525);
});

function drying(q: number): number {
  const x = Math.min(512, 512 * Math.sqrt(q / MOST));
  const n = x | 0;
  return DRYING[n] + (DRYING[n + 1] - DRYING[n]) * (x - n);
}

class Patch {
  /** Middle of the patch on the map, m. It moves in whole cells, so moving blurs nothing. */
  cx: number;
  cy: number;
  time: number;
  /** How far the storm has moved since the last step, m. */
  late = { x: 0, y: 0 };
  q = new Float32Array(CELLS);
  private next = new Float32Array(CELLS);
  /** The storm's wind and rain on the patch. */
  private u = new Float32Array(CELLS);
  private v = new Float32Array(CELLS);
  private w = new Float32Array(CELLS);
  private from = new Float32Array(CELLS);
  /** How fast the air dries rain up, for DRYING. */
  private dry = new Float32Array(CELLS);
  /** Turning rate the grid already has at each distance from the vortex, rad/s. */
  private known = new Float64Array(RINGS);
  private turn = new Float64Array(RINGS);
  private out = new Float64Array(RINGS);
  private spread = new Float64Array(RINGS);
  private most = 0;

  constructor(readonly id: number, x: number, y: number, time: number) {
    this.cx = Math.round(x / PATCH_DX) * PATCH_DX;
    this.cy = Math.round(y / PATCH_DX) * PATCH_DX;
    this.time = time;
  }

  fill(): void {
    this.q.set(this.from);
  }

  /** Read the storm around the patch. */
  look(g: Grid3D, f: SimFields, frame: MapFrame, s: TornadoState): void {
    const { nx, ny, nz } = g;
    this.most = 0;
    const at = (n: number, size: number, joined: boolean) =>
      joined ? n : Math.min(size - 1, Math.max(0, n));
    for (let k = 0; k < PATCH_NZ; k++) {
      const zc = ((k + 0.5) * PATCH_DZ) / g.dz - 0.5;
      const k0 = Math.min(nz - 2, Math.max(0, Math.floor(zc)));
      const fz = Math.min(1, Math.max(0, zc - k0));
      const kn = fz > 0.5 ? k0 + 1 : k0;
      const p = f.p0[kn];
      const exner = Math.pow(p / 1e5, 287 / 1004);
      const pace = getAdvanced().evapRain * Math.max(0.2, getAdvanced().microphysicsPace);
      for (let j = 0; j < PATCH_N; j++) {
        const y = at((this.cy + (j + 0.5) * PATCH_DX - PATCH_HALF - frame.north) / g.dy - 0.5, ny, g.wrap);
        const j0 = Math.floor(y);
        const fy = y - j0;
        const ja = g.nearJ(j0);
        const jb = g.nearJ(j0 + 1);
        for (let i = 0; i < PATCH_N; i++) {
          const x = at((this.cx + (i + 0.5) * PATCH_DX - PATCH_HALF - frame.east) / g.dx - 0.5, nx, g.wrap);
          const i0 = Math.floor(x);
          const fx = x - i0;
          const ia = g.nearI(i0);
          const ib = g.nearI(i0 + 1);
          let u = 0;
          let v = 0;
          let w = 0;
          let q = 0;
          let qv = 0;
          let th = 0;
          for (let c = 0; c < 8; c++) {
            const a = c & 1 ? ib : ia;
            const b = c & 2 ? jb : ja;
            const kk = k0 + (c >> 2);
            const m = (c & 1 ? fx : 1 - fx) * (c & 2 ? fy : 1 - fy) * (c >> 2 ? fz : 1 - fz);
            if (m === 0) continue;
            u += m * g.uCenter(f.u, a, b, kk);
            v += m * g.vCenter(f.v, a, b, kk);
            w += m * g.wCenter(f.w, a, b, kk);
            const cell = g.idx(a, b, kk);
            q += m * f.qr[cell];
            qv += m * f.qv[cell];
            th += m * f.theta[cell];
          }
          const id = i + PATCH_N * (j + PATCH_N * k);
          this.u[id] = u;
          this.v[id] = v;
          this.w[id] = w;
          this.from[id] = q;
          const qs = Math.max(1e-6, mixingRatio(esatFast(th * exner), p));
          this.dry[id] = (pace * Math.max(0, 1 - qv / qs)) / (1e-3 * f.rho0[kn] * (5.4e5 + 2.55e8 / (p * qs)));
          if (q > this.most) this.most = q;
        }
      }
    }
    // How fast the grid's own wind already turns round the vortex, in the lowest 1.5 km.
    const sum = new Float64Array(RINGS);
    const count = new Float64Array(RINGS);
    const levels = Math.min(PATCH_NZ, Math.round(1500 / PATCH_DZ));
    for (let k = 0; k < levels; k++) {
      for (let j = 0; j < PATCH_N; j++) {
        const y = this.cy + (j + 0.5) * PATCH_DX - PATCH_HALF - s.y;
        for (let i = 0; i < PATCH_N; i++) {
          const x = this.cx + (i + 0.5) * PATCH_DX - PATCH_HALF - s.x;
          const r2 = x * x + y * y;
          const ring = Math.min(RINGS - 1, Math.floor(Math.sqrt(r2) / PATCH_DX));
          const id = i + PATCH_N * (j + PATCH_N * k);
          sum[ring] += (x * this.v[id] - y * this.u[id]) / Math.max(r2, PATCH_DX * PATCH_DX);
          count[ring]++;
        }
      }
    }
    for (let n = 0; n < RINGS; n++) this.known[n] = count[n] ? sum[n] / count[n] : 0;
  }

  /** Keep the vortex within one cell of the middle. */
  private follow(s: TornadoState): boolean {
    const di = Math.round((s.x - this.cx) / PATCH_DX);
    const dj = Math.round((s.y - this.cy) / PATCH_DX);
    if (di === 0 && dj === 0) return false;
    this.cx += di * PATCH_DX;
    this.cy += dj * PATCH_DX;
    const shift = (a: Float32Array): void => {
      this.next.set(a);
      for (let k = 0; k < PATCH_NZ; k++) {
        for (let j = 0; j < PATCH_N; j++) {
          const b = Math.min(PATCH_N - 1, Math.max(0, j + dj));
          for (let i = 0; i < PATCH_N; i++) {
            const c = Math.min(PATCH_N - 1, Math.max(0, i + di));
            a[i + PATCH_N * (j + PATCH_N * k)] = this.next[c + PATCH_N * (b + PATCH_N * k)];
          }
        }
      }
    };
    for (const a of [this.q, this.u, this.v, this.w, this.from, this.dry]) shift(a);
    return true;
  }

  /** `s` is the vortex as it is at the end of the step. */
  step(s: TornadoState, h: number): void {
    this.follow(s);
    if (this.most < 1e-7) {
      this.q.fill(0);
      return;
    }
    const fall = rainFallSpeed(Math.max(1e-4, 0.5 * this.most), 1.1);
    const core2 = s.core * s.core;
    for (let n = 0; n < RINGS; n++) {
      const r = n * PATCH_DX;
      const all = (s.spin * 2 * s.wind * s.core) / (r * r + core2);
      const has = this.known[Math.min(RINGS - 1, n)];
      // Only what the grid is missing, and less of it toward the edge of the patch.
      const fade = 1 - smooth(0.6 * PATCH_HALF, 0.95 * PATCH_HALF, r);
      this.turn[n] = s.spin * Math.max(0, s.spin * (all - has)) * fade;
      const total = has + this.turn[n];
      this.out[n] = Math.min(25, (fall * total * total * r) / G) * fade;
    }
    // Drops drawn apart thin out, and pile up where the drift slows down.
    for (let n = 0; n < RINGS; n++) {
      const a = Math.max(0, n - 1);
      const b = Math.min(RINGS - 1, n + 1);
      const r = Math.max(n, 0.5) * PATCH_DX;
      this.spread[n] = (b * this.out[b] - a * this.out[a]) / ((b - a) * r);
    }

    const { q, next, u, v, w, from, turn, out, spread, dry } = this;
    const top = Math.max(this.most * 2.5, 1e-6);
    const lift = 0.4 * s.wind;
    for (let k = 0; k < PATCH_NZ; k++) {
      const z = (k + 0.5) * PATCH_DZ;
      // The vortex leans from its foot toward the cloud.
      const lean = Math.min(1, z / Math.max(500, s.base));
      const vx = s.x + (s.topX - s.x) * lean - this.cx + PATCH_HALF;
      const vy = s.y + (s.topY - s.y) * lean - this.cy + PATCH_HALF;
      // Rubbing along the ground turns part of the lowest wind inward.
      const inward = k === 0 ? 0.3 : 0;
      const ramp = Math.min(1, z / 600);
      for (let j = 0; j < PATCH_N; j++) {
        for (let i = 0; i < PATCH_N; i++) {
          const id = i + PATCH_N * (j + PATCH_N * k);
          const x0 = (i + 0.5) * PATCH_DX - vx;
          const y0 = (j + 0.5) * PATCH_DX - vy;
          const r0 = Math.sqrt(x0 * x0 + y0 * y0);
          // Out here the picture and the tornado both leave it to the storm's grid.
          if (r0 > PATCH_HALF) {
            next[id] = from[id];
            continue;
          }
          const n0 = Math.min(RINGS - 1.001, r0 / PATCH_DX);
          const ring = n0 | 0;
          const part = n0 - ring;
          const rate = turn[ring] + (turn[ring + 1] - turn[ring]) * part;
          const legs = Math.min(16, Math.max(1, Math.ceil((Math.abs(rate) * h) / TURN)));
          const dt = h / legs;
          let x = x0;
          let y = y0;
          for (let n = 0; n < legs; n++) {
            // Back along a circle, then out or in.
            const r = Math.sqrt(x * x + y * y);
            const p = Math.min(RINGS - 1.001, r / PATCH_DX);
            const c = p | 0;
            const m = p - c;
            const o = turn[c] + (turn[c + 1] - turn[c]) * m;
            const drift = out[c] + (out[c + 1] - out[c]) * m
              - (r > s.core ? inward * Math.abs(o) * r : 0);
            // A turn through nearly this angle that keeps the distance exactly.
            const half = -0.5 * o * dt;
            const div = 1 / (1 + half * half);
            const cos = (1 - half * half) * div;
            const sin = 2 * half * div;
            const scale = r > 1 ? Math.max(0, 1 - (drift * dt) / r) : 1;
            const nxt = (x * cos - y * sin) * scale - u[id] * dt;
            y = (x * sin + y * cos) * scale - v[id] * dt;
            x = nxt;
          }
          const rise = w[id] + lift * ramp * Math.exp(-(r0 * r0) / core2);
          const a = (x + vx) / PATCH_DX - 0.5;
          const b = (y + vy) / PATCH_DX - 0.5;
          const c = (z - (rise - fall) * h) / PATCH_DZ - 0.5;
          let got: number;
          if (a < 0 || b < 0 || c > PATCH_NZ - 1 || a > PATCH_N - 1 || b > PATCH_N - 1) {
            got = read(from, a, b, c);
          } else {
            got = readSharp(q, a, b, c);
          }
          if (got > 1e-8) {
            const sp = spread[ring] + (spread[ring + 1] - spread[ring]) * part;
            got *= Math.exp(-Math.max(-0.02, sp) * h);
            got = Math.max(0, got - dry[id] * drying(got) * h);
          }
          // Rain that forms or dries up in the storm shows here too, slowly, and never inside the vortex.
          const ease = r0 < 2 * s.core ? 0 : h / (600 - 540 * smooth(0.6 * PATCH_HALF, 0.95 * PATCH_HALF, r0));
          got += (from[id] - got) * ease;
          next[id] = got > 1e-8 ? Math.min(top, got) : 0;
        }
      }
    }
    this.q = next;
    this.next = q;
  }

  /** Share of the horizon, seen from the tornado, that rain hides. */
  hidden(s: TornadoState): number {
    let shut = 0;
    const WAYS = 24;
    for (let n = 0; n < WAYS; n++) {
      const c = Math.cos((n / WAYS) * 2 * Math.PI);
      const d = Math.sin((n / WAYS) * 2 * Math.PI);
      let thick = 0;
      for (let r = 1.3 * s.core; r < 2800; r += PATCH_DX) {
        const a = (s.x + c * r - this.cx + PATCH_HALF) / PATCH_DX - 0.5;
        const b = (s.y + d * r - this.cy + PATCH_HALF) / PATCH_DX - 0.5;
        // Atlas (1953): rain blocks light by 0.365 R^0.63 a km, with R in mm an hour.
        const water = 1100 * read(this.q, a, b, 0.5);
        if (water > 1e-4) thick += (0.365 * Math.pow(21.6 * water, 0.63) * PATCH_DX) / 1000;
      }
      if (thick > HIDING) shut++;
    }
    return shut / WAYS;
  }
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function read(f: Float32Array, a: number, b: number, c: number): number {
  a = Math.min(PATCH_N - 1.001, Math.max(0, a));
  b = Math.min(PATCH_N - 1.001, Math.max(0, b));
  c = Math.min(PATCH_NZ - 1.001, Math.max(0, c));
  const i = a | 0;
  const j = b | 0;
  const k = c | 0;
  const x = a - i;
  const y = b - j;
  const z = c - k;
  const o = i + PATCH_N * (j + PATCH_N * k);
  const flat = (n: number): number =>
    (f[n] * (1 - x) + f[n + 1] * x) * (1 - y) + (f[n + PATCH_N] * (1 - x) + f[n + PATCH_N + 1] * x) * y;
  return flat(o) * (1 - z) + flat(o + LAYER) * z;
}

/** Cubic across, so that thin bands of rain stay thin, but never beyond the cells around. */
function readSharp(f: Float32Array, a: number, b: number, c: number): number {
  const i = a | 0;
  const j = b | 0;
  if (i < 1 || j < 1 || i > PATCH_N - 3 || j > PATCH_N - 3) return read(f, a, b, c);
  c = Math.min(PATCH_NZ - 1.001, Math.max(0, c));
  const k = c | 0;
  const x = a - i;
  const y = b - j;
  const z = c - k;
  const x0 = x * (-0.5 + x * (1 - 0.5 * x));
  const x1 = 1 + x * x * (-2.5 + 1.5 * x);
  const x2 = x * (0.5 + x * (2 - 1.5 * x));
  const x3 = x * x * (-0.5 + 0.5 * x);
  const y0 = y * (-0.5 + y * (1 - 0.5 * y));
  const y1 = 1 + y * y * (-2.5 + 1.5 * y);
  const y2 = y * (0.5 + y * (2 - 1.5 * y));
  const y3 = y * y * (-0.5 + 0.5 * y);
  let sum = 0;
  for (let l = 0; l < 2; l++) {
    const m = l ? z : 1 - z;
    if (m === 0) continue;
    const o = i + PATCH_N * (j + PATCH_N * (k + l));
    const n1 = o + PATCH_N;
    const lo = Math.min(f[o], f[o + 1], f[n1], f[n1 + 1]);
    const hi = Math.max(f[o], f[o + 1], f[n1], f[n1 + 1]);
    if (hi === 0) continue;
    const p = o - PATCH_N;
    const n2 = n1 + PATCH_N;
    const s =
      y0 * (x0 * f[p - 1] + x1 * f[p] + x2 * f[p + 1] + x3 * f[p + 2]) +
      y1 * (x0 * f[o - 1] + x1 * f[o] + x2 * f[o + 1] + x3 * f[o + 2]) +
      y2 * (x0 * f[n1 - 1] + x1 * f[n1] + x2 * f[n1 + 1] + x3 * f[n1 + 2]) +
      y3 * (x0 * f[n2 - 1] + x1 * f[n2] + x2 * f[n2 + 1] + x3 * f[n2 + 2]);
    sum += m * Math.min(hi, Math.max(lo, s));
  }
  return sum;
}

export class RainWrap {
  private patches: Patch[] = [];
  private grid: Grid3D | null = null;
  private fields: SimFields | null = null;
  private frame: MapFrame | null = null;
  private fresh = false;

  clear(): void {
    this.patches = [];
    this.grid = this.fields = this.frame = null;
  }

  /** The storm as it is now, used until the next look. */
  observe(grid: Grid3D, fields: SimFields, frame: MapFrame): void {
    this.grid = grid;
    this.fields = fields;
    this.frame = frame;
    this.fresh = true;
  }

  /** Carry the rain on to a storm time, around the strongest vortices, and note how much hides them. */
  advance(time: number, active: TornadoState[]): void {
    if (!this.grid || !this.fields || !this.frame) return;
    const list = [...active].sort((a, b) => b.wind - a.wind).slice(0, PATCH_SLOTS);
    this.patches = this.patches.filter((p) => list.some((s) => s.id === p.id));
    for (const s of list) {
      let p = this.patches.find((o) => o.id === s.id);
      const far = p && Math.hypot(s.x - p.cx, s.y - p.cy) > PATCH_HALF;
      if (!p || far || time - p.time > GAP || time < p.time) {
        this.patches = this.patches.filter((o) => o !== p);
        p = new Patch(s.id, s.x, s.y, time - Math.min(CATCH_UP, Math.max(0, time)));
        p.look(this.grid, this.fields, this.frame, s);
        p.fill();
        this.patches.push(p);
      } else if (this.fresh) p.look(this.grid, this.fields, this.frame, s);
      // Whole steps only: many small ones would smear the rain.
      while (time - p.time >= STEP) {
        const h = STEP;
        p.time += h;
        const ago = time - p.time;
        p.step(
          { ...s, x: s.x - s.u * ago, y: s.y - s.v * ago, topX: s.topX - s.u * ago, topY: s.topY - s.v * ago },
          h,
        );
      }
      p.late = { x: s.u * (time - p.time), y: s.v * (time - p.time) };
      s.rain = p.hidden(s);
    }
    this.fresh = false;
  }

  /** Rain water of a patch (kg/kg), for tests. */
  rainOf(id: number): Float32Array | null {
    return this.patches.find((p) => p.id === id)?.q ?? null;
  }

  pack(): RainPatches | null {
    if (!this.patches.length) return null;
    const one = CELLS;
    const rain = new Uint8Array(one * PATCH_SLOTS);
    this.patches.forEach((p, n) => {
      for (let j = 0; j < PATCH_N; j++) {
        for (let k = 0; k < PATCH_NZ; k++) {
          const to = n * one + PATCH_N * (k + PATCH_NZ * (PATCH_N - 1 - j));
          const o = PATCH_N * (j + PATCH_N * k);
          for (let i = 0; i < PATCH_N; i++) rain[to + i] = rainByte(p.q[o + i]);
        }
      }
    });
    return { at: this.patches.map((p) => ({ id: p.id, x: p.cx + p.late.x, y: p.cy + p.late.y })), rain };
  }
}
