/**
 * Lightning channels as photographed: a hair-thin, burnt-out core that is crooked
 * at every scale, forks that split again and thin out to nothing, and a tight
 * violet-white sheath of lit air.
 *
 * genBoltTree() lays out the flash (thunder and cloud light use the same tree);
 * detailBolt() roughens it into a few thousand short pieces; BoltMesh draws those
 * as screen-space ribbons into an HDR picture that the final pass exposes like film.
 */
import * as THREE from "three";
import { BOLT_SLOTS, type BoltTree } from "./boltTree";
import { SCENE_FAR_GLSL, type SceneFar } from "./sceneFar";

/** Most pieces per bolt, and floats per piece: a.xyz birth | b.xyz side | bright width. */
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

type P = [number, number, number];

function rng32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const len3 = (x: number, y: number, z: number): number => Math.hypot(x, y, z) || 1e-6;

/** Turns a bolt tree into finely crooked, tapering channels. */
export function detailBolt(tree: BoltTree, seed: number, side: { cg: boolean; up: boolean; flat: boolean }, groundY: number, inCloud: (x: number, y: number, z: number) => boolean = () => true, sunk: (x: number, y: number, z: number) => number = () => 0): BoltDetail {
  const R = rng32(Math.floor(seed * 7919) + 17);
  const gauss = (): number => (R() + R() + R() + R() - 2) * 1.0;
  const segs = tree.segs;
  // No two flashes alike. Each draws its own temperament: how bushy it is, how far it strays, how many
  // places it reaches the ground, how far its roots run under the cloud.
  const mood = R();
  const bushy = mood < 0.28 ? 1.9 + R() * 0.9 : mood < 0.5 ? 0.35 + R() * 0.3 : 0.8 + R() * 0.7;
  const stray = Math.pow(R(), 1.6) * 1.5 + 0.35;
  const contacts = side.cg ? (R() < 0.42 ? 1 + (R() < 0.35 ? 1 : 0) + (R() < 0.15 ? 1 : 0) : 0) : 0;
  const roots = side.cg ? Math.floor(R() * 4.2) : 0;
  const arms = side.flat ? 3 + Math.floor(R() * 5) : side.up ? 2 : 0;
  const [eMain, , , eStream] = tree.kindEdges;
  const o0 = segs[0];
  const O = new THREE.Vector3(o0 ? o0.ax : 0, o0 ? o0.ay : 0, o0 ? o0.az : 0);
  const out = new Float32Array(CAP * STRIDE);
  let n = 0;
  let far = 1;
  for (const q of segs) far = Math.max(far, len3(q.bx - O.x, q.by - O.y, q.bz - O.z));

  // Broad, lazy bends on top of the fine crookedness. Every channel goes through the same bend field,
  // so forks stay attached to what they grew from.
  const lattice = new Map<number, P>();
  const knot = (x: number, y: number, z: number): P => {
    const key = ((x & 255) << 16) | ((y & 255) << 8) | (z & 255);
    let v = lattice.get(key);
    if (!v) {
      const r = rng32(key ^ (Math.floor(seed * 7919) * 31));
      v = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
      lattice.set(key, v);
    }
    return v;
  };
  const field = (x: number, y: number, z: number, amp: number, to: P): void => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const zi = Math.floor(z);
    const f = (t: number): number => t * t * (3 - 2 * t);
    const u = f(x - xi);
    const v = f(y - yi);
    const w = f(z - zi);
    for (let c = 0; c < 8; c++) {
      const i = c & 1;
      const j = (c >> 1) & 1;
      const k = c >> 2;
      const q = knot(xi + i, yi + j, zi + k);
      const g = amp * (i ? u : 1 - u) * (j ? v : 1 - v) * (k ? w : 1 - w);
      to[0] += q[0] * g;
      to[1] += q[1] * g;
      to[2] += q[2] * g;
    }
  };
  const bend = (p: P): P => {
    const d: P = [0, 0, 0];
    const s1 = 5.5 / far;
    field((p[0] - O.x) * s1, (p[1] - O.y) * s1, (p[2] - O.z) * s1, far * 0.060, d);
    // The big, slow swings that make a channel leave its straight path altogether.
    const s0 = 2.1 / far;
    field((p[0] - O.x) * s0 + 90, (p[1] - O.y) * s0 + 90, (p[2] - O.z) * s0 + 90, far * 0.17 * stray, d);
    field((p[0] - O.x) * s1 * 2.9 + 40, (p[1] - O.y) * s1 * 2.9 + 40, (p[2] - O.z) * s1 * 2.9 + 40, far * 0.024, d);
    // Pinned where it leaves the cloud and where it meets the ground.
    const start = Math.min(1, len3(p[0] - O.x, p[1] - O.y, p[2] - O.z) / (far * 0.12));
    const low = side.cg ? Math.min(1, Math.max(0, (p[1] - groundY) / (far * 0.32))) : 1;
    const k = start * low;
    return [p[0] + d[0] * k, side.cg ? p[1] + d[1] * k * 0.35 : p[1] + d[1] * k * 0.6, p[2] + d[2] * k];
  };

  const put = (a0: P, b0: P, sideways: number, br: number, w: number): void => {
    if (n >= CAP || br < 0.012) return;
    const a = bend(a0);
    const b = bend(b0);
    // Inside the cloud the channel itself is hidden and only its glow shows, so it fades in as it
    // comes out of the base instead of starting at a hard end.
    const deep = Math.max(0, Math.min(1, (sunk(b[0], b[1], b[2]) - 60) / 420));
    br *= Math.pow(1 - deep, 1.5);
    if (br < 0.012) return;
    const o = n * STRIDE;
    out[o] = a[0] - O.x;
    out[o + 1] = a[1] - O.y;
    out[o + 2] = a[2] - O.z;
    out[o + 3] = len3(a[0] - O.x, a[1] - O.y, a[2] - O.z) / far;
    out[o + 4] = b[0] - O.x;
    out[o + 5] = b[1] - O.y;
    out[o + 6] = b[2] - O.z;
    out[o + 7] = sideways;
    out[o + 8] = br;
    out[o + 9] = w;
    n++;
  };

  /** Splits a-b again and again, pushing each middle sideways, so bends exist at every size. */
  const rough = (a: P, b: P, lv: number, amp: number, pts: P[]): void => {
    if (lv === 0) {
      pts.push(b);
      return;
    }
    const L = len3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const t = 0.38 + 0.24 * R();
    const m: P = [
      a[0] + (b[0] - a[0]) * t + gauss() * L * amp,
      a[1] + (b[1] - a[1]) * t + gauss() * L * amp * 0.75,
      a[2] + (b[2] - a[2]) * t + gauss() * L * amp,
    ];
    rough(a, m, lv - 1, amp, pts);
    rough(m, b, lv - 1, amp, pts);
  };

  /** A side channel that feels its way outward, forks now and then and dies away. */
  const twig = (from: P, dir: P, length: number, br: number, w: number, depth: number): void => {
    const steps = Math.max(5, Math.min(46, Math.round(length / Math.max(6, far * 0.0035))));
    const st = length / steps;
    let p = from;
    let d: P = [dir[0], dir[1], dir[2]];
    // It keeps heading roughly where it set out for, with a pull toward the ground.
    const pull = side.cg ? -0.05 : side.up ? 0.05 : 0;
    for (let i = 0; i < steps; i++) {
      const k = 1 - i / steps;
      d = [
        d[0] * 0.80 + dir[0] * 0.20 + gauss() * 0.40,
        d[1] * 0.80 + dir[1] * 0.20 + gauss() * 0.34 + pull,
        d[2] * 0.80 + dir[2] * 0.20 + gauss() * 0.40,
      ];
      const dl = len3(d[0], d[1], d[2]);
      d = [d[0] / dl, d[1] / dl, d[2] / dl];
      const s = st * (0.55 + 0.9 * R());
      const q: P = [p[0] + d[0] * s, Math.max(groundY + 4, p[1] + d[1] * s), p[2] + d[2] * s];
      put(p, q, 1, br * Math.pow(k, 0.8), w * (0.4 + 0.6 * k));
      if (depth < 3 && i > 1 && R() < 0.085) {
        const e: P = [d[0] + gauss() * 1.1, d[1] + gauss() * 0.8, d[2] + gauss() * 1.1];
        const el = len3(e[0], e[1], e[2]);
        twig(q, [e[0] / el, e[1] / el, e[2] / el], length * k * (0.25 + 0.45 * R()), br * k * 0.62, w * 0.75, depth + 1);
      }
      p = q;
    }
  };

  /** A long, strong channel from one place to another with its own side twigs. */
  const arm = (a: P, b: P, br: number, w: number, sideways: number, end: number, twigs: number): void => {
    const pts: P[] = [a];
    rough(a, b, 7, 0.125, pts);
    const N = pts.length - 1;
    const L = len3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    for (let k = 1; k <= N; k++) {
      const f = 1 + (end - 1) * (k / N);
      put(pts[k - 1], pts[k], sideways, br * f, w * (0.4 + 0.6 * f));
    }
    for (let c = 0; c < twigs; c++) {
      const at = 4 + Math.floor(R() * (N - 6));
      const p = pts[at];
      const q = pts[at - 4];
      const e: P = [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
      const l = len3(e[0], e[1], e[2]);
      const h: P = [e[0] / l + gauss() * 1.3, e[1] / l + gauss() * 0.7, e[2] / l + gauss() * 1.3];
      const hl = len3(h[0], h[1], h[2]);
      twig(p, [h[0] / hl, h[1] / hl, h[2] / hl], L * (0.05 + 0.32 * Math.pow(R(), 2)), br * 0.4 * (1 + (end - 1) * (at / N)), w * 0.55, 1);
    }
  };
  const mainAt = (t: number): P => {
    const q = segs[Math.min(eMain - 1, Math.max(0, Math.floor(t * eMain)))];
    return q ? [q.ax, q.ay, q.az] : [O.x, O.y, O.z];
  };
  const w1 = segs.length ? segs[0].width : 1;
  // Walk the tree one unbroken channel at a time.
  let i = 0;
  while (i < segs.length) {
    const start = i;
    const isMain = i < eMain || i >= eStream;
    const nodes: P[] = [[segs[i].ax, segs[i].ay, segs[i].az]];
    let brSum = 0;
    let wSum = 0;
    while (i < segs.length) {
      const q = segs[i];
      const l = nodes[nodes.length - 1];
      if (i > start && (len3(q.ax - l[0], q.ay - l[1], q.az - l[2]) > 1 || (i < eMain || i >= eStream) !== isMain)) break;
      nodes.push([q.bx, q.by, q.bz]);
      brSum += q.bright;
      wSum += q.width;
      i++;
    }
    const cnt = nodes.length - 1;
    if (cnt < 1) continue;
    const w0 = wSum / cnt;
    const b0 = isMain ? 1 : Math.min(0.42, (brSum / cnt) * 0.72);
    const pts: P[] = [nodes[0]];
    const lv = isMain ? 3 : 3;
    for (let k = 1; k <= cnt; k++) rough(nodes[k - 1], nodes[k], lv, 0.17, pts);
    const N = pts.length - 1;
    // Slow changes in brightness along the channel; neighbours never jump.
    const ph = R() * 6.28;
    for (let k = 1; k <= N; k++) {
      const u = k / N;
      const breathe = 1 + 0.14 * Math.sin(u * 19 + ph) + 0.10 * Math.sin(u * 47 + ph * 2);
      const taper = isMain ? 1 : Math.pow(1 - 0.94 * u, 0.75);
      put(pts[k - 1], pts[k], isMain ? 0 : 1, b0 * breathe * taper, w0 * (isMain ? 1 : 0.35 + 0.65 * taper));
    }
    // Fine side channels.
    const total = far * (isMain ? 1 : Math.min(1, cnt / 24));
    const count = Math.round((isMain ? 24 + 16 * tree.strength : 3 + R() * 4) * bushy);
    for (let c = 0; c < count; c++) {
      const at = 1 + Math.floor((isMain ? 0.04 + 0.92 * R() : 0.1 + 0.8 * R()) * (N - 2));
      const a = pts[Math.max(0, at - 5)];
      const p = pts[at];
      const ld = len3(p[0] - a[0], p[1] - a[1], p[2] - a[2]);
      const along: P = [(p[0] - a[0]) / ld, (p[1] - a[1]) / ld, (p[2] - a[2]) / ld];
      const spread = 0.55 + 0.75 * R();
      const e: P = [
        along[0] + gauss() * 1.5 * spread,
        along[1] * 0.9 + gauss() * 0.7 * spread,
        along[2] + gauss() * 1.5 * spread,
      ];
      const el = len3(e[0], e[1], e[2]);
      // Many short ones, a few long.
      const L = total * (0.012 + 0.21 * Math.pow(R(), 3)) * (0.7 + 0.3 * bushy) * (side.flat ? 1.3 : 1);
      twig(p, [e[0] / el, e[1] / el, e[2] / el], L, b0 * (isMain ? 0.20 : 0.5) * (0.35 + 0.65 * R()), w0 * 0.5, 1);
    }
  }
  // More than one path to the ground: these carry the full current, so they are nearly as bright.
  for (let c = 0; c < contacts; c++) {
    const a = mainAt(0.12 + 0.55 * R());
    const an = R() * 6.283;
    const drop = Math.max(50, a[1] - groundY);
    const out2 = drop * (0.35 + 0.9 * R());
    arm(a, [a[0] + Math.cos(an) * out2, groundY - 6, a[2] + Math.sin(an) * out2], 0.6 + 0.35 * R(), w1 * 0.85, 0, 1, Math.round(9 * bushy));
  }
  // Roots feeling along the underside of the cloud before the channel dives.
  for (let c = 0; c < roots; c++) {
    const a = mainAt(0.02 + 0.08 * R());
    // Only along cloud: a root that would run out into clear air is tried elsewhere, or left out.
    let an = 0;
    let L = 0;
    let found = false;
    for (let k = 0; k < 8 && !found; k++) {
      an = R() * 6.283;
      L = far * (0.25 + 0.65 * R()) * (1 - k * 0.08);
      found = inCloud(a[0] + Math.cos(an) * L, a[1], a[2] + Math.sin(an) * L) && inCloud(a[0] + Math.cos(an) * L * 0.5, a[1], a[2] + Math.sin(an) * L * 0.5);
    }
    if (!found) continue;
    arm(a, [a[0] + Math.cos(an) * L, a[1] + far * (R() * 0.10 - 0.03), a[2] + Math.sin(an) * L], 0.20 + 0.18 * R(), w1 * 0.5, 1, 0.12, Math.round(6 * bushy));
  }
  // Crawlers and in-cloud flashes spread like a river delta, not a line.
  for (let c = 0; c < arms; c++) {
    const t = 0.08 + 0.8 * R();
    const a = mainAt(t);
    const b2 = mainAt(Math.min(0.98, t + 0.15));
    const dx = b2[0] - a[0];
    const dz = b2[2] - a[2];
    const turn = (R() < 0.5 ? -1 : 1) * (0.35 + 0.85 * R());
    const base = Math.atan2(dz, dx) + turn;
    const L = far * (0.22 + 0.42 * R());
    if (!side.up && !inCloud(a[0] + Math.cos(base) * L, a[1] + 200, a[2] + Math.sin(base) * L)) continue;
    const rise = side.up ? L * (0.2 + 0.7 * R()) : L * (R() - 0.5) * 0.25;
    arm(a, [a[0] + Math.cos(base) * L, a[1] + rise, a[2] + Math.sin(base) * L], 0.35 + 0.4 * R(), w1 * 0.7, 1, 0.1, Math.round(9 * bushy));
  }

  return { data: out.slice(0, n * STRIDE), count: n, origin: O };
}

