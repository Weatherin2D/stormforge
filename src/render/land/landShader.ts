/**
 * Painted hills, water and plants in the land pass. The heights come from
 * LandMap; everything here is a no-op while no land is painted (uLandK.x = 0).
 */

/** Where a ray meets the ground, and what is there. Lengths in metres. */
export const LAND_GLSL = /* glsl */ `
/**
 * Layer 0: R height (m), G plants, B soil moisture, A water. Layer 1: R distance to the shore (m, above
 * 0 in water), G how green the ground is, B share under trees. North edge at v = 0.
 */
uniform sampler2DArray uLand;
/** x: 1 when land is painted; y: highest ground, m; z: how far hills run past the map edge, m; w: texel, m. */
uniform vec4 uLandK;
/** Most steps along a ray. */
uniform int uLandN;
/** Repeating noise, four layers with evenly spread values. The plants read the same sheet. */
uniform sampler2D uGrain;
/** x: air temperature at the lowest ground, deg C; y: how far single trees are drawn, m; z: 1 while time runs. */
uniform vec4 uClim;
/** xy: wind at the viewer east and south, m/s; zw: how far it has carried the gusts, m. */
uniform vec4 uWind;

/** Noise with one repeat every size metres, no finer than the pixel. */
vec4 grm(vec2 p, float size, float foot) {
  // Far off a whole repeat fits into a pixel, and all that is left of it is its mean.
  if (foot >= size) return vec4(0.5);
  return textureLod(uGrain, p / size, max(log2(max(foot, 1e-3) * 256.0 / size), 0.0));
}

vec4 landAt(vec2 xz) {
  vec2 size = uBoxMax.xz - uBoxMin.xz;
  vec2 uv = (xz - uBoxMin.xz) / size;
  vec2 c = clamp(uv, 0.0, 1.0);
  vec4 l = textureLod(uLand, vec3(c, 0.0), 0.0);
  // Hills run out past the edge of the map; sea and plants just carry on.
  l.r *= 1.0 - smoothstep(0.0, uLandK.z, length((uv - c) * size));
  return l;
}

vec4 landBAt(vec2 xz) {
  return textureLod(uLand, vec3(clamp((xz - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz), 0.0, 1.0), 1.0), 0.0);
}

/** Distance to the shore, m, above 0 in water. The line itself wanders a little, as LandMap.shoreAt does. */
float shoreAt(vec2 xz, float foot) {
  float d = landBAt(xz).r;
  if (abs(d) > 400.0) return d;
  return d + (grm(xz, 640.0, foot).r - 0.5) * 60.0 + (grm(xz, 90.0, foot).g - 0.5) * 7.0;
}

/** 1 under trees, 0 in the open. Same rule as treesHere() for the plants. */
float woodAt(vec2 p, float share, float foot) {
  if (share < 0.01) return 0.0;
  float n = 0.55 * grm(p, 2300.0, foot).r + 0.45 * grm(p, 370.0, foot).g;
  return smoothstep(0.93 - share, 1.09 - share, n);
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
    // Near enough: what is left is far smaller than a pixel, or than the map can show.
    if (hit - prev < 0.0004 * hit) break;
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

/** What the ground and the plants on it agree on. */
export const GROWTH_GLSL = /* glsl */ `
/** Share of the light that finds its way through the leaves: shade with bright flecks. */
float canopyLight(vec2 p, float foot) {
  return 0.34 + 0.75 * smoothstep(0.62, 0.86, 0.5 * grm(p, 19.0, foot).g + 0.5 * grm(p, 7.0, foot).r);
}
/** Grass from straw to deep green; in the cold it turns to moss, sedge and rust-red heath. */
vec3 grassColour(float hot, float cold, float m, float g3, float mid) {
  vec3 straw = mix(vec3(0.235, 0.200, 0.098), vec3(0.290, 0.212, 0.090), hot);
  vec3 lush = mix(vec3(0.082, 0.132, 0.036), vec3(0.058, 0.122, 0.026), hot);
  vec3 grass = mix(straw, lush, smoothstep(0.20, 0.62, m));
  vec3 heath = mix(vec3(0.130, 0.118, 0.056), vec3(0.120, 0.064, 0.040), smoothstep(0.62, 0.85, g3));
  grass = mix(grass, mix(heath, vec3(0.085, 0.100, 0.040), smoothstep(0.4, 0.8, m)), cold * 0.9);
  // Patches of other growth, and darker hollows.
  return grass * mix(vec3(1.0), vec3(0.80, 0.90, 0.74), smoothstep(0.45, 0.85, g3)) * (0.78 + 0.44 * mid);
}
`;

/** Shape, shadow and colour of the painted ground. Needs the light helpers. */
export const LAND_SHADE_GLSL = /* glsl */ `
/** Slope of the ground, with fine relief that fades before it could shimmer. foot: size of a pixel there, m. */
vec3 landNormal(vec2 p, float foot, float water) {
  if (uLandK.y < 1.0) return vec3(0.0, 1.0, 0.0);
  float e = max(uLandK.w * 0.6, foot);
  float x = landAt(p + vec2(e, 0.0)).r - landAt(p - vec2(e, 0.0)).r;
  float z = landAt(p + vec2(0.0, e)).r - landAt(p - vec2(0.0, e)).r;
  vec2 d = vec2(x, z) / (2.0 * e);
  float steep = smoothstep(0.08, 0.5, length(d)) * (1.0 - water);
  if (steep > 0.01 && foot < 70.0) {
    // Gullies and ledges too small for the map.
    float k1 = 1.0 - smoothstep(20.0, 70.0, foot);
    float k2 = 1.0 - smoothstep(5.0, 18.0, foot);
    float a = 9.0;
    float n0 = k1 * grm(p, 330.0, foot).g + 0.35 * k2 * grm(p, 80.0, foot).b;
    float nx = k1 * grm(p + vec2(a, 0.0), 330.0, foot).g + 0.35 * k2 * grm(p + vec2(a, 0.0), 80.0, foot).b;
    float nzz = k1 * grm(p + vec2(0.0, a), 330.0, foot).g + 0.35 * k2 * grm(p + vec2(0.0, a), 80.0, foot).b;
    d += vec2(nx - n0, nzz - n0) * steep * 2.2;
  }
  return normalize(vec3(-d.x, 1.0, -d.y));
}

