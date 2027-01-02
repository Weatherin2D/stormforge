/**
 * The hands-on tools: each one changes the air where it was used and nowhere else, on flat, wrapped,
 * painted and nested maps, and the solver goes on running afterwards.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { applyStir, type StirAction } from "../src/sim/stir";
import { SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

const sounding = defaultSounding(12000, 41);
const make = (wrap = false) =>
  new Grid3D({ nx: 32, ny: 32, nz: 24, zTop: 12000, xExtent: 32000, yExtent: 32000, wrap });
function start(g: Grid3D, bubbleStrength = 0, surface?: never): FluidSolver {
  const s = new FluidSolver(g);
  s.rebuild(g, sounding, { bubbleStrength, surface });
  return s;
}
const at = { x: 0.25, y: 0.75 };
const use = (kind: StirAction["kind"], strength: number, more: Partial<StirAction> = {}): StirAction => ({
  kind,
  at,
  radiusM: 4000,
  strength,
  ...more,
});
/** Cell under the chosen place, and one far from it. */
const here = (g: Grid3D, k = 1) => g.idx(8, 24, k);
const far = (g: Grid3D, k = 1) => g.idx(24, 8, k);

{
  const g = make();
  const s = start(g);
  const f = s.fields;
  const was = f.theta.slice();
  s.stir(use("cold", 8));
  check(was[here(g)] - f.theta[here(g)] > 6 && f.theta[far(g)] === was[far(g)], "a cold blast cools its own place only");
  check(f.w[g.wIdx(8, 24, 2)] < -2, `and sends the air down (${f.w[g.wIdx(8, 24, 2)].toFixed(1)} m/s)`);
  for (let i = 0; i < 30; i++) s.step(4);
  check(f.u.every(Number.isFinite) && f.theta.every(Number.isFinite), "the storm runs on afterwards");
}

{
  const g = make();
  const f = start(g).fields;
  const qv = f.qv.slice();
  check(applyStir(g, f, use("moist", 1)) && f.qv[here(g)] > qv[here(g)] * 1.05 && f.qv[far(g)] === qv[far(g)], "moisture is added there");
  const damp = f.qv[here(g)];
  console.log(`     qv ${(qv[here(g)] * 1000).toFixed(1)} g/kg, ${(damp * 1000).toFixed(1)} after adding moisture`);
  applyStir(g, f, use("dry", 1));
  const left = f.qv[here(g)] / damp;
  check(left < 0.3, `and dry air takes it out (${left.toFixed(2)} of it left)`);
}

{
  const g = make();
  const f = start(g).fields;
  const u = f.u.slice();
  const v = f.v.slice();
  applyStir(g, f, use("wind", 20, { fromDeg: 270 }));
  const du = f.u[g.uIdx(8, 24, 1)] - u[g.uIdx(8, 24, 1)];
  const dv = f.v[g.vIdx(8, 24, 1)] - v[g.vIdx(8, 24, 1)];
  check(du > 15 && Math.abs(dv) < 1e-3, `a west wind blows east (${du.toFixed(1)}, ${dv.toFixed(1)} m/s)`);
}

for (const spin of [1, -1] as const) {
  const g = make();
  const f = start(g).fields;
  const v = f.v.slice();
  applyStir(g, f, use("spin", 20, { spin }));
  // East of the middle an anticlockwise swirl goes north, west of it south.
  const east = f.v[g.vIdx(10, 24, 1)] - v[g.vIdx(10, 24, 1)];
  const west = f.v[g.vIdx(5, 24, 1)] - v[g.vIdx(5, 24, 1)];
  check(east * spin > 8 && west * spin < -8, `spin ${spin} turns the right way (${east.toFixed(1)}, ${west.toFixed(1)} m/s)`);
}

{
  const g = make();
  const s = start(g, 4);
  s.stir({ ...use("seed", 1), at: { x: 0.5, y: 0.5 } });
  for (let i = 0; i < 120; i++) s.step(5);
  const f = s.fields;
  // The column with the most supercooled cloud.
  let best = -1;
  let most = 0;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const id = g.idx(i, j, k);
        if (f.qc[id] > most && f.theta[id] * (f.p0[k] / 1e5) ** 0.2857 < 268) (most = f.qc[id]), (best = id);
      }
    }
  }
  check(best >= 0, "a bubble grows a cloud with supercooled water");
  if (best >= 0) {
    const i = best % g.nx;
    const j = Math.floor(best / g.nx) % g.ny;
    const spot = { x: (i + 0.5) / g.nx, y: (j + 0.5) / g.ny };
    const ice = f.qi[best];
    check(applyStir(g, f, { ...use("seed", 1), at: spot }) && f.qc[best] < most * 0.5 && f.qi[best] > ice, "seeding freezes it");
    check(applyStir(g, f, { ...use("clear", 1), at: spot }) && f.qc[best] + f.qi[best] + f.qs[best] < 1e-9, "clearing removes it");
  }
}

{
  const g = make();
  const f = start(g).fields;
  check(!applyStir(g, f, use("seed", 1)) && !applyStir(g, f, use("clear", 1)), "clear air gives seeding and clearing nothing to do");
}

{
  const g = make(true);
  const f = start(g).fields;
  const was = f.theta.slice();
  const u = f.u.slice();
  applyStir(g, f, { ...use("cold", 8), at: { x: 0, y: 0.5 } });
  applyStir(g, f, { ...use("wind", 20), at: { x: 0, y: 0.5 } });
  const drop = (i: number) => was[g.idx(i, 16, 1)] - f.theta[g.idx(i, 16, 1)];
  check(drop(31) > 4 && Math.abs(drop(0) - drop(31)) < 1e-3, "on a wrapped map it reaches over the edge");
  const face = (i: number) => f.u[g.uIdx(i, 16, 1)] - u[g.uIdx(i, 16, 1)];
  check(face(0) > 10 && Math.abs(face(0) - face(32)) < 1e-4, "and the joined wind faces still agree");
}

{
  const g = make();
  // A plateau 2.5 km high over the western half.
  const terrain = Array.from({ length: SURFACE_N * SURFACE_N }, (_, n) => (n % SURFACE_N < SURFACE_N / 2 ? 2500 : 0));
  const s = start(g, 0, { terrain, nest: null } as never);
  const was = s.fields.theta.slice();
  s.stir(use("cold", 8));
  const d = (k: number) => was[here(g, k)] - s.fields.theta[here(g, k)];
  // Cells inside the hill repeat the lowest open one.
  const lowest = s.displayOpenK![here(g, 0)];
  check(lowest > 1 && Math.abs(d(1) - d(lowest)) < 1e-3 && d(6) > 4, `on a plateau it works above the ground (${d(6).toFixed(1)} K at 3.25 km)`);
}

{
  const g = make();
  const nest = { x0: 0.1, y0: 0.5, x1: 0.5, y1: 0.9, refinement: 2 };
  const s = start(g, 0, { nest } as never);
  const child = s.displayGrid;
  const was = s.displayFields.theta.slice();
  s.stir(use("cold", 8));
  // 0.25, 0.75 of the whole map is 0.375, 0.625 of the nest.
  const i = Math.floor(0.375 * child.nx);
  const j = Math.floor(0.625 * child.ny);
  const id = child.idx(i, j, 1);
  check(child !== g && was[id] - s.displayFields.theta[id] > 6, "the nest gets it at the same place");
}

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  process.exitCode = 1;
} else console.log("OK");
