import { PATCH_N, PATCH_SLOTS } from "../../sim/rainWrap";
import { DAMAGE_PATH_GLSL, TORNADO_GLSL, TORNADO_UNIFORMS_GLSL } from "./tornadoShader";
import { GROWTH_GLSL, LAND_GLSL, LAND_SHADE_GLSL } from "../land/landShader";
import { SEA_GLSL } from "../land/seaShader";
import { HAIL_GLSL } from "./hailShader";

/**
 * Fullscreen cloud & rain-shaft raymarcher, ported from the
 * "Cloud & Rain Shaft Renderer" demo (the version after Renderer13).
 *
 * Sim pack: R = liquid, G = cold/ice, B = rain, A = hail (unused here).
 * dens() remaps to HTML-style cloud + rain. World space is metres (Y-up);
 * uUnit converts metres → storm units so noise / extinction match the demo.
 * Far shadowing and sky visibility come from a small light volume (ShaftLight
 * in shaftPasses.ts), baked once per pack and crossfaded like the pack itself.
 * Night sky / ambient stay on the Stormforge dark-night floors.
 * Lightning trees are generated on the CPU and drawn from a 2D segment texture.
 * Volume updates keep uTexPrev / uVolumeMix; rain streaks advance with uFall.
 */

/**
 * How dense rain looks. The pack stores (qr / 1.5 g/kg)^0.65; seen from outside,
 * extinction follows about 2.2 qr^0.75 per km, which is this in units of SR.
 * A trace of rain is clear air, and inside cloud the droplets hide the rain, so
 * it shows where it falls out of the base.
 */
export const RAIN_LOOK = /* glsl */ `
/** Height of 0 deg C in storm units (large = never cold enough here). */
uniform float uFreeze;
/** Height of the main cloud base, storm units. */
uniform float uBase;

/** Share of the cold channel that is snow falling out of the cloud, not cloud itself. */
float snowPart(vec4 t, float y) {
  if (uFreeze > 8.0) return 0.0;
  return smoothstep(uFreeze - 0.5, uFreeze - 0.05, y) * (1.0 - smoothstep(uBase - 0.1, uBase + 0.45, y))
    * (1.0 - smoothstep(0.02, 0.10, t.r));
}

/** Extinction of falling snow in units of SR: moderate snow cuts visibility to about a kilometre. */
float snowOf(float raw) {
  return min(1.5 * pow(max(raw - 0.04, 0.0), 1.7), 1.6);
}
float rainOf(float raw, float cloud) {
  float q = max(raw - 0.05, 0.0);
  return min(1.36 * pow(q, 1.15), 1.4) * (1.0 - smoothstep(0.02, 0.3, cloud));
}
`;

export const shaftVertexShader = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const NOISE_GLSL = /* glsl */ `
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

`;

/** Sun, sky and their colours through the day. Needs NOISE_GLSL, uSun, uMoon, uDawn, uTime, uBoxMin and EARTH_R. */
export const DAYLIGHT_GLSL = /* glsl */ `
/** Whether a light at this height (sine) still reaches height y over the curve of the earth. */
float reaches(float y, float light) {
  float h = max(y - uBoxMin.y, 0.0);
  float d = sqrt(2.0 * h / EARTH_R);
  return smoothstep(-d - 0.03, -d + 0.02, light);
}

float vis(float y) {
  return reaches(y, uSun.y);
}

// Day / twilight colour keyed on sun elevation.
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
  c = mix(c, vec3(0.80, 0.54, 0.29), smoothstep(0.0, 0.12, e));
  c = mix(c, vec3(0.40, 0.52, 0.67), smoothstep(0.14, 0.42, e));
  return c * mix(vec3(1.0), vec3(1.0, 0.9, 1.04), uDawn * exp(-pow(e * 4.5, 2.0)));
}

vec3 sunTint(float e) {
  e = max(e, 0.0);
  vec3 c = mix(vec3(1.0, 0.28, 0.08), vec3(1.0, 0.52, 0.22), smoothstep(0.0, 0.08, e));
  c = mix(c, vec3(1.0, 0.80, 0.58), smoothstep(0.07, 0.27, e));
  c = mix(c, vec3(1.0, 0.96, 0.90), smoothstep(0.15, 0.45, e));
  return c * mix(vec3(1.0), vec3(1.0, 0.93, 0.97), uDawn * (1.0 - smoothstep(0.05, 0.3, e)));
}

float sunInt(float e) {
  e = max(e, 0.0);
  return 14.0 * mix(0.62, 1.0, smoothstep(0.0, 0.3, e));
}

vec3 sunCol(float e) {
  return sunTint(e) * sunInt(e);
}

vec3 sunC() {
  return sunCol(uSun.y);
}

/** Daylight left in the sky for a sun elevation (sine): full by about 10 deg, gone 9 deg below. */
float dayK(float e) {
  return pow(smoothstep(-0.16, 0.18, e), 1.7);
}

/** 1 at sunrise and sunset, when all light is coloured, 0 by day and by night. */
float duskK(float e) {
  return exp(-pow((e - 0.01) * 5.0, 2.0)) * smoothstep(-0.2, -0.08, e);
}

vec3 ambC() {
  float e = uSun.y;
  float wH = mix(0.1, 0.5, smoothstep(0.0, 0.4, e));
  vec3 dayAmb = (zenC(e) * (1.0 - wH) + horC(e) * wH) * 0.85;
  // Night floor is near-black; twilight / day follow the demo gradients.
  float day = dayK(e);
  float tw = exp(-pow(e * 4.5, 2.0));
  return mix(vec3(0.00025, 0.00035, 0.0007), dayAmb, day)
    + vec3(0.35, 0.14, 0.08) * tw * 0.02;
}

#ifdef SKY_TABLE
// The clear air's colour at 7 view elevations by 5 azimuths from the sun's (skyColours.ts).
uniform vec3 uSkyC[35];

/** A smooth curve through b (t = 0) and c (t = 1). */
vec3 curve4(vec3 a, vec3 b, vec3 c, vec3 d, float t) {
  return b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)));
}

/** Row r of the table between azimuth stops j and j + 1; the sky is the same on both sides of the sun. */
vec3 skyRound(int r, int j, float t) {
  int k = r * 5;
  return curve4(uSkyC[k + (j == 0 ? 1 : j - 1)], uSkyC[k + j], uSkyC[k + j + 1], uSkyC[k + (j == 3 ? 3 : j + 2)], t);
}

vec3 skyAir(float sinEl, float az) {
  float u = 6.0 * pow(asin(sinEl) / 1.5707963, 1.0 / 2.4);
  float v = 4.0 * pow(az / 3.14159265, 1.0 / 1.5);
  int i = min(int(u), 5);
  int j = min(int(v), 3);
  float b = v - float(j);
  return max(curve4(skyRound(max(i - 1, 0), j, b), skyRound(i, j, b), skyRound(i + 1, j, b), skyRound(min(i + 2, 6), j, b), u - float(i)), 0.0);
}
#endif

/** The sun's disc, for a look straight at it only: the ground and water have a glint of their own. */
vec3 sunDisc(vec3 rd) {
#ifdef SKY_TABLE
  return sunC() * smoothstep(0.99994, 0.999965, dot(rd, uSun)) * 0.45 * vis(uBoxMin.y) * smoothstep(-0.003, 0.003, rd.y);
#else
  return vec3(0.0);
#endif
}

/** One scatter of stars: most cells of a grid on the sky are empty, and of those with a star few hold a bright one. */
vec3 starField(vec3 rd, float cells, float rare) {
  vec3 q = rd * cells;
  vec3 ci = floor(q);
  float h = hash(ci);
  if (h < rare) return vec3(0.0);
  float m = (h - rare) / (1.0 - rare);
  float core = 1.0 - smoothstep(0.08, 0.38, length(fract(q) - 0.5));
  vec3 tint = mix(vec3(0.68, 0.80, 1.0), vec3(1.0, 0.84, 0.62), hash(ci + 17.0));
  return tint * core * (0.12 + 0.88 * m * m * m) * (0.82 + 0.18 * sin(uTime * 2.5 + h * 6000.0));
}

/**
 * The sky in direction rd. clear_ is 1 for a look at the sky itself or its mirror image, and 0 for haze and fog, which
 * take the colour just above the horizon: a low moon or sun in it would be drawn as a strip down everything below.
 */
vec3 sky(vec3 rd, float clear_) {
  float es = uSun.y;
  float e = clamp(rd.y, 0.0, 1.0);
  float tw = exp(-pow(es * 4.5, 2.0));
  vec2 a = normalize(rd.xz + 1e-4);
  vec2 sa = normalize(uSun.xz + 1e-4);
  float sd0 = dot(a, sa);
  float s = max(dot(rd, uSun), 0.0);
#ifdef SKY_TABLE
  vec3 c = skyAir(e, acos(clamp(sd0, -1.0, 1.0)));
  // Dawn's air is a little cleaner and cooler than dusk's.
  c *= mix(vec3(1.0), vec3(0.94, 0.98, 1.06), uDawn * tw);
  // Night: the faint glow of the air itself, deep blue, a little paler toward the horizon.
  c += mix(vec3(0.0045, 0.0062, 0.0112), vec3(0.0021, 0.0033, 0.0082), pow(e, 0.4)) * (1.0 - smoothstep(-0.1, 0.05, es));
  // The bright air close round the sun.
  c += sunC() * (exp(-(1.0 - s) * 2500.0) * 0.045 * clear_ + exp(-(1.0 - s) * 260.0) * 0.006) * smoothstep(-0.03, 0.06, es);
#else
  float day = dayK(es);
  // Day / twilight use the demo zenith–horizon; night stays Stormforge-dark.
  vec3 zDay = zenC(es);
  vec3 hDay = horC(es);
  vec3 zNight = vec3(0.00015, 0.00022, 0.00055);
  vec3 hNight = vec3(0.0012, 0.0014, 0.0028);
  vec3 z = mix(zNight, zDay, day);
  vec3 h = mix(hNight, hDay, day);
  float km = pow(e, 0.34);
  vec3 c = mix(h, z, km);
  // Orange fading to blue passes through pale straw and green-grey, not pink.
  c *= mix(vec3(1.0), vec3(0.88, 1.13, 0.94), 3.2 * km * (1.0 - km) * smoothstep(-0.02, 0.1, es) * (1.0 - smoothstep(0.3, 0.5, es)));
  float dSky = smoothstep(-0.2, 0.25, es);
  // Rayleigh/Mie: brighter toward the sun, darkest about 90 deg away.
  c *= mix(1.0, mix(0.72, 1.25, pow(clamp(dot(rd, uSun) * 0.5 + 0.5, 0.0, 1.0), 2.0)), dSky)
    * mix(1.0, mix(0.45, 0.8, pow(1.0 - e, 3.0)), smoothstep(0.1, 0.45, es));
  c += vec3(1.0, 0.42, 0.16) * tw * pow(max(sd0, 0.0), 3.0) * exp(-e * 5.0) * 1.2;
  c += vec3(0.50, 0.32, 0.48) * tw * pow(max(-sd0, 0.0), 2.0) * exp(-e * 4.0) * 0.5;
  // Opposite the set sun: the Earth's blue-grey shadow with the pink Belt of Venus above it.
  float ev = (1.0 - smoothstep(0.0, 0.05, es)) * smoothstep(-0.17, -0.03, es) * smoothstep(0.1, 0.9, -sd0);
  if (ev > 0.0) {
    float top = 0.02 + max(-es, 0.0) * 0.95;
    float shd = 1.0 - smoothstep(top - 0.02, top + 0.05, e);
    c = mix(c, c * vec3(0.55, 0.68, 0.92), shd * ev * 0.7);
    c += vec3(0.085, 0.045, 0.05) * exp(-pow((e - top - 0.10) / 0.10, 2.0)) * ev;
  }
  // Aureole: forward-scattering haze makes the sky glow white-gold around the sun.
  c += sunC() * (0.012 * exp(-(1.0 - s) * 90.0) + 0.02 * exp(-(1.0 - s) * 900.0) * clear_) * smoothstep(-0.03, 0.06, es);
  c += sunC() * (smoothstep(0.99985, 0.99995, s) * 0.15 * clear_ + pow(s, 48.0) * 0.04 + pow(s, 5.0) * 0.004)
    * vis(uBoxMin.y);
#endif
  // The moon stands opposite the sun, so it is full: a pale disc with its darker seas, and a soft halo.
  float mu = smoothstep(-0.02, 0.08, uMoon.y);
  float md = max(dot(rd, uMoon), 0.0);
  float nS = 1.0 - smoothstep(-0.2, 0.0, es);
  float d = smoothstep(-0.08, 0.28, es);
  float disc = smoothstep(0.999745, 0.999775, md) * clear_;
  vec3 face = vec3(0.0);
  if (disc > 0.0) {
    vec3 mr = normalize(cross(uMoon, vec3(0.0, 1.0, 0.0)) + 1e-4);
    vec2 q = vec2(dot(rd, mr), dot(rd, cross(mr, uMoon))) / 0.0220;
    float seas = smoothstep(0.42, 0.68, nz(vec3(q * 1.7, 4.0)) * 0.65 + nz(vec3(q * 4.3, 9.0)) * 0.35);
    face = vec3(0.90, 0.92, 0.95) * (1.0 - 0.5 * seas) * (0.6 + 0.4 * sqrt(max(1.0 - dot(q, q), 0.0)));
  }
  // Kept well under the sun's brightness so nights stay dark.
  c += (face * disc * 0.8 + vec3(0.55, 0.66, 0.95) * (pow(md, 3000.0) * 0.05 * clear_ + pow(md, 150.0) * 0.012))
    * mu * (1.0 - 0.85 * d);
  // Not in the haze and fog colours taken just above the horizon (0.02 and 0.03 up).
  if (nS > 0.01 && rd.y > 0.035) {
    // Stars and the Milky Way, dimmed low down by the thick air and near the moon by its glare.
    float see = nS * smoothstep(0.035, 0.25, rd.y) * (1.0 - 0.75 * mu * pow(md, 0.4)) * (1.0 - disc * mu);
    float off = dot(rd, normalize(vec3(0.35, 0.75, 0.55)));
    float band = exp(-pow(off * 3.6, 2.0));
    // The Milky Way's clouds of stars and dark lanes of dust, worked out only where the band runs.
    float lane = 0.0;
    if (band > 0.03) {
      float knots = nz(rd * 7.0 + 3.0) * 0.55 + nz(rd * 19.0) * 0.30 + nz(rd * 53.0) * 0.15;
      lane = smoothstep(0.42, 0.66, nz(rd * 9.0 + 21.0) * 0.6 + nz(rd * 24.0 + 5.0) * 0.4) * exp(-pow(off * 10.0, 2.0));
      vec3 milk = mix(vec3(0.50, 0.60, 0.95), vec3(0.95, 0.82, 0.68), exp(-pow(off * 7.0, 2.0)) * knots)
        * (band - 0.03) * smoothstep(0.22, 0.85, knots) * (1.0 - 0.8 * lane);
      c += milk * 0.031 * see;
    }
    c += (starField(rd, 140.0, 0.972) * 2.1 + starField(rd, 290.0, 0.958) * (0.42 + 0.7 * band * (1.0 - lane))) * see;
  }
  return c;
}
`;

