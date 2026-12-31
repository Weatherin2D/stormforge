/**
 * Shaders of towns and roads. They are drawn between the land and the clouds, with the same rays as both,
 * so cloud, rain, haze and shadow lie over them as over the land. Everything on the walls and in the
 * streets (windows, bricks, tiles, lane lines, lamp light) is worked out per pixel from sizes in metres.
 */
import { M, SURFACE } from "../../town/buildings";
import { FLAG, ROAD_SURFACE } from "../../town/roadMesh";
import { plantHead } from "../land/plantShader";
import { DAYLIGHT_GLSL, NOISE_GLSL } from "../shaft/shaftShader";

const place = /* glsl */ `
/** Where the piece of town this belongs to lies, from the viewer, m. */
uniform vec3 uOff;
/** This frame's shift of all rays. */
uniform vec2 uShake;
#ifdef DEPTH_ONLY
uniform mat4 uFrom;
#endif
/** Things that lie on each other come a hair closer to the viewer, layer by layer, which moves nothing in the picture. */
void put(vec3 rel, float layer) {
#ifdef DEPTH_ONLY
  gl_Position = uFrom * vec4(rel, 1.0);
#else
  gl_Position = projectionMatrix * viewMatrix * vec4(rel * (1.0 - layer * 0.0007), 1.0);
  gl_Position.xy -= uShake * gl_Position.w;
#endif
}
`;

const litHead = /* glsl */ `${plantHead}${place}
out vec3 vRel;
out float vOpen;
void light(vec3 rel, vec3 foot) {
  vRel = rel;
#ifndef DEPTH_ONLY
  lightAt(foot + uCam, foot);
  vOpen = gSkyVis;
#else
  vOpen = 1.0; vSunL = vec3(0.0); vAmbL = vec3(0.0); vFog = vec4(0.0);
#endif
}
`;

export const groundVertex = /* glsl */ `${litHead}
/** across, along, length, kind */
in vec4 aAt;
/** half width, lanes, median, condition */
in vec4 aRoad;
/** lane width, flags, lamp gap, layer + seed */
in vec4 aMore;
out vec3 vN;
out vec2 vUv;
flat out vec2 vKind;
flat out vec4 vRoad;
flat out vec4 vMore;
void main() {
  vec3 rel = position + uOff;
  vN = normal;
  vUv = aAt.xy;
  vKind = aAt.zw;
  vRoad = aRoad;
  vMore = aMore;
  light(rel, rel);
  put(rel, floor(aMore.w));
}
`;

export const partVertex = /* glsl */ `${litHead}
/** x, y, z, turn */
in vec4 iAt;
/** width, height, depth, material */
in vec4 iSize;
/** colour, seed, depth of the foot in the ground, height of the foot over it */
in vec4 iLook;
out vec3 vN;
/** From the middle of its foot, m; y from the ground. */
out vec3 vL;
flat out vec3 vSize;
out vec3 vNl;
flat out vec4 vLook;
flat out float vMat;
void main() {
  vec3 p = position * iSize.xyz;
  float c = cos(iAt.w);
  float s = sin(iAt.w);
  mat3 turn = mat3(c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c);
  vNl = normalize(normal / max(iSize.xyz, vec3(0.01)));
  vN = turn * vNl;
  vL = vec3(p.x, p.y - iLook.z, p.z);
  vSize = vec3(iSize.x, iSize.y - iLook.z, iSize.z);
  vLook = iLook;
  vMat = iSize.w;
  vec3 at = iAt.xyz + uOff;
  vec3 rel = at + turn * p;
  light(rel, vec3(at.x, rel.y, at.z));
  put(rel, 0.0);
}
`;

export const crownVertex = /* glsl */ `${litHead}
/** x, y, z, height */
in vec4 iAt;
in float iSeed;
/** Nearer than this the real trees stand, m. */
uniform float uNear;
out vec3 vN;
out vec3 vL;
out float vSeed;
/** 1 for the trunk. */
out float vTrunk;
void main() {
  vec3 at = iAt.xyz + uOff;
  float size = 1.0;
#ifndef DEPTH_ONLY
  if (uNear > 0.0) size = smoothstep(uNear * 0.86, uNear, length(at));
#endif
  float a = iSeed * 40.0;
  float c = cos(a);
  float s = sin(a);
  mat3 turn = mat3(c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c);
  float wide = mix(0.75, 1.15, fract(iSeed * 7.7));
  vec3 p = turn * (position * vec3(wide, 1.0, wide)) * iAt.w * size;
  vN = turn * normal;
  vL = position * 3.0 + iSeed * 17.0;
  vSeed = iSeed;
  vTrunk = uv.x;
  vec3 rel = at + p;
  light(rel, rel);
  if (size < 0.02) gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
  else put(rel, 0.0);
}
`;

export const depthFragment = /* glsl */ `
precision highp float;
out vec4 o;
void main() { o = vec4(0.0); }
`;

const fragHead = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uMoon;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uTime;
uniform float uDawn;
uniform float uUnit;
uniform float uTanHalfFov;
uniform vec2 uRes;
uniform float uGrid;
uniform float uDither;
uniform sampler2D uGrain;
uniform sampler2D uCover;
/** Land and sky as drawn before, and the haze colour with the distance of the ground. */
uniform sampler2D uUnder;
uniform sampler2D uUnderB;
/** The town as the sun sees it: near the viewer in the left half, further out in the right one. */
uniform sampler2D uShade;
uniform mat4 uShadeM[2];
/** xyz: from where the shadows were drawn to the viewer; w: 1 while there are any. */
uniform vec4 uShadeAt;
/** 1 when the lights are on. */
uniform float uNight;
/** Grass of this climate. */
uniform vec3 uTurf;
const float EARTH_R = 6371000.0;
${NOISE_GLSL}${DAYLIGHT_GLSL}
in vec3 vRel;
in vec3 vN;
in float vOpen;
in vec3 vSunL;
in vec3 vAmbL;
in vec4 vFog;
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 oH;

vec4 grm(vec2 p, float size, float foot) {
  return textureLod(uGrain, p / size, max(log2(max(foot, 1e-3) * 256.0 / size), 0.0));
}
/** Share of a pixel w wide that a stripe of half width h covers, d from its middle. */
float stripe(float d, float h, float w) {
  w = max(w, 1e-4);
  return clamp((min(d + 0.5 * w, h) - max(d - 0.5 * w, -h)) / w, 0.0, 1.0);
}
/** The same for stripes that repeat: one of half width h in the middle of every p metres. */
float stripes(float x, float p, float h, float w) {
  float d = (fract(x / p) - 0.5) * p;
  return mix(stripe(d, h, w), 2.0 * h / p, smoothstep(0.45, 1.0, w / p));
}
float wide(float v) { return (abs(dFdx(v)) + abs(dFdy(v))) / uGrid; }

