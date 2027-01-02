/**
 * The radar map packed from the processor's copy of the fields is the same picture as the one from the
 * graphics card. The maps use the first while they are closed and the second while they are open, and
 * both end up in one replay.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { weismanKlemp } from "./weisman-klemp";

async function main(): Promise<string | null> {
  const g = new Grid3D({ nx: 96, ny: 96, nz: 40, zTop: 16000, xExtent: 96_000, yExtent: 96_000 });
  const s = WebGPUBackend.take();
  await s.whenReady();
  if (!s.available) return `no graphics card (${s.initFailure})`;
  s.rebuild(g, weismanKlemp(16000, 40, 14), { bubbleStrength: 4 });
  while (s.time < 1500) await s.step(6);
  await s.syncFields();
  const card = new Uint8Array(g.nx * g.ny * 4);
  const copy = new Uint8Array(card.length);
  if (!(await s.packGpuMap("refl", card))) return "the graphics card packed no map";
  const t0 = performance.now();
  s.packMapProduct("refl", copy);
  const ms = performance.now() - t0;
  let echoes = 0;
  let off = 0;
  for (let i = 0; i < card.length; i += 4) {
    if (card[i] !== 10) echoes++;
    // The card rounds a little differently; 4 steps of colour are about a quarter of a dB.
    if ([0, 1, 2].some((c) => Math.abs(card[i + c] - copy[i + c]) > 4)) off++;
  }
  console.log(`${echoes} cells with echo, ${off} differ, packed in ${ms.toFixed(1)} ms`);
  if (echoes < 20) return "no storm to compare";
  // An echo right at the 5 dBZ floor can fall either way.
  return off > echoes * 0.01 ? `${off} of ${echoes} cells differ` : null;
}

main().then(
  (problem) => console.log(problem ? `FAIL: ${problem}` : "OK"),
  (err) => console.log(`FAIL: ${err}`),
);
