/**
 * Funnels and debris. A tornado is far narrower than one step of
 * the cloud march, so it is marched in a pass of its own with fine steps. The
 * cloud march then lays that picture in at the tornado's distance, so rain and
 * cloud in front hide it. The lowered cloud it hangs from is part of the
 * simulated cloud.
 *
 * Both parts use the noise, light volume and colours of shaftShader.ts. Lengths
 * are storm units in the frame of toLocal().
 */

/** Most tornadoes drawn at once. */
export const TORNADO_SLOTS = 3;
/** Points of the damage paths the ground shader gets. */
export const PATH_SLOTS = 40;

/** For the ground and the grass on it: the wind of the tornadoes that went over. */
export const DAMAGE_PATH_GLSL = /* glsl */ `
/** Damage paths: x, z, core radius (storm units), wind (m/s). Radius below 0 starts a new path, wind below 0 turned clockwise. */
uniform vec4 uPath[${PATH_SLOTS}];
/** Distance along the path, storm units. */
uniform float uPathS[${PATH_SLOTS}];
uniform int uPathN;

/** Strongest tornado wind a point (storm units) has had, m/s; then its place along and across the path, in core radii, and that radius. */
vec4 damageAt(vec2 p) {
  vec4 best = vec4(0.0, 0.0, 0.0, 1.0);
  float top = 0.0;
  for (int i = 1; i < ${PATH_SLOTS}; i++) {
    if (i >= uPathN) break;
    vec4 b = uPath[i];
    if (b.z < 0.0) continue;
    vec4 a = uPath[i - 1];
    vec2 ab = b.xy - a.xy;
    float h = clamp(dot(p - a.xy, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    float core = max(mix(abs(a.z), b.z, h), 0.004);
    vec2 off = p - a.xy - ab * h;
    float d = length(off) / core;
    if (d > 6.0) continue;
    float w = abs(mix(a.w, b.w, h));
    w *= d < 1.0 ? 1.0 : 2.0 * d / (1.0 + d * d);
    // Inside the core all have the same wind, and the nearest stretch counts.
    float rank = w * (1.0 - 0.05 * min(d, 1.0));
    if (rank <= top) continue;
    top = rank;
    best = vec4(w, mix(uPathS[i - 1], uPathS[i], h) / core, d * sign(ab.x * off.y - ab.y * off.x) * sign(b.w), core);
  }
  return best;
}
`;

/** What both the cloud march and the tornado pass need to know. */
export const TORNADO_UNIFORMS_GLSL = /* glsl */ `
uniform int uTorN;
/** Ground x, ground z, core radius, wind (m/s). */
uniform vec4 uTorA[${TORNADO_SLOTS}];
/** Top x, top z, cloud base height, spin (+1 anticlockwise from above). */
uniform vec4 uTorB[${TORNADO_SLOTS}];
/** Dust 0..1, share of its density (0 without cloud above), rope 0..1, seed. */
uniform vec4 uTorC[${TORNADO_SLOTS}];
/** Height of the land it stands on over the bottom of the model, storm units. Heights in uTorB count from there. */
uniform float uTorG[${TORNADO_SLOTS}];
/** How far the cloud pattern has turned, radians. */
uniform float uTorTurn[${TORNADO_SLOTS}];

/** Turn a horizontal offset so that a pattern sampled with it spins by the given angle. */
vec2 torSpin(vec2 q, float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return vec2(c * q.x - s * q.y, s * q.x + c * q.y);
}

`;

