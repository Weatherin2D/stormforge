/** Shaders of the trees, grass and flowers. They stand in the same light and fog as the ground under them. */
import { DAYLIGHT_GLSL, NOISE_GLSL } from "../shaft/shaftShader";
import { PLANT_MASK_GLSL } from "../fx/plantMask";
import { DAMAGE_PATH_GLSL } from "../shaft/tornadoShader";
import { LAND_GLSL, GROWTH_GLSL } from "./landShader";

/** Uniforms, light and fog for things that stand on the land; for vertex shaders. */
export const plantHead = /* glsl */ `
precision highp float;
precision highp sampler3D;
precision highp sampler2D;
uniform sampler3D uLV;
uniform sampler3D uLVPrev;
uniform float uVolumeMix;
uniform sampler2D uCover;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uMoon;
uniform float uMoonK;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uUnit;
uniform float uTime;
uniform float uDens;
uniform float uHaze;
uniform float uDawn;
uniform float uFreeze;
uniform int uN2;
uniform int uN6;
/** Light of nearby lightning. */
uniform float uFlash;
const float EARTH_R = 6371000.0;
${NOISE_GLSL}${DAYLIGHT_GLSL}${LAND_GLSL}${GROWTH_GLSL}
out vec3 vSunL;
out vec3 vAmbL;
out vec4 vFog;

/** How much sky the last place given to lightAt sees, 0 to 1. */
float gSkyVis = 1.0;
/** Light and fog at a plant's foot, as the land pass works them out for the ground. */
void lightAt(vec3 p, vec3 rel) {
  vec3 uv = (p + vec3(0.0, 4.0, 0.0) - uBoxMin) / (uBoxMax - uBoxMin);
  vec3 lv = textureLod(uLV, uv, 0.0).rgb;
  if (uVolumeMix < 0.999) lv = mix(textureLod(uLVPrev, uv, 0.0).rgb, lv, max(uVolumeMix, 0.0));
  lv *= lv * vec3(24.0, 12.0, 12.0);
  float inB = step(abs(uv.x - 0.5), 0.496) * step(abs(uv.z - 0.5), 0.496);
  vec2 over = lv.yz * 4.5 * uDens * 1.4;
  float skyVis = mix(1.0, mix(exp(-over.x), exp(-over.y), 0.5), inB);
  gSkyVis = skyVis;
  float sh = mix(1.0, exp(-lv.x), inB);
  // Hills in the way of the sun.
  if (uLandK.y > 1.0 && uSun.y > 0.005 && sh > 0.02) {
    float t = uLandK.w * 0.7;
    float far = (uBoxMin.y + uLandK.y - p.y) / uSun.y;
    float lit = 1.0;
    for (int i = 0; i < uN6; i++) {
      if (t > far) break;
      vec3 q = p + uSun * t;
      float gap = q.y - uBoxMin.y - landAt(q.xz).r;
      lit = min(lit, 0.5 + 9.0 * gap / t);
      t += max(gap * 0.8, 0.5 * uLandK.w + 0.35 * t);
    }
    sh *= clamp(lit, 0.0, 1.0);
  }
  vec3 amb = ambC() * 0.8 * (0.28 + 0.72 * skyVis);
  float grey = dot(amb, vec3(0.25, 0.6, 0.15));
  amb = mix(grey * vec3(0.96, 1.0, 1.06), amb, 0.25 + 0.45 * skyVis);
  amb += mix(vec3(1.0), sunTint(uSun.y), 0.35) * sunInt(uSun.y) * max(uSun.y, 0.0) * 0.11 * inB * (1.0 - skyVis) / (1.0 + 0.30 * over.x);
  amb += vec3(0.075, 0.075, 0.11) * smoothstep(-0.2, 0.0, uSun.y) * (1.0 - smoothstep(0.0, 0.15, uSun.y)) * (0.3 + 0.7 * skyVis);
  amb += vec3(0.62, 0.74, 1.0) * uMoonK * 0.06 * (1.0 - smoothstep(-0.2, -0.06, uSun.y)) * smoothstep(0.0, 0.3, uMoon.y) * skyVis;
  amb += vec3(0.84, 0.90, 1.08) * uFlash;
  vAmbL = amb;
  vSunL = sunC() * sh * vis(p.y) * 0.18 * smoothstep(-0.02, 0.02, uSun.y);
  float dist = length(rel);
  float tgU = dist / max(uUnit, 1.0);
  vec3 fogC = sky(normalize(vec3(rel.x, 0.02 * length(rel.xz) + 1e-3, rel.z)), 0.0);
  float under = (1.0 - skyVis) * exp(-tgU * 0.05);
  fogC = mix(fogC, vec3(dot(fogC, vec3(0.25, 0.6, 0.15))) * vec3(0.40, 0.42, 0.45), under);
  vFog = vec4(fogC, 1.0 - exp(-tgU * 0.018 * (0.4 + uHaze)));
}

/** Wind speed felt here (m/s): the mean wind with gusts that travel over the land. */
float gustAt(vec2 p) {
  float g = grm(p - uWind.zw, 260.0, 0.0).b * 0.65 + grm(p - uWind.zw * 1.15, 90.0, 0.0).g * 0.35;
  return length(uWind.xy) * (0.45 + 1.1 * g);
}
`;

