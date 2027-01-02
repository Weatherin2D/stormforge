// The colours of the clear sky for the 3D view: the air's scattering (sky.ts) for the sun where it is, at a few view
// directions only, brought to the picture's brightness as an eye or a camera would. The shader (skyAir in
// shaftShader.ts) curves smoothly between them; the two must agree on where the stops are.
//
// Plain numbers, not a texture: the pass that draws the sky already uses all 16 textures a shader is sure to have.

import { skyRadiance } from "./sky";

/** Stops from the horizon to straight up, and from the sun's side round to the far side. */
export const SKY_STOPS_UP = 7, SKY_STOPS_ROUND = 5;
/** View elevations, rad: close together near the horizon, where the colours change fastest. */
const UP = Array.from({ length: SKY_STOPS_UP }, (_, i) => (Math.PI / 2) * (i / (SKY_STOPS_UP - 1)) ** 2.4);
/** Azimuths from the sun's, rad: close together near the sun. */
const ROUND = Array.from({ length: SKY_STOPS_ROUND }, (_, j) => Math.PI * (j / (SKY_STOPS_ROUND - 1)) ** 1.5);

/** Clean, clear air (only a trace of haze, so the glow round the sun stays close to it), over grass. */
const HAZE = 0.038, GROUND = 0.2;

/**
 * How much brighter than the air really is the view is drawn, by the sun's elevation in degrees: the light of dusk
 * falls a thousandfold, and the eye follows it only in part.
 */
const EXPOSE: readonly (readonly [number, number])[] = [
  [-18, 9000], [-12, 9000], [-9, 4500], [-6, 1100], [-3, 190], [0, 46], [2, 27], [5, 16], [10, 9.5], [20, 6], [40, 4.4], [90, 3.6],
];
/**
 * Colour strength. The blues always a little stronger: the tone curve of the picture washes a physical sky out. The
 * warm colours by the sun's elevation in degrees: the glow of a sunset at full strength, but the pale glare of the
 * day left alone, or it turns to paint.
 */
const VIVID = 1.4;
const WARM: readonly (readonly [number, number])[] = [[-9, 1.0], [-3, 1.12], [0, 1.06], [4, 0.95], [12, 0.92], [90, 0.92]];
/** At dusk the model's ozone leaves the upper sky violet; the eye (and every photograph) has it blue. */
const BLUE_HOUR = [0.64, 0.95, 1.16] as const;
/** Above this the strongest channel is eased off, so the glow round a low sun keeps its colour instead of turning white. */
const KNEE = 0.5, ROOM = 0.45;

function curve(stops: readonly (readonly [number, number])[], x: number) {
  let i = 1;
  while (i < stops.length - 1 && x > stops[i]![0]) i++;
  const [x0, y0] = stops[i - 1]!, [x1, y1] = stops[i]!;
  const t = Math.min(1, Math.max(0, (x - x0) / (x1 - x0)));
  return y0 * Math.pow(y1 / y0, t);
}

const raw = new Float32Array(SKY_STOPS_UP * SKY_STOPS_ROUND * 3);

/**
 * The sky's stops (linear picture light, RGB, up then round) for the sun at sine-of-elevation `sunY`, into `out`.
 * About 1 ms; the first call for a new stretch of the day costs some 20 ms more.
 */
export function skyColours(sunY: number, out: Float32Array): Float32Array {
  const el = Math.asin(Math.min(1, Math.max(-1, sunY)));
  const deg = (el * 180) / Math.PI;
  // Fully night below -16 degrees: only the sky's own faint glow is left (the shader adds it).
  const gone = Math.min(1, Math.max(0, (deg + 16) / 6));
  if (gone <= 0) return out.fill(0);
  skyRadiance(Math.max(el, -0.3), UP, ROUND, HAZE, GROUND, raw);
  const k = curve(EXPOSE, deg) * gone * gone * (3 - 2 * gone);
  const warm = curve(WARM, deg);
  // From just after sunset until the night takes over.
  const dusk = Math.min(1, Math.max(0, (2 - deg) / 4));
  for (let i = 0; i < raw.length; i += 3) {
    let r = raw[i]! * k, g = raw[i + 1]! * k, b = raw[i + 2]! * k;
    /** 0 for a warm or grey colour, 1 for a clearly blue one. */
    const cool = Math.min(1, Math.max(0, ((b - r) / Math.max(b, 1e-9)) * 3));
    const vivid = warm + (VIVID - warm) * cool;
    r *= 1 + (BLUE_HOUR[0] - 1) * dusk * cool;
    g *= 1 + (BLUE_HOUR[1] - 1) * dusk * cool;
    b *= 1 + (BLUE_HOUR[2] - 1) * dusk * cool;
    const grey = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const R = Math.max(0, grey + (r - grey) * vivid), G = Math.max(0, grey + (g - grey) * vivid), B = Math.max(0, grey + (b - grey) * vivid);
    const top = Math.max(R, G, B);
    const ease = top > KNEE ? (KNEE + (top - KNEE) / (1 + (top - KNEE) / ROOM)) / top : 1;
    out[i] = R * ease;
    out[i + 1] = G * ease;
    out[i + 2] = B * ease;
  }
  return out;
}

