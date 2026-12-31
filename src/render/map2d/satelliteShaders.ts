/**
 * Shaders of the satellite maps. Lengths are kilometres, x east and y north. Texture
 * row 0 is the north edge, like every painted map.
 */
export const quadVertex = /* glsl */ `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COMMON = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;
/** Size of the map, km. */
uniform vec2 uKm;
uniform bool uWrap;
/** Position on the map (km) to texture coordinates, and back. */
vec2 toUv(vec2 p) { return vec2(p.x / uKm.x, 1.0 - p.y / uKm.y); }
vec2 toKm(vec2 uv) { return vec2(uv.x * uKm.x, (1.0 - uv.y) * uKm.y); }

float hash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
/** Smooth noise, -1 to 1. The third axis is time, so shapes change as well as move. */
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  // Far from the origin the hash runs out of digits. Both corners wrap, or a seam shows at zero.
  vec3 j = mod(i + 1.0, 4096.0);
  i = mod(i, 4096.0);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = mix(mix(hash(i), hash(vec3(j.x, i.yz)), u.x), mix(hash(vec3(i.x, j.y, i.z)), hash(vec3(j.xy, i.z)), u.x), u.y);
  float b = mix(mix(hash(vec3(i.xy, j.z)), hash(vec3(j.x, i.y, j.z)), u.x), mix(hash(vec3(i.x, j.yz)), hash(j), u.x), u.y);
  return mix(a, b, u.z) * 2.0 - 1.0;
}
const mat2 TURN = mat2(0.8, 0.6, -0.6, 0.8);
`;

/**
 * Cloud tops finer than the simulation's cells. The grid says how high and how thick
 * the cloud is; this adds the puffs, fibres and frayed edges that a cell averages out.
 */
