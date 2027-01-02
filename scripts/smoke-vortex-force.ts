/**
 * A tornado's wind acting back on the simulated air (vortexForce.ts).
 *
 *  - The grid's wind is drawn up to the tornado's, either way round, and never
 *    past it, and what it gains comes out of the ring of storm around it.
 *  - In a running solver the pressure falls in the middle, air is drawn along,
 *    and rain and cloud are carried round.
 *  - A wrapped map does it the same across the seam. Without a tornado, or on a
 *    grid too coarse to hold any of it, nothing changes.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { createFields, type SimFields } from "../src/sim/InitFromSounding";
import type { TornadoState } from "../src/sim/tornado";
import { prepareVortices, stepVortexForce } from "../src/sim/vortexForce";
import { weismanKlemp } from "./weisman-klemp";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

function tornado(x: number, y: number, spin: 1 | -1, wind = 70): TornadoState {
  return {
    id: 1, x, y, topX: x, topY: y, base: 900, u: 0, v: 0, wind, peakWind: wind, core: 150,
    width: 500, spin, stage: "mature", onGround: true, age: 300, rain: 0,
  } as TornadoState;
}

const make = (wrap = false, cell = 500, n = 40) =>
  new Grid3D({ nx: n, ny: n, nz: 24, zTop: 14400, xExtent: n * cell, yExtent: n * cell, wrap });

/** A broad, slowly turning storm: solid turning out to 3 km, dying away beyond. */
function swirl(g: Grid3D, f: SimFields, x: number, y: number, peak: number, mean = 0): void {
  const at = (r: number) => (peak * 2 * r * 3000) / (r * r + 9e6);
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i <= g.nx; i++) {
        const a = i * g.dx - x;
        const b = (j + 0.5) * g.dy - y;
        const r = Math.max(1, Math.hypot(a, b));
        f.u[g.uIdx(i, j, k)] = mean - (b / r) * at(r);
      }
    }
    for (let j = 0; j <= g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const a = (i + 0.5) * g.dx - x;
        const b = j * g.dy - y;
        const r = Math.max(1, Math.hypot(a, b));
        f.v[g.vIdx(i, j, k)] = (a / r) * at(r);
      }
    }
  }
}

/** Mean wind along circles between two radii, and the angular momentum inside the outer one. */
function turning(g: Grid3D, f: SimFields, x: number, y: number, r0: number, r1: number, k: number, mean = 0) {
  let sum = 0;
  let n = 0;
  let momentum = 0;
  for (let j = 0; j < g.ny; j++) {
    for (let i = 0; i < g.nx; i++) {
      const a = (i + 0.5) * g.dx - x;
      const b = (j + 0.5) * g.dy - y;
      const r = Math.hypot(a, b);
      if (r < 1 || r >= r1) continue;
      const m = a * g.vCenter(f.v, i, j, k) - b * (g.uCenter(f.u, i, j, k) - mean);
      momentum += m;
      if (r < r0) continue;
      sum += m / r;
      n++;
    }
  }
  return { wind: sum / Math.max(1, n), momentum };
}

for (const spin of [1, -1] as const) {
  const g = make();
  const f = createFields(g);
  const t = tornado(10100, 9900, spin);
  swirl(g, f, t.x, t.y, 8 * spin, 12);
  const before = turning(g, f, t.x, t.y, 500, 1000, 1, 12);
  const around = turning(g, f, t.x, t.y, 500, 3500, 1, 12).momentum;
  let lost = 0;
  for (let n = 0; n < 60; n++) {
    stepVortexForce(g, f, prepareVortices(g, f, [t])!, 5);
    if (n === 11) lost = turning(g, f, t.x, t.y, 500, 3500, 1, 12).momentum / around - 1;
  }
  const after = turning(g, f, t.x, t.y, 500, 1000, 1, 12);
  const own = (2 * 70 * 150 * 750) / (750 ** 2 + 300 ** 2);
  const name = spin > 0 ? "anticlockwise" : "clockwise";
  console.log(`${name}: 750 m out ${before.wind.toFixed(1)} -> ${after.wind.toFixed(1)} m/s, the tornado has ${own.toFixed(1)}; total spin ${(lost * 100).toFixed(1)}%`);
  check(after.wind * spin > 0.8 * own && after.wind * spin < 1.1 * own, `${name}: the grid's wind follows the tornado's`);
  check(Math.abs(lost) < 0.12, `${name}: the spin comes out of the storm around it`);
}

