/**
 * Daylight on maps of every size. The sun must stand where a round Earth puts it, a short day must
 * warm the air as much as a true one, noon must cross a wide map from east to west, and no map may
 * make heat of its own: coarse maps once carried hot air from under the lid down to the ground.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import {
  columnPlace, cosZenith, diurnalSpeedFor, EARTH_RADIUS, reseedLandMask, sunAt, sunDirection, sunHeights, sunOverCentre,
} from "../src/sim/SurfaceRadiation";

let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
const DEG = Math.PI / 180;
const RAD = { enabled: true, latitudeDeg: 35, month: 6, solarHour: 15, diurnalSpeed: 1 };
const out = { east: 0, north: 0, up: 0 };

// ---- Where the sun stands ---------------------------------------------------
let worst = 0;
for (const latitudeDeg of [-34, 0, 35, 70]) {
  for (const solarHour of [3, 9, 12, 17]) {
    const rad = { ...RAD, latitudeDeg, solarHour };
    const mid = sunOverCentre(rad);
    const seen = sunDirection(latitudeDeg, rad.month, solarHour);
    worst = Math.max(worst, Math.abs(mid.up - seen.y), Math.abs(mid.east - seen.x), Math.abs(mid.north + seen.z));
    for (const km of [50, 1000, 5000, 9000]) {
      for (let bearing = 0; bearing < 360; bearing += 45) {
        // The same place by latitude and longitude.
        const a = (km * 1000) / EARTH_RADIUS;
        const b = bearing * DEG;
        const phi = latitudeDeg * DEG;
        const lat = Math.asin(Math.sin(phi) * Math.cos(a) + Math.cos(phi) * Math.sin(a) * Math.cos(b));
        const lon = Math.atan2(Math.sin(b) * Math.sin(a) * Math.cos(phi), Math.cos(a) - Math.sin(phi) * Math.sin(lat));
        const true_ = cosZenith(lat / DEG, rad.month, solarHour + lon / DEG / 15);
        sunAt(mid, km * 1000 * Math.sin(b), km * 1000 * Math.cos(b), out);
        worst = Math.max(worst, Math.abs(out.up - true_), Math.abs(Math.hypot(out.east, out.north, out.up) - 1));
      }
    }
  }
}
check(worst < 1e-3, `sun height fits latitude and longitude everywhere (largest error ${worst.toExponential(1)})`);
const joined = new Grid3D({ nx: 16, ny: 16, nz: 16, zTop: 12000, xExtent: 8e6, yExtent: 8e6, wrap: true });
const one = sunHeights(RAD, columnPlace(joined));
check(one(0) === one(255), "a map with joined edges has one sun");

// ---- A run -------------------------------------------------------------------
function run(km: number, dayH: number, dt: number, from: number, hours: number, n = 16) {
  reseedLandMask(7);
  const g = new Grid3D({ nx: n, ny: n, nz: 32, zTop: 16000, xExtent: km * 1000, yExtent: km * 1000 });
  const s = new FluidSolver(g);
  s.hydrostatic = "on";
  s.rebuild(g, defaultSounding(16000, 41).map((l) => ({ ...l, Td: l.Td - 12 })), {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
  });
  s.setRadiation({ ...RAD, solarHour: from, diurnalSpeed: diurnalSpeedFor(dayH) });
  const row = n * (n >> 1);
  const west = row + 1;
  const mid = row + (n >> 1);
  const east = row + n - 2;
  const start = s.fields.theta[mid];
  const peak = { west: [0, 0], mid: [0, 0], east: [0, 0] };
  let warmest = 0;
  let mixed = 0;
  let t = 0;
  while (s.time < (hours * 3600 * dayH) / 24 - 1) {
    s.step(dt);
    t = (s.time * 24) / dayH / 3600;
    for (const [key, c] of [["west", west], ["mid", mid], ["east", east]] as const) {
      const sun = s.surfaceState!.swDown[c];
      if (sun > peak[key][0]) peak[key] = [sun, from + t];
    }
    for (let c = 0; c < n * n; c++) warmest = Math.max(warmest, s.fields.theta[c]);
    mixed = Math.max(mixed, s.surfaceState!.zi[mid]);
  }
  return { peak, rise: warmest - start, mixed };
}

// Sunrise to late afternoon on a true day and on a two hour day.
const slow = run(500, 24, 120, 6, 11);
const fast = run(500, 2, 30, 6, 11);
console.log(`     true day: +${slow.rise.toFixed(1)} K, mixed ${slow.mixed.toFixed(0)} m; two hour day: +${fast.rise.toFixed(1)} K, mixed ${fast.mixed.toFixed(0)} m`);
check(slow.rise > 3 && slow.rise < 10, "a June day at 35° warms the lowest air by 3 to 10 K, and makes no heat of its own");
check(Math.abs(fast.rise - slow.rise) < 1, "a two hour day warms the air as much as a true one");
check(Math.abs(fast.mixed / slow.mixed - 1) < 0.2, "and mixes it as deep");

const wide = run(8000, 2, 60, 5, 15);
const { west, mid, east } = wide.peak;
console.log(`     8,000 km: noon in the east at ${east[1].toFixed(1)}h, middle ${mid[1].toFixed(1)}h, west ${west[1].toFixed(1)}h`);
check(Math.abs(mid[1] - 12) < 0.6, "noon in the middle of the map is at 12");
check(east[1] < mid[1] - 1.8 && west[1] > mid[1] + 1.8, "noon comes hours earlier in the east and later in the west");
check(wide.rise > 3 && wide.rise < 12, `the warmest air of a wide map stays believable (+${wide.rise.toFixed(1)} K)`);

if (failed) {
  console.error(`FAIL: ${failed} daylight checks`);
  process.exit(2);
}
console.log("OK");