/** Hides what lies behind a hill. The land and what is built on it never fit exactly, so a little grace. */
void behindHills(float dist) {
  float g = abs(texelFetch(uUnderB, ivec2(gl_FragCoord.xy), 0).a);
  if (g > 2.9e4) return;
  g *= max(uUnit, 1.0);
  if (dist > g + min(1.5 / max(-vRel.y / dist, 0.01), 0.06 * dist + 3.0)) discard;
}

float sunHere(vec3 n) {
  if (uShadeAt.w < 0.5) return 1.0;
  vec3 at = vRel + uShadeAt.xyz + n * 0.12;
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uDither);
  for (int k = 0; k < 2; k++) {
    vec3 q = (uShadeM[k] * vec4(at + n * float(k) * 0.9, 1.0)).xyz;
    if (any(greaterThan(abs(q.xy), vec2(0.985))) || q.z > 1.0) continue;
    vec2 uv = q.xy * 0.5 + 0.5;
    float lit = 0.0;
    for (int i = 0; i < 4; i++) {
      float a = (float(i) + ign) * 1.5708;
      vec2 d = vec2(cos(a), sin(a)) * (0.5 + 0.6 * float(i & 1)) / 2048.0;
      vec2 s = clamp(uv + d, 0.001, 0.999);
      lit += step(q.z * 0.5 + 0.5, textureLod(uShade, vec2((s.x + float(k)) * 0.5, s.y), 0.0).r + (k == 0 ? 0.0004 : 0.0008));
    }
    return lit * 0.25;
  }
  return 1.0;
}

vec4 coverHere() {
  vec2 uv = (vRel.xz + uCam.xz - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz);
  return texture(uCover, clamp(uv, 0.004, 0.996));
}

/** What a polished surface mirrors: sky, or the grey cloud over it. */
vec3 mirrored(vec3 rd, vec3 n) {
  vec3 r = reflect(rd, n);
  float up = r.y;
  r.y = abs(r.y) + 0.02;
  vec3 s = sky(normalize(r));
  s = mix(vec3(dot(s, vec3(0.25, 0.6, 0.15))) * vec3(0.42, 0.45, 0.49), s, vOpen);
  // Toward the ground it mirrors the street and the houses across it.
  return mix(s, (vAmbL + 0.3 * vSunL) * vec3(0.10, 0.10, 0.095), smoothstep(0.05, -0.12, up));
}

void finish(vec3 c, float dist) {
  c = mix(c, vFog.rgb, vFog.a);
  ivec2 px = ivec2(gl_FragCoord.xy);
  o = vec4(max(c, 0.0), texelFetch(uUnder, px, 0).a);
  oH = vec4(texelFetch(uUnderB, px, 0).rgb, min(dist / max(uUnit, 1.0), 2.8e4));
}
`;

const n = (v: number) => v.toFixed(1);

export const groundFragment = /* glsl */ `${fragHead}
in vec2 vUv;
flat in vec2 vKind;
flat in vec4 vRoad;
flat in vec4 vMore;
bool has(float f) { return mod(floor(vMore.y / f + 0.01), 2.0) > 0.5; }

vec3 asphalt(vec2 p, float good, float foot, out float rough) {
  float g1 = grm(p, 41.0, foot).g;
  float g2 = grm(p, 2.3, foot).a;
  float g3 = grm(p.yx, 0.61, foot).b;
  vec3 c = mix(vec3(0.115, 0.112, 0.106), vec3(0.064, 0.0645, 0.066), good) * (0.86 + 0.28 * g1) * (0.80 + 0.22 * g2 + 0.20 * g3);
  rough = g1;
  float worn = 1.0 - good;
  // Squares where the road was opened and closed again.
  vec2 q = p / vec2(7.0, 5.0);
  float h = hash(vec3(floor(q), 3.0));
  if (h < worn * 0.4) {
    vec2 f = abs(fract(q) - 0.5);
    float in_ = step(f.x, 0.15 + 0.28 * fract(h * 91.0)) * step(f.y, 0.12 + 0.3 * fract(h * 47.0));
    c = mix(c, vec3(0.042) * (0.9 + 0.3 * g2), in_ * 0.75);
  }
  // Cracks, and holes where nobody mends them.
  float n1 = abs(grm(p, 13.0, foot).b - 0.5);
  float n2 = abs(grm(p.yx + 3.0, 5.0, foot).g - 0.5);
  float open = smoothstep(0.55, 0.8, g1 + worn * 0.35);
  float crack = max(1.0 - smoothstep(0.0, 0.012 + 0.010 * worn, n1), 0.8 * (1.0 - smoothstep(0.0, 0.016, n2)) * open);
  c *= 1.0 - 0.65 * crack * smoothstep(0.15, 0.6, worn) * (1.0 - smoothstep(0.05, 0.4, foot));
  float hole = smoothstep(0.86, 0.90, grm(p, 11.0, foot).a) * smoothstep(0.55, 0.8, worn);
  c = mix(c, vec3(0.085, 0.072, 0.055) * (0.6 + 0.7 * g3), hole);
  return c;
}

/** Painted lines: lanes, edges, crossings and stop lines. */
float lines(float a, float s, float len, float good, vec2 p, float foot) {
  float wa = wide(a);
  float ws = wide(s);
  float half_ = vRoad.x;
  float lanes = vRoad.y;
  float m = vRoad.z;
  float lw = vMore.x;
  bool one = has(${n(FLAG.oneWay)});
  float paint = 0.0;
  float each_ = one ? lanes : max(1.0, floor(lanes * 0.5 + 0.01));
  float from = one ? -0.5 * lanes * lw : 0.5 * m;
  float b = one ? a : abs(a);
  float out_ = from + each_ * lw;
  float endA = has(${n(FLAG.crossA)}) ? 5.5 : has(${n(FLAG.stopA)}) ? 2.0 : 0.0;
  float endB = has(${n(FLAG.crossB)}) ? 5.5 : has(${n(FLAG.stopB)}) ? 2.0 : 0.0;
  float free_ = step(endA, s) * step(s, len - endB);
  if (has(${n(FLAG.lines)})) {
    bool fast = vKind.y < 1.5;
    float dash = stripes(s, fast ? 12.0 : 9.0, fast ? 2.0 : 1.5, ws);
    // Lanes merge into one line far off; the loop is short.
    for (float k = 1.0; k < 5.0; k++) {
      if (k > each_ - 0.5) break;
      paint = max(paint, stripe(b - from - k * lw, 0.065, wa) * dash);
    }
    if (half_ - out_ > 0.45 && (fast || !has(${n(FLAG.town)}))) paint = max(paint, stripe(b - out_, 0.07, wa));
    if (one) paint = max(paint, stripe(a - from, 0.07, wa));
    else if (m > 0.5) paint = max(paint, stripe(b - from, 0.07, wa));
    else if (lanes > 1.5) {
      float near_ = max(step(s, endA + 26.0), step(len - endB - 26.0, s)) * step(1.0, endA + endB);
      paint = max(paint, max(stripe(abs(a) - 0.12, 0.055, wa) * near_, stripe(a, 0.06, wa) * dash * (1.0 - near_)));
    }
    paint *= free_;
  }
  // Traffic keeps to the left.
  if (has(${n(FLAG.stopA)}) && a > 0.5 * m) paint = max(paint, stripe(s - (has(${n(FLAG.crossA)}) ? 5.0 : 1.2), 0.2, ws));
  if (has(${n(FLAG.stopB)}) && a < -0.5 * m) paint = max(paint, stripe(len - s - (has(${n(FLAG.crossB)}) ? 5.0 : 1.2), 0.2, ws));
  float bars = stripes(a, 1.1, 0.28, wa) * step(abs(a), half_ - 0.35) * step(0.5 * m - 0.3, abs(a));
  if (has(${n(FLAG.crossA)})) paint = max(paint, bars * stripe(s - 2.4, 1.5, ws));
  if (has(${n(FLAG.crossB)})) paint = max(paint, bars * stripe(len - s - 2.4, 1.5, ws));
  float worn = smoothstep(good * 1.25 - 0.12, good * 1.25 + 0.2, 0.5 * grm(p, 3.1, foot).g + 0.5 * grm(p, 17.0, foot).b);
  return paint * (1.0 - worn) * mix(0.55, 0.95, good);
}

