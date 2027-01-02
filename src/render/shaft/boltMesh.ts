/**
 * Lightning channels as photographed: a hair-thin core that is crooked at every scale,
 * forks that split again and thin out to nothing, and a tight sheath of lit air in the
 * colour of the bolt.
 *
 * genBoltTree() grows the flash (thunder and cloud light use the same tree);
 * detailBolt() roughens it into a few thousand short pieces; BoltMesh draws those
 * as screen-space ribbons into an HDR picture that the final pass exposes like film.
 */
import * as THREE from "three";
import { THROUGH_AIR_GLSL, type Rgb } from "./boltColour";
import { BOLT_SLOTS, feel, rng32, SECOND_FOOT, SIDE, turned, unit, wander, type BoltTree, type P3 } from "./boltTree";
import { SCENE_FAR_GLSL, type SceneFar } from "./sceneFar";

/** Most pieces per bolt, and floats per piece: a.xyz when born | b.xyz path | bright width. */
const CAP = 10000;
const STRIDE = 10;
/** Most pieces of a channel drawn without a slot of its own (a tree has 208, each in two). */
export const CROWD_PIECES = 416;

export interface BoltDetail {
  data: Float32Array;
  count: number;
  /** World point the pieces are stored relative to. */
  origin: THREE.Vector3;
}

/**
 * How much of a channel still shows from this many metres inside the cloud. It thins out upward over some hundred metres,
 * always as a sharp thread: how much the cloud in front takes away is seen to in the picture itself. A flash that never
 * leaves the cloud keeps a share of its light everywhere, or there would be nothing to see of it.
 */
function shownThrough(sunk: number, keep: number): number {
  return keep + (1 - keep) * Math.exp(-Math.max(0, sunk - 40) / 380);
}
/** What a channel inside the cloud keeps of its light: none of it when it runs to the ground. */
const KEEP_INSIDE = 0.45;
/**
 * A flash that stays in the cloud has all of it in front, and would be a glow and no more. So only this share of the cloud
 * counts for it: its channels stand in the lit cloud as fine, sharp veins, brighter where the cloud is thinner.
 */
export const CLOUD_VEIL = 0.3;
/** Side channels further in than this are not worth drawing, m. */
const HAIR_SUNK = 900;

/** Path and root of a piece in one number, as the shader reads them: the root in the part behind the point. */
const lane = (path: number, root: number): number => path + 0.499 * Math.max(0, Math.min(1, root));