/** For the tornado pass: funnels and dust. Writes light and see-through share, then distance (m). */
export const TORNADO_GLSL = /* glsl */ `
/** Centre line at a share s of the height to the cloud base. */
vec2 torAxis(int i, float s) {
  vec4 c = uTorC[i];
  // A leaning tornado curves: nearly upright at the ground, bending over higher up.
  vec2 p = mix(uTorA[i].xy, uTorB[i].xy, s * s * (1.6 - 0.6 * s));
  vec2 bend = vec2(sin(s * 5.0 + c.w + uTime * 0.21), cos(s * 4.1 + c.w * 1.7 - uTime * 0.17));
  return p + bend * s * (1.0 - 0.6 * s) * uTorB[i].z * mix(0.03, 0.20, c.z);
}

/**
 * Radius of the condensation funnel at height y. Air spiralling in cools as its
 * pressure falls, and turns to cloud where that makes up for the height it still
 * has to rise to the cloud base. That alone gives the shape: wide at the base,
 * narrow below, reaching the ground only when the wind is strong.
 */
float torRadius(int i, float y) {
  vec4 a = uTorA[i];
  float x = max(uTorB[i].z - y, 0.0) * uUnit * 9.81 / max(4.2 * a.w * a.w, 1.0);
  float r = x < 0.5 ? sqrt(0.5 / max(x, 0.025)) : sqrt(max(2.0 * (1.0 - x), 0.0));
  return a.z * r;
}

/** Cloud (x) and dust (y) of tornado i, as extinction per storm unit. */
vec2 torDens(int i, vec3 p, vec2 q, float lod) {
  // On a slope part of it reaches below its middle.
  p.y = max(p.y, 0.0);
  vec4 a = uTorA[i];
  vec4 c = uTorC[i];
  float r = length(q);
  float rad = torRadius(i, p.y);
  float core = max(a.z, 0.01);
  float top = (0.10 + 0.34 * c.x) * min(uTorB[i].z, 1.4);
  float h = p.y / top;
  float bowl = core * (1.4 + 1.6 * c.x + 2.2 * h * c.x);
  bool dusty = c.x > 0.01 && h < 1.4 && r < bowl * 1.5;
  if (r > max(rad * 1.3, core * c.x * 1.5) && !dusty) return vec2(0.0);

  // The pattern winds up the funnel like a screw thread.
  vec2 s = torSpin(q, uTorB[i].w * (uTorTurn[i] - p.y / core * 0.35)) / core;
  vec3 n = textureLod(uDet, vec3(s.x * 0.16, p.y * 0.9 - uTime * 0.03, s.y * 0.16) + c.w, lod).gba;
  float rough = dot(n, vec3(0.6, 0.3, 0.1));
  vec2 res = vec2(0.0);
  if (rad > 0.0) {
    float edge = rad * (0.70 + 0.60 * rough);
    float soft = max(rad * 0.20, 0.004);
    // The tip thins out where it ends above the ground.
    res.x = (1.0 - smoothstep(edge - soft, edge + soft * 0.4, r)) * smoothstep(0.0, core * 0.7, rad)
      * min(4.5 / max(rad, 0.03), 110.0);
  }
  // Fine dust drawn up the core joins a short funnel to the ground.
  res.y = 9.0 * c.x * (1.0 - smoothstep(0.5, 1.1, r / core * (1.25 - 0.5 * rough))) * exp(-1.2 * p.y / uTorB[i].z);
  if (dusty) {
    float d = (1.0 - smoothstep(bowl * (0.45 + 0.5 * rough), bowl * (0.9 + 0.5 * rough), r))
      * (1.0 - smoothstep(0.2, 1.0, h + 0.7 * (0.5 - rough)));
    res.y += d * c.x * min(2.6 / max(bowl, 0.03), 40.0) * (0.3 + 1.3 * rough);
  }
  // Inside the cloud it blends in instead of ending in a flat lid.
  res.x *= c.y * (1.0 - smoothstep(0.84, 1.0, p.y / uTorB[i].z));
  return res;
}

/** Entry and exit of a ray through an upright cylinder between two heights; y < x when it misses. */
vec2 torHit(vec3 ro, vec3 rd, vec2 c, float R, float y0, float y1) {
  vec2 o = ro.xz - c;
  float A = max(dot(rd.xz, rd.xz), 1e-7);
  float B = dot(o, rd.xz);
  float D = B * B - A * (dot(o, o) - R * R);
  if (D <= 0.0) return vec2(1.0, 0.0);
  D = sqrt(D);
  vec2 t = vec2(-B - D, -B + D) / A;
  float iy = 1.0 / (abs(rd.y) < 1e-5 ? 1e-5 : rd.y);
  float a = (y0 - ro.y) * iy;
  float b = (y1 - ro.y) * iy;
  return vec2(max(max(t.x, min(a, b)), 0.0), min(t.y, max(a, b)));
}

/** Tornado i along a ray: its light, how much passes through it (a), and its distance in metres. */
vec4 torMarch(int i, vec3 roW, vec3 rd, float te, float jit, vec3 amb, vec3 S, out float dist) {
  dist = 1e9;
  vec3 ro = toLocal(roW);
  float ground = uTorG[i];
  ro.y -= ground;
  vec4 a = uTorA[i];
  vec4 b = uTorB[i];
  vec4 c = uTorC[i];
  float R = 0.5 * length(a.xy - b.xy) + a.z * 6.5 + b.z * mix(0.03, 0.15, c.z);
  vec2 h = torHit(ro, rd, 0.5 * (a.xy + b.xy), R, ground > 0.0 ? -min(ground, 0.5 * R) : 0.0, b.z + 0.1);
  h.y = min(h.y, te / uUnit);
  if (h.y <= h.x || a.w < 8.0) return vec4(0.0, 0.0, 0.0, 1.0);
  float lod = max(sampleLod(h.x * uUnit, uUnit) + log2(0.16 / max(a.z, 0.01)), 0.0);
  // The step count comes from a uniform so the compiler does not unroll the loop.
  int steps = 28 + min(uSteps, 44);
  float dt = (h.y - h.x) / float(steps);
  float t = h.x + dt * jit;
  float cs = dot(rd, uSun);
  float fwd = 0.07 + 0.35 * hg(cs, 0.35);
  vec3 span = span3();
  vec3 mid = vec3(b.x, b.z * 0.5 + ground, b.y);
  vec3 fl = flashLightAt(mid * uUnit + vec3(0.0, uBoxMin.y, 0.0), 0.5);
  vec3 col = vec3(0.0);
  float T = 1.0;
  float wd = 0.0;
  float ws = 0.0;
  for (int k = 0; k < 96; k++) {
    if (k >= steps || T < 0.01) break;
    vec3 p = ro + rd * t;
    vec2 q = p.xz - torAxis(i, clamp(p.y / b.z, 0.0, 1.0));
    vec2 e = torDens(i, p, q, lod);
    float ext = e.x + e.y;
    if (ext > 0.01) {
      vec3 w = (p + vec3(0.0, ground, 0.0)) * uUnit;
      vec3 lv = lightVol(clamp((w - vec3(uBoxMin.x, 0.0, uBoxMin.z)) / span, 0.0, 1.0));
      // Under a storm most of the light comes in sideways from the bright horizon.
      float open = 0.35 + 0.65 * exp(-lv.z * SC * uDens * 0.5);
      // Darker on the side turned away from the light.
      float shade = 0.5 - 0.5 * dot(normalize(q + 1e-4), normalize(uSun.xz + 1e-4));
      vec3 L = amb * open * 1.25 * mix(1.0, 0.5, shade) + S * exp(-lv.x * 0.8) * fwd * mix(1.0, 0.3, shade);
      vec3 alb = (vec3(0.90, 0.94, 1.0) * e.x + vec3(0.46, 0.34, 0.23) * e.y) / ext;
      float al = 1.0 - exp(-ext * dt);
      col += T * al * alb * (L + fl * 0.5);
      wd += T * al * t;
      ws += T * al;
      T *= 1.0 - al;
    }
    t += dt;
  }
  if (ws > 1e-3) dist = wd / ws * uUnit;
  return vec4(col, T);
}

uniform sampler2D uHazeSky;

void main() {
  vec2 uv = ((gl_FragCoord.xy + uJit) * 2.0 - uRes) / uRes.y;
  vec3 rd = normalize(uB * vec3(uv * uTanHalfFov, 1.0) + 1e-5);
  vec3 ro = uCam;
  // Distance to the ground, hills included, from the land pass.
  float te = abs(texelFetch(uHazeSky, ivec2(gl_FragCoord.xy), 0).a);
  te = te < 2.9e4 ? te * uUnit : 1e9;
  float ign = fract(52.9829189 * fract(dot(wholePixel() + floor(uDither * 997.0) * vec2(5.588238, 2.137), vec2(0.06711056, 0.00583715))));
  vec3 amb = ambC();
  amb = mix(amb, dot(amb, vec3(0.25, 0.6, 0.15)) * vec3(0.94, 1.0, 1.09), 0.8);
  vec3 S = sunC();
  vec4 sum = vec4(0.0, 0.0, 0.0, 1.0);
  float near = 1e9;
  for (int k = 0; k < uTorN; k++) {
    float d;
    vec4 c = torMarch(k, ro, rd, te, ign, amb, S, d);
    // Whichever is nearer covers the other.
    sum = d < near ? vec4(c.rgb + c.a * sum.rgb, c.a * sum.a) : vec4(sum.rgb + sum.a * c.rgb, c.a * sum.a);
    near = min(near, d);
  }
  o = sum;
  oB = vec4(near, 0.0, 0.0, 1.0);
}
`;