vec3 grassy(vec2 p, float foot, float kept) {
  float g1 = grm(p, 37.0, foot).g;
  float g2 = grm(p, 4.1, foot).a;
  float g3 = grm(p.yx, 0.7, foot).b;
  vec3 c = mix(uTurf, vec3(dot(uTurf, vec3(0.3, 0.6, 0.1))) * vec3(1.06, 1.02, 0.72), 0.42 - 0.12 * kept) * mix(vec3(1.0), vec3(0.80, 0.92, 0.80), kept);
  // Outside towns nobody waters it.
  if (!has(${n(FLAG.town)}) && vKind.y < 19.5) c = mix(c, vec3(0.225, 0.205, 0.112), 0.72);
  return c * (0.72 + 0.5 * g1) * (0.62 + 0.38 * g2 + 0.38 * g3) * mix(vec3(1.14, 1.0, 0.92), vec3(0.88, 0.98, 0.96), smoothstep(0.35, 0.65, grm(p.yx, 13.0, foot).r));
}
vec3 slabs(vec2 q, vec2 size, vec2 p, float foot, vec3 c) {
  float joint = max(1.0 - stripes(q.x + 0.5 * size.x, size.x, 0.5 * size.x - 0.012, wide(q.x)), 1.0 - stripes(q.y + 0.5 * size.y, size.y, 0.5 * size.y - 0.012, wide(q.y)));
  float each_ = mix(hash(vec3(floor(q / size), 5.0)), 0.5, smoothstep(0.3, 1.2, foot));
  return c * (0.86 + 0.22 * each_) * (0.82 + 0.36 * grm(p, 3.7, foot).g) * (0.9 + 0.2 * grm(p, 23.0, foot).r) * (1.0 - 0.5 * joint);
}

