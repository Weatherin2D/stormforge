/**
 * Towns and roads in the 3D view. Pieces of 640 m are built round the viewer, nearest first, a few
 * milliseconds a frame, and drawn between the land and the clouds; see townShader.ts.
 */
import * as THREE from "three";
import { SHAPES, buildCell, emptyBuilt, type Built, type Shape, type TownTree, PART } from "../../town/buildings";
import { LITTER, layDebris } from "../../town/debris";
import { TownHarm, type RepairPace, type TownState } from "../../town/harm";
import type { PathLine, StormMarks } from "../../sim/damage";
import { planRoads, type Ground, type RoadPlan, type TownCell } from "../../town/plan";
import { GROUND_VERTEX, GroundMesh, layEdge, layNode, layPatch, sections, type Glow } from "../../town/roadMesh";
import { FarTown, type FarPiece } from "./FarTown";
import type { RoadSpec, TownSpec } from "../../town/specs";
import { shaftVertexShader } from "../shaft/shaftShader";
import {
  crownFragment,
  crownVertex,
  depthFragment,
  glowFragment,
  glowVertex,
  groundFragment,
  groundVertex,
  partFragment,
  partVertex,
  underFragment,
} from "./townShader";

const SIDE = 640;
/** How much is built at which distance, m: everything, no small things. Past that FarTown draws it. */
const FULL = 1500;
const MIDDLE = 3800;
/** Roads are also drawn as bands from the ground near by; where those of the far picture begin, m. */
const SPLIT = 4300;
/** Small things are drawn this near, m. */
const SMALL = 900;
const SHADE = 2048;
/** Points across the map of where no grass grows, and its size, m. */
const MASK = 104;
const MASK_SIDE = 208;
/** Half the width of the ground each of the two shadow pictures covers, m. */
const SHADE_WIDE = [260, 2100];

interface Run {
  edge: number;
  from: number;
  to: number;
}
interface Piece extends FarPiece {
  key: string;
  runs: Run[];
  nodes: number[];
}
interface Drawn {
  mesh: THREE.Mesh;
  main: THREE.Material;
  depth: THREE.Material | null;
  sort: "ground" | "big" | "small" | "tree" | "glow";
  /** Instances, and how many of the first ones are tall. */
  count: number;
  tall: number;
}
interface Chunk {
  piece: Piece;
  level: number;
  items: Drawn[];
  low: number;
  high: number;
  trees: TownTree[];
  footprints: number[];
  /** What lies about, and the state of the harm it was made for. */
  debris: Drawn[];
  litter: number;
  harmRev: number;
}

export interface TownFrame {
  camera: THREE.PerspectiveCamera;
  right: THREE.Vector3;
  up: THREE.Vector3;
  sun: THREE.Vector3;
  /** World y of the lowest ground. */
  floor: number;
  /** Height over the ground, m. */
  agl: number;
  /** This frame's shift of the rays, pixels, and the size of the picture they make. */
  jitter: THREE.Vector2;
  size: THREE.Vector2;
  /** Light of nearby lightning, with its colour. */
  flash: readonly [number, number, number];
  /** How far the trees round the viewer are drawn by Plants, m; 0 when they are not. */
  plants: number;
}

/** Maps and land that a town stands on. */
export interface TownSite {
  /** Size of the whole map, m. */
  mapW: number;
  mapH: number;
  /** Middle of the part in view, from the middle of the map, m east and south. */
  offX: number;
  offZ: number;
  /** Size of the part in view, m. */
  spanX: number;
  spanZ: number;
  /** Places in it count from the middle of the part in view. */
  ground: Ground;
  /** Grass colour. */
  turf: [number, number, number];
  /** The painted heights, to tell whether they are still the same. */
  shape: unknown;
}

export class TownView {
  /** The land with the towns on it, in place of the land alone. */
  readonly target: THREE.WebGLRenderTarget;
  plan: RoadPlan | null = null;
  private towns: readonly TownSpec[] = [];
  private roads: readonly RoadSpec[] = [];
  private site: TownSite | null = null;
  private key = "";
  private ground: Ground = { height: () => 0, wet: () => false };
  private readonly pieces = new Map<string, Piece>();
  private readonly chunks = new Map<string, Chunk>();
  private readonly scene = new THREE.Scene();
  private readonly glowScene = new THREE.Scene();
  private readonly underScene = new THREE.Scene();
  private readonly cam = new THREE.PerspectiveCamera(68, 1, 0.5, 60000);
  private readonly shadeTarget: THREE.WebGLRenderTarget;
  private readonly shadeCam = new THREE.Camera();
  private readonly shadeAt = new THREE.Vector3(NaN, 0, 0);
  private readonly shadeSun = new THREE.Vector3();
  private shadeStale = true;
  private shadeMs = 0;
  private readonly shapes: Record<Shape, THREE.BufferGeometry>;
  private readonly crown: THREE.BufferGeometry;
  private readonly card: THREE.BufferGeometry;
  private readonly mats: Record<"ground" | "part" | "tree" | "glow" | "groundDepth" | "partDepth" | "treeDepth", THREE.ShaderMaterial>;
  private readonly frustum = new THREE.Frustum();
  private readonly matrix = new THREE.Matrix4();
  private readonly ball = new THREE.Sphere();
  /** What storms have done here; null without a town. */
  harm: TownHarm | null = null;
  private storm: { lines: PathLine[]; marks: StormMarks | null; spanX: number; spanZ: number } | null = null;
  private pace: RepairPace = "fast";
  private time = 0;
  private harmRev = -1;
  private litterMs = 0;
  private ready = false;
  private nearReady = false;
  private building = false;
  /** All of it seen from afar. */
  private readonly far: FarTown;
  /** Meshes in the last frame, for tests. */
  drawn = 0;
  /** Where grass is kept away, for the plants. */
  readonly mask = {
    uTaken: { value: new THREE.DataTexture(new Uint8Array(MASK * MASK), MASK, MASK, THREE.RedFormat) },
    uTakenAt: { value: new THREE.Vector3() },
  };
  private readonly own = {
    uShake: { value: new THREE.Vector2() },
    uFrom: { value: new THREE.Matrix4() },
    uUnder: { value: null as THREE.Texture | null },
    uUnderB: { value: null as THREE.Texture | null },
    uShade: { value: null as THREE.Texture | null },
    uShadeM: { value: [new THREE.Matrix4(), new THREE.Matrix4()] },
    uShadeAt: { value: new THREE.Vector4() },
    uNight: { value: 0 },
    uNear: { value: 0 },
    uTurf: { value: new THREE.Vector3(0.09, 0.13, 0.045) },
    uFlash: { value: new THREE.Vector3() },
    uRight: { value: new THREE.Vector3() },
    uUp: { value: new THREE.Vector3() },
    uPixel: { value: 0.001 },
    uHarm: { value: null as THREE.DataTexture | null },
    uWires: { value: null as THREE.DataTexture | null },
    uPower: { value: null as THREE.DataTexture | null },
    uMend: { value: new THREE.Vector4() },
  };