/**
 * Uniforms, noise, cloud density, light and sky, shared by the passes below.
 *
 * The Windows shader compiler copies a function into every place that calls it and unrolls loops
 * whose length it knows. As one shader this took over half a minute to build. So land and sky are
 * a pass of their own, dens() and sky() have as few call sites as possible, and the loops around
 * them take their length from a uniform (uN2..uN6, always 2..6).
 */
const shaftCommon = /* glsl */ `
precision highp float;
precision highp sampler3D;
precision highp sampler2D;

uniform sampler3D uTex;
/** Previous packed volume; mixed with uTex via uVolumeMix for smooth updates. */
uniform sampler3D uTexPrev;
uniform float uVolumeMix;
/** Distance to the nearest cloud or rain in either pack, quarters of a storm unit (ClearAir in packShapes.ts). */
uniform sampler3D uClear;
uniform float uClearOn;
/** Share of that texture the box fills. */
uniform vec3 uClearBy;
/** Fine rain round each tornado (R now, G the pack before), patches one behind the other along z. */
uniform sampler3D uWrapTex;
uniform int uWrapN;
/** Centre of each patch in the box, now (xy) and before (zw), and whether it is there. */
uniform vec4 uWrapAt[${PATCH_SLOTS}];
uniform vec2 uWrapOn[${PATCH_SLOTS}];
uniform vec3 uWrapSize;
uniform sampler3D uDet;
/**
 * From the simulation: how far the air here has travelled (m; x east, y up, z south), with its
 * lift (m), and behind that the second set with how far the pattern is squeezed (log2).
 */
uniform sampler3D uAir;
uniform sampler3D uAirPrev;
/** R: cloud edge, 0.5 = exactly saturated. G: how smoothly the air rises. B: how steep the edge is, or below 0.3 how idle the cold air. A: how far it may look stacked. */
uniform sampler3D uEdge;
uniform sampler3D uEdgePrev;
/** Share of the first set in the picture; below 0 there is no air history. */
uniform float uAirShare;
/** Light volume of each pack: R sun optical depth, G / B cloud overhead / at 45 deg (all sqrt-encoded). */
uniform sampler3D uLV;
uniform sampler3D uLVPrev;
uniform vec2 uRes;
/** Each frame draws one pixel of every uGrid x uGrid block; uCell says which. The blocks together make the whole picture. */
uniform float uGrid;
uniform vec2 uCell;
/** Sub-pixel offset of this frame's rays, pixels; the resolve pass knows it and builds a sharper picture from many. */
uniform vec2 uJit;
/** 0..1, changes every frame: moves the march's grain so it averages out. */
uniform float uDither;
/** Moonlight on clouds and land. */
uniform float uMoonK;
/** Rainbow strength. */
uniform float uBow;
/** Depth of mammatus pouches and waves on cloud undersides. */
uniform float uMamma;
/** What lies on the ground: R wetness, G snow depth (10 cm = 1), B largest hailstone, A hail cover. North edge at v = 0. */
uniform sampler2D uCover;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uMoon;
/** Where the light on clouds comes from: the sun, or once that is well down the moon. Behind it how strong the moon is, 0 by day. */
uniform vec4 uLit;
/** The same for the lit and dark sides of puffs, but shorter while the moon takes over from the sun, so that no side changes at once. */
uniform vec3 uFace;
uniform mat3 uB;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
/** Metres per HTML storm-unit (≈ domain height / 14). */
uniform float uUnit;
uniform float uTime;
/** Height (in scene units) the rain has fallen so far; moves streaks at the real fall speed. */
uniform float uFall;
/** Phase of the close-up rain streaks, seconds (holds still while paused). */
uniform float uStreak;
/** How far rain leans per unit of height, east (x) and south (z): wind / fall speed. */
uniform vec2 uLean;
/** 1 draws the old painted close-up streaks; 0 leaves close-up rain to the particle layer. */
uniform float uPaint;
uniform float uDens;
uniform float uRain;
uniform float uExp;
/**
 * The light the painted sky sheds on clouds, see skyLight() in skyColours.ts: from above (with the sunlight that cloud and
 * ground have passed on), from low down all around, how much more of that comes from the sun's side than from the far
 * side, and what of it still gets in under a storm.
 */
uniform vec3 uSkyTop;
uniform vec3 uSkyRound;
uniform vec3 uSkyToSun;
uniform vec3 uSkyUnder;
/** The sky halfway up as it is seen, away from the sun and on its side. */
uniform vec3 uSkyFar;
uniform vec3 uSkyNear;
uniform float uLtn;
uniform float uFieldGain;
uniform float uTanHalfFov;
uniform int uSteps;
/** Shredded, wind-stretched cloud edges. */
uniform float uWisp;
/** Cloud base character: 0 silky ↔ 1 ragged. */
uniform float uRag;
/** Turquoise tint of deep, water-laden shade. */
uniform float uTurq;
/** Storm green hue. */
uniform float uGreen;
/** Horizon haze amount. */
uniform float uHaze;
/** High-cloud / cirrus amount. */
uniform float uCirrus;
/** Which way the wind blows high up (east, south; length 1). */
uniform vec2 uHigh;
/** How far the high air as a whole has come, storm units: x, z for distances A, then for B. */
uniform vec4 uCarry;
/** Sunrise ↔ sunset tint. */
uniform float uDawn;
/** Per-slot flash intensity, and the colour of the cloud it lights up. */
uniform float uFI[4];
uniform vec3 uBC[4];
uniform vec3 uFA[4];
uniform vec3 uFB[4];
/** How much of its light spreads far through the cloud: most of it from a flash that stays inside. */
uniform float uFW[4];
/** 6 light samples × 4 slots (xyz + weight). */
uniform vec4 uLP[24];
/**
 * Light of all the flashes without a slot of their own, on a 16 x 16 grid over the map, two places to a
 * vector: how much light, and light x height (storm units). So the march costs the same however many there are.
 */
uniform vec4 uGlow[128];
uniform float uGlowOn;
uniform vec3 uGlowHue;
/** The most light a flash may put on cloud: past it, it would burn out to a white patch without any shape. */
uniform float uFlashCap;

/** Fixed loop lengths, as uniforms so the loops are not unrolled. */
uniform int uN2;
/** Where storms stand, seen from above: r now, g in the pack before. */
uniform sampler2D uStorm;
uniform int uN3;
uniform int uN4;
uniform int uN5;
uniform int uN6;

const float SC = 4.5;
const float SR = 2.4;
const float EARTH_R = 6371000.0;
/** What the small puffs carve away on average, where they are not worked out. */
const float SMALL = 0.6;

float gLod = 0.0;
/** Micro-bump: fine detail thins toward the light. */
float gB = 0.0;
/** Erosion of the last cloud sample: 0 = puff core, 1 = crevice. */
float gE = 0.5;
/** Share of the precipitation of the last sample that is snow. */
float gSn = 0.0;
/** Density falls upward here: the surface is open to skylight. */
float gUp = 0.0;
/** 0..1: the last cloud sample was high ice, cirrus or anvil. */
float gIce = 0.0;
/** Cold air here has stopped rising, so the wind draws its cloud out into threads. */
float gIdle = 0.0;

/** This pixel's place in the whole picture. */
vec2 wholePixel() {
  return (gl_FragCoord.xy - 0.5) * uGrid + uCell + 0.5;
}

${NOISE_GLSL}float hg(float c, float g) {
  float k = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (pow(k, 1.5) * 12.566);
}

vec3 toLocal(vec3 p) {
  return vec3(p.x, p.y - uBoxMin.y, p.z) / max(uUnit, 1.0);
}

/** How much the fine rain round a tornado counts here, by its place in the patch (-1 to 1, height 0 to 1). */
float wrapShare(vec2 d, float h) {
  return (1.0 - smoothstep(0.7, 0.93, length(d))) * (1.0 - smoothstep(0.75, 0.98, h));
}

/** Rain of one patch: x now, y in the pack before. */
vec2 wrapRain(vec2 d, float h, int slot) {
  float z = (clamp(d.y * 0.5 + 0.5, ${(0.5 / PATCH_N).toFixed(5)}, ${(1 - 0.5 / PATCH_N).toFixed(5)}) + float(slot)) / float(${PATCH_SLOTS});
  return textureLod(uWrapTex, vec3(d.x * 0.5 + 0.5, h, z), 0.0).rg;
}

/** Put the patch of one slot into the coarse rain: x now, y before; z tells that a patch is here. */
vec3 wrapInto(vec3 b, vec2 uv, float h, int slot, vec4 at, vec2 on) {
  vec2 d0 = (uv - at.xy) / uWrapSize.xz;
  vec2 d1 = (uv - at.zw) / uWrapSize.xz;
  vec2 w = on * vec2(wrapShare(d0, h), wrapShare(d1, h));
  if (w.x > 0.0) b.x = mix(b.x, wrapRain(d0, h, slot).x, w.x);
  if (w.y > 0.0) b.y = mix(b.y, wrapRain(d1, h, slot).y, w.y);
  b.z = max(b.z, max(w.x, w.y));
  return b;
}

/** Raw pack at uv, crossfaded between the last two packs. */
vec4 pack(vec3 uv, float lod) {
  vec4 cur = textureLod(uTex, uv, lod);
  bool still = abs(uVolumeMix - 1.0) <= 0.001;
  vec4 old = still ? cur : textureLod(uTexPrev, uv, lod);
  if (uWrapN > 0 && uv.y < uWrapSize.y) {
    // Rain near a tornado comes from the simulation's fine patch round it.
    float h = uv.y / uWrapSize.y;
    vec3 b = vec3(cur.b, old.b, 0.0);
    b = wrapInto(b, uv.xz, h, 0, uWrapAt[0], uWrapOn[0]);
    b = wrapInto(b, uv.xz, h, 1, uWrapAt[1], uWrapOn[1]);
    // Thin bands must not be stepped over by the search for empty air.
    if (lod > 1.5 && b.z > 0.0) b.xy = max(b.xy, vec2(0.003));
    cur.b = b.x;
    old.b = b.y;
  }
  if (still) return cur;
  // Past 1 the motion between the two packs carries on (a late next pack).
  return max(mix(old, cur, clamp(uVolumeMix, 0.0, 1.6)), 0.0);
}

${RAIN_LOOK}
float cloudOf(vec4 t) {
  return clamp(max(t.r, t.g) * uFieldGain, 0.0, 1.0);
}

/** Light volume at uv: x = sun optical depth, y / z = cloud depth overhead / at 45 deg. */
vec3 lightVol(vec3 uv) {
  vec3 v = textureLod(uLV, uv, 0.0).rgb;
  if (uVolumeMix < 0.999) v = mix(textureLod(uLVPrev, uv, 0.0).rgb, v, max(uVolumeMix, 0.0));
  return v * v * vec3(24.0, 12.0, 12.0);
}

vec3 span3() {
  return uBoxMax - uBoxMin;
}

/** Where the air of the last full sample was when each set of distances began, storm units. */
vec3 gFromA = vec3(0.0);
vec3 gFromB = vec3(0.0);
/** How far that air has been lifted, storm units. */
float gLift = 0.0;
/** Extra blur where the flow has squeezed the pattern. */
float gTight = 0.0;
/** How far this sample's puffs stand where the air is now (1), not where it came from (0). */
float gLoose = 0.0;
/** A lot between 0 and 1 for such choices: over a ray and a few frames they blend. */
float gDice = 0.5;
/** How much denser than its shadow suggests the cloud is drawn: puffs are solid, sheets and ice are not. */
float gHard = 1.0;
/**
 * What the last full sample found out about the air there. All of it changes over kilometres, and thick() looks
 * close by, so it uses these again: how the look into the grid is bent, how smooth the cloud is (0 puffs, 1 plates),
 * and how moist its sheet of air is.
 */
vec3 gBend = vec3(0.0);
float gSmooth = 0.0;
/** 0..1: part of a storm, or as massive. Lone small clouds are softer than that. */
float gStorm = 0.0;
float gMoist = 0.0;
/**
 * Where the puffs are read from the noise, next to where they stand. It changes over a few kilometres, so a cloud many
 * times the size of the noise shows each piece of it stretched, squeezed and shifted in another way.
 */
vec3 gWarp = vec3(0.0);
/**
 * The heads of a storm, the round masses of a kilometre or two that give it its shape: 0 on top of one, 1 in the gap
 * between two. And how that changes toward the sun, per storm unit.
 */
float gHead = 0.4;
float gHeadSun = 0.0;
/** How far heads may push the cloud's edge out here, and what the smaller ones on top of them do already. */
float gSwell = 0.0;
float gSwellSmall = 0.0;
/** How quickly cloud gets dense behind its edge. */
float gGain = 2.9;
/** How finely knobbled the cloud is here. Most of it is smooth; the knobs sit on the heads and along their rims. */
float gKnob = 0.3;
/** The big puffs' slope toward the sun: above 0 there is less cloud on that side, so the place is lit. */
float gC = 0.0;
/** How thick the curtain and strand of rain are at the last full sample, 0..1. */
float gFall = 0.0;
/** Cloud the grid holds at the last full sample, before the puffs were carved out of it. */
float gFull = 0.0;

vec4 airSet(vec3 uv, float half_) {
  float n = float(textureSize(uAir, 0).z);
  vec3 q = vec3(uv.xy, clamp(uv.z * 0.5, 0.5 / n, 0.5 - 0.5 / n) + half_);
  return mix(textureLod(uAirPrev, q, 0.0), textureLod(uAir, q, 0.0), clamp(uVolumeMix, 0.0, 1.6));
}

void followAir(vec3 uv) {
  vec4 a = airSet(uv, 0.0);
  vec4 b = airSet(uv, 0.5);
  float U = max(uUnit, 1.0);
  gFromA = a.xyz / U;
  gFromB = b.xyz / U;
  gLift = a.w / U;
  gTight = clamp(b.w, 0.0, 5.0);
}

/** Turns the small puffs against the big ones, so that the two never fall into step along the axes of the noise. */
const mat3 TURN = mat3(0.36, 0.48, -0.8, -0.8, 0.6, 0.0, 0.48, 0.64, 0.6);
/**
 * Turns the big puffs of a storm against the map. The noise repeats every few kilometres along its axes, and the sides of a
 * storm often lie along those of the map: there the same puff stood in row after row.
 */
const mat3 ASKEW = mat3(0.5846, 0.7952, 0.1613, -0.6725, 0.3636, 0.6447, 0.4540, -0.4853, 0.7473);
const mat3 STAY = mat3(1.0);

/**
 * Detail noise that has been carried along with the air: turn and s scale the place, o moves it, stretch is what q was stretched
 * by. at: q turned for the puffs that stand still.
 */
vec4 det(vec3 q, vec3 at, vec3 stretch, mat3 turn, float s, float o, float lod) {
  // Puffs that stand still. Where the two kinds meet they are blended, both of them for a short way only.
  vec4 still = vec4(0.0);
  if (gLoose > 0.01) {
    still = textureLod(uDet, at * s + o + 0.71, lod);
    if (gLoose > 0.99) return still;
  }
  bool useA = uAirShare > 0.001;
  vec3 from = useA ? gFromA : gFromB;
  float far = useA || uAirShare < 0.0 ? 0.0 : 0.37;
  float blur = lod + 0.6 * gTight;
  vec4 a = textureLod(uDet, turn * (q - from * stretch) * s + o + far, blur);
  // Only while one set of distances hands over to the other.
  if (useA && uAirShare < 0.999) a = mix(textureLod(uDet, turn * (q - gFromB * stretch) * s + o + 0.37, blur), a, uAirShare);
  return mix(a, still, gLoose);
}

/** Ice fibres at a place that has been moved back with the air: x broad strands, y fine threads, both about 0..1. */
vec2 iceThreads(vec3 p) {
  float al = dot(p.xz, uHigh);
  float ac = dot(p.xz, vec2(-uHigh.y, uHigh.x));
  vec4 bend = textureLod(uDet, vec3(al * 0.045, p.y * 0.05 + 0.3, ac * 0.045 + 0.2), max(gLod - 4.0, 0.0));
  // Strands curve and fan out, and trail back below, where the falling ice meets slower wind.
  ac += (bend.g - 0.43) * 1.7;
  al += (bend.b - 0.43) * 1.6 + p.y * 1.4;
  // Softer than the grid of rays can hold, or the threads turn into ripples.
  float soft = 0.2 + 0.7 * gTight;
  vec4 a = textureLod(uDet, vec3(al * 0.03, p.y * 0.4, ac * 0.6), max(gLod - 1.7, 0.0) + soft);
  vec4 b = textureLod(uDet, vec3(al * 0.05 + 0.3, p.y * 0.8, ac * 1.9), gLod + soft);
  // Whole patches are an even veil with hardly any threads, others full of them, or it would all look combed.
  float combed = smoothstep(0.3, 0.6, bend.a * 0.6 + bend.r * 0.4);
  return mix(vec2(0.36), smoothstep(0.2, 0.7, vec2(a.g * 0.6 + a.b * 0.4, b.g * 0.6 + b.b * 0.4)), 0.3 + 0.7 * combed);
}

/**
 * How much cloud the grid holds at wuv, 0..1. Liquid cloud ends where the simulated air stops being saturated, a line
 * the grid gives to a small part of a cell. A head (head: 0 on top of it, 1 in the gap beside it) pushes that line out,
 * which makes it bulge. Carving alone would only dent the surface.
 */
float gridCloud(vec3 wuv, vec4 t, float head) {
  float cold = clamp(t.g * uFieldGain, 0.0, 1.0);
  if (uAirShare < 0.0) return max(clamp(t.r * uFieldGain, 0.0, 1.0), cold);
  if (t.r < 0.004) return cold;
  float ed = mix(textureLod(uEdgePrev, wuv, 0.0).r, textureLod(uEdge, wuv, 0.0).r, clamp(uVolumeMix, 0.0, 1.6));
  float out_ = gSwell * (0.42 - head * head) + gSwellSmall;
  // Out of next to no cloud no head can grow, only flat shards and loose crumbs.
  if (out_ > 0.0) out_ = min(out_, 1.0) * smoothstep(0.02, 0.4, t.r);
  return max(clamp((2.0 * ed - 1.0 + gMoist + out_) * gGain, 0.0, 1.0) * smoothstep(0.0, 0.03, t.r + t.g), cold);
}

/** Puffs, one inside the other: 0 on top of a puff, 1 in the creases. Squared, so that they are domes and not cones. */
float billow(vec4 d) {
  vec3 v = 1.0 - d.gba;
  return dot(v * v, vec3(0.66, 0.28, 0.12));
}

/** The big puffs (e) gathered into heads (h). Only storms are large enough for those. */
float heads(float e, float h) {
  return mix(e, min(0.72 * e + 0.4 * h * h, 1.0), gStorm);
}

/** Share of cloud (t) that is drawn as threads of ice: cirrus, the anvils of storms and what is left of old ones. */
float iceOf(vec4 t) {
  return smoothstep(0.5, 0.85, t.g / (t.r + t.g + 1e-4)) * gIdle;
}

/** What is left of the grid's cloud once the puffs (e: 0 top, 1 crease) are carved out of it. */
float carve(float cloud, float dn, float e, float crisp) {
  float cut = 0.14 + e * 0.8;
  float c = clamp((cloud * dn - cut) / max(1.0 - cut, 1e-3) * crisp, 0.0, 1.0);
  return mix(c, c * c * (3.0 - 2.0 * c), 0.6);
}

/** Water cloud is dense right from its edge, which is what makes each puff stand out. Ice and calm sheets are softer. */
float crispness(float soft) {
  return mix(mix(2.1, 2.6, gStorm), 1.4, soft);
}

/** Cloud (x) and rain (y) at p without the fine detail, for shadows and to find where a cloud begins. ahead: how far toward the sun from the last full sample. */
vec2 thick(vec3 p, float ahead) {
  vec3 uv = (p - uBoxMin) / (uBoxMax - uBoxMin);
  if (any(lessThan(uv, vec3(0.0))) || any(greaterThan(uv, vec3(1.0)))) return vec2(0.0);
  vec3 pl = toLocal(p);
  vec3 wuv = clamp(uv + gBend, 0.0, 1.0);
  vec4 t = pack(wuv, 0.0);
  float sp = snowPart(t, pl.y);
  float falls = snowOf(t.g * sp) * uRain;
  t.g *= 1.0 - sp;
  float head = clamp(gHead + gHeadSun * ahead, 0.0, 1.0);
  float cloud = gridCloud(wuv, t, head);
  falls += rainOf(t.b, cloud) * uRain * (0.6 + 0.45 * exp(-pl.y * 1.5));
  if (cloud < 0.004) return vec2(0.0, falls);
  float icy = iceOf(t);
  vec3 q = pl + gWarp;
  vec4 d = det(q, ASKEW * q, vec3(1.0), STAY, 0.31, 0.0, max(gLod - 2.1, 0.0));
  float e = mix(heads(billow(d), head), SMALL, gKnob) * mix(0.69, 0.95, gStorm) * mix(1.0, 0.15, gSmooth);
  float c = carve(cloud, mix(0.75 + 0.6 * (d.r - 0.5), 1.0, gSmooth), e, crispness(gSmooth));
  // Ice is far thinner than cloud of drops.
  if (icy > 0.01) {
    float thin = 1.0 - smoothstep(0.3, 0.9, cloud);
    c = mix(c, clamp(cloud * 1.1 - 0.45 * mix(0.4, 0.8, thin), 0.0, 1.0) * mix(0.18, 0.015, thin) * 0.45 * uCirrus, icy);
  }
  return vec2(c, falls);
}

/** Cloud (c) and rain or snow (r) at p in full detail. */
void dens(vec3 p, out float c, out float r) {
  vec3 uv = (p - uBoxMin) / (uBoxMax - uBoxMin);
  c = 0.0;
  r = 0.0;
  gB = 0.0;
  gUp = 0.0;
  gIce = 0.0;
  gSn = 0.0;
  gHard = 1.0;
  gC = 0.0;
  gFull = 0.0;
  if (any(lessThan(uv, vec3(0.0))) || any(greaterThan(uv, vec3(1.0)))) return;

  vec3 pl = toLocal(p);
  float high = pl.y * max(uUnit, 1.0);
  bool aired = uAirShare >= 0.0;
  float calm = 0.0;
  float steep = 1.0;
  float storm = 0.0;
  float neck = 0.0;
  gIdle = smoothstep(5800.0, 8000.0, high);
  gSmooth = 0.0;
  gStorm = 0.0;
  gMoist = 0.0;
  gLoose = aired ? 0.0 : 1.0;
  if (aired) {
    vec4 ed = mix(textureLod(uEdgePrev, uv, 0.0), textureLod(uEdge, uv, 0.0), clamp(uVolumeMix, 0.0, 1.6));
    vec4 st = textureLod(uStorm, uv.xz, 0.0);
    storm = mix(st.g, st.r, clamp(uVolumeMix, 0.0, 1.0));
    // Air lifted gently: a calm base, no tatters.
    calm = ed.y;
    steep = max(ed.z - 0.3, 0.0) / 0.7;
    steep = max(4.0 * steep * steep, 0.15);
    gIdle = clamp(1.0 - ed.z / 0.3, 0.0, 1.0);
    // Smooth stacked plates belong to the turning, smoothly lifted air low in a mesocyclone. The rest of a storm is
    // puffy, however smoothly it rises. Stratus and other sheets away from storms are smooth too.
    neck = storm * smoothstep(3600.0, 5600.0, high);
    gSmooth = calm * smoothstep(0.15, 0.75, ed.w) * (1.0 - neck);
    gStorm = max(storm, smoothstep(0.4, 0.72, 1.0 - ed.w));
    // A storm boils: its puffs stand where the air is now. The pattern the air has carried along is only for calm
    // cloud, and only until the wind has pulled it into smears.
    float loose = smoothstep(0.1, 0.6, storm);
    if (loose < 1.0 || gSmooth > 0.02 || gIdle > 0.01 || high > 5800.0) followAir(uv);
    loose = max(loose, smoothstep(0.35, 1.1, gTight)) * (1.0 - smoothstep(0.5, 0.9, gSmooth));
    gLoose = smoothstep(0.3, 0.7, loose);
  }
  vec3 go = uAirShare > 0.5 ? gFromA : gFromB;

  // Bend the lookup by a fraction of a sim cell: the grid's boxy outlines turn into natural ones.
  // It fades out at the ground, where the drops around the viewer read the pack directly.
  vec3 cellU = span3() / vec3(textureSize(uTex, 0));
  vec3 turned = ASKEW * pl;
  vec3 face = ASKEW * uFace;
  vec4 wide = textureLod(uDet, turned * 0.083 + 0.17, 1.0);
  vec4 near = textureLod(uDet, turned * 0.21 + 0.4, 1.0);
  vec3 wa = wide.gba + 0.45 * near.bag - 0.62;
  gWarp = 0.25 * sin(pl.zxy * vec3(0.41, 0.53, 0.47) + vec3(0.3, 2.1, 4.0));
  gKnob = mix(0.4, 0.65, smoothstep(0.25, 0.6, wide.b));
  // The bend above already shows where the heads are. A second look, toward the sun, tells their lit side.
  gHead = 1.0 - near.g;
  gHeadSun = 0.0;
  // Not at the base, which is flat, nor in the ice above.
  gSwell = gStorm * (1.0 - gSmooth) * smoothstep(0.2, 1.4, pl.y - uBase);
  // On every head sit smaller ones, and on those smaller ones again.
  vec2 onTop = 1.0 - near.ba;
  gSwellSmall = gSwell * dot(0.42 - onTop * onTop, vec2(1.1, 0.9));
  gSwell *= 1.1;
  // Moisture falls off slowly at one side of a storm and at once at another. Without a correction the same puffs would be
  // torn rags there and a smooth plastic skin here. So they are as deep as they are wide, wherever they sit.
  float even = gStorm * (1.0 - gSmooth);
  float push = mix(1.0, 0.75 * steep, even);
  gSwell *= push;
  gSwellSmall *= push;
  gGain = mix(2.9, clamp(0.91 / steep, 0.4, 5.0), even);
  if (gStorm > 0.02) gHeadSun = dot(near.gb - textureLod(uDet, (turned + face * 0.5) * 0.21 + 0.4, 1.0).gb, vec2(1.3, 0.8));
  if (aired) wa *= mix(0.8, 0.12, gSmooth);
  gBend = wa * vec3(1.5, 0.8, 1.5) * min(cellU, vec3(1300.0, 500.0, 1300.0)) / span3() * smoothstep(0.3, 1.4, pl.y);
  // Undersides: reading the cloud a little higher up under each pouch lets it sag there. Round
  // mammatus lobes under the anvil, long wind-combed rolls along the low base.
  if (uMamma > 0.01 && pl.y > 0.6) {
    float hi = smoothstep(uBase + 1.8, uBase + 3.4, pl.y);
    float amp = mix(0.24, 0.62, hi) * uMamma * smoothstep(0.6, 1.4, pl.y) * (1.0 - smoothstep(12.0, 13.0, pl.y))
      * (aired ? mix(1.0 - calm, 1.0, hi) : 1.0) * (1.0 - 0.85 * storm * smoothstep(0.6, 2.0, gTight));
    if (amp > 0.02) {
      vec2 mp = pl.xz;
      if (gLoose < 0.5) mp -= go.xz;
      // By lot where the two kinds meet, so there is one look-up either way.
      vec4 m = textureLod(uDet, hi > gDice ? vec3(mp.x * 0.29, 0.62, mp.y * 0.29)
        : vec3(mp.x * 0.085 + mp.y * 0.05, 0.3, mp.y * 0.23 - mp.x * 0.06), max(gLod - 3.0, 0.0));
      float lobe = 1.0 - m.g;
      lobe = 1.0 - lobe * lobe * 1.6 + (m.b - 0.5) * 0.25;
      gBend.y += (lobe - 0.35) * amp / span3().y * uUnit;
    }
  }
  // Without air history the pattern drifts by itself.
  vec3 w = aired ? vec3(0.0) : vec3(uTime * 0.06, 0.0, uTime * 0.02);
  // Threads of ice, x broad and y fine. The wind has drawn each of them out as far as it happened to go.
  vec2 f = vec2(0.0);
  if (gIdle > 0.01) {
    // One call in a loop whose length is not known beforehand. Written as branches, the graphics card
    // worked out the threads for every sample of every cloud, ice or not.
    bool both = uAirShare > 0.001 && uAirShare < 0.999;
    int sets = both ? 2 : 1;
    for (int k = 0; k < sets; k++) {
      // Carried along by the high wind as a whole, with a gentle bend of its own from the air right here. Followed
      // closely, the change of wind from one level of the grid to the next would cut the threads into bands.
      bool setA = k == 0 && uAirShare > 0.001;
      vec2 by = setA ? mix(uCarry.xy, gFromA.xz, 0.2) : mix(uCarry.zw, gFromB.xz, 0.2);
      vec3 at = aired ? pl - vec3(by.x, 0.0, by.y) + (setA ? 0.0 : 7.3) : pl - w;
      f += iceThreads(at) * (both ? (setA ? uAirShare : 1.0 - uAirShare) : 1.0);
    }
    gBend.xz += uHigh * (f.x * 0.4 + f.y * 0.6 - 0.45) * 2.0 * gIdle * uUnit / span3().xz;
  }
  vec3 wuv = clamp(uv + gBend, 0.0, 1.0);
  vec4 t = pack(wuv, 0.0);
  float sp = snowPart(t, pl.y);
  float snow = snowOf(t.g * sp);
  t.g *= 1.0 - sp;

  // Moisture of the sheet of air here, about -0.5..0.5. The inflow is never evenly moist: it lies in thin sheets.
  // Each keeps its moisture as it is lifted, so it turns to cloud a little sooner or later than the next, which draws
  // the plates and grooves of a smooth updraft where the wind has bent them.
  float sheetM = 0.0;
  float much = mix(0.25 - 0.2 * storm, 1.1, gSmooth) * (1.0 - neck);
  if (aired && much > 0.07 && t.r > 0.004) {
    vec3 sh = vec3((pl.x - go.x) * 0.03, (pl.y - gLift) * 1.3, (pl.z - go.z) * 0.03);
    vec4 sheets = textureLod(uDet, sh, max(gLod - 1.5, 0.0) + gTight);
    sheetM = sheets.g * 0.6 + sheets.b * 0.4 - 0.5;
    // Sheets squeezed thinner than the grid can follow would only comb the edge into teeth.
    gMoist = sheetM * much * (1.0 - 0.7 * smoothstep(0.8, 2.4, gTight));
  }
  float cloud = gridCloud(wuv, t, gHead);
  gFull = cloud;

  if (cloud > 0.004) {
    // A tower stays puffy to its very top while it still rises.
    float hiIce = smoothstep(0.0, 0.7, iceOf(t));
    // Without air history the height alone tells cirrus, whose fibres lie along the wind.
    float ice = aired ? 0.0 : smoothstep(11.7, 12.1, pl.y);
    float ragY = 1.0;
    // bz: 1 at or below the cloud base, 0 well above it.
    float bz = 1.0 - smoothstep(0.1, 1.5, pl.y - uBase);
    float rag = 0.0;
    float silk = 0.0;
    if (bz > 0.0) {
      // Ragged fractus near rain-cooled air, a smooth laminar sheet elsewhere.
      float rgn = aired
        ? 1.0 - calm
        : smoothstep(0.43, 0.6, textureLod(uDet, vec3(pl.x * 0.045 + 0.31, 0.2, pl.z * 0.045 + 0.57), 2.0).g);
      rag = clamp(clamp(smoothstep(0.05, 0.45, t.b * uFieldGain) * 1.3 + rgn, 0.0, 1.0) + (uRag - 0.5) * 1.6, 0.0, 1.0);
      silk = 1.0 - rag;
      // Detached scud below the base is never a smooth sheet.
      float lowS = 1.0 - smoothstep(uBase - 0.25, uBase - 0.05, pl.y);
      rag = mix(rag, 0.45, lowS);
      silk *= 1.0 - lowS;
      if (aired) {
        rag *= 1.0 - calm;
        silk = 0.0;
      }
      // Ragged: features stretched vertically into hanging tatters.
      ragY = mix(1.0, 0.5, rag * bz);
    }
    float dn = 1.0;
    float e = 0.5;
    // What the light sees of the puffs: the heads first, so that the storm keeps its shape.
    float crease = 0.5;
    if (hiIce < 0.99) {
      float sx = aired ? 1.0 : ice > gDice ? 0.15 : pl.y > 9.0 ? 0.5 : 1.0;
      vec3 st = vec3(sx, 1.0, 1.0);
      vec3 q = vec3(pl.x * sx, uBase + (pl.y - uBase) * ragY, pl.z) + w + gWarp;
      vec3 at = ASKEW * q;
      vec4 d1 = det(q, at, st, STAY, 0.31, 0.0, max(gLod - 2.1, 0.0));
      gC = clamp((billow(det(q + uFace * 0.2, at + face * 0.2, st, STAY, 0.31, 0.0, max(gLod - 2.1, 0.0))) - billow(d1)) * mix(1.0, 0.6, gStorm) + 0.45 * gStorm * gHeadSun, -0.4, 0.4);
      dn = 0.75 + 0.6 * (d1.r - 0.5);
      const vec4 OCT = vec4(0.0, 0.5, 0.3, 0.2);
      // Tatters below the base and the rims of calm sheets are shredded into fibres. Puffs are round to their very edge.
      float shred = (1.0 - smoothstep(0.12, 0.55, cloud)) * min(uWisp, 1.0) * (aired ? max(rag * bz, 0.6 * gSmooth) : 1.0);
      vec3 smallAt = TURN * q;
      float small = billow(det(q, smallAt, st, TURN, 1.0, 0.0, gLod));
      gB = clamp(billow(det(q + uFace * 0.06, smallAt + TURN * uFace * 0.06, st, TURN, 1.0, 0.0, gLod)) - small, -0.3, 0.3) * 2.0 * gKnob;
      if (shred > 0.05) {
        vec3 fq = vec3(q.x + 0.35 * q.y, q.y * 2.2, q.z * 1.4);
        vec4 fib = det(fq, fq, vec3(sx, 2.2, 1.4), STAY, 1.35, 0.0, gLod);
        small = mix(small, min((1.0 - dot(fib, OCT)) * 1.25 + 0.06, 1.0), shred);
        gB *= 1.0 - shred;
      }
      float big = heads(billow(d1), gHead);
      // The gaps between heads are smooth and in soft shade. Knobs there as well would hide where one head ends.
      small = mix(small, SMALL, 0.8 * smoothstep(0.62, 0.95, big));
      e = mix(big, small, gKnob);
      crease = mix(big, e, 0.7);
      // Close to a cloud: one finer octave of cauliflower, gone before it could alias.
      float nearK = 1.0 - smoothstep(0.2, 1.8, gLod);
      if (nearK > 0.02) {
        vec4 d4 = det(q, at, st, STAY, 4.9, 0.37, gLod + 1.6);
        e += (0.52 - (d4.g * 0.5 + d4.b * 0.32 + d4.a * 0.18)) * 0.5 * gKnob * nearK;
      }
      gUp = clamp((cloud - cloudOf(pack(wuv + vec3(0.0, 0.013, 0.0), 1.0))) * 5.0, -1.0, 1.0);
    }
    e *= mix(0.69, 0.95, gStorm);
    // Ragged = heavy erosion, silky = barely any.
    e = mix(e, clamp(e * 1.45 + 0.18, 0.0, 1.0), rag * bz);
    e = mix(e, e * 0.48, silk * bz);
    if (aired) {
      e *= mix(1.0 - 0.2 * calm * storm, 0.15, gSmooth);
      dn = mix(dn, 1.0, gSmooth);
    }
    // Smooth cloud has no puffs to shade it: its light and dark come from the sheets.
    gE = aired ? mix(crease, clamp(0.62 - 1.1 * sheetM, 0.0, 1.0), gSmooth) : crease;
    float soft = max(gSmooth, max(hiIce, ice));
    c = carve(cloud, dn, e, crispness(soft));
    gHard = mix(mix(1.7, 2.1, gStorm), 1.0, max(soft, silk * bz));
    // Plates and sheets have no puffs, so nothing to cast these small shadows.
    gB *= 1.0 - gSmooth;
    gC *= 1.0 - gSmooth;
    if (silk * bz > 0.02) {
      // Silky base: faint laminar sheets.
      float sheet = textureLod(uDet, vec3(pl.x * 0.035 + w.x * 0.4, pl.y * 1.9, pl.z * 0.42), max(gLod - 1.0, 0.0)).g;
      c *= 1.0 + 0.35 * (sheet - 0.5) * silk * bz;
    }
    c *= mix(1.0, 0.3 * uCirrus, ice);
    if (hiIce > 0.01) {
      // Thick by the storm, thinning outward until only threads are left of it.
      // The grid blurred: how far inside the cloud this is, so that it fades out over a few cells and not at one.
      float deep = min(pack(wuv, 1.5).g * uFieldGain, cloud);
      float thin = 1.0 - smoothstep(0.2, 0.95, deep);
      float th = mix(f.x, f.x * 0.45 + f.y * 0.55, 0.55 + 0.4 * thin);
      th = mix(smoothstep(0.12, 0.85, th), 0.55, smoothstep(0.8, 2.4, gTight));
      float ci = clamp(deep * 1.1 - (1.0 - th) * mix(0.4, 0.8, thin), 0.0, 1.0);
      // Ice is far thinner than cloud of drops: the sky and the sun come through the outer anvil.
      ci *= mix(0.18, 0.015, sqrt(thin)) * (0.05 + 1.1 * th * th) * uCirrus;
      // By factors: halfway between a puff and a thread a hundred times thinner would still look solid.
      float less = min(ci / max(c, 1e-3), 1.0);
      c = mix(c * mix(1.0, less, hiIce) * (1.0 - 0.75 * hiIce * (1.0 - hiIce)), min(ci, 1.0), hiIce * hiIce);
      gE = mix(gE, 0.8 - 0.65 * th, hiIce);
      gB *= 1.0 - 0.8 * hiIce;
      gIce = hiIce;
    }
  }
  float rain = rainOf(t.b, cloud);
  if (rain > 0.004) {
    // Rain falls in curtains a kilometre or so wide, and each of them hangs in strands, all leaning with the wind.
    vec2 rq = pl.xz + uLean * pl.y;
    float fall = pl.y + uFall;
    vec4 cu = textureLod(uDet, vec3(rq.x * 0.2, fall * 0.012, rq.y * 0.2), max(gLod - 2.6, 0.0));
    vec4 st = textureLod(uDet, vec3(rq.x * 0.31, fall * 0.03, rq.y * 0.31), max(gLod - 2.6, 0.0));
    float curtain = smoothstep(0.24, 0.7, cu.g * 0.65 + cu.b * 0.35);
    float strand = smoothstep(0.16, 0.66, st.b * 0.45 + st.a * 0.55);
    gFall = curtain * (0.4 + 0.6 * strand);
    // Where little falls, the air below the cloud drinks it: the weaker strands end on the way down, in fringes.
    float low = 1.0 - clamp(pl.y / max(uBase, 0.5), 0.0, 1.0);
    float lost = (1.0 - 0.6 * curtain - 0.4 * strand) * (0.12 + 0.2 * low) * (1.0 - smoothstep(0.15, 0.6, rain));
    r = max(rain - lost, 0.0) * uRain * (0.12 + 1.1 * curtain) * (0.22 + 1.3 * strand);
    // Drops bursting on the ground and air falling with them: a pale foot that rolls along.
    r += rain * uRain * (0.3 + 0.5 * cu.b) * exp(-pl.y * 2.2);
  }
  if (snow > 0.004) {
    // Snow hangs in soft veils that drift with the wind; no streaks, it falls too slowly.
    float vx = pl.x + uLean.x * pl.y * 2.5 - w.x;
    float vz = pl.z + uLean.y * pl.y * 2.5 - w.z;
    float ve = textureLod(uDet, vec3(vx * 0.16, (pl.y + uFall * 0.15) * 0.05, vz * 0.16), max(gLod - 2.0, 0.0)).g;
    float sr = snow * uRain * (0.45 + 1.1 * ve);
    gSn = sr / max(sr + r, 1e-4);
    r += sr;
  }
}

/** Optical depth to the sun: two live taps for the shadows puffs throw on each other, the rest from the light volume. */
float ltau(vec3 p) {
  float tau = 0.0;
  float t = 0.0;
  float U = max(uUnit, 1.0);
  for (int i = 0; i < uN2; i++) {
    float s = 0.24 * pow(1.9, float(i)) * U;
    vec2 d = thick(p + uLit.xyz * (t + 0.5 * s), (t + 0.5 * s) / U);
    // Close by, a puff throws a shadow as dense as the puff is drawn: that is what gives a cloud its relief.
    tau += (d.x * SC * uDens * mix(mix(1.2, 1.3, gStorm), 1.0, max(gSmooth, gIce)) + d.y * SR) * (s / U);
    t += s;
  }
  vec3 q = p + uLit.xyz * t;
  if (any(lessThan(q, uBoxMin)) || any(greaterThan(q, uBoxMax))) {
    // Outside the domain: carry on along the sun ray to where it enters the box,
    // so cloud shadows run on past the domain edge.
    vec3 inv = 1.0 / (uLit.xyz + 1e-5);
    vec3 a = (uBoxMin - q) * inv;
    vec3 b = (uBoxMax - q) * inv;
    vec3 lo = min(a, b);
    vec3 hi = max(a, b);
    float t0 = max(max(lo.x, lo.y), lo.z);
    if (t0 < 0.0 || t0 > min(min(hi.x, hi.y), hi.z)) return tau;
    q += uLit.xyz * (t0 + 1.0);
  }
  vec3 uq = (q - uBoxMin) / (uBoxMax - uBoxMin);
  if (all(greaterThanEqual(uq, vec3(0.0))) && all(lessThanEqual(uq, vec3(1.0)))) tau += lightVol(uq).x;
  return tau;
}

/** Rainbow colour for the angle from the point opposite the sun, degrees (red outside, violet inside). */
vec3 bowAt(float a) {
  // Primary near 41.5, the fainter reversed secondary near 52, a brighter sky inside and a darker gap between.
  vec3 p = exp(-pow((a - vec3(42.1, 41.3, 40.4)) / vec3(0.62, 0.55, 0.60), vec3(2.0)));
  vec3 q = exp(-pow((a - vec3(50.6, 51.8, 53.2)) / vec3(1.0, 0.95, 1.0), vec3(2.0)));
  return p * vec3(1.0, 0.82, 0.95) + 0.09 * q + vec3(0.10) * (1.0 - smoothstep(37.0, 41.0, a));
}

float sampleLod(float dist, float U) {
  // Pixel footprint grows with distance and field of view.
  return log2(max((max(dist, 0.2 * U) / U) * 2.0 * uTanHalfFov / (uRes.y * uGrid) / 0.0154, 1.0));
}

${DAYLIGHT_GLSL}
/** Rain seen up close: three depth layers of slanted, falling drops with soft tails. */
float rainStreaks(vec2 fc, float amt) {
  float acc = 0.0;
  vec2 uv = fc / uRes.y;
  for (int k = 0; k < uN3; k++) {
    float fk = float(k);
    // Far layers: finer, shorter streaks.
    vec2 sc = vec2(60.0 + 60.0 * fk, 3.5 + 2.0 * fk);
    vec2 w = vec2(uv.x + uv.y * 0.10 + fk * 0.37, uv.y + uStreak * (2.4 - 0.5 * fk) + fk * 0.51) * sc;
    // De-synchronise columns so no bands form.
    w.y += hash(vec3(floor(w.x), fk, 5.0)) * 9.0;
    vec2 cell = floor(w);
    vec2 f = fract(w);
    float h = hash(vec3(cell, fk * 7.0 + 1.0));
    float h2 = hash(vec3(cell, fk * 7.0 + 2.0));
    float h3 = hash(vec3(cell, fk * 7.0 + 3.0));
    // Fewer drops in light rain.
    float on = step(1.0 - clamp(amt * 0.4, 0.0, 0.7), h);
    float len = 0.5 + 0.45 * h3;
    float body = (1.0 - smoothstep(0.0, 0.045 + 0.015 * (2.0 - fk), abs(f.x - (0.15 + 0.7 * h2))))
      * smoothstep(0.0, 0.1, f.y) * (1.0 - smoothstep(len - 0.35, len, f.y));
    acc += on * body * (1.0 - 0.3 * fk);
  }
  return acc;
}

/** Landscape: paddocks, crop rows, hedgerow / woodland, with detail fading out by distance. */
vec3 landAlbedo(vec2 q, float dist) {
  float fo = exp(-dist * 0.06);
  // Rotate + warp: irregular paddock boundaries.
  q = mat2(0.92, -0.39, 0.39, 0.92) * q
    + 0.3 * vec2(nz(vec3(q * 0.9, 21.0)), nz(vec3(q * 0.9, 22.0))) - 0.15;
  vec2 cell = floor(q * 2.2);
  float h1 = hash(vec3(cell, 1.0));
  float h2 = hash(vec3(cell, 5.0));
  float h3 = hash(vec3(cell, 9.0));
  // Pasture to ripe crop, then bare / dry paddocks.
  vec3 a = mix(vec3(0.115, 0.155, 0.055), vec3(0.23, 0.205, 0.095), smoothstep(0.35, 0.65, h1));
  a = mix(a, vec3(0.20, 0.145, 0.085), smoothstep(0.78, 0.95, h2));
  a *= (0.85 + 0.3 * nz(vec3(q * 0.35, 3.0))) * (0.92 + 0.16 * h3);
  float rows = 0.5 + 0.5 * sin(dot(q, vec2(cos(h1 * 6.0), sin(h1 * 6.0))) * 42.0);
  a *= 1.0 - 0.08 * fo * rows * step(0.5, hash(vec3(cell, 13.0)));
  float tr = smoothstep(0.60, 0.78, nz(vec3(q * 1.6, 7.0)) * 0.6 + nz(vec3(q * 6.0, 8.0)) * 0.4);
  a = mix(a, vec3(0.045, 0.085, 0.035) * (0.7 + 0.6 * nz(vec3(q * 22.0, 2.0))), tr * (0.45 + 0.55 * fo));
  a *= 0.9 + 0.2 * mix(1.0, nz(vec3(q * 60.0, 4.0)), fo);
  // Paddocks melt into one muted tone with distance.
  a = mix(vec3(0.115, 0.125, 0.06), a, 0.18 + 0.82 * exp(-dist * 0.045));
  return mix(vec3(dot(a, vec3(0.33))), a, 0.84);
}

/** Grass, tussocks and bare soil near the viewer, from metres down to blades; each scale fades before it aliases. */
${DAMAGE_PATH_GLSL}
vec3 nearGround(vec3 a, vec2 m, float dist, float slope) {
  float foot = dist * 2.0 * uTanHalfFov / (uRes.y * uGrid) / sqrt(max(slope, 0.004));
  float k0 = 1.0 - smoothstep(4.0, 14.0, foot);
  float k1 = 1.0 - smoothstep(0.5, 2.0, foot);
  float k2 = 1.0 - smoothstep(0.08, 0.4, foot);
  float k3 = 1.0 - smoothstep(0.02, 0.09, foot);
  float n0 = nz(vec3(m * 0.045, 41.0)) - 0.5;
  float n1 = k1 > 0.0 ? nz(vec3(m * 0.6, 42.0)) - 0.5 : 0.0;
  float n2 = k2 > 0.0 ? nz(vec3(m * 3.7, 43.0)) - 0.5 : 0.0;
  float n3 = k3 > 0.0 ? nz(vec3(m * vec2(23.0, 17.0), 44.0)) - 0.5 : 0.0;
  float k15 = 1.0 - smoothstep(0.2, 0.9, foot);
  if (k15 > 0.0) n1 = n1 * 0.7 + (nz(vec3(m * 1.5 + 9.0, 45.0)) - 0.5) * 0.5 * k15;
  if (k3 > 0.0) n2 = n2 * 0.7 + (nz(vec3(m * 9.0, 46.0)) - 0.5) * 0.6;
  // Dry straw in the open patches, darker green in the tussocks.
  a = mix(a, vec3(0.235, 0.195, 0.10), clamp(n0 * k0 * 1.6 + n1 * k1 * 0.5, 0.0, 0.6));
  return a * max(1.0 + 0.5 * n0 * k0 + 0.7 * n1 * k1 + 0.9 * n2 * k2 + 1.1 * n3 * k3, 0.15);
}

/** Water-laden shade filters red out: pull a colour toward turquoise by k. */
vec3 turquoise(vec3 c, float k) {
  return mix(c, dot(c, vec3(0.3, 0.55, 0.15)) * vec3(0.68, 1.12, 0.98), k);
}

vec2 glowCell(int i, int j) {
  int n = j * 16 + i;
  vec4 v = uGlow[n >> 1];
  return (n & 1) == 0 ? v.xy : v.zw;
}

/** Light of all flashes at p. soak: how much cloud there is on the way to swallow it, 0 clear air, 1 inside the cloud. */
vec3 flashLightAt(vec3 p, float soak) {
  vec3 fl = vec3(0.0);
  float U = max(uUnit, 1.0);
  if (uGlowOn > 0.0) {
    vec2 q = clamp((p.xz - uBoxMin.xz) / (uBoxMax.xz - uBoxMin.xz) * 16.0 - 0.5, 0.0, 14.999);
    ivec2 i = ivec2(q);
    vec2 f = q - vec2(i);
    vec2 g = mix(mix(glowCell(i.x, i.y), glowCell(i.x + 1, i.y), f.x), mix(glowCell(i.x, i.y + 1), glowCell(i.x + 1, i.y + 1), f.x), f.y);
    if (g.x > 0.002) {
      float dh = (p.y - uBoxMin.y) / U - g.y / g.x;
      fl += uGlowHue * g.x * uLtn * 0.3 / (1.0 + dh * dh * 0.9);
    }
  }
  for (int s = 0; s < uN4; s++) {
    float FI = uFI[s] * uLtn;
    if (FI < 0.01) continue;
    float near = 0.0;
    for (int k = 0; k < uN6; k++) {
      vec4 lp = uLP[s * 6 + k];
      vec3 v = (p - lp.xyz) / U;
      float d2 = dot(v, v);
      // A bright heart where the channel runs, and a dim glow that lingers for some km round it.
      near += lp.w * (0.75 * exp(-sqrt(d2) * 1.3 * soak) / (0.10 + d2) + uFW[s] / (1.0 + d2 * 0.4));
    }
    fl += uBC[s] * (near * FI);
  }
  // Eased in below what the picture can hold, all three colours alike. Only right at the channel does it turn pale.
  float top = max(fl.r, max(fl.g, fl.b));
  if (top < 1e-4) return fl;
  float full = 1.0 - exp(-top / uFlashCap);
  return mix(fl / top, vec3(0.9, 0.95, 1.0), 0.3 * full * full) * uFlashCap * full;
}

${TORNADO_UNIFORMS_GLSL}`;