/** A bolt's tree as it is, each piece kinked once: next to no work, so any number can be made in one frame. */
export function quickBolt(tree: BoltTree, seed: number, sunk: (x: number, y: number, z: number) => number): BoltDetail {
  const R = rng32(Math.floor(seed * 7919) + 29);
  const segs = tree.segs;
  const [eMain, , , eStream] = tree.kindEdges;
  const first = segs[0];
  const O = new THREE.Vector3(first ? first.ax : 0, first ? first.ay : 0, first ? first.az : 0);
  let far = 1;
  for (const q of segs) far = Math.max(far, len3(q.bx - O.x, q.by - O.y, q.bz - O.z));
  const out = new Float32Array(CROWD_PIECES * STRIDE);
  let n = 0;
  for (let i = 0; i < segs.length && n + 2 <= CROWD_PIECES; i++) {
    const q = segs[i];
    const main = i < eMain || i >= eStream;
    const kink = len3(q.bx - q.ax, q.by - q.ay, q.bz - q.az) * 0.2;
    const mx = (q.ax + q.bx) / 2 + (R() - 0.5) * 2 * kink;
    const my = (q.ay + q.by) / 2 + (R() - 0.5) * kink;
    const mz = (q.az + q.bz) / 2 + (R() - 0.5) * 2 * kink;
    for (let h = 0; h < 2; h++) {
      const ax = h ? mx : q.ax, ay = h ? my : q.ay, az = h ? mz : q.az;
      const bx = h ? q.bx : mx, by = h ? q.by : my, bz = h ? q.bz : mz;
      // Hidden where it runs inside the cloud, like the finely drawn channels.
      const deep = Math.max(0, Math.min(1, (sunk(bx, by, bz) - 60) / 420));
      const bright = (main ? 1 : Math.min(0.42, q.bright * 0.72)) * Math.pow(1 - deep, 1.5);
      if (bright < 0.012) continue;
      out.set([ax - O.x, ay - O.y, az - O.z, len3(ax - O.x, ay - O.y, az - O.z) / far, bx - O.x, by - O.y, bz - O.z, main ? 0 : 1, bright, q.width * (main ? 1 : 0.6)], n * STRIDE);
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
uniform float uW, uReveal, uSide, uFI;
#endif
uniform mat3 uB;
uniform float uTN, uH, uAsp;
out vec2 vP;
flat out vec4 vS;
flat out vec3 vI;
/** One over the distance ahead of both ends. */
flat out vec2 vFar;
void main() {
#ifdef CROWD
  int id = gl_InstanceID / CROWD_PIECES;
  vec4 s0 = texelFetch(uState, ivec2(0, id), 0);
  vec4 s1 = texelFetch(uState, ivec2(1, id), 0);
  float uFI = s0.x, uReveal = s0.y, uSide = s0.z, uW = s0.w;
  vec3 uO = s1.xyz;
  vT = s1.w;
  vHue = texelFetch(uState, ivec2(2, id), 0);
#endif
  vec3 a = aA.xyz + uO;
  vec3 b = aB.xyz + uO;
  a = vec3(dot(a, uB[0]), dot(a, uB[1]), dot(a, uB[2]));
  b = vec3(dot(b, uB[0]), dot(b, uB[1]), dot(b, uB[2]));
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vP = vec2(0.0);
  vS = vec4(0.0);
  vI = vec3(0.0);
  vFar = vec2(1.0);
  float lit = aB.w > 0.5 ? uSide : 1.0;
  if (uReveal < 1.0) {
    // Leader: bright, busy tips feeling forward, a faint trail behind them.
    float back = uReveal - aA.w;
    if (back < 0.0) return;
    lit = 0.5 + 2.4 * exp(-back * 18.0);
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
  float phys = 3.0 * aC.y * uW / (0.5 * (a.z + b.z)) * k;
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
  float T = clamp(texture(uBoltT, gl_FragCoord.xy * uTexel)[uSlot], 0.0, 1.0);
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
  float x = d / (w * 1.5);
  float sheath = 1.0 / pow(1.0 + x * x, 1.6);
  float air = exp(-d / halo);
  // Air glows violet-blue; only the over-exposed core of a strong channel burns to white.
  // Cloud and rain are drops far bigger than the waves of light, so they dim every colour alike: a veiled
  // channel does not redden. The little colour left in its scattered glow is cool.
  vec3 hue = mix(vec3(0.70, 0.80, 1.0), pow(tint, vec3(1.9)), T);
  // Between strokes a channel in clear air cools a little toward an ember.
  hue = mix(hue, vec3(1.0, 0.68, 0.48), cooled * 0.45 * T * T);
  vec3 white = mix(hue, vec3(1.0), clamp(0.15 + vI.x, 0.0, 0.88));
  // Cloud or rain in front swallows the sharp channel first; its scattered glow gets through longer.
  float sharp = T * T;
  float soft = sqrt(T) * (1.0 + 1.2 * (1.0 - T));
  vec3 c = white * core * 6.0 * sharp + hue * (sheath * 0.75 * sharp + air * 0.10 * soft);
  o = vec4(c * vI.x * edge * clear, 1.0);
}
`;

/** What one lightning slot shows this frame. */
export interface BoltShow {
  detail: BoltDetail;
  /** Brightness now, how far the leader has grown (1 = done), and how lit the side channels are. */
  fi: number;
  reveal: number;
  side: number;
  hue: THREE.Vector3;
  /** 0 fresh and white-hot, 1 cooled to a dull ember. */
  cool: number;
  width: number;
}

export interface BoltCamera {
  pos: THREE.Vector3;
  basis: THREE.Matrix3;
  tanHalfFov: number;
  w: number;
  h: number;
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
      uniforms: { ...far, uState: { value: null }, uB: { value: new THREE.Matrix3() }, uTN: { value: 1 }, uH: { value: 1 }, uAsp: { value: 1 } },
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
          uSide: { value: 1 },
          uFI: { value: 0 },
          uHue: { value: new THREE.Vector3(1, 1, 1) },
          uTexel: { value: new THREE.Vector2() },
          uBoltT: { value: occlusion },
          uSlot: { value: i },
          uCool: { value: 0 },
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
      u.uSide.value = b.side;
      u.uFI.value = b.fi;
      u.uCool.value = b.cool;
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
