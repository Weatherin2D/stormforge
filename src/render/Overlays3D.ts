import * as THREE from "three";
import type { Grid3D } from "../sim/Grid3D";
import { CLEAR } from "../sim/mapRamps";
import type { SurfaceWindSample } from "../sim/surfaceWinds";
import { FieldView } from "./FieldView";
import type { OverlayField } from "./fields";

/** Map pictures that can lie on the ground, in the order they are laid over each other. */
export type GroundPicture = "swath" | "cold" | "radar";
const PICTURES: GroundPicture[] = ["swath", "cold", "radar"];

const drapeVertex = /* glsl */ `
varying vec2 vAt;
varying float vFar;
void main() {
  vAt = uv;
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  vFar = length(p.xyz);
  gl_Position = projectionMatrix * p;
}
`;

const drapeFragment = /* glsl */ `
uniform sampler2D uPic[3];
uniform vec3 uOn;
varying vec2 vAt;
varying float vFar;
void lay(inout vec4 c, vec4 over, float on) {
  float a = over.a * on;
  float all = a + c.a * (1.0 - a);
  c = vec4(mix(c.rgb * c.a, over.rgb, a) / max(all, 1e-4), all);
}
void main() {
  vec4 c = vec4(0.0);
  lay(c, texture2D(uPic[0], vAt), uOn.x);
  lay(c, texture2D(uPic[1], vAt), uOn.y);
  lay(c, texture2D(uPic[2], vAt), uOn.z);
  // Empty parts are drawn too: their depth hides what lies behind a hill.
  gl_FragColor = vec4(c.rgb, c.a * 0.7 * exp(-vFar / 90000.0));
}
`;

/**
 * Switchable layers over the finished 3D picture: maps lying on the ground, wind arrows, and a see-through
 * volume of one field. Costs nothing while all of them are off.
 */
export class Overlays3D {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera();
  private readonly field = new FieldView();
  private readonly blank = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  private readonly drapeMat: THREE.ShaderMaterial;
  private readonly drape: THREE.Mesh;
  private readonly arrowShape = arrowGeometry();
  private readonly arrowMat = new THREE.MeshBasicMaterial({ toneMapped: false, vertexColors: true, side: THREE.DoubleSide });
  private arrows: THREE.InstancedMesh | null = null;
  private arrowsOn = false;
  private grid: Grid3D | null = null;
  private fieldGrid: Grid3D | null = null;
  private spanX = 1;
  private spanZ = 1;
  private groundY = 0;
  private relief: ((x: number, z: number) => number) | null = null;
  private readonly on: Record<GroundPicture, boolean> = { swath: false, cold: false, radar: false };

  constructor() {
    this.blank.needsUpdate = true;
    this.drapeMat = new THREE.ShaderMaterial({
      vertexShader: drapeVertex,
      fragmentShader: drapeFragment,
      transparent: true,
      side: THREE.DoubleSide,
      toneMapped: false,
      uniforms: {
        uPic: { value: [this.blank, this.blank, this.blank] },
        uOn: { value: new THREE.Vector3() },
      },
    });
    this.drape = new THREE.Mesh(new THREE.BufferGeometry(), this.drapeMat);
    this.drape.frustumCulled = false;
    this.drape.renderOrder = -1;
    this.field.setLayerMode("volume");
    this.scene.add(this.drape, this.field.group);
  }

  setGrid(grid: Grid3D, spanX: number, spanZ: number, groundY: number): void {
    this.grid = grid;
    this.fieldGrid = null;
    this.spanX = spanX;
    this.spanZ = spanZ;
    this.groundY = groundY;
    for (const p of PICTURES) this.drop(p);
    this.dropArrows();
    this.readyField();
    this.setRelief(null);
  }

  /** Height of the ground over the bottom of the model, or null when it is flat. */
  setRelief(relief: ((x: number, z: number) => number) | null): void {
    this.relief = relief;
    const cells = relief ? 200 : 1;
    const g = new THREE.PlaneGeometry(this.spanX, this.spanZ, cells, cells);
    g.rotateX(-Math.PI / 2);
    const at = g.getAttribute("position") as THREE.BufferAttribute;
    for (let n = 0; n < at.count; n++) at.setY(n, this.groundY + (relief ? relief(at.getX(n), at.getZ(n)) : 0));
    this.drape.geometry.dispose();
    this.drape.geometry = g;
  }

  show(p: GroundPicture, on: boolean): void {
    this.on[p] = on;
  }

