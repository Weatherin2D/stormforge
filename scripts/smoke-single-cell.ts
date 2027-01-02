/**
 * Single-cell mode: in very unstable air, where one storm soon sets off others, only one
 * may be there at a time. Runs on the CPU, or on the GPU in Electron.
 * Parts: free (without the mode), one, two (a second warm bubble), moving (the map follows the storm).
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import { setSingleCell } from "../src/sim/singleCell";
import { findCells } from "../src/sim/stormFollow";
import { weismanKlemp } from "./weisman-klemp";
import type { SimBackend } from "../src/sim/SimBackend";

const NZ = 22;
/** Updraft of a storm, m/s. Another one is a storm of its own when it is this far away, m. */
const STORM = 8;
const APART = 8000;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
setToggles({ enableRadiation: false });

/** Strongest updraft, and for every two minutes that of any other storm, m/s. */
async function run(n: number, minutes: number, single: boolean, second = false, follow = false) {
  setSingleCell(single);
  const g = new Grid3D({ nx: n, ny: n, nz: NZ, zTop: 16000, xExtent: n * 1000, yExtent: n * 1000 });
  const gpu = onGpu ? new WebGPUBackend() : null;
  await gpu?.whenReady();
  const sim: SimBackend = gpu ?? new FluidSolver(g);
  // 18 g/kg over 30 °C ground: CAPE near 3900 J/kg.
  sim.rebuild(g, weismanKlemp(16000, 12, 81, { ground: 303, vapour: 0.018 }), {
    bubbleStrength: 3,
    bubbleRadiusFrac: 5 / n,
    bubbleAt: second ? { x: 0.3, y: 0.3 } : { x: 0.35, y: 0.5 },
    synoptic: {
      marine: false, latitudeDeg: 35, enabled: false, move: false,
      jetstream: false, fronts: [], centers: [],
    },
  });
  await gpu?.whenShadersReady();
  if (follow) sim.setFollowStorm(true);
  let peak = 0;
  const others: number[] = [];
  for (let s = 1; s <= minutes * 6; s++) {
    if (second && s === 31) {
      await gpu?.prepareCpuEdit();
      sim.respawnBubble({ bubbleStrength: 3, bubbleRadiusFrac: 5 / n, bubbleAt: { x: 0.75, y: 0.75 } });
    }
    await sim.step(10);
    if (s % 12) continue;
    await gpu?.syncFields();
    const w = sim.fields.w;
    const lift = new Float32Array(n * n);
    for (let k = 1; k < NZ; k++) for (let c = 0; c < n * n; c++) lift[c] = Math.max(lift[c], w[c + k * n * n]);
    const main = findCells(g, (c) => lift[c])[0];
    let other = 0;
    for (let c = 0; c < n * n && main; c++) {
      const d = Math.hypot(((c % n) + 0.5) * g.dx - main.x, (Math.floor(c / n) + 0.5) * g.dy - main.y);
      if (d > APART) other = Math.max(other, lift[c]);
    }
    for (const v of lift) peak = Math.max(peak, v);
    others.push(other);
  }
  setSingleCell(false);
  console.log(`${single ? "single cell" : "free"}: peak ${peak.toFixed(0)} m/s; elsewhere, every 2 min: ${others.map((o) => o.toFixed(0)).join(" ")}`);
  return { peak, minutes: 2 * others.filter((o) => o > STORM).length };
}

const part = typeof process !== "undefined" ? process.argv?.[2] : undefined;
const wanted = (name: string) => (part ? part === name : !onGpu || name === "two");
if (wanted("free")) {
  const r = await run(40, 50, false);
  check(r.minutes >= 10, `without the mode other storms follow (for ${r.minutes} min)`);
}
if (wanted("one")) {
  const r = await run(40, 60, true);
  check(r.peak > 40, `the storm is as strong as ever (${r.peak.toFixed(0)} m/s)`);
  check(r.minutes === 0, `it stays the only one (${r.minutes} min with another)`);
}
if (wanted("two")) {
  const free = await run(32, 20, false, true);
  const one = await run(32, 20, true, true);
  check(free.minutes >= 6, `two warm bubbles make two storms without the mode (for ${free.minutes} min)`);
  check(one.minutes === 0, `and one with it (${one.minutes} min with another)`);
  check(one.peak > 0.85 * free.peak, `which is as strong as before (${one.peak.toFixed(0)} against ${free.peak.toFixed(0)} m/s)`);
}
if (wanted("moving")) {
  const r = await run(32, 40, true, false, true);
  check(r.peak > 40 && r.minutes === 0, `one storm on a map that follows it too (${r.minutes} min with another)`);
}

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
