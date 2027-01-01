/**
 * Shaders of towns and roads seen from afar; see FarTown.ts. Light is worked out once for a building,
 * and windows, tiles and lawns are only their mean colours.
 */
import { M } from "../../town/buildings";
import { LOW } from "../../town/farShapes";
import { ROAD_KINDS, SUBURB_KINDS, type RoadKind, type SuburbKind } from "../../town/specs";
import { fragHead, harm, limits, litHead, n } from "./townShader";

const shown = /* glsl */ `
/** One texel per piece of town: 1 while it stands there in full detail. */
uniform sampler2D uNearby;
bool nearby(float piece) { int k = int(piece + 0.5); return texelFetch(uNearby, ivec2(k & 255, k >> 8), 0).r > 0.5; }
`;
const unpack = /* glsl */ `
vec3 unpack(float c) { return vec3(floor(c / 65536.0), mod(floor(c / 256.0), 256.0), mod(c, 256.0)) / 255.0; }
`;

export const massVertex = /* glsl */ `${litHead}${harm}${shown}${unpack}
/** x, y, z, turn */
in vec4 iAt;
/** width, height, depth, material */
in vec4 iSize;
/** wall, roof (-1: flat), piece, hold */
in vec4 iLook;
/** Middle of its building, for its luck. */
in vec2 iFoot;
/** Low buildings are left out past this distance, m. */
uniform float uLow;
out vec3 vN;
flat out vec3 vAlb;
flat out vec3 vGlow;
void main() {
  vec3 at = iAt.xyz + uOff;
  float dist = length(at);
  vN = vec3(0.0);
  vAlb = vGlow = vec3(0.0);
  if (nearby(iLook.z) || (iSize.y < ${n(LOW)} && dist > uLow)) {
    light(at, at);
    gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
    return;
  }
  float c = cos(iAt.w);
  float s = sin(iAt.w);
  // Only the three sides that face the viewer are drawn.
  vec2 me = -vec2(c * at.x + s * at.z, -s * at.x + c * at.z);
  vec3 side = vec3(me.x < 0.0 ? -1.0 : 1.0, 1.0, me.y < 0.0 ? -1.0 : 1.0);
  vec3 size = iSize.xyz;
  vec2 foot = at.xz;
  float luck = chance(iFoot);
  float on = step(fract(luck * 7.13), powerAt(foot) * 1.001 - 0.0005);
  vec4 hit = hitAt(foot);
  bool lid = true;
  float hurt = 0.0;
  if (hit.z > 0.0) {
    float hold = iLook.w;
    float g = leftOf(hit, 0.85 + 0.3 * fract(luck * 31.7), fract(luck * 17.3)).x;
    vec2 cover = ${limits((l) => `vec2(${n(l.cover[0])}, ${n(l.cover[1])})`)};
    vec2 walls = ${limits((l) => `vec2(${n(l.walls[0])}, ${n(l.walls[1])})`)};
    hurt = smoothstep(cover.x, cover.y, g);
    lid = g < ${limits((l) => n(l.roof))};
    size.y *= 1.0 - (1.0 - ${limits((l) => l.stub.toFixed(2))}) * smoothstep(walls.x, walls.y, g);
    if (!lid) on = 0.0;
  }
  vec3 p = position * side * size;
  vec3 nl = normal * side;
  mat3 turn = mat3(c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c);
  // As seen in the big shader: x' = c x - s z.
  vN = turn * nl;
  vec3 wall = unpack(iLook.x);
  int mat = int(iSize.w + 0.5);
  bool top = normal.y > 0.5;
  bool home = mat == ${M.house} || mat == ${M.terrace};
  bool clad = mat == ${M.glass};
  float panes = clad ? 0.8 : mat == ${M.shed} ? 0.0 : mat == ${M.shop} ? 0.15 : 0.24;
  if (top) vAlb = iLook.y < -0.5 ? vec3(0.27, 0.265, 0.25) : unpack(iLook.y) * 0.95;
  else {
    vAlb = mix(wall * 0.9, clad ? wall * 0.55 : vec3(0.05, 0.06, 0.07), panes);
    vec3 warm = clad || mat == ${M.office} ? vec3(0.93, 0.87, 0.80) : vec3(1.0, 0.70, 0.42);
    vGlow = warm * panes * (clad ? 0.10 : 0.16) * on;
    vGlow += wall * vec3(1.0, 0.70, 0.40) * 0.03 * on;
  }
  vAlb = mix(vAlb, lid ? vec3(0.25, 0.19, 0.13) : vec3(0.27, 0.24, 0.20), lid ? 0.7 * hurt : 0.8);
  vec3 rel = at + turn * p;
  light(rel, vec3(at.x, rel.y, at.z));
  if (clad && !top) vAlb = mix(vAlb, vec3(0.16, 0.19, 0.22) * vOpen, 0.45);
  put(rel, 0.0);
}
`;

