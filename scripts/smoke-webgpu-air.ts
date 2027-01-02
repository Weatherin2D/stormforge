/**
 * The air history the 3D clouds are drawn with, on the graphics card.
 *
 *  - In a wind the same everywhere every parcel has come the same way.
 *  - A rising bubble has lifted its air, and calm air has not been lifted.
 *  - The cloud edge sits where the simulation has cloud water.
 *  - A grid of over a million cells runs.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { weismanKlemp } from "./weisman-klemp";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

function half(h: number): number {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  const v = e === 31 ? NaN : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24;
  return h & 0x8000 ? -v : v;
}

setToggles({ enableRadiation: false });
const synoptic = { marine: false, latitudeDeg: -35, enabled: false, jetstream: false, fronts: [], centers: [] };

async function run(n: number, nz: number, km: number, wind: [number, number], bubble: number, seconds: number, wrap = false) {
  const grid = new Grid3D({ nx: n, ny: n, nz, zTop: 12000, xExtent: km * 1000, yExtent: km * 1000, wrap });
  const sounding = weismanKlemp(12000, 0);
  for (const l of sounding) {
    l.u = wind[0];
    l.v = wind[1];
  }
  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  gpu.rebuild(grid, sounding, { bubbleStrength: bubble, bubbleRadiusFrac: 8 / km, synoptic } as never);
  await gpu.whenShadersReady();
  for (let t = 0; t < seconds; t += 6) await gpu.step(6);
  await gpu.syncDisplay();
  await gpu.syncFields();
  return { grid, gpu, air: gpu.packAir()! };
}

{
  const { air } = await run(32, 24, 32, [10, -5], 0, 120);
  // The first set, middle of the map, 2 km up. The pack's z runs south.
  const at = (air.nx >> 1) + air.nx * (4 + air.nz * (air.ny >> 1));
  const [x, y, z, lift] = [0, 1, 2, 3].map((c) => half(air.air[at * 4 + c]));
  check(Math.abs(x - 1200) < 60 && Math.abs(z - 600) < 60, `a steady wind carries the air as far as it blows (${x.toFixed(0)} m east, ${z.toFixed(0)} m south)`);
  check(Math.abs(y) < 60 && Math.abs(lift) < 60, "and does not lift it");
}

{
  // Joined sides: the air at the edges has come as far as the air inside.
  const { air } = await run(32, 24, 32, [10, -5], 0, 120, true);
  let worst = 0;
  for (let j = 0; j < air.ny; j++) {
    for (let i = 0; i < air.nx; i++) {
      const at = (i + air.nx * (4 + air.nz * j)) * 4;
      worst = Math.max(worst, Math.hypot(half(air.air[at]) - 1200, half(air.air[at + 2]) - 600), Math.abs(half(air.air[at + 3])));
    }
  }
  check(worst < 60, `with wrapped edges the whole map has moved together (at most ${worst.toFixed(1)} m off)`);
}

{
  const { grid, gpu, air } = await run(48, 40, 32, [0, 0], 4, 900);
  let lift = 0;
  let bad = 0;
  for (let i = 0; i < air.air.length / 2; i += 4) lift = Math.max(lift, half(air.air[i + 3]));
  for (const h of air.air) if (Number.isNaN(half(h))) bad++;
  check(lift > 1500 && lift < 12000, `a storm has lifted its air (${lift.toFixed(0)} m)`);
  check(bad === 0, "no number is broken");
  let same = 0;
  let cloudy = 0;
  const nx = grid.nx;
  for (let k = 0; k < grid.nz; k++) {
    for (let j = 0; j < grid.ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (gpu.fields.qc[grid.idx(i, j, k)] < 1e-5) continue;
        cloudy++;
        if (air.edge[(((grid.ny - 1 - j) * grid.nz + k) * nx + i) * 4] > 128) same++;
      }
    }
  }
  check(cloudy > 50 && same > 0.98 * cloudy, `the drawn edge holds the simulated cloud (${same} of ${cloudy} cells)`);
}

{
  const { gpu } = await run(136, 60, 48, [5, 0], 3, 12);
  const w = gpu.fields.w.reduce((a: number, b: number) => Math.max(a, b), 0);
  check(gpu.time >= 12 && w > 0.05 && w < 60, `1.1 million cells run (${w.toFixed(1)} m/s)`);
}

if (failed) throw new Error(`${failed} failed`);
console.log("OK");