/** Trees: a stretched, turned copy of one shape per tree. */
export const treeVertex = /* glsl */ `${plantHead}
/** x: 1 for the close-up shape, 0 for the far one; y: distance where they change places, m; z: distance of the last trees, m; w: how much wider to draw them, for the ones left out. */
uniform vec4 uTree;
in vec3 tint;
/** z: the part of the tree, see plantShapes.ts. */
in vec3 flex;
/** Where it stands (y over the lowest ground) and how tall it is, m. */
in vec4 iAt;
/** Turn, tint, sway phase. */
in vec4 iLook;
/**
 * Damage. x: way it fell (radians from east toward south); y: 0 standing, 1 uprooted, 2 + height of the break when
 * snapped, 4 + the same when the top is gone; z: share of its leaves gone, plus 2 for every eighth of its bark; w: when it fell.
 */
in vec4 iHarm;
out vec3 vNormal;
out vec2 vUv;
out vec3 vTint;
out vec3 vLocal;
/** From the viewer. */
out vec3 vRay;
/** x: bare wood, 0 to 1, or -1 for soil; y: leaves gone from a far tree, 0 to 1. */
out vec2 vTorn;

/** Turns q over toward the horizontal direction d. */
vec3 tip(vec3 q, vec2 d, float angle) {
  float a = dot(q.xz, d);
  float c = cos(angle);
  float s = sin(angle);
  return vec3(q.xz + d * (a * c + q.y * s - a), q.y * c - a * s).xzy;
}

void main() {
  vec3 root = vec3(iAt.x, uBoxMin.y + iAt.y, iAt.z);
  vec3 rel = root - uCam;
  float dist = length(rel);
  // Each shape shrinks away where the other takes over.
  float size = uTree.x > 0.5 ? 1.0 - smoothstep(uTree.y * 0.94, uTree.y, dist) : smoothstep(uTree.y * 0.9, uTree.y * 0.96, dist);
  size *= 1.0 - smoothstep(uTree.z * 0.86, uTree.z, dist);
  vUv = uv;
  vLocal = position + iLook.y * 7.0;
  vRay = rel;
  bool close = uTree.x > 0.5;
  float bark = floor(iHarm.z * 0.5) / 8.0;
  float loss = iHarm.z - 16.0 * bark;
  float part = flex.z;
  bool fell = iHarm.y > 0.5;
  bool rooted = iHarm.y > 1.5 || !fell;
  bool stub = iHarm.y > 3.5;
  float breakAt = rooted && fell ? iHarm.y - (stub ? 4.0 : 2.0) : 9.0;
  bool gone = false;
  if (part > 5.5) gone = loss < 0.4 && !fell;
  else if (part > 4.5) gone = rooted;
  else if (part > 0.0) gone = close ? part <= loss * 1.02 : loss > 0.9;
  else if (part < -1.0) gone = loss < 0.12 || -part - 1.0 < 0.6 * smoothstep(0.75, 1.0, loss);
  else if (part < 0.0) gone = -part < 0.8 * smoothstep(0.7, 1.0, loss) || bark > 0.7;
  vTorn = vec2(0.0, part > 0.0 && part < 4.5 ? loss : 0.0);
  if (size < 0.01 || gone) {
    gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
    vNormal = vec3(0.0, 1.0, 0.0);
    vTint = vSunL = vAmbL = vec3(0.0);
    vFog = vec4(0.0);
    return;
  }
  float c = cos(iLook.x);
  float s = sin(iLook.x);
  mat3 turn = mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c);
  float H = iAt.w;
  float wide = mix(0.85, 1.2, fract(iLook.y * 7.3)) * uTree.w;
  vec3 shape = position;
  if (stub && shape.y > breakAt) {
    // A splintered end.
    shape.y = breakAt + 0.07 * pow(fract(shape.x * 431.0 + shape.z * 713.0 + iLook.y * 9.0), 2.0);
    // With the top blown away, all that grew on it goes into the end of the trunk.
    shape.xz *= part == 0.0 || part > 5.5 ? 0.8 : 0.0;
  }
  // Only stumps of the branches are left on a bare trunk.
  if (part < -1.0) shape.xz *= 1.0 - 0.6 * bark;
  if (!close && part > 0.0 && part < 4.5) shape.xz *= 1.0 - 0.5 * loss;
  // What still stands after such a wind stands askew.
  if (loss > 0.5 && part < 4.5) shape.xz += (vec2(fract(iLook.y * 31.7), fract(iLook.y * 57.3)) - 0.5) * (loss - 0.5) * 0.45 * shape.y;
  vec3 p = turn * (shape * vec3(wide, 1.0, wide)) * H * size;
  vNormal = turn * normal;
  // The whole tree leans and swings with the gusts, leaves and twigs shiver on top of that.
  float U = gustAt(root.xz);
  vec2 dir = uWind.xy / max(length(uWind.xy), 0.1);
  float y = shape.y;
  // Bare trees catch less wind, broken ones none.
  U *= fell ? 0.0 : 1.0 - 0.6 * loss;
  float lean = min(0.00055 * U * U, 0.26);
  float swing = sin(uTime * 6.2 / (1.6 + 0.09 * H) + iLook.z) * min(0.0016 * U, 0.03);
  p.xz += dir * (lean + swing) * y * y * H * size;
  p.y -= 0.5 * lean * lean * y * y * H * size;
  if (uTree.x > 0.5) {
    float k = flex.x * min(U, 26.0);
    vec3 q = position * 31.0 + iLook.z;
    p += vec3(sin(uTime * 7.3 + q.x + q.y), 0.7 * sin(uTime * 9.1 + q.z), sin(uTime * 8.2 + q.z + q.x)) * k * 0.0045;
  }
  if (fell && !stub && (!rooted || shape.y > breakAt)) {
    // It goes over slowly at first, then crashes down.
    float t = clamp((uTime - iHarm.w) / (1.1 + 0.07 * H), 0.0, 1.0);
    float pivot = rooted ? breakAt : 0.0;
    // A broken top hangs over until its tip is on the ground.
    float angle = rooted ? 1.5708 + 0.95 * asin(min(pivot / (1.0 - pivot), 1.0)) : 1.45;
    vec2 d = vec2(cos(iHarm.x), sin(iHarm.x));
    vec3 foot = vec3(0.0, pivot * H * size, 0.0);
    p = foot + tip(p - foot, d, angle * t * t);
    vNormal = tip(vNormal, d, angle * t * t);
    // Light finds its way between the leaves of a crown that lies open to the sky.
    if (part > 0.0 && part < 4.5) vNormal = normalize(vNormal + vec3(0.0, 1.1 * t, 0.0));
    // It comes to rest on the ground, whichever way that slopes; the crown is pressed flat under it.
    float land = uLandK.y > 1.0 ? landAt(root.xz + p.xz).r - iAt.y : 0.0;
    p.y += land * t * clamp(length(p.xz) / (0.2 * H), 0.0, 1.0);
    if (part < 4.5) p.y = max(p.y, land + (0.05 + 0.25 * fract(shape.x * 37.0 + shape.z * 91.0)) * min(size, 1.0));
  }
  vTint = tint * mix(vec3(0.72, 0.80, 0.76), vec3(1.30, 1.16, 1.02), iLook.y) * flex.y;
  // Leaves go dull and yellow where it is dry.
  float dry = 1.0 - smoothstep(0.12, 0.4, landBAt(root.xz).g);
  if (flex.x > 0.0) vTint = mix(vTint, vTint * vec3(1.35, 1.10, 0.85), dry);
  if (flex.x <= 0.0 && part < 5.5 || part > 5.5) {
    // Pale wood where the bark is off, and where the trunk broke.
    float raw = fell && rooted ? 1.0 - smoothstep(0.02, 0.07, abs(shape.y - breakAt)) : 0.0;
    vTorn.x = max(bark, raw);
    vTint = mix(vTint, vec3(0.27, 0.205, 0.135) * (0.7 + 0.6 * iLook.y), vTorn.x * 0.9);
  }
  // Soil between the roots.
  if (part > 4.5 && part < 5.5) vTorn.x = -1.0;
  // Snow on the branches above the freezing level.
  float snow = smoothstep(uFreeze + 0.15, uFreeze + 0.75, iAt.y / max(uUnit, 1.0)) * smoothstep(250.0, 700.0, iAt.y);
  vec4 cv = texture(uCover, clamp((root.xz - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz), 0.004, 0.996));
  snow = max(snow, smoothstep(0.05, 0.5, cv.g)) * smoothstep(0.0, 0.6, vNormal.y);
  vTint = mix(vTint, vec3(0.42, 0.45, 0.50), snow * 0.75);
  lightAt(root, rel);
  gl_Position = projectionMatrix * viewMatrix * vec4(rel + p, 1.0);
}
`;

