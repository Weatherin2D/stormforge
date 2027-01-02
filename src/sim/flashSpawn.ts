import { isCgKind, type LightningCandidate, type LightningStrike } from "./FluidSolver";
import { drawStrength, growth, leaning, newCharacter, stormPower, surge, type StormCharacter } from "./stormCharacter";

/** Up to this storm rate, per minute, every flash shows a channel. */
const ALL_CHANNELS = 60;
/** Share of the flashes above that rate which stay inside the cloud, as nearly all do in violent storms. */
const INSIDE_SHARE = 0.85;
/** How long the air around a flash stays drained of charge, s, and how far that reaches, m. */
const RECHARGE_S = 1.5;
const DRAINED_M = 2500;
/** No charge is missing any more this far from a flash, m, or this long after it, s. */
const DRAINED_FAR_M = DRAINED_M * Math.sqrt(6);
const DRAINED_LONG_S = 3 * RECHARGE_S;
/** Longest flash that stays inside the cloud, m. */
const INSIDE_REACH_M = 7000;
/** Longest of the small flashes in the top of a tower, m. */
const FLICKER_REACH_M = 2600;
/** Share of the flashes that set off another one elsewhere in the storm a moment later. */
const ANSWERED = 0.16;
/** Columns tried for a flash before all of them are weighed up. */
const TRIES = 24;
/** How long a storm that is not seen is remembered, s, and over how long its flash rate is averaged. */
const FORGOTTEN_S = 40;
const TREND_S = 25;
/** Storms flashing faster than this send some of their crawlers on across the sky in chains. */
export const CHAIN_FROM = 8;
/** Share of their crawlers that do: the others stay single, ordinary crawlers. */
export const CHAIN_SHARE = 0.3;

/** A size with no upper end: mostly near 1, now and then many times that. */
export function heavy(random: () => number): number {
  return 0.7 * Math.pow(Math.max(1e-12, 1 - random()), -0.45);
}

/** Stretches in one crawler of such a storm: 1, an ordinary crawler, for most; the rest chain on, with no upper limit. */
export function chainLength(rate: number, random: () => number = Math.random): number {
  if (rate <= CHAIN_FROM || random() >= CHAIN_SHARE) return 1;
  const more = Math.pow(rate / CHAIN_FROM, 0.55) - 0.6;
  return 1 + Math.round(more * heavy(random) * (0.4 + 1.2 * random()));
}

/** Number of events in a stretch of time in which `mean` are expected. */
export function poisson(mean: number, random: () => number = Math.random): number {
  if (!(mean > 0)) return 0;
  let n = 0;
  // In parts, so that exp() cannot run out of digits.
  for (let left = mean; left > 0; left -= 20) {
    const stop = Math.exp(-Math.min(20, left));
    for (let p = random(); p > stop; p *= random()) n++;
  }
  return n;
}

/** Share of a storm's flashes that only light the cloud up from inside. */
export function insideShare(rate: number): number {
  return rate > ALL_CHANNELS ? INSIDE_SHARE * (1 - ALL_CHANNELS / rate) : 0;
}

/** Share of the flashes inside the cloud that are small, quick ones in the top of the tower: the more violent the storm, the more. */
export function flickerShare(power: number): number {
  return Math.max(0, Math.min(0.7, 0.75 * (power - 0.75)));
}

interface Storm {
  rate: number;
  power: number;
  /** Product of its most active column. */
  peak: number;
  cells: LightningCandidate[];
  weights: Float64Array;
  /** The weights added up to each column. */
  sums: Float64Array;
  who: StormCharacter;
}

const squareOf = (x: number, y: number): number => Math.floor(x / DRAINED_FAR_M) + 65536 * Math.floor(y / DRAINED_FAR_M);

/**
 * Turns the storms' flash rates into single flashes on the wall clock. There is no
 * upper limit: a storm flashes as often as its rate says. Flashes favour the most
 * active columns, but a place that has just flashed needs a moment to charge up
 * again, so a busy storm flickers all over instead of on one spot.
 *
 * How strong a storm is also decides how strong its flashes are. And no two storms flash alike: each keeps a
 * character of its own, with lulls and surges, see stormCharacter.ts.
 */
export class FlashSpawner {
  private storms: Storm[] = [];
  /** The latest flashes, by the square of the map they came from, DRAINED_FAR_M to a side. */
  private recent = new Map<number, { x: number; y: number; at: number }[]>();
  private clock = 0;
  /** Flashes that answer another one, each with the time it is due. */
  private queue: { due: number; hit: LightningStrike }[] = [];

