/**
 * What the synoptic model does to the storm simulation.
 *
 * The synoptic model (src/synoptic) runs in its own worker and sends the air over
 * the area at regular storm times, on a small lattice of columns. Only the change
 * since the start is used, so a run keeps the sounding it was given:
 *
 * - the air blowing in through each edge changes with it (boundarySoundings.ts);
 * - the reference air and the balanced wind follow, so the pressure pattern of
 *   the synoptic model steers the wind (BalancedEnvironment, uBal, vBal);
 * - clouds and rain of the synoptic model drift in with that air;
 * - on maps smaller than a cell of the synoptic model, the air already inside
 *   warms, cools, moistens and dries with its surroundings, each part of the map
 *   by its own amount, and the cloud that forms there appears.
 */
import type { Grid3D } from "./Grid3D";
import { exnerFromP, qsat } from "./thermo";
import { ensureBalancedWind, type SimFields } from "./InitFromSounding";

/** The air over the area at one moment: nine fields of nz × n × n values, south-west corner first. */
export interface LargeScaleFrame {
  /** Storm time, s. */
  time: number;
  n: number;
  nz: number;
  data: Float32Array;
}

const THETA = 0;
const QV = 1;
const U = 2;
const V = 3;
const UG = 4;
const VG = 5;
/** Cloud, falling rain and snow, and the cloud that has formed so far at each place. */
const CLOUD = 6;
const FALL = 7;
const MADE = 8;
export const FIELDS = 9;
/** Columns along each side of the area. */
export const LATTICE = 5;
/** Temperatures between which cloud turns from water to ice, and rain to snow, K. */
const ICE = [236, 266] as const;
const SNOW = [271, 275] as const;

/** Storm time between two looks at the synoptic model, s. */
const EVERY = 300;
/** Storm time in which the model's change fades once it is switched off, s. */
const FADE = 3600;
/** Maps up to the first width follow the model inside as well; from the second on only through their edges, m. */
const INSIDE = [300e3, 800e3] as const;

let running = false;
let frames: LargeScaleFrame[] = [];
let base: Float32Array | null = null;
/** Change carried over from before the last switch, and when it began to fade. */
let left: Float32Array | null = null;
let leftFrom = 0;
/** Change since the start, laid out like a frame. */
let change: Float32Array | null = null;
let side = 0;
let levels = 0;
let version = 0;
let lookedAt = -Infinity;

/** Goes up whenever the change has moved on. */
export const largeScaleVersion = (): number => version;

export function clearLargeScale(): void {
  running = false;
  frames = [];
  base = left = change = null;
  lookedAt = -Infinity;
  version++;
}

/**
 * Start following the model.
 * `whole`: the run starts now with the sounding from the middle of the area, so
 * the differences across the area belong to the start. Otherwise the air is
 * taken as it is, and only what happens from now on counts.
 */
export function startLargeScale(first: LargeScaleFrame, whole: boolean): void {
  const { n, nz, data } = first;
  if (n !== LATTICE || data.length !== FIELDS * nz * n * n) throw new Error("The air of the synoptic model has another shape.");
  if (change && !whole && side === n && levels === nz) {
    left = change.slice();
    leftFrom = first.time;
  } else {
    left = null;
  }
  base = data.slice();
  if (whole) {
    const mid = (n * n - 1) / 2;
    for (let s = 0; s < FIELDS * nz; s++) base.fill(data[s * n * n + mid], s * n * n, (s + 1) * n * n);
  }
  // Clouds count as they are, not as a change.
  base.fill(0, CLOUD * nz * n * n, MADE * nz * n * n);
  left?.fill(0, CLOUD * nz * n * n);
  if (whole) base.set(data.subarray(MADE * nz * n * n), MADE * nz * n * n);
  frames = [first];
  side = n;
  levels = nz;
  running = true;
  change = new Float32Array(data.length);
  lookedAt = -Infinity;
  lookAt(first.time);
}

export function addLargeScaleFrame(frame: LargeScaleFrame): void {
  if (!running || frame.n !== side || frame.nz !== levels) return;
  const last = frames[frames.length - 1];
  if (frame.time > last.time) frames.push(frame);
}

/** Stop following. The change fades, so the wind at the edges does not jump. */
export function stopLargeScale(time: number): void {
  if (!running) return;
  running = false;
  left = change!.slice();
  leftFrom = time;
  frames = [];
  lookedAt = -Infinity;
}