/**
 * The big passes fill two pictures, but write them as one of whole numbers, which unpackFragment takes apart.
 * On Windows the browser builds a shader in the background for one output only. With two it builds it again at the
 * first draw, and for those ten to thirty seconds no page can draw anything.
 */
const packedMain = (main: string, packed: string) => `
layout(location = 0) out highp uvec4 oPacked;
#define main fillBoth
${main}
#undef main
void main() {
  fillBoth();
  oPacked = ${packed};
}
`;
const HALVES = (a: string, b: string) => `uvec4(packHalf2x16(${a}.xy), packHalf2x16(${a}.zw), packHalf2x16(${b}.xy), packHalf2x16(${b}.zw))`;

/** Takes a packed picture apart. uFar: the second one is a distance, kept whole because half floats stop at 65 km. */
export const unpackFragment = /* glsl */ `
precision highp float;
precision highp usampler2D;
uniform usampler2D uPacked;
uniform bool uFar;
layout(location = 0) out vec4 a;
layout(location = 1) out vec4 b;
void main() {
  uvec4 p = texelFetch(uPacked, ivec2(gl_FragCoord.xy), 0);
  a = vec4(unpackHalf2x16(p.x), unpackHalf2x16(p.y));
  b = uFar ? vec4(uintBitsToFloat(p.z), 0.0, 0.0, 1.0) : vec4(unpackHalf2x16(p.z), unpackHalf2x16(p.w));
}
`;