  private known: StormCharacter[] = [];

  /** lively: storms keep characters of their own. Without, each flashes exactly as often as its rate says at all times. */
  constructor(private readonly random: () => number = Math.random, private readonly lively = true) {}

  /** Storm columns that can flash from now on. */
  setCandidates(candidates: LightningCandidate[]): void {
    if (!candidates.length) this.queue = [];
    const byStorm = new Map<number, LightningCandidate[]>();
    for (const c of candidates) {
      const id = c.stormId || -(1 + c.i + c.j * 1000);
      const list = byStorm.get(id);
      if (list) list.push(c);
      else byStorm.set(id, [c]);
    }
    const taken = new Set<StormCharacter>();
    this.storms = [...byStorm.values()].map((cells) => {
      const rate = cells[0].rate;
      const who = this.recognise(cells, rate, taken);
      const growing = this.lively ? growth(who, rate) : 0;
      let peak = 0.05;
      const weights = Float64Array.from(cells, (c) => {
        const base = Math.max(0.05, c.product || c.score);
        peak = Math.max(peak, base);
        // Plain in-cloud flashes stay possible, but the kinds with a visible channel come first.
        return (c.kind === "ic" ? base * 0.28 : base * 1.35) * (this.lively ? leaning(who, c.kind, growing) : 1);
      });
      let sum = 0;
      const sums = weights.map((w) => (sum += w));
      return { rate, power: stormPower(rate), peak, cells, weights, sums, who };
    });
    this.known = this.known.filter((who) => this.clock - who.seen < FORGOTTEN_S);
  }

  /** The character of the storm in these columns: that of the storm which was there before, or a new one. */
  private recognise(cells: LightningCandidate[], rate: number, taken: Set<StormCharacter>): StormCharacter {
    let x = 0;
    let y = 0;
    let all = 0;
    for (const c of cells) {
      const w = Math.max(0.05, c.product || c.score);
      x += c.i * w;
      y += c.j * w;
      all += w;
    }
    x /= all;
    y /= all;
    let who: StormCharacter | null = null;
    let near = 8 + Math.sqrt(cells.length);
    for (const k of this.known) {
      const dx = k.x - x;
      const dy = k.y - y;
      if (dx * dx + dy * dy < near * near && !taken.has(k)) {
        near = Math.sqrt(dx * dx + dy * dy);
        who = k;
      }
    }
    if (!who) {
      who = newCharacter(x, y, this.clock, rate, this.random);
      this.known.push(who);
    }
    who.slow += (rate - who.slow) * (1 - Math.exp(-(this.clock - who.seen) / TREND_S));
    who.x = x;
    who.y = y;
    who.seen = this.clock;
    taken.add(who);
    return who;
  }

  /** Power of the storm nearest to a column, or of the strongest when no column is given. Null without a storm. */
  powerNear(i?: number, j?: number): number | null {
    let best: Storm | null = null;
    const far = (s: Storm) => (i === undefined || j === undefined ? -s.rate : Math.hypot(s.who.x - i, s.who.y - j));
    for (const storm of this.storms) if (!best || far(storm) < far(best)) best = storm;
    return best ? best.power : null;
  }

  /** The flashes of the next `wallSec` seconds. `dx` and `dy` are the cell sizes in m. */
  spawn(wallSec: number, dx: number, dy: number, inCloud = true): LightningStrike[] {
    if (wallSec <= 0) return [];
    this.clock += wallSec;
    for (const [square, list] of this.recent) {
      const still = list.filter((r) => this.clock - r.at < DRAINED_LONG_S);
      if (still.length) this.recent.set(square, still);
      else this.recent.delete(square);
    }
    const out: LightningStrike[] = [];
    for (const storm of this.storms) {
      const pace = this.lively ? (storm.who.tempo * surge(storm.who, this.clock)) / (1 + ANSWERED) : 1;
      for (let n = poisson((storm.rate / 60) * pace * wallSec, this.random); n > 0; n--) {
        out.push(...this.flash(storm, dx, dy, inCloud));
        // One flash upsets the charge all over the storm, and now and then another answers it at once.
        if (this.lively && this.random() < ANSWERED) {
          for (const hit of this.flash(storm, dx, dy, inCloud)) this.queue.push({ due: this.clock + 0.06 + 0.45 * this.random(), hit });
        }
      }
    }
    if (this.queue.length) {
      const later: typeof this.queue = [];
      for (const q of this.queue) {
        if (q.due <= this.clock) out.push(q.hit);
        else later.push(q);
      }
      this.queue = later;
    }
    return out;
  }

