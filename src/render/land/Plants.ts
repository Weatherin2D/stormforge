/**
 * Trees, long grass and flowers around the viewer, drawn as real shapes over the finished picture.
 *
 * Trees stand in square blocks that are grown once, a few per frame, and kept while they are near.
 * Grass needs no list at all: the graphics card works out what grows in each small square round the viewer.
 */
import * as THREE from "three";
import { shaftVertexShader } from "../shaft/shaftShader";
import type { PlantMask } from "../fx/plantMask";
import { type PathLine, type StormMarks } from "../../sim/damage";
import { TreeHarms, type BlockHarm } from "./treeHarms";
import { BLOCK, TREE_KINDS, farShape, growBlock, leafTexture, nearShape, tuftShape, type BlockTrees, type Growth, type TreeKind } from "./plantShapes";
import { hillFragment, hillVertex, layFragment, treeFragment, treeVertex, tuftFragment, tuftVertex } from "./plantShader";

/** Trees change to their simple shape this far away, m. */
const NEAR = 88;
/** Farthest single trees, m. The ground shader draws closed woodland beyond. */
export const TREE_REACH = 1300;
/** Share of the far trees drawn in each step of thinning. */
const THIN = [1, 0.58, 0.32];
/** Plants are not drawn from higher up than this, m over the ground. */
const HIGHEST = 1100;
/** Tufts: side of a square (m), squares across, first and last distance (m). */
const RINGS: [number, number, number, number][] = [
  [0.36, 84, 0, 15],
  [0.8, 86, 14, 34],
  [2.0, 88, 32, 87],
];

interface Block {
  x: number;
  z: number;
  low: number;
  high: number;
  trees: BlockTrees;
  far: Partial<Record<TreeKind, THREE.Mesh>>;
  near: Partial<Record<TreeKind, THREE.Mesh>>;
  harm: BlockHarm;
}

export interface PlantView {
  camera: THREE.PerspectiveCamera;
  fwd: THREE.Vector3;
  /** Height of the viewer over the ground, m. */
  agl: number;
  /** World y of the lowest ground. */
  floor: number;
  width: number;
  height: number;
  /** Light of nearby lightning, with its colour. */
  flash: readonly [number, number, number];
  /** 1: everything; lower on a computer that cannot keep up. */
  quality: number;
  /** Draws the depth of whatever else stands on the land, so that it hides the plants behind it. */
  hide?: (renderer: THREE.WebGLRenderer, cam: THREE.PerspectiveCamera) => void;
}

export class Plants {
  visible = true;
  private land: Growth | null = null;
  private readonly harms = new TreeHarms();
  private readonly blocks = new Map<string, Block>();
  private readonly scene = new THREE.Scene();
  private readonly layScene = new THREE.Scene();
  private readonly cam = new THREE.PerspectiveCamera(68, 1, 0.1, 3000);
  private readonly target: THREE.WebGLRenderTarget;
  private shapes: { near: Record<TreeKind, THREE.InstancedBufferGeometry>; far: Record<TreeKind, THREE.InstancedBufferGeometry> } | null = null;
  private nearMat!: THREE.ShaderMaterial;
  /** Far trees in three steps of thinning, each with wider trees for the ones left out. */
  private farMats: THREE.ShaderMaterial[] = [];
  private tufts: THREE.Mesh[] = [];
  private layMesh!: THREE.Mesh;
  private ready = false;
  private building = false;
  private readonly frustum = new THREE.Frustum();
  private readonly matrix = new THREE.Matrix4();
  private readonly ball = new THREE.Sphere();
  private readonly own = {
    uLeaf: { value: null as THREE.Texture | null },
    uOut: { value: new THREE.Vector2(1, 1) },
    uFwd: { value: new THREE.Vector3() },
    uFlash: { value: new THREE.Vector3() },
  };
  /** Trees and tufts in the last frame, for tests. */
  drawn = 0;

  /** `shared` are the uniforms of the land pass, so plants stand in the same light. */
  constructor(private readonly shared: Record<string, THREE.IUniform>, private readonly mask: PlantMask) {
    const depth = new THREE.DepthTexture(4, 4, THREE.UnsignedIntType);
    this.target = new THREE.WebGLRenderTarget(4, 4, { samples: 4, depthBuffer: true, depthTexture: depth, generateMipmaps: false });
    mask.uPl.value = this.target.texture;
    mask.uPd.value = depth;
  }