/** Turns a grown flash into finely kinked channels, with the hairs that leave them on all sides. */
export function detailBolt(
  tree: BoltTree,
  seed: number,
  o: {
    cg: boolean;
    /** Stays level: crawlers and flashes between clouds. */
    flat: boolean;
    /** Height of the land, m. */
    ground: (x: number, z: number) => number;
    inCloud?: (x: number, y: number, z: number) => boolean;
    /** How far above the underside of the cloud a place lies, m. */
    sunk?: (x: number, y: number, z: number) => number;
    /** Wind moves the channel this far sideways from one stroke to the next, m: ribbon lightning. */
    blown?: [number, number];
  },
): BoltDetail {
  const R = rng32(Math.floor(seed * 7919) + 17);
  const segs = tree.segs;
  const first = segs[0];
  const O = new THREE.Vector3(first ? first.ax : 0, first ? first.ay : 0, first ? first.az : 0);
  const out = new Float32Array(CAP * STRIDE);
  let n = 0;
  const sunk = o.sunk ?? (() => 0);
  const keep = o.cg ? 0 : KEEP_INSIDE;
  const put = (a: P3, b: P3, born: number, path: number, bright: number, w: number): void => {
    const br = bright * shownThrough(sunk(b[0], b[1], b[2]), keep);
    if (n >= CAP || br < 0.01) return;
    out.set([a[0] - O.x, a[1] - O.y, a[2] - O.z, born, b[0] - O.x, b[1] - O.y, b[2] - O.z, path, br, w], n * STRIDE);
    n++;
  };

  let total = 0;
  for (const q of segs) total += Math.hypot(q.bx - q.ax, q.by - q.ay, q.bz - q.az);
  /** Length of the finest kinks, m. A fan inside the cloud has far more channel than a strike, and is seen from further off. */
  const fine = Math.max(7, total / (o.cg ? 4200 : 2600));
  const mood = R();
  const bushy = mood < 0.25 ? 1.7 : mood < 0.45 ? 0.4 : 1;
  const apart = (Math.max(40, tree.reach * 0.011) * (o.cg ? 1 : 2.4)) / bushy;
  const long = Math.max(500, Math.min(3500, tree.reach * 0.3));

  /** A hair: a side channel too weak to have reached anything, which may split again. */
  const hair = (p: P3, along: P3, length: number, born: number, path: number, bright: number, w: number, depth: number): void => {
    if (o.cg && sunk(p[0], p[1], p[2]) > HAIR_SUNK) return;
    const d = turned(R, along, 0.35 + 0.8 * R());
    if (o.flat) d[1] *= 0.15;
    const land = o.cg ? o.ground(p[0], p[2]) : -Infinity;
    const pts = feel(R, p, unit(d), length, Math.max(3, Math.min(30, Math.round(length / (fine * 1.5)))), { turn: 0.34, sink: o.cg ? 0.05 : 0, flat: o.flat ? 0.2 : 1, floor: o.cg ? land + (p[1] - land) * 0.1 : -Infinity });
    const end = pts[pts.length - 1];
    if (o.flat && o.inCloud && !o.inCloud(end[0], end[1] + 200, end[2])) return;
    const st = length / Math.max(1, pts.length - 1) / tree.reach;
    for (let i = 1; i < pts.length; i++) {
      const k = 1 - (i - 1) / pts.length;
      put(pts[i - 1], pts[i], Math.min(1, born + st * i), path, bright * k ** 0.8, w * (0.4 + 0.6 * k));
      if (depth < 2 && i > 1 && i < pts.length - 1 && R() < 0.12) {
        const q = pts[i - 1];
        hair(pts[i], unit([pts[i][0] - q[0], pts[i][1] - q[1], pts[i][2] - q[2]]), length * k * (0.25 + 0.45 * R()), born + st * i, path, bright * k * 0.6, w * 0.75, depth + 1);
      }
    }
  };

  let swell = R() * 6.28;
  for (let i = 0; i < segs.length; i++) {
    const q = segs[i];
    const a: P3 = [q.ax, q.ay, q.az];
    const b: P3 = [q.bx, q.by, q.bz];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const pts: P3[] = [a];
    wander(R, a, b, Math.max(1, Math.min(5, Math.round(Math.log2(L / fine)))), 0.115, pts);
    const N = pts.length - 1;
    // It carries less and less toward a tip: the next piece begins where this one ends.
    const next = segs[i + 1];
    const on = next && next.path === q.path && Math.abs(next.ax - q.bx) + Math.abs(next.ay - q.by) + Math.abs(next.az - q.bz) < 1;
    const last = q.path === SIDE && !on ? 0.12 : on ? next.bright / Math.max(0.01, q.bright) : 1;
    for (let k = 1; k <= N; k++) {
      const u = (k - 0.5) / N;
      swell += 0.11;
      const f = 1 + (last - 1) * u;
      const br = q.bright * f * (1 + 0.13 * Math.sin(swell) + 0.09 * Math.sin(swell * 2.7));
      const born = q.born + ((q.grown - q.born) * (k - 1)) / N;
      const w = q.width * (0.35 + 0.65 * Math.sqrt(f));
      const root = q.path === SIDE ? q.root : born;
      put(pts[k - 1], pts[k], born, lane(q.path, root), br, w);
      if (o.blown && q.path !== SIDE) {
        for (let c = 1; c < 4; c++) {
          const x = o.blown[0] * c;
          const z = o.blown[1] * c;
          put([pts[k - 1][0] + x, pts[k - 1][1], pts[k - 1][2] + z], [pts[k][0] + x, pts[k][1], pts[k][2] + z], born, lane(q.path, root), br * (0.75 - 0.15 * c), w * 0.8);
        }
      }
      if (R() * apart < L / N) {
        const h = pts[k - 1];
        const room = o.cg ? Math.max(20, pts[k][1] - o.ground(pts[k][0], pts[k][2])) * 0.45 : Infinity;
        hair(pts[k], unit([pts[k][0] - h[0], pts[k][1] - h[1], pts[k][2] - h[2]]), Math.min(room, long * (0.03 + 0.4 * R() ** 3.2)), born, lane(q.path === SECOND_FOOT ? SECOND_FOOT : SIDE, root), q.bright * (q.path === SIDE ? 0.3 + 0.4 * R() : 0.07 + 0.2 * R()), q.width * 0.45, 0);
      }
    }
  }
  return { data: out.slice(0, n * STRIDE), count: n, origin: O };
}

