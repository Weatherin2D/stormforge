/**
 * Fullscreen cloud & rain-shaft raymarcher, ported from
 * "Cloud & Rain Shaft Renderer6.html".
 *
 * Sim pack: R = liquid, G = cold/ice, B = rain, A = hail (unused here).
 * dens() remaps to HTML-style cloud + rain. World space is metres (Y-up);
 * uUnit converts metres → storm units so noise / extinction match the demo.
 * Night sky / ambient stay on the Stormforge dark-night floors.
 * Lightning trees are generated on the CPU and drawn from a 2D segment texture.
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
/** Storm green hue (Renderer6 uGreen). */
uniform float uGreen;
/** Horizon haze amount. */
uniform float uHaze;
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
    vec3 q = pl * mix(vec3(1.0), vec3(0.5, 1.0, 1.0), smoothstep(8.0, 10.0, pl.y)) + w;
    vec4 d1 = textureLod(uDet, q * 0.31, max(gLod - 2.1, 0.0));
    q += (d1.rgb - 0.5) * 0.55;
    float e = 1.0 - (d1.g * 0.6 + d1.b * 0.28 + d1.a * 0.12);
    float dn = 0.75 + 0.6 * (d1.r - 0.5);
    if (fine) {
      vec4 d2 = textureLod(uDet, q * 1.35, gLod);
      e = e * 0.65 + (1.0 - (d2.g * 0.5 + d2.b * 0.3 + d2.a * 0.2)) * 0.35;
    }
    e *= 0.95;
    c = clamp((cloud * dn - e * 0.55) / max(1.0 - e * 0.55, 1e-3), 0.0, 1.0);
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
  return log2(max((max(dist, 0.2 * U) / U) / uRes.y / 0.0154, 1.0));
}

float vis(float y) {
  float h = max(y - uBoxMin.y, 0.0);
  float d = sqrt(2.0 * h / EARTH_R);
  return smoothstep(-d - 0.03, -d + 0.02, uSun.y);
}

vec3 sunC() {
  float e = max(uSun.y, 0.0);
  return mix(vec3(1.0, 0.36, 0.1), vec3(1.0, 0.95, 0.86), smoothstep(0.0, 0.35, e))
    * 14.0 * mix(0.4, 1.0, smoothstep(0.0, 0.3, e));
}

vec3 ambC() {
  float tw = exp(-pow(uSun.y * 4.5, 2.0));
  // Night floor is near-black; twilight stays warm but dim.
  float day = pow(smoothstep(-0.02, 0.38, uSun.y), 2.4);
  return mix(
    vec3(0.00025, 0.00035, 0.0007),
    vec3(0.42, 0.58, 0.85),
    day
  ) + vec3(0.35, 0.14, 0.08) * tw * 0.02;
}

