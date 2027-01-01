/**
 * Keeps the physics of a large grid from holding up the picture. Both share one graphics card, and a frame can only
 * begin when the piece of work before it has ended. One step of a 512 x 512 grid handed over as a whole blocks it for
 * a fifth of a second. Here it goes over in pieces of about PIECE_MS, never more than a few of them waiting.
 */

/** Cells from which a step is cut up. Smaller ones are over quickly, and a wait for the card would only slow them. */
export const PACED_CELLS = 1_500_000;
/** How long the card should be busy with one piece, ms. */
const PIECE_MS = 8;
/** Pieces handed over at a time: a second one keeps the card busy while word of the first is on its way. */
const AHEAD = 2;
/** Cell visits in a piece until it is known how fast the card is. */
const FIRST = 20_000_000;
/** A step is cut into no more pieces than this. */
const MOST_PIECES = 16;
/**
 * Longest a step waits for room in all, ms. When something else keeps the card busy, each wait lasts as long as a
 * whole frame, and the storm would hardly move on. The rest then goes over in pieces still, but without waiting.
 */
const PATIENCE = 400;

export class GpuPace {
  private piece = FIRST;
  private visits = 0;
  /** Cell visits of this step so far, and of the one before. */
  private step = 0;
  private stepBefore = 0;
  private waited = 0;
  private readonly waiting: { done: Promise<unknown>; visits: number }[] = [];
  private lastDone = 0;

  /** Counts work on so many cells. True when the piece is full and should be handed over. */
  add(cells: number): boolean {
    this.visits += cells;
    this.step += cells;
    return this.visits >= this.piece;
  }

  /** The piece has been handed over. Resolves once there is room for the next. */
  async handedOver(queue: GPUQueue): Promise<void> {
    if (this.waited > PATIENCE) {
      this.visits = 0;
      return;
    }
    this.waiting.push({ done: queue.onSubmittedWorkDone().catch(() => undefined), visits: this.visits });
    this.visits = 0;
    while (this.waiting.length >= AHEAD) {
      const first = this.waiting.shift()!;
      const asked = performance.now();
      await first.done;
      const now = performance.now();
      this.waited += now - asked;
      const took = now - this.lastDone;
      this.lastDone = now;
      // Only when the one before had just ended does the time between tell how long this one took.
      if (took > 0.5 && took < 400) {
        const want = (first.visits * PIECE_MS) / took;
        this.piece = Math.min(4 * FIRST, Math.max(FIRST / 20, this.stepBefore / MOST_PIECES, this.piece * 0.8 + want * 0.2));
      }
    }
  }

  /** A new step begins; what is still waiting belongs to an older one. */
  begin(): void {
    if (this.step > 0) this.stepBefore = this.step;
    this.step = this.visits = this.waited = 0;
    this.waiting.length = 0;
    this.lastDone = performance.now();
  }
}

/** Largest stretch of a buffer that is fetched at once from a large grid, bytes: about 3 ms of copying for the browser. */
const FETCH = 12 * 1024 * 1024;

/**
 * Hands the first `bytes` of a readback buffer to `take`, along with where they start. The browser copies what
 * is fetched in one go on the same thread that draws, so with `paced` it goes in stretches with room for a frame between.
 */
export async function fetchBuffer(buf: GPUBuffer, bytes: number, paced: boolean, take: (part: ArrayBuffer, at: number) => void): Promise<void> {
  const most = paced ? FETCH : bytes;
  for (let at = 0; at < bytes; at += most) {
    const size = Math.min(most, bytes - at);
    await buf.mapAsync(GPUMapMode.READ, at, size);
    take(buf.getMappedRange(at, size), at);
    buf.unmap();
  }
}

/** Runs the jobs all at once, or with `paced` two at a time. */
export async function fetchAll(jobs: (() => Promise<void>)[], paced: boolean): Promise<void> {
  const line = jobs.slice();
  const lane = async () => {
    for (let job = line.shift(); job; job = line.shift()) await job();
  };
  await Promise.all(Array.from({ length: paced ? 2 : jobs.length }, lane));
}
