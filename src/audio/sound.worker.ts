/** Makes the sounds off the page's thread, so turning Sound on never stops the picture. */
import { BEDS, HITS, makeBed, makeHits, type Bed, type Hits } from "./beds";

export type SoundMade = { bed: Bed; data: [Float32Array, Float32Array] } | { hits: Hits; data: Float32Array[] };

const FIRST: Bed[] = ["air", "steady", "downpour", "drizzle", "gale", "core", "shaft", "howl"];

const ctx = self as unknown as { onmessage: ((e: MessageEvent<{ rate: number }>) => void) | null; postMessage(m: SoundMade, t: Transferable[]): void };

ctx.onmessage = (e) => {
  const { rate } = e.data;
  const order = [...FIRST, ...BEDS.filter((b) => !FIRST.includes(b))];
  for (let i = 0; i < order.length; i++) {
    const data = makeBed(order[i], rate, 101 + BEDS.indexOf(order[i]) * 7919);
    ctx.postMessage({ bed: order[i], data }, [data[0].buffer, data[1].buffer]);
  }
  for (let i = 0; i < HITS.length; i++) {
    const data = makeHits(HITS[i], rate, 501 + i * 7919);
    ctx.postMessage({ hits: HITS[i], data }, data.map((d) => d.buffer));
  }
};
