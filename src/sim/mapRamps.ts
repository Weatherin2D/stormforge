/**
 * Colour ramps of the derived maps, one family for each kind of quantity: moist air
 * is green, dry air brown, ice blue to white, wind blue to red. Positions run 0..1
 * over the range of the map. The painted colours and the legend both come from
 * here, because the maps read values back from what is painted.
 *
 * A ramp that starts at `CLEAR` has nothing to show at its low end; the chart lets
 * the ground through there.
 */
export type RampStop = [number, number, number, number];

/** Map background: no data, or none of the quantity. */
export const CLEAR: [number, number, number] = [10, 16, 28];

const clear = (...stops: RampStop[]): RampStop[] => [[0, ...CLEAR], ...stops];

export const RAMPS = {
  /** Severe-weather indices, energies and gradients. */
  scalar: clear(
    [0.12, 67, 96, 117],
    [0.28, 167, 200, 206],
    [0.42, 232, 209, 134],
    [0.55, 226, 123, 18],
    [0.7, 220, 65, 16],
    [0.85, 148, 15, 73],
    [1, 195, 121, 210],
  ),
  diverging: [
    [0, 28, 76, 154],
    [0.25, 104, 158, 212],
    [0.5, 240, 240, 240],
    [0.75, 232, 126, 88],
    [1, 176, 22, 42],
  ],
  /** Warm colours at the low end, for indices that are unstable below zero. */
  unstable: [
    [0, 176, 22, 42],
    [0.25, 232, 126, 88],
    [0.5, 240, 240, 240],
    [0.75, 104, 158, 212],
    [1, 28, 76, 154],
  ],
  /** Cloud-top temperature, cold tops brightest. */
  cold: [
    [0, 233, 245, 245],
    [0.15, 128, 165, 210],
    [0.3, 44, 64, 150],
    [0.45, 118, 43, 165],
    [0.6, 250, 48, 36],
    [0.75, 255, 176, 25],
    [0.9, 239, 203, 1],
    [1, 167, 190, 188],
  ],
  /** Water in the air: brown and dry, then green, teal and violet. */
  moist: [
    [0, 122, 84, 52],
    [0.16, 176, 142, 100],
    [0.32, 224, 212, 176],
    [0.44, 176, 220, 168],
    [0.58, 86, 176, 96],
    [0.72, 14, 116, 74],
    [0.86, 40, 92, 140],
    [1, 116, 70, 150],
  ],
  /** Relative humidity. */
  humid: [
    [0, 100, 74, 55],
    [0.3, 160, 132, 100],
    [0.5, 214, 204, 176],
    [0.65, 158, 200, 150],
    [0.8, 78, 156, 100],
    [0.92, 18, 104, 72],
    [1, 10, 66, 92],
  ],
  /** How dry the air is: the more, the browner. */
  dry: [
    [0, 28, 112, 84],
    [0.2, 126, 182, 134],
    [0.4, 222, 220, 184],
    [0.6, 206, 164, 108],
    [0.8, 158, 98, 54],
    [1, 98, 48, 32],
  ],
  /** Dry air pushing in where there is any. */
  intrusion: clear(
    [0.2, 116, 108, 92],
    [0.45, 214, 198, 158],
    [0.7, 200, 142, 78],
    [1, 122, 60, 30],
  ),
  /** The 2 m temperature scale, −30 to 45 °C over 0..1. */
  temp: [
    [0, 116, 169, 176],
    [0.1333, 163, 190, 216],
    [0.2667, 151, 149, 196],
    [0.3733, 139, 97, 187],
    [0.4667, 35, 85, 166],
    [0.5333, 56, 92, 89],
    [0.5867, 122, 150, 124],
    [0.64, 169, 175, 126],
    [0.6933, 248, 238, 162],
    [0.7467, 201, 163, 111],
    [0.8, 146, 103, 71],
    [0.8533, 131, 50, 34],
    [0.9067, 89, 11, 11],
    [1, 142, 92, 82],
  ],
  /** Temperatures and heights on upper-air charts: violet low, red high. */
  spectral: [
    [0, 92, 66, 156],
    [0.17, 58, 104, 188],
    [0.34, 78, 172, 200],
    [0.48, 138, 204, 150],
    [0.62, 234, 224, 134],
    [0.76, 232, 150, 70],
    [0.9, 196, 62, 50],
    [1, 124, 22, 44],
  ],
  /** Wind speed. */
  wind: clear(
    [0.08, 62, 86, 106],
    [0.18, 98, 146, 184],
    [0.28, 126, 182, 232],
    [0.4, 128, 112, 212],
    [0.52, 214, 128, 208],
    [0.64, 188, 58, 150],
    [0.74, 183, 3, 39],
    [0.88, 246, 160, 82],
    [1, 250, 240, 100],
  ),
  /** Rain and hail reaching the ground. */
  rain: clear(
    [0.0033, 165, 212, 165],
    [0.02, 106, 162, 106],
    [0.0667, 232, 209, 134],
    [0.1667, 226, 123, 18],
    [0.3333, 220, 65, 16],
    [0.6667, 148, 15, 73],
    [1, 195, 121, 210],
  ),
  /** Ice, snow and anvils. */
  ice: clear(
    [0.06, 62, 92, 124],
    [0.25, 96, 146, 190],
    [0.5, 158, 198, 224],
    [0.75, 216, 232, 242],
    [1, 252, 254, 255],
  ),
  /** Cloud seen from above. */
  cloud: clear(
    [0.05, 66, 74, 84],
    [0.3, 122, 130, 140],
    [0.65, 190, 196, 202],
    [1, 250, 251, 252],
  ),
  /** Heights and depths of cloud. */
  height: clear(
    [0.05, 74, 92, 104],
    [0.2, 82, 132, 158],
    [0.4, 142, 196, 188],
    [0.55, 232, 214, 138],
    [0.7, 228, 134, 48],
    [0.85, 200, 52, 48],
    [1, 206, 130, 206],
  ),
  /** Sunlight at the ground, from deep shade to full sun. */
  sun: [
    [0, 26, 26, 46],
    [0.2, 74, 52, 104],
    [0.45, 172, 82, 86],
    [0.7, 236, 150, 62],
    [0.88, 250, 212, 104],
    [1, 255, 246, 206],
  ],
  /** Heat leaving for space: cold cloud tops white and blue, warm ground orange. */
  longwave: [
    [0, 250, 250, 252],
    [0.2, 150, 186, 226],
    [0.4, 60, 100, 176],
    [0.55, 70, 70, 96],
    [0.75, 164, 92, 62],
    [1, 246, 190, 104],
  ],
  /** Positive charge. */
  positive: clear([0.1, 96, 44, 44], [0.45, 214, 62, 44], [0.75, 248, 150, 72], [1, 255, 236, 170]),
  /** Negative charge, and air that has been cooled. */
  cool: clear([0.1, 36, 54, 104], [0.45, 52, 112, 220], [0.75, 104, 190, 244], [1, 220, 246, 255]),
  /** Charge and lightning. */
  electric: clear([0.08, 62, 48, 98], [0.35, 130, 70, 176], [0.65, 232, 116, 152], [0.85, 252, 200, 96], [1, 255, 250, 206]),
} satisfies Record<string, RampStop[]>;

export type RampId = keyof typeof RAMPS;

/** The ramp as a legend bar. */
export function rampCss(id: RampId): string {
  const hex = (v: number) => v.toString(16).padStart(2, "0");
  const parts = RAMPS[id].map(([t, r, g, b]) => `#${hex(r)}${hex(g)}${hex(b)} ${(t * 100).toFixed(2)}%`);
  return `linear-gradient(90deg,${parts.join(",")})`;
}
