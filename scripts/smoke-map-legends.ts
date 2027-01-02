/**
 * The 2D maps read values back from painted colours, so every map must be
 * painted from the same colour stops its legend shows.
 */
import "./even-air";
import { parseStops } from "../src/render/map2d/palette";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { MAP_PRODUCTS, MapProductId } from "../src/sim/mapProducts";
import { defaultSounding } from "../src/sim/thermo";

const BG = [10, 16, 28];
const g = new Grid3D({ nx: 32, ny: 32, nz: 28, zTop: 14000 });
const s = new FluidSolver(g);
s.rebuild(g, defaultSounding(14000, 30), { bubbleStrength: 5 });
for (let i = 0; i < 120; i++) s.step(2);

const out = new Uint8Array(g.nx * g.ny * 4);
const bad: string[] = [];
const empty: string[] = [];
let checked = 0;
for (const id of Object.keys(MAP_PRODUCTS) as MapProductId[]) {
  s.packMapProduct(id, out);
  const stops = parseStops(MAP_PRODUCTS[id].legendCss);
  let cells = 0;
  let onScale = 0;
  for (let p = 0; p < out.length; p += 4) {
    const c = [out[p], out[p + 1], out[p + 2]];
    if (c.every((v, i) => v === BG[i])) continue;
    cells++;
    let best = Infinity;
    for (let k = 0; k + 1 < stops.length; k++) {
      const a = [stops[k].r, stops[k].g, stops[k].b];
      const b = [stops[k + 1].r, stops[k + 1].g, stops[k + 1].b];
      const d = b.map((v, i) => v - a[i]);
      const len = d.reduce((sum, v) => sum + v * v, 0);
      const along = d.reduce((sum, v, i) => sum + v * (c[i] - a[i]), 0);
      const u = len ? Math.max(0, Math.min(1, along / len)) : 0;
      best = Math.min(best, Math.hypot(...c.map((v, i) => v - a[i] - u * d[i])));
    }
    if (best < 3) onScale++;
  }
  if (cells === 0) empty.push(id);
  else if (onScale / cells < 0.98) {
    bad.push(`${id} (${Math.round((100 * onScale) / cells)}% of cells on its scale)`);
  } else checked++;
}

console.log(`${checked} maps match their legend`);
if (empty.length) console.log(`nothing to check in this run: ${empty.join(", ")}`);
if (bad.length) {
  console.error(`FAIL: painted colours are not on the legend: ${bad.join(", ")}`);
  process.exit(1);
}
