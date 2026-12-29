/**
 * What storms do to trees and ground.
 *
 *  - The wind of a tornado path is its class at the core, stronger on the side
 *    where the vortex blows along with its motion, and harmless far out.
 *  - Trees along a path fall inward and forward, not all one way.
 *  - More wind does more: leaves, then whole trees, then bark. Every wind that
 *    fells no tree, and small hail, leaves them standing.
 *  - The strongest gust and largest hail stay on the ground they hit, also when
 *    the map travels, and are only sent when there is news.
 *  - The trees near the viewer follow all of this, and are whole again without it.
 *  - The shader's few path points still follow a long, bending path.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields } from "../src/sim/InitFromSounding";
import { StormMemory, pathGust, pathLines, pathReach, treeHarm, type Gust } from "../src/sim/damage";
import { swathFactor, type TornadoTrack } from "../src/sim/tornado";
import { thinned } from "../src/render/fx/pathSlots";
import { Farmland } from "../src/render/land/Farmland";
import { TreeHarms } from "../src/render/land/treeHarms";
import { BLOCK, growBlock, type TreeKind } from "../src/render/land/plantShapes";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

/** Eastward through the middle of a 20 km map, 10 m/s, core 100 m, anticlockwise. */
function track(wind: number, bend = 0): TornadoTrack {
  const width = 2 * 100 * swathFactor(wind);
  const points = Array.from({ length: 61 }, (_, k) => ({
    t: k * 10, x: 7000 + 100 * k, y: 10000 + bend * Math.sin(k / 8), wind, width,
  }));
  return { id: 1, spin: 1, peakWind: wind, maxWidth: width, length: 6000, onGround: false, points };
}
const lines = pathLines([track(70)], 0, 0, 20000, 20000);
const line = lines[0];
const gust = (x: number, z: number): Gust => {
  const best = { speed: 0, e: 0, s: 0 };
  for (let k = 1; k < line.points.length; k++) pathGust(line, k, x, z, best);
  return best;
};
check(Math.abs(line.points[0].core - 100) < 0.5 && Math.abs(line.points[0].x + 3000) < 0.5, "core and place come back from a track");
let peak = 0;
for (let z = -400; z <= 400; z += 10) peak = Math.max(peak, gust(0, z).speed);
check(Math.abs(peak - 70) < 1, `strongest wind across the path is its class: ${peak.toFixed(1)} of 70 m/s`);
const south = gust(0, 150);
const north = gust(0, -150);
check(south.speed > north.speed + 4, `right of the path is stronger: ${south.speed.toFixed(0)} against ${north.speed.toFixed(0)} m/s`);
check(south.e > 0 && north.e < 0, "trees point along the path on the right and back on the left");
check(gust(0, 1.05 * pathReach(line, 30)).speed < 27, "outside its reach the wind harms nothing");

const share = (kind: TreeKind, g: number, hail: number, f: (h: ReturnType<typeof treeHarm>) => boolean) => {
  let n = 0;
  for (let a = 0; a < 20; a++) for (let b = 0; b < 20; b++) if (f(treeHarm(kind, g, hail, (a + 0.5) / 20, (b + 0.5) / 20))) n++;
  return n / 400;
};
const down = (g: number) => share("broadleaf", g, 0, (h) => h.fate !== "standing");
check(down(30) === 0 && share("broadleaf", 20, 0, (h) => h.stripped > 0) === 0, "a gale fells no tree, a strong breeze takes no leaf");
check(down(38) < down(42) && down(42) < down(50) && down(58) === 1, `more wind fells more: ${[38, 42, 50].map((g) => `${(100 * down(g)).toFixed(0)}%`).join(", ")} at 38, 42, 50 m/s`);
const stripped = (g: number) => share("broadleaf", g, 0, (h) => h.debarked > 0.5);
check(stripped(50) === 0 && stripped(75) > 0.6, "bark goes only in violent tornadoes");
check(share("broadleaf", 45, 0, (h) => h.fate === "uprooted") > share("broadleaf", 45, 0, (h) => h.fate === "snapped") &&
  share("broadleaf", 60, 0, (h) => h.fate === "uprooted") < 0.2, "trees are uprooted first, and snap in stronger wind");