  /** What storms have done, or null while they do no damage: then every tree stands whole. */
  setDamage(storm: { lines: PathLine[]; marks: StormMarks | null; spanX: number; spanZ: number } | null): void {
    this.harms.set(storm);
  }

  /** Whether a broken tree at a place has been replaced since; null where nobody plants any. */
  setReplanted(f: ((x: number, z: number) => boolean) | null): void {
    this.harms.replanted = f;
  }

  /** How many trees lie or stand broken near the viewer, for tests. */
  damaged(): { down: number; stripped: number } {
    let down = 0;
    let stripped = 0;
    for (const b of this.blocks.values()) {
      for (const h of Object.values(b.harm.trees)) {
        for (let q = 0; q < h.now.length; q += 4) {
          if (h.now[q + 1] > 0) down++;
          if (h.now[q + 2] > 0.3) stripped++;
        }
      }
    }
    return { down, stripped };
  }

  /** Whether the trees round the viewer are drawn from this height, m over the ground. */
  shows(agl: number): boolean {
    return this.land !== null && this.visible && this.ready && agl <= HIGHEST;
  }

  setLand(land: Growth | null): void {
    for (const b of this.blocks.values()) this.drop(b);
    this.blocks.clear();
    this.land = land;
  }

  /** Builds shapes and shaders in the background the first time painted land is seen. */
  private build(renderer: THREE.WebGLRenderer): void {
    this.building = true;
    const each = (f: (k: TreeKind) => THREE.InstancedBufferGeometry) =>
      Object.fromEntries(TREE_KINDS.map((k) => [k, f(k)])) as Record<TreeKind, THREE.InstancedBufferGeometry>;
    this.shapes = { near: each(nearShape), far: each(farShape) };
    this.own.uLeaf.value = leafTexture();
    const make = (vertexShader: string, fragmentShader: string, extra: Record<string, THREE.IUniform>, cutout: boolean, side: THREE.Side) =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        // The distance haze takes the sky's colour, so it needs the same table.
        defines: this.shared.uSkyC ? { SKY_TABLE: "" } : {},
        vertexShader,
        fragmentShader,
        uniforms: { ...this.shared, ...this.own, ...extra },
        side,
        alphaToCoverage: cutout,
        blending: THREE.NoBlending,
      });
    const tree = (near: boolean, wide: number) =>
      make(treeVertex, treeFragment, { uTree: { value: new THREE.Vector4(near ? 1 : 0, NEAR, TREE_REACH, wide) } }, near, THREE.DoubleSide);
    this.nearMat = tree(true, 1);
    this.farMats = THIN.map(() => tree(false, 1));

    const hills = new THREE.Mesh(hillShape(), make(hillVertex, hillFragment, {}, false, THREE.DoubleSide));
    (hills.material as THREE.ShaderMaterial).colorWrite = false;
    hills.frustumCulled = false;
    hills.renderOrder = -10;
    this.scene.add(hills);
    this.tufts = RINGS.map(([side, across, first, last]) => {
      const g = tuftShape();
      g.instanceCount = across * across;
      const mesh = new THREE.Mesh(g, make(tuftVertex, tuftFragment, { uTuft: { value: new THREE.Vector4(side, across, first, last) } }, true, THREE.DoubleSide));
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      this.scene.add(mesh);
      return mesh;
    });

    const tri = new THREE.BufferGeometry();
    tri.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.layMesh = new THREE.Mesh(
      tri,
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: shaftVertexShader,
        fragmentShader: layFragment,
        uniforms: { ...this.mask, uSrc: { value: this.target.texture }, uOpen: this.open },
        depthTest: false,
        depthWrite: false,
        transparent: true,
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
      }),
    );
    this.layMesh.frustumCulled = false;
    this.layScene.add(this.layMesh);

    // One sample tree of each sort, so every shader is built now and not when it is first needed.
    const sample = growSample();
    const probes = [this.nearMat, ...this.farMats].map((m) => {
      const mesh = new THREE.Mesh(withTrees(this.shapes!.far.conifer, sample, new THREE.InstancedBufferAttribute(new Float32Array(4), 4), 1), m);
      this.scene.add(mesh);
      return mesh;
    });
    const done = () => {
      for (const p of probes) {
        this.scene.remove(p);
        p.geometry.dispose();
      }
      this.ready = true;
    };
    void Promise.all([renderer.compileAsync(this.scene, this.cam), renderer.compileAsync(this.layScene, this.cam)]).then(done, done);
  }

  private drop(b: Block): void {
    for (const set of [b.far, b.near]) {
      for (const m of Object.values(set)) {
        this.scene.remove(m);
        m.geometry.dispose();
      }
    }
    b.far = {};
    b.near = {};
  }

  /** Grows blocks near the viewer, nearest first, for a couple of milliseconds a frame. */
  private grow(x: number, z: number, floor: number): void {
    const land = this.land!;
    const cx = Math.floor(x / BLOCK);
    const cz = Math.floor(z / BLOCK);
    const R = Math.ceil(TREE_REACH / BLOCK);
    for (const [key, b] of this.blocks) {
      if (Math.hypot(b.x + BLOCK / 2 - x, b.z + BLOCK / 2 - z) > TREE_REACH + BLOCK * 2.5) {
        this.drop(b);
        this.blocks.delete(key);
      }
    }
    const start = performance.now();
    for (const [dx, dz] of spiral(R)) {
      const bx = cx + dx;
      const bz = cz + dz;
      const key = `${bx},${bz}`;
      if (this.blocks.has(key)) continue;
      const px = bx * BLOCK;
      const pz = bz * BLOCK;
      if (Math.hypot(px + BLOCK / 2 - x, pz + BLOCK / 2 - z) > TREE_REACH + BLOCK * 0.7) continue;
      const trees = growBlock(land, bx, bz);
      let low = 1e9;
      let high = -1e9;
      for (const t of Object.values(trees)) {
        for (let q = 0; q < t.length; q += 8) {
          low = Math.min(low, t[q + 1]);
          high = Math.max(high, t[q + 1] + t[q + 3]);
        }
      }
      const harm = this.harms.make(px + BLOCK / 2, pz + BLOCK / 2, trees);
      const b: Block = { x: px, z: pz, low: low + floor, high: high + floor, trees, far: {}, near: {}, harm };
      for (const k of Object.keys(trees) as TreeKind[]) {
        const mesh = new THREE.Mesh(withTrees(this.shapes!.far[k], trees[k]!, harm.trees[k]!.attribute, Infinity), this.farMats[0]);
        mesh.frustumCulled = false;
        this.scene.add(mesh);
        b.far[k] = mesh;
      }
      this.blocks.set(key, b);
      if (performance.now() - start > 2.5) break;
    }
  }

  render(renderer: THREE.WebGLRenderer, v: PlantView): void {
    this.drawn = 0;
    this.mask.uPz.value.set(this.cam.near, this.cam.far, 0);
    if (!this.land || !this.visible || v.agl > HIGHEST) return;
    if (!this.building) this.build(renderer);
    if (!this.ready || !this.shapes) return;
    const p = v.camera.position;
    this.grow(p.x, p.z, v.floor);
    this.harms.update([...this.blocks.values()].map((b) => b.harm), this.shared.uTime.value as number);

    // The viewer is the origin, so places far from the middle of the map keep their precision.
    const cam = this.cam;
    cam.fov = v.camera.fov;
    cam.aspect = v.camera.aspect;
    cam.position.set(0, 0, 0);
    cam.quaternion.copy(v.camera.quaternion);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    this.own.uFwd.value.copy(v.fwd);
    this.own.uFlash.value.set(...v.flash);
    this.own.uOut.value.set(v.width, v.height);
    if (this.target.width !== v.width || this.target.height !== v.height) this.target.setSize(v.width, v.height);

    const q = Math.min(1, Math.max(0.35, v.quality));
    const thin = THIN.map((s) => s * q);
    // The trees that are left grow wider, so the wood stays as dense.
    this.farMats.forEach((m, i) => (m.uniforms.uTree.value as THREE.Vector4).setW(Math.pow(thin[i], -0.5)));
    for (const b of this.blocks.values()) {
      const mx = b.x + BLOCK / 2 - p.x;
      const mz = b.z + BLOCK / 2 - p.z;
      const flat = Math.hypot(mx, mz);
      const my = (b.low + b.high) / 2 - p.y;
      this.ball.center.set(mx, my, mz);
      this.ball.radius = Math.hypot(BLOCK * 0.75, (b.high - b.low) / 2) + 6;
      const seen = flat < TREE_REACH + BLOCK * 0.7 && this.frustum.intersectsSphere(this.ball);
      const nearest = flat - BLOCK * 0.75;
      // Far off, fewer and wider trees make the same wood.
      const step = nearest > 800 ? 2 : nearest > 400 ? 1 : 0;
      for (const k of Object.keys(b.trees) as TreeKind[]) {
        const all = b.trees[k]!.length / 8;
        const far = b.far[k]!;
        const small = k === "shrub";
        far.visible = seen && !(small && nearest > 500);
        if (far.visible) {
          far.material = this.farMats[step];
          const g = far.geometry as THREE.InstancedBufferGeometry;
          g.instanceCount = Math.max(1, Math.ceil(all * thin[step]));
          this.drawn += g.instanceCount;
        }
        let near = b.near[k];
        const wanted = seen && nearest < NEAR;
        if (wanted && !near) {
          near = new THREE.Mesh(withTrees(this.shapes.near[k], b.trees[k]!, b.harm.trees[k]!.attribute, Infinity, far.geometry), this.nearMat);
          near.frustumCulled = false;
          this.scene.add(near);
          b.near[k] = near;
        }
        if (near) near.visible = wanted;
      }
    }
    const low = v.agl < 40;
    this.tufts.forEach((t, i) => (t.visible = low && (i < 2 || q > 0.6)));

    renderer.setRenderTarget(this.target);
    const alpha = renderer.getClearAlpha();
    renderer.setClearAlpha(0);
    renderer.getClearColor(this.clear);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);
    if (v.hide) {
      const auto = renderer.autoClear;
      renderer.autoClear = false;
      v.hide(renderer, cam);
      renderer.render(this.scene, cam);
      renderer.autoClear = auto;
    } else renderer.render(this.scene, cam);
    renderer.setRenderTarget(null);
    renderer.setClearColor(this.clear, alpha);
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    const up = v.hide ? Math.tan((cam.fov * Math.PI) / 360) : 0;
    this.open.value.set(up * cam.aspect, up);
    this.mask.uPz.value.z = 1;
    renderer.render(this.layScene, cam);
    renderer.autoClear = auto;
  }

  private readonly clear = new THREE.Color();
  private readonly open = { value: new THREE.Vector2() };

  dispose(): void {
    this.setLand(null);
    this.mask.uPz.value.z = 0;
    this.target.depthTexture?.dispose();
    this.target.dispose();
    this.own.uLeaf.value?.dispose();
    for (const m of [this.nearMat, ...this.farMats]) m?.dispose();
    for (const t of this.tufts) {
      t.geometry.dispose();
      (t.material as THREE.Material).dispose();
    }
  }
}

