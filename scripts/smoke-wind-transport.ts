/**
 * Wind carried by the flow keeps its shape: a gust moved 16 cells must keep
 * most of its strength, land in the right place, and create no new extremes.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { musclAdvectVelocity } from "../src/sim/musclAdvection";

const g = new Grid3D({ nx: 48, ny: 48, nz: 24, zTop: 12000, xExtent: 48000, yExtent: 48000 });
const s = new FluidSolver(g);
s.rebuild(g, defaultSounding(12000, 25), { bubbleStrength: 0 } as any);
const f = s.fields;
const tmpU = new Float32Array(g.nu);
const tmpV = new Float32Array(g.nv);
const tmpW = new Float32Array(g.nw);
let failed = false;

for (const [name, U, V] of [["straight", 20, 0], ["diagonal", 14, 14]] as const) {
  f.u.fill(U);
  f.v.fill(V);
  f.w.fill(0);
  // Weak enough that the gust does not carry itself anywhere.
  const amp = 0.01;
  const x0 = 14, y0 = V ? 14 : 24, sig = 2;
  for (let k = 0; k <= g.nz; k++)
    for (let j = 0; j < g.ny; j++)
      for (let i = 0; i < g.nx; i++)
        f.w[g.wIdx(i, j, k)] =
          amp * Math.exp(-((i - x0) ** 2 + (j - y0) ** 2) / (2 * sig * sig));
  const dt = 20;
  const steps = Math.round((16 * g.dx) / (Math.max(U, V) * dt));
  for (let n = 0; n < steps; n++) {
    f.u.fill(U);
    f.v.fill(V);
    musclAdvectVelocity(g, f, dt, tmpU, tmpV, tmpW, null, false);
  }
  let peak = 0, low = 0, sum = 0, mx = 0, my = 0;
  for (let j = 0; j < g.ny; j++)
    for (let i = 0; i < g.nx; i++) {
      const w = f.w[g.wIdx(i, j, 12)];
      peak = Math.max(peak, w);
      low = Math.min(low, w);
      sum += w;
      mx += w * i;
      my += w * j;
    }
  const kept = peak / amp;
  const ex = x0 + (U * dt * steps) / g.dx - mx / sum;
  const ey = y0 + (V * dt * steps) / g.dy - my / sum;
  const ok = kept > 0.7 && kept <= 1 && low > -1e-6 && Math.hypot(ex, ey) < 0.3;
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}: kept ${(100 * kept).toFixed(0)} % of peak after ` +
      `${steps} steps, off by ${Math.hypot(ex, ey).toFixed(2)} cells, lowest ${low.toExponential(1)}`,
  );
}
if (failed) process.exit(1);
console.log("OK");