/** A bolt's tree as it is, each piece kinked once: next to no work, so any number can be made in one frame. */
export function quickBolt(tree: BoltTree, seed: number, cg: boolean, sunk: (x: number, y: number, z: number) => number): BoltDetail {
  const R = rng32(Math.floor(seed * 7919) + 29);
  const segs = tree.segs;
  const first = segs[0];
  const O = new THREE.Vector3(first ? first.ax : 0, first ? first.ay : 0, first ? first.az : 0);
  const out = new Float32Array(CROWD_PIECES * STRIDE);
  let n = 0;
  for (let i = 0; i < segs.length && n + 2 <= CROWD_PIECES; i++) {
    const q = segs[i];
    const kink = Math.hypot(q.bx - q.ax, q.by - q.ay, q.bz - q.az) * 0.2;
    const mx = (q.ax + q.bx) / 2 + (R() - 0.5) * 2 * kink;
    const my = (q.ay + q.by) / 2 + (R() - 0.5) * kink;
    const mz = (q.az + q.bz) / 2 + (R() - 0.5) * 2 * kink;
    for (let h = 0; h < 2; h++) {
      const ax = h ? mx : q.ax, ay = h ? my : q.ay, az = h ? mz : q.az;
      const bx = h ? q.bx : mx, by = h ? q.by : my, bz = h ? q.bz : mz;
      const bright = q.bright * shownThrough(sunk(bx, by, bz), cg ? 0 : KEEP_INSIDE);
      if (bright < 0.012) continue;
      out.set([ax - O.x, ay - O.y, az - O.z, h ? (q.born + q.grown) / 2 : q.born, bx - O.x, by - O.y, bz - O.z, lane(q.path, q.root), bright, q.width], n * STRIDE);
      n++;
    }
  }
  return { data: out.slice(0, n * STRIDE), count: n, origin: O };
}

