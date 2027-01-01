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
  /** Severe-weather indices, energies and gradients, with smooth progression. */
  scalar: clear(
    [0.1000, 65, 95, 115],        // Dark blue-gray (low values)
    [0.2000, 110, 145, 170],      // Medium blue
    [0.3000, 160, 195, 205],      // Light cyan (moderate)
    [0.4000, 215, 205, 150],      // Pale yellow
    [0.5000, 230, 165, 80],       // Yellow-orange
    [0.6000, 225, 110, 35],       // Orange (high)
    [0.7500, 200, 60, 25],        // Red-orange
    [0.8750, 165, 30, 60],        // Deep red-purple (severe)
    [1.0000, 185, 110, 195],      // Purple (extreme)
  ),
  /** Diverging scale with smooth gradation through neutral point. */
  diverging: [
    [0.0000, 28, 76, 154],        // Deep blue (strong negative)
    [0.1667, 70, 118, 180],       // Medium blue
    [0.3333, 130, 165, 210],      // Light blue
    [0.5000, 240, 240, 240],      // White (neutral/zero)
    [0.6667, 235, 150, 100],      // Light orange
    [0.8333, 210, 90, 60],        // Medium orange-red
    [1.0000, 176, 22, 42],        // Deep red (strong positive)
  ],
  /** Warm colours at the low end, for indices that are unstable below zero (inverted diverging). */
  unstable: [
    [0.0000, 176, 22, 42],        // Deep red (strong negative/unstable)
    [0.1667, 210, 90, 60],        // Medium orange-red
    [0.3333, 235, 150, 100],      // Light orange
    [0.5000, 240, 240, 240],      // White (neutral/zero)
    [0.6667, 130, 165, 210],      // Light blue
    [0.8333, 70, 118, 180],       // Medium blue
    [1.0000, 28, 76, 154],        // Deep blue (strong positive/stable)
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
  /** The 2 m temperature scale, −30 to 45 °C over 0..1, with stops every 5°C. */
  temp: [
    [0.0000, 116, 169, 176],      // -30°C: deep cyan (very cold)
    [0.0667, 138, 180, 196],      // -25°C
    [0.1333, 158, 185, 212],      // -20°C: light cyan-blue
    [0.2000, 165, 170, 210],      // -15°C
    [0.2667, 155, 150, 200],      // -10°C: blue-purple
    [0.3333, 142, 120, 190],      // -5°C
    [0.4000, 115, 100, 175],      // 0°C: purple (freezing point)
    [0.4667, 75, 95, 140],        // 5°C: dark blue-gray
    [0.5333, 90, 125, 110],       // 10°C: teal-gray
    [0.6000, 140, 165, 130],      // 15°C: sage green (mild)
    [0.6667, 185, 195, 140],      // 20°C: yellow-green
    [0.7333, 230, 220, 150],      // 25°C: pale yellow (warm)
    [0.8000, 220, 180, 110],      // 30°C: tan
    [0.8667, 190, 130, 80],       // 35°C: orange-brown (hot)
    [0.9333, 155, 75, 50],        // 40°C: burnt orange
    [1.0000, 130, 50, 40],        // 45°C: deep red-brown (very hot)
  ],
  /** Temperatures and heights on upper-air charts: violet low, red high, with smooth gradation. */
  spectral: [
    [0.0000, 92, 66, 156],        // Deep violet (coldest/lowest)
    [0.1429, 68, 95, 180],        // Blue-violet
    [0.2857, 60, 140, 200],       // Cyan-blue
    [0.4286, 100, 180, 180],      // Teal
    [0.5714, 165, 210, 145],      // Light green
    [0.7143, 230, 215, 125],      // Yellow
    [0.8571, 220, 130, 65],       // Orange
    [1.0000, 180, 50, 45],        // Deep red (warmest/highest)
  ],
  /** Wind speed with smooth gradation from calm to extreme. */
  wind: clear(
    [0.0667, 65, 85, 105],        // Dark blue-gray (light winds)
    [0.1333, 95, 135, 170],       // Medium blue
    [0.2000, 115, 170, 210],      // Light blue
    [0.3000, 125, 145, 220],      // Blue-purple (moderate)
    [0.4000, 180, 125, 215],      // Purple
    [0.5000, 210, 110, 195],      // Purple-pink
    [0.6000, 195, 70, 155],       // Magenta (strong)
    [0.7000, 185, 30, 90],        // Deep magenta-red
    [0.8000, 220, 90, 50],        // Orange-red (severe)
    [0.9000, 245, 170, 80],       // Orange-yellow
    [1.0000, 250, 235, 100],      // Bright yellow (extreme)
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

/** The temperature scale by degrees Celsius, a colour every 5 °C. Every map of a temperature paints with it. */
export const TEMP_STOPS: RampStop[] = RAMPS.temp.map(([t, r, g, b]) => [Math.round(t * 75 - 30), r, g, b]);
