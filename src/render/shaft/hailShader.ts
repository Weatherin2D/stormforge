import { HAIL_FULL_MM } from "../../sim/groundHail";

/** The stones repeat after this many metres. A power of two, so every grid below fits. */
export const HAIL_TILE = 64;

/**
 * Hail lying on the ground, drawn at its real size. Five grids each hold stones of
 * one size class (0.7 to 22 cm); the largest stone and the covered share from the
 * simulation say how full each one is. Stones too small for a pixel become a
 * white tint that hides the same share of the ground.
 */
export const HAIL_GLSL = /* glsl */ `
/** xy: how far the map has moved over the lying hail, in maps; zw: the viewer's place in the stone pattern, m. */
uniform vec4 uHailAt;

vec3 hailRand(vec2 cell, float n, float salt) {
  vec3 p = fract(vec3(mod(cell, n).xyx + salt) * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yzx + 33.33);
  return fract((p.xxy + p.yzz) * p.zyx);
}

/** q: place in the pattern, m; far: place on the map, m; px, foot: size of a pixel across the ray and on the ground, m. */
vec4 hailOnGround(vec2 q, vec2 far, vec3 rd, float px, float foot, float size, float cover) {
  // A few millimetres more than life, or pea hail would vanish between the pixels.
  float big = size * ${(HAIL_FULL_MM / 1000).toFixed(3)} + 0.005;
  // Many small stones, few of the largest.
  float sum = 1e-9;
  float s = 0.25;
  for (int o = 0; o < uN5; o++) {
    float d = 0.67 * s;
    sum += d * d * d * exp(-3.4 * d / big) * clamp((big / s - 0.45) / 0.45, 0.0, 1.0);
    s *= 0.5;
  }
  vec3 light = normalize(vec3(0.0, 0.7, 0.0) + uSun * step(0.0, uSun.y));
  vec2 ahead = rd.xz / max(length(rd.xz), 1e-3) * min(1.0, length(rd.xz) / max(-rd.y, 0.05)) * 0.45;
  vec3 stone = vec3(0.7);
  float solid = 0.0;
  float shade = 0.0;
  float nearest = 1e9;
  float blur = 0.0;
  s = 0.25;
  for (int o = 0; o < uN5; o++) {
    float d = 0.67 * s;
    float share = cover * d * d * d * exp(-3.4 * d / big) * clamp((big / s - 0.45) / 0.45, 0.0, 1.0) / sum;
    float seen = smoothstep(0.7, 1.8, d / px);
    blur += share * (1.0 - seen);
    if (seen > 0.0 && share > 0.0005) {
      vec2 g = q / s - ahead - 0.5;
      for (int k = 0; k < uN4; k++) {
        // Every row is pushed sideways by its own amount, or the stones would stand in ranks.
        float row = floor(g.y) + float(k >> 1);
        float push = fract(sin(mod(row, ${HAIL_TILE.toFixed(1)} / s) * 12.9898) * 437.585);
        vec2 c = vec2(floor(g.x - push) + float(k & 1), row);
        vec3 h = hailRand(c, ${HAIL_TILE.toFixed(1)} / s, float(o) * 17.0);
        // No jump out of the loop here: the Windows shader compiler then draws rims of stones that are not there.
        float on = seen * step(h.z, share * 2.8);
        float h2 = fract(h.z * 91.7 + h.x * 7.3);
        float D = min(s * (0.45 + 0.45 * h2 * h2), big);
        float R = 0.5 * D;
        vec2 at = (c + vec2(push + 0.5, 0.5) + (h.xy - 0.5) * (1.0 - D / s)) * s;
        vec3 oc = vec3(q.x - at.x, -0.8 * R, q.y - at.y);
        shade = max(shade, on * 0.55 * (1.0 - smoothstep(0.7 * R, 1.3 * R, length(oc.xz + light.xz * R * 0.3))));
        float b = dot(oc, rd);
        float miss = sqrt(max(dot(oc, oc) - b * b, 0.0));
        float a = on * (1.0 - smoothstep(R - 0.6 * px, R + 0.6 * px, miss));
        float t = -b - sqrt(max(R * R - miss * miss, 0.0));
        vec3 n = normalize(oc + rd * t);
        float face = clamp(-dot(n, rd), 0.0, 1.0);
        // Small stones are milky; big ones are knobbly, with clear ice round a white core.
        float large = smoothstep(0.02, 0.06, D);
        float knob = large * a > 0.0 ? nz(n * 3.2 + h * 40.0) - 0.5 : 0.0;
        vec3 ice = mix(vec3(0.68, 0.72, 0.76), mix(vec3(0.36, 0.45, 0.52), vec3(0.74, 0.77, 0.80), smoothstep(0.35, 0.85, face + 0.5 * knob)), large);
        ice *= (0.36 + 0.80 * max(dot(n, light), 0.0)) * (1.0 + 0.5 * knob);
        // A nearer stone covers what is there; one behind only fills what is left.
        float front = step(t, nearest);
        float all = a + solid * (1.0 - a);
        stone = mix(stone, ice, front > 0.5 ? a / max(all, 1e-4) : a * (1.0 - solid) / max(all, 1e-4));
        if (a > 0.5) nearest = min(nearest, t);
        solid = all;
      }
    }
    s *= 0.5;
  }
  // Where the ground is nearly hidden, crushed ice and slush fill the gaps.
  blur += 0.45 * smoothstep(0.5, 0.95, cover);
  float patchy = 0.6 + 0.8 * mix(nz(vec3(far * 0.03, 52.0)), nz(vec3(far * 0.5, 51.0)), 0.35 * (1.0 - smoothstep(0.1, 0.6, foot)));
  blur = clamp(blur * patchy, 0.0, 0.92);
  float bare = (1.0 - solid) * (1.0 - shade);
  float a = 1.0 - bare * (1.0 - blur);
  vec3 rgb = stone * solid + vec3(0.54, 0.58, 0.63) * bare * blur;
  return vec4(rgb / max(a, 1e-4), a);
}
`;
