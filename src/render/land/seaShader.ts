/**
 * The drawn sea.
 *
 * Two square patches of waves, made anew each frame from the waves SeaState holds, are repeated
 * over the water: a large one for swell and wind sea, a small one for chop. Each keeps its own foam,
 * laid down where crests get too steep and fading after. Near the shore the waves turn toward the
 * beach, break, and run up the sand.
 */

/** Waves one patch can hold. */
export const TILE_WAVES = 96;

export const seaTileFragment = /* glsl */ `
precision highp float;
precision highp sampler2DArray;
/** Wave number east and south (rad/m), amplitude (m), phase. */
uniform vec4 uW[${TILE_WAVES}];
uniform int uCount;
/** Patch size, m; texels across. */
uniform vec2 uTile;
/** Crest sharpness where waves start to break; share of the old foam that is left. */
uniform vec2 uBreak;
uniform sampler2DArray uOld;
/** Which of the patches this is. */
uniform int uLayer;
/** Height (m), slope east and south, foam. */
out vec4 o;
void main() {
  vec2 x = gl_FragCoord.xy / uTile.y * uTile.x;
  float h = 0.0;
  float sharp = 0.0;
  vec2 s = vec2(0.0);
  for (int i = 0; i < uCount; i++) {
    vec4 w = uW[i];
    float k = length(w.xy);
    float p = dot(w.xy, x) + w.w;
    float c = cos(p);
    float n = sin(p);
    // Real waves have peaked crests and long flat troughs.
    float b = 0.5 * k * w.z * w.z;
    h += w.z * c + b * (2.0 * c * c - 1.0);
    s -= w.xy * (w.z * n + 4.0 * b * n * c);
    sharp += w.z * k * k * c;
  }
  float old = texelFetch(uOld, ivec3(ivec2(gl_FragCoord.xy), uLayer), 0).a;
  o = vec4(h, s, max(old * uBreak.y, smoothstep(uBreak.x, uBreak.x * 1.3, sharp)));
}
`;