/** 1 in sunlight, 0 in the shadow of a hill. */
float landSun(vec3 p, float foot) {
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
    // Shadows far off are only a few pixels across, so longer steps will do.
    t += max(gap * 0.7, 0.35 * uLandK.w + 0.06 * t + 2.0 * foot);
  }
  return smoothstep(0.0, 1.0, clamp(lit, 0.0, 1.0));
}

/**
 * Ground colour from the climate: how warm it is here, how green (soil, plants and the air's own
 * damp), what is painted on it and how steep it lies. d: distance to the shore, m (below 0 on land);
 * wetTo: how far up the sand the waves reach.
 */
vec3 groundColour(vec3 gp, vec4 l, vec4 b, float d, float wetTo, vec3 n, float foot, float dist, out float snow) {
  vec2 p = gp.xz;
  float h = gp.y - uBoxMin.y;
  float steep = 1.0 - n.y;
  float g1 = grm(p, 5200.0, foot).r;
  float g2 = grm(p, 900.0, foot).g;
  float g3 = grm(p, 150.0, foot).b;
  float g4 = grm(p, 23.0, foot).a;
  float g5 = grm(p.yx, 2.9, foot).a;
  float mid = 0.5 * g2 + 0.5 * g3;
  float g6 = mix(grm(p, 0.75, foot).g, 0.5, smoothstep(0.02, 0.07, foot));
  float grit = (0.72 + 0.56 * g4) * (0.78 + 0.44 * g5) * (0.74 + 0.52 * g6);
  float warm = uClim.x - 0.0065 * h + (g2 - 0.5) * 2.0;
  float hot = smoothstep(17.0, 28.0, warm);
  float cold = 1.0 - smoothstep(1.0, 9.0, warm);
  float m = clamp(b.g + (g2 - 0.5) * 0.22 + (g3 - 0.5) * 0.12 - steep * 0.5, 0.0, 1.0);

  // Bare earth: brown loam, yellow to red sand where it is hot, grey stones where it is cold.
  vec3 soil = mix(vec3(0.175, 0.130, 0.085), mix(vec3(0.345, 0.245, 0.140), vec3(0.330, 0.165, 0.085), smoothstep(0.35, 0.8, g1)), hot);
  soil = mix(soil, vec3(0.150, 0.138, 0.120), cold);
  float sandy = hot * (1.0 - smoothstep(0.10, 0.30, m)) * (1.0 - smoothstep(0.03, 0.12, steep));
  if (sandy > 0.01) {
    // Wind ripples in the sand, with long low dunes behind them.
    float dune = sin(p.x * 0.021 + p.y * 0.012 + 9.0 * g2 + 4.0 * g3);
    soil *= 1.0 + 0.13 * dune * sandy;
    float rk = 1.0 - smoothstep(0.03, 0.14, foot);
    if (rk > 0.0) soil *= 1.0 + 0.16 * sandy * rk * sin(p.x * 26.0 + p.y * 15.0 + 22.0 * g4 + 7.0 * g5);
  }
  soil *= 0.8 + 0.4 * mid;

  vec3 grass = grassColour(hot, cold, m, g3, mid);
  float cover = smoothstep(0.02, 0.34, m + (g3 - 0.5) * 0.22 + (g4 - 0.5) * 0.24);
  vec3 alb = mix(soil, grass, cover) * grit;
  // Waterlogged ground is dark, with standing water between the tussocks.
  float bog = smoothstep(0.80, 1.0, m) * (1.0 - smoothstep(0.02, 0.06, steep));
  alb = mix(alb, alb * vec3(0.55, 0.62, 0.52), bog * smoothstep(0.35, 0.7, g4));

  // High ground turns stony, steep ground is bare rock; desert rock is red and banded.
  alb = mix(alb, mix(soil, vec3(0.165, 0.150, 0.128), 0.7) * (0.7 + 0.6 * mid) * grit, smoothstep(9.0, 1.0, warm) * smoothstep(900.0, 1900.0, h + (g2 - 0.5) * 600.0) * 0.85);
  vec3 rock = mix(vec3(0.108, 0.100, 0.093), vec3(0.205, 0.190, 0.172), g3);
  float arid = hot * (1.0 - smoothstep(0.15, 0.4, m));
  rock = mix(rock, mix(vec3(0.250, 0.125, 0.070), vec3(0.330, 0.205, 0.125), 0.5 + 0.5 * sin(h * 0.11 + 5.0 * g3)), arid);
  rock = mix(rock, rock * vec3(0.72, 0.86, 0.66), smoothstep(0.5, 0.9, m) * 0.7);
  float bare = smoothstep(0.10, 0.24, steep + (mid - 0.5) * 0.10 + smoothstep(1500.0, 3000.0, h) * 0.05);
  alb = mix(alb, rock * grit, bare);

  // Under trees: litter close by, where the trees themselves are drawn; closed crowns further off.
  float wood = woodAt(p, b.b, foot) * (1.0 - smoothstep(0.20, 0.34, steep));
  if (wood > 0.0) {
    vec3 leaf = mix(vec3(0.034, 0.056, 0.019), vec3(0.018, 0.033, 0.016), cold);
    leaf = mix(leaf, mix(vec3(0.070, 0.074, 0.030), vec3(0.024, 0.056, 0.014), smoothstep(0.3, 0.6, m)), hot);
    float crown = grm(p, 95.0, foot).a;
    leaf *= (0.6 + 1.4 * crown) * (0.8 + 0.4 * g2);
    vec3 litter = mix(vec3(0.088, 0.064, 0.036), grass, 0.35) * grit * canopyLight(p, foot);
    float gone = smoothstep(uClim.y * 0.62, uClim.y * 0.95, dist);
    alb = mix(alb, mix(litter, leaf, gone), wood * mix(0.8, 1.0, gone));
  }

  // Sand along flat shores, shingle in the cold; the waves keep its edge wet and dark.
  float wide = mix(10.0, 65.0, grm(p, 2900.0, foot).b) * (1.0 - smoothstep(0.03, 0.12, steep)) + wetTo;
  float beach = smoothstep(-wide - 6.0, -wide + 6.0, d + (g4 - 0.5) * 8.0) * (1.0 - bare);
  vec3 sand = mix(mix(vec3(0.315, 0.265, 0.185), vec3(0.390, 0.335, 0.245), hot), vec3(0.150, 0.145, 0.138) * (0.6 + 0.8 * g5), cold);
  sand *= (0.84 + 0.16 * g4 + 0.16 * g5) * (0.86 + 0.28 * g6) * (1.0 + 0.04 * sin(d * 0.9 + 6.0 * g3));
  sand *= mix(vec3(1.0), vec3(0.46, 0.45, 0.46), smoothstep(-wetTo * 1.25 - 1.5, -wetTo * 0.7, d));
  alb = mix(alb, sand, beach);

  // Snow lies above the freezing level, and slides off the steepest faces.
  float hu = h / max(uUnit, 1.0);
  snow = smoothstep(uFreeze + 0.15, uFreeze + 0.75, hu + (g3 - 0.5) * 0.6 + (g1 - 0.5) * 0.4)
    * smoothstep(250.0, 700.0, h) * (1.0 - smoothstep(0.20, 0.36, steep + (g4 - 0.5) * 0.08));
  alb = mix(alb, mix(vec3(0.60, 0.635, 0.70), vec3(0.14, 0.16, 0.14), wood * 0.5), snow);
  return alb;
}
`;