  /** `shared`: uniforms of the land pass; `under`: the land it has drawn. */
  constructor(shared: Record<string, THREE.IUniform>, private readonly under: THREE.WebGLRenderTarget) {
    this.target = new THREE.WebGLRenderTarget(4, 4, {
      type: THREE.HalfFloatType,
      count: 2,
      depthBuffer: true,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    const depth = new THREE.DepthTexture(SHADE * 2, SHADE, THREE.UnsignedIntType);
    depth.minFilter = depth.magFilter = THREE.NearestFilter;
    this.shadeTarget = new THREE.WebGLRenderTarget(SHADE * 2, SHADE, { depthBuffer: true, depthTexture: depth, generateMipmaps: false });
    const taken = this.mask.uTaken.value;
    taken.minFilter = taken.magFilter = THREE.LinearFilter;
    taken.unpackAlignment = 1;
    this.own.uUnder.value = under.textures[0];
    this.own.uUnderB.value = under.textures[1];
    this.own.uShade.value = depth;
    const make = (vertexShader: string, fragmentShader: string, depthOnly = false) =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        defines: { ...(shared.uSkyC ? { SKY_TABLE: "" } : {}), ...(depthOnly ? { DEPTH_ONLY: "" } : {}) },
        vertexShader,
        fragmentShader: depthOnly ? depthFragment : fragmentShader,
        uniforms: { ...shared, ...this.own, uOff: { value: new THREE.Vector3() }, uTile: { value: new THREE.Vector4() }, uTileAt: { value: new THREE.Vector2() } },
        side: THREE.DoubleSide,
        blending: THREE.NoBlending,
        ...(depthOnly ? { colorWrite: false } : {}),
      });
    this.mats = {
      ground: make(groundVertex, groundFragment),
      part: make(partVertex, partFragment),
      tree: make(crownVertex, crownFragment),
      glow: make(glowVertex, glowFragment),
      groundDepth: make(groundVertex, "", true),
      partDepth: make(partVertex, "", true),
      treeDepth: make(crownVertex, "", true),
    };
    this.far = new FarTown({ ...shared, ...this.own });
    const g = this.mats.glow;
    g.transparent = true;
    g.depthWrite = false;
    g.blending = THREE.CustomBlending;
    g.blendEquation = THREE.AddEquation;
    g.blendSrc = g.blendDst = THREE.OneFactor;
    this.shapes = Object.fromEntries(SHAPES.map((s) => [s, shapeOf(s)])) as Record<Shape, THREE.BufferGeometry>;
    this.crown = crownShape();
    this.card = new THREE.BufferGeometry();
    this.card.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.card.setIndex([0, 1, 2, 0, 2, 3]);
    const tri = new THREE.BufferGeometry();
    tri.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const cover = new THREE.Mesh(
      tri,
      new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: shaftVertexShader, fragmentShader: underFragment, uniforms: this.own, depthTest: false, depthWrite: false, blending: THREE.NoBlending }),
    );
    cover.frustumCulled = false;
    this.underScene.add(cover);
  }

  get active(): boolean {
    return this.plan !== null;
  }

  /** Other towns and roads, or another part of the map. */
  set(towns: readonly TownSpec[], roads: readonly RoadSpec[], site: TownSite | null): void {
    const key = site ? JSON.stringify([towns, roads, site.mapW, site.mapH, site.offX, site.offZ, site.spanX, site.spanZ]) : "";
    if (site && this.plan && key === this.key && site.shape === this.site?.shape) {
      // Only the climate is another one.
      this.site = site;
      this.ground = site.ground;
      this.own.uTurf.value.set(...site.turf);
      return;
    }
    this.clear();
    this.key = key;
    if (!site || (!towns.length && !roads.length)) return;
    // The plan counts from the middle of the view, so all of it lies where the land does.
    const shift = <T extends { x: number; y: number }>(p: T): T => ({ ...p, x: p.x - site.offX / site.mapW, y: p.y + site.offZ / site.mapH });
    this.towns = towns.map(shift);
    this.roads = roads.map((r) => ({ ...r, points: r.points.map(shift) }));
    this.ground = site.ground;
    this.site = site;
    this.own.uTurf.value.set(...site.turf);
    // Streets past the edge of the view are left out below; the plan itself needs the whole map.
    const plan = planRoads(this.towns, this.roads, site.mapW, site.mapH, site.ground);
    this.plan = plan;
    this.harm = new TownHarm(this.towns, plan.cells);
    this.harm.setPace(this.pace, this.time);
    this.mapHarm();
    const inside = (x: number, z: number) => Math.abs(x) < site.spanX / 2 && Math.abs(z) < site.spanZ / 2;
    const at = (x: number, z: number): Piece => {
      const i = Math.floor(x / SIDE);
      const j = Math.floor(z / SIDE);
      const key = `${i},${j}`;
      let p = this.pieces.get(key);
      if (!p) this.pieces.set(key, (p = { key, id: this.pieces.size, x: (i + 0.5) * SIDE, z: (j + 0.5) * SIDE, cells: [], runs: [], nodes: [] }));
      return p;
    };
    for (const c of plan.cells) if (inside(c.x, c.z)) at(c.x, c.z).cells.push(c);
    plan.nodes.forEach((n, k) => inside(n.x, n.z) && n.arms.length && at(n.x, n.z).nodes.push(k));
    plan.edges.forEach((e, k) => {
      const all = sections(e);
      let run: Run | null = null;
      let home: Piece | null = null;
      for (let i = 0; i + 1 < all.length; i++) {
        const x = (all[i].x + all[i + 1].x) / 2;
        const z = (all[i].z + all[i + 1].z) / 2;
        const p = inside(x, z) ? at(x, z) : null;
        if (p !== home || !run) {
          run = p ? { edge: k, from: i, to: i + 1 } : null;
          if (p && run) p.runs.push(run);
          home = p;
        } else run.to = i + 1;
      }
    });
    this.far.set(plan, this.pieces.values(), site.ground, this.harm, inside);
  }

  clear(): void {
    for (const c of this.chunks.values()) this.drop(c);
    this.chunks.clear();
    this.far.clear();
    this.pieces.clear();
    this.blocks.clear();
    this.plan = null;
    this.harm = null;
    this.mapHarm();
    this.mask.uTakenAt.value.z = 0;
    this.shadeStale = true;
  }

  // Storms --------------------------------------------------------------------

  /** Maps for the shaders, as large as the towns need. */
  private mapHarm(): void {
    const o = this.own;
    for (const u of [o.uHarm, o.uWires, o.uPower]) {
      u.value?.dispose();
      u.value = null;
    }
    this.harmRev = -1;
    const h = this.harm;
    // Something must be bound even where there is no town.
    const make = (data: Float32Array | Uint8Array, w: number, n: number, format: THREE.PixelFormat, type: THREE.TextureDataType) => {
      const t = new THREE.DataTexture(data as Float32Array<ArrayBuffer>, w, n, format, type);
      t.needsUpdate = true;
      return t;
    };
    const wires = new Uint8Array(2 * (h ? h.wires.length : 1));
    h?.wires.forEach((w, k) => {
      wires[k * 2] = w & 255;
      wires[k * 2 + 1] = w >> 8;
    });
    o.uHarm.value = make(h?.data ?? new Float32Array(4), h?.width ?? 1, h?.height ?? 1, THREE.RGBAFormat, THREE.FloatType);
    o.uWires.value = make(wires, h?.width ?? 1, h?.height ?? 1, THREE.RGFormat, THREE.UnsignedByteType);
    o.uPower.value = make(new Float32Array((h?.circuits.length ?? 0) + 1).fill(1), (h?.circuits.length ?? 0) + 1, 1, THREE.RedFormat, THREE.FloatType);
    o.uMend.value.set(0, 0, 0, 0);
  }

  /** What storms do; null makes everything whole again. */
  setStorm(storm: TownView["storm"]): void {
    if (!storm) this.calm();
    this.storm = storm;
  }

  /** A new start: nothing has happened yet. */
  calm(): void {
    this.storm = null;
    this.harm?.clear();
  }

  setPace(pace: RepairPace): void {
    this.pace = pace;
    this.harm?.setPace(pace, this.time);
  }

  /** Time of the run, s. */
  setTime(t: number): void {
    this.time = t;
  }

  /** What is broken and dark, town by town. */
  state(): TownState[] {
    return this.harm?.state(this.towns, this.time) ?? [];
  }

  /** Whether a planted tree here has been replaced since it was broken. */
  replanted(x: number, z: number): boolean {
    return !!this.harm?.hurt && this.harm.at(x, z, this.time).done >= 1;
  }

  private debrisOf(c: Chunk, p: number[]): Drawn[] {
    return this.solid(c.piece, "box", p, Array.from({ length: p.length / PART }, (_, k) => k * PART), "small", 0);
  }

  private updateHarm(): void {
    const h = this.harm;
    if (!h) return;
    if (this.storm) h.update(this.storm, this.time);
    const o = this.own;
    if (this.harmRev !== h.rev) {
      this.harmRev = h.rev;
      o.uHarm.value!.needsUpdate = true;
      this.shadeStale = true;
    }
    let dark = 0;
    const power = o.uPower.value!.image.data as unknown as Float32Array;
    let changed = false;
    h.circuits.forEach((_, k) => {
      const on = h.hurt ? Math.min(1, h.power(k, this.time)) : 1;
      if (on < 1) dark = 1;
      if (Math.abs(power[k + 1] - on) > 1e-4) {
        power[k + 1] = on;
        changed = true;
      }
    });
    if (changed) o.uPower.value!.needsUpdate = true;
    o.uMend.value.set(this.time, h.longest, h.hurt ? 1 : 0, dark);
    this.litter();
  }

  /** Lays out debris round broken buildings near the viewer, one piece at a time. */
  private litter(): void {
    const h = this.harm!;
    const now = performance.now();
    if (now - this.litterMs < 120) return;
    for (const c of this.chunks.values()) {
      if (c.level > 0 || c.harmRev === h.rev) continue;
      this.litterMs = now;
      c.harmRev = h.rev;
      const at = (x: number, z: number) => h.fresh(x, z, this.time, LITTER);
      let sum = 0;
      if (h.hurt) for (let k = 0; k < c.footprints.length; k += 5) sum += at(c.footprints[k], c.footprints[k + 1]).gust;
      if (Math.abs(sum - c.litter) < 1) continue;
      c.litter = sum;
      this.scrap(c, c.debris);
      if (sum > 0) c.debris = this.debrisOf(c, layDebris(c.footprints, at, this.ground).parts.box);
      return;
    }
  }

  // What others ask -----------------------------------------------------------

  private readonly blocks = new Map<string, { trees: TownTree[]; footprints: number[] }>();
  /** Trees and walls of a piece, worked out even when it is not drawn. */
  private standing(x: number, z: number): { trees: TownTree[]; footprints: number[] } | null {
    const key = `${Math.floor(x / SIDE)},${Math.floor(z / SIDE)}`;
    const piece = this.pieces.get(key);
    if (!piece) return null;
    let b = this.blocks.get(key);
    if (!b) {
      const built = this.fill(piece, null);
      b = { trees: built.trees, footprints: built.footprints };
      this.blocks.set(key, b);
      if (this.blocks.size > 40) this.blocks.delete(this.blocks.keys().next().value!);
    }
    return b;
  }

  /** Town land or road here: nothing grows wild on it. */
  taken(x: number, z: number): boolean {
    const plan = this.plan;
    if (!plan) return false;
    if (plan.clear(x, z, 5) < 3) return true;
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (const c of this.pieces.get(`${Math.floor(x / SIDE) + i},${Math.floor(z / SIDE) + j}`)?.cells ?? []) {
          const dx = x - c.x;
          const dz = z - c.z;
          const reach = 0.75 * Math.max(c.w, c.h);
          if (Math.abs(dx) < reach && Math.abs(dz) < reach && within(c, x, z)) return true;
        }
    return false;
  }

  /** Keeps the map of where no grass grows round the viewer. */
  private updateMask(x: number, z: number): void {
    const at = this.mask.uTakenAt.value;
    const h = MASK_SIDE / 2;
    if (at.z > 0 && Math.hypot(at.x + h - x, at.y + h - z) < 14) return;
    const step = MASK_SIDE / MASK;
    const x0 = Math.round((x - h) / step) * step;
    const z0 = Math.round((z - h) / step) * step;
    const t = this.mask.uTaken.value;
    const d = t.image.data as Uint8Array;
    for (let j = 0; j < MASK; j++) for (let i = 0; i < MASK; i++) d[i + MASK * j] = this.taken(x0 + (i + 0.5) * step, z0 + (j + 0.5) * step) ? 255 : 0;
    t.needsUpdate = true;
    at.set(x0, z0, MASK_SIDE);
  }

  /** Planted trees in a square, for Plants to draw near the viewer. */
  treesIn(x: number, z: number, side: number): TownTree[] {
    const out: TownTree[] = [];
    const seen = new Set<unknown>();
    // Cells reach past the piece their middle lies in.
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const b = this.standing(x + side / 2 + i * SIDE, z + side / 2 + j * SIDE);
        if (!b || seen.has(b)) continue;
        seen.add(b);
        for (const t of b.trees) if (t.x >= x && t.x < x + side && t.z >= z && t.z < z + side) out.push(t);
      }
    return out;
  }

  /** A street at the rim of the largest town in view; null when there is no town. */
  outskirts(spanX: number, spanZ: number): { x: number; z: number; midX: number; midZ: number } | null {
    const { site } = this;
    if (!site) return null;
    let best: { x: number; z: number; midX: number; midZ: number } | null = null;
    let most = 0;
    this.towns.forEach((t, k) => {
      const midX = (t.x - 0.5) * site.mapW;
      const midZ = (0.5 - t.y) * site.mapH;
      if (t.radius <= most || Math.abs(midX) > spanX / 2 || Math.abs(midZ) > spanZ / 2) return;
      let off = Infinity;
      for (const n of this.plan!.nodes) {
        // Some way out, where the towers in the middle show over the houses.
        const d = Math.hypot(n.x - midX, n.z - (midZ + t.radius * 0.72));
        if (n.town !== k || n.arms.length < 3 || d >= off || Math.abs(n.x) > spanX / 2 || Math.abs(n.z) > spanZ / 2) continue;
        off = d;
        best = { x: n.x, z: n.z, midX, midZ };
        most = t.radius;
      }
    });
    return best;
  }

  /** How built-up it is round here, 0 open country to 1 among houses. */
  builtAt(x: number, z: number): number {
    let houses = 0;
    const seen = new Set<object>();
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const f = this.standing(x + i * 220, z + j * 220)?.footprints;
        if (!f || seen.has(f)) continue;
        seen.add(f);
        for (let k = 0; k < f.length; k += 5) if (Math.hypot(x - f[k], z - f[k + 1]) < 220) houses++;
      }
    return Math.min(1, houses / 24);
  }

  /** The nearest place outside a building. */
  outdoors(x: number, z: number): [number, number] {
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const f = this.standing(x + i * SIDE, z + j * SIDE)?.footprints ?? [];
        for (let k = 0; k < f.length; k += 5) {
          const dx = x - f[k];
          const dz = z - f[k + 1];
          const c = Math.cos(f[k + 4]);
          const s = Math.sin(f[k + 4]);
          if (Math.abs(dx * c + dz * s) > f[k + 2] + 1 || Math.abs(dz * c - dx * s) > f[k + 3] + 1) continue;
          let best: [number, number] = [x, z];
          let near = Infinity;
          for (const n of this.plan?.nodes ?? []) {
            const d = Math.hypot(n.x - x, n.z - z);
            if (d < near && n.arms.length) {
              near = d;
              best = [n.x, n.z];
            }
          }
          return best;
        }
      }
    return [x, z];
  }

  /** The place itself, or the nearest one outside when it is within `gap` metres of a wall or inside a building. */
  keepOut(x: number, z: number, gap: number): [number, number] {
    // Out of one house can be into the next.
    for (let pass = 0; pass < 3; pass++) {
      const from = [x, z];
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++) {
          const f = this.standing(from[0] + i * SIDE, from[1] + j * SIDE)?.footprints ?? [];
          for (let k = 0; k < f.length; k += 5) {
            const dx = x - f[k];
            const dz = z - f[k + 1];
            const reach = f[k + 2] + f[k + 3] + 2 * gap;
            if (Math.abs(dx) > reach || Math.abs(dz) > reach) continue;
            const c = Math.cos(f[k + 4]);
            const s = Math.sin(f[k + 4]);
            let a = dx * c + dz * s;
            let b = dz * c - dx * s;
            const inA = f[k + 2] + gap - Math.abs(a);
            const inB = f[k + 3] + gap - Math.abs(b);
            if (inA <= 0 || inB <= 0) continue;
            if (inA < inB) a += inA * (a < 0 ? -1 : 1);
            else b += inB * (b < 0 ? -1 : 1);
            x = f[k] + a * c - b * s;
            z = f[k + 1] + a * s + b * c;
          }
        }
      if (x === from[0] && z === from[1]) break;
    }
    return [x, z];
  }

  // Building ------------------------------------------------------------------

  /** Everything in a piece; `mesh` also gets the ground when there is one. */
  private fill(piece: Piece, mesh: GroundMesh | null, glows: Glow[] = [], far = false): Built {
    const plan = this.plan!;
    const built = emptyBuilt();
    for (const c of piece.cells) buildCell(c, { town: this.towns[c.town], ground: this.ground, clear: plan.clear }, built);
    if (far) return built;
    const o = { mesh: mesh ?? new GroundMesh(piece.x, piece.z), built, glows, ground: this.ground };
    for (const r of piece.runs) layEdge(plan, r.edge, r.from, r.to, this.towns, o);
    if (mesh) for (const n of piece.nodes) layNode(plan, n, o);
    return built;
  }

  /** Puts a mesh of a piece in the scene. */
  private place(piece: Piece, g: THREE.BufferGeometry, main: THREE.Material, depth: THREE.Material | null, sort: Drawn["sort"], count: number, tall = count): Drawn {
    const m = new THREE.Mesh(g, main);
    m.frustumCulled = false;
    const h = this.harm;
    const t = h?.tileAt(piece.x, piece.z, SIDE / 2) ?? null;
    m.onBeforeRender = (_r, _s, _c, _g, material) => {
      const u = (material as THREE.ShaderMaterial).uniforms;
      (u.uOff.value as THREE.Vector3).set(piece.x, 0, piece.z).add(this.origin);
      const tile = u.uTile.value as THREE.Vector4;
      if (t && h) {
        tile.set(t.x + this.origin.x, t.z + this.origin.z, 1 / t.cell, h.side);
        (u.uTileAt.value as THREE.Vector2).set(t.col, t.row);
      } else tile.w = 0;
      (material as THREE.ShaderMaterial).uniformsNeedUpdate = true;
    };
    (sort === "glow" ? this.glowScene : this.scene).add(m);
    return { mesh: m, main, depth, sort, count, tall };
  }

  /** Solids as copies of one shape. `q`: where each of them starts in `p`. */
  private solid(piece: Piece, shape: Shape, p: readonly number[], list: readonly number[], sort: "big" | "small", tallest: number): Drawn[] {
    if (!list.length) return [];
    const v = new Float32Array(list.length * PART);
    list.forEach((q, k) => {
      for (let i = 0; i < PART; i++) v[k * PART + i] = p[q + i];
      for (const i of [0, 12]) {
        v[k * PART + i] -= piece.x;
        v[k * PART + i + (i ? 1 : 2)] -= piece.z;
      }
    });
    const g = copies(this.shapes[shape], list.length);
    const data = new THREE.InstancedInterleavedBuffer(v, PART);
    ["iAt", "iSize", "iLook", "iFoot"].forEach((name, k) => g.setAttribute(name, new THREE.InterleavedBufferAttribute(data, 4, 4 * k)));
    return [this.place(piece, g, this.mats.part, this.mats.partDepth, sort, list.length, tallest)];
  }

  private build(piece: Piece, level: number): Chunk {
    const items: Drawn[] = [];
    let low = 1e9;
    let high = -1e9;
    const mesh = new GroundMesh(piece.x, piece.z);
    const glows: Glow[] = [];
    const built = this.fill(piece, mesh, glows);
    for (const p of built.patches) if (level === 0 || p.layer === 0 || p.kind === 24) layPatch(mesh, p, this.ground);
    const add = (...a: Parameters<TownView["place"]> extends [Piece, ...infer R] ? R : never) => items.push(this.place(piece, ...a));
    if (mesh.index.length) {
      const data = new THREE.InterleavedBuffer(Float32Array.from(mesh.v), GROUND_VERTEX);
      const g = new THREE.BufferGeometry();
      const at = (name: string, size: number, off: number) => g.setAttribute(name, new THREE.InterleavedBufferAttribute(data, size, off));
      at("position", 3, 0);
      at("normal", 3, 3);
      at("aAt", 4, 6);
      at("aRoad", 4, 10);
      at("aMore", 4, 14);
      g.setIndex(new THREE.BufferAttribute(Uint32Array.from(mesh.index), 1));
      add(g, this.mats.ground, this.mats.groundDepth, "ground", mesh.index.length);
      for (let q = 1; q < mesh.v.length; q += GROUND_VERTEX) {
        low = Math.min(low, mesh.v[q]);
        high = Math.max(high, mesh.v[q]);
      }
    }
    for (const s of SHAPES) {
      const p = built.parts[s];
      const big: number[] = [];
      const small: number[] = [];
      for (let q = 0; q < p.length; q += PART) {
        const [w, h, d] = [p[q + 4], p[q + 5], p[q + 6]];
        (w * h * d > 34 && Math.min(w, d) > 1.2 ? big : small).push(q);
        low = Math.min(low, p[q + 1]);
        high = Math.max(high, p[q + 1] + h);
      }
      items.push(...this.solid(piece, s, p, big, "big", 0));
      if (level === 0) items.push(...this.solid(piece, s, p, small, "small", 0));
    }
    if (built.trees.length) {
      // Any first part of the list is spread over the whole piece.
      const list = built.trees.map((t, k) => ({ t, r: (k * 0.618034) % 1 })).sort((a, b) => a.r - b.r);
      const v = new Float32Array(list.length * 4);
      const seeds = new Float32Array(list.length);
      list.forEach(({ t }, k) => {
        v.set([t.x - piece.x, this.ground.height(t.x, t.z), t.z - piece.z, t.h], k * 4);
        seeds[k] = t.seed;
      });
      const g = copies(this.crown, list.length);
      g.setAttribute("iAt", new THREE.InstancedBufferAttribute(v, 4));
      g.setAttribute("iSeed", new THREE.InstancedBufferAttribute(seeds, 1));
      add(g, this.mats.tree, this.mats.treeDepth, "tree", list.length, Math.ceil(list.length * 0.4));
      low = Math.min(low, v[1]);
      high = Math.max(high, v[1] + 18);
    }
    if (glows.length) {
      const v = new Float32Array(glows.length * 4);
      const c = new Float32Array(glows.length * 3);
      const feet = new Float32Array(glows.length * 2);
      glows.forEach((l, k) => {
        v.set([l.x - piece.x, l.y, l.z - piece.z, l.size], k * 4);
        c.set(l.c, k * 3);
        feet.set([l.fx - piece.x, l.fz - piece.z], k * 2);
      });
      const g = copies(this.card, glows.length);
      g.setAttribute("iAt", new THREE.InstancedBufferAttribute(v, 4));
      g.setAttribute("iTone", new THREE.InstancedBufferAttribute(c, 3));
      g.setAttribute("iFoot", new THREE.InstancedBufferAttribute(feet, 2));
      add(g, this.mats.glow, null, "glow", glows.length);
    }
    this.shadeStale = true;
    return { piece, level, items, low, high, trees: built.trees, footprints: built.footprints, debris: [], litter: 0, harmRev: -1 };
  }

  /** From a place in the plan to the viewer. */
  private readonly origin = new THREE.Vector3();

  private scrap(c: Chunk, what: Drawn[]): void {
    for (const i of what) {
      i.mesh.removeFromParent();
      i.mesh.geometry.dispose();
    }
    if (what === c.debris) c.debris = [];
    else c.items = [];
    this.shadeStale = true;
  }

  private drop(c: Chunk): void {
    this.scrap(c, c.items);
    this.scrap(c, c.debris);
  }

  /** Builds what has come near, for `ms` milliseconds. */
  private stream(x: number, z: number, high: number, ms: number): void {
    const start = performance.now();
    const want: { p: Piece; d: number; level: number }[] = [];
    for (const p of this.pieces.values()) {
      const d = Math.hypot(Math.max(0, Math.hypot(p.x - x, p.z - z) - SIDE * 0.7), high);
      const have = this.chunks.get(p.key);
      if (d > MIDDLE * (have ? 1.1 : 1)) {
        if (have) {
          this.drop(have);
          this.chunks.delete(p.key);
        }
        continue;
      }
      const slack = have ? 1.12 : 1;
      const level = d < FULL * (have?.level === 0 ? slack : 1) ? 0 : 1;
      if (!have || have.level !== level) want.push({ p, d, level });
    }
    if (!want.length) return;
    want.sort((a, b) => a.d - b.d);
    for (const w of want) {
      const old = this.chunks.get(w.p.key);
      const next = this.build(w.p, w.level);
      if (old) this.drop(old);
      this.chunks.set(w.p.key, next);
      if (performance.now() - start > ms) break;
    }
  }

  /** The far picture first, which is quickly ready; the detailed one follows when it is. */
  private compile(renderer: THREE.WebGLRenderer): void {
    this.building = true;
    const probe = new THREE.Scene();
    for (const m of Object.values(this.mats)) probe.add(new THREE.Mesh(this.card, m));
    const far = () => (this.ready = true);
    const near = () => (this.nearReady = this.ready = true);
    void Promise.all([this.far.compile(renderer, this.cam), renderer.compileAsync(this.underScene, this.cam)]).then(far, far);
    void renderer.compileAsync(probe, this.cam).then(near, near);
  }

  // Drawing -------------------------------------------------------------------

  /** Chooses what to draw. Without a frustum: everything round the viewer, for shadows. */
  private pick(f: THREE.Frustum | null, cam: THREE.Vector3, reach: number, depth: boolean): number {
    let shown = 0;
    for (const c of this.chunks.values()) {
      const dx = c.piece.x - cam.x;
      const dz = c.piece.z - cam.z;
      const near = Math.max(0, Math.hypot(dx, dz) - SIDE * 0.75);
      let seen = near < reach;
      if (seen && f) {
        this.ball.center.set(dx, (c.low + c.high) / 2 + this.origin.y, dz);
        this.ball.radius = Math.hypot(SIDE * 0.95, (c.high - c.low) / 2);
        seen = f.intersectsSphere(this.ball);
      }
      for (const i of [...c.items, ...c.debris]) {
        let on = seen;
        if (i.sort === "small") on &&= near < (depth ? 260 : SMALL);
        if (depth) on &&= i.depth !== null;
        if (i.sort === "glow") on &&= this.own.uNight.value > 0.01 || near < 1500;
        const g = i.mesh.geometry as THREE.InstancedBufferGeometry;
        if (i.sort === "tree") g.instanceCount = near > 2600 ? i.tall : i.count;
        i.mesh.visible = on;
        i.mesh.material = depth && i.depth ? i.depth : i.main;
        // Near things first, so what they hide is not worked out.
        i.mesh.renderOrder = (i.sort === "ground" ? 1e6 : i.sort === "tree" ? 2e6 : 0) + near;
        if (on) shown++;
      }
    }
    return shown;
  }

  private drawShade(renderer: THREE.WebGLRenderer, v: TownFrame): void {
    const p = v.camera.position;
    const at = this.own.uShadeAt.value;
    const low = v.sun.y < 0.015;
    if (low || p.y - v.floor > 9000) {
      at.w = 0;
      return;
    }
    const now = performance.now();
    const moved = Number.isNaN(this.shadeAt.x) || this.shadeAt.distanceTo(p) > 45 || this.shadeSun.distanceToSquared(v.sun) > 3e-6;
    if ((moved || this.shadeStale) && (now - this.shadeMs > 180 || at.w < 0.5)) {
      this.shadeMs = now;
      this.shadeStale = false;
      this.shadeAt.copy(p);
      this.shadeSun.copy(v.sun);
      const side = new THREE.Vector3(v.sun.z, 0, -v.sun.x).normalize();
      if (side.lengthSq() < 0.5) side.set(1, 0, 0);
      const up = new THREE.Vector3().crossVectors(v.sun, side).normalize();
      const auto = renderer.autoClear;
      renderer.autoClear = false;
      this.shadeTarget.viewport.set(0, 0, SHADE * 2, SHADE);
      renderer.setRenderTarget(this.shadeTarget);
      renderer.clear(true, true, false);
      for (let k = 0; k < 2; k++) {
        const r = SHADE_WIDE[k];
        // Round a point on the ground below the viewer.
        const mid = new THREE.Vector3(0, v.floor - p.y + this.ground.height(p.x, p.z), 0);
        const deep = r * 1.4 + 900;
        const m = this.own.uShadeM.value[k];
        m.set(
          side.x / r, side.y / r, side.z / r, -side.dot(mid) / r,
          up.x / r, up.y / r, up.z / r, -up.dot(mid) / r,
          -v.sun.x / deep, -v.sun.y / deep, -v.sun.z / deep, v.sun.dot(mid) / deep,
          0, 0, 0, 1,
        );
        this.own.uFrom.value.copy(m);
        this.shadeTarget.viewport.set(k * SHADE, 0, SHADE, SHADE);
        renderer.setRenderTarget(this.shadeTarget);
        this.pick(null, p, r * 1.5, true);
        for (const c of this.chunks.values()) for (const i of [...c.items, ...c.debris]) if (k === 1 && i.sort === "small") i.mesh.visible = false;
        renderer.render(this.scene, this.shadeCam);
      }
      renderer.autoClear = auto;
    }
    at.set(p.x - this.shadeAt.x, p.y - this.shadeAt.y, p.z - this.shadeAt.z, 1);
  }

  /** Draws the towns over the land. False: there was nothing to draw, and the land is to be used as it is. */
  render(renderer: THREE.WebGLRenderer, v: TownFrame): boolean {
    this.drawn = 0;
    if (!this.plan) return false;
    const p = v.camera.position;
    this.origin.set(-p.x, v.floor - p.y, -p.z);
    // The first look may take a little longer than what comes near later.
    const few = this.chunks.size < 6;
    this.stream(p.x, p.z, Math.max(0, v.agl), few ? 60 : 5);
    this.far.build(p.x, p.z, (q) => this.fill(q as Piece, null, [], true), few ? 12 : 3);
    this.updateHarm();
    if (!this.building) this.compile(renderer);
    if (v.agl < 45) this.updateMask(p.x, p.z);
    if (!this.ready) return false;
    const cam = this.cam;
    cam.fov = v.camera.fov;
    cam.aspect = v.size.x / Math.max(1, v.size.y);
    // Seen from high up nothing is near, and a far first distance keeps layers apart.
    cam.near = Math.max(0.35, v.agl > 60 ? v.agl * 0.15 : 0.35);
    cam.far = 250000;
    cam.position.set(0, 0, 0);
    cam.quaternion.copy(v.camera.quaternion);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const o = this.own;
    o.uNight.value = 1 - THREE.MathUtils.smoothstep(v.sun.y, -0.06, 0.06);
    o.uNear.value = v.plants;
    o.uFlash.value.set(...v.flash);
    o.uShake.value.set((2 * v.jitter.x) / v.size.x, (2 * v.jitter.y) / v.size.y);
    o.uRight.value.copy(v.right);
    o.uUp.value.copy(v.up);
    o.uPixel.value = (2 * Math.tan((v.camera.fov * Math.PI) / 360)) / Math.max(1, v.size.y);
    // What has no detail yet, or never will, is left to the far picture.
    let gap = 1500;
    for (const q of this.pieces.values()) {
      const full = this.nearReady && this.chunks.has(q.key);
      this.far.mark(q.id, full);
      if (!full && q.cells.length) gap = Math.min(gap, Math.hypot(Math.max(0, Math.hypot(q.x - p.x, q.z - p.z) - SIDE), v.agl));
    }
    const beyond = this.far.pick(this.frustum, this.origin, v.size);
    const close = this.nearReady && this.pick(this.frustum, p, MIDDLE * 1.3, false) > 0;
    if (!beyond && !close) return false;
    if (close) this.drawShade(renderer, v);
    this.drawn = beyond + (close ? this.pick(this.frustum, p, MIDDLE * 1.3, false) : 0);
    if (this.target.width !== this.under.width || this.target.height !== this.under.height) this.target.setSize(this.under.width, this.under.height);
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.target);
    renderer.clear(false, true, false);
    renderer.render(this.underScene, cam);
    if (beyond) {
      // A picture of its own, whose first distance is far off: else depths ten kilometres away could not be told apart.
      const near = cam.near;
      cam.near = Math.max(near, gap * 0.5);
      cam.updateProjectionMatrix();
      this.far.reach(SPLIT, 1e9);
      renderer.render(this.far.scene, cam);
      renderer.render(this.far.lineScene, cam);
      cam.near = near;
      cam.updateProjectionMatrix();
      renderer.clear(false, true, false);
    }
    if (close) renderer.render(this.scene, cam);
    if (beyond) {
      this.far.reach(0, SPLIT);
      renderer.render(this.far.lineScene, cam);
    }
    if (close) renderer.render(this.glowScene, cam);
    renderer.autoClear = auto;
    renderer.setRenderTarget(null);
    return true;
  }

  /** Only the depth of what is near, so that plants behind a house stay hidden. */
  hide(renderer: THREE.WebGLRenderer, cam: THREE.PerspectiveCamera, at: THREE.Vector3): void {
    if (!this.plan || !this.nearReady || !this.drawn) return;
    this.own.uFrom.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.pick(this.frustum, at, 1400, true);
    // The trees here are the plants themselves.
    for (const c of this.chunks.values()) for (const i of c.items) if (i.sort === "tree") i.mesh.visible = false;
    renderer.render(this.scene, cam);
  }

  dispose(): void {
    this.clear();
    this.target.dispose();
    this.mask.uTaken.value.dispose();
    for (const u of [this.own.uHarm, this.own.uWires, this.own.uPower]) u.value?.dispose();
    this.shadeTarget.depthTexture?.dispose();
    this.shadeTarget.dispose();
    this.far.dispose();
    for (const m of Object.values(this.mats)) m.dispose();
    for (const g of [...Object.values(this.shapes), this.crown, this.card]) g.dispose();
  }
}

