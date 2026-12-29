/** Shader of the charts: the ground of the area with the map's values filled in over it. */
export const chartFragment = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;
/** Scale position times presence, and presence (0 where there is no data), row 0 north. */
uniform sampler2D uField;
/** Fill colour, and the step limits, by scale position. */
uniform sampler2D uFill;
uniform sampler2D uEdges;
/** Height (m), water, plants and slope factor of the whole area, row 0 north. */
uniform sampler2D uLand;
/** Map corner and size in the pixels of this picture, and the picture's height. */
uniform vec4 uMap;
uniform float uHeight;
/** Part of the whole area that this map covers: west, north, width, height. */
uniform vec4 uPart;
/** 0 ground alone, 1 smooth, 2 cells, 3 classes, 4 directions. */
uniform int uMode;
uniform bool uHasLand;
/** Rise in shading for a metre of height per land texel. */
uniform float uRelief;
uniform float uLines;
uniform vec3 uPlain;
out vec4 outColour;

const float STEPS = 1024.0;

vec4 weights(float f) {
  float g = 1.0 - f;
  return vec4(g * g * g, 4.0 - 6.0 * f * f + 3.0 * f * f * f, 4.0 - 6.0 * g * g + 3.0 * g * g * g, f * f * f) / 6.0;
}
/** Smooth B-spline from four bilinear looks. */
vec4 soft(sampler2D t, vec2 uv) {
  vec2 n = vec2(textureSize(t, 0));
  vec2 s = uv * n - 0.5, f = fract(s), i = floor(s);
  vec4 x = weights(f.x), y = weights(f.y);
  vec2 g0 = vec2(x.x + x.y, y.x + y.y), g1 = vec2(x.z + x.w, y.z + y.w);
  vec2 a = (i - 0.5 + vec2(x.y, y.y) / g0) / n, b = (i + 1.5 + vec2(x.w, y.w) / g1) / n;
  return g0.y * (g0.x * textureLod(t, a, 0.0) + g1.x * textureLod(t, vec2(b.x, a.y), 0.0))
    + g1.y * (g0.x * textureLod(t, vec2(a.x, b.y), 0.0) + g1.x * textureLod(t, b, 0.0));
}

/**
 * Value and presence between the cells: a spline, sharpened by its own blur so that
 * peaks keep their height, and held within the cells around the place.
 */
vec2 between(vec2 uv) {
  vec2 e = 1.0 / vec2(textureSize(uField, 0));
  vec2 here = soft(uField, uv).rg;
  vec2 around = 0.25 * (soft(uField, uv + vec2(e.x, 0.0)).rg + soft(uField, uv - vec2(e.x, 0.0)).rg
    + soft(uField, uv + vec2(0.0, e.y)).rg + soft(uField, uv - vec2(0.0, e.y)).rg);
  float v = here.r / max(here.g, 1e-4), w = around.r / max(around.g, 1e-4);
  v += (v - w) * smoothstep(0.9, 1.0, here.g);
  float present = here.g + (here.g - around.g);
  ivec2 n = textureSize(uField, 0), b = ivec2(floor(uv * vec2(n) - 0.5));
  float lo = 1.0, hi = 0.0;
  for (int y = -1; y < 3; y++) for (int x = -1; x < 3; x++) {
    vec2 c = texelFetch(uField, clamp(b + ivec2(x, y), ivec2(0), n - 1), 0).rg;
    if (c.g < 0.5) continue;
    lo = min(lo, c.r);
    hi = max(hi, c.r);
  }
  return vec2(clamp(v, lo, max(lo, hi)), present);
}

vec4 fillAt(float t) {
  return texelFetch(uFill, ivec2(int(clamp(t, 0.0, 1.0) * (STEPS - 1.0) + 0.5), 0), 0);
}