/** A shape with its list of trees. The shape itself is shared; `like` shares the list of another one too. */
function withTrees(shape: THREE.InstancedBufferGeometry, trees: Float32Array, harm: THREE.InstancedBufferAttribute, count: number, like?: THREE.BufferGeometry): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  for (const [name, a] of Object.entries(shape.attributes)) g.setAttribute(name, a);
  g.setIndex(shape.index);
  g.setAttribute("iHarm", harm);
  if (like) {
    g.setAttribute("iAt", like.getAttribute("iAt"));
    g.setAttribute("iLook", like.getAttribute("iLook"));
  } else {
    const data = new THREE.InstancedInterleavedBuffer(trees, 8);
    g.setAttribute("iAt", new THREE.InterleavedBufferAttribute(data, 4, 0));
    g.setAttribute("iLook", new THREE.InterleavedBufferAttribute(data, 4, 4));
  }
  g.instanceCount = Math.min(count, trees.length / 8);
  return g;
}

function growSample(): Float32Array {
  return new Float32Array(8);
}

/** Rings of points round the viewer, closer together near by. */
function hillShape(): THREE.BufferGeometry {
  const around = 144;
  const rings = 52;
  const pos: number[] = [];
  const index: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const d = r === 0 ? 0 : 3 * Math.pow(TREE_REACH / 3, (r - 1) / (rings - 1));
    for (let a = 0; a <= around; a++) {
      const t = (a / around) * Math.PI * 2;
      pos.push(Math.cos(t) * d, 0, Math.sin(t) * d);
      if (r < rings && a < around) {
        const o = r * (around + 1) + a;
        index.push(o, o + around + 1, o + 1, o + 1, o + around + 1, o + around + 2);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(pos), 3));
  g.setIndex(index);
  return g;
}

let order: [number, number][] | null = null;
function spiral(R: number): [number, number][] {
  if (order) return order;
  order = [];
  for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) order.push([x, z]);
  order.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
  return order;
}