/** Whether a place lies inside the four sides of a cell. */
function within(c: TownCell, x: number, z: number): boolean {
  const q = [c.at(0, 0), c.at(1, 0), c.at(1, 1), c.at(0, 1)];
  let sign = 0;
  for (let k = 0; k < 4; k++) {
    const [ax, az] = q[k];
    const [bx, bz] = q[(k + 1) % 4];
    const s = Math.sign((bx - ax) * (z - az) - (bz - az) * (x - ax));
    if (s === 0) continue;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function copies(shape: THREE.BufferGeometry, count: number): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  for (const [name, a] of Object.entries(shape.attributes)) g.setAttribute(name, a);
  g.setIndex(shape.index);
  g.instanceCount = count;
  return g;
}

type V3 = [number, number, number];
/** Solids one metre wide, high and deep, standing on the ground. */
function shapeOf(shape: Shape): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const index: number[] = [];
  const face = (n: V3, ...c: V3[]) => {
    const o = pos.length / 3;
    for (const v of c) {
      pos.push(...v);
      nor.push(...n);
    }
    for (let k = 2; k < c.length; k++) index.push(o, o + k - 1, o + k);
  };
  const h = 0.5;
  if (shape === "box") {
    face([0, 1, 0], [-h, 1, -h], [-h, 1, h], [h, 1, h], [h, 1, -h]);
    face([0, 0, -1], [-h, 0, -h], [-h, 1, -h], [h, 1, -h], [h, 0, -h]);
    face([0, 0, 1], [-h, 0, h], [h, 0, h], [h, 1, h], [-h, 1, h]);
    face([-1, 0, 0], [-h, 0, -h], [-h, 0, h], [-h, 1, h], [-h, 1, -h]);
    face([1, 0, 0], [h, 0, -h], [h, 1, -h], [h, 1, h], [h, 0, h]);
  } else if (shape === "gable") {
    face([0, 0.5, -1], [-h, 0, -h], [-h, 1, 0], [h, 1, 0], [h, 0, -h]);
    face([0, 0.5, 1], [-h, 0, h], [h, 0, h], [h, 1, 0], [-h, 1, 0]);
    face([-1, 0, 0], [-h, 0, -h], [-h, 0, h], [-h, 1, 0]);
    face([1, 0, 0], [h, 0, -h], [h, 1, 0], [h, 0, h]);
    face([0, -1, 0], [-h, 0, -h], [h, 0, -h], [h, 0, h], [-h, 0, h]);
  } else if (shape === "hip") {
    const r = 0.17;
    face([0, 0.5, -1], [-h, 0, -h], [-r, 1, 0], [r, 1, 0], [h, 0, -h]);
    face([0, 0.5, 1], [-h, 0, h], [h, 0, h], [r, 1, 0], [-r, 1, 0]);
    face([-1, h - r, 0], [-h, 0, -h], [-h, 0, h], [-r, 1, 0]);
    face([1, h - r, 0], [h, 0, -h], [r, 1, 0], [h, 0, h]);
    face([0, -1, 0], [-h, 0, -h], [h, 0, -h], [h, 0, h], [-h, 0, h]);
  } else if (shape === "taper") {
    const t = 0.36;
    const lean = h - t;
    face([0, 1, 0], [-t, 1, -t], [-t, 1, t], [t, 1, t], [t, 1, -t]);
    face([0, lean, -1], [-h, 0, -h], [-t, 1, -t], [t, 1, -t], [h, 0, -h]);
    face([0, lean, 1], [-h, 0, h], [h, 0, h], [t, 1, t], [-t, 1, t]);
    face([-1, lean, 0], [-h, 0, -h], [-h, 0, h], [-t, 1, t], [-t, 1, -t]);
    face([1, lean, 0], [h, 0, -h], [t, 1, -t], [t, 1, t], [h, 0, h]);
  } else {
    const N = 14;
    const top: V3[] = [];
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      const b = ((k + 1) / N) * Math.PI * 2;
      const m = (a + b) / 2;
      const p = (q: number, y: number): V3 => [Math.cos(q) * h, y, Math.sin(q) * h];
      face([Math.cos(m), 0, Math.sin(m)], p(a, 0), p(a, 1), p(b, 1), p(b, 0));
      top.push(p(a, 1));
    }
    face([0, 1, 0], ...top.reverse());
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(pos), 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Float32Array.from(nor), 3));
  g.setIndex(index);
  return g;
}

