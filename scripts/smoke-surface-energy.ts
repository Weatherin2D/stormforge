/**
 * Surface energy balance against known physics. Columns only, no dynamics:
 * sunlight by latitude, season and hour; a full day over bare ground, grass,
 * forest, lake, and ocean; energy conservation; and cloud shading.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields, initFromSounding } from "../src/sim/InitFromSounding";
import { CP, LV, exnerFromP, type SoundingLevel } from "../src/sim/thermo";
import { resetAdvanced } from "../src/sim/AdvancedSettings";
import {
  clearSkySolar,
  initSurfaceState,
  stepSurfaceEnergy,
  subgridShare,
  type SurfaceContext,
} from "../src/sim/surfaceEnergy";
import { COVER_LAKE, COVER_LAND, COVER_OCEAN } from "../src/sim/surface";

resetAdvanced();
let failed = 0;
function check(name: string, value: number, lo: number, hi: number, unit = ""): void {
  const ok = value >= lo && value <= hi;
  if (!ok) failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}: ${value.toFixed(2)}${unit} (expected ${lo} to ${hi})`,
  );
}

// ---- Sunlight ------------------------------------------------------------
const dayLength = (lat: number, month: number) => {
  let n = 0;
  for (let m = 0; m < 1440; m++) if (clearSkySolar(lat, month, m / 60) > 0.5) n++;
  return n / 60;
};
check("noon sun, equator, March", clearSkySolar(0, 3, 12), 980, 1100, " W/m2");
check("noon sun, 45N, June", clearSkySolar(45, 6, 12), 900, 1020, " W/m2");
check("noon sun, 45N, December", clearSkySolar(45, 12, 12), 280, 420, " W/m2");
check("noon sun, 45S, December", clearSkySolar(-45, 12, 12), 920, 1080, " W/m2");
check("day length, equator, June", dayLength(0, 6), 11.6, 12.3, " h");
check("day length, 60N, June", dayLength(60, 6), 17.5, 19.2, " h");
check("day length, 60N, December", dayLength(60, 12), 5, 6.6, " h");
check("polar night, 80N, December", dayLength(80, 12), 0, 0, " h");
check("midnight sun, 80N, June", dayLength(80, 6), 24, 24, " h");

// ---- One day over five surfaces -------------------------------------------
const grid = new Grid3D({
  nx: 8, ny: 8, nz: 60, zTop: 12000, xExtent: 32000, yExtent: 32000,
});
/** Morning air: 6 K/km lapse, 16 °C at the ground, moderately humid. */
function morning(): SoundingLevel[] {
  const out: SoundingLevel[] = [];
  for (let n = 0; n <= 60; n++) {
    const z = n * 200;
    const T = Math.max(217, 289 - 0.006 * z);
    out.push({
      z,
      p: 101300 * Math.pow(1 - (0.006 * Math.min(z, 11900)) / 289, 9.81 / (287.05 * 0.006)),
      T,
      Td: T - 5 - z / 500,
      u: 4,
      v: 0,
    });
  }
  return out;
}
const surfaces = [
  { name: "dry grass", kind: COVER_LAND, soil: 0, veg: 0 },
  { name: "wet soil", kind: COVER_LAND, soil: 1, veg: 0 },
  { name: "forest", kind: COVER_LAND, soil: 0.7, veg: 1 },
  { name: "lake", kind: COVER_LAKE, soil: 0, veg: 0 },
  { name: "ocean", kind: COVER_OCEAN, soil: 0, veg: 0 },
];
function setup(hour: number, lat = 40, month = 7) {
  const f = createFields(grid);
  initFromSounding(grid, morning(), f, {
    bubbleStrength: 0,
    synoptic: {
      marine: false, latitudeDeg: lat, enabled: false, jetstream: false,
      fronts: [], centers: [],
    },
  });
  const n = grid.nx * grid.ny;
  const ctx: SurfaceContext = {
    landMask: new Float32Array(n).fill(1),
    kind: new Float32Array(n),
    soil: new Float32Array(n),
    veg: new Float32Array(n),
    waterTemp: new Float32Array(n).fill(16),
    radiation: { enabled: true, latitudeDeg: lat, month, solarHour: hour, diurnalSpeed: 1 },
  };
  for (let s = 0; s < n; s++) {
    const c = surfaces[s % grid.nx] ?? surfaces[0];
    ctx.kind![s] = c.kind;
    ctx.soil![s] = c.soil;
    ctx.veg![s] = c.veg;
  }
  return { f, ctx };
}
/** Column heat (J/m²) and vapour (kg/m²) in one column. */
function column(f: ReturnType<typeof createFields>, s: number) {
  let heat = 0;
  let water = 0;
  for (let k = 0; k < grid.nz; k++) {
    const id = s + k * grid.nx * grid.ny;
    heat += CP * f.rho0[k] * grid.dz * f.theta[id];
    water += f.rho0[k] * grid.dz * f.qv[id];
  }
  return { heat, water };
}