/** Grass and flowers: tufts on a grid that follows the viewer; what grows in each square is worked out from the land map. */
export const tuftVertex = /* glsl */ `${plantHead}${DAMAGE_PATH_GLSL}
/** x: side of a square, m; y: squares across; z: distance of the first, w: of the last tufts, m. */
uniform vec4 uTuft;
uniform vec3 uFwd;
/** Where towns and roads keep the grass away, round the viewer; xy: its corner, z: its size, m (0: nowhere). */
uniform sampler2D uTaken;
uniform vec3 uTakenAt;
out vec3 vNormal;
out vec2 vUv;
out vec3 vTint;
out vec3 vPetal;

vec4 rand4(ivec2 c) {
  uvec4 v = uvec4(uint(c.x) * 1664525u + 1013904223u, uint(c.y) * 22695477u + 12345u, uint(c.x ^ (c.y << 7)) * 747796405u, uint(c.y + 31 * c.x) * 2891336453u);
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> 16u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return vec4(v >> 8u) / 16777216.0;
}

void none() {
  gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
  vNormal = vec3(0.0, 1.0, 0.0);
  vUv = vec2(0.0);
  vTint = vPetal = vSunL = vAmbL = vec3(0.0);
  vFog = vec4(0.0);
}

void main() {
  int n = int(uTuft.y);
  ivec2 c = ivec2(floor(uCam.xz / uTuft.x)) + ivec2(gl_InstanceID % n, gl_InstanceID / n) - n / 2;
  vec4 r = rand4(c);
  vec2 xz = (vec2(c) + r.xy) * uTuft.x;
  vec2 away = xz - uCam.xz;
  float flat_ = length(away);
  if (flat_ < uTuft.z || flat_ > uTuft.w || dot(away, uFwd.xz) < -2.5 - abs(uFwd.y) * uTuft.w) { none(); return; }
  if (uTakenAt.z > 0.0 && textureLod(uTaken, (xz - uTakenAt.xy) / uTakenAt.z, 0.0).r > 0.4) { none(); return; }
  float d = shoreAt(xz, 0.0);
  vec4 b = landBAt(xz);
  float h = landAt(xz).r;
  if (d > -9.0) { none(); return; }
  float e = max(uLandK.w * 0.5, 6.0);
  vec2 slope = vec2(landAt(xz + vec2(e, 0.0)).r - h, landAt(xz + vec2(0.0, e)).r - h) / e;
  float steep = 1.0 - 1.0 / sqrt(1.0 + dot(slope, slope));
  vec4 cv = texture(uCover, clamp((xz - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz), 0.004, 0.996));
  float g2 = grm(xz, 900.0, 0.0).g;
  float g3 = grm(xz, 150.0, 0.0).b;
  float g4 = grm(xz, 23.0, 0.0).a;
  float warm = uClim.x - 0.0065 * h + (g2 - 0.5) * 2.0;
  float hot = smoothstep(17.0, 28.0, warm);
  float cold = 1.0 - smoothstep(1.0, 9.0, warm);
  float m = clamp(b.g + (g2 - 0.5) * 0.22 + (g3 - 0.5) * 0.12 - steep * 0.5, 0.0, 1.0);
  float cover = smoothstep(0.02, 0.34, m + (g3 - 0.5) * 0.22 + (g4 - 0.5) * 0.24);
  float wood = woodAt(xz, b.b, 0.0);
  float grows = cover * (1.0 - 0.45 * wood) * (1.0 - smoothstep(0.10, 0.22, steep)) * smoothstep(-9.0, -40.0, d);
  float edge = (1.0 - smoothstep(uTuft.w * 0.72, uTuft.w, flat_));
  if (r.z > grows * (0.35 + 0.65 * edge)) { none(); return; }
  // Knee-high meadow where it is damp and mild, tall dry grass on the savanna, a short turf in the cold.
  float tall = mix(0.20, 0.72, smoothstep(0.14, 0.55, m)) * mix(1.0, 1.35, hot * (1.0 - smoothstep(0.45, 0.7, m))) * mix(1.0, 0.36, cold);
  tall *= (0.45 + 1.1 * grm(xz, 61.0, 0.0).g) * (0.7 + 0.6 * r.w) * mix(1.0, 0.75, wood);
  tall *= (0.4 + 0.6 * edge) * (1.0 - smoothstep(0.05, 0.6, cv.g * 0.1 / max(tall, 0.1)));
  // From above the tufts would show as crosses; the ground has their colour.
  tall *= 1.0 - smoothstep(13.0, 24.0, uCam.y - uBoxMin.y - h);
  // Tornadoes press the grass flat, and tear it out where they are strong.
  float torn = 0.0;
  if (uPathN > 1) {
    vec4 blow = damageAt(xz / max(uUnit, 1.0));
    torn = smoothstep(27.0, 46.0, blow.x);
    if (fract(r.w * 37.3) < 1.15 * smoothstep(38.0, 66.0, blow.x)) { none(); return; }
    tall *= 1.0 - 0.55 * torn;
  }
  if (tall < 0.05) { none(); return; }

  // Flowers in drifts, each drift mostly one kind.
  float drift = grm(xz, 210.0, 0.0).g;
  float bloom = smoothstep(0.52, 0.85, drift) * smoothstep(3.0, 10.0, warm) * smoothstep(0.16, 0.34, m) * (1.0 - 0.7 * wood) * (1.0 - smoothstep(29.0, 36.0, warm));
  bool flower = fract(r.w * 13.7) < bloom * 0.38 + 0.012;
  float kind = grm(xz, 520.0, 0.0).b * 0.75 + 0.25 * fract(r.z * 91.0);
  int cell = flower ? (kind > 0.55 ? 6 : 5) : 4;
  vPetal = kind < 0.28 ? vec3(0.62, 0.60, 0.52) : kind < 0.55 ? vec3(0.62, 0.42, 0.03) : kind < 0.78 ? vec3(0.24, 0.13, 0.50) : vec3(0.60, 0.09, 0.10);
  if (flower) tall = clamp(tall * 0.95, 0.16, 0.7);

  float y = position.y;
  float a = r.x * 40.0;
  vec2 side = mat2(cos(a), sin(a), -sin(a), cos(a)) * position.xz * max(tall * 0.95, 0.24) * mix(1.0, 2.2, smoothstep(14.0, 60.0, flat_)) * uTuft.x / mix(uTuft.x, 0.42, 0.5);
  // Bent into an arc by the wind; a gust runs over the field as a wave.
  float U = gustAt(xz);
  vec2 dir = uWind.xy / max(length(uWind.xy), 0.1);
  float th = min(0.085 * U, 1.25) + 0.10 * min(U * 0.2, 1.0) * sin(uTime * (4.0 + 0.25 * U) + r.w * 9.0 + xz.x * 1.7);
  th = mix(th, 1.45, torn);
  float t = th * y;
  vec3 p = vec3(side.x, 0.0, side.y);
  p.xz += dir * tall * y * sin(t) * 0.95;
  p.y = tall * y * cos(t * 0.8);
  vec3 root = vec3(xz.x, uBoxMin.y + h - 0.02 - 0.05 * tall, xz.y);
  p.y += dot(p.xz, slope);
  vec3 rel = root - uCam;
  vNormal = normalize(vec3(dir.x * sin(t) * 0.5, 1.0, dir.y * sin(t) * 0.5));
  vUv = vec2((float(cell - 4) + 0.02 + 0.96 * (abs(position.x) > 0.3 ? step(0.0, position.x) : step(0.0, position.z))) / 4.0, 0.01 + 0.48 * y);
  float mid = 0.5 * g2 + 0.5 * g3;
  vec3 grass = grassColour(hot, cold, m, g3, mid);
  // Dark at the root, paler at the tips; bent blades show their shiny side.
  vTint = mix(grass, vec3(dot(grass, vec3(0.3, 0.6, 0.1))) * vec3(1.05, 1.02, 0.80), 0.22) * mix(0.42, 1.12, y) * (0.75 + 0.5 * r.y) * (1.0 + 0.25 * sin(t));
  lightAt(root, rel);
  float shade = mix(1.0, canopyLight(xz, 0.0), wood);
  vSunL *= shade;
  vAmbL *= mix(1.0, shade, 0.4);
  gl_Position = projectionMatrix * viewMatrix * vec4(rel + p, 1.0);
}
`;