export const massFragment = /* glsl */ `${fragHead}
flat in vec3 vAlb;
flat in vec3 vGlow;
void main() {
  float dist = length(vRel);
  behindHills(dist);
  vec3 n = normalize(vN);
  float sun = max(dot(n, uSun), 0.0);
  float snow = smoothstep(0.1, 0.5, coverHere().g * 0.1 / 0.032 - 0.2) * smoothstep(0.35, 0.7, n.y);
  vec3 alb = mix(vAlb, vec3(0.60, 0.635, 0.70), snow);
  finish(alb * (vAmbL * (0.66 + 0.34 * n.y) * mix(0.8, 1.0, n.y) + vSunL * sun) + vGlow * uNight, dist);
}
`;

/** Mean ground colour, mean roof colour, share under roofs, lights. */
const GROUNDS: Record<SuburbKind, [string, string, number, number]> = {
  downtown: ["vec3(0.20, 0.195, 0.185)", "vec3(0.26, 0.26, 0.25)", 0.6, 1],
  inner: ["mix(uTurf, vec3(0.19), 0.35)", "vec3(0.27, 0.265, 0.25)", 0.42, 0.7],
  terrace: ["mix(uTurf, vec3(0.16, 0.12, 0.08), 0.35)", "vec3(0.20, 0.13, 0.095)", 0.42, 0.5],
  leafy: ["mix(uTurf, vec3(0.19, 0.16, 0.12), 0.22)", "vec3(0.27, 0.20, 0.155)", 0.32, 0.28],
  estate: ["mix(uTurf, vec3(0.20, 0.17, 0.13), 0.3)", "vec3(0.25, 0.20, 0.17)", 0.34, 0.35],
  shops: ["vec3(0.155, 0.15, 0.14)", "vec3(0.34, 0.33, 0.31)", 0.4, 0.8],
  industrial: ["mix(uTurf, vec3(0.20), 0.65)", "vec3(0.36, 0.37, 0.37)", 0.42, 0.3],
  campus: ["mix(uTurf, vec3(0.2), 0.2)", "vec3(0.28, 0.275, 0.26)", 0.22, 0.5],
  park: ["uTurf * 0.85", "uTurf", 0, 0.05],
};
const grounds = SUBURB_KINDS.map((k, i) => `${i ? "else " : ""}if (kind < ${n(i + 0.5)}) { alb = ${GROUNDS[k][0]}; roof = vec4(${GROUNDS[k][1]}, ${n(GROUNDS[k][2])}); lights = ${GROUNDS[k][3].toFixed(2)}; }`).join("\n  ");