const vertex = /* glsl */ `
precision highp float;
in vec4 aA;
in vec4 aB;
in vec2 aC;
#ifdef CROWD
uniform highp sampler2D uState;
flat out vec4 vHue;
flat out float vT;
#else
uniform vec3 uO;
uniform float uW, uReveal, uFI;
/** How lit each kind of path is now: see boltTree.ts. */
uniform vec4 uLit;
/** x: how far the channel has broken up into beads, y: its length, m. */
uniform vec2 uBead;
/** x: how far up from the ground a return stroke has come, in lengths of the channel, y: how lit what lies beyond it is. */
uniform vec2 uFront;
/** x: how far down a dart leader has come, y: length of its trail, z: how lit it is. */
uniform vec3 uDart;
#endif
uniform mat3 uB;
uniform float uTN, uH, uAsp;
/** Height of the eye above the ground, m. */
uniform float uEye;
/** Light lost per metre of air. */
uniform vec3 uLoss;
${THROUGH_AIR_GLSL}out vec2 vP;
/** What the air leaves of each colour. */
flat out vec3 vAir;
flat out vec4 vS;
flat out vec3 vI;
/** One over the distance ahead of both ends. */
flat out vec2 vFar;
void main() {
#ifdef CROWD
  int id = gl_InstanceID / CROWD_PIECES;
  vec4 s0 = texelFetch(uState, ivec2(0, id), 0);
  vec4 s1 = texelFetch(uState, ivec2(1, id), 0);
  float uFI = s0.x, uReveal = s0.y, uW = s0.w;
  vec3 uO = s1.xyz;
  vT = s1.w;
  vHue = texelFetch(uState, ivec2(2, id), 0);
#endif
  vec3 a = aA.xyz + uO;
  vec3 b = aB.xyz + uO;
  // A far bolt is redder low down, where the air is thickest, than at its top.
  vAir = throughAir(uLoss, length(a), uEye, uEye + a.y);
  a = vec3(dot(a, uB[0]), dot(a, uB[1]), dot(a, uB[2]));
  b = vec3(dot(b, uB[0]), dot(b, uB[1]), dot(b, uB[2]));
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vP = vec2(0.0);
  vS = vec4(0.0);
  vI = vec3(0.0);
  vFar = vec2(1.0);
#ifdef CROWD
  float lit = aB.w > 2.5 ? s0.z : 1.0;
#else
  int path = int(aB.w);
  float lit = uLit[path];
  // The way from the ground to here: up the main channel, and out along the branch.
  float root = fract(aB.w) / 0.499;
  float up = 1.0 - root + max(aA.w - root, 0.0);
  if (up > uFront.x) lit *= uFront.y;
  else if (uFront.x < 1.7) lit *= 1.0 + 0.9 * exp((up - uFront.x) * 14.0);
  if (uDart.z > 0.0 && path < 3) {
    float behind = uDart.x - aA.w;
    if (behind > 0.0 && behind < uDart.y) lit = max(lit, uDart.z * exp(-2.5 * behind / uDart.y));
  }
  if (uBead.x > 0.0) {
    float way = aA.w * uBead.y / 62.0;
    lit *= mix(1.0, 0.03 + 1.5 * smoothstep(0.25, 0.9, 0.5 + 0.5 * sin(way * 6.2832 + 1.6 * sin(way * 1.7))), uBead.x);
  }
#endif
  if (uReveal < 1.0) {
    // Leader: bright, busy tips feeling forward, a faint trail behind them.
    float back = uReveal - aA.w;
    if (back < 0.0) return;
    lit = 0.35 + 2.6 * exp(-back * 26.0);
  }
  float I = aC.x * lit * uFI;
  if (I < 0.004 || (a.z < 1.0 && b.z < 1.0)) return;
  if (a.z < 1.0) a = mix(a, b, (1.0 - a.z) / (b.z - a.z));
  if (b.z < 1.0) b = mix(b, a, (1.0 - b.z) / (a.z - b.z));
  float k = uH * 0.5 / uTN;
  vFar = 1.0 / vec2(a.z, b.z);
  vec2 pa = a.xy / a.z * k;
  vec2 pb = b.xy / b.z * k;
  // The burnt-in channel is a few metres across on film. Thinner than a pixel means dimmer, not wider.
  float phys = 2.5 * aC.y * uW / (0.5 * (a.z + b.z)) * k;
  float w = max(phys, 0.72);
  float cov = pow(min(phys / w, 1.0), 0.45);
  float halo = uH * HALO;
  float ext = w * 2.6 + halo * 4.2 * min(1.0, sqrt(I * 1.6));
  vec2 d = pb - pa;
  float L = length(d);
  vec2 t = L > 1e-3 ? d / L : vec2(0.0, 1.0);
  vec2 nn = vec2(-t.y, t.x);
  float s = position.x * 2.0 - 1.0;
  vec2 p = position.y < 0.5 ? pa - t * ext : pb + t * ext;
  p += nn * s * ext;
  vP = p;
  vS = vec4(pa, pb);
  vI = vec3(I * cov, w, ext);
  gl_Position = vec4(p.x / (uAsp * uH * 0.5), p.y / (uH * 0.5), 0.0, 1.0);
}
`;

