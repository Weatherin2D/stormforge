/** Trees, shrubs and grass: which grow in which climate, where they stand, and the shapes they are drawn with. */
import * as THREE from "three";
import { latticeHash } from "../../sim/landShapes";
import { grainAt } from "./grain";
import type { TreeSort } from "../../sim/damage";

export const TREE_KINDS = ["conifer", "broadleaf", "jungle", "palm", "acacia", "shrub"] as const;
export type TreeKind = TreeSort;

/** What growBlock asks of the land: LandMap, or Farmland where none is painted. */
export interface Growth {
  /** Size of the smallest detail in its heights, m. */
  readonly texel: number;
  inside(x: number, z: number): boolean;
  shoreAt(x: number, z: number): number;
  warmthAt(x: number, z: number): number;
  greenAt(x: number, z: number): number;
  woodAt(x: number, z: number): number;
  heightAt(x: number, z: number): number;
  /** Built on: nothing grows wild here. */
  taken?(x: number, z: number): boolean;
  /** Trees people planted in a square with this corner and side, m; `seed` is 0 to 1. */
  planted?(x: number, z: number, side: number): { x: number; z: number; h: number; seed: number }[];
}

/** Smallest and tallest of each kind, m. */
const HEIGHTS: Record<TreeKind, [number, number]> = {
  conifer: [11, 25],
  broadleaf: [8, 17],
  jungle: [16, 31],
  palm: [8, 15],
  acacia: [4.5, 9],
  shrub: [0.7, 2.1],
};

const ease = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The tree that grows where it is this warm (deg C) and this green (0 to 1); r is a random number, 0 to 1. */
export function treeFor(warm: number, green: number, r: number): TreeKind {
  // Conifers take over as it gets colder, with mixed woods in between.
  if (r < 1 - ease(5, 15, warm)) return "conifer";
  if (warm > 19 && green < 0.5) return "acacia";
  if (warm > 21 && green >= 0.5) return r > 0.82 ? "palm" : "jungle";
  return "broadleaf";
}

/** Side of a block of trees, m. */
export const BLOCK = 128;
const PER_SIDE = 17;

/** Trees of one block, 8 numbers each: x, y (over the lowest ground), z, height, turn, tint, sway phase, 0. In random order. */
export type BlockTrees = Partial<Record<TreeKind, Float32Array>>;

export function growBlock(land: Growth, bx: number, bz: number): BlockTrees {
  const lists: Partial<Record<TreeKind, number[]>> = {};
  const step = BLOCK / PER_SIDE;
  for (let q = 0; q < PER_SIDE * PER_SIDE; q++) {
    // Visit the places in a scattered order, so any first part of the list is spread over the block.
    const s = (q * 131) % (PER_SIDE * PER_SIDE);
    const ci = bx * PER_SIDE + (s % PER_SIDE);
    const cj = bz * PER_SIDE + Math.floor(s / PER_SIDE);
    const rnd = (k: number) => latticeHash(ci, cj, 900 + k);
    const x = (ci + 0.1 + 0.8 * rnd(0)) * step;
    const z = (cj + 0.1 + 0.8 * rnd(1)) * step;
    if (!land.inside(x, z) || land.shoreAt(x, z) > -42) continue;
    if (land.taken?.(x, z)) continue;
    const warm = land.warmthAt(x, z);
    const green = land.greenAt(x, z);
    const wood = land.woodAt(x, z);
    // Lone trees in the open: more of them on the savanna, hardly any in desert or tundra.
    const lone = 0.018 * ease(0.15, 0.4, green) * (1 + 3 * ease(19, 25, warm) * (1 - ease(0.45, 0.6, green))) * ease(3, 9, warm);
    const pick = rnd(2);
    let kind: TreeKind;
    if (pick < Math.max(wood * 0.93, lone)) kind = treeFor(warm, green, rnd(3));
    else if (pick > 1 - 0.09 * ease(0.03, 0.15, green) * ease(-2, 4, warm) * (0.3 + 1.4 * grainAt(x / 410, z / 410, 1))) kind = "shrub";
    else continue;
    const y = land.heightAt(x, z);
    const e = Math.max(12, land.texel * 0.5);
    const slope = Math.hypot(land.heightAt(x + e, z) - y, land.heightAt(x, z + e) - y) / e;
    if (slope > 0.85) continue;
    const [lo, hi] = HEIGHTS[kind];
    const r = rnd(4);
    // Trees at the edge of what they can bear stay small.
    const stunt = kind === "shrub" ? 1 : 0.55 + 0.45 * ease(0, 6, warm);
    (lists[kind] ??= []).push(x, y, z, (lo + (hi - lo) * r) * stunt, rnd(5) * Math.PI * 2, rnd(6), rnd(7) * 6.28, 0);
  }
  for (const t of land.planted?.(bx * BLOCK, bz * BLOCK, BLOCK) ?? []) {
    let kind = treeFor(land.warmthAt(t.x, t.z), 0.45 + 0.3 * t.seed, (t.seed * 7.31) % 1);
    if (kind === "acacia" || kind === "jungle") kind = "broadleaf";
    (lists[kind] ??= []).push(t.x, land.heightAt(t.x, t.z), t.z, t.h, t.seed * 61, (t.seed * 13.7) % 1, t.seed * 6.28, 0);
  }
  const out: BlockTrees = {};
  for (const k of TREE_KINDS) if (lists[k]) out[k] = Float32Array.from(lists[k]!);
  return out;
}

