/**
 * The steepness of a cloud's edge, from which the view gives puffs the same size on all sides of a storm:
 * the same edge must read the same whatever the size of the grid's cells, and a steep one more than a gentle one.
 * Cold cloud that has stopped rising is marked in the same slot, for the view to draw it as threads.
 */
import { markSteepness, takeIdle } from "../src/render/packShapes";

let failed = 0;
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

/** An edge pack whose moisture falls by `slope` per storm unit toward `dir` (x, up, z), through saturation in the middle. */
function pack(n: number, cell: number[], dir: number[], slope: number): Uint8Array {
  const edge = new Uint8Array(n * n * n * 4);
  let o = 0;
  for (let l = 0; l < n; l++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++, o += 4) {
        const at = (i - n / 2) * cell[0] * dir[0] + (j - n / 2) * cell[1] * dir[1] + (l - n / 2) * cell[2] * dir[2];
        edge[o] = Math.round(127.5 * (1 + Math.max(-1, Math.min(1, -at * slope))));
        edge[o + 1] = 40;
        edge[o + 2] = 128;
        edge[o + 3] = 200;
      }
    }
  }
  return edge;
}

/** Steepness in the middle of the pack, as the shader reads it. */
function middle(edge: Uint8Array, n: number): number {
  const h = n / 2;
  return 4 * Math.max(0, (edge[((h * n + h) * n + h) * 4 + 2] / 255 - 0.3) / 0.7) ** 2;
}

const n = 16;
const size = { nx: n, nUp: n, nz: n };
const rising = new Uint32Array(n * n * n);
const read = (cell: number[], dir: number[], slope: number): number => {
  const edge = pack(n, cell, dir, slope);
  markSteepness(edge, rising, size, cell, 0, n);
  return middle(edge, n);
};

const fine = [0.3, 0.15, 0.3];
const coarse = [1.1, 0.35, 1.1];
for (const [name, dir] of [["east", [1, 0, 0]], ["up", [0, 1, 0]], ["south", [0, 0, 1]], ["slanting", [0.6, 0, 0.8]]] as const) {
  const a = read(fine, [...dir], 0.5);
  const b = read(coarse, [...dir], 0.5);
  check(Math.abs(a - 0.5) < 0.06 && Math.abs(b - 0.5) < 0.06, `an edge of 0.5 per unit facing ${name}: ${a.toFixed(2)} on a fine grid, ${b.toFixed(2)} on a coarse one`);
}
const gentle = read(fine, [1, 0, 0], 0.15);
const steep = read(fine, [1, 0, 0], 2);
check(gentle < 0.25 && steep > 1.7, `gentle ${gentle.toFixed(2)}, steep ${steep.toFixed(2)}`);

const whole = pack(n, fine, [1, 0, 0], 0.5);
const before = whole.slice();
markSteepness(whole, rising, size, fine, 0, n);
const pieces = before.slice();
for (let l = 0; l < n; l += 5) markSteepness(pieces, rising, size, fine, l, Math.min(n, l + 5));
check(whole.every((v, i) => v === pieces[i]), "the same in pieces as in one go");
check(whole.every((v, i) => i % 4 === 2 || v === before[i]), "nothing but the third slot changes");

// Cold cloud at rest in the eastern half, its last column next to clear air that says the opposite.
const mixed = pack(n, fine, [0, 1, 0], 0.5);
const cloud = new Uint8Array(n * n * n * 4);
for (let t = 0; t < n * n * n; t++) {
  const i = t % n;
  mixed[t * 4 + 3] = i >= 8 && i < 13 ? 0 : 255;
  if (i < 13) cloud[t * 4 + 1] = 120;
}
const idle = new Uint32Array(n * n * n);
takeIdle(mixed, cloud, idle, size, 0, n);
check(mixed.every((v, i) => i % 4 !== 3 || v === 255), "the fourth slot is left full");
markSteepness(mixed, idle, size, fine, 0, n);
/** How idle the shader finds a place in the middle row. */
const rest = (i: number): number => Math.max(0, 1 - mixed[((8 * n + 8) * n + i) * 4 + 2] / 255 / 0.3);
check(rest(4) === 0 && rest(10) > 0.95, `rising cloud ${rest(4).toFixed(2)}, cloud at rest ${rest(10).toFixed(2)}`);
check(rest(13) > 0.95 && rest(15) === 0, `clear air follows the cloud beside it: ${rest(13).toFixed(2)}, and far from any ${rest(15).toFixed(2)}`);

if (failed) process.exitCode = 1;
