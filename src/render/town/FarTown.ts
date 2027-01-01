/**
 * Towns and roads from about 4 km to the horizon. Each square of 2.5 km is three lists: the ground of its
 * blocks, a box for every building, and its roads, so a whole city takes a few dozen drawing calls.
 */
import * as THREE from "three";
import type { Built } from "../../town/buildings";
import { LINE, LOW, MASS, SHEET, masses, roadLines, sheets, type Sheets } from "../../town/farShapes";
import type { TownHarm } from "../../town/harm";
import type { Ground, RoadPlan, TownCell } from "../../town/plan";
import { lineFragment, lineVertex, massFragment, massVertex, sheetFragment, sheetVertex } from "./farShader";

/** Side of a square, m. */
const SQUARE = 2560;
/** Low buildings are single boxes up to here, m; past it they are spots on the ground. */
const LOW_REACH = 7000;
const NEARBY = 256;

export interface FarPiece {
  x: number;
  z: number;
  cells: TownCell[];
  /** Its number, and whether it is drawn in full now. */
  id: number;
}

interface Square {
  x: number;
  z: number;
  pieces: FarPiece[];
  sheets: Sheets;
  lines: number[];
  boxes: number[];
  /** Pieces whose buildings are in `boxes`. */
  done: number;
  tall: number;
  count: number;
  ground: THREE.Mesh | null;
  mass: THREE.Mesh | null;
  road: THREE.Mesh | null;
  low: number;
  high: number;
}

export class FarTown {
  private readonly squares = new Map<string, Square>();
  readonly scene = new THREE.Scene();
  readonly lineScene = new THREE.Scene();
  private readonly mats: Record<"sheet" | "mass" | "line", THREE.ShaderMaterial>;
  private readonly box: THREE.BufferGeometry;
  private readonly card: THREE.BufferGeometry;
  private readonly ball = new THREE.Sphere();
  private harm: TownHarm | null = null;
  private origin = new THREE.Vector3();
  private readonly own = {
    uNearby: { value: new THREE.DataTexture(new Uint8Array(NEARBY), NEARBY, 1, THREE.RedFormat) },
    uLow: { value: LOW_REACH },
    uPicture: { value: new THREE.Vector2(1, 1) },
    uReach: { value: new THREE.Vector2(0, 1e9) },
  };

