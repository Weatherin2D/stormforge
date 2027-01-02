/**
 * Friction against textbook behaviour. A steady 10 m/s wind aloft over grass
 * at 45°N, through two days and nights, with only Coriolis, the surface, and
 * boundary-layer mixing acting. Near the ground it must slow and turn toward
 * low pressure (left), more at night than by day. At night the air above the
 * calm surface layer must speed up past the pressure-driven wind.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { applyCoriolis } from "../src/sim/turbulence";
import { initSurfaceState, stepSurfaceEnergy } from "../src/sim/surfaceEnergy";
import { DEFAULT_RADIATION } from "../src/sim/SurfaceRadiation";
import { exnerFromP, type SoundingLevel } from "../src/sim/thermo";

const g = new Grid3D({ nx: 4, ny: 4, nz: 40, zTop: 6000 });
const GEO = 10;
const levels: SoundingLevel[] = [];
for (let n = 0; n <= 60; n++) {
  const z = n * 100;
  const p = 1e5 * Math.exp(-z / 8200);
  const th = 290 + (z > 1000 ? 0.005 * (z - 1000) : 0);
  levels.push({ z, p, T: th * exnerFromP(p), Td: 270 - 0.004 * z, u: GEO, v: 0 });
}
const s = new FluidSolver(g);
s.rebuild(g, levels, {
  bubbleStrength: 0,
  synoptic: { enabled: false, marine: false, latitudeDeg: 45, jetstream: false, fronts: [], centers: [] },
} as any);
const f = s.fields;
const radiation = { ...DEFAULT_RADIATION, enabled: true, latitudeDeg: 45, month: 6, solarHour: 6 };
const ctx = { landMask: new Float32Array(g.nx * g.ny).fill(1), radiation };
const st = initSurfaceState(g, f, ctx);
const wind = (k: number) => {
  const u = f.u[g.uIdx(2, 2, k)];
  const v = f.v[g.vIdx(2, 2, k)];
  return { speed: Math.hypot(u, v), left: (Math.atan2(v, u) * 180) / Math.PI };
};
const at: Record<number, { speed: number; left: number }> = {};
const dt = 60;
let jet = 0;
const near: Record<number, { ts: number; t2: number; t1: number; w10: number; w1: number }> = {};
for (let n = 1; n <= 48 * 60; n++) {
  applyCoriolis(g, f, dt, 45, null);
  stepSurfaceEnergy(g, f, dt, ctx, st);
  radiation.solarHour = (radiation.solarHour + dt / 3600) % 24;
  // Strongest wind below 600 m through the second night (20h to 06h).
  if (n > 38 * 60) for (let k = 0; (k + 0.5) * g.dz < 600; k++) jet = Math.max(jet, wind(k).speed);
  if (n % 180 === 0) {
    const w = wind(0);
    let top = 0;
    let kTop = 0;
    for (let k = 0; k < g.nz; k++) if (wind(k).speed > top) { top = wind(k).speed; kTop = k; }
    const h = 6 + n / 60;
    at[h] = w;
    near[h] = {
      ts: st.ts[5], t2: f.t2m![5], w10: f.wind10![5], w1: w.speed,
      t1: f.theta[5] * exnerFromP(f.p0[0]),
    };
    console.log(
      `run ${String(h % 24).padStart(2, "0")}h: ${(0.5 * g.dz).toFixed(0)} m wind ${w.speed.toFixed(1)} m/s turned ${w.left.toFixed(0)} deg left, ` +
        `fastest ${top.toFixed(1)} m/s at ${((kTop + 0.5) * g.dz).toFixed(0)} m, mixed layer ${st.zi[5].toFixed(0)} m`,
    );
  }
}
console.log(`night jet ${jet.toFixed(1)} m/s`);
// Second day at 15h, second night at 03h.
const day = at[39];
const night = at[51];
const problems: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) problems.push(msg); };
check(day.speed > 0.5 * GEO && day.speed < 0.95 * GEO, "daytime surface wind is not 50 to 95 % of the wind aloft");
check(day.left > 3 && day.left < 30, "daytime wind is not turned 3 to 30 deg left");
check(night.speed < day.speed, "surface wind does not drop at night");
check(night.left > day.left && night.left < 60, "night wind does not turn further left");
check(jet > 1.05 * GEO && jet < 1.6 * GEO, "no low-level jet at night");

// 2 m air sits between the skin and the lowest level: warmer than that level on
// a summer afternoon, cooler on a clear night. 10 m wind is lighter than 75 m wind.
for (const h of [39, 51]) {
  const d = near[h];
  console.log(`${h % 24}h: ground ${d.ts.toFixed(1)} K, 2 m ${d.t2.toFixed(1)} K, ${0.5 * g.dz} m ${d.t1.toFixed(1)} K; wind 10 m ${d.w10.toFixed(1)}, ${0.5 * g.dz} m ${d.w1.toFixed(1)} m/s`);
}
check(near[39].t2 > near[39].t1 + 0.5 && near[39].t2 < near[39].ts, "2 m air is not warm on a sunny afternoon");
check(near[51].t2 < near[51].t1 - 0.5 && near[51].t2 >= near[51].ts, "2 m air is not cool on a clear night");
check(near[39].w10 < near[39].w1 && near[51].w10 < 0.8 * near[51].w1, "10 m wind is not lighter than the level above");
check(near[51].w10 < near[39].w10, "10 m wind does not drop at night");

// Riding along with a storm must not change the wind over the ground.
const lowest = [0, 6].map((frameU) => {
  s.rebuild(g, levels, {
    bubbleStrength: 0,
    synoptic: { enabled: false, marine: false, latitudeDeg: 45, jetstream: false, fronts: [], centers: [] },
  } as any);
  const q = s.fields;
  for (let n = 0; n < q.u.length; n++) q.u[n] -= frameU;
  const c = { ...ctx, radiation: { ...radiation, solarHour: 12 }, frameU, frameV: 0 };
  const state = initSurfaceState(g, q, c);
  for (let n = 0; n < 30; n++) stepSurfaceEnergy(g, q, 60, c, state);
  return q.u[g.uIdx(2, 2, 0)] + frameU;
});
console.log(`wind over ground after 30 min: ${lowest[0].toFixed(3)} fixed grid, ${lowest[1].toFixed(3)} moving grid`);
check(Math.abs(lowest[0] - lowest[1]) < 0.01 && lowest[0] < 9.5, "friction depends on the moving frame");
if (problems.length) {
  console.error("FAIL: " + problems.join("; "));
  process.exit(1);
}
console.log("OK");