void main() {
  float dist = length(vRel);
  behindHills(dist);
  vec3 rd = vRel / dist;
  vec3 n = normalize(vN);
  float kind = vKind.y;
  bool wall = abs(n.y) < 0.5;
  if (wall && dot(n, rd) > 0.0) n = -n;
  float face = max(-dot(rd, n), 0.0);
  float foot = dist * 2.0 * uTanHalfFov / (uRes.y * uGrid) / sqrt(max(face, 0.004));
  vec2 p = vRel.xz + uCam.xz;
  float a = vUv.x;
  float s = vUv.y;
  float len = vKind.x;
  float good = vRoad.w;
  float seed = fract(vMore.w);
  vec3 alb;
  float gloss = 0.35;
  float busy = 0.0;
  vec3 glow = vec3(0.0);
  if (kind < 8.5 && kind != 5.0 && kind != 6.0) {
    float r;
    alb = asphalt(p, good, foot, r);
    gloss = 1.0;
    busy = 0.7;
    if (kind < 7.5) {
      float lw = max(vMore.x, 2.0);
      float from = has(${n(FLAG.oneWay)}) ? -0.5 * vRoad.y * lw : mod(vRoad.y, 2.0) > 0.5 ? -0.5 * lw : 0.5 * vRoad.z;
      float q = fract((abs(a) - from) / lw) - 0.5;
      // Tyres polish two tracks in every lane, and oil drips between them.
      float inLane = step(abs(a), from + 0.5 * vRoad.y * lw + 0.1);
      alb *= 1.0 + inLane * (0.10 * exp(-pow((abs(q) - 0.24) * 14.0, 2.0)) - 0.14 * exp(-q * q * 160.0));
      if (kind == 7.0) alb = mix(alb, vec3(0.17, 0.155, 0.135) * (0.8 + 0.4 * r), 0.6);
      if (kind == 4.0 || kind == 3.0 && !has(${n(FLAG.town)})) {
        // Grass and gravel nibble at the edge.
        float nib = smoothstep(-0.25, 0.15, abs(a) - vRoad.x + 0.45 * grm(p, 2.9, foot).a * (1.3 - good));
        alb = mix(alb, mix(vec3(0.15, 0.125, 0.095), grassy(p, foot, 0.0), 0.5), nib);
      }
      if (kind == 4.0) alb = mix(alb, grassy(p, foot, 0.0), 0.45 * (1.0 - good) * exp(-a * a * 9.0) * smoothstep(0.35, 0.7, grm(p, 9.0, foot).g));
      float paint = lines(a, s, len, good, p, foot);
      alb = mix(alb, vec3(0.52, 0.52, 0.50), paint);
    }
  } else if (kind == 5.0 || kind == ${n(ROAD_SURFACE.loose)}) {
    float g = grm(p, 0.9, foot).b;
    float g2 = grm(p, 0.31, foot).a;
    alb = vec3(0.235, 0.205, 0.165) * (0.62 + 0.45 * g + 0.35 * g2) * (0.86 + 0.28 * grm(p, 31.0, foot).g);
    if (kind == 5.0) {
      float tr = exp(-pow((abs(abs(a) - 0.5 * vMore.x) - 0.78) * 2.6, 2.0));
      alb *= 1.0 + 0.22 * tr;
      alb = mix(alb, grassy(p, foot, 0.0), smoothstep(vRoad.x - 0.75, vRoad.x + 0.1, abs(a) + 0.8 * (grm(p, 3.3, foot).a - 0.5)) * 0.85);
      alb *= 1.0 - 0.45 * smoothstep(0.80, 0.9, grm(p, 8.0, foot).a) * (1.0 - good);
    }
    gloss = 0.5;
  } else if (kind == 6.0) {
    vec3 earth = vec3(0.185, 0.128, 0.080) * (0.66 + 0.4 * grm(p, 1.3, foot).b + 0.3 * grm(p, 0.4, foot).a);
    vec3 green = grassy(p, foot, 0.0);
    float w = 0.5 * (grm(p, 3.1, foot).g - 0.5);
    float rut = 1.0 - smoothstep(0.30, 0.52, abs(abs(a) - 0.82) + w * 0.6);
    float side = smoothstep(vRoad.x - 0.7, vRoad.x - 0.1, abs(a) + w);
    alb = mix(mix(earth * 1.15, green, 0.62 * smoothstep(0.35, 0.6, grm(p, 2.2, foot).a)), earth * 0.86, rut);
    alb = mix(alb, green, side);
    gloss = 0.6 * rut;
  } else if (kind == ${n(ROAD_SURFACE.walk)}) {
    alb = slabs(vUv, vec2(1.5), p, foot, mix(vec3(0.20, 0.19, 0.175), vec3(0.285, 0.275, 0.255), good));
  } else if (kind == ${n(ROAD_SURFACE.kerb)}) {
    alb = vec3(0.27, 0.265, 0.25) * (0.75 + 0.4 * grm(vec2(s, a), 2.7, foot).g) * (1.0 - 0.4 * (1.0 - stripes(s, 1.2, 0.585, wide(s))));
  } else if (kind == ${n(ROAD_SURFACE.verge)}) {
    vec3 path = slabs(vec2(a - 1.9, s), vec2(1.5), p, foot, mix(vec3(0.20, 0.19, 0.175), vec3(0.285, 0.275, 0.255), good));
    float edge = 1.9 + 0.18 * (grm(p, 1.9, foot).a - 0.5) * (1.6 - good);
    alb = mix(path, grassy(p, foot, 0.5), max(1.0 - smoothstep(edge - 0.05, edge + 0.05, a), smoothstep(3.35, 3.45, a)));
  } else if (kind == ${n(ROAD_SURFACE.bank)}) {
    vec3 stones = mix(vec3(0.175, 0.15, 0.115) * (0.8 + 0.4 * grm(p, 0.5, foot).b), grassy(p, foot, 0.0), 0.45);
    alb = mix(stones, grassy(p, foot, 0.0), smoothstep(0.1, 0.9, a + 0.9 * (grm(p, 2.7, foot).g - 0.5)));
  } else if (kind == ${n(ROAD_SURFACE.bridge)}) {
    alb = vec3(0.30, 0.292, 0.275) * (0.72 + 0.3 * grm(vec2(s, a), 9.0, foot).g + 0.2 * grm(vec2(s * 4.0, a * 0.4), 5.0, foot).a);
    alb *= 1.0 - 0.45 * (1.0 - stripes(s, 6.0, 2.98, wide(s))) * step(foot, 0.6);
  } else if (kind == ${n(ROAD_SURFACE.rail)}) {
    alb = vec3(0.36, 0.37, 0.38) * (0.62 + 0.55 * abs(sin(a * 17.4)));
  } else if (kind == ${n(SURFACE.lawn)}) {
    alb = grassy(p, foot, 0.35);
  } else if (kind == ${n(SURFACE.garden)}) {
    alb = grassy(p, foot, 0.3 + 0.7 * grm(p, 61.0, foot).b);
    // Flower beds and bare patches.
    alb = mix(alb, vec3(0.105, 0.078, 0.052) * (0.7 + 0.6 * grm(p, 0.8, foot).a), smoothstep(0.76, 0.82, grm(p, 27.0, foot).a) * 0.8);
  } else if (kind == ${n(SURFACE.paving)}) {
    alb = slabs(vUv, vec2(0.9, 0.6), p, foot, mix(vec3(0.26, 0.245, 0.22), vec3(0.20, 0.20, 0.20), step(0.5, seed)));
  } else if (kind == ${n(SURFACE.concrete)} || kind == ${n(SURFACE.yard)}) {
    alb = slabs(vUv, vec2(5.0), p, foot, vec3(0.225, 0.22, 0.205));
    alb *= 1.0 - 0.5 * smoothstep(0.7, 0.92, grm(p, 14.0, foot).a) * grm(p, 3.0, foot).g;
  } else if (kind == ${n(SURFACE.parking)}) {
    float r;
    alb = asphalt(p, 0.72, foot, r);
    float w = mod(len, 1000.0);
    float d = floor(len / 1000.0);
    float row = mod(s, 17.0);
    float bay = max(step(row, 5.4), step(11.7, row)) * step(s - row + (row < 5.4 ? 5.4 : 17.0), d + 0.6);
    alb = mix(alb, vec3(0.48), 0.8 * bay * (1.0 - stripes(a + 1.3 - 1.3, 2.6, 1.24, wide(a))));
    gloss = 1.0;
    busy = 0.5;
  } else if (kind == ${n(SURFACE.park)}) {
    float mown = 0.5 + 0.5 * sin((a + s * 0.3) * 1.05);
    alb = grassy(p, foot, 0.5) * (1.0 + 0.10 * (mix(step(0.5, mown), 0.5, smoothstep(0.5, 3.0, foot)) - 0.5));
    float curl = abs(grm(p, 260.0, foot).r - 0.5);
    alb = mix(alb, vec3(0.245, 0.21, 0.16) * (0.8 + 0.4 * grm(p, 1.1, foot).b), 1.0 - smoothstep(0.008, 0.012, curl));
  } else if (kind == ${n(SURFACE.drive)}) {
    alb = seed < 0.6 ? vec3(0.255, 0.245, 0.225) * (0.78 + 0.4 * grm(p, 2.9, foot).g) : slabs(vUv, vec2(0.22, 0.11), p, foot, vec3(0.22, 0.13, 0.095));
    alb *= 1.0 - 0.3 * exp(-pow((abs(a - 1.55) - 0.75) * 3.0, 2.0));
  } else if (kind == ${n(SURFACE.pool)}) {
    float w = mod(len, 1000.0);
    float d = floor(len / 1000.0);
    float rim = min(min(a, w - a), min(s, d + 0.8 - s));
    vec2 wob = vec2(grm(p + uTime * 0.05, 1.7, foot).g, grm(p.yx - uTime * 0.04, 1.3, foot).b) - 0.5;
    alb = mix(vec3(0.045, 0.24, 0.29), vec3(0.09, 0.36, 0.40), grm(p + wob * 0.4, 1.1, foot).a);
    n = normalize(vec3(wob.x * 0.12, 1.0, wob.y * 0.12));
    if (rim < 0.32) alb = vec3(0.36, 0.34, 0.30);
    else {
      float f = 0.04 + 0.7 * pow(1.0 - face, 5.0);
      glow += mirrored(rd, n) * f + vec3(0.02, 0.10, 0.12) * uNight * 0.6;
    }
  } else {
    alb = slabs(vUv, vec2(1.1, 0.8), p, foot, vec3(0.24, 0.225, 0.20));
  }

  // Wet, snowy, lit.
  vec4 cv = coverHere();
  float wet = smoothstep(0.03, 0.6, cv.r) * (wall ? 0.4 : 1.0);
  float depth = cv.g * 0.1;
  float snow = wall ? 0.0 : smoothstep(0.1, 0.5, depth / 0.032 - 0.35 * grm(p, 3.0, foot).g) * (1.0 - busy * exp(-pow((abs(abs(a) - 1.7) - 0.8) * 1.6, 2.0)));
  alb = mix(alb, alb * 0.52, wet);
  alb = mix(alb, vec3(0.60, 0.635, 0.70), snow);
  float sun = max(dot(n, uSun), 0.0);
  if (sun > 0.0 && dot(vSunL, vec3(1.0)) > 0.001) sun *= sunHere(n);
  vec3 c = alb * (vAmbL * (0.62 + 0.38 * n.y * n.y) * (n.y < -0.5 ? 0.35 : 1.0) + vSunL * sun) + glow;
  if (!wall && wet > 0.01) {
    float puddle = smoothstep(0.60, 0.75, grm(p, 6.0, foot).g + 0.35 * (1.0 - good)) * gloss;
    float f = 0.02 + 0.98 * pow(1.0 - face, 5.0);
    c = mix(c, mix(vFog.rgb, vAmbL * 0.6, 0.3), clamp(wet * gloss * (0.06 + 0.9 * f) * (0.5 + 0.8 * puddle), 0.0, 0.85) * (1.0 - snow));
  }
  if (uNight > 0.01) {
    float lamp = 0.0;
    float gap = vMore.z;
    if (kind < 12.5 && gap > 1.0) {
      float at = kind == ${n(ROAD_SURFACE.walk)} || kind == ${n(ROAD_SURFACE.verge)} ? vRoad.x + a : abs(a);
      float right = kind < 7.5 ? sign(a) : 0.0;
      float h = 8.0;
      for (int side = 0; side < 2; side++) {
        if (!has(side == 0 ? ${n(FLAG.lampR)} : ${n(FLAG.lampL)})) continue;
        float first = side == 0 ? 0.5 : 1.0;
        float k = max(floor(s / gap - first + 0.5), 0.0);
        float sk = gap * (k + first);
        if (sk > len - 3.0) sk -= gap;
        if (sk < 0.0) continue;
        float x = right * (side == 0 ? 1.0 : -1.0) < 0.0 ? at + vRoad.x - 1.4 : at - vRoad.x + 1.4;
        float d = (x * x + (s - sk) * (s - sk)) / (h * h);
        lamp += 1.0 / ((1.0 + d) * (1.0 + d));
      }
    } else if (kind == 8.0 || kind == ${n(ROAD_SURFACE.walk)}) lamp = has(${n(FLAG.lampR)}) ? 0.24 : 0.0;
    else if (kind > 19.5) lamp = 0.05;
    vec3 tone = vKind.y < 1.5 ? vec3(0.95, 0.93, 0.86) : vec3(1.0, 0.70, 0.40);
    c += (alb + 0.02 * wet * gloss) * tone * lamp * uNight * 1.9;
  }
  finish(c, dist);
}
`;

export const partFragment = /* glsl */ `${fragHead}
in vec3 vL;
flat in vec3 vSize;
in vec3 vNl;
flat in vec4 vLook;
flat in float vMat;

