/**
 * The heights of the layers of a grid.
 *
 * Normally every layer is equally thick. With multi resolution the lowest layers are thin and they
 * thicken with height, so the air near the ground is drawn in fine detail and the calm air near the top costs
 * little. Everything that turns a layer number into a height, or back, asks here.
 */

/** How the layers are shared out. Plain numbers, so it can go to a worker or into a save. */
export interface LayerPlan {
  /** Thickness of the lowest layer (m). */
  surfaceM: number;
  /** Layers stay that thin up to this height (m). */
  fineM: number;
  /** How the thickening is spread: 1 is steady, higher keeps the middle finer and the top coarser. */
  shape: number;
  /** No layer gets thicker than this (m), as far as the number of layers allows. */
  maxM: number;
  /** Passes of the pressure solver before and after its coarse grid. */
  rounds: number;
}

export class Levels {
  readonly nz: number;
  readonly zTop: number;
  /** Thickness of a layer when all are the same, and the mean thickness when they are not. */
  readonly dz: number;
  /** All layers are equally thick. */
  readonly even: boolean;
  /** Height of the middle of each layer. */
  readonly zc: Float64Array;
  /** Height of the bottom of each layer, and of the top of the last. */
  readonly zf: Float64Array;
  /** Thickness of each layer. */
  readonly h: Float64Array;
  /** Distance between the layer middles on either side of each bottom or top. */
  readonly hw: Float64Array;
  /** The thinnest layer. */
  readonly hMin: number;
  readonly plan: LayerPlan | null;
  /** Same text, same layers. */
  readonly key: string;

  constructor(nz: number, zTop: number, plan?: LayerPlan | null) {
    this.nz = nz;
    this.zTop = zTop;
    this.dz = zTop / nz;
    const thick = plan ? thicknesses(nz, zTop, plan) : null;
    this.even = !thick;
    this.plan = thick ? { ...plan! } : null;
    this.zc = new Float64Array(nz);
    this.zf = new Float64Array(nz + 1);
    this.h = new Float64Array(nz);
    this.hw = new Float64Array(nz + 1);
    if (!thick) {
      for (let k = 0; k < nz; k++) {
        this.zc[k] = (k + 0.5) * this.dz;
        this.zf[k] = k * this.dz;
      }
      this.zf[nz] = nz * this.dz;
      this.h.fill(this.dz);
      this.hw.fill(this.dz);
    } else {
      for (let k = 0; k < nz; k++) {
        this.h[k] = thick[k];
        this.zf[k + 1] = this.zf[k] + thick[k];
      }
      this.zf[nz] = zTop;
      for (let k = 0; k < nz; k++) this.zc[k] = 0.5 * (this.zf[k] + this.zf[k + 1]);
      this.hw[0] = this.h[0];
      this.hw[nz] = this.h[nz - 1];
      for (let k = 1; k < nz; k++) this.hw[k] = this.zc[k] - this.zc[k - 1];
    }
    let least = Infinity;
    for (const h of this.h) least = Math.min(least, h);
    this.hMin = least;
    this.key = this.even
      ? `${nz}/${this.dz}`
      : `${nz}/${zTop}/${plan!.surfaceM}/${plan!.fineM}/${plan!.shape}/${plan!.maxM}`;
  }

  /** Number of a layer whose middle is at height z, with a fraction in between. Runs on past the ends. */
  levelOf(z: number): number {
    return this.even ? z / this.dz - 0.5 : seek(this.zc, z);
  }

  /** The same for layer bottoms: 0 is the ground, nz the top. */
  faceOf(z: number): number {
    return this.even ? z / this.dz : seek(this.zf, z);
  }

  /** How many layers it takes, from the bottom of layer k0, to climb this many metres. With a fraction. */
  span(k0: number, metres: number): number {
    return this.even ? metres / this.dz : seek(this.zf, this.zf[k0] + metres) - k0;
  }

  /** The same from the middle of layer k0 to another middle. */
  climb(k0: number, metres: number): number {
    return this.even ? metres / this.dz : seek(this.zc, this.zc[k0] + metres) - k0;
  }

  /** The layer that lies at this share of the height of the grid. */
  rung(share: number): number {
    return this.even ? Math.floor(this.nz * share) : Math.floor(seek(this.zf, share * this.zTop));
  }

  /** How far layer k lies into the calming layer under the lid, 0 to 1. Below 0 outside it. */
  underLid(k: number): number {
    const from = this.rung(0.75);
    if (k < from) return -1;
    if (this.even) return (k - from) / Math.max(1, this.nz - 1 - from);
    return (this.zc[k] - this.zc[from]) / Math.max(1, this.zc[this.nz - 1] - this.zc[from]);
  }

