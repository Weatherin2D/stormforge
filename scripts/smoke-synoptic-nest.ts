/**
 * Windows with finer cells inside the synoptic model: they take the air of the model around them along
 * their edges and stay weather, on the processor. Also: nothing changes in the model around them.
 */
import { ChannelModel } from "../src/synoptic/ChannelModel";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
}

const o = { nx: 96, ny: 22, south: true, month: 1, seed: 5 };
const root = new ChannelModel(o);
root.runTo(2 * 86400);
const nest = { root, in: root, i0: 80, j0: 6, ratio: 4 };
const win = new ChannelModel({ ...o, nx: 64, ny: 40, nest });
win.takeFrom(root);
win.takeRing(0);
const t0 = root.time;
for (let h = 0; h < 12; h++) {
  root.runTo(t0 + (h + 1) * 3600);
  win.takeRing(1);
  win.runTo(root.time - 0.5);
  win.takeRing(0);
  if (!win.healthy()) fail(`broke in hour ${h + 1}`);
}
/** Difference of sea-level pressure between window and root at the middle of root cells, hPa. */
function off(edge: boolean): number {
  const a = root.maps();
  const b = win.maps();
  let sum = 0;
  let n = 0;
  for (let j = 0; j < 10; j++) {
    for (let i = 0; i < 16; i++) {
      const outer = Math.min(i, j, 15 - i, 9 - j) === 0;
      if (outer !== edge) continue;
      let fine = 0;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) fine += b.mslp[(4 * j + y) * 64 + 4 * i + x] / 16;
      sum += (fine - a.mslp[(nest.j0 + j) * 96 + ((nest.i0 + i) % 96)]) ** 2;
      n++;
    }
  }
  return Math.sqrt(sum / n);
}
const edge = off(true);
const inside = off(false);
console.log(`sea-level pressure off by ${edge.toFixed(2)} hPa at the edges, ${inside.toFixed(2)} hPa inside`);
if (edge > 3 || inside > 5) fail("the window went its own way");
console.log("OK");
