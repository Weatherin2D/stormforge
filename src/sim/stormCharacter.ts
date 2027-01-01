import type { LightningKind } from "./FluidSolver";

/** Flash rate of a severe storm, per minute: the one whose power is called 1. */
const SEVERE = 60;

/** How powerful a storm is, from its flash rate per minute: 0.3 a weak one, 1 a severe one, 2 the most violent seen. No upper limit. */
export function stormPower(rate: number): number {
  return Math.log10(1 + Math.max(0, rate) / 2) / Math.log10(1 + SEVERE / 2);
}

/**
 * How strong the flashes of a storm of this power are: the weakest, the usual one, and about the strongest it can throw.
 * 0.4 is an ordinary flash, 1 a rare strong one in an ordinary storm, 2 a giant. All three grow with the storm, and the
 * range between them gets wider.
 */
export function strengthRange(power: number): { weakest: number; usual: number; strongest: number } {
  const p = Math.max(0, power);
  return { weakest: 0.07 + 0.09 * p, usual: 0.2 + 0.42 * p, strongest: 0.48 + 0.95 * p };
}

/** Bell-shaped chance around 0, a third of it beyond 1. */
function bell(random: () => number): number {
  return (random() + random() + random() + random() - 2) * 1.73;
}

/** Strength of one flash of such a storm. Most lie near the usual one; positive strikes run stronger, flashes in the cloud weaker. */
export function drawStrength(power: number, kind: LightningKind, random: () => number = Math.random): number {
  const { weakest, usual, strongest } = strengthRange(power);
  const lift = kind === "poscg" || kind === "anvil" ? 1.45 : kind === "ic" || kind === "ca" ? 0.88 : 1;
  const middle = usual * lift;
  const s = middle * Math.exp((0.42 + 0.08 * Math.min(2, power)) * bell(random));
  if (s <= middle) return Math.max(weakest, s);
  // The top of the range is soft: the nearer to it, the rarer.
  const room = Math.max(0.1, strongest * Math.sqrt(lift) - middle);
  return middle + room * (1 - Math.exp(-(s - middle) / room));
}

/**
 * What sets one storm apart from another of the same power, kept for as long as it lives. Real storms differ just as
 * much: one flashes steadily and mostly inside, the next comes in surges, strikes the ground a lot, or flickers long.
 */
export interface StormCharacter {
  /** Where it was last, in cells, and when, s. */
  x: number;
  y: number;
  seen: number;
  /** It flashes this many times as often as other storms of its power. 1 on average. */
  tempo: number;
  /** How far its lulls and surges swing: 0 none, 1 from nothing to double. */
  swing: number;
  /** How long its two waves of surges last, s, and where they started. */
  waves: [number, number];
  starts: [number, number];
  /** How much it leans to ground strikes, positive strikes and crawlers. */
  ground: number;
  positive: number;
  crawl: number;
  /** How many strokes its ground strikes have, next to others. */
  flicker: number;
  /** Its flash rate as it was over the last while: tells a growing storm from a dying one. */
  slow: number;
}

export function newCharacter(x: number, y: number, at: number, rate: number, random: () => number): StormCharacter {
  const spread = (by: number) => Math.exp(by * bell(random));
  const power = stormPower(rate);
  return {
    x, y, seen: at,
    tempo: Math.min(2, spread(0.34)) / 1.05,
    // A violent storm hardly ever pauses. A weak one goes quiet and wakes again.
    swing: Math.max(0.15, 1.05 - 0.35 * power) * (0.7 + 0.3 * random()),
    waves: [14 + 22 * random(), 45 + 50 * random()],
    starts: [random(), random()],
    ground: spread(0.4),
    // One storm in eight throws mostly positive strikes; in the others they are the exception.
    positive: random() < 0.12 ? 2.8 : 0.3,
    crawl: spread(0.4),
    flicker: spread(0.28),
    slow: rate,
  };
}

/** How much faster or slower than usual it flashes at a moment: its lulls and surges, 1 on average. */
export function surge(who: StormCharacter, at: number): number {
  const wave = (n: 0 | 1) => Math.sin(2 * Math.PI * (at / who.waves[n] + who.starts[n]));
  return 1 + who.swing * (0.62 * wave(0) + 0.38 * wave(1));
}

/** -1 a storm that dies away fast, 0 a steady one, 1 one that grows fast. */
export function growth(who: StormCharacter, rate: number): number {
  return Math.max(-1, Math.min(1, 1.3 * Math.log(Math.max(0.1, rate) / Math.max(0.1, who.slow))));
}

/** How much more or less often than usual this storm makes a flash of this kind. */
export function leaning(who: StormCharacter, kind: LightningKind, growing: number): number {
  const up = Math.max(0, growing);
  const down = Math.max(0, -growing);
  switch (kind) {
    case "negcg":
    case "bead":
    case "ribbon":
      // While a storm shoots up nearly all of its flashes stay inside.
      return who.ground * (1 - 0.4 * up);
    case "poscg":
    case "anvil":
      // A dying storm ends on few, strong strikes out of its anvil, and on long crawlers.
      return who.positive * (1 + 2 * down);
    case "spider":
      return who.crawl * (1 + 1.5 * down);
    default:
      return (1 + up) / who.ground;
  }
}
