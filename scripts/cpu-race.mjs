/**
 * Times the processor solver of several checkouts on a large map (10,000 km), without the 3D view.
 * The versions take turns step by step, so heat and other programs slow all of them alike.
 * usage: node cpu-race.mjs <rounds> <cells across> name=checkoutDir ...
 */
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [rounds, n] = process.argv.slice(2, 4).map(Number);
const vers = process.argv.slice(4).map((a) => a.split("="));
const out = mkdtempSync(join(tmpdir(), "cpu-race-"));
const runs = [];
for (const [name, dir] of vers) {
  const src = (f) => JSON.stringify(resolve(dir, "src/sim", f));
  const outfile = join(out, `${name}.mjs`);
  await build({
    stdin: {
      contents: `
import { Grid3D } from ${src("Grid3D")};
import { FluidSolver } from ${src("FluidSolver")};
import { defaultSounding } from ${src("thermo")};
export const start = (n) => {
  const g = new Grid3D({ nx: n, ny: n, nz: 40, zTop: 12000, xExtent: 1e7, yExtent: 1e7 });
  const s = new FluidSolver(g);
  s.hydrostatic = "on";
  s.rebuild(g, defaultSounding(12000, 41), { bubbleStrength: 4 });
  s.setRadiation?.({ diurnalSpeed: 12, solarHour: 12 });
  return s;
};`,
      resolveDir: resolve(dir), loader: "ts",
    },
    bundle: true, format: "esm", platform: "node", outfile, logLevel: "error",
  });
  let seed = 7;
  Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const { start } = await import(pathToFileURL(outfile).href);
  runs.push({ name, solver: start(n), ms: [] });
}
for (let r = 0; r < rounds + 4; r++) {
  for (const v of r % 2 ? [...runs].reverse() : runs) {
    const t = performance.now();
    v.solver.step(30);
    // The first four steps warm up.
    if (r >= 4) v.ms.push(performance.now() - t);
  }
}
for (const { name, ms } of runs) {
  ms.sort((a, b) => a - b);
  console.log("CPU " + JSON.stringify({ name, cells: n, medianMs: +ms[ms.length >> 1].toFixed(1), fastest: +ms[0].toFixed(1), slowest: +ms.at(-1).toFixed(1) }));
}
