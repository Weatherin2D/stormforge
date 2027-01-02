/**
 * Marine stratus with no seeder. Air is well mixed under an inversion and just
 * short of saturation at the top, as in a real marine layer. A sea a few
 * degrees warmer than the air must moisten it into a cloud deck below the
 * inversion. The same air over a colder sea must stay clearer.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";

const g = new Grid3D({
  nx: 12,
  ny: 12,
  nz: 28,
  zTop: 4000,
  xExtent: 48000,
  yExtent: 48000,
});

const INVERSION = 800;
const sounding = defaultSounding(4000, 28);
for (const lvl of sounding) {
  if (lvl.z < INVERSION) {
    lvl.T = 286 - 0.0106 * lvl.z;
    lvl.Td = 280.4 - 0.0019 * lvl.z;
  } else if (lvl.z < 1500) {
    lvl.T = 284 + 0.004 * (lvl.z - INVERSION);
    lvl.Td = 270;
  }
}

function run(sstC: number) {
  const n = SURFACE_N * SURFACE_N;
  const s = new FluidSolver(g);
  s.setRadiation({
    enabled: true, latitudeDeg: 35, month: 6, solarHour: 1, diurnalSpeed: 1,
  });
  // Pattern off: it would chill the air over any painted sea by itself.
  s.rebuild(g, sounding, {
    bubbleStrength: 0,
    synoptic: {
      marine: false, latitudeDeg: 35, enabled: false, jetstream: false,
      fronts: [], centers: [],
    },
    surface: {
      water: new Float32Array(n).fill(1),
      kind: new Float32Array(n).fill(2),
      waterTemp: new Float32Array(n).fill(sstC),
      sstC,
    },
  });
  // Air takes about 2.5 h to cross the domain; by 3 h the deck has settled.
  for (let i = 0; i < 180; i++) s.step(60);
  const f = s.fields;
  const cols = g.nx * g.ny;
  let deck = 0;
  let above = 0;
  let max = 0;
  for (let c = 0; c < cols; c++) {
    let path = 0;
    for (let k = 0; k < g.nz; k++) {
      const qc = f.qc[c + k * cols];
      const z = (k + 0.5) * g.dz;
      if (z < INVERSION + 2 * g.dz) path += qc * f.rho0[k] * g.dz * 1000;
      else above = Math.max(above, qc);
      max = Math.max(max, qc);
    }
    deck += path / cols;
  }
  const st = s.surfaceState!;
  const mean = (a: Float32Array) => a.reduce((x, y) => x + y, 0) / cols;
  const r = { sstC, waterPath: deck, above, max, heat: mean(st.sh), evap: mean(st.lh) };
  console.log(
    `sea ${sstC} C: cloud water ${deck.toFixed(1)} g/m2, max ${(max * 1000).toFixed(3)} g/kg, above inversion ${(above * 1000).toFixed(3)} g/kg, heat ${r.heat.toFixed(1)} evaporation ${r.evap.toFixed(1)} W/m2`,
  );
  return r;
}

const warm = run(17);
const cold = run(8);
function check(ok: boolean, msg: string): void {
  if (ok) return;
  console.error(`FAIL: ${msg}`);
  process.exit(2);
}
check(warm.waterPath > 2 && warm.max > 1e-5, "no marine-layer cloud below the inversion");
check(warm.above < 1e-5, "cloud above the inversion");
check(cold.waterPath < 0.7 * warm.waterPath, "a colder sea makes as much cloud");
console.log("OK");
