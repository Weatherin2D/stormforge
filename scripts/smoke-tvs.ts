/**
 * Tornado vortex signatures on the radar velocity map.
 *
 *  - A tornado in rain gives strong wind toward the radar beside strong wind away
 *    from it, on the right sides for the way it turns, and the scan marks it.
 *  - Nothing is marked without a tornado, for a weak one, or for one in clear air
 *    that has not picked anything up. One that has is seen by its debris.
 */
import { Palette } from "../src/render/map2d/palette";
import { MAP_PRODUCTS } from "../src/sim/mapProducts";
import { RadarScan, TVS_SHEAR, type ScanVortex } from "../src/render/map2d/radarScan";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

const N = 112;
const SIDE = 56_000;
const refl = new Palette(MAP_PRODUCTS.refl);
const at = (palette: Palette, v: number) =>
  (v - palette.meta.scale!.min) / (palette.meta.scale!.max - palette.meta.scale!.min);
const velocity = new Palette(MAP_PRODUCTS.doppler);

/** One turn of the radar. `wind(x, y)` is the cells' wind along the beam, metres from the radar. */
function look(dbz: number, vortices: ScanVortex[], time = 600, storm = (_x: number, _y: number) => 0) {
  // The cells hold the outer part of a tornado's wind (see vortexForce.ts).
  const wind = (x: number, y: number) => {
    let along = storm(x, y);
    for (const s of vortices) {
      const a = x - (s.x - 0.5) * SIDE;
      const b = y - (s.y - 0.5) * SIDE;
      const turn = (2 * s.wind * s.core * s.spin) / (a * a + b * b + 300 * 300);
      along += (turn * (a * y - b * x)) / Math.max(1, Math.hypot(x, y));
    }
    return along;
  };
  const scan = new RadarScan();
  scan.setArea(N, N, SIDE, SIDE);
  const field = new Float32Array(N * N);
  for (let row = 0; row < N; row++) {
    for (let i = 0; i < N; i++) {
      field[row * N + i] = at(velocity, wind(((i + 0.5) / N - 0.5) * SIDE, (0.5 - (row + 0.5) / N) * SIDE));
    }
  }
  const echo = new Float32Array(N * N).fill(at(refl, dbz));
  scan.sweep({ product: "doppler", palette: velocity, field, echo: { field: echo, palette: refl }, time, clutter: true, vortices });
  return scan;
}

const make = (east: number, north: number, spin: 1 | -1, wind = 70, core = 150, width = 0): ScanVortex => ({
  x: 0.5 + east / SIDE, y: 0.5 + north / SIDE, wind, core, spin, width,
});

for (const [east, north] of [[1500, -1000], [3900, -1300], [0, 15000], [-12000, -9000], [20000, 4000]]) {
  for (const spin of [1, -1] as const) {
    const found = look(45, [make(east, north, spin)]).signatures;
    const km = found.length ? Math.hypot((found[0].x - 0.5) * SIDE - east, (found[0].y - 0.5) * SIDE - north) / 1000 : 99;
    check(
      found.length === 1 && found[0].spin === spin && km < 0.7,
      `${spin > 0 ? "anticlockwise" : "clockwise"} at ${(Math.hypot(east, north) / 1000).toFixed(0)} km: ` +
        `${found.length} marked, ${km.toFixed(2)} km off, ${found[0]?.shear.toFixed(0)} m/s across`,
    );
  }
}

{
  // North of the radar an anticlockwise tornado blows away from it on the east side.
  const scan = look(45, [make(0, 15000, 1)]) as unknown as { speed: Float32Array; gates: number };
  const gate = Math.floor(15000 / 250);
  let east = 0;
  let west = 0;
  for (let b = 0; b < 4; b++) {
    east = Math.max(east, scan.speed[b * scan.gates + gate]);
    west = Math.min(west, scan.speed[(719 - b) * scan.gates + gate]);
  }
  check(east > 15 && west < -15, `away from the radar on its right (${east.toFixed(0)} m/s), toward it on its left (${west.toFixed(0)} m/s)`);
}

{
  let wrong = 0;
  const gust = (x: number, y: number) => 18 * Math.sin(x / 3000) * Math.cos(y / 2500);
  for (let n = 0; n < 12; n++) for (const dbz of [12, 25, 45]) wrong += look(dbz, [], n * 137, gust).signatures.length;
  check(wrong === 0, `no tornado, no mark, in 36 scans of gusty rain (${wrong})`);
  check(look(45, [make(0, 15000, 1, 20, 60)]).signatures.length === 0, "a weak vortex stays below the mark");
  check(look(-20, [make(0, 15000, 1)]).signatures.length === 0, "a funnel in clear air is not seen");
  check(look(-20, [make(0, 15000, 1, 70, 150, 600)]).signatures.length === 1, "a tornado that lofts debris is");
  check(TVS_SHEAR === 36, "marked from 70 knots");
}

console.log(failed ? `FAILED ${failed}` : "ALL PASS");
if (failed) process.exit(1);
