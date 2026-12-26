/**
 * Fullscreen cloud & rain-shaft raymarcher, ported from
 * "Cloud & Rain Shaft Renderer11.html".
 *
 * Sim pack: R = liquid, G = cold/ice, B = rain, A = hail (unused here).
 * dens() remaps to HTML-style cloud + rain. World space is metres (Y-up);
 * uUnit converts metres → storm units so noise / extinction match the demo.
 * Night sky / ambient stay on the Stormforge dark-night floors.
 * Lightning trees are generated on the CPU and drawn from a 2D segment texture.
 * Volume updates keep uTexPrev / uVolumeMix; rain streaks advance with uFall.
 */

export const shaftVertexShader = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const shaftFragmentShader = /* glsl */ `
precision highp float;
precision highp sampler3D;
precision highp sampler2D;

uniform sampler3D uTex;
/** Previous packed volume; mixed with uTex via uVolumeMix for smooth updates. */
uniform sampler3D uTexPrev;
uniform float uVolumeMix;
uniform sampler3D uDet;
uniform sampler2D uBolt;
uniform vec2 uRes;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uMoon;
uniform mat3 uB;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
/** Metres per HTML storm-unit (≈ domain height / 14). */
uniform float uUnit;
uniform float uTime;
/** Height (in scene units) the rain has fallen so far; moves streaks at the real fall speed. */
uniform float uFall;
uniform float uDens;
uniform float uRain;
uniform float uExp;
uniform float uLtn;
uniform float uFieldGain;
uniform float uTanHalfFov;
uniform int uSteps;
/** Storm green hue (Renderer11 uGreen). */
uniform float uGreen;
/** Horizon haze amount. */
uniform float uHaze;
/** High-cloud / cirrus amount (Renderer11 uCirrus). */
uniform float uCirrus;
/** Sunrise ↔ sunset tint (Renderer11 uDawn). */
uniform float uDawn;
/** Per-slot flash intensity. */
uniform float uFI[4];
uniform float uBW[4];
uniform vec3 uBC[4];
uniform vec3 uFB[4];
/** 6 light samples × 4 slots (xyz + weight). */
uniform vec4 uLP[24];
uniform vec4 uBoltBox[4];
uniform int uNSeg[4];
uniform int uSegOff[4];

out vec4 o;

const float SC = 4.5;
const float SR = 2.4;
const float EARTH_R = 6371000.0;

float gLod = 0.0;
/** Micro-bump: fine detail thins toward the light. */
float gB = 0.0;
/** Erosion of the last cloud sample: 0 = puff core, 1 = crevice. */
float gE = 0.5;

float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float nz(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(
      mix(hash(i), hash(i + vec3(1, 0, 0)), f.x),
      mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x),
      f.y
    ),
    mix(
      mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x),
      mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x),
      f.y
    ),
    f.z
  );
}

float hg(float c, float g) {
  float k = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (pow(k, 1.5) * 12.566);
}

vec3 toLocal(vec3 p) {
  return vec3(p.x, p.y - uBoxMin.y, p.z) / max(uUnit, 1.0);
}

void dens(vec3 p, bool fine, out float c, out float r) {
  vec3 uv = (p - uBoxMin) / (uBoxMax - uBoxMin);
  c = 0.0;
  r = 0.0;
  gB = 0.0;
  if (any(lessThan(uv, vec3(0.0))) || any(greaterThan(uv, vec3(1.0)))) return;

  vec4 cur = textureLod(uTex, uv, 0.0);
  vec4 t = cur;
  if (abs(uVolumeMix - 1.0) > 0.001) {
    // Past 1 the motion between the two packs carries on (a late next pack).
    t = max(mix(textureLod(uTexPrev, uv, 0.0), cur, clamp(uVolumeMix, 0.0, 1.6)), 0.0);
  }
  float cloud = clamp(max(t.r, t.g) * uFieldGain, 0.0, 1.0);
  float rain = clamp(t.b * uFieldGain, 0.0, 1.0);

  vec3 pl = toLocal(p);
  vec3 w = vec3(uTime * 0.06, 0.0, uTime * 0.02);

  if (cloud > 0.004) {
    // Cirrus altitude: thin ice, fibres stretched along the wind.
    float ice = smoothstep(11.7, 12.1, pl.y);
    vec3 q = pl * mix(vec3(1.0), vec3(mix(0.5, 0.15, ice), 1.0, 1.0), smoothstep(8.0, 10.0, pl.y)) + w;
    vec4 d1 = textureLod(uDet, q * 0.31, max(gLod - 2.1, 0.0));
    q += (d1.rgb - 0.5) * 0.55;
    float e = 1.0 - (d1.g * 0.6 + d1.b * 0.28 + d1.a * 0.12);
    float dn = 0.75 + 0.6 * (d1.r - 0.5);
    if (fine) {
      vec4 d2 = textureLod(uDet, q * 1.35, gLod);
      vec4 d3 = textureLod(uDet, (q + uSun * 0.04) * 1.35, gLod);
      float e2 = 1.0 - (d2.g * 0.5 + d2.b * 0.3 + d2.a * 0.2);
      float e3 = 1.0 - (d3.g * 0.5 + d3.b * 0.3 + d3.a * 0.2);
      gB = e3 - e2;
      e = e * 0.5 + e2 * 0.5;
    }
    e *= 0.95;
    gE = e;
    c = clamp((cloud * dn - e * 0.62) / max(1.0 - e * 0.62, 1e-3), 0.0, 1.0);
    // Sharper, rounder puffs.
    c = mix(c, c * c * (3.0 - 2.0 * c), 0.8);
    c *= mix(1.0, 0.3 * uCirrus, ice);
  }
  if (rain > 0.004) {
    float mist = rain * uRain * 0.45 * exp(-pl.y * 1.5);
    // Near shafts keep curtains and falling streaks. Past a couple of pixels
    // those streaks alias, so the shaft falls back to its mean extinction.
    float rainDetail = fine ? 1.0 - smoothstep(0.55, 2.2, gLod) : 0.0;
    if (rainDetail > 0.04) {
      float rx = pl.x + 0.12 * pl.y;
      float cu = textureLod(uDet, vec3(rx * 0.2, (pl.y + uFall) * 0.012, pl.z * 0.2), max(gLod - 1.2, 0.0)).g;
      float st = textureLod(uDet, vec3(rx * 0.31, (pl.y + uFall) * 0.028, pl.z * 0.31), max(gLod - 0.6, 0.0)).a;
      float streak = (0.35 + 0.9 * smoothstep(0.28, 0.78, cu)) * (0.4 + 0.95 * st);
      r = rain * uRain * mix(0.72, streak, rainDetail) + mist;
    } else {
      r = rain * uRain * (fine ? 0.72 : 0.6) + mist;
    }
  }
}

float ltau(vec3 p) {
  float tau = 0.0;
  float t = 0.0;
  float U = max(uUnit, 1.0);
  for (int i = 0; i < 6; i++) {
    float s = 0.3 * pow(1.8, float(i)) * U;
    float c, r;
    dens(p + uSun * (t + 0.5 * s), false, c, r);
    tau += (c * SC * uDens + r * SR) * (s / U);
    t += s;
  }
  return tau;
}

/** Rain shafts are soft, so three longer shadow taps are enough. */
float ltauRain(vec3 p) {
  float tau = 0.0;
  float t = 0.0;
  float U = max(uUnit, 1.0);
  for (int i = 0; i < 3; i++) {
    float s = 0.55 * pow(2.15, float(i)) * U;
    float c, r;
    dens(p + uSun * (t + 0.5 * s), false, c, r);
    tau += (c * SC * uDens + r * SR) * (s / U);
    t += s;
  }
  return tau;
}

float sampleLod(float dist, float U) {
  // Pixel footprint grows with distance and field of view.
  return log2(max((max(dist, 0.2 * U) / U) * 2.0 * uTanHalfFov / uRes.y / 0.0154, 1.0));
}

float vis(float y) {
  float h = max(y - uBoxMin.y, 0.0);
  float d = sqrt(2.0 * h / EARTH_R);
  return smoothstep(-d - 0.03, -d + 0.02, uSun.y);
}

// Day / twilight colour keyed on sun elevation (Renderer11).
vec3 zenC(float e) {
  vec3 c = vec3(0.007, 0.011, 0.04);
  c = mix(c, vec3(0.02, 0.035, 0.12), smoothstep(-0.30, -0.15, e));
  c = mix(c, vec3(0.05, 0.08, 0.22), smoothstep(-0.15, -0.06, e));
  c = mix(c, vec3(0.06, 0.10, 0.26), smoothstep(-0.06, 0.0, e));
  c = mix(c, vec3(0.07, 0.14, 0.36), smoothstep(0.0, 0.12, e));
  return mix(c, vec3(0.045, 0.14, 0.40), smoothstep(0.12, 0.45, e));
}

vec3 horC(float e) {
  vec3 c = vec3(0.04, 0.045, 0.085);
  c = mix(c, vec3(0.10, 0.09, 0.17), smoothstep(-0.30, -0.15, e));
  c = mix(c, vec3(0.30, 0.17, 0.25), smoothstep(-0.15, -0.06, e));
  c = mix(c, vec3(0.90, 0.42, 0.22), smoothstep(-0.06, 0.0, e));
  c = mix(c, vec3(0.95, 0.68, 0.45), smoothstep(0.0, 0.12, e));
  c = mix(c, vec3(0.40, 0.52, 0.67), smoothstep(0.12, 0.5, e));
  return c * mix(vec3(1.0), vec3(1.0, 0.9, 1.04), uDawn * exp(-pow(e * 4.5, 2.0)));
}

vec3 sunTint(float e) {
  e = max(e, 0.0);
  vec3 c = mix(vec3(1.0, 0.27, 0.07), vec3(1.0, 0.55, 0.26), smoothstep(0.0, 0.07, e));
  c = mix(c, vec3(1.0, 0.80, 0.58), smoothstep(0.04, 0.18, e));
  c = mix(c, vec3(1.0, 0.96, 0.90), smoothstep(0.15, 0.45, e));
  return c * mix(vec3(1.0), vec3(1.0, 0.93, 0.97), uDawn * (1.0 - smoothstep(0.05, 0.3, e)));
}

float sunInt(float e) {
  e = max(e, 0.0);
  return 14.0 * mix(0.4, 1.0, smoothstep(0.0, 0.3, e));
}

vec3 sunCol(float e) {
  return sunTint(e) * sunInt(e);
}

vec3 sunC() {
  return sunCol(uSun.y);
}

vec3 ambC() {
  float e = uSun.y;
  float wH = mix(0.1, 0.5, smoothstep(0.0, 0.4, e));
  vec3 dayAmb = (zenC(e) * (1.0 - wH) + horC(e) * wH) * 0.85;
  // Night floor is near-black; twilight / day follow Renderer11 gradients.
  float day = pow(smoothstep(-0.02, 0.38, e), 2.4);
  float tw = exp(-pow(e * 4.5, 2.0));
  return mix(vec3(0.00025, 0.00035, 0.0007), dayAmb, day)
    + vec3(0.35, 0.14, 0.08) * tw * 0.02;
}

vec3 sky(vec3 rd) {
  float es = uSun.y;
  float day = pow(smoothstep(-0.02, 0.38, es), 2.4);
  float e = clamp(rd.y, 0.0, 1.0);
  // Day / twilight use Renderer11 zenith–horizon; night stays Stormforge-dark.
  vec3 zDay = zenC(es);
  vec3 hDay = horC(es);
  vec3 zNight = vec3(0.00015, 0.00022, 0.00055);
  vec3 hNight = vec3(0.0012, 0.0014, 0.0028);
  vec3 z = mix(zNight, zDay, day);
  vec3 h = mix(hNight, hDay, day);
  vec3 c = mix(h, z, pow(e, 0.34));
  float dSky = smoothstep(-0.2, 0.25, es);
  // Rayleigh/Mie: brighter toward the sun, darkest about 90 deg away.
  c *= mix(1.0, mix(0.84, 1.2, pow(clamp(dot(rd, uSun) * 0.5 + 0.5, 0.0, 1.0), 2.0)), dSky)
    * mix(1.0, mix(0.45, 0.8, pow(1.0 - e, 3.0)), smoothstep(0.1, 0.45, es));
  float tw = exp(-pow(es * 4.5, 2.0));
  vec2 a = normalize(rd.xz + 1e-4);
  vec2 sa = normalize(uSun.xz + 1e-4);
  float sd0 = dot(a, sa);
  c += vec3(1.0, 0.42, 0.16) * tw * pow(max(sd0, 0.0), 3.0) * exp(-e * 5.0) * 1.2;
  c += vec3(0.50, 0.32, 0.48) * tw * pow(max(-sd0, 0.0), 2.0) * exp(-e * 4.0) * 0.5;
  float s = max(dot(rd, uSun), 0.0);
  c += sunC() * (smoothstep(0.99985, 0.99995, s) * 0.15 + pow(s, 48.0) * 0.04 + pow(s, 5.0) * 0.004)
    * vis(uBoxMin.y);
  float mu = smoothstep(-0.02, 0.08, uMoon.y);
  float md = max(dot(rd, uMoon), 0.0);
  float nS = 1.0 - smoothstep(-0.2, 0.0, es);
  float d = smoothstep(-0.08, 0.28, es);
  // Moon disc kept dimmer than Renderer11 so nights stay dark.
  c += vec3(0.9, 0.94, 1.0) * (smoothstep(0.99988, 0.99993, md) * 0.55 + pow(md, 160.0) * 0.02)
    * mu * (1.0 - 0.85 * d);
  if (nS > 0.01 && rd.y > 0.01) {
    vec3 q = rd * 170.0;
    vec3 ci = floor(q);
    float hs = hash(ci);
    float sd = length(fract(q) - 0.5);
    c += vec3(0.85, 0.9, 1.0) * smoothstep(0.992, 1.0, hs) * (1.0 - smoothstep(0.0, 0.32, sd))
      * (0.65 + 0.35 * sin(uTime * 2.5 + hs * 60.0)) * nS * smoothstep(0.02, 0.25, rd.y)
      * (1.0 - 0.7 * mu * pow(md, 0.4));
    vec3 gn = normalize(vec3(0.35, 0.75, 0.55));
    float gb = exp(-pow(dot(rd, gn) * 4.2, 2.0));
    c += vec3(0.55, 0.6, 0.85) * gb * (0.35 + 0.65 * nz(rd * 7.0 + 3.0))
      * (0.5 + 0.5 * nz(rd * 21.0)) * 0.02 * nS * smoothstep(0.02, 0.3, rd.y)
      * (1.0 - 0.8 * mu);
  }
  return c;
}

float dseg(vec2 uv, vec2 a, vec2 b) {
  vec2 pa = uv - a;
  vec2 ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0));
}

vec2 boltG(vec2 uv, int slot) {
  vec4 box = uBoltBox[slot];
  if (uv.x < box.x || uv.y < box.y || uv.x > box.z || uv.y > box.w) return vec2(0.0);
  vec2 g = vec2(0.0);
  int n = uNSeg[slot];
  int off = uSegOff[slot];
  for (int i = 0; i < 100; i++) {
    if (i >= n) break;
    vec4 m = texelFetch(uBolt, ivec2(off + i, 1), 0);
    if (m.x < 0.02) continue;
    vec4 sg = texelFetch(uBolt, ivec2(off + i, 0), 0);
    float d = dseg(uv, sg.xy, sg.zw);
    float w = max(m.y * uBW[slot] * 0.0045, 0.9 * 2.0 / uRes.y);
    g.x = max(g.x, m.x * exp(-d * d / (w * w)));
    g.y = max(g.y, 0.55 * m.x * exp(-d * d / (w * w * 9.0)));
  }
  return g;
}

vec3 flashLightAt(vec3 p) {
  vec3 fl = vec3(0.0);
  float U = max(uUnit, 1.0);
  for (int s = 0; s < 4; s++) {
    float FI = uFI[s] * uLtn;
    if (FI < 0.01) continue;
    vec3 spec = mix(uBC[s], vec3(max(max(uBC[s].r, uBC[s].g), uBC[s].b)), 0.5);
    for (int k = 0; k < 6; k++) {
      vec4 lp = uLP[s * 6 + k];
      float dd = length(p - lp.xyz) / U;
      fl += spec * lp.w * FI * 6.5 / (1.0 + dd * dd * 0.5) * exp(-dd * SC * uDens * 0.08);
    }
  }
  return fl;
}

void main() {
  float U = max(uUnit, 1.0);
  float G = clamp(uGreen, 0.0, 1.0);
  vec2 uv = (gl_FragCoord.xy * 2.0 - uRes) / uRes.y;
  vec3 rd = normalize(uB * vec3(uv * uTanHalfFov, 1.0) + 1e-5);
  vec3 ro = uCam;

  vec3 inv = 1.0 / rd;
  vec3 t0 = (uBoxMin - ro) * inv;
  vec3 t1 = (uBoxMax - ro) * inv;
  vec3 mn = min(t0, t1);
  vec3 mx = max(t0, t1);
  float tn = max(max(mn.x, mn.y), max(mn.z, 0.0));
  float tf = min(min(mx.x, mx.y), mx.z);

  float groundY = uBoxMin.y;
  float tg = rd.y < -1e-4 ? (groundY - ro.y) / rd.y : 1e9;

  gLod = sampleLod(tn, U);

  float boltT[4];
  float boltDepth[4];
  for (int i = 0; i < 4; i++) {
    boltT[i] = 1.0;
    boltDepth[i] = 1e9;
    if (uFI[i] * uLtn < 0.08) continue;
    float td = dot(uFB[i] - ro, rd);
    if (td > 0.0) boltDepth[i] = td;
  }

  vec3 back;
  if (rd.y < -1e-4) {
    vec3 gp = ro + rd * tg;
    vec3 gpl = toLocal(gp);
    float n = nz(gpl * 0.8) * 0.6 + nz(gpl * 3.0) * 0.4;
    vec3 g = mix(vec3(0.09, 0.12, 0.06), vec3(0.2, 0.23, 0.11), n);
    gLod = sampleLod(tg, U);
    float sh = exp(-ltau(gp + vec3(0.0, 0.02 * U, 0.0)));
    g *= ambC() * 0.8 + sunC() * max(uSun.y, 0.0) * sh * vis(groundY) * 0.18;
    g += flashLightAt(gp + vec3(0.0, 0.35 * U, 0.0)) * 0.05;
    float fogK = 0.018 / U;
    back = mix(g, sky(normalize(vec3(rd.x, 0.02, rd.z))), 1.0 - exp(-tg * fogK));
  } else {
    // No always-on hills — clear sky only.
    back = sky(rd);
  }

  vec3 col = vec3(0.0);
  float T = 1.0;
  float te = min(tf, tg);
  float hw = 0.0;
  float ht = 0.0;
  float hy = 0.0;
  if (tf > tn && te > tn) {
    float dt = max((te - tn) / float(uSteps), 0.22 * U);
    float t = tn + dt * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    vec3 S = sunC();
    vec3 amb = ambC();
    float cs = dot(rd, uSun);
    float tauP = 0.0;
    float tuP = 0.0;
    float ph0 = mix(hg(cs, 0.86), hg(cs, -0.3), 0.22);
    float ph1 = mix(hg(cs, 0.4), hg(cs, -0.15), 0.25);
    float ph2 = mix(hg(cs, 0.2), hg(cs, -0.075), 0.25);
    float rph = hg(cs, 0.72) * 0.9 + 0.0239;

    for (int i = 0; i < 160; i++) {
      if (i >= uSteps || t > te) break;
      vec3 p = ro + rd * t;
      for (int k = 0; k < 4; k++) {
        if (t < boltDepth[k]) boltT[k] = T;
      }
      gLod = sampleLod(t, U);
      float c, r;
      dens(p, true, c, r);
      float cre = gE;
      float bmp = gB;
      float sc = c * SC * uDens / U;
      float sr = r * SR / U;
      float ext = sc + sr;
      if (ext > 0.002 / U) {
        bool rainStep = sr > sc * 1.5;
        bool rr = rainStep && (i % 3) != 0;
        float tau = tauP;
        if (!rr) tau = rainStep ? ltauRain(p) : ltau(p);
        tauP = tau;
        float v = vis(p.y);
        vec3 Lc = vec3(0.0);
        if (sc > 0.004 / U) {
          vec3 att = mix(vec3(1.0), vec3(1.35, 1.0, 1.12), G);
          vec3 e1 = exp(-tau * 1.3 * att);
          Lc = ph0 * e1 + 0.55 * ph1 * sqrt(e1) + 0.3 * ph2 * sqrt(sqrt(e1));
        }
        float tu = tuP;
        if (!rr) {
          float c1, r1, c2, r2;
          dens(p + vec3(0.0, 1.2 * U, 0.0), false, c1, r1);
          dens(p + vec3(0.0, 3.5 * U, 0.0), false, c2, r2);
          tu = c1 * 1.2 + c2 * 2.3;
        }
        tuP = tu;
        vec3 ambTint = mix(vec3(1.0), vec3(1.55, 1.0, 1.15), G);
        vec3 am = amb * (0.16 + 0.84 * exp(-tu * SC * uDens * 1.4 * ambTint));
        am += vec3(1.0, 0.5, 0.25) * exp(-pow(uSun.y * 4.5, 2.0)) * 0.2 * exp(-max(p.y - uBoxMin.y, 0.0) / U * 0.3);
        // Warm bounce from the ground onto cloud bases.
        am += vec3(0.30, 0.27, 0.19) * 0.06 * smoothstep(-0.1, 0.3, uSun.y)
          * exp(-max(p.y - uBoxMin.y, 0.0) / U * 0.45);
        float ee = uSun.y + sqrt(2.0 * max(p.y - uBoxMin.y, 0.0) / EARTH_R);
        vec3 Sv = (uSun.y > 0.46) ? S : sunCol(ee);
        float pd = mix(1.0, 1.0 - exp(-sc * U * 2.2), 0.65);
        // Puff cores catch light; crevices stay dark.
        vec3 Lcl = (Sv * Lc * v * pd + am * 1.5)
          * mix(vec3(1.0), vec3(0.88, 1.03, 0.86), G * smoothstep(0.4, 3.5, tau))
          * mix(1.15, 0.62, cre)
          * (1.0 + 0.7 * clamp(bmp, -0.35, 0.35))
          * mix(vec3(1.0), vec3(0.8, 0.92, 1.18), smoothstep(1.5, 6.0, tau));
        vec3 Lrn = (Sv * exp(-tau * 0.7) * rph * v + am * 0.9)
          * mix(vec3(1.0), vec3(0.86, 1.03, 0.87), G);
        float media = smoothstep(0.05, 0.2, c + r);
        vec3 fl = flashLightAt(p) * media;
        vec3 Ls = (sc * (Lcl + fl) + sr * 0.55 * (Lrn + fl * 0.6)) / ext;
        float a2 = 1.0 - exp(-ext * dt);
        col += T * Ls * a2;
        float wg = T * a2;
        hw += wg;
        ht += wg * t;
        hy += wg * max(p.y - uBoxMin.y, 0.0) / U;
        T *= 1.0 - a2;
        if (T < 0.02) {
          for (int k = 0; k < 4; k++) {
            if (t < boltDepth[k]) boltT[k] = T;
          }
          break;
        }
      }
      t += dt;
    }
  }

  for (int k = 0; k < 4; k++) {
    if (te < boltDepth[k]) boltT[k] = min(boltT[k], T);
  }

  float tAv = hw > 1e-4 ? ht / hw : 0.0;
  float yAv = hw > 1e-4 ? hy / hw : 0.0;
  float hz = hw > 1e-4 ? 1.0 - exp(-uHaze * 0.035 * (tAv / U) * exp(-max(yAv, 0.0) / 2.2)) : 0.0;
  col = mix(col, sky(normalize(vec3(rd.x, 0.03, rd.z))) * (1.0 - T), hz);
  vec3 c = (col + back * T) * uExp;
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
  // Slight saturation and filmic contrast.
  c = mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, 1.14);
  c = mix(c, c * c * (3.0 - 2.0 * c), 0.2);
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;

  // Stormforge bolt overlay: core and glow share the same colour.
  for (int s = 0; s < 4; s++) {
    float FI = uFI[s] * uLtn;
    if (FI <= 0.15) continue;
    float Tb = boltT[s] * boltT[s];
    if (Tb < 0.004) continue;
    vec2 bg = boltG(uv, s);
    float fa = smoothstep(0.15, 0.7, FI);
    float bri = clamp(max(max(uBC[s].r, uBC[s].g), uBC[s].b) * 1.25, 0.0, 1.0);
    vec3 hue = uBC[s] / max(max(uBC[s].r, uBC[s].g), max(uBC[s].b, 1e-3));
    vec3 bc = mix(hue, vec3(1.0), 0.72);
    float core = clamp(bg.x * 1.15, 0.0, 1.0) * fa * bri * Tb;
    float glow = clamp(bg.y, 0.0, 1.0) * fa * bri * Tb;
    c = mix(c, bc, core);
    c = mix(c, bc, glow * 0.55);
  }

  o = vec4(c, 1.0);
}
`;
