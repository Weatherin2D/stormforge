/**
 * Drawn fronts must do the same on both solvers: move alike, carry their cold air along, and be found in
 * the air near the ground. Runs in a window with a graphics card (npm run smoke-all -- --gpu fronts).
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";
import { groundAir } from "../src/sim/fronts";
import { getActiveSynoptic, type SynopticSetup } from "../src/sim/synoptic";
import { setToggles } from "../src/sim/AdvancedSettings";
import type { SimBackend } from "../src/sim/SimBackend";

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

const g = new Grid3D({ nx: 48, ny: 16, nz: 16, zTop: 12000, xExtent: 96e3, yExtent: 32e3 });
const synoptic: SynopticSetup = {
  marine: false, latitudeDeg: 40, enabled: true, jetstream: false, move: true, moveSpeed: 36, centers: [],
  fronts: [{ id: "a", kind: "cold", enabled: true, force: 1.5, points: [{ x: 0.25, y: -0.5 }, { x: 0.3, y: 0.5 }, { x: 0.25, y: 1.5 }] }],
};
const sounding = defaultSounding(12000, 25).map((l) => ({ ...l, Td: l.Td - 12 }));
setToggles({ enableRadiation: false });

async function run(sim: SimBackend, gpu?: WebGPUBackend) {
  sim.rebuild(g, sounding, { bubbleStrength: 0, synoptic });
  await gpu?.whenShadersReady();
  while (sim.time < 1500) await sim.step(20);
  await gpu?.syncFields();
  const front = getActiveSynoptic().fronts[0];
  const mid = front.points[front.points.length >> 1];
  const air = groundAir(g, sim.fields);
  return { x: mid.x * 96, strength: front.strength!, pulled: !!front.pull, air: Float32Array.from(air.theta), bal: sim.fields.uBal!.slice() };
}

const cpu = await run(new FluidSolver(g));
const card = new WebGPUBackend();
await card.whenReady();
if (!card.available) throw new Error(`WebGPU unavailable (${card.initFailure ?? "unknown"})`);
const gpu = await run(card, card);
const errors = card.validationErrors();
check(!errors.length, `no errors from the graphics card ${errors.slice(0, 2).join(" | ")}`);
check(cpu.x > 35 && Math.abs(cpu.x - gpu.x) < 2, `the line goes as far on both (${cpu.x.toFixed(1)} and ${gpu.x.toFixed(1)} km)`);
check(gpu.pulled && Math.abs(cpu.strength - gpu.strength) < 0.06, `both measure the same strength (${cpu.strength.toFixed(3)} and ${gpu.strength.toFixed(3)})`);
let apart = 0;
let bal = 0;
for (let c = 0; c < cpu.air.length; c++) apart += Math.abs(cpu.air[c] - gpu.air[c]) / cpu.air.length;
for (let c = 0; c < cpu.bal.length; c++) bal = Math.max(bal, Math.abs(cpu.bal[c] - gpu.bal[c]));
check(apart < 0.5, `the air near the ground is alike (${apart.toFixed(2)} K apart on average)`);
check(bal < 4, `the balanced wind moves with the front on both (at most ${bal.toFixed(1)} m/s apart)`);
if (failures.length) throw new Error(`FAIL: ${failures.length} check(s) failed`);
console.log("OK");