{
  const g = make(false, 500);
  const f = createFields(g);
  swirl(g, f, 10000, 10000, 25);
  const was = turning(g, f, 10000, 10000, 500, 1500, 1).wind;
  const weak = prepareVortices(g, f, [tornado(10000, 10000, 1, 12)])!;
  for (let n = 0; n < 40; n++) stepVortexForce(g, f, weak, 5);
  const now = turning(g, f, 10000, 10000, 500, 1500, 1).wind;
  check(now > 0.97 * was, `a weak vortex does not brake a stronger storm (${was.toFixed(1)} -> ${now.toFixed(1)} m/s)`);
  check(prepareVortices(g, f, []) === null, "no tornado, nothing to do");
  const coarse = make(false, 3000);
  check(prepareVortices(coarse, createFields(coarse), [tornado(60000, 60000, 1)]) === null, "too coarse a grid is left alone");
}

{
  // The same vortex in the middle of a wrapped map and on its corner.
  const g = make(true);
  const runAt = (x: number, y: number): SimFields => {
    const f = createFields(g);
    for (let n = 0; n < 20; n++) stepVortexForce(g, f, prepareVortices(g, f, [tornado(x, y, 1)])!, 5);
    return f;
  };
  const mid = runAt(10100, 9900);
  const seam = runAt(100, 19900);
  let worst = 0;
  let most = 0;
  for (let j = 0; j < g.ny; j++) {
    for (let i = 0; i < g.nx; i++) {
      const a = mid.u[g.uIdx(i, j, 1)];
      const b = seam.u[g.uIdx((i + 20) % g.nx, (j + 20) % g.ny, 1)];
      worst = Math.max(worst, Math.abs(a - b));
      most = Math.max(most, Math.abs(a));
    }
  }
  check(most > 5 && worst < 0.01, `the same across a wrapped edge (differs by ${worst.toFixed(4)} of ${most.toFixed(1)} m/s)`);
}

{
  const run = (on: boolean) => {
    const g = make(false, 500, 36);
    const s = new FluidSolver(g);
    const sounding = weismanKlemp(14400, 0);
    for (const l of sounding) l.u = l.v = 0;
    const synoptic = { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] };
    s.rebuild(g, sounding, { bubbleStrength: 0, synoptic } as never);
    const x = 9000;
    const y = 9000;
    swirl(g, s.fields, x, y, 6);
    // Rain and cloud on the east side only.
    for (let k = 0; k < 10; k++) {
      for (let j = 0; j < g.ny; j++) {
        for (let i = 0; i < g.nx; i++) {
          const d = Math.hypot((i + 0.5) * g.dx - x - 1000, (j + 0.5) * g.dy - y);
          const id = g.idx(i, j, k);
          s.fields.qr[id] = 0.004 * Math.exp(-((d / 600) ** 2));
          s.fields.qc[id] = 0.002 * Math.exp(-((d / 600) ** 2));
        }
      }
    }
    // Pressure and draught before the turning has had time to break up.
    let low = 0;
    let lift = 0;
    for (let n = 0; n < 40; n++) {
      if (on) s.setVortices([tornado(x, y, 1)]);
      s.step(6);
    }
    const f = s.fields;
    for (let k = 0; k < 4; k++) {
      let ring = 0;
      let count = 0;
      for (let j = 0; j < g.ny; j++) {
        for (let i = 0; i < g.nx; i++) {
          const d = Math.hypot((i + 0.5) * g.dx - x, (j + 0.5) * g.dy - y);
          if (d > 2000 && d < 4000) {
            ring += f.p[g.idx(i, j, k)];
            count++;
          }
        }
      }
      let mid = 0;
      for (const j of [17, 18]) for (const i of [17, 18]) mid += f.p[g.idx(i, j, k)] / 4;
      low += (mid - ring / count) / 4;
    }
    for (let id = 0; id < f.w.length; id++) lift = Math.max(lift, Math.abs(f.w[id]));
    // Rain and cloud that have got round to the far, west side.
    let west = 0;
    let all = 0;
    for (let k = 0; k < 10; k++) {
      for (let j = 0; j < g.ny; j++) {
        for (let i = 0; i < g.nx; i++) {
          const q = f.qr[g.idx(i, j, k)] + f.qc[g.idx(i, j, k)];
          all += q;
          if ((i + 0.5) * g.dx - x < -300) west += q;
        }
      }
    }
    let finite = true;
    for (const a of [f.u, f.v, f.w, f.p, f.theta]) for (const q of a) if (!Number.isFinite(q)) finite = false;
    return { low, lift, west: west / Math.max(1e-9, all), wind: turning(g, f, x, y, 500, 1250, 1).wind, finite };
  };
  const off = run(false);
  const on = run(true);
  console.log("without", off, "\nwith", on);
  check(on.finite, "every value stays finite");
  check(on.wind > off.wind + 5, "the running solver keeps the turning wind");
  check(on.low < off.low, "pressure falls in the middle");
  check(on.lift > off.lift, "the air answers with drafts of its own");
  check(on.west > off.west + 0.1, `rain and cloud are carried round it (${(off.west * 100).toFixed(0)}% on the far side without, ${(on.west * 100).toFixed(0)}% with)`);
}

console.log(failed ? `FAILED ${failed}` : "ALL PASS");
if (failed) process.exit(1);