/** Move on to a storm time. Solvers call this every step; most calls do nothing. */
export function updateLargeScale(time: number): void {
  // Steps add up to a hair less than five minutes now and then.
  if (!change || time - lookedAt < EVERY - 1e-3) return;
  lookAt(time);
}

function lookAt(time: number): void {
  lookedAt = time;
  const out = change!;
  const keep = left ? 1 - Math.min(1, Math.max(0, (time - leftFrom) / FADE)) : 0;
  if (keep > 0) for (let i = 0; i < out.length; i++) out[i] = left![i] * keep;
  else {
    out.fill(0);
    left = null;
  }
  if (running) {
    while (frames.length > 2 && frames[1].time <= time) frames.shift();
    const a = frames[0];
    const b = frames[1] ?? a;
    const w = b === a ? 0 : Math.min(1, Math.max(0, (time - a.time) / (b.time - a.time)));
    for (let i = 0; i < out.length; i++) out[i] += a.data[i] * (1 - w) + b.data[i] * w - base![i];
  }
  version++;
  // Switched off and faded: solvers bring their air back once more, then all is as without a model.
  if (!running && keep === 0) lookedAt = Infinity;
}

/** Change of one field at a place on the map (0–1 from west and south) and a level. */
function changeAt(field: number, xn: number, yn: number, k: number): number {
  const c = change!;
  const n = side;
  const x = Math.min(1, Math.max(0, xn)) * (n - 1);
  const y = Math.min(1, Math.max(0, yn)) * (n - 1);
  const i = Math.min(n - 2, Math.floor(x));
  const j = Math.min(n - 2, Math.floor(y));
  const fx = x - i;
  const fy = y - j;
  const at = (field * levels + k) * n * n + j * n + i;
  return (c[at] * (1 - fx) + c[at + 1] * fx) * (1 - fy) + (c[at + n] * (1 - fx) + c[at + n + 1] * fx) * fy;
}

/** Whether the model has anything to add on a map with this many levels. */
export function hasLargeScale(nz: number): boolean {
  return change !== null && levels === nz;
}

/** Change of the air blowing in at one place, with the cloud and the rain in it. */
export function largeScaleAir(xn: number, yn: number, k: number): {
  theta: number; qv: number; u: number; v: number; cloud: number; fall: number;
} {
  return {
    cloud: Math.max(0, changeAt(CLOUD, xn, yn, k)),
    fall: Math.max(0, changeAt(FALL, xn, yn, k)),
    theta: changeAt(THETA, xn, yn, k),
    qv: changeAt(QV, xn, yn, k),
    u: changeAt(U, xn, yn, k),
    v: changeAt(V, xn, yn, k),
  };
}

const between = ([lo, hi]: readonly [number, number], t: number) => Math.min(1, Math.max(0, (hi - t) / (hi - lo)));

/** Water and ice in cloud, rain and snow in what falls, at temperature T (K). */
export const iceShare = (T: number): number => between(ICE, T);
export const snowShare = (T: number): number => between(SNOW, T);

/**
 * How well air of this relative humidity can hold the cloud of the model. A run may have been
 * given a far drier sounding than the model has, and no cloud drifts into that.
 */
export function cloudFits(rh: number): number {
  return Math.min(1, Math.max(0, (rh - 0.72) / 0.14));
}

/** Mean change over the map, for one field and level. */
function meanChange(field: number, k: number): number {
  const n = side;
  const at = (field * levels + k) * n * n;
  let sum = 0;
  let weight = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const w = (i === 0 || i === n - 1 ? 0.5 : 1) * (j === 0 || j === n - 1 ? 0.5 : 1);
      sum += w * change![at + i + j * n];
      weight += w;
    }
  }
  return sum / weight;
}

/** Adds what differs across the map to the balanced air; its mean is in the base air already. */
export function addLargeScaleContrast(g: Grid3D, theta: Float32Array, qv: Float32Array): void {
  if (!hasLargeScale(g.nz)) return;
  const { nx, ny, nz } = g;
  for (let k = 0; k < nz; k++) {
    const mT = meanChange(THETA, k);
    const mQ = meanChange(QV, k);
    for (let j = 0; j < ny; j++) {
      const yn = j / Math.max(1, ny - 1);
      for (let i = 0; i < nx; i++) {
        const xn = i / Math.max(1, nx - 1);
        const id = g.idx(i, j, k);
        theta[id] += changeAt(THETA, xn, yn, k) - mT;
        qv[id] = Math.max(0, qv[id] + changeAt(QV, xn, yn, k) - mQ);
      }
    }
  }
}