export const sheetVertex = /* glsl */ `${litHead}${harm}${shown}
/** kind, piece */
in vec2 aWhat;
flat out float vKind;
void main() {
  vec3 rel = position + uOff;
  vKind = aWhat.x;
  light(rel, rel);
  if (nearby(aWhat.y)) gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
  else put(rel, vKind < 0.0 ? 0.0 : 1.0);
}
`;
export const sheetFragment = /* glsl */ `${fragHead.replace("in vec3 vN;\n", "")}${harm}
flat in float vKind;
uniform float uLow;
void main() {
  float dist = length(vRel);
  behindHills(dist);
  float face = max(-vRel.y / dist, 0.004);
  float foot = dist * 2.0 * uTanHalfFov / (uRes.y * uGrid) / sqrt(face);
  vec2 p = vRel.xz + uCam.xz;
  float kind = vKind;
  vec3 alb = mix(vec3(0.115, 0.113, 0.108), uTurf, 0.25);
  vec4 roof = vec4(0.0);
  float lights = 0.25;
  if (kind < -0.5) lights = 0.55;
  ${grounds.replace(/^if/, "else if")}
  float g1 = grm(p, 41.0, foot).g;
  float g2 = grm(p.yx, 190.0, foot).g;
  // Gardens with their trees; where no boxes stand any more, the roofs as spots of colour.
  if (roof.a > 0.0) alb = mix(alb, uTurf * 0.45, 0.45 * smoothstep(0.5, 0.7, g1) * (1.0 - roof.a));
  float gone = smoothstep(uLow * 0.93, uLow, dist);
  vec2 q = fract(p / vec2(19.0, 23.0)) - 0.5;
  float spot = mix(step(max(abs(q.x), abs(q.y)), 0.5 * sqrt(roof.a)), roof.a, smoothstep(4.0, 14.0, foot));
  alb = mix(alb, roof.rgb * (0.8 + 0.4 * g1), spot * gone);
  alb *= 0.82 + 0.36 * g2;
  float power = powerAt(vRel.xz);
  vec4 hit = hitAt(vRel.xz);
  if (hit.z > 0.0) {
    vec3 left = leftOf(hit, 1.0, 0.5);
    alb = mix(alb, vec3(0.185, 0.155, 0.115) * (0.8 + 0.4 * g1), 0.9 * smoothstep(44.0, 78.0, left.x) * (1.0 - smoothstep(0.05, 0.6, left.z)));
    power *= 1.0 - smoothstep(43.0, 56.0, left.x);
  }
  vec4 cv = coverHere();
  alb *= 1.0 - 0.4 * smoothstep(0.03, 0.6, cv.r);
  alb = mix(alb, vec3(0.60, 0.635, 0.70), smoothstep(0.1, 0.5, cv.g * 0.1 / 0.032 - 0.1));
  // Seen flat, a town is mostly walls and crowns in each other's shade.
  float deep = mix(0.72, 1.0, smoothstep(0.02, 0.35, face));
  vec3 c = alb * (vAmbL * deep + vSunL * max(uSun.y, 0.0) * mix(0.85, 1.0, deep));
  c += vec3(1.0, 0.72, 0.44) * lights * power * uNight * mix(0.012, 0.055, gone);
  finish(c, dist);
}
`;

const ROADS: Record<RoadKind, string> = {
  motorway: "vec4(0.070, 0.070, 0.070, 1.0)",
  highway: "vec4(0.070, 0.070, 0.068, 1.0)",
  avenue: "vec4(0.080, 0.079, 0.076, 0.95)",
  road: "vec4(0.080, 0.078, 0.074, 0.9)",
  lane: "vec4(0.085, 0.081, 0.074, 0.85)",
  gravel: "vec4(0.330, 0.300, 0.250, 0.9)",
  dirt: "vec4(0.300, 0.210, 0.130, 0.9)",
  path: "vec4(0.190, 0.175, 0.150, 0.45)",
};

