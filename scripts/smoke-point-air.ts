/** The conditions readout: air at one point agrees with the solver's own columns and with the maps. */
import "./even-air";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { feelsLike, sampleAir } from "../src/sim/pointAir";
import { TFromTheta, defaultSounding } from "../src/sim/thermo";

let failures = 0;
function near(got: number, want: number, within: number, what: string): void {
  if (Math.abs(got - want) <= within) return;
  console.error(`FAIL ${what}: ${got}, expected ${want} ± ${within}`);
  failures++;
}

const plans = [null, { surfaceM: 25, fineM: 200, shape: 1.5, maxM: 800, rounds: 8 }];
for (const layers of plans) {
  const grid = new Grid3D({ nx: 16, ny: 16, nz: 32, zTop: 12000, layers });
  const name = layers ? "thin layers" : "equal layers";
  const s = new FluidSolver(grid);
  s.rebuild(grid, defaultSounding(12000, 41), { bubbleStrength: 0 });
  s.setRadiation({ enabled: true, solarHour: 14, month: 1, latitudeDeg: -34 });
  for (let n = 0; n < 20; n++) s.step(5);
  const f = s.fields;
  const at = { xn: 5.5 / 16, yn: 9.5 / 16, land: 0 };
  const c = 5 + 9 * 16;

  // In the middle of a cell the reading is that cell.
  for (const k of [0, 3, 12]) {
    const id = grid.idx(5, 9, k);
    const a = sampleAir(grid, f, { ...at, agl: grid.lv.zc[k] });
    near(a.tC, TFromTheta(f.theta[id], f.p0[k]) - 273.15, 0.05, `${name}: temperature of layer ${k}`);
    near(a.hPa, (f.p0[k] + f.rho0[k] * f.p[id]) / 100, 0.1, `${name}: pressure of layer ${k}`);
    near(a.u, grid.uCenter(f.u, 5, 9, k), 0.01, `${name}: wind of layer ${k}`);
    if (a.tdC > a.tC + 0.5) near(a.tdC, a.tC, 0.5, `${name}: dewpoint of layer ${k}`);
  }
  // At eye level it is the temperature on the 2 m map, and the wind on the 10 m map.
  const eye = sampleAir(grid, f, { ...at, agl: 2 });
  near(eye.tC, f.t2m![c] - 273.15, 0.1, `${name}: 2 m temperature`);
  near(Math.hypot(eye.u, eye.v), f.wind10![c], 0.1, `${name}: 10 m wind`);
  // Pressure falls about 12 hPa in the first hundred metres.
  near(eye.hPa - sampleAir(grid, f, { ...at, agl: 102 }).hPa, 11.5, 1, `${name}: pressure drop over 100 m`);
  // No jump where the near-ground part takes over.
  const z1 = grid.lv.zc[0];
  const under = sampleAir(grid, f, { ...at, agl: z1 - 0.01 });
  const over = sampleAir(grid, f, { ...at, agl: z1 + 0.01 });
  near(under.tC, over.tC, 0.02, `${name}: temperature across the lowest layer`);
  near(under.hPa, over.hPa, 0.1, `${name}: pressure across the lowest layer`);
  // Off the edge, and on a map that travels.
  const corner = sampleAir(grid, f, { xn: 0, yn: 1, agl: 2, land: 0 }, null, { u: 7, v: 0 });
  if (!Object.values(corner).every(Number.isFinite)) near(NaN, 0, 0, `${name}: corner`);
}
// Bureau of Meteorology table: 30 °C, 50 % (dewpoint 18.4), calm.
near(feelsLike(30, 18.4, 0), 33, 0.3, "apparent temperature");

if (failures) process.exit(2);
console.log("OK point air: columns, 2 m temperature, 10 m wind, pressure");
