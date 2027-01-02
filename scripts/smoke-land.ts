/**
 * Every ready-made landscape of the land editor must be buildable and must stay calm in the solver:
 * with no storm the wind may bend over and around the hills, but nothing may blow up or drift, and
 * the picture handed to the 3D view must have no holes inside the hills.
 * Name landscapes on the command line to test only those.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { SURFACE_N, heightCap, openLevel, resampleField } from "../src/sim/surface";
import { drawLandscape, type LandFields, type LandscapeId } from "../src/sim/landShapes";

const ALL: LandscapeId[] = ["range", "peak", "hills", "valley", "coast", "island", "lakes", "forest"];
const picked = process.argv.slice(2) as LandscapeId[];
// Too dry for clouds: mountains set off real thunderstorms in moist air, and those are not the subject here.
const dry = (zTop: number, n: number) => defaultSounding(zTop, n).map((l) => ({ ...l, Td: l.T - 35 }));
const n = SURFACE_N * SURFACE_N;
let bad = 0;

for (const id of picked.length ? picked : ALL) {
  const g = new Grid3D({ nx: 32, ny: 32, nz: 28, zTop: 14000, xExtent: 64000, yExtent: 64000 });
  const f: LandFields = {
    terrain: new Float32Array(n), water: new Float32Array(n), kind: new Float32Array(n),
    waterTemp: new Float32Array(n), soil: new Float32Array(n), veg: new Float32Array(n),
  };
  drawLandscape(id, f, { seed: 1, ceiling: heightCap(g.lv), cellM: g.xExtent / SURFACE_N, waterC: 20 });
  const s = new FluidSolver(g);
  s.setRadiation({ enabled: true, latitudeDeg: 35, month: 6, solarHour: 12, diurnalSpeed: 1 });
  s.rebuild(g, dry(g.zTop, g.nz + 1), {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
    surface: { ...f, sstC: 20 },
  });
  const t0 = performance.now();
  const peak = (a: ArrayLike<number>) => {
    let m = 0;
    for (let i = 0; i < a.length; i++) {
      if (!Number.isFinite(a[i])) return Infinity;
      m = Math.max(m, Math.abs(a[i]));
    }
    return m;
  };
  const u0 = peak(s.fields.u);
  const log: number[] = [];
  for (let m = 0; m < 12; m++) {
    for (let k = 0; k < 6; k++) s.step(10);
    if (m % 3 === 2) log.push(peak(s.fields.w));
  }
  const u = peak(s.fields.u);
  const w = peak(s.fields.w);
  const top = peak(f.terrain);
  // Buried cells of the picture repeat the lowest open one.
  const h = resampleField(f.terrain, g.nx, g.ny);
  s.fields.qr.fill(0);
  let deep = 0;
  for (let c = 0; c < h.length; c++) if (h[c] > h[deep]) deep = c;
  const k0 = openLevel(h[deep], g.lv);
  s.fields.qr[deep + g.nx * g.ny * k0] = 0.001;
  const px = new Uint8Array(g.nx * g.ny * g.nz * 4);
  s.packVolumeRGBA(px);
  const i = deep % g.nx;
  const row = g.nz * (g.ny - 1 - Math.floor(deep / g.nx));
  const filled = px[(i + g.nx * row) * 4 + 2] > 0;
  const ok = w < 15 && u < u0 + 25 && filled;
  if (!ok) bad++;
  console.log(
    ok ? "ok  " : "FAIL", id.padEnd(7), `top ${top.toFixed(0)} m, w ${log.map((v) => v.toFixed(2)).join(" ")} m/s,`,
    `u ${u0.toFixed(1)} -> ${u.toFixed(1)} m/s, filled ${filled}, ${((performance.now() - t0) / 72).toFixed(0)} ms/step`,
  );
}
if (bad) process.exit(2);
console.log("PASS");
