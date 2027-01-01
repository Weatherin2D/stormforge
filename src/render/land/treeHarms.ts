/** Keeps what storms have done to every tree near the viewer, and hands it to the graphics card. */
import * as THREE from "three";
import { HARMLESS_HAIL, HARMLESS_WIND, pathGust, pathReach, treeHarm, type Gust, type PathLine, type StormMarks } from "../../sim/damage";
import { latticeHash } from "../../sim/landShapes";
import { grainAt } from "./grain";
import { BLOCK, type BlockTrees, type TreeKind } from "./plantShapes";

/** Time a frame may spend on it, ms. */
const BUDGET = 2;
/** When the paths have slid this far under the trees, all of them are gone through again, m. */
const SLID = 20;
/** Trees that were down before they came into view do not fall again. */
const LONG_AGO = -1e6;

interface TreesHarm {
  /** x, z, spare for each tree, as grown. */
  trees: Float32Array;
  /** What the shader reads, see iHarm in plantShader.ts. */
  now: Float32Array;
  attribute: THREE.InstancedBufferAttribute;
  /** Strongest gust and largest hail so far. */
  gust: Float32Array;
  hail: Float32Array;
}

export interface BlockHarm {
  x: number;
  z: number;
  trees: Partial<Record<TreeKind, TreesHarm>>;
  /** Points of each path already gone through, and the version of everything it was last brought up to. */
  done: Map<string, number>;
  rev: number;
  marksRev: number;
  epoch: number;
  fresh: boolean;
}

interface Storm {
  lines: PathLine[];
  marks: StormMarks | null;
  spanX: number;
  spanZ: number;
}

export class TreeHarms {
  private storm: Storm | null = null;
  private rev = 0;
  private marksRev = 0;
  /** Goes up when the paths have moved under the trees. */
  private epoch = 0;
  private anchor: { key: string; x: number; z: number } | null = null;
  private next = 0;
  /** Whether a tree that was broken here has been replaced by now; streets and gardens are planted again. */
  replanted: ((x: number, z: number) => boolean) | null = null;
  private look = 0;

  set(storm: Storm | null): void {
    if (!storm && !this.storm) return;
    if (storm?.marks !== this.storm?.marks) this.marksRev++;
    this.rev++;
    this.storm = storm;
    const first = storm?.lines[0];
    if (!first) {
      this.anchor = null;
      return;
    }
    const { x, z } = first.points[0];
    const old = this.anchor;
    if (old?.key === first.key && Math.hypot(x - old.x, z - old.z) < SLID) return;
    this.anchor = { key: first.key, x, z };
    this.epoch++;
  }

  make(x: number, z: number, trees: BlockTrees): BlockHarm {
    const out: BlockHarm = { x, z, trees: {}, done: new Map(), rev: -1, marksRev: -1, epoch: this.epoch, fresh: true };
    for (const k of Object.keys(trees) as TreeKind[]) {
      const n = trees[k]!.length / 8;
      const now = new Float32Array(n * 4);
      const attribute = new THREE.InstancedBufferAttribute(now, 4);
      attribute.setUsage(THREE.DynamicDrawUsage);
      out.trees[k] = { trees: trees[k]!, now, attribute, gust: new Float32Array(n), hail: new Float32Array(n) };
    }
    return out;
  }

  /** Brings the blocks up to date, a few per frame, each in its turn. `time` is the shader's clock, s. */
  update(blocks: BlockHarm[], time: number): void {
    const start = performance.now();
    if (this.replanted) for (let n = 0; n < Math.min(3, blocks.length); n++) this.replant(blocks[this.look++ % blocks.length]);
    for (let n = 0; n < blocks.length; n++) {
      const b = blocks[(this.next + n) % blocks.length];
      if (b.rev === this.rev) continue;
      this.bring(b, time);
      if (performance.now() - start < BUDGET) continue;
      this.next = (this.next + n + 1) % blocks.length;
      return;
    }
  }

  private replant(b: BlockHarm): void {
    for (const t of Object.values(b.trees)) {
      for (let o = 0; o < t.now.length; o += 4) {
        if ((t.now[o + 1] === 0 && t.now[o + 2] === 0) || !this.replanted!(t.trees[o * 2], t.trees[o * 2 + 2])) continue;
        t.now[o + 1] = t.now[o + 2] = 0;
        // What comes later can break the new one.
        t.gust[o / 4] = t.hail[o / 4] = 0;
        t.attribute.needsUpdate = true;
      }
    }
  }

