/**
 * Only real thunderstorms flash. Built clouds check the rule on both lightning
 * paths: warm cumulus, a weak shower with a little graupel, and a leftover
 * anvil stay quiet, a strong storm flashes at a realistic rate.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { sampleProxyLightning } from "../src/sim/proxyLightning";
import { TFromTheta, defaultSounding } from "../src/sim/thermo";

const N = 32;
const g = new Grid3D({ nx: N, ny: N, nz: 40, zTop: 14000, xExtent: 32000, yExtent: 32000 });

interface Cloud { w: number; radius: number; qc?: number; qr?: number; qi?: number; qg?: number; top: number }

/** Flashes per minute on the charge-field path and on the graphics path. */
function flashes(cloud: Cloud): [number, number] {
  const s = new FluidSolver(g);
  s.rebuild(g, defaultSounding(14000, 41), { bubbleStrength: 0 });
  const f = s.fields;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        if (Math.hypot(i - 16, j - 16) > cloud.radius) continue;
        const id = i + N * (j + N * k);
        const tc = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
        if (tc < cloud.top || tc > 18) continue;
        f.w[g.wIdx(i, j, k)] = cloud.w;
        f.qc[id] = cloud.qc ?? 0;
        f.qr[id] = tc > 0 ? cloud.qr ?? 0 : 0;
        f.qi[id] = tc < -10 ? cloud.qi ?? 0 : 0;
        f.qg[id] = tc < 0 ? cloud.qg ?? 0 : 0;
      }
    }
  }
  // Give every column plenty of charge, so only the thunderstorm rule can say no.
  const raw = s as unknown as { charge: Float32Array; chargeCol: Float32Array };
  raw.chargeCol.fill(20);
  for (let id = 0; id < raw.charge.length; id++) raw.charge[id] = ((id / (N * N)) | 0) % 8 < 4 ? 10 : -10;
  const rate = (list: { rate: number }[]) => list.reduce((m, c) => Math.max(m, c.rate), 0);
  return [rate(s.sampleDisplayLightning()), rate(sampleProxyLightning(g, f).candidates)];
}

const cases: [string, Cloud, number, number][] = [
  ["fair-weather cumulus", { w: 6, radius: 2, qc: 1e-3, top: 0 }, 0, 0],
  ["warm rain shower", { w: 10, radius: 3, qc: 2e-3, qr: 3e-3, top: -5 }, 0, 0],
  ["icy cumulus, little graupel", { w: 8, radius: 2, qc: 1e-3, qr: 5e-4, qi: 1e-4, qg: 1e-4, top: -18 }, 0, 0],
  ["leftover anvil", { w: 0, radius: 10, qi: 1.5e-3, top: -55 }, 0, 0],
  ["ordinary thunderstorm", { w: 12, radius: 2, qc: 1e-3, qr: 2e-3, qi: 3e-4, qg: 2e-3, top: -45 }, 0.5, 15],
  ["severe thunderstorm", { w: 30, radius: 4, qc: 2e-3, qr: 4e-3, qi: 1e-3, qg: 6e-3, top: -55 }, 30, 90],
];
let bad = 0;
for (const [name, cloud, lo, hi] of cases) {
  const [cpu, gpu] = flashes(cloud);
  const ok = [cpu, gpu].every((r) => r >= lo && r <= hi) && Math.abs(cpu - gpu) < 0.01;
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${name}: ${cpu.toFixed(1)} and ${gpu.toFixed(1)} flashes/min, expected ${lo} to ${hi}`);
}
if (bad) {
  console.log("FAIL: lightning");
  process.exit(1);
}
console.log("OK");
