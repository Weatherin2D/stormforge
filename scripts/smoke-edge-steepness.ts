/**
 * The steepness of a cloud's edge, from which the view gives puffs the same size on all sides of a storm:
 * the same edge must read the same whatever the size of the grid's cells, and a steep one more than a gentle one.
 */
import { markSteepness } from "../src/render/packShapes";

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
  return 4 * (edge[((h * n + h) * n + h) * 4 + 2] / 255) ** 2;
}

const n = 16;
const read = (cell: number[], dir: number[], slope: number): number => {
  const edge = pack(n, cell, dir, slope);
  markSteepness(edge, { nx: n, nUp: n, nz: n }, cell, 0, n);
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
markSteepness(whole, { nx: n, nUp: n, nz: n }, fine, 0, n);
const pieces = before.slice();
for (let l = 0; l < n; l += 5) markSteepness(pieces, { nx: n, nUp: n, nz: n }, fine, l, Math.min(n, l + 5));
check(whole.every((v, i) => v === pieces[i]), "the same in pieces as in one go");
check(whole.every((v, i) => i % 4 === 2 || v === before[i]), "nothing but the third slot changes");

if (failed) process.exitCode = 1;
