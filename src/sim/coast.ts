/**
 * The sea of the drawn weather pattern: a bay in the south-east corner of the map.
 * Everything that needs to know where the water is asks here. The coast is curved and uneven,
 * because a sea breeze along a straight coast gives one straight line of cloud.
 */

/** Distance of the coast from the corner, and the width it takes to go from land to sea; shares of the map. */
const REACH = 0.28;
const SHORE = 0.1;

/** Share of sea at a place on the map (0..1 from west to east and south to north). */
export function cornerSea(xn: number, yn: number): number {
  const x = 1 - xn;
  const far = Math.hypot(x, yn);
  if (far > 0.45) return 0;
  const way = Math.atan2(yn, x);
  const reach = REACH + 0.035 * Math.sin(4.2 * way + 0.6) + 0.022 * Math.sin(9.7 * way + 2.2) + 0.012 * Math.sin(19 * way + 1);
  const t = Math.min(1, Math.max(0, (reach - far) / SHORE + 0.5));
  return t * t * (3 - 2 * t);
}