export const shapeFragment = /* glsl */ `${COMMON}
uniform sampler2D uHigh;
uniform sampler2D uLow;
uniform sampler2D uGround;
uniform vec2 uSize;
/** Side of a simulation cell and of a pixel here, km. */
uniform float uCell;
uniform float uPixel;
uniform float uTime;
/** How far the air has carried each layer, km, seen from the map. */
uniform vec2 uHighAt;
uniform vec2 uLowAt;
/** Along the anvil wind. */
uniform vec2 uStreak;
layout(location = 0) out vec4 outHigh;
layout(location = 1) out vec4 outLow;

ivec2 cellAt(ivec2 c, ivec2 n) {
  return uWrap ? ((c % n) + n) % n : clamp(c, ivec2(0), n - 1);
}
vec4 weights(float f) {
  // Mitchell-Netravali: rounder than Catmull-Rom, sharper than a B-spline.
  float f2 = f * f, f3 = f2 * f;
  return vec4(
    1.0 - 9.0 * f + 15.0 * f2 - 7.0 * f3,
    16.0 - 36.0 * f2 + 21.0 * f3,
    1.0 + 9.0 * f + 27.0 * f2 - 21.0 * f3,
    -6.0 * f2 + 7.0 * f3) / 18.0;
}
vec4 cubic(sampler2D t, vec2 uv) {
  ivec2 n = textureSize(t, 0);
  vec2 s = uv * vec2(n) - 0.5;
  ivec2 b = ivec2(floor(s));
  vec4 wx = weights(fract(s.x)), wy = weights(fract(s.y));
  vec4 sum = vec4(0.0);
  for (int y = 0; y < 4; y++) {
    vec4 row = vec4(0.0);
    for (int x = 0; x < 4; x++) row += wx[x] * texelFetch(t, cellAt(b + ivec2(x - 1, y - 1), n), 0);
    sum += wy[y] * row;
  }
  return sum;
}

/** Rounded puffs with sharp creases between them, about -1 to 1, and their size in km. */
vec2 puffs(vec2 p, float size, float age) {
  float sum = 0.0, high = 0.0, amp = 1.0, norm = 0.0, bold = 0.15;
  for (int i = 0; i < 5; i++) {
    if (size < 2.5 * uPixel) break;
    float v = noise(vec3(p / size, age + float(i) * 7.3));
    // Folding the noise at zero gives the creases; part of it stays unfolded, so they are not cracks.
    float b = 1.5 * sqrt(0.012 + v * v) - 0.65 + 0.55 * v;
    sum += b * amp;
    norm += amp;
    high += b * size * bold;
    bold *= 0.80;
    p = TURN * p + 3.7;
    amp *= 0.62;
    size *= 0.47;
    age *= 1.4;
  }
  return vec2(norm > 0.0 ? sum / norm : 0.0, high);
}
float fibres(vec2 p, float size, float age) {
  float sum = 0.0, amp = 1.0, norm = 0.0;
  for (int i = 0; i < 5; i++) {
    if (size < 2.5 * uPixel) break;
    sum += amp * noise(vec3(p / size, age + float(i) * 5.1));
    norm += amp;
    amp *= 0.6;
    size *= 0.48;
    p += 2.3;
  }
  return norm > 0.0 ? sum / norm : 0.0;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 p = toKm(uv);
  float big = 3.2 * uCell;
  float age = uTime / (420.0 * max(1.0, sqrt(big / 1.6)));
  // Hide the rows and columns of the grid in edges that wander by part of a cell.
  vec2 pl = p + uLowAt, ph = p + uHighAt;
  vec2 bend = vec2(noise(vec3(pl / big, age)), noise(vec3(pl / big + 31.7, age))) * 0.55
    + vec2(noise(vec3(pl / big * 2.3 + 11.1, age)), noise(vec3(pl / big * 2.3 + 57.3, age))) * 0.25;
  vec2 bent = uv + bend * uCell / uKm * vec2(1.0, -1.0);
  vec4 lo = cubic(uLow, bent);
  vec4 hi = cubic(uHigh, bent);
  float lift = max(0.0, cubic(uGround, bent).b);

  // Below: cumulus and layer cloud.
  float churn = smoothstep(0.4, 5.0, lift);
  float d = max(0.0, lo.a);
  vec2 puff = puffs(pl, big, age);
  d = max(0.0, d + puff.x * mix(0.75, 1.0, churn) * smoothstep(0.0, 0.6, d) * (1.0 - 0.55 * smoothstep(2.0, 4.5, d)));
  d *= smoothstep(0.15, 0.55, d);
  float base = lo.g;
  float deep = max(0.15, lo.r - base);
  float round = mix(1.0, sqrt(clamp(d / 1.9, 0.0, 1.0)), 0.85);
  float bump = puff.y * mix(0.25, 1.0, churn) * min(1.0, deep / (0.6 * big));
  outLow = vec4(base + deep * round + bump * round, base, d, bump * round);

  // Above: anvils drawn out by the wind, and the towers that push through them.
  d = max(0.0, hi.a);
  base = hi.g;
  deep = max(0.3, hi.r - base);
  float tower = smoothstep(6.0, 18.0, lift) * smoothstep(1.5, 4.0, deep);
  vec2 along = vec2(dot(ph, uStreak) / 5.5, dot(ph, vec2(-uStreak.y, uStreak.x)));
  float fibre = fibres(along, big * 0.8, age * 0.6);
  vec2 dome = puffs(ph, big, age);
  float thin = 1.0 - smoothstep(1.2, 3.2, d);
  d = max(0.0, d + (fibre * mix(0.18, 0.95, thin) + dome.x * 0.35 * tower) * smoothstep(0.0, 0.5, d));
  d *= smoothstep(0.02, 0.22, d);
  bump = mix(fibre * 0.05 * big + dome.y * 0.13, dome.y, tower) * smoothstep(0.3, 1.8, d);
  round = mix(1.0, sqrt(clamp(d / 2.2, 0.0, 1.0)), 0.6);
  outHigh = vec4(base + deep * round + bump, base, d, bump);
}`;