/** Keeps the fields of one solver in step with the model. */
export class LargeScaleFollower {
  private seen = 0;
  /** Mean change already in the base air: θ, qv, u, v for each level. */
  private inBase: Float32Array | null = null;
  /** Change already in the balanced wind. */
  private inWind: Float32Array | null = null;
  /** The change of θ, qv and made cloud that the air inside has already. */
  private inAir: Float32Array | null = null;
  /** For the air inside since the last call: θ, qv, cloud water, cloud ice at each column of the lattice. */
  inside: Float32Array = new Float32Array(0);

  /** The fields were made new: whatever was added before is gone. */
  restart(): void {
    this.seen = -1;
    this.inBase = this.inWind = this.inAir = null;
  }

  /** Put the differences across the area into fields that have just been set from the sounding. */
  begin(g: Grid3D, f: SimFields): void {
    this.restart();
    if (!hasLargeScale(g.nz)) return;
    const { nx, ny, nz } = g;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j <= ny; j++) {
        const yc = Math.min(1, j / Math.max(1, ny - 1));
        for (let i = 0; i <= nx; i++) {
          const xc = Math.min(1, i / Math.max(1, nx - 1));
          if (i < nx && j < ny) {
            const id = g.idx(i, j, k);
            f.theta[id] += changeAt(THETA, xc, yc, k);
            f.qv[id] = Math.max(0, f.qv[id] + changeAt(QV, xc, yc, k));
            // The clouds that are over the area at the start.
            const cloud = changeAt(CLOUD, xc, yc, k);
            if (cloud > 1e-7) {
              const T = f.theta[id] * exnerFromP(f.p0[k]);
              const qs = qsat(T, f.p0[k]);
              const fits = cloudFits(f.qv[id] / qs) * Math.min(1, cloud / 5e-5);
              const ice = iceShare(T);
              f.qv[id] += fits * Math.max(0, qs - f.qv[id]);
              f.qc[id] += fits * cloud * (1 - ice);
              f.qi[id] += fits * cloud * ice;
            }
          }
          if (j < ny) f.u[g.uIdx(i, j, k)] += changeAt(U, i / nx, yc, k);
          if (i < nx) f.v[g.vIdx(i, j, k)] += changeAt(V, xc, j / ny, k);
        }
      }
    }
    this.follow(g, f);
  }

  /** Bring base air and balanced wind up to date. True when anything changed. */
  follow(g: Grid3D, f: SimFields): boolean {
    const { nx, ny, nz } = g;
    if (this.seen === version) return false;
    this.seen = version;
    const size = side * side * nz;
    if (!hasLargeScale(nz) || g.wrap) return false;
    ensureBalancedWind(f);
    const old = this.inBase ?? new Float32Array(4 * nz);
    const now = new Float32Array(4 * nz);
    const width = Math.max(g.xExtent, g.yExtent);
    const share = Math.min(1, Math.max(0, (INSIDE[1] - width) / (INSIDE[1] - INSIDE[0])));
    for (let k = 0; k < nz; k++) {
      for (let s = 0; s < 4; s++) now[4 * k + s] = meanChange(s, k);
      const dT = now[4 * k] - old[4 * k];
      const dQ = now[4 * k + 1] - old[4 * k + 1];
      f.theta0[k] += dT;
      f.qv0[k] = Math.max(1e-7, f.qv0[k] + dQ);
      f.u0[k] += now[4 * k + 2] - old[4 * k + 2];
      f.v0[k] += now[4 * k + 3] - old[4 * k + 3];
    }
    this.inBase = now;
    // Each part of the map follows its own surroundings, so a front crosses it instead of
    // reaching all of it at once.
    const n2 = side * side;
    const air = new Float32Array(3 * size);
    air.set(change!.subarray(0, 2 * size));
    air.set(change!.subarray(MADE * size, (MADE + 1) * size), 2 * size);
    const had = this.inAir ?? new Float32Array(3 * size);
    this.inside = new Float32Array(4 * size);
    for (let k = 0; k < nz; k++) {
      const ice = iceShare(f.theta0[k] * exnerFromP(f.p0[k]));
      for (let c = 0; c < n2; c++) {
        const o = c + n2 * k;
        // Cloud that dries up again does so by itself in the storm simulation.
        const made = share * Math.max(0, air[o + 2 * size] - had[o + 2 * size]);
        this.inside[4 * o] = share * (air[o] - had[o]);
        this.inside[4 * o + 1] = share * (air[o + size] - had[o + size]);
        this.inside[4 * o + 2] = made * (1 - ice);
        this.inside[4 * o + 3] = made * ice;
      }
    }
    this.inAir = air;
    const wind = change!.slice(UG * size, (VG + 1) * size);
    const was = this.inWind ?? new Float32Array(wind.length);
    const step = wind.map((x, i) => x - was[i]);
    const read = (at: number, x: number, y: number) => {
      const i = Math.min(side - 2, Math.floor(x));
      const j = Math.min(side - 2, Math.floor(y));
      const o = at + j * side + i;
      const fx = x - i;
      const fy = y - j;
      return (step[o] * (1 - fx) + step[o + 1] * fx) * (1 - fy) + (step[o + side] * (1 - fx) + step[o + side + 1] * fx) * fy;
    };
    const toX = (i: number, n: number) => Math.min(1, i / Math.max(1, n)) * (side - 1);
    for (let k = 0; k < nz; k++) {
      const at = k * side * side;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i <= nx; i++) f.uBal![g.uIdx(i, j, k)] += read(at, toX(i, nx), toX(j, ny - 1));
      }
      for (let j = 0; j <= ny; j++) {
        for (let i = 0; i < nx; i++) f.vBal![g.vIdx(i, j, k)] += read(size + at, toX(i, nx - 1), toX(j, ny));
      }
    }
    this.inWind = wind;
    return true;
  }

  /** The same for the air inside, on fields held in memory. */
  warmInside(g: Grid3D, f: SimFields): void {
    const { nx, ny, nz } = g;
    const n = LATTICE;
    const a = this.inside;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        const y = (j / Math.max(1, ny - 1)) * (n - 1);
        const b = Math.min(n - 2, Math.floor(y));
        const fy = y - b;
        for (let i = 0; i < nx; i++) {
          const x = (i / Math.max(1, nx - 1)) * (n - 1);
          const e = Math.min(n - 2, Math.floor(x));
          const fx = x - e;
          const o = 4 * (e + n * (b + n * k));
          const w0 = (1 - fx) * (1 - fy);
          const w1 = fx * (1 - fy);
          const w2 = (1 - fx) * fy;
          const w3 = fx * fy;
          const p = o + 4 * n;
          const id = i + nx * (j + ny * k);
          f.theta[id] += a[o] * w0 + a[o + 4] * w1 + a[p] * w2 + a[p + 4] * w3;
          f.qv[id] = Math.max(0, f.qv[id] + a[o + 1] * w0 + a[o + 5] * w1 + a[p + 1] * w2 + a[p + 5] * w3);
          f.qc[id] += a[o + 2] * w0 + a[o + 6] * w1 + a[p + 2] * w2 + a[p + 6] * w3;
          f.qi[id] += a[o + 3] * w0 + a[o + 7] * w1 + a[p + 3] * w2 + a[p + 7] * w3;
        }
      }
    }
  }
}

/** The same on the graphics card. `rise` holds `inside`: θ, qv, cloud water and ice at each column. */
export const warmInsideWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> theta: array<f32>;
@group(1) @binding(1) var<storage, read_write> qv: array<f32>;
@group(1) @binding(2) var<storage, read> rise: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read_write> qc: array<f32>;
@group(1) @binding(4) var<storage, read_write> qi: array<f32>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny || k >= i32(par.nz)) { return; }
  let n = ${LATTICE};
  let x = f32(i) / f32(max(1, nx - 1)) * f32(n - 1);
  let y = f32(j) / f32(max(1, ny - 1)) * f32(n - 1);
  let a = min(n - 2, i32(floor(x)));
  let b = min(n - 2, i32(floor(y)));
  let o = a + n * (b + n * k);
  let add = mix(mix(rise[o], rise[o + 1], x - f32(a)), mix(rise[o + n], rise[o + n + 1], x - f32(a)), y - f32(b));
  let at = i + nx * (j + ny * k);
  theta[at] = theta[at] + add.x;
  qv[at] = max(0.0, qv[at] + add.y);
  qc[at] = qc[at] + add.z;
  qi[at] = qi[at] + add.w;
}
`;