/** Cells of the leaf picture, four across and two down. */
const CELL = { leaves: 0, needles: 1, frond: 2, fine: 3, grass: 4, daisy: 5, spike: 6, solid: 7 } as const;
export const GRASS_CELLS = CELL;

type V3 = [number, number, number];

/**
 * What a corner belongs to, for the damage in treeVertex. 0: trunk; 0 to 1: a leaf card or lump, by when it is torn off;
 * -1 to 0: a branch, by when it breaks; -2 to -1: a bare twig, seen once the leaves are gone; PLATE: the roots of a fallen
 * tree; POLE: the trunk of a far conifer, seen once its branches are gone.
 */
const PLATE = 5;
const POLE = 6;

class Shape {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly uv: number[] = [];
  private readonly col: number[] = [];
  part = 0;
  /** x: how much it flutters; y: light that reaches it inside the crown; z: the part it belongs to. */
  private readonly flex: number[] = [];
  private readonly index: number[] = [];

  private vertex(p: V3, n: V3, u: number, v: number, cell: number, c: V3, flutter: number, open: number): number {
    this.pos.push(...p);
    const l = Math.hypot(...n) || 1;
    this.nor.push(n[0] / l, n[1] / l, n[2] / l);
    this.uv.push(((cell % 4) + 0.02 + 0.96 * u) / 4, (1 - Math.floor(cell / 4) + 0.02 + 0.96 * v) / 2);
    this.col.push(...c);
    this.flex.push(flutter, open, this.part);
    return this.pos.length / 3 - 1;
  }

  /** A leaf card: from `a`, along `along`, `side` wide to both sides. */
  card(a: V3, along: V3, side: V3, n: V3, cell: number, c: V3, open: number): void {
    const at = (s: number, t: number): V3 => [a[0] + along[0] * t + side[0] * s, a[1] + along[1] * t + side[1] * s, a[2] + along[2] * t + side[2] * s];
    const q = [
      this.vertex(at(-1, 0), n, 0, 0, cell, c, 0.3, open * 0.8),
      this.vertex(at(1, 0), n, 1, 0, cell, c, 0.3, open * 0.8),
      this.vertex(at(1, 1), n, 1, 1, cell, c, 1, open),
      this.vertex(at(-1, 1), n, 0, 1, cell, c, 1, open),
    ];
    this.index.push(q[0], q[1], q[2], q[0], q[2], q[3]);
  }

