/**
 * Winds around drawn highs and lows must follow the real balance of pressure
 * force, Coriolis and curvature: right speed, right way round in each
 * hemisphere, weaker on a bigger map, and capped around a high. Friction must
 * then turn the surface wind in toward a low and out of a high. Air over a
 * painted sea must start near that sea's temperature.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";
import type { SynopticSetup } from "../src/sim/synoptic";
import { resetAdvanced } from "../src/sim/AdvancedSettings";

resetAdvanced();
const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };

const levels = defaultSounding(12000, 25).map((l) => ({ ...l, u: 0, v: 0 }));
function build(kind: "low" | "high", km: number, latitudeDeg: number, hPa = 10) {
  const g = new Grid3D({ nx: 41, ny: 41, nz: 24, zTop: 12000, xExtent: km * 1000, yExtent: km * 1000 });
  const s = new FluidSolver(g);
  s.hydrostatic = "on";
  const synoptic: SynopticSetup = {
    marine: false, latitudeDeg, enabled: true, jetstream: false, move: false, fronts: [],
    centers: [{ id: "c", kind, enabled: true, x: 0.5, y: 0.5, hPa }],
  };
  s.setRadiation({ enabled: true, latitudeDeg, month: 6, solarHour: 12, diurnalSpeed: 1 });
  s.rebuild(g, levels, { bubbleStrength: 0, synoptic });
  return s;
}

/** Mean anticlockwise and outward wind on a ring one Gaussian width out. */
function ring(s: FluidSolver) {
  const { grid: g, fields: f } = s;
  let spin = 0, out = 0;
  const N = 48;
  for (let n = 0; n < N; n++) {
    const a = (2 * Math.PI * n) / N;
    const i = Math.round(20 + 0.16 * 40 * Math.cos(a));
    const j = Math.round(20 + 0.16 * 40 * Math.sin(a));
    const d = Math.hypot(i - 20, j - 20);
    const c = (i - 20) / d, q = (j - 20) / d;
    const u = g.uCenter(f.u, i, j, 0), v = g.vCenter(f.v, i, j, 0);
    spin += (v * c - u * q) / N;
    out += (u * c + v * q) / N;
  }
  return { spin, out };
}

/** The same balance solved separately from the solver's own formula. */
function theory(kind: "low" | "high", km: number, lat: number, hPa = 10): number {
  const R = 0.16 * km * 1000;
  const force = (hPa * 100 * Math.exp(-0.5)) / R / 1.17;
  const f = 2 * 7.2921e-5 * Math.sin((Math.abs(lat) * Math.PI) / 180);
  let v = 0;
  for (let n = 0; n < 60000; n++) {
    const pull = kind === "low" ? force - v * v / R : force + v * v / R;
    v += 0.002 * (pull / f - v) * Math.min(1, (f * R) / 100);
    if (kind === "high" && v > 0.5 * f * R) return 0.5 * f * R;
  }
  return v;
}

for (const [kind, km, lat] of [
  ["low", 3000, 45], ["low", 1500, 45], ["low", 3000, -45], ["high", 3000, 45], ["high", 3000, -45], ["high", 640, 45],
] as const) {
  const r = ring(build(kind, km, lat));
  const speed = theory(kind, km, lat) * Math.exp(-250 / 1600);
  const sign = (kind === "low" ? 1 : -1) * Math.sign(lat);
  console.log(`${kind} 10 hPa, ${km} km map, ${lat}: ${r.spin.toFixed(1)} m/s round it, theory ${(sign * speed).toFixed(1)}`);
  check(Math.abs(r.spin - sign * speed) < 0.12 * speed + 0.3, `${kind} on ${km} km at ${lat} has the wrong wind`);
}

for (const kind of ["low", "high"] as const) {
  const s = build(kind, 3000, 45);
  for (let n = 0; n < 72; n++) s.step(300);
  const r = ring(s);
  console.log(`${kind} after 6 h: ${r.spin.toFixed(1)} m/s round it, ${r.out.toFixed(1)} m/s outward`);
  check(kind === "low" ? r.spin > 1 && r.out < -0.3 : r.spin < -1 && r.out > 0.3, `friction does not turn the wind ${kind === "low" ? "into the low" : "out of the high"}`);
}

const n = SURFACE_N * SURFACE_N;
const seaAir = [5, 28].map((sstC) => {
  const g = new Grid3D({ nx: 12, ny: 12, nz: 24, zTop: 6000, xExtent: 240000, yExtent: 240000 });
  const s = new FluidSolver(g);
  s.rebuild(g, levels, {
    bubbleStrength: 0,
    synoptic: { marine: false, latitudeDeg: 35, enabled: true, jetstream: false, move: false, fronts: [], centers: [] },
    surface: {
      water: new Float32Array(n).fill(1), kind: new Float32Array(n).fill(2),
      waterTemp: new Float32Array(n).fill(sstC), sstC,
    },
  });
  return s.fields.theta[5 + 5 * 12] - s.fields.theta0[0];
});
console.log(`air over the sea against the land sounding: ${seaAir[0].toFixed(1)} K over 5 C water, ${seaAir[1].toFixed(1)} K over 28 C water`);
check(seaAir[0] < -3 && seaAir[1] > seaAir[0] + 3, "sea air ignores the water temperature");

if (problems.length) {
  for (const p of problems) console.error(`FAIL: ${p}`);
  process.exit(1);
}
console.log("OK");