  private bring(b: BlockHarm, time: number): void {
    b.rev = this.rev;
    const storm = this.storm;
    if (!storm) {
      for (const t of Object.values(b.trees)) {
        t.gust.fill(0);
        t.hail.fill(0);
        t.now.fill(0);
        t.attribute.needsUpdate = true;
      }
      b.done.clear();
      b.marksRev = this.marksRev;
      return;
    }
    if (b.epoch !== this.epoch) {
      b.epoch = this.epoch;
      b.done.clear();
    }
    const parts: { line: PathLine; k: number }[] = [];
    for (const line of storm.lines) {
      const from = b.done.get(line.key) ?? 1;
      for (let k = Math.max(1, from); k < line.points.length; k++) {
        if (away(line, k, b.x, b.z) < pathReach(line, k) + BLOCK * 0.71) parts.push({ line, k });
      }
      b.done.set(line.key, line.points.length);
    }
    const marks = b.marksRev !== this.marksRev && storm.marks && this.worst(storm, b) ? storm.marks : null;
    b.marksRev = this.marksRev;
    const when = b.fresh ? LONG_AGO : time;
    b.fresh = false;
    if (!parts.length && !marks) return;
    const best: Gust = { speed: 0, e: 0, s: 0 };
    for (const kind of Object.keys(b.trees) as TreeKind[]) {
      const t = b.trees[kind]!;
      let changed = false;
      for (let q = 0; q < t.gust.length; q++) {
        const x = t.trees[q * 8];
        const z = t.trees[q * 8 + 2];
        best.speed = t.gust[q];
        const before = best.speed;
        let hail = t.hail[q];
        for (const { line, k } of parts) pathGust(line, k, x, z, best);
        if (marks) {
          // Gusts come in streaks far finer than the grid.
          const streak = 0.88 + 0.3 * grainAt(x / 700, z / 700, 1);
          const e = at(marks, marks.u, storm, x, z) * streak;
          const s = -at(marks, marks.v, storm, x, z) * streak;
          const speed = Math.hypot(e, s);
          if (speed > best.speed) Object.assign(best, { speed, e, s });
          hail = Math.max(hail, at(marks, marks.hail, storm, x, z));
        }
        if (best.speed <= before && hail <= t.hail[q]) continue;
        t.gust[q] = best.speed;
        t.hail[q] = hail;
        if (best.speed < HARMLESS_WIND && hail < HARMLESS_HAIL) continue;
        const r = (n: number) => latticeHash(Math.round(x * 8), Math.round(z * 8), 60 + n);
        const h = treeHarm(kind, best.speed, hail, r(0), r(1));
        const o = q * 4;
        const old = t.now[o + 1];
        // A tree lies the way it fell first; later wind can only strip it further or carry its top away.
        if (h.fate !== "standing" && best.speed > before) {
          const height = (kind === "conifer" || kind === "jungle" ? 0.12 : 0.1) + (kind === "conifer" || kind === "jungle" ? 0.33 : 0.18) * r(2);
          if (old === 0) {
            t.now[o] = Math.atan2(best.s, best.e) + (r(3) - 0.5) * 0.7;
            t.now[o + 1] = h.fate === "uprooted" ? 1 : (h.fate === "stub" ? 4 : 2) + height;
            t.now[o + 3] = when;
          } else if (h.fate === "stub" && old >= 2 && old < 4) t.now[o + 1] = 4 + height;
        }
        t.now[o + 2] = Math.min(0.999, h.stripped) + 2 * Math.round(8 * h.debarked);
        changed = true;
      }
      if (changed) t.attribute.needsUpdate = true;
    }
  }

  /** Whether the gusts or the hail in a block could harm a tree. */
  private worst(storm: Storm, b: BlockHarm): boolean {
    const m = storm.marks!;
    const half = BLOCK / 2;
    const fi = (x: number) => (x / storm.spanX + 0.5) * m.nx - 0.5;
    const fj = (z: number) => (0.5 - z / storm.spanZ) * m.ny - 0.5;
    const i0 = clip(Math.floor(fi(b.x - half)), m.nx);
    const i1 = clip(Math.ceil(fi(b.x + half)), m.nx);
    const j0 = clip(Math.floor(fj(b.z + half)), m.ny);
    const j1 = clip(Math.ceil(fj(b.z - half)), m.ny);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const s = i + m.nx * j;
        if (1.18 * Math.hypot(m.u[s], m.v[s]) >= HARMLESS_WIND || m.hail[s] >= HARMLESS_HAIL) return true;
      }
    }
    return false;
  }
}

const clip = (i: number, n: number) => Math.min(n - 1, Math.max(0, i));

/** A map of the grid (south row first) at a world point. */
function at(m: StormMarks, a: Float32Array, storm: Storm, x: number, z: number): number {
  const fi = Math.min(m.nx - 1, Math.max(0, (x / storm.spanX + 0.5) * m.nx - 0.5));
  const fj = Math.min(m.ny - 1, Math.max(0, (0.5 - z / storm.spanZ) * m.ny - 0.5));
  const i = Math.min(Math.max(0, m.nx - 2), Math.floor(fi));
  const j = Math.min(Math.max(0, m.ny - 2), Math.floor(fj));
  const u = fi - i;
  const v = fj - j;
  const s = i + m.nx * j;
  return (a[s] * (1 - u) + a[s + 1] * u) * (1 - v) + (a[s + m.nx] * (1 - u) + a[s + m.nx + 1] * u) * v;
}

/** How far x, z is from the stretch of a path before point k, m. */
function away(line: PathLine, k: number, x: number, z: number): number {
  const a = line.points[k - 1];
  const b = line.points[k];
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const h = Math.min(1, Math.max(0, ((x - a.x) * dx + (z - a.z) * dz) / Math.max(1e-6, dx * dx + dz * dz)));
  return Math.hypot(x - a.x - dx * h, z - a.z - dz * h);
}