const plantFragHead = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uLeaf;
uniform sampler2D uGrain;
uniform vec3 uSun;
uniform float uExp;
uniform vec2 uOut;
in vec3 vNormal;
in vec2 vUv;
in vec3 vTint;
in vec3 vSunL;
in vec3 vAmbL;
in vec4 vFog;
out vec4 o;

/** The same film curve as the cloud pass. */
vec4 film(vec3 c, float a) {
  c = mix(c, vFog.rgb, vFog.a) * uExp;
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
  c = mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, 1.14);
  c = mix(c, c * c * (3.0 - 2.0 * c), 0.2);
  vec2 vq = gl_FragCoord.xy / uOut * 2.0 - 1.0;
  c *= 1.0 - 0.2 * dot(vq, vq);
  return vec4(max(c, 0.0) * a, a);
}
/** Crisp edges that the multisampling smooths. */
float cut(float a, float at) {
  return clamp((a - at) / max(fwidth(a), 1e-3) + 0.5, 0.0, 1.0);
}
`;

export const treeFragment = /* glsl */ `${plantFragHead}
uniform vec4 uTree;
in vec3 vLocal;
in vec3 vRay;
in vec2 vTorn;
void main() {
  vec4 t = texture(uLeaf, vUv);
  float a = uTree.x > 0.5 ? cut(t.a, 0.42) : 1.0;
  if (a < 0.02) discard;
  vec3 n = normalize(vNormal);
  float up = dot(n, uSun);
  // Light also comes through the leaves from behind.
  float sun = max(up, 0.0) * 0.75 + 0.25 * smoothstep(-0.8, 0.8, up);
  vec3 alb = vTint * (0.35 + 0.95 * t.r);
  if (vUv.x > 0.75 && vUv.y < 0.5 && uTree.x > 0.5) {
    // Furrows of the bark, with patches of moss and lichen.
    float k = texture(uGrain, vec2((vLocal.x + vLocal.z) * 9.0, vLocal.y * 1.1)).g;
    float q = texture(uGrain, vec2(vLocal.x - vLocal.z, vLocal.y) * 2.3).b;
    vec3 furrows = (0.35 + 1.15 * k * k + 0.25 * k) * mix(vec3(1.0), vec3(0.85, 1.05, 0.75), smoothstep(0.6, 0.9, q));
    // Bare wood: long grain, grey and brown where scraps of bark and mud stick to it.
    float grain = texture(uGrain, vec2((vLocal.x - vLocal.z) * 14.0, vLocal.y * 0.35)).a;
    float scrap = smoothstep(0.55, 0.8, 0.6 * q + 0.4 * k);
    if (vTorn.x < 0.0) alb *= 0.45 + 1.1 * texture(uGrain, vLocal.xz * 7.0 + vLocal.y * 5.0).a;
    else alb *= mix(furrows, vec3(0.62 + 0.6 * grain) * mix(vec3(1.0), vec3(0.36, 0.33, 0.30), scrap), vTorn.x);
  }
  if (uTree.x < 0.5) {
    vec2 q = vLocal.xz * 2.7 + vLocal.y * vec2(1.7, -2.2);
    float k = 0.5 * texture(uGrain, q).a + 0.5 * texture(uGrain, q.yx * 2.7).g;
    // Tufts of leaves break up the outline.
    if (abs(dot(n, normalize(vRay))) < 0.75 * (k - 0.25)) discard;
    if (k < vTorn.y * 0.95) discard;
    k = smoothstep(0.2, 0.8, k);
    alb *= 0.28 + 1.25 * k;
  }
  o = film(alb * (vAmbL * (0.62 + 0.38 * n.y) + vSunL * sun * 1.15), a);
}
`;

export const tuftFragment = /* glsl */ `${plantFragHead}
in vec3 vPetal;
void main() {
  vec4 t = texture(uLeaf, vUv);
  float a = cut(t.a, 0.38);
  if (a < 0.02) discard;
  bool petal = t.b < 0.35 * t.r;
  vec3 alb = petal ? mix(vec3(0.55, 0.30, 0.02), vPetal, smoothstep(0.6, 0.95, t.g / max(t.r, 0.01))) : vTint * (0.45 + 0.75 * t.r);
  float sun = 0.35 + 0.65 * max(dot(normalize(vNormal), uSun), 0.0);
  o = film(alb * (vAmbL + vSunL * sun), a);
}
`;

/** Hills, drawn only into the depth buffer, so they hide the plants behind them. */
export const hillVertex = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform vec3 uCam;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform int uN2;
uniform int uN6;
${LAND_GLSL}
void main() {
  vec2 xz = uCam.xz + position.xz;
  float r = length(position.xz);
  // A little low, so it never bites into the foot of a plant.
  float y = uBoxMin.y + landAt(xz).r - 0.4 - r * 0.012;
  gl_Position = projectionMatrix * viewMatrix * vec4(position.x, y - uCam.y, position.z, 1.0);
}
`;
export const hillFragment = /* glsl */ `
precision highp float;
out vec4 o;
void main() { o = vec4(0.0); }
`;

export const layFragment = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uSrc;
/** How far the view opens to the sides and up (tangents); 0 where no town stands. */
uniform vec2 uOpen;
${PLANT_MASK_GLSL}
out vec4 o;
void main() {
  o = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0);
  // Buildings whose walls are not built yet, or are too far off for it, hide plants all the same.
  if (uOpen.x > 0.0 && o.a > 0.0) {
    vec2 at = gl_FragCoord.xy / vec2(textureSize(uSrc, 0));
    float z = plantHere().x;
    if (z < 9e4) o *= unhidden(at, z * length(vec3((at * 2.0 - 1.0) * uOpen, 1.0)), 1.5 + 0.03 * z);
  }
}
`;