  showArrows(on: boolean): void {
    this.arrowsOn = on;
  }

  setField(mode: OverlayField): void {
    if (mode === this.field.getMode()) return;
    this.field.setMode(mode);
    this.readyField();
  }

  getField(): OverlayField {
    return this.field.getMode();
  }

  updateField(pack: (out: Uint8Array) => void): void {
    this.field.update(pack);
  }

  /** The volume takes tens of megabytes, so it is only made when a field is first shown. */
  private readyField(): void {
    const g = this.grid;
    const mode = this.field.getMode();
    if (!g || mode === "off" || this.fieldGrid === g) return;
    this.fieldGrid = g;
    this.field.setGrid(g.nx, g.ny, g.nz, this.spanX, this.spanZ, this.groundY, g.zTop, g.lv);
    this.field.setMode(mode);
  }

  /**
   * A picture of the ground, one colour per cell. `northFirst` when its first row is the northern one, as in
   * the 2D maps. `part` is the share of it that the 3D area covers, when it shows more.
   */
  updatePicture(
    p: GroundPicture, bytes: Uint8Array, nx: number, ny: number, northFirst: boolean,
    part: { x0: number; y0: number; x1: number; y1: number } | null = null,
  ): void {
    if (bytes.length < nx * ny * 4) return;
    const i0 = part ? Math.round(part.x0 * nx) : 0;
    const j0 = part ? Math.round(part.y0 * ny) : 0;
    const w = Math.max(1, (part ? Math.round(part.x1 * nx) : nx) - i0);
    const h = Math.max(1, (part ? Math.round(part.y1 * ny) : ny) - j0);
    const slot = PICTURES.indexOf(p);
    const pics = this.drapeMat.uniforms.uPic.value as THREE.DataTexture[];
    let tex = pics[slot];
    if (tex === this.blank || tex.image.width !== w || tex.image.height !== h) {
      this.drop(p);
      tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h);
      tex.minFilter = tex.magFilter = THREE.LinearFilter;
      pics[slot] = tex;
    }
    const out = tex.image.data as Uint8Array;
    for (let j = 0; j < h; j++) {
      const row = northFirst ? ny - 1 - (j0 + j) : j0 + j;
      const from = (i0 + row * nx) * 4;
      out.set(bytes.subarray(from, from + w * 4), j * w * 4);
    }
    // The maps paint an empty cell in their background colour.
    for (let o = 0; o < out.length; o += 4) {
      if (out[o] === CLEAR[0] && out[o + 1] === CLEAR[1] && out[o + 2] === CLEAR[2]) out[o + 3] = 0;
    }
    tex.needsUpdate = true;
  }

  private drop(p: GroundPicture): void {
    const pics = this.drapeMat.uniforms.uPic.value as THREE.DataTexture[];
    const slot = PICTURES.indexOf(p);
    if (pics[slot] !== this.blank) pics[slot].dispose();
    pics[slot] = this.blank;
  }

  updateArrows(samples: SurfaceWindSample[]): void {
    const g = this.grid;
    if (!g || !this.arrowsOn || !samples.length) return;
    if (this.arrows?.instanceMatrix.count !== samples.length) {
      this.dropArrows();
      this.arrows = new THREE.InstancedMesh(this.arrowShape, this.arrowMat, samples.length);
      this.arrows.frustumCulled = false;
      this.scene.add(this.arrows);
    }
    const mesh = this.arrows!;
    const next = samples.find((s) => s.j === samples[0].j && s.i > samples[0].i);
    const gap = (next ? next.i - samples[0].i : 4) * (this.spanX / g.nx);
    const fastest = Math.max(10, ...samples.map((s) => s.spd));
    // Close to the ground and flat, so that they lie on it for someone standing there too.
    const lift = Math.min(12, gap * 0.01);
    const m = new THREE.Matrix4();
    const turn = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const colour = new THREE.Color();
    samples.forEach((s, n) => {
      const x = ((s.i + 0.5) / g.nx - 0.5) * this.spanX;
      const z = (0.5 - (s.j + 0.5) / g.ny) * this.spanZ;
      const long = gap * 0.9 * Math.min(1, s.spd / fastest);
      const thick = Math.min(gap * 0.3, 0.3 * gap * (0.4 + 0.6 * Math.min(1, s.spd / fastest)));
      // The shape points north, and turning to the left is positive.
      turn.setFromAxisAngle(up, -Math.atan2(s.u, s.v));
      m.compose(
        new THREE.Vector3(x, this.groundY + (this.relief?.(x, z) ?? 0) + lift, z), turn,
        s.spd < 0.3 ? new THREE.Vector3(0, 0, 0) : new THREE.Vector3(thick, thick * 0.35, Math.max(long, thick * 0.6)),
      );
      mesh.setMatrixAt(n, m);
      mesh.setColorAt(n, speedColour(s.spd, colour));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor!.needsUpdate = true;
  }

  private dropArrows(): void {
    if (!this.arrows) return;
    this.scene.remove(this.arrows);
    this.arrows.dispose();
    this.arrows = null;
  }

  /** Draws over what is on the screen. `hide` draws the depth of the buildings that stand in front of it. */
  render(renderer: THREE.WebGLRenderer, view: THREE.PerspectiveCamera, hide?: (r: THREE.WebGLRenderer, cam: THREE.PerspectiveCamera) => void): void {
    const { swath, cold, radar } = this.on;
    const ground = swath || cold || radar;
    const arrows = this.arrowsOn && !!this.arrows;
    if (this.arrows) this.arrows.visible = arrows;
    if (!ground && !arrows && this.field.getMode() === "off") return;
    // On hills the empty ground is still needed to hide the arrows behind them.
    this.drape.visible = ground || !!this.relief;
    (this.drapeMat.uniforms.uOn.value as THREE.Vector3).set(+swath, +cold, +radar);
    const c = this.camera;
    c.position.copy(view.position);
    c.quaternion.copy(view.quaternion);
    c.fov = view.fov;
    c.aspect = view.aspect;
    c.near = 1;
    c.far = Math.max(250_000, 3 * Math.max(this.spanX, this.spanZ));
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    renderer.clearDepth();
    hide?.(renderer, c);
    renderer.render(this.scene, c);
    renderer.autoClear = auto;
  }

  dispose(): void {
    for (const p of PICTURES) this.drop(p);
    this.dropArrows();
    this.field.dispose();
    this.drape.geometry.dispose();
    this.drapeMat.dispose();
    this.arrowShape.dispose();
    this.arrowMat.dispose();
    this.blank.dispose();
  }
}

/** Calm is pale blue, a fresh wind yellow, a gale red. */
const SPEEDS: [number, number][] = [[0, 0xbfe3ff], [8, 0xd9f2c4], [15, 0xffe082], [25, 0xff9a5c], [40, 0xff5a5a]];

function speedColour(spd: number, out: THREE.Color): THREE.Color {
  let n = 0;
  while (n < SPEEDS.length - 2 && spd > SPEEDS[n + 1][0]) n++;
  const [a, ca] = SPEEDS[n];
  const [b, cb] = SPEEDS[n + 1];
  return out.set(ca).lerp(new THREE.Color(cb), Math.min(1, Math.max(0, (spd - a) / (b - a))));
}

/** An arrow one unit long pointing north (-z) with a ridge along its back, so that it can be told from the side. */
function arrowGeometry(): THREE.BufferGeometry {
  const neck = 0.1;
  const s = 0.13;
  const h = 0.42;
  const e = 0.14;
  const tris: [number, number, number, number][][] = [];
  const add = (shade: number, ...p: [number, number, number][]) => tris.push(p.map(([x, y, z]) => [x, y, z, shade]));
  for (const side of [-1, 1]) {
    const shade = side < 0 ? 1 : 0.72;
    add(shade, [side * s, 0, 0.5], [0, e, 0.5], [side * s, 0, -neck]);
    add(shade, [0, e, 0.5], [0, e, -neck], [side * s, 0, -neck]);
    add(shade, [side * h, 0, -neck], [0, e, -neck], [0, 0, -0.5]);
  }
  add(0.6, [-h, 0, -neck], [h, 0, -neck], [0, e, -neck]);
  add(0.6, [-s, 0, 0.5], [s, 0, 0.5], [0, e, 0.5]);
  add(0.5, [-s, 0, 0.5], [s, 0, -neck], [s, 0, 0.5]);
  add(0.5, [-s, 0, 0.5], [-s, 0, -neck], [s, 0, -neck]);
  add(0.5, [-h, 0, -neck], [0, 0, -0.5], [h, 0, -neck]);
  const all = tris.flat();
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(all.flatMap(([x, y, z]) => [x, y, z]), 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(all.flatMap((p) => [p[3], p[3], p[3]]), 3));
  return g;
}