float seedOf(float k) { return fract(vLook.y * 91.7 + k * 0.618); }
float rand2(vec2 c) { return hash(vec3(c, vLook.y * 53.0)); }

/** Rows of bricks; fades to its mean colour. */
vec3 bricks(vec3 c, vec2 q, float foot) {
  float k = 1.0 - smoothstep(0.02, 0.09, foot);
  vec2 b = vec2(q.x / 0.235, q.y / 0.082);
  b.x += 0.5 * mod(floor(b.y), 2.0);
  vec2 f = fract(b);
  float m = step(0.06, f.x) * step(0.14, f.y);
  float h = hash(vec3(floor(b), 2.0));
  vec3 one = mix(vec3(0.33, 0.31, 0.28), c * (0.72 + 0.6 * h), m);
  vec3 all_ = mix(c, vec3(0.33, 0.31, 0.28), 0.12);
  float stain = 0.82 + 0.36 * grm(q, 7.0, foot).g;
  return mix(all_, one, k) * stain;
}

struct Pane { float glass; float frame; vec2 id; float up; };
/** Windows in a grid: bay and storey sizes, window size, height of the sill. The grid starts at the left end of a wall. */
Pane panes(float u, float y, float W, float bay, float storey, vec2 win, float sill, float top) {
  Pane r = Pane(0.0, 0.0, vec2(0.0), 0.0);
  float count = max(1.0, floor(W / bay));
  float b = W / count;
  float col = floor(u / b);
  float row = floor(y / storey);
  r.id = vec2(col, row);
  float ww = wide(u);
  float wy = wide(y);
  float x = (u / b - col - 0.5) * b;
  float v = y - row * storey - sill - 0.5 * win.y;
  r.up = v / win.y + 0.5;
  float inside = step(0.0, u) * step(u, W) * step(0.0, y) * step((row + 1.0) * storey, top + 0.6);
  float far = smoothstep(0.35, 0.9, max(ww / b, wy / storey));
  float g = stripe(x, 0.5 * win.x - 0.06, ww) * stripe(v, 0.5 * win.y - 0.06, wy);
  float all_ = stripe(x, 0.5 * win.x + 0.04, ww) * stripe(v, 0.5 * win.y + 0.04, wy);
  float bar = stripe(x, 0.025, ww) * step(1.3, win.x);
  g *= 1.0 - bar;
  float mean = win.x * win.y / (b * storey);
  r.glass = mix(g, mean * 0.9, far) * inside;
  r.frame = mix(max(all_ - g, 0.0), mean * 0.12, far) * inside;
  return r;
}

