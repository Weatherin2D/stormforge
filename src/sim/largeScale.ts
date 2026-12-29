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
 * - on maps smaller than a cell of the synoptic model, the air already inside
 *   warms, cools, moistens and dries with its surroundings.
 */
import type { Grid3D } from "./Grid3D";
import { ensureBalancedWind, type SimFields } from "./InitFromSounding";

/** The air over the area at one moment: six fields of nz × n × n values, south-west corner first. */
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
const FIELDS = 6;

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
  if (!change || time - lookedAt < EVERY) return;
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

/** Change of the air blowing in at one place. */
export function largeScaleAir(xn: number, yn: number, k: number): { theta: number; qv: number; u: number; v: number } {
  return {
    theta: changeAt(THETA, xn, yn, k),
    qv: changeAt(QV, xn, yn, k),
    u: changeAt(U, xn, yn, k),
    v: changeAt(V, xn, yn, k),
  };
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
  /** Heat and vapour for the air inside since the last call: θ, qv, 0, 0 for each level. */
  inside: Float32Array = new Float32Array(0);

  /** The fields were made new: whatever was added before is gone. */
  restart(): void {
    this.seen = -1;
    this.inBase = this.inWind = null;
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
    this.inside = new Float32Array(4 * nz);
    for (let k = 0; k < nz; k++) {
      for (let s = 0; s < 4; s++) now[4 * k + s] = meanChange(s, k);
      const dT = now[4 * k] - old[4 * k];
      const dQ = now[4 * k + 1] - old[4 * k + 1];
      f.theta0[k] += dT;
      f.qv0[k] = Math.max(1e-7, f.qv0[k] + dQ);
      f.u0[k] += now[4 * k + 2] - old[4 * k + 2];
      f.v0[k] += now[4 * k + 3] - old[4 * k + 3];
      this.inside[4 * k] = dT * share;
      this.inside[4 * k + 1] = dQ * share;
    }
    this.inBase = now;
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
    const nxy = g.nx * g.ny;
    for (let k = 0; k < g.nz; k++) {
      const dT = this.inside[4 * k];
      const dQ = this.inside[4 * k + 1];
      if (dT === 0 && dQ === 0) continue;
      for (let id = k * nxy; id < (k + 1) * nxy; id++) {
        f.theta[id] += dT;
        f.qv[id] = Math.max(0, f.qv[id] + dQ);
      }
    }
  }
}

/** Adds the values of `rise` (θ, qv for each level) to all air of that level. */
export const warmInsideWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read_write> theta: array<f32>;
@group(1) @binding(1) var<storage, read_write> qv: array<f32>;
@group(1) @binding(2) var<storage, read> rise: array<vec4<f32>>;

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let k = i32(id.z);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  if (i >= nx || j >= ny || k >= i32(par.nz)) { return; }
  let at = i + nx * (j + ny * k);
  theta[at] = theta[at] + rise[k].x;
  qv[at] = max(0.0, qv[at] + rise[k].y);
}
`;
