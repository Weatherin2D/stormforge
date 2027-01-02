/**
 * The colour of lightning. Two things decide it: the current, for the stronger that is, the hotter the channel and the
 * bluer it burns, and the air in between, which takes blue out of the light six times as fast as red. So a strong strike
 * close by is electric blue, an ordinary one lilac, a weak one cream, and the same strikes far off are amber, then red.
 *
 * All colours here are amounts of light, not screen values, with the strongest of the three at 1.
 */

export type Rgb = [number, number, number];

/** What clean air at sea level takes from red, green and blue light, per m. */
const AIR_LOSS: Rgb = [5.8e-6, 13.5e-6, 33.1e-6];
/** The same for haze: nearly alike for all colours, a little more from blue. */
const HAZE_LOSS: Rgb = [7e-6, 9e-6, 12e-6];
/** Every this many metres up the air is thinner by a factor of 2.7. */
const AIR_HEIGHT = 8000;

/** From the weakest flash to one far above full strength. */
const BY_STRENGTH: [number, Rgb][] = [
  [0, [1, 0.74, 0.46]],
  [0.22, [1, 0.84, 0.8]],
  [0.42, [0.7, 0.6, 1]],
  [0.66, [0.44, 0.46, 1]],
  [1, [0.25, 0.4, 1]],
  [1.9, [0.34, 0.17, 1]],
];

/** Colour of a channel of this strength (0..1, above 1 for the giants of the fiercest storms), before any air. */
export function strikeColour(strength: number): Rgb {
  const top = BY_STRENGTH[BY_STRENGTH.length - 1];
  for (let i = 1; i < BY_STRENGTH.length; i++) {
    const [s1, b] = BY_STRENGTH[i];
    if (strength > s1) continue;
    const [s0, a] = BY_STRENGTH[i - 1];
    const t = Math.max(0, (strength - s0) / (s1 - s0));
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  return [...top[1]];
}

/** Light lost per metre near the ground. haze: 0 clear, 1 ordinary. */
export function airLoss(haze: number): Rgb {
  return [0, 1, 2].map((i) => AIR_LOSS[i] + Math.max(0, haze) * HAZE_LOSS[i]) as Rgb;
}

/** How dense the air is on the whole between two heights above the ground, m; 1 at the ground. */
export function airBetween(h0: number, h1: number): number {
  const a = Math.exp(-Math.max(0, h0) / AIR_HEIGHT);
  const d = (Math.max(0, h1) - Math.max(0, h0)) / AIR_HEIGHT;
  return Math.abs(d) < 1e-3 ? a : (a * (1 - Math.exp(-d))) / d;
}

/** Share of red, green and blue light that gets through `far` metres of air. */
export function throughAir(far: number, h0: number, h1: number, haze: number): Rgb {
  const k = far * airBetween(h0, h1);
  return airLoss(haze).map((loss) => Math.exp(-loss * k)) as Rgb;
}

/** The same as throughAir() for the shaders. loss: airLoss(); h0, h1: heights above the ground, m. */
export const THROUGH_AIR_GLSL = /* glsl */ `
vec3 throughAir(vec3 loss, float far, float h0, float h1) {
  float a = exp(-max(h0, 0.0) / ${AIR_HEIGHT.toFixed(1)});
  float d = (max(h1, 0.0) - max(h0, 0.0)) / ${AIR_HEIGHT.toFixed(1)};
  float mean = abs(d) < 1e-3 ? a : a * (1.0 - exp(-d)) / d;
  return exp(-loss * far * mean);
}
`;