export const lightFragment = /* glsl */ `${COMMON}
uniform sampler2D uTop;
uniform sampler2D uUnder;
uniform sampler2D uSurface;
uniform sampler2D uGround;
uniform sampler2D uRamp;
/** Map corner and size in the pixels of this picture, and the picture's height. */
uniform vec4 uMap;
uniform float uHeight;
/** 0 true colour, 1 grey, 2 infrared. */
uniform int uMode;
/** Towards the sun over the middle of the map: east, north, up. */
uniform vec3 uSunMid;
/** Lean of the vertical per km from there, and where this picture's middle lies, km. */
uniform vec3 uLean;
/** Highest cloud, km. */
uniform float uCeiling;
/** Lowest cloud base, km. */
uniform float uFloor;
/** How far the map has moved over the ground, km. */
uniform vec2 uGroundAt;
uniform float uCell;
/** Detail of the cloud textures, km. */
uniform float uFine;
uniform float uWarm;
out vec4 outColour;

float depthOf(vec4 layer) { return exp(layer.b) - 1.0; }
vec4 at(sampler2D t, vec2 p) { return textureLod(t, toUv(p), 0.0); }

/** Smooth B-spline from four bilinear looks. */
vec4 soft(sampler2D t, vec2 uv) {
  vec2 n = vec2(textureSize(t, 0));
  vec2 s = uv * n - 0.5, f = fract(s), i = floor(s);
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0, w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0, w3 = f3 / 6.0;
  vec2 w2 = 1.0 - w0 - w1 - w3;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 a = (i - 0.5 + w1 / g0) / n, b = (i + 1.5 + w3 / g1) / n;
  return g0.y * (g0.x * textureLod(t, a, 0.0) + g1.x * textureLod(t, vec2(b.x, a.y), 0.0))
    + g1.y * (g0.x * textureLod(t, vec2(a.x, b.y), 0.0) + g1.x * textureLod(t, b, 0.0));
}

/** Cloud between a point and the light, as optical depth. */
float cloudToSun(vec3 p, vec3 s, float jitter, float crowd) {
  float reach = min((uCeiling - p.z) / s.z, 90.0);
  if (reach <= 0.0) return 0.0;
  if (!uWrap) {
    // Outside the map there is no cloud to look for.
    vec2 exits = (mix(vec2(0.0), uKm, step(0.0, s.xy)) - p.xy) / (s.xy + vec2(1e-5));
    reach = min(reach, max(0.0, min(exits.x, exits.y)));
  }
  float start = clamp((uFloor - p.z) / s.z, 0.0, reach);
  // Steps short enough for a single cumulus; few of them under a high sun.
  int N = int(clamp((reach - start) / max(0.45, 0.5 * uCell), 20.0, 110.0));
  float sum = 0.0, before = start;
  for (int i = 0; i < N; i++) {
    float t = start + (reach - start) * pow((float(i) + 0.5 + 0.7 * jitter) / float(N), crowd);
    vec3 q = p + s * t;
    float dt = t - before;
    before = t;
    vec2 uv = toUv(q.xy);
    if (uWrap) uv = fract(uv);
    else if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) break;
    float lod = max(0.0, log2(dt * length(s.xy) / uFine) + 0.6);
    vec4 h = textureLod(uTop, uv, lod), l = textureLod(uUnder, uv, lod);
    // Long steps need soft edges, or the shadow breaks up into bands.
    float e = max(0.14, 0.6 * dt * s.z);
    float in1 = smoothstep(-e, e, h.r - q.z) * smoothstep(-e, e, q.z - h.g);
    float in2 = smoothstep(-e, e, l.r - q.z) * smoothstep(-e, e, q.z - l.g);
    sum += dt * (in1 * depthOf(h) / max(0.3, h.r - h.g) + in2 * depthOf(l) / max(0.2, l.r - l.g));
    if (sum > 25.0) break;
  }
  return sum;
}

vec3 slope(sampler2D t, vec2 p, float e) {
  float x = at(t, p + vec2(e, 0.0)).r - at(t, p - vec2(e, 0.0)).r;
  float y = at(t, p + vec2(0.0, e)).r - at(t, p - vec2(0.0, e)).r;
  // Steeper than it is, up to a point: low relief would drown in the light bouncing inside the cloud.
  vec2 g = vec2(x, y) / (2.0 * e);
  g *= 1.0 + 1.6 / (1.0 + 2.0 * length(g));
  return normalize(vec3(-g, 1.0));
}
/** 1 on open tops, less in the creases between them. */
float openness(sampler2D t, vec2 p, float here, float r) {
  float s = 0.0;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.0472;
    s += max(0.0, at(t, p + r * vec2(cos(a), sin(a))).r - here);
  }
  return 1.0 / (1.0 + 0.55 * s / (6.0 * r));
}

/** The sun over a place on the map. The Earth is round: sunAt() in SurfaceRadiation.ts. */
vec3 sunOver(vec2 p) {
  vec2 d = p - 0.5 * uKm + uLean.yz;
  float r = length(d);
  if (r < 0.001 || uLean.x == 0.0) return uSunMid;
  float c = cos(r * uLean.x), s = sin(r * uLean.x);
  vec2 o = d / r;
  float outward = dot(uSunMid.xy, o);
  return vec3(uSunMid.xy + o * (outward * c - uSunMid.z * s - outward), uSunMid.z * c + outward * s);
}

vec3 landColour(vec2 q, vec4 s, vec4 g, float px) {
  // Woods along the valleys, open country between, farm land where it is damp enough.
  float wide = max(9.0, 2.0 * uCell);
  float n1 = noise(vec3(q / wide, 0.5)), n2 = noise(vec3(TURN * q / (wide * 0.37), 3.5)), n3 = noise(vec3(TURN * TURN * q / (wide * 0.11), 6.5));
  float n4 = noise(vec3(TURN * TURN * TURN * q / max(wide * 0.035, 2.0 * px), 8.5));
  float green = clamp(s.g + 0.10 * n1 + 0.06 * n2, 0.0, 1.0);
  vec3 dry = mix(vec3(0.150, 0.122, 0.080), vec3(0.225, 0.165, 0.098), smoothstep(12.0, 32.0, uWarm));
  vec3 lush = vec3(0.056, 0.082, 0.036);
  vec3 c = mix(dry, lush, smoothstep(0.08, 0.68, green));
  c *= 1.0 + 0.13 * n2 + 0.07 * n3 + 0.05 * n4;
  float near = 1.0 - smoothstep(0.12, 0.6, px);
  if (near > 0.0) {
    vec2 f = mat2(0.97, 0.24, -0.24, 0.97) * q / vec2(1.6, 0.8);
    float field = hash(vec3(mod(floor(f), 4096.0), 1.0));
    float farmed = smoothstep(-0.1, 0.35, n1 - 0.5 * n2) * smoothstep(0.1, 0.3, green) * (1.0 - s.b);
    c *= 1.0 + near * farmed * (field - 0.5) * 0.30;
  }
  float valley = 1.0 - smoothstep(0.0, 0.06, abs(noise(vec3(q / (wide * 1.3) + 0.12 * n2, 9.5)) + 0.05 * n3));
  float wood = clamp(max(smoothstep(0.80 - s.b, 1.30 - s.b, 0.5 + 0.22 * n1 + 0.26 * n2 + 0.20 * n3 + 0.14 * n4) * step(0.02, s.b), 0.5 * valley), 0.0, 1.0);
  c = mix(c, vec3(0.026, 0.042, 0.020), wood * smoothstep(0.12, 0.35, green) * 0.85);
  // Bare rock higher up, and rain leaves the ground dark.
  c = mix(c, vec3(0.165, 0.145, 0.125) * (1.0 + 0.2 * n3), 0.75 * smoothstep(1.4, 2.8, g.r));
  c *= 1.0 - 0.34 * g.g;
  return mix(c, vec3(0.74, 0.77, 0.80), s.a);
}

vec3 waterColour(vec2 q, float share) {
  vec3 deep = vec3(0.007, 0.017, 0.034);
  vec3 shoal = vec3(0.018, 0.052, 0.062);
  return mix(shoal, deep, smoothstep(0.55, 1.0, share)) * (1.0 + 0.10 * noise(vec3(q / 14.0, 2.5)));
}

/** The painted value, smooth between cells but with its peaks kept: a B-spline sharpened by its own blur. */
float value(vec2 uv) {
  float v = soft(uGround, uv).a;
  vec2 e = 1.0 / vec2(textureSize(uGround, 0));
  float around = 0.25 * (soft(uGround, uv + vec2(e.x, 0.0)).a + soft(uGround, uv - vec2(e.x, 0.0)).a
    + soft(uGround, uv + vec2(0.0, e.y)).a + soft(uGround, uv - vec2(0.0, e.y)).a);
  return v + 0.8 * (v - around);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uHeight - gl_FragCoord.y);
  vec2 uv = (px - uMap.xy) / uMap.zw;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) { outColour = vec4(0.0); return; }
  vec2 p = toKm(uv);
  float foot = uKm.x / uMap.z;
  vec4 H = textureLod(uTop, uv, 0.0), L = textureLod(uUnder, uv, 0.0);
  float dh = depthOf(H), dl = depthOf(L);

  if (uMode == 2) {
    // A colder top for every puff that stands higher, 6.5 °C a kilometre, on a scale of 130 °C.
    float opaque = 1.0 - exp(-0.7 * dh);
    float rise = H.a * opaque + L.a * (1.0 - opaque) * (1.0 - exp(-0.8 * dl));
    float t = value(uv) - 6.5 * rise / 130.0;
    outColour = vec4(texture(uRamp, vec2(clamp(t, 0.0, 1.0) * (1023.0 / 1024.0) + 0.5 / 1024.0, 0.5)).rgb, 1.0);
    return;
  }

  // The sun, or after dusk a high moon, as the night-time visible sensors use it.
  vec3 here = sunOver(p);
  float day = smoothstep(-0.03, 0.12, here.z);
  bool night = here.z < 0.0;
  vec3 s = night ? normalize(vec3(-0.45, 0.35, 0.72)) : normalize(vec3(here.xy, max(here.z, 0.05)));
  float power = night ? 0.11 * smoothstep(0.0, 0.05, -here.z) : day * smoothstep(0.0, 0.05, here.z);
  vec3 sun = night ? vec3(0.80, 0.90, 1.10) : mix(vec3(1.05, 0.68, 0.42), vec3(1.0, 0.985, 0.955), smoothstep(0.0, 0.38, s.z));
  // Wide maps show the line between day and night, so nothing may jump there.
  float dark = 1.0 - smoothstep(-0.06, 0.04, here.z);
  vec3 sky = vec3(0.030, 0.036, 0.050) * dark + vec3(0.115, 0.150, 0.215) * smoothstep(-0.12, 0.35, here.z);
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
  float level = 1.0 / (0.8 * s.z + 0.25);

  float ah = dh / (13.0 + dh), al = dl / (13.0 + dl);
  float e = max(uFine, foot);
  vec3 c = vec3(0.0);
  float through = 1.0 - ah;
  if (through > 0.03) {
    vec4 g = soft(uGround, uv), srf = soft(uSurface, uv);
    vec2 q = p + uGroundAt;
    if (al < 0.97) {
      // The shore wanders within a cell instead of following its corners.
      float share = srf.r + 0.22 * (noise(vec3(q / (1.3 * uCell), 4.5)) + 0.5 * noise(vec3(q / (0.5 * uCell), 8.5))) * smoothstep(0.02, 0.3, srf.r) * smoothstep(0.98, 0.7, srf.r);
      float wet = smoothstep(0.5 - 0.6 * foot / uCell - 0.03, 0.5 + 0.6 * foot / uCell + 0.03, share);
      vec3 land = landColour(q, srf, g, foot);
      vec2 step1 = vec2(uCell, 0.0) / uKm;
      vec2 step2 = vec2(0.0, uCell) / uKm;
      vec3 n = normalize(vec3(
        soft(uGround, uv - step1).r - soft(uGround, uv + step1).r,
        soft(uGround, uv + step2).r - soft(uGround, uv - step2).r, 2.0 * uCell));
      float shade = exp(-0.35 * cloudToSun(vec3(p, g.r + 0.02), s, jitter, 1.25));
      vec3 lit = sun * power * shade * level;
      vec3 ground = mix(land * (lit * clamp((dot(n, s) + 0.12) / 1.12, 0.0, 1.0) * 1.15 + sky * 1.4), waterColour(q, share) * (lit * s.z + sky), wet);
      // Blue air between the ground and space.
      c = ground * 0.94 + vec3(0.0035, 0.0075, 0.0165) * (power * (0.45 + 0.55 * shade) + 0.02);
    }
    if (al > 0.002) {
      vec3 n = slope(uUnder, p, e);
      float shade = exp(-0.35 * cloudToSun(vec3(p, L.r + 0.12), s, jitter, 1.7));
      float face = clamp((dot(n, s) + 0.28) / 1.28, 0.0, 1.0);
      float open = openness(uUnder, p, L.r, 1.1 * uCell);
      vec3 lit = sun * power * shade * face * level * mix(1.0, open, 0.35) + sky * 1.35 * open;
      c = al * lit * 0.90 + pow(1.0 - al, 1.6) * c;
    }
  }
  if (ah > 0.001) {
    vec3 n = slope(uTop, p, e);
    float shade = exp(-0.35 * cloudToSun(vec3(p, H.r + 0.12), s, jitter, 1.7));
    float face = clamp((dot(n, s) + 0.28) / 1.28, 0.0, 1.0);
    float open = openness(uTop, p, H.r, 1.1 * uCell);
    vec3 lit = sun * power * shade * face * level * mix(1.0, open, 0.35) + sky * 1.35 * open;
    c = ah * lit * 0.92 + pow(through, 1.6) * c;
  }
  // By moonlight the eye, and the sensor, hardly tell colours apart.
  c = mix(c, dot(c, vec3(0.3, 0.5, 0.2)) * vec3(0.72, 0.92, 1.35), 0.75 * dark);
  if (uMode == 1) c = vec3(dot(c, vec3(0.80, 0.20, 0.0)));
  // Bright tops keep their shape instead of running into white.
  c = c / pow(1.0 + pow(c, vec3(5.0)), vec3(0.2));
  c = pow(max(c, 0.0), vec3(0.5)) * 1.06 - 0.02;
  outColour = vec4(clamp(c + jitter / 255.0, 0.0, 1.0), 1.0);
}`;