const fragment = /* glsl */ `
precision highp float;
in vec2 vP;
flat in vec4 vS;
flat in vec3 vI;
flat in vec2 vFar;
flat in vec3 vAir;
uniform float uTN, uAsp;
${SCENE_FAR_GLSL}
#ifdef CROWD
flat in vec4 vHue;
flat in float vT;
#else
uniform sampler2D uBoltT;
uniform vec2 uTexel;
uniform vec3 uHue;
uniform float uCool;
/** How much of the cloud in front counts, as a power: 1 all of it. */
uniform float uVeil;
uniform int uSlot;
#endif
uniform float uH;
out vec4 o;
void main() {
  vec2 pa = vP - vS.xy;
  vec2 ba = vS.zw - vS.xy;
  float along = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  float d = length(pa - ba * along);
  float edge = 1.0 - smoothstep(vI.z * 0.6, vI.z, d);
  if (edge <= 0.0) discard;
#ifdef CROWD
  float T = clamp(vT, 0.0, 1.0);
  vec3 tint = vHue.rgb;
  float cooled = vHue.a;
#else
  // Each ray of the cloud picture has its own grain, which would chop the channel up: take the mean of those around.
  vec2 at = gl_FragCoord.xy * uTexel;
  vec2 r = 1.25 / vec2(textureSize(uBoltT, 0));
  float T = pow(clamp(0.2 * (texture(uBoltT, at)[uSlot] + texture(uBoltT, at + r)[uSlot] + texture(uBoltT, at - r)[uSlot]
    + texture(uBoltT, at + vec2(r.x, -r.y))[uSlot] + texture(uBoltT, at + vec2(-r.x, r.y))[uSlot]), 0.0, 1.0), uVeil);
  vec3 tint = uHue;
  float cooled = uCool;
#endif
  // A hill or building in front of this stretch of the channel hides it, and with it the glow it throws round itself.
  vec2 seat = vS.xy + ba * along;
  float away = length(vec3(seat * 2.0 * uTN / uH, 1.0)) / mix(vFar.x, vFar.y, along);
  float clear = unhidden(seat / vec2(uH * uAsp, uH) + 0.5, away, 6.0 + 0.012 * away);
  if (clear < 0.004) discard;
  float w = vI.y;
  float halo = uH * HALO;
  float core = exp(-d * d / (w * w));
  // The heart of a strong stroke outshines even rain that is lit up all round it.
  float heart = exp(-d * d / (w * w * 0.3)) * vI.x;
  float x = d / (w * 1.5);
  float sheath = 1.0 / pow(1.0 + x * x, 1.6);
  float air = exp(-d / halo);
  // The channel has the colour of its current, and the air in between takes the blue out of it. It is the film that
  // turns the middle of a strong one white, see composeFragment: here it keeps its colour.
  vec3 hue = tint;
  // Between strokes the channel cools toward an ember.
  hue = mix(hue, vec3(1.0, 0.52, 0.36), cooled * 0.4);
  // Cloud and rain are drops far bigger than the waves of light, so they dim every colour alike, and mix in paler light from all round.
  hue = mix(vec3(dot(hue, vec3(0.3, 0.4, 0.3))), hue, 0.55 + 0.45 * T);
  hue *= vAir;
  // Far off it does not fade as fast as its light does: the eye, or the camera, opens up.
  hue /= pow(max(max(hue.r, max(hue.g, hue.b)), 1e-3), 0.6);
  // The air round it glows in a purer colour than the channel itself.
  vec3 wide = hue * pow(hue / max(max(hue.r, max(hue.g, hue.b)), 1e-3), vec3(0.45));
  // Cloud and rain in front dim the channel and take the glow round it first. They never smear it: what is left is a
  // thinner, still sharp thread. The light they scatter is in the cloud picture already.
  float sharp = pow(T, 0.6);
  float soft = sharp * T;
  vec3 c = mix(hue, vec3(max(hue.r, max(hue.g, hue.b))), 0.22 * min(vI.x, 1.0)) * (core * 4.6 + heart * 7.0) * sharp + wide * (sheath * 0.55 * soft + air * 0.24 * soft);
  o = vec4(c * vI.x * edge * clear, 1.0);
}
`;