/** Needs LAND_GLSL. World metres, x east and z south. */
export const SEA_GLSL = /* glsl */ `
precision highp sampler2DArray;
/** The large patch and the small one. One texture, because the land pass is at the limit of 16. */
uniform sampler2DArray uSea;
/** Over the map, south edge at v = 0: wave height (m), direction the waves run in (east, north), white water share. */
uniform sampler2D uSeaMap;
/** x: wave height at the viewer, m (0: no sea); y: phase of the waves reaching the shore; z: their angular frequency; w: white water share at the viewer. */
uniform vec4 uSeaK;
/** Size of the two patches, m. */
uniform vec2 uSeaL;

/** Rise of the sea floor: 1 m for this many metres from the shore. */
const float SHELF = 35.0;

vec4 seaMapAt(vec2 p) {
  vec2 uv = (p - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz);
  return textureLod(uSeaMap, vec2(uv.x, 1.0 - uv.y), 0.0);
}

/** How much smaller the open-water waves are here than at the viewer; they fade into the breakers. */
float seaShare(vec4 m, float d) {
  return min(m.x / max(uSeaK.x, 0.02), 3.0) * smoothstep(0.0, 12.0 + 30.0 * m.x, d);
}

/** Ray against the waves close by; t is where it meets the flat water. */
float seaHit(vec3 ro, vec3 rd, float t) {
  float near = 1.0 - smoothstep(300.0, 900.0, t);
  vec3 q = ro + rd * t;
  vec4 m = seaMapAt(q.xz);
  float a = m.x * near;
  if (a < 0.08 || rd.y > -1e-4) return t;
  float y0 = uBoxMin.y;
  float t0 = max((y0 + a - ro.y) / rd.y, 0.0);
  float t1 = (y0 - 0.7 * a - ro.y) / rd.y;
  int n = uN6 * 4;
  // Out at sea the shore plays no part, and looking for it is most of the work.
  bool open = shoreAt(q.xz, 4.0) > 400.0;
  float dt = (t1 - t0) / float(n);
  float g0 = 1.0;
  float prev = t0;
  for (int i = 0; i <= n; i++) {
    float s = t0 + dt * float(i);
    vec3 p = ro + rd * s;
    float d = open ? 400.0 : shoreAt(p.xz, 4.0);
    float k = seaShare(m, d) * near;
    float lod = max(log2(dt * length(rd.xz) * 0.5 * 256.0 / uSeaL.x), 0.0);
    float gap = p.y - y0 - k * textureLod(uSea, vec3(p.xz / uSeaL.x, 0.0), lod).r;
    if (gap < 0.0) return i == 0 ? s : mix(prev, s, g0 / max(g0 - gap, 1e-4));
    g0 = gap;
    prev = s;
  }
  return t1;
}

struct Sea {
  /** Slope of the surface. */
  vec2 slope;
  float foam;
  /** 0..1 up a wave. */
  float crest;
};

/** Where the edge of the water is now: it runs up the sand with each wave and slides back. Metres past the still line. */
float swash(vec2 p, vec4 m) {
  float wob = grm(p, 260.0, 0.0).g * 5.0;
  float up = 0.5 + 0.5 * sin(uSeaK.y + wob + 1.2);
  return (0.6 + 6.0 * min(m.x, 3.0)) * up * up;
}

/** The open sea and the breakers at p. d: distance to the shore; across / along: size of the pixel on the water. */
Sea seaAt(vec2 p, float d, vec4 m, vec2 across, vec2 along) {
  Sea o;
  float k = seaShare(m, d);
  float foot = length(along);
  vec4 a = textureGrad(uSea, vec3(p / uSeaL.x, 0.0), across / uSeaL.x, along / uSeaL.x);
  vec4 b = textureGrad(uSea, vec3(p / uSeaL.y, 1.0), across / uSeaL.y, along / uSeaL.y);
  // Gusts darken patches of the water with ripples.
  float gust = 0.4 + 1.2 * grm(p - uWind.zw * 0.6, 420.0, foot).g;
  mat2 turn = mat2(0.8, 0.6, -0.6, 0.8);
  vec2 fine = turn * p * 6.3 / uSeaL.y;
  vec2 rip = transpose(turn) * textureGrad(uSea, vec3(fine, 1.0), turn * across * 6.3 / uSeaL.y, turn * along * 6.3 / uSeaL.y).gb;
  float breeze = smoothstep(0.5, 9.0, length(uWind.xy));
  o.slope = (a.gb + b.gb * mix(1.0, gust, 0.6)) * k + rip * gust * (0.15 + 0.5 * breeze) * min(k * 2.0, 1.0);
  o.crest = clamp(0.5 + 0.5 * a.r * k / max(m.x * 0.5, 0.05), 0.0, 1.0);
  // White water breaks up into lace as it ages.
  float lace = 0.55 * abs(2.0 * grm(p, 24.0, foot).a - 1.0) + 0.45 * abs(2.0 * grm(p + 3.0, 5.0, foot).b - 1.0);
  float white = min(m.a / max(uSeaK.w, 1e-4), 3.0) * smoothstep(0.0, 0.004, m.a);
  float f = clamp(max(a.a, b.a * 0.8) * white, 0.0, 1.0);
  o.foam = smoothstep(lace * 0.8, lace * 0.8 + 0.45, f) * smoothstep(0.0, 0.3, f);
  // Strong wind draws the foam out into streaks.
  float U = length(uWind.xy);
  if (U > 11.0) {
    vec2 w = uWind.xy / U;
    vec2 q = vec2(dot(p, w), dot(p, vec2(-w.y, w.x)));
    float st = 0.6 * grm(q * vec2(0.07, 1.0), 12.0, foot).b + 0.4 * grm(q * vec2(0.12, 1.0), 4.7, foot).a;
    o.foam = max(o.foam, smoothstep(0.66, 0.95, st) * smoothstep(12.0, 28.0, U) * 0.55 * min(k, 1.0));
  }
  float zone = 42.0 * m.x * 3.0 + 12.0;
  if (d < zone && m.x > 0.01) {
    // Seaward across the shore line.
    float e = max(uLandK.w * 0.5, 12.0);
    vec2 n = vec2(shoreAt(p + vec2(e, 0.0), 30.0) - shoreAt(p - vec2(e, 0.0), 30.0),
      shoreAt(p + vec2(0.0, e), 30.0) - shoreAt(p - vec2(0.0, e), 30.0));
    n /= max(length(n), 1e-3);
    // Waves bend toward the beach, but a sea running away from it hardly reaches it.
    float on = clamp(0.3 + 0.7 * dot(vec2(m.y, -m.z), -n), 0.0, 1.0);
    float H = m.x * sqrt(on);
    float dd = max(d, 0.5);
    float wob = grm(p, 260.0, 0.0).g * 5.0;
    float ph = (uSeaK.y + uSeaK.z * 2.0 * sqrt(dd * SHELF / 9.81) + wob) / 6.2832;
    float x = fract(ph);
    float each = grm(p + floor(ph) * vec2(122.0, 201.0), 700.0, 0.0).b;
    // A wave breaks where the water is about as deep as the wave is high; no two at the same place.
    float reach = (SHELF / 0.78 * H + 2.0) * (0.45 + 0.9 * each);
    float brk = 1.0 - smoothstep(reach * 0.8, reach, d);
    float rise = 1.0 - smoothstep(reach, reach * 2.6 + 4.0, d);
    float slowdown = uSeaK.z / 6.2832 * sqrt(SHELF / (9.81 * dd));
    float far = smoothstep(0.12, 0.45, foot * slowdown);
    float body = exp(-x * 5.0);
    float tilt = (-5.0 * body + step(0.92, x) * 12.5) * slowdown * H * 0.55 * rise * (1.0 - far);
    o.slope += n * clamp(tilt, -0.35, 0.8);
    float trail = mix(exp(-x * 3.0) * 1.15 + step(0.965, x), 0.42, far);
    float surf = brk * smoothstep(lace * 0.85, lace * 0.85 + 0.4, trail) * smoothstep(0.03, 0.25, H);
    o.foam = max(o.foam, surf);
    o.crest = max(o.crest, rise * body);
    // The thin white edge of the water on the sand.
    float edge = 1.0 - smoothstep(0.25, 1.2 + 3.0 * H, d + swash(p, m));
    o.foam = max(o.foam, edge * smoothstep(0.25, 0.6, 1.1 - lace) * smoothstep(0.02, 0.2, H) * 0.9);
  }
  return o;
}
`;
