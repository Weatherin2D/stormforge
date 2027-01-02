/**
 * The sun runs on storm time. A two hour day must bring the clock back to its
 * start after two storm hours, however the steps are cut, warm the ground by day
 * and cool it by night without wild temperatures, and hold still with the clock paused.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { DAY_LENGTHS, dayLengthIndex, DEFAULT_DAY_LENGTH, diurnalSpeedFor } from "../src/sim/SurfaceRadiation";

const bad: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad.push(what);
};
check(DAY_LENGTHS[dayLengthIndex(undefined)] === DEFAULT_DAY_LENGTH, "a save without a day length gets the default");
check(DAY_LENGTHS.every((h, i) => dayLengthIndex(24 / diurnalSpeedFor(h)) === i), "every day length survives a save");

function run(dt: number) {
  const g = new Grid3D({ nx: 8, ny: 8, nz: 24, zTop: 12000, xExtent: 16000, yExtent: 16000 });
  const s = new FluidSolver(g);
  s.rebuild(g, defaultSounding(12000, 41).map((l) => ({ ...l, Td: l.Td - 15 })), {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
  });
  s.setRadiation({ enabled: true, latitudeDeg: 35, month: 6, solarHour: 6, diurnalSpeed: diurnalSpeedFor(2) });
  let warmest = [-Infinity, 0], coldest = [Infinity, 0];
  while (s.time < 7200 - 1e-6) {
    s.step(dt);
    const ts = s.surfaceState!.ts.reduce((a, b) => a + b, 0) / 64;
    if (ts > warmest[0]) warmest = [ts, s.radiation.solarHour];
    if (s.time > 1800 && ts < coldest[0]) coldest = [ts, s.radiation.solarHour];
  }
  console.log(`${dt} s steps: warmest ground ${warmest[0].toFixed(1)} K at ${warmest[1].toFixed(1)}h, coldest ${coldest[0].toFixed(1)} K at ${coldest[1].toFixed(1)}h`);
  const off = Math.abs(((s.radiation.solarHour - 6 + 36) % 24) - 12);
  check(off < 0.01, `clock is back at 06:00 after two storm hours (${s.radiation.solarHour.toFixed(3)})`);
  check(warmest[1] > 11 && warmest[1] < 17, "ground is warmest around or after noon");
  check(coldest[1] > 20 || coldest[1] < 8, "ground is coldest at night");
  check(warmest[0] < 345 && coldest[0] > 255 && warmest[0] - coldest[0] > 4, "ground temperatures stay believable");
  return s;
}
run(30);
const s = run(4);
s.clockPaused = true;
const held = s.radiation.solarHour, t = s.time;
s.step(60);
check(s.time > t && s.radiation.solarHour === held, "a paused clock holds while the storm goes on");
if (bad.length) throw new Error(`${bad.length} failed`);
