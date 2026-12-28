/**
 * Radar reflectivity against what real radars measure: light and heavy rain,
 * snow, small and giant hail, and maps that give back the value they were
 * painted from.
 */
import { MAP_PRODUCTS, packMapProduct, type MapProductId } from "../src/sim/mapProducts";
import { Palette } from "../src/render/map2d/palette";
import { Grid3D } from "../src/sim/Grid3D";
import { createFields } from "../src/sim/InitFromSounding";
import { cellDbz, columnVil, echoTopHeight, hailZ, radarHail, rainZ, zToDbz } from "../src/sim/reflectivity";
import { exnerFromP } from "../src/sim/thermo";

let failed = 0;
function check(name: string, value: number, low: number, high: number): void {
  const ok = value >= low && value <= high;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${value.toFixed(1)} (${low} to ${high})`);
  if (!ok) failed++;
}

const rain = (grams: number) => zToDbz(rainZ(grams));
const hail = (grams: number, mm: number, wet: number) => zToDbz(hailZ(grams, mm, wet));
// Marshall-Palmer: 0.09, 0.5 and 2.5 g/m³ are about 1.5, 10 and 60 mm/h.
check("light rain, dBZ", rain(0.09), 22, 28);
check("moderate rain, dBZ", rain(0.5), 36, 41);
check("heavy rain, dBZ", rain(2.5), 47, 52);
check("the most extreme rain, dBZ", rain(12), 54, 58);
check("pea hail, dBZ", hail(0.5, 8, 1), 46, 54);
check("2.5 cm hail, dBZ", hail(1, 25, 1), 60, 67);
check("5 cm hail, dBZ", hail(1, 50, 1), 66, 72);
check("10 cm hail, dBZ", hail(3, 100, 1), 70, 76);
check("dry hail aloft is weaker by, dB", hail(1, 50, 1) - hail(1, 50, 0), 3, 7);

let rising = 1;
for (const wet of [0, 0.5, 1]) {
  for (let mm = 6; mm < 200; mm++) if (hail(1, mm, wet) < hail(1, mm - 1, wet)) rising = 0;
  for (let g = 0.1; g < 12; g += 0.1) if (hail(g + 0.1, 40, wet) < hail(g, 40, wet)) rising = 0;
}
check("more or bigger hail is never weaker", rising, 1, 1);

// A storm column: 60 m/s updraft with hail down to the ground, rain beside it, snow at another spot.
const grid = new Grid3D({ nx: 24, ny: 24, nz: 32, zTop: 16000, xExtent: 24000, yExtent: 24000 });
const f = createFields(grid);
const at = (i: number, j: number, k: number) => grid.idx(i, j, k);
for (let k = 0; k < grid.nz; k++) {
  const z = (k + 0.5) * grid.dz;
  f.p0[k] = 1e5 * Math.exp(-z / 8000);
  f.rho0[k] = 1.15 * Math.exp(-z / 9500);
  for (let j = 0; j < grid.ny; j++) {
    for (let i = 0; i < grid.nx; i++) f.theta[at(i, j, k)] = (300 - 0.0065 * z) / exnerFromP(f.p0[k]);
  }
  if (z < 11000) {
    f.qr[at(6, 12, k)] = z < 4500 ? 3e-3 : 0;
    f.qh[at(12, 12, k)] = 1.5e-3;
    f.qr[at(12, 12, k)] = z < 4500 ? 2e-3 : 0;
    f.qs[at(18, 12, k)] = z > 4500 ? 1e-3 : 0;
  }
  if (z > 2000 && z < 12000) {
    f.w[grid.wIdx(12, 12, k)] = 60;
    f.qc[at(12, 12, k)] = 8e-3;
  }
}
const mm = radarHail(grid, f);
const column = (i: number, j: number) => i + grid.nx * j;
check("the storm grows large hail, mm", mm[column(12, 12)], 40, 200);

const out = new Uint8Array(grid.nx * grid.ny * 4);
/** What the map's own legend reads back from the painted colour. */
function read(id: MapProductId, i: number, j: number): number {
  packMapProduct(id, grid, f, out);
  const palette = new Palette(MAP_PRODUCTS[id]);
  const field = new Float32Array(grid.nx * grid.ny);
  palette.decode(out, field);
  const scale = MAP_PRODUCTS[id].scale!;
  return scale.min + field[column(i, grid.ny - 1 - j)] * (scale.max - scale.min);
}
check("map over large hail, dBZ", read("refl", 12, 12), 66, 76);
check("map over heavy rain, dBZ", read("refl", 6, 12), 48, 54);
check("map under snow aloft, dBZ", read("refl", 18, 12), 25, 38);
check("1 km map over large hail, dBZ", read("refl1k", 12, 12), 66, 76);
let best = -30;
for (let k = 0; k < grid.nz; k++) best = Math.max(best, cellDbz(f, at(12, 12, k), k, mm[column(12, 12)]));
check("the colour gives the value back, dB off", Math.abs(best - read("refl", 12, 12)), 0, 0.6);
check("echo top, km", echoTopHeight(grid, f, column(12, 12), mm[column(12, 12)]) / 1000, 10.5, 11.6);
check("no echo top in clear air", echoTopHeight(grid, f, column(2, 2), 0), 0, 0);
check("VIL of the hail core, kg/m²", columnVil(grid, f, column(12, 12), mm[column(12, 12)]), 40, 75);
check("VIL of the rain, kg/m²", columnVil(grid, f, column(6, 12), 0), 5, 20);

if (failed) process.exitCode = 1;