/** What one lightning slot shows this frame. */
export interface BoltShow {
  detail: BoltDetail;
  /** Brightness now, and how far the leader has grown (1 = done). */
  fi: number;
  reveal: number;
  /** How lit each kind of path is: see boltTree.ts. */
  lit: [number, number, number, number];
  hue: THREE.Vector3;
  /** 0 fresh and white-hot, 1 cooled to a dull ember. */
  cool: number;
  /** How much of the cloud in front counts, as a power: see CLOUD_VEIL. */
  veil: number;
  /** 0..1: how far the channel has broken up into beads. */
  bead: number;
  width: number;
  /** Length of the channel, m. */
  reach: number;
  /** A return stroke on its way up: how far it is, in lengths of the channel, and how lit the rest still is. */
  front: [number, number];
  /** A dart leader on its way down: how far it is, the length of its trail, and how lit it is. */
  dart: [number, number, number];
}

export interface BoltCamera {
  pos: THREE.Vector3;
  basis: THREE.Matrix3;
  tanHalfFov: number;
  w: number;
  h: number;
  /** Height above the ground, m. */
  eye: number;
  /** Light lost per metre of air, by colour. */
  loss: Rgb;
}

/** What one channel of the crowd shows this frame. */
export interface CrowdShow {
  fi: number;
  reveal: number;
  side: number;
  width: number;
  /** Share of its light that comes through the cloud and rain in front, 0..1. */
  through: number;
  hue: [number, number, number];
  cool: number;
}

/**
 * Any number of channels in one draw call. Each holds a block of CROWD_PIECES instances and three
 * texels of state; the buffers double when they run out.
 */
export class Crowd {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private room = 0;
  private top = 0;
  private data = new Float32Array(0);
  private state = new Float32Array(0);
  private buf!: THREE.InstancedInterleavedBuffer;
  private tex!: THREE.DataTexture;
  private readonly free: number[] = [];
  private readonly held = new Map<object, { block: number; frame: number; origin: THREE.Vector3 }>();
  private frame = 0;