  /** A tapering limb. */
  limb(a: V3, b: V3, ra: number, rb: number, c: V3, sides = 5): void {
    const d: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const x = Math.abs(d[1]) > Math.hypot(d[0], d[2]) * 0.2 ? [1, -d[0] / (d[1] || 1), 0] : [0, 1, 0];
    const xl = Math.hypot(x[0], x[1], x[2]);
    const u: V3 = [x[0] / xl, x[1] / xl, x[2] / xl];
    const dl = Math.hypot(...d);
    const w: V3 = [(d[1] * u[2] - d[2] * u[1]) / dl, (d[2] * u[0] - d[0] * u[2]) / dl, (d[0] * u[1] - d[1] * u[0]) / dl];
    const first = this.pos.length / 3;
    for (let k = 0; k <= sides; k++) {
      const t = (k / sides) * Math.PI * 2;
      const n: V3 = [u[0] * Math.cos(t) + w[0] * Math.sin(t), u[1] * Math.cos(t) + w[1] * Math.sin(t), u[2] * Math.cos(t) + w[2] * Math.sin(t)];
      this.vertex([a[0] + n[0] * ra, a[1] + n[1] * ra, a[2] + n[2] * ra], n, 0.5, 0.5, CELL.solid, c, 0, 0.75);
      this.vertex([b[0] + n[0] * rb, b[1] + n[1] * rb, b[2] + n[2] * rb], n, 0.5, 0.5, CELL.solid, c, 0, 0.6);
    }
    for (let k = 0; k < sides; k++) {
      const q = first + k * 2;
      this.index.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
    }
  }

