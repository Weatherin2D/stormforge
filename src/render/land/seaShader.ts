/**
 * The drawn sea.
 *
 * Three square patches of waves, made anew each frame from the waves SeaState holds, are repeated
 * over the water: one for swell, one for the wind's own sea, a small one for chop. A map says how high
 * each kind stands at every place, so rough water far off and swell rolling in from it both show. Each
 * patch keeps its own foam, laid down where crests get too steep and fading after. The surface really
 * goes up and down: rays are followed to the waves, not to a flat sheet. Near the shore the waves turn
 * toward the beach, rear up, break, and run up the sand.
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
  o = vec4(h, s, max(old * uBreak.y, smoothstep(uBreak.x * 0.9, uBreak.x * 1.7, sharp)));
}
`;

/** Needs LAND_GLSL. World metres, x east and z south. */
export const SEA_GLSL = /* glsl */ `
precision highp sampler2DArray;
/** The patches, longest waves first. One texture, because the land pass is at the limit of 16. */
uniform sampler2DArray uSea;
/**
 * Over the map, south edge at v = 0. Layer 0: wave height (m), direction the waves run in (east, north),
 * white water share. Layer 1: height of the swell and of the wind sea, direction of the swell.
 */
uniform sampler2DArray uSeaMap;
/** x: wave height at the viewer, m (0: no sea); y: phase of the waves reaching the shore; z: their angular frequency; w: white water share at the viewer. */
uniform vec4 uSeaK;
/** Size of the patches, m. */
uniform vec3 uSeaL;
/** Wave height each patch is made for, m. */
uniform vec3 uSeaH;

/** Rise of the sea floor: 1 m for this many metres from the shore. */
const float SHELF = 35.0;

vec4 seaMapAt(vec2 p, float layer) {
  vec2 uv = (p - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz);
  return textureLod(uSeaMap, vec3(uv.x, 1.0 - uv.y, layer), 0.0);
}

/** The open-water waves fade into the breakers at the shore. */
float seaOpen(float h, float d) {
  return smoothstep(0.0, 12.0 + 30.0 * h, d);
}

/** How high each patch stands here, against the height it is made for. */
vec3 seaShare(vec4 m, vec4 sw) {
  vec3 h = vec3(sw.xy, sqrt(max(m.x * m.x - dot(sw.xy, sw.xy), 0.0)));
  return min(h / max(uSeaH, vec3(0.01)), 3.2);
}

/** Seaward across the shore line (east, south), and the height of the waves that run toward it, m. */
vec3 seaToShore(vec2 p, vec4 m, vec4 sw) {
  float e = max(uLandK.w * 0.5, 12.0);
  vec2 n = vec2(shoreAt(p + vec2(e, 0.0), 30.0) - shoreAt(p - vec2(e, 0.0), 30.0),
    shoreAt(p + vec2(0.0, e), 30.0) - shoreAt(p - vec2(0.0, e), 30.0));
  n /= max(length(n), 1e-3);
  // Waves bend toward the beach, but a sea running away from it hardly reaches it. Swell may come in
  // against the wind, so it counts on its own.
  float all = m.x * m.x;
  float s2 = min(sw.x * sw.x, all);
  float rest = max(all - s2, 1e-6);
  vec2 wind = (m.yz * all - sw.zw * s2) / rest;
  float onS = clamp(0.3 + 0.7 * dot(vec2(sw.z, -sw.w), -n), 0.0, 1.0);
  float onW = clamp(0.3 + 0.7 * dot(vec2(wind.x, -wind.y), -n), 0.0, 1.0);
  return vec3(n, sqrt(s2 * onS + rest * onW));
}

/** A wave near the shore. */
struct Surf {
  /** 0 at the crest, rising seaward to 1 at the next one. */
  float x;
  /** 0..1: reared up, and broken. */
  float rise;
  float broken;
  /** Height of the crest, m. */
  float top;
  /** Waves per metre. */
  float tight;
};

Surf surfAt(vec2 p, float d, float H) {
  Surf o;
  float dd = max(d, 0.5);
  float wob = grm(p, 260.0, 0.0).g * 5.0;
  float ph = (uSeaK.y + uSeaK.z * 2.0 * sqrt(dd * SHELF / 9.81) + wob) / 6.2832;
  o.x = fract(ph);
  float each = grm(p + floor(ph) * vec2(122.0, 201.0), 700.0, 0.0).b;
  // A wave breaks where the water is about as deep as the wave is high; no two at the same place.
  float reach = (SHELF / 0.78 * H + 2.0) * (0.45 + 0.9 * each);
  o.broken = 1.0 - smoothstep(reach * 0.8, reach, d);
  o.rise = 1.0 - smoothstep(reach, reach * 2.6 + 4.0, d);
  o.tight = uSeaK.z / 6.2832 * sqrt(SHELF / (9.81 * dd));
  // Broken water runs in as a low wall that shrinks with the depth.
  o.top = min(0.8 * H * o.rise, 0.6 * dd / SHELF + 0.05);
  return o;
}

/** Steep front, long back. */
float surfShape(float x) {
  return x < 0.92 ? exp(-x * 5.0) : mix(0.01, 1.0, (x - 0.92) / 0.08);
}

/** How far out the shore changes the waves, m. */
float surfZone(float h) {
  return 126.0 * h + 12.0;
}

/** Height of the water over its rest level, m. foot: how fine to look, m. */
float seaLift(vec2 p, vec4 m, vec3 k, float H, bool open, float foot) {
  float d = open ? 1e4 : shoreAt(p, 4.0);
  if (d <= 0.0) return -0.05;
  float px = log2(max(foot, 1e-3) * 256.0);
  float up = k.x * textureLod(uSea, vec3(p / uSeaL.x, 0.0), max(px - log2(uSeaL.x), 0.0)).r
    + k.y * textureLod(uSea, vec3(p / uSeaL.y, 1.0), max(px - log2(uSeaL.y), 0.0)).r;
  if (open) return up;
  up *= seaOpen(m.x, d);
  if (H > 0.05 && d < surfZone(m.x)) {
    Surf w = surfAt(p, d, H);
    up += w.top * surfShape(w.x) * (1.0 - smoothstep(0.15, 0.5, foot * w.tight));
  }
  return up;
}

/**
 * Follows a ray to the waves. t: where it meets the flat water or the ground, 1e9 for never. Gives t
 * back when no wave is in the way. low: the viewer may be lower than the wave tops.
 */
float seaHit(vec3 ro, vec3 rd, float t, bool low) {
  float y0 = uBoxMin.y;
  // The place that says how high the waves are: where the ray comes down, or a little way ahead.
  vec2 q = ro.xz + rd.xz * min(t, low ? 400.0 : 1e8);
  vec4 m = seaMapAt(q, 0.0);
  float a = m.x;
  // High waves are followed further out.
  float far = clamp(500.0 * a, 700.0, 4000.0);
  if (a < 0.08) return t;
  float t0 = 0.0;
  float t1 = far;
  if (rd.y < -1e-5) {
    t0 = max((y0 + a - ro.y) / rd.y, 0.0);
    t1 = min(t1, (y0 - 0.7 * a - ro.y) / rd.y);
  } else if (rd.y > 1e-5) {
    t1 = min(t1, (y0 + a - ro.y) / rd.y);
  }
  if (low) t1 = min(t1, t);
  if (t0 >= t1) return t;
  vec4 sw = seaMapAt(q, 1.0);
  vec3 k = seaShare(m, sw);
  // Out at sea the shore plays no part, and looking for it is most of the work.
  float ds = shoreAt(q, 4.0);
  bool open = !low && ds > max(400.0, surfZone(a) + 60.0);
  float H = 0.0;
  if (!open && (low || ds < surfZone(a) + 60.0)) H = seaToShore(q, m, sw).z;
  int n = uN6 * 5;
  int more = uN2;
  float lo = t0;
  float hi = -1.0;
  float g0 = 1.0;
  float g1 = 0.0;
  // Walks along the ray until it is under water, then closes in on the surface. One loop and one look at
  // the waves for both: every further copy of it makes the shader much slower to build.
  for (int i = 0; i <= n + more; i++) {
    bool found = hi >= 0.0;
    if (!found && i > n) break;
    // Short steps close by, longer ones further out.
    float f = min(float(i) / float(n), 1.0);
    float s = found ? mix(lo, hi, clamp(g0 / max(g0 - g1, 1e-4), 0.1, 0.9)) : t0 + (t1 - t0) * f * sqrt(f);
    vec3 p = ro + rd * s;
    float near = 1.0 - smoothstep(0.35 * far, far, s);
    float wide = found ? (hi - lo) * 0.25 : (s - lo) * 0.5;
    float gap = p.y - y0 - near * seaLift(p.xz, m, k, H, open, wide * length(rd.xz));
    if (gap < 0.0) {
      if (i == 0) return s;
      if (!found) n = i;
      hi = s;
      g1 = gap;
    } else {
      lo = s;
      g0 = gap;
    }
  }
  if (hi >= 0.0) return mix(lo, hi, g0 / max(g0 - g1, 1e-4));
  return low ? t : min(t1, t);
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
  vec4 sw = seaMapAt(p, 1.0);
  float clear = seaOpen(m.x, d);
  vec3 k = seaShare(m, sw) * clear;
  float foot = length(along);
  vec4 a = textureGrad(uSea, vec3(p / uSeaL.x, 0.0), across / uSeaL.x, along / uSeaL.x);
  vec4 b = textureGrad(uSea, vec3(p / uSeaL.y, 1.0), across / uSeaL.y, along / uSeaL.y);
  vec4 c = textureGrad(uSea, vec3(p / uSeaL.z, 2.0), across / uSeaL.z, along / uSeaL.z);
  // Gusts darken patches of the water with ripples.
  float gust = 0.4 + 1.2 * grm(p - uWind.zw * 0.6, 420.0, foot).g;
  mat2 turn = mat2(0.8, 0.6, -0.6, 0.8);
  vec2 fine = turn * p * 6.3 / uSeaL.z;
  vec2 rip = transpose(turn) * textureGrad(uSea, vec3(fine, 2.0), turn * across * 6.3 / uSeaL.z, turn * along * 6.3 / uSeaL.z).gb;
  float breeze = smoothstep(0.5, 9.0, length(uWind.xy));
  o.slope = a.gb * k.x + b.gb * k.y + c.gb * mix(1.0, gust, 0.6) * k.z + rip * gust * (0.15 + 0.5 * breeze) * min(k.z * 2.0, 1.0);
  o.crest = clamp(0.5 + 0.5 * (a.r * k.x + b.r * k.y) / max(m.x * 0.5, 0.05), 0.0, 1.0);
  // White water breaks up into lace as it ages.
  float lace = 0.55 * abs(2.0 * grm(p, 24.0, foot).a - 1.0) + 0.45 * abs(2.0 * grm(p + 3.0, 5.0, foot).b - 1.0);
  float white = min(m.a / max(uSeaK.w, 1e-4), 3.0) * smoothstep(0.0, 0.004, m.a);
  // Short waves break where a long one lifts and steepens them, and spill down its face in streaks.
  float lift = smoothstep(0.35, 0.95, o.crest);
  // The side the wave runs toward (m.y east, m.z north) gets most of it.
  float ahead = dot(b.gb * k.y + a.gb * k.x, vec2(m.y, -m.z));
  float f = clamp(max(b.a * (0.3 + 1.1 * lift), c.a * 0.6 * lift) * white, 0.0, 1.0) * mix(1.0, 0.35, smoothstep(-0.10, 0.06, ahead));
  o.foam = smoothstep(lace * 1.05, lace * 1.05 + 0.4, f) * smoothstep(0.02, 0.3, f);
  // Strong wind draws the foam out into streaks.
  float U = length(uWind.xy);
  if (U > 11.0) {
    vec2 w = uWind.xy / U;
    vec2 q = vec2(dot(p, w), dot(p, vec2(-w.y, w.x)));
    float st = 0.6 * grm(q * vec2(0.07, 1.0), 12.0, foot).b + 0.4 * grm(q * vec2(0.12, 1.0), 4.7, foot).a;
    o.foam = max(o.foam, smoothstep(0.66, 0.95, st) * smoothstep(12.0, 28.0, U) * 0.55 * clear);
  }
  if (d < surfZone(m.x) && m.x > 0.01) {
    vec3 to = seaToShore(p, m, sw);
    float H = to.z;
    Surf w = surfAt(p, d, H);
    float far = smoothstep(0.12, 0.45, foot * w.tight);
    float body = exp(-w.x * 5.0);
    float tilt = (-5.0 * body + step(0.92, w.x) * 12.5) * w.tight * w.top * (1.0 - far);
    o.slope += to.xy * clamp(tilt, -0.35, 0.55);
    // Light comes through the thin front of a wave that is about to break.
    float front = smoothstep(0.86, 0.95, w.x);
    float trail = mix(exp(-w.x * 3.0) * 1.15 + smoothstep(0.925, 0.95, w.x), 0.42, far);
    float surf = w.broken * smoothstep(lace * 0.85, lace * 0.85 + 0.4, trail) * smoothstep(0.03, 0.25, H);
    o.foam = max(o.foam, surf);
    o.crest = max(o.crest, w.rise * max(body, front * (1.0 - far)));
    // The thin white edge of the water on the sand.
    float edge = 1.0 - smoothstep(0.25, 1.2 + 3.0 * H, d + swash(p, m));
    o.foam = max(o.foam, edge * smoothstep(0.25, 0.6, 1.1 - lace) * smoothstep(0.02, 0.2, H) * 0.9);
  }
  return o;
}
`;