/** The light of the sky on clouds. All are picture light, like the sky itself. */
export interface SkyLight {
  top: Float32Array;
  round: Float32Array;
  toSun: Float32Array;
  under: Float32Array;
  far: Float32Array;
  near: Float32Array;
}

/** No light at all, for skyLight() to fill in. */
export function darkSky(): SkyLight {
  const none = () => new Float32Array(3);
  return { top: none(), round: none(), toSun: none(), under: none(), far: none(), near: none() };
}

const step = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** The night sky's own faint glow at the horizon and straight up, as in sky() in shaftShader.ts. */
const GLOW = [[0.0045, 0.0062, 0.0112], [0.0021, 0.0033, 0.0082]] as const;
/** Up to this height (rad) the sky counts as low down. */
const LOW = 0.6;
/** The row of the table below the middle of the sky, which is some 25 degrees up. */
const MID = 3;
/** What a cloud gets from above and from low down; the rest comes from the ground. */
const FROM_TOP = 0.55, FROM_ROUND = 0.38;

/**
 * What the sky of `table` (skyColours) sheds on clouds, so that their shade always has the colours of the sky they stand
 * in. By day most of the light in a cloud's shade is sunlight that cloud and ground have passed on, which is why it is
 * grey and not blue.
 */
export function skyLight(table: Float32Array, sunY: number, dawn: number, out: SkyLight): SkyLight {
  const day = step(0.1, 0.4, sunY);
  const night = 0.6 * (1 - step(-0.1, 0.05, sunY));
  const cool = dawn * Math.exp(-((sunY * 4.5) ** 2));
  const clean = [1 - 0.06 * cool, 1 - 0.02 * cool, 1 + 0.06 * cool];
  for (let k = 0; k < 3; k++) {
    let top = 0, topW = 0, round = 0, roundW = 0, toSun = 0, toSunW = 0, far = 0, near = 0, nearW = 0;
    for (let i = 0; i + 1 < SKY_STOPS_UP; i++) {
      for (let j = 0; j + 1 < SKY_STOPS_ROUND; j++) {
        const at = (i * SKY_STOPS_ROUND + j) * 3 + k;
        const c = (table[at]! + table[at + 3]! + table[at + SKY_STOPS_ROUND * 3]! + table[at + SKY_STOPS_ROUND * 3 + 3]!) / 4;
        const el = (UP[i]! + UP[i + 1]!) / 2, az = (ROUND[j]! + ROUND[j + 1]!) / 2;
        const size = (UP[i + 1]! - UP[i]!) * (ROUND[j + 1]! - ROUND[j]!) * Math.cos(el);
        top += c * size * Math.sin(el);
        topW += size * Math.sin(el);
        if (i === MID && az < 1) {
          near += c * size;
          nearW += size;
        }
        if (i === MID) far = c;
        if (el > LOW) continue;
        round += c * size;
        roundW += size;
        toSun += c * size * Math.cos(az);
        toSunW += size * Math.cos(az) ** 2;
      }
    }
    const share = (1 - 0.25 * day) * clean[k]!;
    const low = GLOW[0][k]!, high = GLOW[1][k]!;
    // Sunlight that cloud and ground have passed on.
    const fill = 0.15 * step(0, 0.35, sunY) * [1, 0.7 + 0.26 * day, 0.48 + 0.42 * day][k]!;
    out.top[k] = FROM_TOP * (share * (top / topW) + night * (low + (high - low) * 0.83)) + fill;
    out.round[k] = FROM_ROUND * (share * (round / roundW) + night * (low + (high - low) * 0.55));
    out.toSun[k] = FROM_ROUND * share * (toSun / toSunW);
    const glow = night * (low + (high - low) * 0.7);
    out.far[k] = clean[k]! * far + glow;
    out.near[k] = clean[k]! * (near / nearW) + glow;
    out.under[k] = out.round[k]! * 0.35 * (1 - day);
  }
  return out;
}