  /** One flash of a storm, with the sprite it may set off high above. */
  private flash(storm: Storm, dx: number, dy: number, inCloud: boolean): LightningStrike[] {
    const cell = this.pick(storm, dx, dy);
    this.drain(cell.i * dx, cell.j * dy);
    // The busiest part of the storm also makes its strongest flashes.
    const strong = (kind: LightningStrike["kind"]) =>
      drawStrength(storm.power, kind, this.random) * (0.84 + (0.3 * Math.max(0.05, cell.product || cell.score)) / storm.peak);
    if (inCloud && this.random() < insideShare(storm.rate)) {
      const hit = this.inside(storm, cell, dx, dy);
      return [{ ...hit, power: strong("ic") * (hit.flicker ? 0.8 : 1) }];
    }
    const { i, j, k, kind, polarity, endI, endJ, endK } = cell;
    const power = strong(kind);
    const hit: LightningStrike = { i, j, k, kind, polarity, endI, endJ, endK, power };
    if (kind === "spider") hit.chain = chainLength(storm.rate, this.random);
    if (isCgKind(kind)) hit.strokes = (this.lively ? storm.who.flicker : 1) * (0.65 + 0.4 * storm.power);
    if ((kind === "poscg" || kind === "anvil") && cell.score > 8 && this.random() < 0.1 * power) {
      return [hit, { i, j, k, kind: "sprite", polarity: 1, endI: i, endJ: j, endK, power }];
    }
    return [hit];
  }

  /** A flash at this place, m from the corner of the map, takes the charge around it. */
  private drain(x: number, y: number): void {
    const square = squareOf(x, y);
    const list = this.recent.get(square);
    const flash = { x, y, at: this.clock };
    if (list) list.push(flash);
    else this.recent.set(square, [flash]);
  }

  private pick(storm: Storm, dx: number, dy: number): LightningCandidate {
    const { cells, weights, sums } = storm;
    /** Share of its charge that a column still has. */
    const left = (cell: LightningCandidate) => {
      const x = cell.i * dx;
      const y = cell.j * dy;
      let share = 1;
      for (let q = -1; q <= 1; q++) {
        for (let p = -1; p <= 1; p++) {
          const list = this.recent.get(squareOf(x + p * DRAINED_FAR_M, y + q * DRAINED_FAR_M));
          if (!list) continue;
          for (const r of list) {
            const d2 = ((x - r.x) ** 2 + (y - r.y) ** 2) / DRAINED_M ** 2;
            if (d2 < 6) share *= 1 - 0.9 * Math.exp((r.at - this.clock) / RECHARGE_S - d2);
          }
        }
      }
      return share;
    };
    /** First column up to which the weights add up to more than `at`. */
    const find = (list: Float64Array, at: number) => {
      let lo = 0;
      let hi = list.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] >= at) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    // Draw a column by its weight and take it as often as it has charge left. That gives the same odds as weighing up
    // every column, which takes far too long in a huge storm that flashes many times a second.
    for (let n = 0; n < TRIES; n++) {
      const cell = cells[find(sums, this.random() * sums[sums.length - 1])];
      if (this.random() < left(cell)) return cell;
    }
    let total = 0;
    const now = weights.map((w, c) => (total += w * left(cells[c])));
    return cells[find(now, this.random() * total)];
  }

  /** The same flash kept inside the cloud: from its column to another of the same storm close by. */
  private inside(storm: Storm, hit: LightningCandidate, dx: number, dy: number): LightningStrike {
    let to = hit;
    const flicker = this.random() < flickerShare(storm.power);
    const reach = flicker ? FLICKER_REACH_M : INSIDE_REACH_M;
    for (let n = 0; n < 6; n++) {
      const c = storm.cells[Math.floor(this.random() * storm.cells.length)];
      if (c !== hit && Math.hypot((c.i - hit.i) * dx, (c.j - hit.j) * dy) <= reach) {
        to = c;
        break;
      }
    }
    const { i, j, k, polarity } = hit;
    const endK = isCgKind(to.kind) ? to.k : Math.max(to.k, to.endK);
    return { i, j, k, kind: "ic", polarity, endI: to.i, endJ: to.j, endK, inside: true, ...(flicker ? { flicker } : {}) };
  }
}