export const tornadoFragmentShader = /* glsl */ `${shaftCommon}
/** Light and see-through share. */
vec4 o;
/** Distance in metres. */
vec4 oB;
${packedMain(TORNADO_GLSL, "uvec4(packHalf2x16(o.xy), packHalf2x16(o.zw), floatBitsToUint(oB.x), 0u)")}`;

/** Land and sky behind the clouds, at the size of the march and with the same rays. */
export const shaftBackFragmentShader = /* glsl */ `${shaftCommon}
/** Colour behind the clouds; alpha is the first step of the march (0.5 when it starts inside cloud or rain). */
vec4 o;
/**
 * Sky just above the horizon in this direction: the colour distant cloud fades to. Alpha is the
 * distance to the ground in storm units (3e4 for sky, below 0 over moving water), so only this pass has to look for the hills.
 */
vec4 oH;
${LAND_GLSL}${GROWTH_GLSL}${LAND_SHADE_GLSL}${SEA_GLSL}${HAIL_GLSL}
${packedMain(`void main() {
  float U = max(uUnit, 1.0);
  vec2 uv = ((gl_FragCoord.xy + uJit) * 2.0 - uRes) / uRes.y;
  vec3 rd = normalize(uB * vec3(uv * uTanHalfFov, 1.0) + 1e-5);
  vec3 ro = uCam;

  vec3 inv = 1.0 / rd;
  vec3 t0 = (uBoxMin - ro) * inv;
  vec3 t1 = (uBoxMax - ro) * inv;
  vec3 mn = min(t0, t1);
  vec3 mx = max(t0, t1);
  float tn = max(max(mn.x, mn.y), max(mn.z, 0.0));
  float tf = min(min(mx.x, mx.y), mx.z);

  float tg = landHit(ro, rd);
  // From a beach the waves can stand taller than the viewer, before the sky and whatever lies beyond.
  bool low = uLandK.x > 0.5 && uSeaK.x > 0.08 && ro.y - uBoxMin.y < uSeaK.x;
  bool overSea = uLandK.x > 0.5 && uSeaK.x > 0.0 && tg < 1e8;
  if (overSea) overSea = shoreAt(ro.xz + rd.xz * tg, 4.0) > 8.0;
  if (low || overSea) tg = seaHit(ro, rd, tg, low);

  // Turquoise peaks with the sun 5-25 deg up.
  float tqSun = mix(0.4, 1.0, smoothstep(0.0, 0.1, uSun.y) * (1.0 - smoothstep(0.35, 0.7, uSun.y)))
    * smoothstep(-0.1, 0.08, uSun.y);
  vec3 span = uBoxMax - uBoxMin;

  bool land = tg < 1e8;
  vec4 lm = vec4(0.0);
  vec4 lb = vec4(0.0);
  vec4 sm = vec4(0.0);
  vec3 gn = vec3(0.0, 1.0, 0.0);
  /** Slope of the water. */
  vec3 wn = gn;
  float water = 0.0;
  float shore = -1e4;
  float wetTo = 0.0;
  float foam = 0.0;
  float crest = 0.0;
  if (land && uLandK.x > 0.5) {
    vec2 g0 = ro.xz + rd.xz * tg;
    float f0 = tg * 2.0 * uTanHalfFov / (uRes.y * uGrid);
    lb = landBAt(g0);
    shore = shoreAt(g0, f0);
    if (uSeaK.x > 0.0 && shore > -60.0) {
      sm = seaMapAt(g0, 0.0);
      wetTo = 0.6 + 6.0 * min(sm.x, 3.0);
      float run = shore < 10.0 ? swash(g0, sm) : 0.0;
      float w = max(0.35, f0 * 1.5);
      water = smoothstep(-w, w, shore + run);
      if (water > 0.0) {
        float fc = max(-rd.y, 0.004);
        vec2 al = normalize(rd.xz + 1e-6) * f0 / fc;
        Sea s = seaAt(g0, shore, sm, vec2(-al.y, al.x) * fc, al);
        wn = normalize(vec3(-s.slope.x, 1.0, -s.slope.y));
        // Never the far side of a wave.
        wn = normalize(wn - rd * max(dot(wn, rd) + 0.01, 0.0));
        foam = s.foam;
        crest = s.crest;
      }
    }
    lm = landAt(g0);
    gn = landNormal(g0, f0, water);
  }

  // Sky colours this pixel needs: the haze in front of the clouds, then the open sky, or for land
  // its mirror image and the fog on the horizon.
  vec3 skyC[3];
  int nSky = land ? 3 : 2;
  for (int i = 0; i < nSky; i++) {
    vec3 d = i == 0 ? normalize(vec3(rd.x, 0.03, rd.z)) : (i == 1 ? vec3(rd.x, abs(rd.y), rd.z) : normalize(vec3(rd.x, 0.02, rd.z)));
    if (i == 1 && !land) d = rd;
    if (i == 1 && water > 0.0) {
      // Far off the waves are too small to see one by one, but those facing the viewer still mirror higher sky.
      d = reflect(rd, wn);
      d.y = abs(d.y) + 0.10 * smoothstep(0.0, 8.0, length(uWind.xy)) * smoothstep(0.05, 0.0, -rd.y);
      d = normalize(d);
    }
    skyC[i] = sky(d, i == 1 ? 1.0 : 0.0);
  }

  vec3 back;
  if (land) {
    vec3 gp = ro + rd * tg;
    vec3 gpl = toLocal(gp);
    float tgU = tg / U;
    float foot0 = tg * 2.0 * uTanHalfFov / (uRes.y * uGrid);
    // How squarely the ray meets the ground: what -rd.y is on a plain.
    float face = max(-dot(rd, gn), 0.0);
    vec3 alb;
    float peakSnow = 0.0;
    if (uLandK.x > 0.5) {
      alb = groundColour(gp, lm, lb, shore, wetTo, gn, foot0 / sqrt(sqrt(max(face, 0.004))), tg, peakSnow);
    } else {
      alb = nearGround(landAlbedo(gpl.xz, tgU), gp.xz, tg, face);
    }
    if (uPathN > 1) {
      // Crops flattened and soil laid bare, in streaks and patches, worst along the middle.
      vec4 blow = damageAt(gpl.xz);
      blow.x *= 1.0 - water;
      if (blow.x > 26.0) {
        float fine = 1.0 - smoothstep(0.1, 0.7, foot0 / sqrt(max(face, 0.004)));
        float patchy = 0.6 * nz(vec3(gp.xz * 0.018, 71.0)) + 0.4 * nz(vec3(gp.xz * 0.11, 72.0));
        // Grass and crops pressed flat show their pale side.
        float flat_ = smoothstep(27.0, 42.0, blow.x) * (0.5 + 0.7 * patchy);
        float lum = dot(alb, vec3(0.3, 0.55, 0.15));
        alb = mix(alb, lum * vec3(1.45, 1.28, 0.86), 0.55 * min(flat_, 1.0));
        float hurt = smoothstep(33.0, 74.0, blow.x);
        float bare = smoothstep(0.15, 0.6, hurt * (0.55 + 0.9 * patchy));
        float grit = 0.85 + 0.3 * nz(vec3(gp.xz * 1.7, 73.0));
        // From EF3 on the topsoil itself goes, down to dark wet clods; EF5 leaves nothing.
        float scour = smoothstep(58.0, 88.0, blow.x + 16.0 * (patchy - 0.5));
        vec3 soil = mix(vec3(0.150, 0.110, 0.074), vec3(0.088, 0.060, 0.041), scour) * grit;
        // Suction spots inside the core circle round it while it moves on, and draw loop after loop.
        float edge = abs(blow.z);
        if (edge < 1.0 && blow.x > 44.0) {
          float loops = blow.y + 0.9 * sqrt(1.0 - edge * edge) + 0.30 * patchy + 0.10 * blow.z;
          float px = foot0 / sqrt(max(face, 0.004)) / (blow.w * U);
          float arc = 0.5 + 0.5 * sin(loops * 17.0);
          soil *= 1.0 + (0.8 * arc * arc - 0.36) * (0.4 + 1.2 * patchy) * smoothstep(44.0, 62.0, blow.x) * (1.0 - smoothstep(0.08, 0.24, px));
          bare = min(1.0, bare * (0.8 + 0.4 * arc));
        }
        alb = mix(alb, soil, max(0.88 * bare, 0.96 * scour));
        // Splinters, straw and leaves lie all over.
        if (fine > 0.0) {
          vec2 g = gp.xz;
          float bits = smoothstep(0.84, 0.90, nz(vec3(g.x * 2.0 + g.y * 1.1, g.y * 17.0 - g.x * 9.0, 74.0)))
            + smoothstep(0.84, 0.90, nz(vec3(g.x * 15.0 - g.y * 4.0, g.y * 2.1 + g.x * 0.6, 75.0)))
            + smoothstep(0.88, 0.93, nz(vec3(g.x * 11.0 + g.y * 12.0, (g.x - g.y) * 1.6, 76.0)));
          alb = mix(alb, vec3(0.27, 0.215, 0.14) * (0.5 + 0.9 * patchy) * grit, 0.7 * min(bits, 1.0) * fine * smoothstep(33.0, 50.0, blow.x) * (1.0 - 0.6 * scour));
        }
      }
    }
    vec3 guv = (gp - uBoxMin) / span;
    float inB = step(abs(guv.x - 0.5), 0.496) * step(abs(guv.z - 0.5), 0.496);
    guv.xz = clamp(guv.xz, 0.004, 0.996);
    // Ground under the rain shaft is wet, and hollows in the wettest paddocks flood.
    float wet = clamp(pack(vec3(guv.x, guv.y + 0.004, guv.z), 0.0).b * uFieldGain * uRain * 1.8, 0.0, 1.0) * inB;
    float pond = smoothstep(0.80, 0.86, nz(vec3(gpl.xz * 0.22, 11.0))) * (1.0 - smoothstep(25.0, 60.0, tgU))
      * smoothstep(0.1, 0.5, wet) * smoothstep(0.985, 0.998, gn.y);
    vec4 cv = texture(uCover, guv.xz);
    vec2 ice = texture(uCover, clamp(guv.xz + uHailAt.xy, 0.004, 0.996)).ba;
    // Ground stays damp where rain has fallen.
    wet = max(wet, 0.45 * smoothstep(0.03, 0.6, cv.r));
    float foot = foot0 / sqrt(max(face, 0.004));
    if (ice.y > 0.004) {
      vec4 hs = hailOnGround(uHailAt.zw + rd.xz * tg, gp.xz, rd, foot0, foot, ice.x, ice.y);
      alb = mix(alb, hs.rgb, hs.a);
      // Meltwater darkens the soil between the stones.
      wet = max(wet, 0.5 * ice.y * (1.0 - hs.a));
    }
    // Snow: fills the hollows first, then everything; drifts and glints show up close.
    float depth = cv.g * 0.1;
    float cov = peakSnow;
    if (depth > 0.0004) {
      float pn = mix(0.5 * nz(vec3(gp.xz * 0.32, 61.0)) + 0.3 * nz(vec3(gp.xz * 2.3, 62.0)) + 0.2 * nz(vec3(gp.xz * 0.02, 63.0)),
        0.5, smoothstep(0.4, 3.0, foot));
      cov = max(cov, smoothstep(pn * 0.8, pn * 0.8 + 0.28, depth / 0.032));
      float rip = nz(vec3(gp.x * 0.22 + gp.z * 0.1, gp.z * 0.95 - gp.x * 0.3, 64.0)) - 0.5;
      float gran = foot < 0.05 ? (nz(vec3(gp.xz * 26.0, 65.0)) - 0.5) * (1.0 - smoothstep(0.01, 0.05, foot)) : 0.0;
      vec3 sn = vec3(0.60, 0.635, 0.70) * (1.0 + 0.16 * rip * (1.0 - smoothstep(1.0, 6.0, foot)) + 0.12 * gran);
      // Trees and hedges keep a dark, dusted look in the distance.
      sn = mix(sn, alb * 1.6 + 0.10, smoothstep(0.06, 0.02, dot(alb, vec3(0.33))) * 0.55 * smoothstep(1.0, 6.0, foot));
      alb = mix(alb, sn, cov);
      wet *= 1.0 - cov;
    }
    alb = mix(alb, alb * 0.5, wet);
    alb = mix(alb, vec3(0.02, 0.03, 0.04), pond);
    // Open water: nearly black from above, turquoise to sand over the shallows; the rest of its colour is mirrored sky.
    if (water > 0.0) {
      float depth = max(shore, 0.0) / SHELF;
      vec3 body = mix(vec3(0.052, 0.120, 0.112), vec3(0.010, 0.030, 0.044), 1.0 - exp(-depth * 0.45));
      body = mix(alb * vec3(0.62, 0.74, 0.70), body, 1.0 - exp(-depth * 1.6));
      // Light shines through the tops of the waves.
      body += vec3(0.002, 0.015, 0.014) * crest * crest * crest * min(sm.x, 3.0);
      vec3 froth = vec3(0.54, 0.58, 0.60) * (0.72 + 0.28 * grm(gp.xz, 3.0, foot).g + 0.12 * grm(gp.xz, 11.0, foot).a);
      alb = mix(alb, mix(body, froth, foam), water);
      cov *= 1.0 - water;
      wet *= 1.0 - water;
      pond *= 1.0 - water;
    }
    gLod = sampleLod(tg, U);
    float sh = exp(-ltau(gp + vec3(0.0, 0.02 * U, 0.0)));
    // How much sky this patch of ground sees.
    vec2 over = lightVol(vec3(guv.x, guv.y + 0.0086, guv.z)).yz * SC * uDens * 1.4;
    float skyVis = mix(1.0, mix(exp(-over.x), exp(-over.y), 0.5), inB);
    vec3 ambG = turquoise(ambC() * 0.8 * (0.38 + 0.62 * skyVis), uTurq * tqSun * (1.0 - skyVis) * 0.6);
    // Cloud soaks the blue out of the skylight but lets a good share of the sunlight through as soft grey
    // light, so overcast land is flat and pale, and only a deep storm turns it dark.
    float gl0 = dot(ambG, vec3(0.25, 0.6, 0.15));
    ambG = mix(gl0 * vec3(0.96, 1.0, 1.06), ambG, 0.25 + 0.45 * skyVis);
    ambG += mix(vec3(1.0), sunTint(uSun.y), 0.35) * sunInt(uSun.y) * max(uSun.y, 0.0) * 0.15 * inB * (1.0 - skyVis) / (1.0 + 0.30 * over.x);
    // Light bouncing between snow and cloud brightens both.
    ambG *= 1.0 + 0.45 * cov;
    // Twilight still lights the land for a while after the sun has gone.
    ambG += vec3(0.075, 0.075, 0.11) * smoothstep(-0.2, 0.0, uSun.y) * (1.0 - smoothstep(0.0, 0.15, uSun.y)) * (0.3 + 0.7 * skyVis);
    float sunOn = max(uSun.y, 0.0);
    if (uLandK.x > 0.5) {
      // Slopes turned to the sun are brighter, and hills throw shadows.
      sunOn = max(dot(mix(gn, wn, water), uSun), 0.0) * smoothstep(-0.02, 0.02, uSun.y);
      if (sunOn > 0.0 && sh > 0.02) sunOn *= landSun(gp, foot0);
      ambG *= 0.62 + 0.38 * gn.y * gn.y;
    }
    vec3 g = alb * (ambG + sunC() * sunOn * sh * vis(gp.y) * 0.18);
    if (cov > 0.4 && foot < 0.03 && uSun.y > 0.02) {
      // Sun glints on single crystals.
      float gl = step(0.9965, hash(vec3(floor(gp.xz * 55.0), floor(dot(rd, vec3(40.0))))));
      g += sunC() * gl * sh * cov * 0.09 * (1.0 - smoothstep(0.008, 0.03, foot));
    }
    // Wet ground and water mirror the sky at grazing views.
    float fr = 0.02 + 0.98 * pow(1.0 - clamp(water > 0.5 ? max(-dot(rd, wn), 0.0) : face, 0.0, 1.0), 5.0);
    float rfl = max(wet * 0.55, pond);
    // Under the storm it is the grey cloud that is mirrored, not blue sky.
    vec3 mir = skyC[1];
    // Nor the glow round the sun, which the cloud hides. Some of the colour low in the sky does get in from the side.
    vec3 dull = min(mir, skyC[2] * 1.1);
    dull = mix(vec3(dot(dull, vec3(0.25, 0.6, 0.15))) * vec3(0.95, 1.0, 1.06), dull, 0.4);
    mir = mix(dull, mir, skyVis * skyVis);
    g = mix(g, mir * 0.9 * mix(0.4, 1.0, skyVis),
      clamp(rfl * (0.15 + 1.3 * fr) + 0.04 * fr, 0.0, 1.0) * (1.0 - water));
    if (water > 0.0) {
      // Ruffled water never mirrors fully at a grazing look: the waves tilt toward the viewer.
      vec3 w = mix(g, mir * mix(0.32, 1.0, skyVis), (0.03 + 0.72 * fr) * (1.0 - foam));
      // The sun breaks up into a glittering path.
      vec3 hv = normalize(uSun - rd);
      float gloss = mix(240.0, 60.0, smoothstep(0.3, 6.0, foot));
      w += sunC() * pow(max(dot(wn, hv), 0.0), gloss) * sh * vis(gp.y) * smoothstep(0.0, 0.05, uSun.y) * 0.22 * (1.0 - foam);
      g = mix(g, w, water);
    }
    g += alb * vec3(0.62, 0.74, 1.0) * uMoonK * 0.06 * (1.0 - smoothstep(-0.2, -0.06, uSun.y))
      * smoothstep(0.0, 0.3, uMoon.y) * skyVis;
    g += alb * flashLightAt(gp + vec3(0.0, 0.25 * U, 0.0), 0.3) * 3.0;
    float fogK = 0.018 * (0.4 + uHaze);
    vec3 fogC = skyC[2];
    float under = (1.0 - skyVis) * exp(-tgU * 0.05);
    fogC = mix(fogC, vec3(dot(fogC, vec3(0.25, 0.6, 0.15))) * vec3(0.40, 0.42, 0.45), under);
    back = mix(g, fogC, 1.0 - exp(-tgU * fogK));
  } else {
    // No always-on hills — clear sky only.
    back = skyC[1] + sunDisc(rd);
  }

  float inside = 1.0;
  float te = min(tf, tg);
  if (tf > tn && te > tn && tn <= 0.0) {
    gLod = land ? sampleLod(tg, U) : sampleLod(tn, U);
    float dt = max((te - tn) / float(uSteps), 0.22 * U);
    vec2 d0 = thick(ro + rd * dt * 0.25, 0.0);
    if (d0.x * SC * uDens + d0.y * SR > 0.05) inside = 0.5;
  }
  o = vec4(back, inside);
  // Below 0 where the water moves, so the resolve pass follows it instead of averaging the waves away.
  float moving = uClim.z > 0.5 && uSeaK.x > 0.0 && uLandK.x > 0.5 && shore > -wetTo - 2.0 ? -1.0 : 1.0;
  oH = vec4(skyC[0], land ? min(tg / U, 3e4) * moving : 3e4);
}`, HALVES("o", "oH"))}`;