/** Roads as bands that never get thinner than about a pixel; they fade instead of breaking up. */
export const lineVertex = /* glsl */ `${litHead}${harm}
/** x, y, z, half width */
in vec4 iFrom;
/** x, y, z, kind */
in vec4 iTo;
/** lamps, spare, drawn by hand, spare */
in vec4 iWhat;
/** Picture size, pixels. */
uniform vec2 uPicture;
/** Only what is this far is drawn in this go, m. */
uniform vec2 uReach;
out vec2 vAcross;
out vec4 vTint;
out vec3 vLamp;
void main() {
  vec3 a = iFrom.xyz + uOff;
  vec3 b = iTo.xyz + uOff;
  vec3 mid = position.y > 0.0 ? b : a;
  float dist = length(mid);
  vAcross = vec2(0.0);
  vTint = vec4(0.0);
  vLamp = vec3(0.0);
  light(mid, mid);
  vec4 ca = projectionMatrix * viewMatrix * vec4(a, 1.0);
  vec4 cb = projectionMatrix * viewMatrix * vec4(b, 1.0);
  float half_ = iFrom.w;
  float real = smoothstep(900.0, 1500.0, dist);
  if (min(ca.w, cb.w) < 30.0 || real <= 0.0 || max(length(a), length(b)) < uReach.x || max(length(a), length(b)) >= uReach.y) {
    gl_Position = vec4(0.0, 0.0, -10.0, 1.0);
    return;
  }
  vec2 sa = ca.xy / ca.w * uPicture * 0.5;
  vec2 sb = cb.xy / cb.w * uPicture * 0.5;
  vec2 along = sb - sa;
  float len = length(along);
  along = len > 1e-3 ? along / len : vec2(1.0, 0.0);
  vec2 out_ = vec2(-along.y, along.x);
  // How wide the road really looks, across its line on the picture.
  vec3 right = normalize(vec3(a.z - b.z, 0.0, b.x - a.x)) * half_;
  vec4 cr = projectionMatrix * viewMatrix * vec4(mid + right, 1.0);
  vec4 cm = position.y > 0.0 ? cb : ca;
  float px = abs(dot(cr.xy / cr.w * uPicture * 0.5 - cm.xy / cm.w * uPicture * 0.5, out_));
  float least = iWhat.z > 0.5 ? 1.05 : 0.6;
  float wide_ = max(px, least);
  vec4 look = vec4(0.12, 0.12, 0.12, 0.8);
  ${ROAD_KINDS.map((k, i) => `${i ? "else " : ""}if (iTo.w < ${n(i + 0.5)}) look = ${ROADS[k]};`).join("\n  ")}
  // Thin lines keep more of their strength than is strictly theirs, or no road would show across flat land.
  float share = pow(min(px / wide_, 1.0), iWhat.z > 0.5 ? 0.25 : 0.5);
  vTint = vec4(look.rgb, look.a * share * real);
  // Wide enough to be drawn as it is, where the real street lies.
  if (dist < 3600.0) vTint.a *= 1.0 - smoothstep(0.9, 1.8, px);
  float lit = iWhat.x > 0.5 ? powerAt(mid.xz) : 0.0;
  if (lit > 0.0) lit *= 1.0 - smoothstep(43.0, 56.0, leftOf(hitAt(mid.xz), 1.0, 0.5).x);
  vLamp = (iWhat.x > 1.5 ? vec3(0.95, 0.93, 0.86) : vec3(1.0, 0.72, 0.42)) * lit * 0.30 * pow(min(px / wide_, 1.0), 0.3);
  vAcross = vec2(position.x, wide_);
  vec4 at = cm;
  at.xy += out_ * position.x * (wide_ + 0.5) / (uPicture * 0.5) * at.w;
  // The ends meet the next stretch.
  at.xy += along * position.y * min(0.5, wide_ * 0.5) / (uPicture * 0.5) * at.w;
  at.xy -= uShake * at.w;
  // A little nearer than the ground it lies on.
  vec4 over = projectionMatrix * viewMatrix * vec4(mid * 0.994, 1.0);
  at.z = over.z / over.w * at.w;
  vRel = mid;
  gl_Position = at;
}
`;
export const lineFragment = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uUnderB;
uniform float uUnit;
uniform float uNight;
uniform vec3 uSun;
in vec3 vRel;
in vec2 vAcross;
in vec4 vTint;
in vec3 vLamp;
in vec3 vSunL;
in vec3 vAmbL;
in vec4 vFog;
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 oH;
void main() {
  float g = abs(texelFetch(uUnderB, ivec2(gl_FragCoord.xy), 0).a) * max(uUnit, 1.0);
  float dist = length(vRel);
  if (dist > g + min(1.5 / max(-vRel.y / dist, 0.01), 0.06 * dist + 3.0)) discard;
  // Smooth edges: half a pixel in, half a pixel out.
  float edge = clamp((vAcross.y + 0.5) * (1.0 - abs(vAcross.x)), 0.0, 1.0);
  float a = vTint.a * edge;
  vec3 c = vTint.rgb * (vAmbL + vSunL * max(uSun.y, 0.0)) + vLamp * uNight;
  c = mix(c, vFog.rgb, vFog.a);
  o = vec4(c * a, a);
  // The distance behind it stays as it is.
  oH = vec4(0.0);
}
`;