  /** Height of the middle of a layer number that may have a fraction. */
  heightAt(level: number): number {
    if (this.even) return (level + 0.5) * this.dz;
    const { zc, nz } = this;
    if (level <= 0) return zc[0] + level * (zc[1] - zc[0]);
    if (level >= nz - 1) return zc[nz - 1] + (level - nz + 1) * (zc[nz - 1] - zc[nz - 2]);
    const k = Math.floor(level);
    return zc[k] + (level - k) * (zc[k + 1] - zc[k]);
  }

  /** Height of a layer bottom number that may have a fraction. */
  faceHeight(face: number): number {
    if (this.even) return face * this.dz;
    const { zf, nz } = this;
    if (face <= 0) return face * this.h[0];
    if (face >= nz) return zf[nz] + (face - nz) * this.h[nz - 1];
    const k = Math.floor(face);
    return zf[k] + (face - k) * this.h[k];
  }
}

function seek(at: Float64Array, z: number): number {
  const n = at.length;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (at[mid] <= z) lo = mid;
    else hi = mid;
  }
  return lo + (z - at[lo]) / (at[lo + 1] - at[lo]);
}

/** Passes of the pressure solver on either side of its coarse grid. Equal layers always take 8. */
export function pressureRounds(plan: LayerPlan | null): number {
  const n = Math.round(plan?.rounds ?? 8);
  return Math.min(24, Math.max(3, Number.isFinite(n) ? n : 8));
}

/** How many of the layers may be spent on the fine zone. */
const FINE_SHARE = 0.6;

/** Thickness of every layer, or null when the plan asks for nothing finer than equal layers. */
function thicknesses(nz: number, zTop: number, plan: LayerPlan): Float64Array | null {
  const mean = zTop / nz;
  const shape = Math.max(0.5, Math.min(4, plan.shape));
  const fine = Math.max(0, plan.fineM);
  // A fine zone that would eat up the layers gets thicker ones instead.
  const h0 = Math.max(5, plan.surfaceM, fine / (FINE_SHARE * nz));
  if (!(h0 < 0.95 * mean)) return null;
  const flat = Math.max(1, Math.min(nz - 2, Math.round(fine / h0)));
  const cap = Math.max(plan.maxM, h0);
  const fill = (grow: number, most: number) => {
    const out = new Float64Array(nz);
    let sum = 0;
    for (let k = 0; k < nz; k++) {
      const s = k < flat ? 0 : (k - flat + 1) / (nz - flat);
      out[k] = Math.min(most, h0 * (1 + grow * s ** shape));
      sum += out[k];
    }
    return { out, sum };
  };
  // Too few layers to reach the top at the limit asked for: the limit gives way.
  const most = h0 * flat + cap * (nz - flat) > zTop * 1.02 ? cap : Infinity;
  let lo = 0;
  let hi = 1;
  while (fill(hi, most).sum < zTop && hi < 1e7) hi *= 2;
  for (let n = 0; n < 60; n++) {
    const mid = 0.5 * (lo + hi);
    if (fill(mid, most).sum < zTop) lo = mid;
    else hi = mid;
  }
  const { out, sum } = fill(hi, most);
  for (let k = 0; k < nz; k++) out[k] *= zTop / sum;
  return out;
}

/** What the pressure solvers need to solve a whole column at once, per layer. */
export interface PressureColumn {
  /** Tie to the neighbours along x and y. */
  ax: Float64Array;
  ay: Float64Array;
  /** Tie to the layers above and below, 0 at the lids. */
  above: Float64Array;
  below: Float64Array;
  /** Worked out once for the way up (inv) and back down (up) through a column. */
  inv: Float64Array;
  up: Float64Array;
}

export function pressureColumn(
  lv: Levels, rho0: ArrayLike<number>, rho0w: ArrayLike<number>, dx: number, dy: number,
): PressureColumn {
  const { nz, h, hw } = lv;
  const make = (fn: (k: number) => number) => Float64Array.from({ length: nz }, (_, k) => fn(k));
  const c = {
    ax: make((k) => rho0[k] / (dx * dx)),
    ay: make((k) => rho0[k] / (dy * dy)),
    above: make((k) => (k < nz - 1 ? rho0w[k + 1] / (h[k] * hw[k + 1]) : 0)),
    below: make((k) => (k > 0 ? rho0w[k] / (h[k] * hw[k]) : 0)),
    inv: new Float64Array(nz),
    up: new Float64Array(nz),
  };
  for (let k = 0; k < nz; k++) {
    const diag = 2 * c.ax[k] + 2 * c.ay[k] + c.above[k] + c.below[k];
    c.inv[k] = 1 / (diag - (k > 0 ? c.below[k] * c.up[k - 1] : 0));
    c.up[k] = c.above[k] * c.inv[k];
  }
  return c;
}

/**
 * The plan on hilly ground: the fine layers reach up over the hills, or the slopes would stand in coarse ones.
 */
export function planOverLand(plan: LayerPlan | null | undefined, highest: number): LayerPlan | null {
  if (!plan) return null;
  return highest > 1 ? { ...plan, fineM: plan.fineM + highest } : plan;
}
