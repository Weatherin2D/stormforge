/**
 * A warm bubble goes where it was placed: at the start and later on, across a wrapped edge,
 * on top of painted mountains, inside a nest, and on maps with very coarse cells.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { BUBBLE_RADIUS_FRAC, type InitOptions, type MapSpot } from "../src/sim/InitFromSounding";
import { SURFACE_N } from "../src/sim/surface";
import { defaultSounding } from "../src/sim/thermo";
import type { SimFields } from "../src/sim/InitFromSounding";

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

const sounding = defaultSounding(12000, 41);
const make = (km = 64, wrap = false) =>
  new Grid3D({ nx: 32, ny: 32, nz: 24, zTop: 12000, xExtent: km * 1000, yExtent: km * 1000, wrap });

/** Centre of the added warmth (0..1 from the west and south, and metres up) and its peak. */
function warmth(g: Grid3D, now: SimFields, before: Float32Array) {
  let sum = 0;
  let x = 0;
  let y = 0;
  let z = 0;
  let peak = 0;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const d = now.theta[g.idx(i, j, k)] - before[g.idx(i, j, k)];
        if (d <= 1e-3) continue;
        sum += d;
        x += (d * (i + 0.5)) / g.nx;
        y += (d * (j + 0.5)) / g.ny;
        z += d * (k + 0.5) * g.dz;
        peak = Math.max(peak, d);
      }
    }
  }
  return { x: x / sum, y: y / sum, z: z / sum, peak };
}
const near = (w: { x: number; y: number }, at: MapSpot, tol = 0.02) =>
  Math.abs(w.x - at.x) < tol && Math.abs(w.y - at.y) < tol;
const show = (w: { x: number; y: number; z: number; peak: number }) =>
  `x ${w.x.toFixed(3)} y ${w.y.toFixed(3)} z ${w.z.toFixed(0)} m, ${w.peak.toFixed(2)} K`;

function start(g: Grid3D, opts: InitOptions): FluidSolver {
  const s = new FluidSolver(g);
  s.rebuild(g, sounding, opts);
  return s;
}
const add = (s: FluidSolver, bubbleAt?: MapSpot) =>
  s.respawnBubble({ bubbleStrength: 4, bubbleRadiusFrac: BUBBLE_RADIUS_FRAC, bubbleAt });

const at = { x: 0.25, y: 0.7 };

{
  const g = make();
  const calm = start(g, { bubbleStrength: 0 }).fields.theta.slice();
  const first = warmth(g, start(g, { bubbleStrength: 4, bubbleAt: at }).fields, calm);
  check(near(first, at), `the first bubble starts where it was placed (${show(first)})`);
  const s = start(g, { bubbleStrength: 0 });
  add(s, at);
  const later = warmth(g, s.fields, calm);
  check(near(later, at) && Math.abs(later.peak - first.peak) < 1e-3, `an added bubble is the same one (${show(later)})`);
  const before = s.fields.theta.slice();
  add(s);
  check(near(warmth(g, s.fields, before), { x: 0.5, y: 0.5 }), "without a place it goes to the middle");
  s.reset(sounding, { bubbleStrength: 4, bubbleAt: at });
  check(near(warmth(g, s.fields, calm), at), "a restart puts the first bubble back in its place");
}

{
  const g = make(64, true);
  const s = start(g, { bubbleStrength: 0 });
  const before = s.fields.theta.slice();
  add(s, { x: 0, y: 0.5 });
  const row = (i: number) => s.fields.theta[g.idx(i, 16, 2)] - before[g.idx(i, 16, 2)];
  check(row(0) > 0.5 && Math.abs(row(0) - row(31)) < 1e-3, "on a wrapped map it reaches over the edge");
}

{
  const g = make(10000);
  const s = start(g, { bubbleStrength: 0 });
  const before = s.fields.theta.slice();
  add(s, at);
  const w = warmth(g, s.fields, before);
  check(w.peak > 1 && near(w, at, 0.04) && w.z < 2000, `cells wider than the bubble still get one (${show(w)})`);
}

{
  const g = make();
  // A plateau 2.5 km high over the western half.
  const terrain = Array.from({ length: SURFACE_N * SURFACE_N }, (_, n) => (n % SURFACE_N < SURFACE_N / 2 ? 2500 : 0));
  const surface = { terrain, nest: null };
  const calm = start(g, { bubbleStrength: 0, surface }).fields.theta.slice();
  const high = warmth(g, start(g, { bubbleStrength: 4, bubbleAt: at, surface }).fields, calm);
  const low = warmth(g, start(g, { bubbleStrength: 4, bubbleAt: { x: 0.8, y: 0.7 }, surface }).fields, calm);
  check(near(high, at) && high.z - low.z > 1500, `on a plateau it sits above the ground (${show(high)}; lowland ${show(low)})`);
}

{
  const g = make();
  const nest = { x0: 0.1, y0: 0.5, x1: 0.5, y1: 0.9, refinement: 2 };
  const s = start(g, { bubbleStrength: 0, surface: { nest } as never });
  const child = s.displayGrid;
  const before = s.displayFields.theta.slice();
  add(s, at);
  const w = warmth(child, s.displayFields, before);
  check(child !== g && near(w, { x: 0.375, y: 0.5 }, 0.03), `the nest gets it at the same place (${show(w)})`);
}

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  process.exitCode = 1;
} else console.log("OK");