/** A tree one metre high, for further off than Plants draws them: lumps of leaves on a trunk. uv.x is 1 for the trunk. */
function crownShape(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const lump = (cx: number, cy: number, cz: number, r: number, k: number) => {
    const s = new THREE.IcosahedronGeometry(1, 0);
    const p = s.getAttribute("position");
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      const w = r * (1 + 0.16 * Math.sin(x * 5.1 + k) * Math.cos(z * 4.3 + y * 3.7 + k));
      pos.push(cx + x * w, cy + y * w * 0.9, cz + z * w);
      const l = Math.hypot(cx * 1.5 + x, y + 0.25, cz * 1.5 + z) || 1;
      nor.push((cx * 1.5 + x) / l, (y + 0.25) / l, (cz * 1.5 + z) / l);
      uv.push(0, 0);
    }
    s.dispose();
  };
  lump(0.03, 0.66, 0.02, 0.33, 1);
  lump(-0.06, 0.48, -0.05, 0.29, 3);
  for (let k = 0; k < 4; k += 2) {
    const p = (q: number, y: number): V3 => [Math.cos((q * Math.PI) / 2) * 0.025, y, Math.sin((q * Math.PI) / 2) * 0.025];
    for (const v of [p(k, -0.03), p(k, 0.45), p(k + 1, 0.45), p(k, -0.03), p(k + 1, 0.45), p(k + 1, -0.03)]) {
      pos.push(...v);
      nor.push(v[0] * 40, 0, v[2] * 40);
      uv.push(1, 0);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(pos), 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Float32Array.from(nor), 3));
  g.setAttribute("uv", new THREE.BufferAttribute(Float32Array.from(uv), 2));
  return g;
}
