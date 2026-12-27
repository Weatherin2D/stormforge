/**
 * Painted hills, water and plants in the land pass. The heights come from
 * LandMap; everything here is a no-op while no land is painted (uLandK.x = 0).
 */

/** Where a ray meets the ground, and what is there. Lengths in metres. */
export const LAND_GLSL = /* glsl */ `
/** R height (m), G plants, B soil moisture, A water. North edge at v = 0. */
uniform sampler2D uLand;
/** x: 1 when land is painted; y: highest ground, m; z: how far hills run past the map edge, m; w: texel, m. */
uniform vec4 uLandK;
/** Most steps along a ray. */
uniform int uLandN;

vec4 landAt(vec2 xz) {
  vec2 size = uBoxMax.xz - uBoxMin.xz;
  vec2 uv = (xz - uBoxMin.xz) / size;
  vec2 c = clamp(uv, 0.0, 1.0);
  vec4 l = textureLod(uLand, c, 0.0);
  // Hills run out past the edge of the map; sea and plants just carry on.
  l.r *= 1.0 - smoothstep(0.0, uLandK.z, length((uv - c) * size));
  return l;
}

/** Distance to the ground along a ray, 1e9 when it never gets there. */
float landHit(vec3 ro, vec3 rd) {
  float g = uBoxMin.y;
  float plane = rd.y < -1e-4 ? (g - ro.y) / rd.y : 1e9;
  float top = g + uLandK.y;
  if (uLandK.x < 0.5 || uLandK.y < 1.0 || (ro.y > top && rd.y >= 0.0)) return plane;
  // Only the part of the ray that is over the hills and below the highest one.
  vec2 inv = 1.0 / (rd.xz + vec2(1e-6));
  vec2 a = (uBoxMin.xz - uLandK.z - ro.xz) * inv;
  vec2 b = (uBoxMax.xz + uLandK.z - ro.xz) * inv;
  vec2 lo = min(a, b);
  vec2 hi = max(a, b);
  float t = max(max(lo.x, lo.y), 0.0);
  float te = min(min(hi.x, hi.y), plane);
  if (ro.y > top) t = max(t, (top - ro.y) / rd.y);
  if (rd.y > 1e-5) te = min(te, (top - ro.y) / rd.y);
  if (te <= t) return plane;
  float prev = t;
  float hit = -1.0;
  for (int i = 0; i < uLandN; i++) {
    // The last look is right at the end, where low ground still rises over the plain.
    bool last = t >= te;
    t = min(t, te);
    vec3 p = ro + rd * t;
    float gap = p.y - g - landAt(p.xz).r;
    if (gap < 0.0) {
      hit = t;
      break;
    }
    if (last) break;
    prev = t;
    // Short steps near the ground, long ones through open air. The map is smooth between texels, so a
    // quarter of one is short enough; anything shorter would run out of steps before a far mountain.
    t += max(gap * 0.6, 0.25 * uLandK.w + 0.022 * t);
  }
  if (hit < 0.0) return plane;
  for (int k = 0; k < uN6 + uN2; k++) {
    float m = 0.5 * (prev + hit);
    vec3 p = ro + rd * m;
    if (p.y - g < landAt(p.xz).r) hit = m;
    else prev = m;
  }
  // The ground is a straight line over what is left, so this lands on it exactly.
  vec3 pa = ro + rd * prev;
  vec3 pb = ro + rd * hit;
  float above = max(pa.y - g - landAt(pa.xz).r, 0.0);
  float below = max(landAt(pb.xz).r - pb.y + g, 0.0);
  return mix(prev, hit, above / max(above + below, 1e-5));
}
`;