  constructor(far: SceneFar) {
    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vertex,
      fragmentShader: fragment,
      defines: { CROWD: 1, CROWD_PIECES, HALO: "0.0034" },
      uniforms: { ...far, uState: { value: null }, uB: { value: new THREE.Matrix3() }, uTN: { value: 1 }, uH: { value: 1 }, uAsp: { value: 1 }, uEye: { value: 0 }, uLoss: { value: new THREE.Vector3() } },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.mesh = new THREE.Mesh(new THREE.InstancedBufferGeometry(), material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.grow(8);
  }

  /** How many channels it holds. */
  get count(): number {
    return this.held.size;
  }

  private grow(room: number): void {
    const data = new Float32Array(room * CROWD_PIECES * STRIDE);
    data.set(this.data);
    const state = new Float32Array(room * 12);
    state.set(this.state);
    this.data = data;
    this.state = state;
    this.room = room;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    this.buf = new THREE.InstancedInterleavedBuffer(data, STRIDE, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute("aA", new THREE.InterleavedBufferAttribute(this.buf, 4, 0));
    g.setAttribute("aB", new THREE.InterleavedBufferAttribute(this.buf, 4, 4));
    g.setAttribute("aC", new THREE.InterleavedBufferAttribute(this.buf, 2, 8));
    g.instanceCount = this.top * CROWD_PIECES;
    this.mesh.geometry.dispose();
    this.mesh.geometry = g;
    this.tex?.dispose();
    this.tex = new THREE.DataTexture(state, 3, room, THREE.RGBAFormat, THREE.FloatType);
    this.tex.needsUpdate = true;
    this.mesh.material.uniforms.uState.value = this.tex;
  }

  /** Call before showing this frame's channels; whatever is not shown again is dropped by end(). */
  begin(): void {
    this.frame++;
  }

  show(key: object, detail: () => BoltDetail, s: CrowdShow, camera: THREE.Vector3): void {
    let h = this.held.get(key);
    if (!h) {
      let block = this.free.pop();
      if (block === undefined) {
        if (this.top >= this.room) this.grow(this.room * 2);
        block = this.top++;
      }
      const d = detail();
      const at = block * CROWD_PIECES * STRIDE;
      this.data.fill(0, at, at + CROWD_PIECES * STRIDE);
      this.data.set(d.data.subarray(0, Math.min(d.data.length, CROWD_PIECES * STRIDE)), at);
      this.buf.addUpdateRange(at, CROWD_PIECES * STRIDE);
      this.buf.needsUpdate = true;
      h = { block, frame: 0, origin: d.origin.clone() };
      this.held.set(key, h);
    }
    h.frame = this.frame;
    const o = h.block * 12;
    const t = this.state;
    t[o] = s.fi;
    t[o + 1] = s.reveal;
    t[o + 2] = s.side;
    t[o + 3] = s.width;
    t[o + 4] = h.origin.x - camera.x;
    t[o + 5] = h.origin.y - camera.y;
    t[o + 6] = h.origin.z - camera.z;
    t[o + 7] = s.through;
    t[o + 8] = s.hue[0];
    t[o + 9] = s.hue[1];
    t[o + 10] = s.hue[2];
    t[o + 11] = s.cool;
  }

  end(): void {
    for (const [key, h] of this.held) {
      if (h.frame === this.frame) continue;
      this.state.fill(0, h.block * 12, h.block * 12 + 12);
      this.free.push(h.block);
      this.held.delete(key);
    }
    if (!this.held.size) {
      this.top = 0;
      this.free.length = 0;
    }
    this.mesh.geometry.instanceCount = this.top * CROWD_PIECES;
    this.mesh.visible = this.held.size > 0;
    this.tex.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.tex.dispose();
  }
}

/** Draws the live bolts into an HDR picture: the four brightest in full detail, any others more simply. */
export class BoltMesh {
  readonly crowd: Crowd;
  readonly target = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
  /** True when the picture holds something this frame. */
  active = false;
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly slots: {
    mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
    buf: THREE.InstancedInterleavedBuffer;
    shown: BoltDetail | null;
  }[] = [];
  private readonly clear = new THREE.Color(0, 0, 0);
  private readonly keepClear = new THREE.Color();

  constructor(occlusion: THREE.Texture, far: SceneFar) {
    this.crowd = new Crowd(far);
    this.scene.add(this.crowd.mesh);
    for (let i = 0; i < BOLT_SLOTS; i++) {
      const g = new THREE.InstancedBufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), 3));
      g.setIndex([0, 1, 2, 2, 1, 3]);
      const buf = new THREE.InstancedInterleavedBuffer(new Float32Array(CAP * STRIDE), STRIDE, 1);
      buf.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute("aA", new THREE.InterleavedBufferAttribute(buf, 4, 0));
      g.setAttribute("aB", new THREE.InterleavedBufferAttribute(buf, 4, 4));
      g.setAttribute("aC", new THREE.InterleavedBufferAttribute(buf, 2, 8));
      g.instanceCount = 0;
      const m = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: vertex,
        fragmentShader: fragment,
        defines: { HALO: "0.0075" },
        uniforms: {
          ...far,
          uO: { value: new THREE.Vector3() },
          uB: { value: new THREE.Matrix3() },
          uTN: { value: 1 },
          uH: { value: 1 },
          uAsp: { value: 1 },
          uW: { value: 1 },
          uReveal: { value: 1 },
          uLit: { value: new THREE.Vector4(1, 1, 1, 1) },
          uBead: { value: new THREE.Vector2() },
          uFront: { value: new THREE.Vector2(2, 1) },
          uDart: { value: new THREE.Vector3() },
          uEye: { value: 0 },
          uLoss: { value: new THREE.Vector3() },
          uFI: { value: 0 },
          uHue: { value: new THREE.Vector3(1, 1, 1) },
          uTexel: { value: new THREE.Vector2() },
          uBoltT: { value: occlusion },
          uSlot: { value: i },
          uCool: { value: 0 },
          uVeil: { value: 1 },
        },
        side: THREE.DoubleSide,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        // Pieces overlap at every bend: keep the brightest instead of adding, so there are no beads.
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
      });
      const mesh = new THREE.Mesh(g, m);
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.scene.add(mesh);
      this.slots.push({ mesh, buf, shown: null });
    }
  }

  setSize(w: number, h: number): void {
    this.target.setSize(w, h);
  }

  /** Starts building the shaders without waiting for them. */
  compile(renderer: THREE.WebGLRenderer): Set<THREE.Material> {
    return renderer.compile(this.scene, this.cam);
  }

  draw(renderer: THREE.WebGLRenderer, shows: (BoltShow | null)[], c: BoltCamera): void {
    this.active = this.crowd.count > 0;
    const cu = this.crowd.mesh.material.uniforms;
    (cu.uB.value as THREE.Matrix3).copy(c.basis);
    cu.uTN.value = c.tanHalfFov;
    cu.uH.value = c.h;
    cu.uAsp.value = c.w / Math.max(1, c.h);
    cu.uEye.value = c.eye;
    (cu.uLoss.value as THREE.Vector3).set(...c.loss);
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const b = shows[i];
      s.mesh.visible = !!b && b.fi > 0.01;
      if (!b || !s.mesh.visible) continue;
      this.active = true;
      if (s.shown !== b.detail) {
        s.shown = b.detail;
        (s.buf.array as Float32Array).set(b.detail.data);
        s.buf.clearUpdateRanges();
        s.buf.addUpdateRange(0, b.detail.data.length);
        s.buf.needsUpdate = true;
        s.mesh.geometry.instanceCount = b.detail.count;
      }
      const u = s.mesh.material.uniforms;
      (u.uO.value as THREE.Vector3).copy(b.detail.origin).sub(c.pos);
      (u.uB.value as THREE.Matrix3).copy(c.basis);
      u.uTN.value = c.tanHalfFov;
      u.uH.value = c.h;
      u.uAsp.value = c.w / Math.max(1, c.h);
      u.uW.value = b.width;
      u.uReveal.value = b.reveal;
      (u.uLit.value as THREE.Vector4).set(...b.lit);
      (u.uBead.value as THREE.Vector2).set(b.bead, b.reach);
      (u.uFront.value as THREE.Vector2).set(...b.front);
      (u.uDart.value as THREE.Vector3).set(...b.dart);
      u.uEye.value = c.eye;
      (u.uLoss.value as THREE.Vector3).set(...c.loss);
      u.uFI.value = b.fi;
      u.uCool.value = b.cool;
      u.uVeil.value = b.veil;
      const mx = Math.max(b.hue.x, b.hue.y, b.hue.z, 1e-3);
      (u.uHue.value as THREE.Vector3).copy(b.hue).multiplyScalar(1 / mx);
      (u.uTexel.value as THREE.Vector2).set(1 / c.w, 1 / c.h);
    }
    if (!this.active) return;
    renderer.getClearColor(this.keepClear);
    const alpha = renderer.getClearAlpha();
    const auto = renderer.autoClear;
    renderer.setClearColor(this.clear, 0);
    renderer.setRenderTarget(this.target);
    renderer.autoClear = true;
    renderer.render(this.scene, this.cam);
    renderer.autoClear = auto;
    renderer.setClearColor(this.keepClear, alpha);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.crowd.dispose();
    this.target.dispose();
    for (const s of this.slots) {
      s.mesh.geometry.dispose();
      s.mesh.material.dispose();
    }
  }
}
