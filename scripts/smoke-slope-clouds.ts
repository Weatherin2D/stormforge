/**
 * Fair weather over a single mountain. Sunlit slopes draw the air up from all sides, it meets over the top, and there
 * the first cumulus stands. Slope winds that are too strong run into the cool air they lifted and leave a ring of
 * clouds around the lower slopes, with the top in the clear. The temperature map must not show the steps the
 * mountain is built of as rings either.
 */
import "./even-air";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { SURFACE_N } from "../src/sim/surface";
import { pressureAtZ } from "../src/sim/thermo";

// The patchiness of the ground is drawn at random: the same one in every run.
let seed = 1;
Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

const N = 32;
const KM = 2.5;
const CREST = 2000;
const WIDTH = 12;
const g = new Grid3D({ nx: N, ny: N, nz: 28, zTop: 14000, xExtent: N * KM * 1000, yExtent: N * KM * 1000 });
const blank = () => new Float32Array(SURFACE_N * SURFACE_N);
const land = { terrain: blank(), water: blank(), kind: blank(), waterTemp: blank(), soil: blank().fill(0.3), veg: blank() };
for (let j = 0; j < SURFACE_N; j++) for (let i = 0; i < SURFACE_N; i++) {
  const x = ((i + 0.5) / SURFACE_N - 0.5) * N * KM;
  const y = ((j + 0.5) / SURFACE_N - 0.5) * N * KM;
  land.terrain[i + SURFACE_N * j] = CREST * Math.exp(-(x * x + y * y) / (2 * WIDTH * WIDTH));
}
// A mixed layer of 800 m under steady air that dries out with height. No wind.
const sounding = Array.from({ length: 71 }, (_, i) => {
  const z = i * 200;
  const T = z < 800 ? 301 - 0.0095 * z : z < 11000 ? 293.4 - 0.0066 * (z - 800) : 226;
  const rh = z < 800 ? 0.5 + (0.2 * z) / 800 : Math.max(0.25, 0.7 - (0.45 * (z - 800)) / 5000);
  const l = Math.log(rh) + (17.67 * (T - 273.15)) / (T - 29.65);
  return { z, p: pressureAtZ(z, g.zTop), T, Td: 273.15 + (243.5 * l) / (17.67 - l), u: 0, v: 0 };
});
const s = new FluidSolver(g);
s.hydrostatic = "off";
s.setRadiation({ enabled: true, latitudeDeg: 40, month: 6, solarHour: 11, diurnalSpeed: 1 });
s.rebuild(g, sounding, {
  bubbleStrength: 0,
  synoptic: { marine: false, latitudeDeg: 40, enabled: false, jetstream: false, fronts: [], centers: [] },
  surface: { ...land, sstC: 20 },
});
const height = (s as unknown as { heightGrid: Float32Array }).heightGrid;
const open = s.viewOpenK!;
const n2 = N * N;

/**
 * Sudden change of a reading where the next step of the mountain begins: a straight line through the ground up to half a
 * layer below and above, with a jump in the middle. The largest of all steps.
 */
function ring(read: ArrayLike<number>): number {
  let most = 0;
  for (let k = 1; k <= Math.max(...open); k++) {
    const edge = g.lv.zc[k - 1];
    const near = Array.from({ length: n2 }, (_, c) => c).filter((c) => height[c] > 20 && Math.abs(height[c] - edge) < 0.5 * g.dz);
    const up = near.filter((c) => open[c] === k);
    const down = near.filter((c) => open[c] === k - 1);
    if (up.length < 8 || down.length < 8) continue;
    const mean = (set: number[], of: (c: number) => number) => set.reduce((m, c) => m + of(c) / set.length, 0);
    const [t1, t0, h1, h0] = [mean(up, (c) => read[c]), mean(down, (c) => read[c]), mean(up, (c) => height[c]), mean(down, (c) => height[c])];
    let th = 0;
    let hh = 0;
    for (const c of near) {
      const [t, h] = open[c] === k ? [t1, h1] : [t0, h0];
      th += (read[c] - t) * (height[c] - h);
      hh += (height[c] - h) ** 2;
    }
    most = Math.max(most, Math.abs(t1 - t0 - (th / hh) * (h1 - h0)));
  }
  return most;
}

/** Cloudy share of the samples on the lower slopes and around the top. */
const part = [0, 0];
const all = [0, 0];
const rings: number[] = [];
let climb = 0;
let next = 5400;
while (s.time < 2.8 * 3600 - 1) {
  s.step(20);
  if (s.time < next) continue;
  const f = s.fields;
  const first = next === 5400;
  next += 600;
  if (first) {
    rings.push(ring(f.t2m!), ring((s as unknown as { ground: { ts: Float32Array } }).ground.ts));
  }
  for (let c = 0; c < n2; c++) {
    const h = height[c] / CREST;
    if (h < 0.1) continue;
    const i = c % N;
    const j = (c - i) / N;
    const x = i + 0.5 - N / 2;
    const y = j + 0.5 - N / 2;
    // Before there is any cloud to stir the air.
    if (first) climb = Math.max(climb, -(g.uCenter(f.u, i, j, open[c]) * x + g.vCenter(f.v, i, j, open[c]) * y) / Math.hypot(x, y));
    const where = h > 0.7 ? 1 : h < 0.5 ? 0 : -1;
    if (where < 0) continue;
    let water = 0;
    for (let k = open[c]; k < g.nz; k++) water += f.qc[c + n2 * k] * f.rho0[k] * g.lv.h[k];
    all[where]++;
    if (water > 0.02) part[where]++;
  }
}
const [low, top] = part.map((n, q) => (100 * n) / all[q]);
console.log(`slope wind ${climb.toFixed(1)} m/s; cloud over ${top.toFixed(0)} % of the top, ${low.toFixed(0)} % of the lower slopes`);
console.log(`at a step the 2 m temperature changes by ${rings[0].toFixed(2)} K, the ground by ${rings[1].toFixed(2)} K`);
const bad: string[] = [];
// By day 1 to 5 m/s are usual.
if (climb < 1 || climb > 6) bad.push(`slope wind of ${climb.toFixed(1)} m/s`);
if (top < 10) bad.push("no cloud over the top");
if (low > 0.5 * top) bad.push("clouds cling to the lower slopes");
if (rings[0] > 1 || rings[1] > 1.5) bad.push("rings of temperature around the mountain");
if (bad.length) throw new Error(`FAIL slope clouds: ${bad.join("; ")}`);
console.log("OK slope clouds");
