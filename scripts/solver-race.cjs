/* Times the graphics card solver of several checkouts against each other, without the 3D view. The
   versions take turns inside one window, so heat and other programs slow all of them alike.
   usage: electron solver-race.cjs <rounds> <steps per turn> name=checkoutDir ... */
const { app, BrowserWindow } = require("electron");
const { spawnSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith("solver-race.cjs")) + 1).filter((a) => !a.startsWith("--"));
const rounds = +args[0], steps = +args[1], vers = args.slice(2).map((a) => a.split("="));
for (const s of ["force_high_performance_gpu", "ignore-gpu-blocklist", "enable-unsafe-webgpu", "disable-renderer-backgrounding", "disable-background-timer-throttling"]) app.commandLine.appendSwitch(s);
app.commandLine.appendSwitch("enable-features", "Vulkan,WebGPU");
if (process.env.SOFT) { app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader"); app.commandLine.appendSwitch("use-vulkan", "swiftshader"); }
const out = fs.mkdtempSync(path.join(os.tmpdir(), "solver-race-"));
app.setPath("userData", path.join(out, "profile"));

const entry = (src, name) => `
import { Grid3D } from ${JSON.stringify(path.join(src, "sim/Grid3D"))};
import { WebGPUBackend } from ${JSON.stringify(path.join(src, "sim/WebGPUBackend"))};
import { defaultSounding } from ${JSON.stringify(path.join(src, "sim/thermo"))};
(window.V ??= {})[${JSON.stringify(name)}] = async () => {
  const gpu = new WebGPUBackend();
  await gpu.whenReady();
  gpu.rebuild(new Grid3D({ nx: 64, ny: 64, nz: 40, xExtent: 64000, yExtent: 64000, zTop: 20000 }), defaultSounding(20000, 25), { bubbleStrength: 4 });
  await gpu.whenShadersReady();
  return async (n) => {
    const t = performance.now();
    for (let i = 0; i < n; i++) await gpu.step(10);
    await gpu.syncDisplay();
    return { ms: performance.now() - t, errs: gpu.validationErrors().slice(0, 1) };
  };
};`;
app.whenReady().then(async () => {
  for (const [n, d] of vers) {
    fs.writeFileSync(path.join(out, `${n}.ts`), entry(path.resolve(d, "src"), n));
    const r = spawnSync(process.env.npm_node_execpath || "node", ["-e", `require(${JSON.stringify(require.resolve("esbuild"))}).buildSync({entryPoints:[${JSON.stringify(path.join(out, `${n}.ts`))}],bundle:true,format:"iife",outfile:${JSON.stringify(path.join(out, `${n}.js`))}})`], { encoding: "utf8" });
    if (r.status !== 0) { console.log(r.stderr); app.exit(1); return; }
  }
  fs.writeFileSync(path.join(out, "i.html"), "<!doctype html>" + vers.map(([n]) => `<script src="./${n}.js"></script>`).join(""));
  const w = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await w.loadFile(path.join(out, "i.html"));
  const js = (c) => w.webContents.executeJavaScript(c, true);
  await js("window.R = {}; 0");
  for (const [n] of vers) await js(`V[${JSON.stringify(n)}]().then(f => { R[${JSON.stringify(n)}] = f; return 0; })`);
  const all = Object.fromEntries(vers.map(([n]) => [n, []]));
  for (let r = 0; r < rounds; r++) {
    for (const [n] of r % 2 ? [...vers].reverse() : vers) {
      const a = await js(`R[${JSON.stringify(n)}](${steps})`);
      all[n].push(+(a.ms / steps).toFixed(2));
      if (a.errs.length) console.log(`${n}: ${a.errs[0]}`);
    }
  }
  const mid = (x) => [...x].sort((p, q) => p - q)[x.length >> 1];
  // The first turn warms up; ms for 10 storm seconds.
  for (const [n] of vers) console.log("SOLVER " + JSON.stringify({ name: n, median: mid(all[n].slice(1)), all: all[n] }));
  app.exit(0);
});