vec3 sky(vec3 rd) {
  float d = smoothstep(-0.08, 0.28, uSun.y);
  float e = clamp(rd.y, 0.0, 1.0);
  // Deep night zenith / horizon — no milky blue wash.
  vec3 z = mix(vec3(0.00015, 0.00022, 0.00055), vec3(0.14, 0.34, 0.82), d);
  vec3 h = mix(vec3(0.0012, 0.0014, 0.0028), vec3(0.7, 0.82, 0.95), d);
  vec3 c = mix(h, z, pow(e, 0.45));
  float tw = exp(-pow(uSun.y * 4.5, 2.0));
  vec2 a = normalize(rd.xz + 1e-4);
  vec2 sa = normalize(uSun.xz + 1e-4);
  c += vec3(1.0, 0.4, 0.15) * tw * pow(max(dot(a, sa), 0.0), 3.0) * exp(-e * 5.0) * 1.0;
  float s = max(dot(rd, uSun), 0.0);
  c += sunC() * (smoothstep(0.99985, 0.99995, s) * 0.15 + pow(s, 48.0) * 0.04) * vis(uBoxMin.y);
  float mu = smoothstep(-0.02, 0.08, uMoon.y);
  float md = max(dot(rd, uMoon), 0.0);
  float nS = 1.0 - smoothstep(-0.2, 0.0, uSun.y);
  c += vec3(0.9, 0.94, 1.0) * (smoothstep(0.99988, 0.99993, md) * 0.55 + pow(md, 160.0) * 0.02) * mu * (1.0 - 0.85 * d);
  if (rd.y > 0.01) {
    vec3 q = rd * 170.0;
    vec3 ci = floor(q);
    float hs = hash(ci);
    float sd = length(fract(q) - 0.5);
    c += vec3(0.85, 0.9, 1.0) * smoothstep(0.992, 1.0, hs) * (1.0 - smoothstep(0.0, 0.32, sd))
      * (0.65 + 0.35 * sin(uTime * 2.5 + hs * 60.0)) * nS * smoothstep(0.02, 0.25, rd.y)
      * (1.0 - 0.7 * mu * pow(md, 0.4));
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
    vec4 sg = texelFetch(uBolt, ivec2(off + i, 0), 0);
    vec4 m = texelFetch(uBolt, ivec2(off + i, 1), 0);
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
    back = sky(rd);
  }

  vec3 col = vec3(0.0);
  float T = 1.0;
  float te = min(tf, tg);
  float hw = 0.0;
  float ht = 0.0;
  float hy = 0.0;
  if (tf > tn && te > tn) {
    float dt = (te - tn) / float(uSteps);
    float t = tn + dt * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    vec3 S = sunC();
    vec3 amb = ambC();
    float cs = dot(rd, uSun);
    float tauP = 0.0;
    float tuP = 0.0;

    for (int i = 0; i < 160; i++) {
      if (i >= uSteps) break;
      vec3 p = ro + rd * t;
      for (int k = 0; k < 4; k++) {
        if (t < boltDepth[k]) boltT[k] = T;
      }
      gLod = sampleLod(t, U);
      float c, r;
      dens(p, true, c, r);
      float sc = c * SC * uDens / U;
      float sr = r * SR / U;
      float ext = sc + sr;
      if (ext > 0.002 / U) {
        bool rainStep = sr > sc * 1.5;
        bool rr = rainStep && (i & 1) == 1;
        float tau = tauP;
        if (!rr) tau = rainStep ? ltauRain(p) : ltau(p);
        tauP = tau;
        float v = vis(p.y);
        vec3 Lc = vec3(0.0);
        float a = 1.0;
        float b = 1.0;
        float g = 1.0;
        for (int k = 0; k < 3; k++) {
          vec3 att = mix(vec3(1.0), vec3(1.35, 1.0, 1.12), G);
          Lc += b * exp(-tau * a * att) * mix(hg(cs, 0.8 * g), hg(cs, -0.3 * g), 0.25);
          a *= 0.5;
          b *= 0.65;
          g *= 0.5;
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
        vec3 am = amb * (0.28 + 0.72 * exp(-tu * SC * uDens * 0.9 * ambTint));
        am += vec3(1.0, 0.5, 0.25) * exp(-pow(uSun.y * 4.5, 2.0)) * 0.2 * exp(-max(p.y - uBoxMin.y, 0.0) / U * 0.3);
        float ee = uSun.y + sqrt(2.0 * max(p.y - uBoxMin.y, 0.0) / EARTH_R);
        vec3 Sv = S * mix(vec3(1.0, 0.5, 0.28), vec3(1.0), smoothstep(0.0, 0.15, ee));
        float pd = mix(1.0, 1.0 - exp(-sc * U * 2.2), 0.65);
        vec3 Lcl = (Sv * Lc * v * pd + am * 1.5)
          * mix(vec3(1.0), vec3(0.88, 1.03, 0.86), G * smoothstep(0.4, 3.5, tau));
        vec3 Lrn = (Sv * exp(-tau * 0.7) * (hg(cs, 0.72) * 0.9 + 0.0239) * v + am * 0.9)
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
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;

  // Renderer4 bolt overlay in display space, occluded by cloud in front of each channel.
  for (int s = 0; s < 4; s++) {
    float FI = uFI[s] * uLtn;
    if (FI <= 0.15) continue;
    float Tb = boltT[s] * boltT[s];
    if (Tb < 0.004) continue;
    vec2 bg = boltG(uv, s);
    float fa = smoothstep(0.15, 0.7, FI);
    float bri = clamp(max(max(uBC[s].r, uBC[s].g), uBC[s].b) * 1.25, 0.0, 1.0);
    vec3 hue = uBC[s] / max(max(uBC[s].r, uBC[s].g), max(uBC[s].b, 1e-3));
    // Core colour, shared by the filament and the surrounding glow.
    vec3 bc = mix(hue, vec3(1.0), 0.72);
    float core = clamp(bg.x * 1.15, 0.0, 1.0) * fa * bri * Tb;
    float glow = clamp(bg.y, 0.0, 1.0) * fa * bri * Tb;
    c = mix(c, bc, core);
    c = mix(c, bc, glow * 0.55);
  }

  o = vec4(c, 1.0);
}
`;