void main() {
  float dist = length(vRel);
  behindHills(dist);
  vec3 rd = vRel / dist;
  vec3 n = normalize(vN);
  vec3 nl = normalize(vNl);
  float face = max(-dot(rd, n), 0.0);
  float foot = dist * 2.0 * uTanHalfFov / (uRes.y * uGrid) / sqrt(max(face, 0.02));
  float packed = vLook.x;
  vec3 col = vec3(floor(packed / 65536.0), mod(floor(packed / 256.0), 256.0), mod(packed, 256.0)) / 255.0;
  int mat = int(vMat + 0.5);
  bool sideX = abs(nl.x) > abs(nl.z);
  bool top = nl.y > 0.5;
  float W = sideX ? vSize.z : vSize.x;
  float u = (sideX ? vL.z : vL.x) + 0.5 * W;
  float y = vL.y;
  // The street side.
  bool front = !sideX && nl.z < 0.0;
  vec3 alb = col;
  float glass = 0.0;
  float shine = 1.0;
  vec3 tint = vec3(0.028, 0.034, 0.040);
  vec3 glow = vec3(0.0);
  Pane w = Pane(0.0, 0.0, vec2(0.0), 0.0);
  float lit = 0.42;
  vec3 frame = vec3(0.50, 0.50, 0.48);
  bool roofed = mat == ${M.tiles} || mat == ${M.metal};
  float dirt = 0.86 + 0.28 * grm(vec2(u, y), 6.0, foot).g;

  if (roofed) {
    // Up the slope, and along it.
    vec2 q = sideX ? vec2(vL.z, vL.x) : vec2(vL.x, vL.z);
    if (abs(nl.y) < 0.2) alb = vec3(0.50, 0.49, 0.46) * dirt * (1.0 - 0.25 * (1.0 - stripes(y, 0.2, 0.09, wide(y))));
    else if (mat == ${M.tiles}) {
      float k = 1.0 - smoothstep(0.06, 0.25, foot);
      float rows = fract(q.y / 0.32);
      float h = hash(vec3(floor(q / vec2(0.3, 0.32)), 7.0));
      alb *= mix(1.0, (0.74 + 0.5 * h) * (0.62 + 0.55 * smoothstep(0.0, 0.3, nl.z < 0.0 || sideX && nl.x < 0.0 ? 1.0 - rows : rows)) * (0.8 + 0.3 * abs(sin(q.x * 10.47))), k);
      alb *= 0.76 + 0.48 * grm(q, 5.3, foot).g;
      alb = mix(alb, vec3(0.10, 0.105, 0.075), 0.35 * smoothstep(0.62, 0.9, grm(q, 9.0, foot).b));
    } else {
      float rib = stripes(q.x, 0.42, 0.045, wide(q.x));
      alb *= (0.86 + 0.4 * rib) * (0.86 + 0.28 * grm(q * vec2(1.0, 0.2), 4.0, foot).g);
      shine = 0.0;
      glow += mirrored(rd, n) * (0.05 + 0.35 * pow(1.0 - face, 5.0));
    }
  } else if (top && mat != ${M.car} && mat != ${M.carGlass} && mat != ${M.plain}) {
    // Flat roofs: gravel or felt behind a low rim.
    vec2 e = 0.5 * vSize.xz - abs(vL.xz);
    float rim = 1.0 - smoothstep(0.3, 0.4, min(e.x, e.y));
    alb = mix(vec3(0.20, 0.195, 0.185), vec3(0.34, 0.335, 0.32), step(0.6, seedOf(3.0))) * (0.72 + 0.35 * grm(vL.xz, 9.0, foot).g + 0.2 * grm(vL.xz, 1.1, foot).a);
    alb = mix(alb, mix(col, vec3(0.36), 0.6), rim);
  } else if (mat == ${M.house} || mat == ${M.terrace}) {
    bool red = col.r > col.b * 1.75 || mat == ${M.terrace};
    alb = red ? bricks(col, vec2(u, y), foot) : col * dirt * (1.0 - 0.28 * (1.0 - stripes(y, 0.19, 0.085, wide(y))) * (1.0 - smoothstep(0.03, 0.12, foot)));
    bool row = mat == ${M.terrace};
    if (row) w = panes(u, y, W, 2.6, 3.1, vec2(1.05, 1.65), 0.85, vSize.y);
    else w = panes(u, y, W, 3.5, 2.85, vec2(front ? 1.9 : 1.3, 1.25), 0.95, vSize.y);
    // A door where the middle window at the front would be.
    float count = max(1.0, floor(W / (row ? 2.6 : 3.5)));
    float door = row ? (seedOf(2.0) > 0.5 ? count - 1.0 : 0.0) : floor(count * 0.5);
    if (front && w.id.y < 0.5 && w.id.x == door && W > 3.0) {
      float x = (fract(u * count / W) - 0.5) * W / count;
      float d = stripe(x, 0.48, wide(u)) * step(y, 2.1);
      vec3 paint = mix(vec3(0.30, 0.05, 0.04), mix(vec3(0.04, 0.10, 0.17), vec3(0.16, 0.09, 0.05), step(0.6, seedOf(5.0))), step(0.3, seedOf(4.0)));
      w.glass = 0.0;
      w.frame = max(stripe(x, 0.58, wide(u)) * step(y, 2.2) - d, 0.0);
      alb = mix(alb, paint, d);
      glow += vec3(1.0, 0.65, 0.35) * uNight * 0.10 * exp(-(x * x + (y - 2.4) * (y - 2.4)) * 0.5) * step(0.35, seedOf(6.0));
    }
    if (!front && !row && rand2(w.id + 9.0) < 0.35) w.glass = w.frame = 0.0;
  } else if (mat == ${M.flats}) {
    alb = (col.r > col.b * 1.75 ? bricks(col, vec2(u, y), foot) : col * dirt);
    w = panes(u, y, W, 3.7, 3.1, vec2(2.4, 1.9), 0.75, vSize.y - 0.5);
    // Balconies on every other bay of the long sides.
    if (mod(w.id.x, 2.0) < 0.5 && !sideX && w.id.y > 0.5) {
      float v = mod(y, 3.1);
      float slab = stripe(v - 0.12, 0.14, wide(y));
      float rail = stripe(v - 0.72, 0.48, wide(y));
      alb = mix(alb * 0.55, vec3(0.44, 0.43, 0.41), slab);
      alb = mix(alb, vec3(0.13, 0.15, 0.16), 0.75 * rail);
      w.glass *= 1.0 - 0.65 * rail;
    }
    alb *= 1.0 - 0.18 * (1.0 - stripes(y + 1.55, 3.1, 1.5, wide(y)));
  } else if (mat == ${M.glass}) {
    float storey = 3.9;
    w = panes(u, y, W, 1.6, storey, vec2(1.62, 2.9), 0.9, vSize.y + 9.0);
    float band = 1.0 - stripes(y - 0.45 + 0.5 * storey, storey, 0.5 * (storey - 0.9), wide(y));
    alb = mix(col * 1.6, vec3(0.15, 0.155, 0.16), 0.4);
    w.glass = max(w.glass, 1.0 - 0.45 * band - 0.35 * w.frame) * 0.96;
    w.frame *= 0.6;
    frame = seedOf(8.0) > 0.5 ? vec3(0.34, 0.35, 0.36) : vec3(0.06, 0.065, 0.07);
    tint = col * 0.55;
    shine = 2.6;
    lit = 0.33;
  } else if (mat == ${M.office}) {
    float slim = step(0.5, seedOf(1.0));
    alb = (col.r > col.b * 1.75 ? bricks(col, vec2(u, y), foot) : col * dirt);
    w = panes(u, y, W, mix(3.2, 2.1, slim), 3.6, vec2(mix(2.3, 1.15, slim), 2.0), 0.95, vSize.y + 0.4);
    // Upright piers between the windows, a little proud of the wall.
    alb *= 0.9 + 0.16 * stripes(u, mix(3.2, 2.1, slim), 0.25, wide(u));
    lit = 0.36;
  } else if (mat == ${M.shop}) {
    alb = col * dirt;
    if (y < 3.5 && !(sideX && W < 12.0)) {
      w = panes(u, y, W, 2.8, 3.5, vec2(2.65, 2.75), 0.35, 4.0);
      lit = 0.9;
      frame = vec3(0.10, 0.105, 0.11);
    } else if (y < 4.35 && vSize.y < 5.4) {
      float part_ = floor(u / 9.0);
      vec3 sign_ = 0.5 + 0.5 * cos(6.2832 * (rand2(vec2(part_, 40.0)) + vec3(0.0, 0.33, 0.67)));
      float on = stripes(u, 9.0, 3.4, wide(u)) * stripe(y - 3.92, 0.32, wide(y));
      sign_ = mix(sign_, vec3(dot(sign_, vec3(0.333))), 0.45) * mix(0.35, 1.0, rand2(vec2(part_, 71.0)));
      alb = mix(alb, sign_ * 0.34 + 0.02, on);
      glow += sign_ * on * uNight * 0.45;
    } else alb *= 0.92 + 0.16 * stripes(u, 1.2, 0.58, wide(u));
  } else if (mat == ${M.shed}) {
    float rib = stripes(u, 0.32, 0.1, wide(u));
    alb = col * dirt * (0.86 + 0.22 * rib);
    alb *= 1.0 - 0.3 * smoothstep(0.6, 0.95, grm(vec2(u * 3.0, y * 0.3), 5.0, foot).g);
    if (vSize.y > 5.0 && W > 14.0) {
      float x = (fract(u / 11.0) - 0.5) * 11.0;
      float door = stripe(x, 2.1, wide(u)) * step(y, 4.2) * step(0.35, rand2(vec2(floor(u / 11.0), 3.0)));
      alb = mix(alb, vec3(0.30, 0.31, 0.32) * (0.8 + 0.3 * stripes(y, 0.14, 0.05, wide(y))), door);
      alb = mix(alb, col * vec3(0.45, 0.55, 0.7), step(vSize.y - 0.9, y));
    } else if (vSize.y < 3.2 && front) alb = mix(alb, vec3(0.42) * (0.75 + 0.3 * stripes(y, 0.5, 0.23, wide(y))), stripe(u - 0.5 * W, 0.5 * W - 0.4, wide(u)) * step(y, 2.15));
  } else if (mat == ${M.mill}) {
    alb = bricks(col, vec2(u, y), foot);
    if (vSize.y > 5.0 && W > 7.0) {
      w = panes(u, y, W, 4.2, 4.4, vec2(2.2, 2.6), 1.1, vSize.y);
      frame = vec3(0.22, 0.24, 0.23);
      lit = 0.15;
    }
  } else if (mat == ${M.plant}) {
    alb = col * (0.8 + 0.3 * stripes(y, 0.25, 0.08, wide(y)));
  } else if (mat == ${M.lamp}) {
    alb = col * 0.75;
    glow += col * uNight * (max(vSize.x, vSize.z) > 1.0 ? 1.1 : 5.0);
  } else if (mat == ${M.signal}) {
    alb = vec3(0.02);
    if (sideX && nl.x > 0.0) {
      float go = step(0.5, vLook.y);
      for (int k = 0; k < 3; k++) {
        float on = k == 0 ? go : k == 2 ? 1.0 - go : 0.0;
        float d = length(vec2(u - 0.5 * W, y - 0.17 - 0.33 * float(k)));
        vec3 c = k == 0 ? vec3(0.03, 0.85, 0.35) : k == 1 ? vec3(0.9, 0.5, 0.03) : vec3(1.0, 0.06, 0.03);
        glow += c * (0.03 + 1.6 * on) * (1.0 - smoothstep(0.10, 0.12 + foot, d));
      }
    }
  } else if (mat == ${M.car}) {
    // Seen from the side: wheels in their arches, dark sills.
    if (!top && !sideX) {
      vec2 q = vec2(abs(vL.x) - 0.31 * vSize.x, y - 0.29);
      float d = length(q);
      alb = mix(alb, vec3(0.015), max(1.0 - smoothstep(0.33, 0.35 + foot, d), step(y, 0.18)));
      alb = mix(alb, vec3(0.32), 1.0 - smoothstep(0.19, 0.21 + foot, d));
      shine = smoothstep(0.33, 0.36, d);
    } else if (sideX) {
      float lamp = step(0.52, y) * step(y, 0.72) * step(0.55, abs(vL.z));
      alb = mix(mix(alb, vec3(0.02), step(y, 0.3)), nl.x > 0.0 ? vec3(0.55) : vec3(0.35, 0.02, 0.02), lamp);
    }
    glow += mirrored(rd, n) * shine * (0.045 + 0.75 * pow(1.0 - face, 5.0));
  } else if (mat == ${M.carGlass}) {
    if (!top) w.glass = 1.0;
    else glow += mirrored(rd, n) * (0.05 + 0.7 * pow(1.0 - face, 5.0));
    lit = -1.0;
  } else if (mat == ${M.concrete}) {
    alb = col * (0.7 + 0.35 * grm(vec2(vL.x + vL.z, y), 7.0, foot).g + 0.2 * grm(vec2((vL.x + vL.z) * 3.0, y * 0.4), 4.0, foot).a);
  } else {
    alb = col * dirt;
    if (vSize.x < 0.2 || vSize.z < 0.2) alb *= 0.72 + 0.4 * stripes(u, 0.15, 0.065, wide(u));
  }

  alb = mix(alb, frame, w.frame);
  // Rain runs down under the windows, dust settles near the street.
  if (!top && !roofed) alb *= 0.80 + 0.20 * smoothstep(0.0, 1.6, y + vLook.w);
  float sun = max(dot(n, uSun), 0.0);
  float open_ = 1.0;
  if (dot(vSunL, vec3(1.0)) > 0.001) {
    open_ = sunHere(n);
    sun *= open_;
  }
  vec4 cv = coverHere();
  float wet = smoothstep(0.03, 0.6, cv.r);
  alb *= 1.0 - 0.32 * wet * (0.35 + 0.65 * max(n.y, 0.0));
  float snow = smoothstep(0.1, 0.5, cv.g * 0.1 / 0.032 - 0.2) * smoothstep(0.35, 0.7, n.y);
  alb = mix(alb, vec3(0.60, 0.635, 0.70), snow);
  // Less sky is seen from low down between houses.
  float street = top || roofed ? 1.0 : mix(0.60, 1.0, smoothstep(0.0, 9.0, y + vLook.w));
  vec3 amb = vAmbL * (0.66 + 0.34 * n.y) * street;
  // Light thrown up from the sunny street.
  vec3 bounce = vSunL * 0.055 * uSun.y * (1.0 - max(n.y, 0.0));
  vec3 c = alb * (amb + bounce + vSunL * sun) + glow * (1.0 - snow);
  glass = clamp(w.glass, 0.0, 1.0) * (1.0 - snow);
  if (glass > 0.003) {
    float r0 = rand2(w.id);
    float r1 = rand2(w.id + 31.0);
    // Blinds and curtains behind some panes.
    vec3 room = tint * (amb * 1.6 + vSunL * sun * 0.35);
    float blind = step(0.62, r1) * step(1.0 - 0.75 * fract(r1 * 17.0), w.up) * step(shine, 1.5);
    if (lit > 0.0) room = mix(room, vec3(0.34, 0.33, 0.30) * (amb + vSunL * sun * 0.7), 0.7 * blind);
    float f = min(0.055 * shine + 0.85 * pow(1.0 - face, 5.0), 0.95);
    // No pane hangs quite straight.
    vec3 m = normalize(n + (vec3(r0, r1, fract(r0 * 7.0)) - 0.5) * 0.022);
    vec3 pane = mix(room, mirrored(rd, m), f);
    pane += vSunL * open_ * pow(max(dot(reflect(rd, m), uSun), 0.0), 900.0) * 26.0 * f;
    if (uNight > 0.01 && lit > 0.0) {
      float far = smoothstep(0.4, 1.4, foot);
      float on = step(r0, lit);
      vec3 warm = mix(vec3(1.0, 0.62, 0.30), mat == ${M.glass} || mat == ${M.office} ? vec3(0.86, 0.93, 1.0) : vec3(1.0, 0.80, 0.55), r1);
      float level_ = (0.22 + 0.5 * fract(r1 * 9.0)) * (0.72 + 0.4 * w.up) * mix(1.0, 0.45, blind);
      pane += warm * uNight * mix(on * level_, lit * 0.42, far * 0.6);
    }
    c = mix(c, pane, glass);
  }
  if (uNight > 0.01 && !top && !roofed) c += alb * vec3(1.0, 0.70, 0.40) * uNight * 0.085 * exp(-(y + vLook.w) / 6.0);
  finish(c, dist);
}
`;

export const crownFragment = /* glsl */ `${fragHead}
in vec3 vL;
in float vSeed;
in float vTrunk;
void main() {
  float dist = length(vRel);
  behindHills(dist);
  vec3 n = normalize(vN);
  vec3 rd = vRel / dist;
  vec2 q = vL.xz * 0.9 + vL.y * vec2(0.57, -0.73);
  float k = 0.5 * texture(uGrain, q * 0.31).a + 0.5 * texture(uGrain, q.yx * 0.83).g;
  vec3 alb;
  if (vTrunk > 0.5) alb = vec3(0.085, 0.066, 0.05);
  else {
    if (abs(dot(n, rd)) < 0.7 * (k - 0.3)) discard;
    alb = mix(uTurf * vec3(0.42, 0.50, 0.42), vec3(0.036, 0.062, 0.018), 0.55) * mix(vec3(0.75, 0.85, 0.8), vec3(1.4, 1.2, 0.9), vSeed) * (0.45 + 1.1 * smoothstep(0.2, 0.8, k));
  }
  float up = dot(n, uSun);
  float sun = max(up, 0.0) * 0.75 + 0.22 * smoothstep(-0.8, 0.8, up);
  if (dot(vSunL, vec3(1.0)) > 0.001) sun *= 0.35 + 0.65 * sunHere(n);
  float snow = smoothstep(0.05, 0.5, coverHere().g) * smoothstep(0.0, 0.6, n.y);
  alb = mix(alb, vec3(0.42, 0.45, 0.50), snow * 0.75);
  vec3 c = alb * (vAmbL * (0.62 + 0.38 * n.y) + vSunL * sun * 1.1);
  c += alb * vec3(1.0, 0.7, 0.4) * uNight * 0.05;
  finish(c, dist);
}
`;

/** Lamps: a glowing dot that never gets smaller than a pixel, so a city still sparkles from far away. */
export const glowVertex = /* glsl */ `${plantHead}${place}
in vec4 iAt;
in vec3 iTone;
uniform float uNight;
uniform vec3 uRight;
uniform vec3 uUp;
/** Size of a pixel one metre away, m. */
uniform float uPixel;
out vec2 vAt;
out vec3 vC;
out vec3 vRel;
void main() {
  vec3 at = iAt.xyz + uOff;
  float dist = length(at);
  float real = iAt.w * 2.2;
  float r = max(real, dist * uPixel * 1.3);
  bool signal_ = iAt.w < 0.2;
  float on = signal_ ? 0.55 + 0.45 * uNight : uNight;
  float k = real / r;
  vC = iTone * on * (signal_ ? 1.3 : 6.5) * mix(k * k, k, 0.45);
  vC *= exp(-dist / max(uUnit, 1.0) * 0.018 * (0.4 + uHaze));
  vAt = position.xy;
  vRel = at + (uRight * position.x + uUp * position.y) * r;
  if (on < 0.01 || dot(vC, vec3(1.0)) < 0.004) gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
  else put(vRel, 1.0);
}
`;
export const glowFragment = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uUnderB;
uniform float uUnit;
in vec2 vAt;
in vec3 vC;
in vec3 vRel;
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 oH;
void main() {
  float g = abs(texelFetch(uUnderB, ivec2(gl_FragCoord.xy), 0).a);
  float dist = length(vRel);
  if (g < 2.9e4 && dist > g * max(uUnit, 1.0) + 3.0) discard;
  o = vec4(vC * exp(-dot(vAt, vAt) * 3.0) * (1.0 - smoothstep(0.7, 1.0, length(vAt))), 0.0);
  oH = vec4(0.0);
}
`;

/** Land and sky as they are, for the town to be drawn over. */
export const underFragment = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uUnder;
uniform sampler2D uUnderB;
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 oH;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  o = texelFetch(uUnder, p, 0);
  oH = texelFetch(uUnderB, p, 0);
}
`;
