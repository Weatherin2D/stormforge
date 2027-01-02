/**
 * Painted land on the graphics card must behave as on the processor: the same wind over the hills, the
 * same ground over water, wet soil and forest, rain that lands on the slopes, and no walls at the steps of the hills.
 * Needs a graphics card (npm run smoke-webgpu-land). Name cases on the command line to test only those.
 */
import "./even-air";
import { Grid3D, type GridConfig } from "../src/sim/Grid3D";
import { setAdvanced } from "../src/sim/AdvancedSettings";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend, preferWebGpuSolver } from "../src/sim/WebGPUBackend";
import { DEFAULT_CLEAR_AIR } from "../src/sim/clearAir";
import { drawLandscape, type LandFields, type LandscapeId } from "../src/sim/landShapes";
import { planOverLand } from "../src/sim/levels";
import { SURFACE_N, heightCap } from "../src/sim/surface";
import { GROUND_STRIDE } from "../src/sim/surfaceEnergyWgsl";
import { defaultSounding } from "../src/sim/thermo";
import { LAYER_PRESETS } from "../src/setup/DetailControls";

const fail = (msg: string): never => {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
};
const { nz: _nz, ...fine } = LAYER_PRESETS.balanced;

interface Case { name: string; land: LandscapeId; grid?: Partial<GridConfig>; storm?: boolean; minutes: number; slopeWind?: number }
const CASES: Case[] = [
  { name: "peak", land: "peak", minutes: 10 },
  { name: "peak-slope-winds", land: "peak", minutes: 10, slopeWind: 2.5 },
  { name: "range-storm", land: "range", storm: true, minutes: 28 },
  { name: "coast", land: "coast", minutes: 10 },
  { name: "lakes-wrapped", land: "lakes", grid: { wrap: true }, minutes: 10 },
  { name: "forest", land: "forest", minutes: 5 },
  { name: "hills-layers", land: "hills", grid: { nz: 36, layers: planOverLand(fine, 1500), clearAir: DEFAULT_CLEAR_AIR }, minutes: 10 },
];
const picked = typeof process === "undefined" ? [] : process.argv.slice(2);
const bad: string[] = [];

const gpu = new WebGPUBackend();
await gpu.whenReady();
if (!gpu.available) fail(`WebGPU unavailable (${gpu.initFailure ?? "unknown"})`);

