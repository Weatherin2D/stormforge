import { isCgKind, type LightningCandidate, type LightningStrike } from "./FluidSolver";
import { drawStrength, growth, leaning, newCharacter, stormPower, surge, type StormCharacter } from "./stormCharacter";

/** Up to this storm rate, per minute, every flash shows a channel. */
const ALL_CHANNELS = 60;
/** Share of the flashes above that rate which stay inside the cloud, as nearly all do in violent storms. */
const INSIDE_SHARE = 0.85;
/** How long the air around a flash stays drained of charge, s, and how far that reaches, m. */
const RECHARGE_S = 1.5;
const DRAINED_M = 2500;
/** Longest flash that stays inside the cloud, m. */
const INSIDE_REACH_M = 7000;
/** Longest of the small flashes in the top of a tower, m. */
const FLICKER_REACH_M = 2600;
/** Share of the flashes that set off another one elsewhere in the storm a moment later. */
const ANSWERED = 0.16;
/** How long a storm that is not seen is remembered, s, and over how long its flash rate is averaged. */
const FORGOTTEN_S = 40;
const TREND_S = 25;
/** Storms flashing faster than this, per minute, also throw bursts of flashes all over. */
export const BURST_FROM = 20;
/** Storms flashing faster than this send some of their crawlers on across the sky in chains. */
export const CHAIN_FROM = 8;
/** Share of their crawlers that do: the others stay single, ordinary crawlers. */
export const CHAIN_SHARE = 0.3;

/** A size with no upper end: mostly near 1, now and then many times that. */
export function heavy(random: () => number): number {
  return 0.7 * Math.pow(Math.max(1e-12, 1 - random()), -0.45);
}

/** Bursts per minute from a storm flashing `rate` times a minute: now and then, more often the fiercer. No upper limit. */
export function burstsPerMinute(rate: number): number {
  return rate > BURST_FROM ? 0.55 * Math.pow(rate / BURST_FROM - 1, 0.45) : 0;
}

/** Flashes in one burst of such a storm. No upper limit. */
export function burstSize(rate: number, random: () => number = Math.random): number {
  return Math.round((6 + 0.9 * Math.pow(rate, 0.65)) * heavy(random));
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
  who: StormCharacter;
}

/**
 * Turns the storms' flash rates into single flashes on the wall clock. There is no
 * upper limit: a storm flashes as often as its rate says. Flashes favour the most
 * active columns, but a place that has just flashed needs a moment to charge up
 * again, so a busy storm flickers all over instead of on one spot.
 *
 * On top of that rate a strong storm throws bursts: many flashes all over it in one
 * short flurry. How often, how many and how powerful grow with the storm.
 *
 * How strong a storm is also decides how strong its flashes are. And no two storms flash alike: each keeps a
 * character of its own, with lulls and surges, see stormCharacter.ts.
 */
export class FlashSpawner {
  private storms: Storm[] = [];
  private recent: { i: number; j: number; at: number }[] = [];
  private clock = 0;
  /** Flashes of bursts under way, each with the time it is due. */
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
      return { rate, power: stormPower(rate), peak, cells, weights, who };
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
      const d = Math.hypot(k.x - x, k.y - y);
      if (d < near && !taken.has(k)) {
        near = d;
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
  spawn(wallSec: number, dx: number, dy: number, inCloud = true, crawlers = true): LightningStrike[] {
    if (wallSec <= 0) return [];
    this.clock += wallSec;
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
      for (let n = poisson((burstsPerMinute(storm.rate) / 60) * wallSec, this.random); n > 0; n--) {
        this.burst(storm, storm.rate, dx, dy, inCloud, crawlers);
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
    this.recent.push({ i: cell.i, j: cell.j, at: this.clock });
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

  /** Sets off a burst in the storm that flashes fastest, however weak it is. False when there is none. */
  burstNow(dx: number, dy: number, inCloud = true, crawlers = true): boolean {
    let best: Storm | null = null;
    for (const storm of this.storms) if (!best || storm.rate > best.rate) best = storm;
    if (!best) return false;
    this.burst(best, Math.max(60, best.rate), dx, dy, inCloud, crawlers);
    return true;
  }

  /** Queues one burst: it starts somewhere in the storm and sweeps out over all of it. */
  private burst(storm: Storm, rate: number, dx: number, dy: number, inCloud: boolean, crawlers: boolean): void {
    const cells = storm.cells;
    const any = () => cells[Math.floor(this.random() * cells.length)];
    const size = burstSize(rate, this.random);
    const seconds = 0.25 + 0.1 * Math.log2(1 + size / 8);
    const origin = any();
    const from = (c: LightningCandidate) => Math.hypot((c.i - origin.i) * dx, (c.j - origin.j) * dy);
    let reach = 1;
    for (const c of cells) reach = Math.max(reach, from(c));
    const fierce = Math.sqrt(heavy(this.random)) * Math.max(1, Math.pow(rate / 100, 0.2));
    for (let n = 0; n < size; n++) {
      const cell = any();
      const due = this.clock + seconds * ((0.65 * from(cell)) / reach + 0.35 * this.random());
      const r = this.random();
      let hit: LightningStrike;
      if (crawlers && r < 0.35) {
        const to = any();
        // No chain: it would carry the burst on for seconds. Chains come from the crawlers in between.
        hit = { i: cell.i, j: cell.j, k: cell.k, kind: "spider", polarity: 1, endI: to.i, endJ: to.j, endK: cell.k };
      } else if (inCloud && r < 0.65) {
        hit = { ...this.inside(storm, cell, dx, dy), inside: false };
      } else {
        const { i, j, k, kind, polarity, endI, endJ, endK } = cell;
        hit = { i, j, k, kind, polarity, endI, endJ, endK };
      }
      const power = 1.45 * fierce * drawStrength(storm.power, hit.kind, this.random);
      this.queue.push({ due, hit: { ...hit, burst: true, power, strokes: 0.8 } });
    }
  }

  private pick(storm: Storm, dx: number, dy: number): LightningCandidate {
    const { cells, weights } = storm;
    this.recent = this.recent.filter((r) => this.clock - r.at < 3 * RECHARGE_S);
    const drained = this.recent.map((r) => 0.9 * Math.exp((r.at - this.clock) / RECHARGE_S));
    const now = new Float64Array(cells.length);
    let total = 0;
    for (let c = 0; c < cells.length; c++) {
      let w = weights[c];
      for (let r = 0; r < drained.length; r++) {
        const x = ((cells[c].i - this.recent[r].i) * dx) / DRAINED_M;
        const y = ((cells[c].j - this.recent[r].j) * dy) / DRAINED_M;
        const d2 = x * x + y * y;
        if (d2 < 6) w *= 1 - drained[r] * Math.exp(-d2);
      }
      now[c] = w;
      total += w;
    }
    let left = this.random() * total;
    for (let c = 0; c < cells.length; c++) {
      left -= now[c];
      if (left <= 0) return cells[c];
    }
    return cells[cells.length - 1];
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