vec3 ground(vec2 uv, out float shade) {
  shade = 1.0;
  if (!uHasLand) return uPlain;
  vec2 p = uPart.xy + uv * uPart.zw;
  vec4 land = soft(uLand, p);
  vec2 e = 1.0 / vec2(textureSize(uLand, 0));
  // Row 0 is north, so y grows to the south.
  float east = soft(uLand, p + vec2(e.x, 0.0)).r - soft(uLand, p - vec2(e.x, 0.0)).r;
  float south = soft(uLand, p + vec2(0.0, e.y)).r - soft(uLand, p - vec2(0.0, e.y)).r;
  vec3 n = normalize(vec3(-east * uRelief, south * uRelief, 1.0));
  // Light from the north-west, as on printed maps.
  shade = clamp(dot(n, normalize(vec3(-1.0, 1.0, 1.25))) / 0.6623, 0.35, 1.6);
  vec3 low = mix(vec3(0.168, 0.184, 0.180), vec3(0.140, 0.186, 0.152), land.b);
  vec3 c = mix(low, vec3(0.345, 0.318, 0.282), smoothstep(150.0, 1800.0, land.r));
  c = mix(c, vec3(0.62, 0.63, 0.64), smoothstep(2200.0, 3600.0, land.r));
  float wet = smoothstep(0.42, 0.58, land.g);
  shade = mix(shade, 1.0, wet);
  return mix(c * shade, vec3(0.078, 0.112, 0.160), wet);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uHeight - gl_FragCoord.y);
  vec2 uv = (px - uMap.xy) / uMap.zw;
  float shade;
  vec3 c = ground(clamp(uv, 0.0, 1.0), shade);
  vec2 n = vec2(textureSize(uField, 0));
  vec4 fill = vec4(0.0);
  float line = 0.0;
  if (uMode == 1) {
    vec2 v = between(uv);
    float t = v.x;
    fill = fillAt(t);
    float soften = max(fwidth(v.y), 1e-4);
    fill.a *= smoothstep(0.5 - soften, 0.5 + soften, v.y);
    // Steepness in scale positions per pixel.
    float steep = max(length(vec2(dFdx(t), dFdy(t))), 1e-7);
    vec2 edge = texelFetch(uEdges, ivec2(int(clamp(t, 0.0, 1.0) * (STEPS - 1.0) + 0.5), 0), 0).rg;
    float away = min(abs(t - edge.r), abs(edge.g - t)) / steep;
    // Where steps crowd, lines would only darken the map; where it is level they would smear.
    float room = smoothstep(3.0, 9.0, (edge.g - edge.r) / steep);
    float firm = smoothstep(0.0006, 0.003, steep * uMap.z / n.x);
    line = (1.0 - smoothstep(0.35, 1.15, away)) * room * firm * uLines;
  } else if (uMode == 2) {
    vec2 v = texelFetch(uField, clamp(ivec2(uv * n), ivec2(0), ivec2(n) - 1), 0).rg;
    if (v.y > 0.5) fill = fillAt(v.x);
  } else if (uMode > 2) {
    vec2 s = uv * n - 0.5, f = fract(s);
    ivec2 b = ivec2(floor(s));
    vec4 wx = weights(f.x), wy = weights(f.y);
    float value[16], weight[16];
    vec2 way = vec2(0.0);
    float present = 0.0;
    for (int i = 0; i < 16; i++) {
      vec2 v = texelFetch(uField, clamp(b + ivec2(i & 3, i >> 2) - 1, ivec2(0), ivec2(n) - 1), 0).rg;
      value[i] = v.y > 0.5 ? v.x : -1.0;
      weight[i] = wx[i & 3] * wy[i >> 2];
      present += weight[i] * v.y;
      way += weight[i] * v.y * vec2(cos(v.x * 6.2831853), sin(v.x * 6.2831853));
    }
    if (uMode == 4) {
      fill = fillAt(fract(atan(way.y, way.x) / 6.2831853 + 1.0));
      float soften = max(fwidth(present), 1e-4);
      fill.a *= smoothstep(0.5 - soften, 0.5 + soften, present);
    } else {
      // The kind with the most weight here, so kinds meet in smooth lines and never mix.
      float best = -1.0, first = 0.0, second = 0.0;
      for (int i = 0; i < 16; i++) {
        float sum = 0.0;
        bool seen = false;
        for (int j = 0; j < 16; j++) {
          if (abs(value[j] - value[i]) > 0.004) continue;
          if (j < i) seen = true;
          sum += weight[j];
        }
        if (seen) continue;
        if (sum > first) { second = first; first = sum; best = value[i]; }
        else if (sum > second) second = sum;
      }
      if (best >= 0.0) fill = fillAt(best);
      float lead = first - second;
      line = (1.0 - smoothstep(0.4, 1.3, lead / max(fwidth(lead), 1e-4))) * uLines;
    }
  }
  vec3 over = fill.rgb * mix(1.0, shade, 0.5);
  over = mix(over, over * 0.45, line);
  c = mix(c, over, fill.a);
  outColour = vec4(min(c, 1.0), 1.0);
}`;