for (const c of CASES.filter((q) => !picked.length || picked.includes(q.name))) {
  const g = new Grid3D({ nx: 24, ny: 24, nz: 28, zTop: 14000, xExtent: 36000, yExtent: 36000, ...c.grid });
  setAdvanced({ slopeWind: c.slopeWind ?? 1 });
  const many = SURFACE_N * SURFACE_N;
  const blank = () => new Float32Array(many);
  const land: LandFields = { terrain: blank(), water: blank(), kind: blank(), waterTemp: blank(), soil: blank(), veg: blank() };
  drawLandscape(c.land, land, { seed: 1, ceiling: Math.min(2500, heightCap(g.lv)), cellM: g.xExtent / SURFACE_N, waterC: 20 });
  const surface = { ...land, sstC: 20 };
  if (!preferWebGpuSolver(g, "off", surface)) bad.push(`${c.name}: painted land takes the run off the graphics card`);
  const sounding = defaultSounding(g.zTop, 57).map((l) => (c.storm ? l : { ...l, Td: l.T - 35 }));
  const opts = {
    bubbleStrength: c.storm ? 5 : 0,
    bubbleAt: c.storm ? { x: 0.45, y: 0.5 } : undefined,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
    surface,
  };
  const rad = { enabled: true, latitudeDeg: 35, month: 6, solarHour: 15, diurnalSpeed: 1 };
  // The rebuild on the processor draws the patchiness of the ground anew; the graphics card then uses the same.
  const cpu = new FluidSolver(g);
  cpu.hydrostatic = gpu.hydrostatic = "off";
  cpu.setRadiation(rad);
  gpu.setRadiation(rad);
  cpu.rebuild(g, sounding, opts);
  gpu.rebuild(g, sounding, opts);
  await gpu.whenShadersReady();
  const open = gpu.displayOpenK ?? new Uint16Array(g.nx * g.ny);
  const n2 = g.nx * g.ny;
  const u0 = cpu.fields.u.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  const start = gpu.fields.theta.reduce((m, x, i) => Math.max(m, Math.abs(x - cpu.fields.theta[i])), 0);
  if (start > 1e-4) bad.push(`${c.name}: the two start ${start.toFixed(2)} K apart`);

  for (const until of [2, c.minutes]) {
    while (cpu.time < until * 60 - 1) {
      cpu.step(10);
      await gpu.step(10);
    }
    const errs = gpu.validationErrors();
    if (errs.length) fail(`${c.name}: ${errs[0]}`);
    await gpu.syncFields();
    const A = cpu.fields;
    const B = gpu.fields;
    /** Root mean square of a field's departure from its level mean, and of the difference, over open air. */
    const match = (a: Float32Array, b: Float32Array) => {
      let d2 = 0;
      let n = 0;
      let most = 0;
      let mostB = 0;
      for (let k = 0; k < g.nz; k++) for (let s = 0; s < n2; s++) {
        if (k < open[s]) continue;
        const p = s + n2 * k;
        if (!Number.isFinite(b[p])) fail(`${c.name}: a field is not finite`);
        d2 += (a[p] - b[p]) ** 2;
        n++;
        most = Math.max(most, Math.abs(a[p]));
        mostB = Math.max(mostB, Math.abs(b[p]));
      }
      return { off: Math.sqrt(d2 / n), most, mostB };
    };
    const w = match(A.w, B.w);
    const th = match(A.theta, B.theta);
    const qv = match(A.qv, B.qv);
    const u = (f: typeof A) => f.u.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    const G = await gpu.readGround();
    const st = cpu.surfaceState!;
    let skin = 0;
    let heat = 0;
    for (let s = 0; s < n2; s++) {
      skin += Math.abs(st.ts[s] - G[s * GROUND_STRIDE]) / n2;
      heat += Math.abs(st.sh[s] - G[s * GROUND_STRIDE + 4]) / n2;
    }
    console.log(
      `${c.name} +${until} min: w ${w.most.toFixed(2)} / ${w.mostB.toFixed(2)} m/s, off by ${w.off.toFixed(3)}; theta off ${th.off.toFixed(3)} K; ` +
      `vapour off ${(qv.off * 1000).toFixed(3)} g/kg; wind ${u(A).toFixed(1)} / ${u(B).toFixed(1)}; skin off ${skin.toFixed(2)} K, heat off ${heat.toFixed(1)} W/m2; steps ${cpu.stepCount} / ${gpu.stepCount}`,
    );
    const loose = until > 2 ? (c.storm ? 8 : 3) : 1;
    if (w.off > 0.06 * loose + 0.04 * w.most) bad.push(`${c.name} +${until}: updrafts differ by ${w.off.toFixed(3)} m/s`);
    // A storm grows small differences fast.
    if (th.off > (c.storm && until > 2 ? 1.2 : 0.06 * loose)) bad.push(`${c.name} +${until}: temperatures differ by ${th.off.toFixed(3)} K`);
    if (u(B) > u0 + (c.storm ? 40 : 20)) bad.push(`${c.name} +${until}: wind of ${u(B).toFixed(0)} m/s`);
    // The ground first runs after two minutes of steps on the graphics card, so look at it later.
    if (until > 2 && !c.storm && skin > 1) bad.push(`${c.name} +${until}: ground temperatures differ by ${skin.toFixed(2)} K`);
  }

  // Inside the hills the cells repeat the lowest open one, so the wind meets no wall at a step.
  const f = gpu.fields;
  let inside = 0;
  for (let s = 0; s < n2; s++) for (let k = 0; k < open[s]; k++) {
    const p = s + n2 * k;
    const top = s + n2 * open[s];
    const i = s % g.nx;
    const j = (s - i) / g.nx;
    const edge = Math.max(open[s], open[g.nearI(i - 1) + g.nx * j]);
    inside = Math.max(
      inside, Math.abs(f.w[p] - f.w[top]), Math.abs(f.u[g.uIdx(i, j, k)] - f.u[g.uIdx(i, j, edge)]),
      1000 * Math.abs(f.qr[p] - f.qr[top]), Math.abs(f.theta[p] - f.theta0[k] - f.theta[top] + f.theta0[open[s]]),
    );
  }
  if (inside > 2e-3) bad.push(`${c.name}: cells inside a hill do not fit the air above (${inside})`);

  if (c.storm) {
    const sum = (a: Float32Array, hill: boolean) => a.reduce((m, x, s) => m + (!hill || open[s] > 0 ? x / n2 : 0), 0);
    const [ra, rb] = [sum(cpu.fields.rainAccum, false), sum(f.rainAccum, false)];
    const [ha, hb] = [sum(cpu.fields.rainAccum, true), sum(f.rainAccum, true)];
    console.log(`${c.name}: rain on the ground ${ra.toFixed(3)} / ${rb.toFixed(3)} mm, of it on hills ${ha.toFixed(3)} / ${hb.toFixed(3)}`);
    if (!(hb > 0.01)) bad.push(`${c.name}: no rain lands on the hills`);
    if (Math.abs(rb - ra) > 0.35 * ra) bad.push(`${c.name}: rain amounts differ`);
  }
  await gpu.syncDisplay();
}
if (bad.length) fail(bad.join("; "));
console.log("OK");