const { f, ctx } = setup(5);
const st = initSurfaceState(grid, f, ctx);
const row = 3 * grid.nx;
const track = surfaces.map(() => ({
  tsMax: 0, tsMin: 999, hMax: -999, hMin: 999, leMax: 0, ziMax: 0, hourMax: 0,
  airMax: 0, airMin: 999, sumH: 0, sumE: 0,
}));
const before = surfaces.map((_, n) => column(f, row + n));
const DT = 120;
for (let t = 0; t < 86400; t += DT) {
  stepSurfaceEnergy(grid, f, DT, ctx, st);
  // Hold the wind: friction has no pressure gradient to work against here.
  f.u.fill(4);
  ctx.radiation.solarHour = (ctx.radiation.solarHour + DT / 3600) % 24;
  surfaces.forEach((_, n) => {
    const s = row + n;
    const q = track[n];
    if (st.ts[s] > q.tsMax) { q.tsMax = st.ts[s]; q.hourMax = ctx.radiation.solarHour; }
    q.tsMin = Math.min(q.tsMin, st.ts[s]);
    q.hMax = Math.max(q.hMax, st.sh[s]);
    q.hMin = Math.min(q.hMin, st.sh[s]);
    q.leMax = Math.max(q.leMax, st.lh[s]);
    q.ziMax = Math.max(q.ziMax, st.zi[s]);
    const air = f.theta[s] * exnerFromP(f.p0[0]);
    q.airMax = Math.max(q.airMax, air);
    q.airMin = Math.min(q.airMin, air);
    // θ-weighted column heat grows by H / Π at the ground level.
    q.sumH += (st.sh[s] * DT) / exnerFromP(f.p0[0]);
    q.sumE += (st.lh[s] * DT) / LV;
  });
}
surfaces.forEach((c, n) => {
  const q = track[n];
  console.log(
    `     ${c.name.padEnd(9)} skin ${(q.tsMin - 273.15).toFixed(1)}..${(q.tsMax - 273.15).toFixed(1)}C at ${q.hourMax.toFixed(1)}h` +
      `  air ${(q.airMin - 273.15).toFixed(1)}..${(q.airMax - 273.15).toFixed(1)}C  H ${q.hMin.toFixed(0)}..${q.hMax.toFixed(0)}` +
      `  LE<${q.leMax.toFixed(0)} W/m2  mixed layer ${q.ziMax.toFixed(0)} m`,
  );
});
const [bare, wet, forest, lake, ocean] = track;
check("dry grass peak skin above air", bare.tsMax - bare.airMax, 8, 25, " K");
check("dry grass skin peak time", bare.hourMax, 12, 14.5, " h");
check("dry grass skin day range", bare.tsMax - bare.tsMin, 18, 45, " K");
check("dry grass peak heat flux", bare.hMax, 250, 480, " W/m2");
check("night heat flux over land", bare.hMin, -80, -2, " W/m2");
check("wet soil cooler than dry grass at peak", bare.tsMax - wet.tsMax, 5, 30, " K");
check("wet soil evaporates more", wet.leMax - bare.leMax, 150, 600, " W/m2");
check("forest cooler than dry grass at peak", bare.tsMax - forest.tsMax, 5, 35, " K");
check("forest peak evaporation", forest.leMax, 150, 600, " W/m2");
check("afternoon mixed layer, dry grass", bare.ziMax, 1200, 3500, " m");
check("mixed layer deeper over dry grass than forest", bare.ziMax - forest.ziMax, 50, 2500, " m");
check("ocean skin day range", ocean.tsMax - ocean.tsMin, 0.02, 0.6, " K");
check("lake range beats ocean", (lake.tsMax - lake.tsMin) / (ocean.tsMax - ocean.tsMin), 3, 12);
surfaces.forEach((c, n) => {
  const after = column(f, row + n);
  const q = track[n];
  const dh = after.heat - before[n].heat;
  const dw = after.water - before[n].water;
  check(`${c.name} heat budget error`, Math.abs(dh - q.sumH) / 86400, 0, 1.5, " W/m2");
  check(`${c.name} water budget error`, Math.abs(dw - q.sumE), 0, 0.02, " mm");
});

// ---- Clouds ----------------------------------------------------------------
function cloudRun(hour: number, qc: number) {
  const r = setup(hour);
  for (let k = 8; k < 12; k++) {
    for (let s = 0; s < grid.nx * grid.ny; s++) r.f.qc[s + k * grid.nx * grid.ny] = qc;
  }
  const g = initSurfaceState(grid, r.f, r.ctx);
  const top = row + 11 * grid.nx * grid.ny;
  const th0 = r.f.theta[top];
  stepSurfaceEnergy(grid, r.f, 600, r.ctx, g);
  return { sw: g.swDown[row], ts: g.ts[row], cool: ((r.f.theta[top] - th0) * 3600) / 600 };
}
const clearNoon = cloudRun(12, 0);
const greyNoon = cloudRun(12, 4e-4);
const clearNight = cloudRun(0, 0);
const greyNight = cloudRun(0, 4e-4);
check("sunlight through 300 g/m2 cloud", greyNoon.sw / clearNoon.sw, 0.1, 0.35);
check("overcast noon ground is cooler", clearNoon.ts - greyNoon.ts, 5, 35, " K");
check("overcast night ground is warmer", greyNight.ts - clearNight.ts, 1, 12, " K");
check("cloud-top cooling at night", greyNight.cool, -5, -0.3, " K/h");

// ---- Grid resolution -------------------------------------------------------
check("boundary-layer scheme share at 4 km", subgridShare(4000, 1500), 0.85, 1);
check("boundary-layer scheme share at 250 m", subgridShare(250, 1500), 0, 0.45);

if (failed) {
  console.error(`FAIL: ${failed} surface energy checks`);
  process.exit(2);
}
console.log("OK");