  /** A trunk in short pieces, so that it can break anywhere. */
  trunk(a: V3, b: V3, ra: number, rb: number, c: V3, sides: number, pieces: number): void {
    const at = (t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    this.part = 0;
    for (let k = 0; k < pieces; k++) {
      const t0 = k / pieces;
      const t1 = (k + 1) / pieces;
      this.limb(at(t0), at(t1), ra + (rb - ra) * t0, ra + (rb - ra) * t1, c, sides);
    }
  }

  /** Roots and the soil they hold: under the ground until the tree falls. */
  roots(r: number, detail = 0): void {
    this.part = PLATE;
    this.lump([0, -0.008, 0], [r, r * 0.17, r], [0.075, 0.052, 0.036], 11, detail);
    for (let k = 0; k < 9 * detail; k++) {
      const a = k * 2.39996;
      const l = r * (1.15 + 0.5 * latticeHash(k, 3, 91));
      const c = Math.cos(a);
      const d = Math.sin(a);
      this.limb([c * r * 0.5, -0.008, d * r * 0.5], [c * l, -0.004 - 0.03 * latticeHash(k, 5, 91), d * l], 0.0045, 0.001, [0.10, 0.074, 0.05], 3);
    }
    this.part = 0;
  }

  /** A solid lump of leaves for trees far away. */
  lump(at: V3, r: V3, c: V3, seed: number, detail = 0): void {
    const ico = new THREE.IcosahedronGeometry(1, detail);
    const p = ico.getAttribute("position");
    // Corners are shared, so the light is worked out once for each: there are many thousands of these.
    const made = new Map<string, number>();
    for (let i = 0; i < p.count; i++) {
      const n: V3 = [p.getX(i), p.getY(i), p.getZ(i)];
      const key = n.map((v) => Math.round(v * 50)).join();
      const had = made.get(key);
      if (had !== undefined) {
        this.index.push(had);
        continue;
      }
      made.set(key, this.pos.length / 3);
      const k = 0.78 + 0.4 * latticeHash(Math.round(n[0] * 50) + seed * 977, Math.round(n[1] * 50) * 211 + Math.round(n[2] * 50), 5);
      this.index.push(
        this.vertex([at[0] + n[0] * r[0] * k, at[1] + n[1] * r[1] * k, at[2] + n[2] * r[2] * k], [n[0] / r[0], n[1] / r[1], n[2] / r[2]], 0.5, 0.5, CELL.solid, c, 0.15, 0.62 + 0.38 * Math.max(0, n[1] * 0.6 + 0.4)),
      );
    }
    ico.dispose();
  }

  cone(y0: number, y1: number, r: number, c: V3, sides: number, turn: number): void {
    const first = this.pos.length / 3;
    const up = r / (y1 - y0);
    for (let k = 0; k < sides; k++) {
      const a = turn + (k / sides) * Math.PI * 2;
      this.vertex([Math.cos(a) * r, y0, Math.sin(a) * r], [Math.cos(a), up, Math.sin(a)], 0.5, 0.5, CELL.solid, c, 0.1, 0.6);
    }
    const top = this.vertex([0, y1, 0], [0, 1, 0], 0.5, 0.5, CELL.solid, c, 0.1, 1);
    for (let k = 0; k < sides; k++) this.index.push(first + k, top, first + ((k + 1) % sides));
  }

  build(): THREE.InstancedBufferGeometry {
    const g = new THREE.InstancedBufferGeometry();
    const add = (name: string, a: number[], n: number) => g.setAttribute(name, new THREE.BufferAttribute(Float32Array.from(a), n));
    add("position", this.pos, 3);
    add("normal", this.nor, 3);
    add("uv", this.uv, 2);
    add("tint", this.col, 3);
    add("flex", this.flex, 3);
    g.setIndex(this.index);
    return g;
  }
}

const BARK: V3 = [0.085, 0.066, 0.05];
const PALE: V3 = [0.16, 0.13, 0.1];

/** Close-up shape of a tree, one metre tall; it is stretched to its real height when drawn. */
export function nearShape(kind: TreeKind): THREE.InstancedBufferGeometry {
  const s = new Shape();
  const r = (i: number, k: number) => latticeHash(i, k, 40 + TREE_KINDS.indexOf(kind));
  /** Leaf cards over a rounded crown. */
  const crown = (count: number, at: V3, rad: V3, size: number, cell: number, c: V3, flat = 0) => {
    for (let i = 0; i < count; i++) {
      const up = 1 - (1.75 * (i + 0.5)) / count;
      const a = i * 2.39996 + r(i, 1);
      const ring = Math.sqrt(Math.max(0, 1 - up * up));
      const deep = 0.55 + 0.42 * Math.sqrt(r(i, 2));
      const n: V3 = [Math.cos(a) * ring, up, Math.sin(a) * ring];
      const p: V3 = [at[0] + n[0] * rad[0] * deep, at[1] + n[1] * rad[1] * deep, at[2] + n[2] * rad[2] * deep];
      // Cards point outward, twisted at random, so there is always one facing the viewer.
      const b = r(i, 3) * Math.PI * 2;
      const up2 = (r(i, 4) - 0.35) * (1 - flat);
      const w = size * (0.75 + 0.5 * r(i, 5));
      const along: V3 = [n[0] * 0.7 + Math.cos(b) * 0.7, n[1] * 0.5 + up2, n[2] * 0.7 + Math.sin(b) * 0.7];
      const al = Math.hypot(...along) || 1;
      const t: V3 = [(along[0] / al) * w * 2, (along[1] / al) * w * 2, (along[2] / al) * w * 2];
      const sx = Math.sin(b * 1.7);
      let side: V3 = [t[1] * 0.4 - t[2], sx * w * (1 - 0.7 * flat), t[0] - t[1] * 0.4];
      const sl = Math.hypot(...side) || 1;
      side = [(side[0] / sl) * w, (side[1] / sl) * w, (side[2] / sl) * w];
      const v = 0.75 + 0.5 * r(i, 6);
      s.part = 0.02 + 0.96 * r(i, 7);
      s.card([p[0] - t[0] / 2, p[1] - t[1] / 2, p[2] - t[2] / 2], t, side, [n[0], n[1] + 0.35, n[2]], cell, [c[0] * v, c[1] * v, c[2] * v], 0.42 + 0.58 * Math.min(1, deep * (0.62 + 0.42 * up)));
    }
  };
  /** A bare branch from the trunk, hidden among the leaves until they are gone. */
  const twig = (i: number, a: V3, b: V3, thick: number, c: V3, branch = 1) => {
    // Never outlasts the branch it grows on.
    s.part = -1.02 - 0.75 * branch * r(i, 8);
    s.limb(a, b, thick, thick * 0.25, c, 3);
    s.part = 0;
  };
  if (kind !== "shrub") s.roots(kind === "palm" ? 0.04 : kind === "conifer" ? 0.075 : 0.095, 1);
  if (kind === "conifer") {
    s.trunk([0, 0, 0], [0, 0.96, 0], 0.012, 0.002, BARK, 5, 10);
    for (let k = 0; k < 22; k++) {
      const y = 0.14 + (0.74 * k) / 22;
      const a = k * 2.39996;
      const l = (0.13 * (1 - y) + 0.02) * (0.5 + 0.8 * r(k, 9));
      twig(k, [0, y, 0], [Math.cos(a) * l, y - l * 0.2, Math.sin(a) * l], 0.0028, BARK);
    }
    for (let t = 0; t < 17; t++) {
      const y = 0.1 + (0.88 * t) / 17;
      const rad = 0.2 * Math.pow(1 - y, 0.85) + 0.018;
      const n = t < 9 ? 7 : 5;
      for (let k = 0; k < n; k++) {
        const a = ((k + 0.5 * (t % 2) + 0.4 * r(t * 9 + k, 1)) / n) * Math.PI * 2;
        const c = Math.cos(a);
        const d = Math.sin(a);
        const l = rad * (0.85 + 0.35 * r(t * 9 + k, 2));
        const v = 0.8 + 0.4 * r(t * 9 + k, 3);
        s.part = 0.02 + 0.96 * r(t * 9 + k, 4);
        s.card([c * 0.004, y + l * 0.18, d * 0.004], [c * l, -l * 0.42, d * l], [-d * l * 0.42, 0, c * l * 0.42], [c, 0.75, d], CELL.needles, [0.026 * v, 0.047 * v, 0.024 * v], 0.55 + 0.45 * y);
      }
    }
  } else if (kind === "palm") {
    const top: V3 = [0.09, 0.86, 0.02];
    s.trunk([0, 0, 0], [0.025, 0.45, 0.005], 0.013, 0.01, PALE, 5, 6);
    s.trunk([0.025, 0.45, 0.005], top, 0.01, 0.009, PALE, 5, 3);
    for (let k = 0; k < 15; k++) {
      const a = k * 2.39996;
      const c = Math.cos(a);
      const d = Math.sin(a);
      const lift = 0.5 - (k / 15) * 0.75;
      const l = 0.19 + 0.05 * r(k, 1);
      const mid: V3 = [c * l, l * lift, d * l];
      const w: V3 = [-d * 0.055, 0, c * 0.055];
      const col: V3 = [0.052, 0.08, 0.024];
      s.part = 0.02 + 0.96 * r(k, 4);
      s.card(top, [mid[0] * 1.9, mid[1] * 1.5 - l * 0.55, mid[2] * 1.9], w, [c * 0.4, 1, d * 0.4], CELL.frond, col, 0.85);
      s.card([top[0], top[1] + 0.004, top[2]], [mid[0] * 1.2, mid[1] * 1.4, mid[2] * 1.2], w, [c * 0.4, 1, d * 0.4], CELL.frond, col, 1);
    }
  } else if (kind === "acacia") {
    const fork: V3 = [0.03, 0.36, 0];
    s.trunk([0, 0, 0], fork, 0.022, 0.016, BARK, 5, 5);
    for (let k = 0; k < 5; k++) {
      const a = k * 1.26 + r(k, 1);
      const tip: V3 = [fork[0] + Math.cos(a) * 0.3, 0.8, Math.sin(a) * 0.3];
      s.part = -0.02 - 0.96 * r(k, 2);
      s.limb(fork, tip, 0.011, 0.004, BARK, 4);
      for (let q = 0; q < 3; q++) {
        const b = a + (q - 1) * 0.8;
        twig(k * 3 + q, tip, [tip[0] + Math.cos(b) * 0.16, 0.86 + 0.03 * q, tip[2] + Math.sin(b) * 0.16], 0.004, BARK, r(k, 2));
      }
    }
    crown(84, [0.03, 0.84, 0], [0.5, 0.11, 0.5], 0.085, CELL.fine, [0.07, 0.084, 0.03], 0.75);
  } else if (kind === "shrub") {
    crown(44, [0, 0.36, 0], [0.55, 0.46, 0.55], 0.24, CELL.fine, [0.082, 0.09, 0.042]);
  } else {
    const tall = kind === "jungle";
    const base = tall ? 0.62 : 0.34;
    const bark = tall ? PALE : BARK;
    s.trunk([0, 0, 0], [0.01, base, 0], tall ? 0.014 : 0.017, 0.01, bark, 7, tall ? 8 : 5);
    for (let k = 0; k < 4; k++) {
      const a = k * 1.57 + r(k, 1);
      const tip: V3 = [Math.cos(a) * 0.17, base + 0.22, Math.sin(a) * 0.17];
      s.part = -0.02 - 0.96 * r(k, 2);
      s.limb([0.01, base, 0], tip, 0.0075, 0.003, bark, 4);
      for (let q = 0; q < 4; q++) {
        const b = a + (q - 1.5) * 0.75;
        const l = 0.1 + 0.08 * r(k * 4 + q, 3);
        twig(k * 4 + q, tip, [tip[0] + Math.cos(b) * l, tip[1] + 0.03 + 0.05 * q, tip[2] + Math.sin(b) * l], 0.0034, bark, r(k, 2));
      }
    }
    const c: V3 = tall ? [0.03, 0.062, 0.017] : [0.046, 0.074, 0.024];
    if (tall) {
      crown(60, [0, 0.82, 0], [0.3, 0.17, 0.3], 0.075, CELL.leaves, c);
      crown(24, [0.12, 0.68, 0.06], [0.17, 0.1, 0.17], 0.06, CELL.leaves, c);
    } else {
      crown(72, [0, 0.66, 0], [0.31, 0.32, 0.31], 0.088, CELL.leaves, c);
      crown(20, [-0.13, 0.5, 0.1], [0.2, 0.16, 0.2], 0.075, CELL.leaves, c);
    }
  }
  return s.build();
}

/** The same tree from far away: a few solid lumps. */
export function farShape(kind: TreeKind): THREE.InstancedBufferGeometry {
  const s = new Shape();
  /** Leaves from here on. */
  const leaves = () => (s.part = 0.5);
  if (kind === "conifer") {
    const c: V3 = [0.022, 0.04, 0.021];
    s.part = POLE;
    s.limb([0, 0, 0], [0, 0.12, 0], 0.014, 0.012, BARK, 3);
    s.limb([0, 0.12, 0], [0, 0.95, 0], 0.012, 0.003, BARK, 3);
    leaves();
    s.cone(0.1, 0.55, 0.17, c, 6, 0);
    s.cone(0.36, 0.8, 0.12, c, 6, 0.5);
    s.cone(0.62, 1, 0.07, c, 5, 0.2);
  } else if (kind === "palm") {
    s.limb([0, 0, 0], [0.09, 0.86, 0.02], 0.016, 0.011, PALE, 3);
    leaves();
    s.lump([0.09, 0.86, 0.02], [0.24, 0.1, 0.24], [0.05, 0.076, 0.024], 1);
  } else if (kind === "acacia") {
    s.limb([0, 0, 0], [0.03, 0.78, 0], 0.026, 0.02, BARK, 3);
    leaves();
    s.lump([-0.12, 0.84, 0.05], [0.36, 0.1, 0.36], [0.062, 0.076, 0.028], 2);
    s.lump([0.2, 0.87, -0.08], [0.32, 0.09, 0.32], [0.066, 0.08, 0.029], 3);
  } else if (kind === "shrub") {
    leaves();
    s.lump([0, 0.42, 0], [0.62, 0.5, 0.62], [0.066, 0.075, 0.034], 4);
  } else if (kind === "jungle") {
    s.limb([0, 0, 0], [0, 0.75, 0], 0.02, 0.016, PALE, 3);
    leaves();
    s.lump([-0.05, 0.82, 0.02], [0.28, 0.17, 0.28], [0.026, 0.055, 0.015], 5);
    s.lump([0.14, 0.72, 0.06], [0.2, 0.13, 0.2], [0.023, 0.049, 0.014], 6);
  } else {
    s.limb([0, 0, 0], [0, 0.4, 0], 0.024, 0.02, BARK, 3);
    leaves();
    s.lump([0, 0.68, 0], [0.32, 0.31, 0.32], [0.041, 0.066, 0.022], 7);
    s.lump([-0.14, 0.52, 0.12], [0.21, 0.18, 0.21], [0.036, 0.058, 0.02], 8);
  }
  return s.build();
}

/** A tuft: two crossed cards, bent in three steps. x and z -0.5 to 0.5, y 0 to 1. */
export function tuftShape(): THREE.InstancedBufferGeometry {
  const pos: number[] = [];
  const index: number[] = [];
  for (let q = 0; q < 2; q++) {
    const c = Math.cos(q * 1.4);
    const d = Math.sin(q * 1.4);
    for (let k = 0; k <= 3; k++) {
      const o = pos.length / 3;
      pos.push(-0.5 * c, k / 3, -0.5 * d, 0.5 * c, k / 3, 0.5 * d);
      if (k < 3) index.push(o, o + 1, o + 3, o, o + 3, o + 2);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(pos), 3));
  g.setIndex(index);
  return g;
}

/** Leaves, needles, fronds, grass and flowers, painted once. Brightness in grey; petals keep their own marking in blue = 0. */
export function leafTexture(): THREE.CanvasTexture {
  const S = 256;
  const canvas = document.createElement("canvas");
  canvas.width = S * 4;
  canvas.height = S * 2;
  const g = canvas.getContext("2d")!;
  let n = 0;
  const r = () => latticeHash(n++, 3, 77);
  const grey = (v: number) => `rgb(${v | 0},${v | 0},${v | 0})`;
  const cell = (k: number, paint: () => void) => {
    g.save();
    g.beginPath();
    g.rect((k % 4) * S + 2, Math.floor(k / 4) * S + 2, S - 4, S - 4);
    g.clip();
    // Origin at the middle of the bottom edge, y up.
    g.translate((k % 4) * S + S / 2, (Math.floor(k / 4) + 1) * S);
    g.scale(1, -1);
    paint();
    g.restore();
  };
  const leaf = (x: number, y: number, a: number, l: number, w: number, v: number) => {
    g.save();
    g.translate(x, y);
    g.rotate(a);
    g.fillStyle = grey(v);
    g.beginPath();
    g.moveTo(0, 0);
    g.quadraticCurveTo(w, l * 0.45, 0, l);
    g.quadraticCurveTo(-w, l * 0.45, 0, 0);
    g.fill();
    g.strokeStyle = grey(v * 0.75);
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(0, l * 0.9);
    g.stroke();
    g.restore();
  };
  cell(CELL.leaves, () => {
    for (let i = 0; i < 270; i++) {
      const a = r() * 6.283;
      const d = Math.sqrt(r()) * 98;
      leaf(Math.cos(a) * d, 126 + Math.sin(a) * d, a - 1.57 + (r() - 0.5) * 2.4, 19 + r() * 9, 8 + r() * 4, 120 + r() * 135);
    }
  });
  cell(CELL.needles, () => {
    g.strokeStyle = grey(120);
    g.lineWidth = 5;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(0, 235);
    g.stroke();
    for (let y = 6; y < 226; y += 13) {
      for (const side of [-1, 1]) {
        const l = Math.min(112, (238 - y) * 0.62 + 12) * (0.8 + 0.3 * r());
        for (let k = 0; k < 26; k++) {
          const t = k / 26;
          g.strokeStyle = grey(120 + 125 * r());
          g.lineWidth = 3.2;
          g.beginPath();
          const x = side * l * t;
          const yy = y + l * t * 0.55;
          g.moveTo(x, yy);
          g.lineTo(x + side * (6 + 8 * r()), yy + (r() - 0.35) * 26);
          g.stroke();
        }
      }
    }
  });
  cell(CELL.frond, () => {
    g.strokeStyle = grey(190);
    g.lineWidth = 6;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(0, 246);
    g.stroke();
    for (let y = 18; y < 240; y += 6.5) {
      const l = 118 * Math.sin(Math.min(1, (y + 25) / 120) * 1.57) * (y > 150 ? 1 - (y - 150) / 130 : 1);
      for (const side of [-1, 1]) leaf(0, y, side * -(1.05 + 0.15 * r()), l, 7, 140 + r() * 110);
    }
  });
  cell(CELL.fine, () => {
    for (let i = 0; i < 230; i++) {
      const a = r() * 6.283;
      const d = Math.sqrt(r()) * 104;
      leaf(Math.cos(a) * d, 126 + Math.sin(a) * d * 0.95, r() * 6.283, 17 + r() * 13, 6 + r() * 3, 130 + r() * 125);
    }
  });
  const blades = (count: number, tall: number, w: number) => {
    for (let i = 0; i < count; i++) {
      const x = (r() - 0.5) * 150;
      const lean = x * 0.35 + (r() - 0.5) * 70;
      const l = tall * (0.55 + 0.45 * r());
      const v = 140 + r() * 115;
      g.fillStyle = grey(v);
      g.beginPath();
      const foot = x * 0.42;
      g.moveTo(foot - w, 0);
      g.quadraticCurveTo(x - w * 0.6 + lean * 0.2, l * 0.6, Math.max(-122, Math.min(122, x + lean)), l);
      g.quadraticCurveTo(x + w * 0.8 + lean * 0.2, l * 0.6, foot + w, 0);
      g.fill();
    }
  };
  cell(CELL.grass, () => blades(44, 246, 4.2));
  const petals = "rgb(255,255,0)";
  cell(CELL.daisy, () => {
    blades(12, 120, 3.5);
    for (let i = 0; i < 7; i++) {
      const x = -96 + i * 32 + (r() - 0.5) * 14;
      const y = 120 + r() * 100;
      g.strokeStyle = grey(170);
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(x * 0.5, 0);
      g.quadraticCurveTo(x * 0.6, y * 0.6, x, y);
      g.stroke();
      g.fillStyle = petals;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * 6.283;
        g.beginPath();
        g.ellipse(x + Math.cos(a) * 10, y + Math.sin(a) * 9, 9, 5.5, a, 0, 6.283);
        g.fill();
      }
      g.fillStyle = "rgb(255,150,0)";
      g.beginPath();
      g.arc(x, y, 6, 0, 6.283);
      g.fill();
    }
  });
  cell(CELL.spike, () => {
    blades(14, 130, 3.5);
    for (let i = 0; i < 5; i++) {
      const x = -84 + i * 42 + (r() - 0.5) * 16;
      const y = 175 + r() * 60;
      g.strokeStyle = grey(165);
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(x * 0.6, 0);
      g.lineTo(x, y);
      g.stroke();
      g.fillStyle = petals;
      for (let k = 0; k < 22; k++) {
        const t = k / 22;
        g.beginPath();
        g.ellipse(x + (r() - 0.5) * 22 * (1 - t * 0.7), y - 95 * (1 - t), 6.5 * (1 - t * 0.5), 5.5, 0, 0, 6.283);
        g.fill();
      }
    }
  });
  cell(CELL.solid, () => {
    g.fillStyle = grey(200);
    g.fillRect(-S, 0, S * 2, S);
  });
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.NoColorSpace;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.premultiplyAlpha = false;
  return t;
}