/** Shape, shadow and colour of the painted ground. Needs nz() and the light helpers. */
export const LAND_SHADE_GLSL = /* glsl */ `
/** Slope of the ground, with fine relief that fades before it could shimmer. foot: size of a pixel there, m. */
vec3 landNormal(vec2 p, float foot, float water) {
  if (uLandK.y < 1.0) return vec3(0.0, 1.0, 0.0);
  float e = max(uLandK.w * 0.6, foot);
  float x = landAt(p + vec2(e, 0.0)).r - landAt(p - vec2(e, 0.0)).r;
  float z = landAt(p + vec2(0.0, e)).r - landAt(p - vec2(0.0, e)).r;
  vec2 d = vec2(x, z) / (2.0 * e);
  float steep = smoothstep(0.08, 0.5, length(d)) * (1.0 - water);
  if (steep > 0.01) {
    // Gullies and ledges too small for the map.
    float k1 = 1.0 - smoothstep(20.0, 70.0, foot);
    float k2 = 1.0 - smoothstep(5.0, 18.0, foot);
    float n0 = nz(vec3(p * 0.012, 71.0)) * k1 + 0.35 * nz(vec3(p * 0.05, 72.0)) * k2;
    float nx = nz(vec3((p + vec2(9.0, 0.0)) * 0.012, 71.0)) * k1 + 0.35 * nz(vec3((p + vec2(9.0, 0.0)) * 0.05, 72.0)) * k2;
    float nzz = nz(vec3((p + vec2(0.0, 9.0)) * 0.012, 71.0)) * k1 + 0.35 * nz(vec3((p + vec2(0.0, 9.0)) * 0.05, 72.0)) * k2;
    d += vec2(nx - n0, nzz - n0) * steep * 3.2;
  }
  return normalize(vec3(-d.x, 1.0, -d.y));
}

/** 1 in sunlight, 0 in the shadow of a hill. */
float landSun(vec3 p) {
  if (uLandK.y < 1.0 || uSun.y < 0.005) return 1.0;
  float g = uBoxMin.y;
  float lit = 1.0;
  float t = uLandK.w * 0.7;
  float far = (g + uLandK.y - p.y) / uSun.y;
  int n = uN6 * 4;
  for (int i = 0; i < n; i++) {
    if (t > far || lit < 0.02) break;
    vec3 q = p + uSun * t;
    float gap = q.y - g - landAt(q.xz).r;
    lit = min(lit, 0.5 + 9.0 * gap / t);
    t += max(gap * 0.7, 0.35 * uLandK.w + 0.06 * t);
  }
  return smoothstep(0.0, 1.0, clamp(lit, 0.0, 1.0));
}

/** Ground colour from what is painted here. alb comes in as plain farmland. */
vec3 landColour(vec3 alb, float grit, vec3 gp, vec4 l, vec3 n, float foot, out float snow) {
  vec2 p = gp.xz;
  float h = gp.y - uBoxMin.y;
  float steep = 1.0 - n.y;
  float broad = nz(vec3(p * 0.0016, 81.0));
  float mid = mix(nz(vec3(p * 0.014, 82.0)), 0.5, smoothstep(25.0, 80.0, foot));
  float fine = mix(nz(vec3(p * 0.11, 83.0)), 0.5, smoothstep(3.0, 10.0, foot));
  // Nobody ploughs a hillside: fields give way to open grass.
  vec3 grass = mix(vec3(0.155, 0.150, 0.068), vec3(0.088, 0.125, 0.045), clamp(l.b * 1.1 + (broad - 0.5) * 0.7 + 0.1, 0.0, 1.0));
  grass *= (0.72 + 0.34 * mid + 0.22 * fine) * grit;
  float wild = max(smoothstep(0.012, 0.05, steep), smoothstep(120.0, 420.0, h));
  alb = mix(alb, grass, wild);
  // Wet soil is darker and greener.
  alb *= mix(vec3(1.0), vec3(0.70, 0.86, 0.72), l.b * 0.8);
  // High ground turns brown and stony, steep ground is bare rock.
  alb = mix(alb, vec3(0.165, 0.140, 0.098) * (0.7 + 0.6 * mid), smoothstep(1300.0, 2300.0, h + (broad - 0.5) * 700.0) * 0.85);
  vec3 rock = mix(vec3(0.105, 0.097, 0.090), vec3(0.205, 0.190, 0.172), mid) * (0.75 + 0.5 * fine) * grit;
  float bare = smoothstep(0.10, 0.24, steep + (mid - 0.5) * 0.09 + smoothstep(1500.0, 3000.0, h) * 0.05);
  alb = mix(alb, rock, bare);
  // Plants: grass and scrub first, then clumps of trees that close up into forest.
  float trees = smoothstep(1.02 - l.g * 1.05, 1.22 - l.g * 1.05, mid * 0.55 + broad * 0.3 + fine * 0.35) * smoothstep(0.05, 0.25, l.g);
  trees *= 1.0 - smoothstep(0.24, 0.36, steep);
  float crown = mix(nz(vec3(p * 0.16, 84.0)), 0.5, smoothstep(3.0, 9.0, foot));
  vec3 leaf = mix(vec3(0.014, 0.027, 0.013), vec3(0.052, 0.074, 0.030), crown * (0.55 + 0.45 * mid)) * (0.8 + 0.4 * broad) * grit;
  // Under the trees it is grass and litter, not a flat dark sheet.
  leaf = mix(leaf + 0.35 * grass, leaf, smoothstep(0.05, 0.6, foot));
  alb = mix(alb, mix(alb, vec3(0.085, 0.115, 0.042) * grit, 0.6), smoothstep(0.02, 0.5, l.g) * (1.0 - bare));
  alb = mix(alb, leaf, trees);
  // Sand along flat shores.
  float beach = smoothstep(0.10, 0.34, l.a + (mid - 0.5) * 0.14) * (1.0 - smoothstep(0.05, 0.14, steep));
  alb = mix(alb, vec3(0.32, 0.275, 0.195) * (0.86 + 0.28 * fine), beach);
  // Snow lies above the freezing level, and slides off the steepest faces.
  float hu = h / max(uUnit, 1.0);
  snow = smoothstep(uFreeze + 0.15, uFreeze + 0.75, hu + (mid - 0.5) * 0.6 + (broad - 0.5) * 0.4)
    * smoothstep(250.0, 700.0, h) * (1.0 - smoothstep(0.20, 0.36, steep + (fine - 0.5) * 0.08));
  alb = mix(alb, mix(vec3(0.60, 0.635, 0.70), leaf * 2.0 + 0.08, trees * 0.5), snow);
  return alb;
}

/** Slope of the waves at p for a wind-ruffled lake or sea; long swell far off, ripples close by. */
vec2 waveSlope(vec2 p, float foot) {
  vec2 s = vec2(0.0);
  float a = 0.055;
  float f = 0.045;
  for (int i = 0; i < uN4; i++) {
    float k = a * (1.0 - smoothstep(0.12, 0.45, foot * f));
    if (k > 0.0) {
      vec3 q = vec3(p * f + vec2(uTime * 0.35, uTime * 0.21) * float(i + 1) * 0.5, 91.0 + float(i));
      s += k * vec2(nz(q) - 0.5, nz(q + vec3(31.7, 11.3, 0.0)) - 0.5);
    }
    a *= 0.95;
    f *= 3.1;
    p = mat2(0.8, 0.6, -0.6, 0.8) * p;
  }
  return s;
}
`;
