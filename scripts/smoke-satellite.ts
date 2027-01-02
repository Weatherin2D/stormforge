/**
 * What the satellite maps are drawn from, on hand-made cloud.
 *
 *  - The plain colours come first and are the same with or without the scene.
 *  - Low water cloud and high ice cloud land in their own layer, at the right height.
 *  - The sun and the travel of the map arrive as they were given.
 *  - Fine cloud texture drifts with the wind, and a new run starts it over.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { packMapProduct } from "../src/sim/mapProducts";
import { DEPTH_FULL, SCENE_PLANES, SCENE_TAIL, mapBytes, type SkyState } from "../src/sim/satelliteScene";
import { sunOverCentre } from "../src/sim/SurfaceRadiation";
import { weismanKlemp } from "./weisman-klemp";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

const g = new Grid3D({ nx: 24, ny: 20, nz: 60, zTop: 18000, xExtent: 24000, yExtent: 20000 });
const s = new FluidSolver(g);
s.rebuild(g, weismanKlemp(18000, 14, 60), { bubbleStrength: 0 });
const f = s.fields;
const n = g.nx * g.ny;
f.qc.fill(0);
f.qi.fill(0);
const put = (q: Float32Array, i: number, j: number, z: number, grams: number) => {
  const k = Math.floor(z / g.dz);
  q[g.idx(i, j, k)] = grams / 1000 / (f.rho0[k] * g.dz);
  return (k + 1) * g.dz;
};
const lowTop = put(f.qc, 5, 4, 1500, 200);
const highTop = put(f.qi, 15, 12, 11000, 200);

const sky = (time: number): SkyState => ({
  time,
  sun: sunOverCentre({ enabled: true, latitudeDeg: 40, month: 6, solarHour: 9, diurnalSpeed: 1 }),
  frame: { east: 3000, north: -2000 },
});
const out = new Uint8Array(mapBytes("vis", g.nx, g.ny));
const plain = new Uint8Array(n * 4);
packMapProduct("vis", g, f, out, sky(0));
packMapProduct("vis", g, f, plain);
check(out.length === n * 4 * SCENE_PLANES + SCENE_TAIL * 4, "a satellite map has room for its scene");
check(mapBytes("refl", g.nx, g.ny) === n * 4, "other maps stay as small as they were");
check(plain.every((v, i) => v === out[i]), "the painted colours do not depend on the scene");

const layer = (plane: number, i: number, j: number) => {
  const o = n * 4 * plane + (i + (g.ny - 1 - j) * g.nx) * 4;
  return { top: out[o] * 256 + out[o + 1], base: out[o + 2] * 100, depth: Math.exp((out[o + 3] / 255) * DEPTH_FULL) - 1 };
};
const low = layer(2, 5, 4);
const high = layer(1, 15, 12);
check(Math.abs(low.top - lowTop) < g.dz && low.base <= low.top, `low cloud tops at ${low.top} m, expected near ${lowTop}`);
check(Math.abs(low.depth - 30) < 2, `200 g/m² of droplets: depth ${low.depth.toFixed(1)}, expected 30`);
check(layer(1, 5, 4).depth === 0, "low cloud leaves the high layer clear");
check(Math.abs(high.top - highTop) < g.dz, `ice cloud tops at ${high.top} m, expected near ${highTop}`);
check(Math.abs(high.depth - 8) < 0.5, `200 g/m² of ice: depth ${high.depth.toFixed(1)}, expected 8`);
check(layer(2, 15, 12).depth === 0, "ice cloud leaves the low layer clear");

const tail = () => new Float32Array(out.slice(n * 4 * SCENE_PLANES).buffer);
let t = tail();
check(t[0] > 0.3 && t[2] > 0.3, "a morning sun stands in the east");
check(t[10] === 3 && t[11] === -2, "the travel of the map is passed on in km");
packMapProduct("vis", g, f, out, sky(1000));
t = tail();
const wind = f.u0[Math.round(2500 / g.dz - 0.5)];
check(Math.abs(t[5] - wind) < 0.01, `low texture drifts ${t[5].toFixed(2)} km in 1000 s at ${wind.toFixed(2)} m/s`);
packMapProduct("vis", g, f, out, sky(0));
check(tail()[5] === 0, "a new run starts the drift over");

if (failed) {
  console.error(`${failed} satellite checks failed`);
  process.exitCode = 1;
} else console.log("satellite scenes pass");