/** The march through cloud and rain, over what the pass above drew. */
export const shaftFragmentShader = /* glsl */ `${shaftCommon}
uniform sampler2D uBack;
uniform sampler2D uHazeSky;
/** The tornado pass: light and see-through share, and distance in metres. */
uniform sampler2D uTorTex;
uniform sampler2D uTorDist;

vec4 o;
/** Light that gets through to each lightning slot. */
vec4 oB;
/** How far along a ray the channel from a to a + ab is, where the two come closest: what lies before that hides it. */
float boltAhead(vec3 a, vec3 ab, vec3 ro, vec3 rd) {
  vec3 w = ro - a;
  float b = dot(rd, ab);
  float c = max(dot(ab, ab), 1.0);
  float s = clamp((dot(ab, w) - b * dot(rd, w)) / max(c - b * b, 1e-4 * c), 0.0, 1.0);
  return dot(a + ab * s - ro, rd);
}

${packedMain(`void main() {
  float U = max(uUnit, 1.0);
  float G = clamp(uGreen, 0.0, 1.0);
  vec2 uv = ((gl_FragCoord.xy + uJit) * 2.0 - uRes) / uRes.y;
  vec3 rd = normalize(uB * vec3(uv * uTanHalfFov, 1.0) + 1e-5);
  vec3 ro = uCam;

  vec3 inv = 1.0 / rd;
  vec3 t0 = (uBoxMin - ro) * inv;
  vec3 t1 = (uBoxMax - ro) * inv;
  vec3 mn = min(t0, t1);
  vec3 mx = max(t0, t1);
  float tn = max(max(mn.x, mn.y), max(mn.z, 0.0));
  float tf = min(min(mx.x, mx.y), mx.z);

  ivec2 at = ivec2(gl_FragCoord.xy);
  // Distance to the ground, hills included, from the land pass.
  float tg = texelFetch(uHazeSky, at, 0).a;
  float moving = tg < 0.0 ? -1.0 : 1.0;
  tg = abs(tg);
  bool land = tg < 2.9e4;
  tg = land ? tg * U : 1e9;

  float boltT[4];
  float boltDepth[4];
  for (int i = 0; i < 4; i++) {
    boltT[i] = 1.0;
    boltDepth[i] = 1e9;
    if (uFI[i] * uLtn < 0.02) continue;
    float td = boltAhead(uFA[i], uFB[i] - uFA[i], ro, rd);
    if (td > 0.0) boltDepth[i] = td;
  }

  // Turquoise peaks with the sun 5-25 deg up.
  float tqSun = mix(0.4, 1.0, smoothstep(0.0, 0.1, uSun.y) * (1.0 - smoothstep(0.35, 0.7, uSun.y)))
    * smoothstep(-0.02, 0.2, uSun.y);
  vec3 span = uBoxMax - uBoxMin;

  vec4 bk = texelFetch(uBack, at, 0);
  vec3 back = bk.rgb;
  gLod = sampleLod(land ? tg : tn, U);

  vec3 col = vec3(0.0);
  float T = 1.0;
  float te = min(tf, tg);
  float hw = 0.0;
  float ht = 0.0;
  float hy = 0.0;
  // Rain along the first 2.5 units of the ray; drives the close-up streaks.
  float nr = 0.0;
  if (tf > tn && te > tn) {
    float dt = max((te - tn) / float(uSteps), 0.22 * U);
    // The pattern itself moves every frame, so its shape averages out too. A ray that starts inside
    // rain or cloud takes half steps from the first one, and must be offset by half steps as well.
    // Even over the rays next to each other in this frame, over the pixels of a block, and over the frames.
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uDither + 0.25 * mod(uCell.x * 2.0 + uCell.y * 3.0, 4.0));
    float inside = bk.a;
    // Hop over empty air by at most one coarse texel, so thin cloud is never jumped.
    /** Width of a pixel of the march, for each metre of distance. */
    float pixel = 2.0 * uTanHalfFov / (uRes.y * uGrid);
    vec3 cell = span / vec3(textureSize(uTex, 2));
    float least = min(cell.x, min(cell.y, cell.z));
    float hop = clamp(0.6 * least, dt, dt * 3.0);
    // Where there is cloud near but not right here, by no more than one cell of the grid.
    float skip = clamp(0.25 * least, 0.2 * U, dt);
    float t = tn + dt * inside * ign;
    vec3 S = sunC();
    // 1 at sunrise and sunset, when no light is white.
    float dusk = duskK(uSun.y);
    // A face of a cloud turned to the viewer is lit by the sky behind the viewer: gold or rose across from a low sun,
    // blue and darker in front of it.
    float sunSide = dot(rd.xz, normalize(uSun.xz + 1e-4));
    vec3 lowSky = max(uSkyRound - uSkyToSun * sunSide * 0.5, 0.0);
    // Once the sun is well down the moon takes its place, and lights the clouds just as the sun does, only dimmer.
    bool moonlit = uLit.w > 0.0;
    // The same light for the whole cloud: a low sun is redder at the foot of it than on top.
    bool steady = moonlit || uSun.y > 0.46;
    float level = moonlit ? 0.8 : 0.0;
    float cs = dot(rd, uLit.xyz);
    // The sky low over the horizon on this side.
    vec3 horizon = texelFetch(uHazeSky, at, 0).rgb;
    // Some of the sky behind a cloud comes through it as well.
    vec3 skyBehind = mix(horizon, mix(uSkyFar, uSkyNear, (0.5 + 0.5 * sunSide) * (0.5 + 0.5 * sunSide)), smoothstep(0.0, 0.25, rd.y));
    lowSky = mix(lowSky, skyBehind * 0.38, 0.42);
    vec3 amb = uSkyTop + lowSky;
    float rainAm = 0.6 + 0.3 * dusk;
    float tauP = 0.0;
    vec2 tuP = vec2(0.0);
    // Sunlit air: light shafts between clouds, glow toward the sun.
    // Sunlit haze, less of it with a low sun so the cloud keeps its contrast against the glow.
    float airK = mix(0.55, 1.0, smoothstep(0.1, 0.4, uSun.y)) * (hg(cs, 0.65) * 0.9 + 0.02) * 0.0022 * uHaze;
    // A softer forward lobe (g 0.8, more back-scatter): a tight one reads as polished silver edges.
    float ph0 = mix(hg(cs, 0.8), hg(cs, -0.3), 0.3)
      * (1.0 + (moonlit ? 0.0 : 1.5) * pow(max(cs, 0.0), 9.0) * (1.0 - smoothstep(0.0, 0.4, uSun.y)));
    // The rim of a cloud in front of the moon is silver, never glaring white.
    if (moonlit) {
      ph0 /= 1.0 + 1.6 * ph0;
      S = vec3(0.62, 0.74, 1.0) * uLit.w;
    }
    float ph1 = mix(hg(cs, 0.4), hg(cs, -0.15), 0.25);
    float ph2 = mix(hg(cs, 0.2), hg(cs, -0.075), 0.25);
    float rph = hg(cs, 0.72) * 0.9 + 0.0239;
    // Rainbow: only possible with the sun behind the viewer and lower than about 42 deg.
    bool bowed = uBow > 0.01 && cs < -0.55 && uSun.y > -0.01;
    // The last sample was empty, so a coarse look ahead is worth it.
    bool emp = true;
    // Nor had it more than the faint fringe of a cloud, so the cloud proper is still to be found.
    bool faint = true;
    /** Length of the next step inside a cloud. */
    float walk = 0.25 * U;
    /** Short steps left to take after entering a cloud. */
    int probe = 0;
    // Cloud cut off by the edge of the map begins right there: from outside, that is known to be the last empty place.
    float tPrev = tn > 0.0 ? tn : -1.0;
    // Cloudy rays take shorter steps, so they get twice as many.
    int maxI = uSteps * 2;

    vec4 torC = vec4(0.0, 0.0, 0.0, 1.0);
    float torD = 1e9;
    if (uTorN > 0) {
      torC = texelFetch(uTorTex, ivec2(gl_FragCoord.xy), 0);
      torD = texelFetch(uTorDist, ivec2(gl_FragCoord.xy), 0).r;
    }

    for (int i = 0; i < maxI; i++) {
      if (t > te) break;
      if (t >= torD) {
        // The tornado stands between the last sample and this one.
        col += T * torC.rgb;
        float tw = T * (1.0 - torC.a);
        hw += tw;
        ht += tw * torD;
        hy += tw * max(ro.y + rd.y * torD - uBoxMin.y, 0.0) / U;
        T *= torC.a;
        torD = 1e9;
      }
      vec3 p = ro + rd * t;
      // Short steps near cloud must not use up the steps before the far side of a wide map: the further into them, the
      // more each has to cover.
      float due = min(float(i) / float(uSteps), 1.0);
      due *= due;
      due *= due * (te - t) / float(maxI - i);
      for (int k = 0; k < 4; k++) {
        if (t < boltDepth[k]) boltT[k] = T;
      }
      vec3 uvp = (p - uBoxMin) / span;
      // Air light fades with distance so wide domains do not wash out.
      vec3 air = vec3(0.0);
      // The sky has its own glow round the sun, so clear air adds only a little here, and air in a cloud's shadow
      // takes some away: the light and dark shafts. Faded toward the map's sides, or the box of it shows its corners
      // as lines down a clear sky.
      if (uSun.y > -0.1) air = S * airK * (0.6 * exp(-lightVol(uvp).x) - 0.25) * exp(-t / U * 0.03) * vis(p.y)
        * (1.0 - smoothstep(0.3, 1.0, length(uvp.xz * 2.0 - 1.0)));
      if (emp) {
        // Known to be clear for a while: on in one go, but not so far that the light and dark shafts in the air suffer.
        float free = uClearOn * textureLod(uClear, uvp * uClearBy, 0.0).r * 63.75 * U;
        if (free > 0.0 && (uWrapN == 0 || uvp.y > uWrapSize.y)) {
          float ahead = max(max(min(free, 3.0 * dt), hop), due);
          col += T * air * (ahead / U);
          tPrev = t;
          t += ahead;
          continue;
        }
        // Empty block: skip ahead.
        bool none = dot(pack(uvp, 2.0).rgb, vec3(1.0)) < 0.001;
        if (none || dot(pack(uvp, 1.0).rgb, vec3(1.0)) < 0.002) {
          float ahead = max(none ? hop : skip, due);
          col += T * air * (ahead / U);
          tPrev = t;
          t += ahead;
          continue;
        }
      }
      gLod = sampleLod(t, U);
      gDice = fract(ign * 7.0 + float(i) * 0.618034);
      float c, r, sc, sr, ext;
      float lo = tPrev;
      float hi = t;
      // First a full sample here. Where that enters a cloud: four coarse ones close in on where
      // the cloud starts, for crisp silhouettes, and a last full one samples there.
      bool enter = false;
      for (int k = 0; k < uN2; k++) {
        dens(p, c, r);
        // Extinctions below are per storm unit.
        sc = c * SC * uDens;
        sr = r * SR;
        ext = sc + sr;
        if (k > 0 || !(faint && sc > 0.12 && T > 0.3 && tPrev >= 0.0)) break;
        enter = true;
        // Closer than a pixel is wide there is nothing more to find.
        float close = t * pixel;
        for (int j = 0; j < uN4; j++) {
          if (hi - lo < close) break;
          float m = 0.5 * (lo + hi);
          vec2 d = thick(ro + rd * m, 0.0);
          if (d.x * SC * uDens > 0.12) hi = m;
          else lo = m;
        }
        t = hi;
        p = ro + rd * t;
      }
      float cre = gE;
      float full = gFull;
      float snw = gSn;
      float bmp = gB;
      float crs = gC;
      float upv = gUp;
      float icy = gIce;
      // Thin ice is soft: it needs neither the short steps nor a light probe of its own at every one.
      bool veil = icy > 0.9 && ext < 0.35;
      // What one sees of a cloud lies just under its surface: short steps there, longer ones further in.
      float dts = dt * ((ext > 0.05 && T > 0.4) ? 0.5 : 1.0);
      // Short ones too where a cloud is close: a sheet thinner than a step would be hit by some rays and missed by others.
      if (gFull > 0.02 && (sc < 0.12 || T > 0.7)) dts = min(dts, max(0.2 * U, 0.012 * t));
      // The puffs' small creases may still be empty where the cloud begins. A full step from there would end up
      // somewhere else for each ray, seen as a weave all over the cloud.
      if (enter) {
        walk = max(0.1 * U, t * pixel);
        probe = 4;
      }
      if ((sc > sr || probe > 0) && !veil) {
        dts = min(dts, walk);
        if (sc > 0.12) walk *= 1.7;
      }
      probe--;
      dts = max(dts, due);
      float dtU = dts / U;
      col += T * air * dtU;
      if (t < 2.5 * U) nr += sr * dtU;
      if (ext > 0.002) {
        // Rain-dominated steps mostly reuse the last light probe. Never the first after clear air:
        // the last probe was then far away or not taken at all, and rain in deep shade would shine like metal.
        // Deep in a cloud, where most of the view is already filled, and in soft ice every second one is enough too.
        bool rr = !emp && ((sr > sc * 1.5 && (i % 3) != 0) || ((icy > 0.9 || T < 0.5) && (i & 1) != 0));
        if (!rr) {
          tauP = ltau(p);
          tuP = lightVol((p - uBoxMin) / span).yz;
        }
        // The moon is low for most of the night, and light that level would comb a flat sheet into stripes.
        float tau = mix(tauP, tuP.y * SC * uDens * 0.5, level * gSmooth);
        float v = reaches(p.y, uLit.y);
        float hU = max(p.y - uBoxMin.y, 0.0) / U;
        vec3 Lc = vec3(0.0);
        if (sc > 0.004) {
          vec3 att = mix(vec3(1.0), vec3(1.35, 1.0, 1.12), G) * mix(vec3(1.0), vec3(1.15, 1.0, 0.82), dusk);
          vec3 e1 = exp(-tau * 1.3 * att);
          Lc = ph0 * e1 + 0.75 * ph1 * sqrt(e1) + 0.5 * ph2 * sqrt(sqrt(e1));
        }
        // Cloud overhead and at 45 deg = how much sky this point sees.
        vec3 kk = SC * uDens * 1.4 * mix(vec3(1.0), vec3(1.55, 1.0, 1.15), G);
        vec3 am = amb * (0.2 + 0.8 * mix(exp(-tuP.x * kk), exp(-tuP.y * kk), 0.5));
        // Under an anvil it is dark above, but the light from low down still comes in, most of all when the sun is low.
        am += uSkyUnder * exp(-hU * 0.2);
        am *= 1.0 + 0.3 * upv;
        // Warm bounce from the ground onto cloud bases.
        am += vec3(0.30, 0.27, 0.19) * 0.06 * smoothstep(-0.1, 0.3, uSun.y)
          * exp(-hU * 0.45) * (0.55 + 1.3 * max(-upv, 0.0));
        float ee = uSun.y + sqrt(2.0 * hU * U / EARTH_R);
        vec3 Sv = steady ? S : sunCol(ee);
        // Cloud scatters light so often that the deep orange of a low sun comes out of it paler and pinker.
        Sv = mix(Sv, dot(Sv, vec3(0.3, 0.59, 0.11)) * vec3(1.5, 0.84, 0.66), 0.2 * dusk);
        // Thin ice glows white in the sun; thin drops at a puff's rim do not.
        float pd = mix(1.0, 1.0 - exp(-sc * 1.3), 0.8 * (1.0 - icy));
        // Puffs are bright on the side toward the sun, and dark in the creases between them. Only sunlight does that:
        // in the shade light comes from everywhere, and as strong a relief there would look like rock.
        float relief = mix(1.08, 0.6, cre) * max(1.0 + 1.6 * bmp + 1.5 * crs, 0.45);
        // Low light comes in level, and every puff would stand out like a pebble.
        relief = mix(relief, 1.0, 0.6 * dusk);
        float shade = mix(1.06, 0.88, cre) * (1.0 + 0.2 * bmp + 0.25 * crs);
        vec3 lit = Sv * Lc * v * pd * relief + am * 1.5 * shade;
        // Full sun on a smooth face is far brighter than the picture can hold. Ease it in below white,
        // so the plates and folds of the updraft stay visible there.
        float peak = dot(lit, vec3(0.25, 0.6, 0.15));
        float over = max(peak - 0.55, 0.0);
        lit *= (peak - over + over / (1.0 + over / 0.4)) / max(peak, 1e-4);
        // Once more where it is brightest: the easing evens out just what gives a sunlit puff its shape.
        lit *= mix(1.0, relief, 0.45 * over / (over + 0.35)) * 0.93;
        vec3 Lcl = lit
          * mix(vec3(1.0), vec3(0.88, 1.03, 0.86), G * smoothstep(0.4, 3.5, tau))
          * mix(vec3(1.0), vec3(0.93, 0.98, 1.06), smoothstep(1.5, 6.0, tau));
        // Snow scatters light all ways and soaks up none of it: a white veil, not a grey curtain.
        // Drops soak up next to nothing, and below the base the light comes in from all around the horizon, not only
        // from the cloud overhead: rain is a grey veil, paler toward the ground, and takes the colour of the sky there.
        // Higher up too, where it hangs beside a cloud and not in it, but less: it must not whiten the cloud behind it.
        float under = max(1.0 - smoothstep(uBase, uBase + 1.6, hU), 0.5 * (1.0 - smoothstep(0.03, 0.4, full)));
        vec3 side = horizon * under * mix(0.44, 0.3, clamp(hU / max(uBase, 0.5), 0.0, 1.0));
        vec3 sunny = Sv * exp(-tau * 0.8) * mix(rph * 0.8, 0.075 + 0.35 * hg(cs, 0.5), snw) * v;
        vec3 Lrn = sunny + am * mix(rainAm, 1.3, snw) + side * mix(1.0, 0.5, snw);
        // Between the drops light bounces about until the blue of the sky has evened out to grey, though far rain is
        // seen through blue air. Warm light evens out as well where there is little of it, or dim rain looks like mud;
        // in full evening sun it is stronger than that, and the rain stays golden.
        float grey = dot(Lrn, vec3(0.3, 0.59, 0.11));
        float hue = (Lrn.b - Lrn.r) / max(grey, 1e-4);
        float sunlit = dusk * smoothstep(0.08, 0.5, dot(sunny, vec3(0.3, 0.59, 0.11)) / max(grey, 1e-4));
        // At dusk what falls is gold where the sun reaches it, and in the shade it has the rose and mauve of the sky low
        // down on that side.
        vec3 duskHue = mix(clamp(horizon / max(dot(horizon, vec3(0.3, 0.59, 0.11)), 1e-4), vec3(0.55), vec3(1.7)), vec3(1.2, 0.87, 1.16), 0.6);
        vec3 calm = grey * mix(vec3(0.97, 1.0, 1.04), duskHue, 0.9 * dusk);
        Lrn = mix(Lrn, calm, mix(hue > 0.0
          ? mix(mix(0.8, 0.4, smoothstep(1.5, 8.0, t / U)), 0.9, dusk) * smoothstep(0.0, 0.3, hue)
          : 0.92 * smoothstep(0.0, 0.12, -hue) * (1.0 - smoothstep(0.25, 0.8, grey * uExp)) * (1.0 - 0.8 * sunlit), 0.55 * dusk * (1.0 - sunlit), snw));
        Lrn *= mix(vec3(1.0), vec3(0.9, 1.03, 0.9), G) * mix(1.0, 0.68 + 0.75 * gFall, 1.0 - snw);
        // Each sunlit drop sends its colour back, so the bow stands only in real, sunlit rain.
        if (bowed && sr > 0.0) Lrn += (1.0 - snw) * Sv * bowAt(degrees(acos(clamp(-cs, -1.0, 1.0)))) * uBow * 0.14 * exp(-tau * 1.1) * v;
        // Patchy: drifting regions of the storm take the turquoise tint.
        vec3 pl = toLocal(p);
        float tq = 0.4 * uTurq * tqSun * clamp(smoothstep(0.8, 4.5, tau) * 0.85 + (sr / ext) * 0.7, 0.0, 1.0)
          * (0.55 + 0.45 * sin(pl.x * 0.62 + pl.z * 0.35 + uTime * 0.01) * sin(pl.z * 0.5 - pl.x * 0.2 + 1.7));
        Lcl = turquoise(Lcl, tq);
        Lrn = turquoise(Lrn, tq * 0.9);
        float media = smoothstep(0.05, 0.2, c + r);
        // The flash models the cloud like any lamp inside it: billows glow, folds stay dark.
        vec3 fl = flashLightAt(p, 1.0) * media * mix(1.35, 0.30, smoothstep(0.15, 0.85, cre)) * (1.0 + 1.4 * bmp);
        vec3 Ls = (sc * gHard * (Lcl + fl) + sr * mix(0.9, 0.95, snw) * (Lrn + fl * 0.6)) / (sc * gHard + sr);
        float a2 = 1.0 - exp(-(sc * gHard + sr) * dtU);
        col += T * Ls * a2;
        float wg = T * a2;
        hw += wg;
        ht += wg * t;
        hy += wg * hU;
        T *= 1.0 - a2;
        if (T < 0.06) {
          // What little is left to see through is more of the same.
          col += max(T - 0.02, 0.0) * Ls;
          hw += max(T - 0.02, 0.0);
          ht += max(T - 0.02, 0.0) * t;
          hy += max(T - 0.02, 0.0) * hU;
          T = min(T, 0.02);
          for (int k = 0; k < 4; k++) {
            if (t < boltDepth[k]) boltT[k] = T;
          }
          break;
        }
      }
      emp = ext <= 0.002 && probe <= 0;
      faint = sc <= 0.12 && probe <= 0;
      tPrev = t;
      t += dts;
    }
    if (torD < 1e8) {
      col += T * torC.rgb;
      float tw = T * (1.0 - torC.a);
      hw += tw;
      ht += tw * torD;
      hy += tw * max(ro.y + rd.y * torD - uBoxMin.y, 0.0) / U;
      T *= torC.a;
    }
  }

  for (int k = 0; k < 4; k++) {
    if (te < boltDepth[k]) boltT[k] = min(boltT[k], T);
  }

  float tAv = hw > 1e-4 ? ht / hw : 0.0;
  float yAv = hw > 1e-4 ? hy / hw : 0.0;
  float hz = hw > 1e-4 ? 1.0 - exp(-uHaze * 0.035 * (tAv / U) * exp(-max(yAv, 0.0) / 2.2)) : 0.0;
  col = mix(col, texelFetch(uHazeSky, at, 0).rgb * (1.0 - T), hz);
  vec3 c = max(col + back * T, 0.0) * uExp;
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
  // Slight saturation and filmic contrast.
  c = mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, 1.14);
  c = mix(c, c * c * (3.0 - 2.0 * c), 0.2);
  // Lens vignette.
  vec2 vq = uv / vec2(uRes.x / uRes.y, 1.0);
  c *= 1.0 - 0.2 * dot(vq, vq);
  c += (fract(sin(dot(wholePixel(), vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 2.0 / 255.0;
  if (nr > 0.02 && uPaint > 0.5) {
    // Up-close rain: bright streaks by day, near-invisible at night, lit by lightning.
    float rs = rainStreaks(gl_FragCoord.xy, nr) * clamp(nr * 1.2, 0.0, 1.0);
    float flash = 0.0;
    for (int k = 0; k < 4; k++) flash = max(flash, uFI[k] * uLtn);
    c += rs * (vec3(0.85, 0.9, 1.0) * dot(ambC(), vec3(0.33)) * 0.8 + vec3(0.7, 0.72, 0.95) * min(flash, 1.0) * 0.3);
  }

  // The bolts themselves are drawn by the final pass at full resolution; it needs how much cloud hides each.
  oB = vec4(boltT[0], boltT[1], boltT[2], boltT[3]);
  // Alpha: distance of what this pixel mostly shows, storm units, so the resolve pass can follow it.
  float zd = T < 0.6 && hw > 1e-4 ? tAv / U : (land ? tg / U * moving : 3e4);
  o = vec4(max(c, 0.0), clamp(zd, -3e4, 3e4));
}`, HALVES("o", "oB"))}`;