check(share("broadleaf", 0, 20, (h) => h.stripped > 0) === 0 && share("broadleaf", 0, 80, (h) => h.stripped > 0.5 && h.fate === "standing") === 1, "giant hail shreds leaves and fells nothing");

const grid = new Grid3D({ nx: 16, ny: 16, nz: 8, zTop: 8000, xExtent: 16000, yExtent: 16000 });
const f = createFields(grid);
const memory = new StormMemory();
const hail = new Float32Array(256);
memory.observe(grid, f, 10, hail);
check(memory.take() === null && memory.take(true) !== null, "quiet air is no news, but can be asked for");
f.u[grid.uIdx(8, 5, 0)] = f.u[grid.uIdx(9, 5, 0)] = 40;
hail[3] = 50;
memory.observe(grid, f, 20, hail);
f.u.fill(0);
hail.fill(0);
memory.observe(grid, f, 30, hail);
const kept = memory.take();
check(kept?.u[8 + 16 * 5] === 40 && kept.hail[3] === 50, "the strongest gust and largest hail are kept");
check(memory.take() === null, "and are told once");
memory.observe(grid, f, 40, hail, 2000, 0);
check(memory.take()?.u[6 + 16 * 5] === 40, "they stay on the ground when the map moves on");
memory.observe(grid, f, 5, hail);
check(memory.take(true)!.u.every((v) => v === 0), "a new start forgets them");

const farm = new Farmland(1140, { tempC: 20, humidity: 0.6 });
const harms = new TreeHarms();
let trees = 0;
const blocks = [];
for (let i = -16; i < 16; i++) {
  for (let j = -4; j < 4; j++) {
    const grown = growBlock(farm, i, j);
    for (const t of Object.values(grown)) trees += t.length / 8;
    blocks.push(harms.make((i + 0.5) * BLOCK, (j + 0.5) * BLOCK, grown));
  }
}
check(trees > 1000, `plain farmland has ${trees} trees and shrubs on ${((32 * 8 * BLOCK * BLOCK) / 1e6).toFixed(1)} km²`);
const settle = () => {
  for (let n = 0; n < 500; n++) harms.update(blocks, 100);
};
const lying = (from: number, to: number) => {
  let n = 0;
  let all = 0;
  for (const b of blocks) {
    for (const [kind, t] of Object.entries(b.trees)) {
      for (let q = 0; q < t.gust.length; q++) {
        const z = Math.abs(t.trees[q * 8 + 2]);
        if (kind === "shrub" || z < from || z > to) continue;
        all++;
        if (t.now[q * 4 + 1] > 0) n++;
      }
    }
  }
  return n / Math.max(1, all);
};
harms.set({ lines, marks: null, spanX: 20000, spanZ: 20000 });
settle();
check(lying(0, 120) === 1 && lying(420, 600) === 0, `every tree in the core is down, none far out (${(100 * lying(150, 300)).toFixed(0)}% in between)`);
harms.set(null);
settle();
check(lying(0, 600) === 0 && blocks.every((b) => Object.values(b.trees).every((t) => t.now.every((v) => v === 0))), "without damage all trees are whole again");

const long = pathLines([track(70, 400)], 0, 0, 20000, 20000)[0].points;
const few = thinned(long, 24, 0, 0);
let off = 0;
for (const p of long) {
  let d = Infinity;
  for (let k = 1; k < few.length; k++) {
    const a = few[k - 1];
    const b = few[k];
    const l = (b.x - a.x) ** 2 + (b.z - a.z) ** 2;
    const h = Math.min(1, Math.max(0, ((p.x - a.x) * (b.x - a.x) + (p.z - a.z) * (b.z - a.z)) / l));
    d = Math.min(d, Math.hypot(p.x - a.x - (b.x - a.x) * h, p.z - a.z - (b.z - a.z) * h));
  }
  off = Math.max(off, d);
}
check(few.length <= 24 && off < 15, `${few.length} of ${long.length} points follow the path to ${off.toFixed(1)} m`);

if (failed) process.exitCode = 1;
console.log(failed ? `${failed} failed` : "all passed");