  /** `uniforms`: those of the land and the town. */
  constructor(uniforms: Record<string, THREE.IUniform>) {
    const make = (vertexShader: string, fragmentShader: string) =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        defines: uniforms.uSkyC ? { SKY_TABLE: "" } : {},
        vertexShader,
        fragmentShader,
        uniforms: { ...uniforms, ...this.own, uOff: { value: new THREE.Vector3() }, uTile: { value: new THREE.Vector4() }, uTileAt: { value: new THREE.Vector2() } },
        side: THREE.DoubleSide,
        blending: THREE.NoBlending,
      });
    this.mats = { sheet: make(sheetVertex, sheetFragment), mass: make(massVertex, massFragment), line: make(lineVertex, lineFragment) };
    const l = this.mats.line;
    l.transparent = true;
    l.depthWrite = false;
    l.blending = THREE.CustomBlending;
    l.blendEquation = THREE.AddEquation;
    l.blendSrc = THREE.OneFactor;
    l.blendDst = THREE.OneMinusSrcAlphaFactor;
    l.blendSrcAlpha = THREE.ZeroFactor;
    l.blendDstAlpha = THREE.OneFactor;
    // Top, and the sides toward +x and +z; the shader turns them to the viewer.
    const h = 0.5;
    this.box = new THREE.BufferGeometry();
    this.box.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-h, 1, -h, -h, 1, h, h, 1, h, h, 1, -h, h, 0, -h, h, 1, -h, h, 1, h, h, 0, h, -h, 0, h, h, 0, h, h, 1, h, -h, 1, h]), 3));
    this.box.setAttribute("normal", new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    this.box.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11]);
    this.card = new THREE.BufferGeometry();
    this.card.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.card.setIndex([0, 1, 2, 0, 2, 3]);
  }

  get active(): boolean {
    return this.squares.size > 0;
  }

  /** `inside`: whether a place is in view at all. */
  set(plan: RoadPlan, pieces: Iterable<FarPiece>, ground: Ground, harm: TownHarm | null, inside: (x: number, z: number) => boolean): void {
    this.clear();
    this.harm = harm;
    const at = (x: number, z: number): Square => {
      const i = Math.floor(x / SQUARE);
      const j = Math.floor(z / SQUARE);
      let q = this.squares.get(`${i},${j}`);
      if (!q) this.squares.set(`${i},${j}`, (q = { x: (i + 0.5) * SQUARE, z: (j + 0.5) * SQUARE, pieces: [], sheets: { v: [], index: [] }, lines: [], boxes: [], done: 0, tall: 0, count: 0, ground: null, mass: null, road: null, low: 1e9, high: -1e9 }));
      return q;
    };
    let most = 0;
    for (const p of pieces) {
      const q = at(p.x, p.z);
      if (p.cells.length) q.pieces.push(p);
      for (const c of p.cells) sheets(c, p.id, ground, q.sheets);
      most = Math.max(most, p.id);
    }
    plan.edges.forEach((_, k) => roadLines(plan, k, (x, z) => (inside(x, z) ? at(x, z).lines : null)));
    const t = this.own.uNearby;
    t.value.dispose();
    const rows = Math.floor(most / NEARBY) + 1;
    t.value = new THREE.DataTexture(new Uint8Array(NEARBY * rows), NEARBY, rows, THREE.RedFormat);
    t.value.needsUpdate = true;
    for (const q of this.squares.values()) this.lay(q);
  }

  clear(): void {
    for (const q of this.squares.values())
      for (const m of [q.ground, q.mass, q.road]) {
        m?.removeFromParent();
        m?.geometry.dispose();
      }
    this.squares.clear();
    this.harm = null;
  }

  /** A mesh of a square, whose places count from the square's middle. */
  private mesh(q: Square, g: THREE.BufferGeometry, mat: THREE.ShaderMaterial): THREE.Mesh {
    const m = new THREE.Mesh(g, mat);
    m.frustumCulled = false;
    const h = this.harm;
    const t = h?.tileAt(q.x, q.z, SQUARE / 2) ?? null;
    m.onBeforeRender = (_r, _s, _c, _g, material) => {
      const u = (material as THREE.ShaderMaterial).uniforms;
      (u.uOff.value as THREE.Vector3).set(q.x, 0, q.z).add(this.origin);
      const tile = u.uTile.value as THREE.Vector4;
      if (t && h) {
        tile.set(t.x + this.origin.x, t.z + this.origin.z, 1 / t.cell, h.side);
        (u.uTileAt.value as THREE.Vector2).set(t.col, t.row);
      } else tile.w = 0;
      (material as THREE.ShaderMaterial).uniformsNeedUpdate = true;
    };
    (mat === this.mats.line ? this.lineScene : this.scene).add(m);
    return m;
  }

  /** Ground and roads, which are quickly made. */
  private lay(q: Square): void {
    const { v, index } = q.sheets;
    if (index.length) {
      for (let k = 0; k < v.length; k += SHEET) {
        v[k] -= q.x;
        v[k + 2] -= q.z;
        q.low = Math.min(q.low, v[k + 1]);
        q.high = Math.max(q.high, v[k + 1]);
      }
      const data = new THREE.InterleavedBuffer(Float32Array.from(v), SHEET);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.InterleavedBufferAttribute(data, 3, 0));
      g.setAttribute("aWhat", new THREE.InterleavedBufferAttribute(data, 2, 3));
      g.setIndex(new THREE.BufferAttribute(Uint32Array.from(index), 1));
      q.ground = this.mesh(q, g, this.mats.sheet);
    }
    if (q.lines.length) {
      for (let k = 0; k < q.lines.length; k += LINE) {
        for (const i of [0, 4]) {
          q.lines[k + i] -= q.x;
          q.lines[k + i + 2] -= q.z;
          q.low = Math.min(q.low, q.lines[k + i + 1]);
          q.high = Math.max(q.high, q.lines[k + i + 1]);
        }
      }
      q.road = this.mesh(q, this.copies(this.card, q.lines, LINE, { iFrom: [4, 0], iTo: [4, 4], iWhat: [4, 8] }), this.mats.line);
    }
    q.sheets = { v: [], index: [] };
    q.lines = [];
  }

  private copies(shape: THREE.BufferGeometry, list: ArrayLike<number>, size: number, names: Record<string, [number, number]>): THREE.InstancedBufferGeometry {
    const g = new THREE.InstancedBufferGeometry();
    for (const [name, a] of Object.entries(shape.attributes)) g.setAttribute(name, a);
    g.setIndex(shape.index);
    const data = new THREE.InstancedInterleavedBuffer(Float32Array.from(list), size);
    for (const [name, [n, off]] of Object.entries(names)) g.setAttribute(name, new THREE.InterleavedBufferAttribute(data, n, off));
    g.instanceCount = list.length / size;
    return g;
  }

  /** Gets the shaders ready without holding up the picture. */
  compile(renderer: THREE.WebGLRenderer, cam: THREE.Camera): Promise<unknown> {
    const probe = new THREE.Scene();
    for (const m of Object.values(this.mats)) probe.add(new THREE.Mesh(this.box, m));
    return renderer.compileAsync(probe, cam);
  }

  /** Works out the buildings of the squares one piece at a time, nearest first, for about `ms` milliseconds. */
  build(x: number, z: number, fill: (p: FarPiece) => Built, ms: number): void {
    const start = performance.now();
    while (performance.now() - start < ms) {
      let next: Square | null = null;
      let near = Infinity;
      for (const q of this.squares.values()) {
        if (q.done >= q.pieces.length) continue;
        const d = Math.hypot(q.x - x, q.z - z);
        if (d >= near) continue;
        near = d;
        next = q;
      }
      if (!next) return;
      const p = next.pieces[next.done++];
      const from = next.boxes.length;
      masses(fill(p), p.id, next.boxes);
      // Counted as in the detailed piece, so that luck falls the same way on both.
      for (let k = from; k < next.boxes.length; k += MASS) {
        next.boxes[k + 12] -= p.x;
        next.boxes[k + 13] -= p.z;
      }
      if (next.done === next.pieces.length) this.raise(next);
    }
  }

  private raise(q: Square): void {
    const b = q.boxes;
    q.boxes = [];
    if (!b.length) return;
    const order = Array.from({ length: b.length / MASS }, (_, k) => k * MASS).sort((i, j) => b[j + 5] - b[i + 5]);
    const v = new Float32Array(b.length);
    order.forEach((from, k) => {
      const o = k * MASS;
      for (let i = 0; i < MASS; i++) v[o + i] = b[from + i];
      v[o] -= q.x;
      v[o + 2] -= q.z;
      if (b[from + 5] >= LOW) q.tall = k + 1;
      q.high = Math.max(q.high, b[from + 1] + b[from + 5]);
    });
    q.count = order.length;
    q.mass = this.mesh(q, this.copies(this.box, v, MASS, { iAt: [4, 0], iSize: [4, 4], iLook: [4, 8], iFoot: [2, 12] }), this.mats.mass);
  }

  /** Marks the pieces that stand there in full. */
  mark(id: number, on: boolean): void {
    const t = this.own.uNearby.value;
    const d = t.image.data as Uint8Array;
    if ((d[id] === 255) === on) return;
    d[id] = on ? 255 : 0;
    t.needsUpdate = true;
  }

  /** Chooses what is in view. `origin`: from the plan to the viewer. */
  pick(f: THREE.Frustum, origin: THREE.Vector3, size: THREE.Vector2): number {
    this.origin = origin;
    this.own.uPicture.value.copy(size);
    let shown = 0;
    for (const q of this.squares.values()) {
      const dx = q.x + origin.x;
      const dz = q.z + origin.z;
      this.ball.center.set(dx, (q.low + q.high) / 2 + origin.y, dz);
      this.ball.radius = Math.hypot(SQUARE * 0.75, (q.high - q.low) / 2);
      const seen = f.intersectsSphere(this.ball);
      const near = Math.max(0, Math.hypot(dx, dz) - SQUARE * 0.75);
      for (const m of [q.ground, q.mass, q.road]) if (m) m.visible = seen;
      if (q.mass) {
        const n = near > LOW_REACH ? q.tall : q.count;
        (q.mass.geometry as THREE.InstancedBufferGeometry).instanceCount = n;
        q.mass.visible = seen && n > 0;
        // Near squares first, and boxes before the ground they hide.
        q.mass.renderOrder = near;
      }
      if (q.ground) q.ground.renderOrder = 1e7 + near;
      if (seen) shown++;
    }
    return shown;
  }

  /** Which distances the roads are drawn at in the next go, m. */
  reach(from: number, to: number): void {
    this.own.uReach.value.set(from, to);
  }

  dispose(): void {
    this.clear();
    this.own.uNearby.value.dispose();
    for (const m of Object.values(this.mats)) m.dispose();
    this.box.dispose();
    this.card.dispose();
  }
}
