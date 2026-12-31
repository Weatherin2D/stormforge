/* Races built versions of the site against each other in one Electron run.
   usage: electron race.cjs <seconds> <rounds> <scenarios,comma> name=distDir ... */
const { app, BrowserWindow, protocol, net } = require("electron");
const path = require("path"), os = require("os"), fs = require("fs"), { pathToFileURL } = require("url");
const args = process.argv.slice(process.argv.findIndex(a => a.endsWith("race.cjs")) + 1).filter(a => !a.startsWith("--"));
const secs = +args[0], rounds = +args[1], scen = args[2].split(","), vers = args.slice(3).map(a => a.split("="));
for (const [k, v] of [["force_high_performance_gpu"], ["ignore-gpu-blocklist"], ["enable-unsafe-webgpu"], ["disable-frame-rate-limit"], ["disable-gpu-vsync"], ["disable-renderer-backgrounding"], ["disable-backgrounding-occluded-windows"], ["disable-background-timer-throttling"]]) app.commandLine.appendSwitch(k, v);
if (process.env.SOFT) { app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader"); app.commandLine.appendSwitch("enable-features", "Vulkan"); app.commandLine.appendSwitch("use-vulkan", "swiftshader"); }
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "race-")));
protocol.registerSchemesAsPrivileged([{ scheme: "race", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const PRELOAD = `(() => { const W = window.Worker; window.__t = null; window.__steps = 0; window.__kind = "";
  window.Worker = class extends W { constructor(u, o) { super(u, o); this.addEventListener("message", e => { const d = e.data; if (d && d.type === "state") { if (d.time !== window.__t) window.__steps++; window.__t = d.time; window.__kind = d.backend || d.kind || d.mode || ""; } }); } };
  let s = 7; Math.random = () => (s = (s * 16807) % 2147483647) / 2147483647; })();`;
const wait = ms => new Promise(r => setTimeout(r, ms));
async function one(name, dir, sc) {
  const w = new BrowserWindow({ width: 1280, height: 800, show: true, webPreferences: { backgroundThrottling: false, contextIsolation: false, preload: pre } });
  const js = c => w.webContents.executeJavaScript(c, true);
  const errs = []; w.webContents.on("console-message", (_e, l, m) => { const t = typeof m === "string" ? m : _e.message; const lv = _e.level ?? l; if (lv === "error" || lv === 3) errs.push(String(t).slice(0, 120)); });
  await w.loadURL(`race://${name.toLowerCase()}/index.html`);
  await wait(1500);
  const click = (re) => js(`(() => { const b = [...document.querySelectorAll('button')].filter(b => b.offsetParent && ${re}.test((b.title || '') + ' ' + b.innerText))[0]; if (!b) return false; b.click(); return true; })()`);
  await click("/Set up a storm/"); await wait(1500);
  const pick = { storm: "/64 km across/", line: "/200 km across/", globe: "/10,000 km across/" }[sc];
  const ok = await click(pick); await wait(700);
  await click("/Start simulation/");
  const t0 = Date.now(); while (Date.now() - t0 < 60000 && !((await js("window.__t")) > 0)) await wait(300);
  const speed = v => js(`(() => { const e = document.querySelector('#sim-speed'); e.value = '${v}'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // Frames: same storm speed for all. Then the fastest speed, for how much weather a second holds.
  const run = (s) => js(`new Promise(r => { const T0 = window.__t, S0 = window.__steps, a = performance.now(); let n = 0, last = a, worst = 0; const f = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; n++; t - a < ${s * 1000} ? requestAnimationFrame(f) : r({ fps: n / (t - a) * 1000, worst, sim: (window.__t - T0) / (t - a) * 1000, t: window.__t, steps: window.__steps - S0 }); }; requestAnimationFrame(f); })`);
  await speed(40); await wait(3000); const a = await run(secs);
  await speed(5000); await wait(2000); const b = await run(secs);
  const c = await run(secs);
  const info = await js("({ kind: window.__kind, hour: document.body.innerText.match(/\\d\\d:\\d\\d:\\d\\d · \\w+/)?.[0] })");
  w.destroy();
  return { sc, name, ok, fps40: +a.fps.toFixed(1), worst40: +a.worst.toFixed(0), fpsMax: +b.fps.toFixed(1), sim1: +b.sim.toFixed(1), sim2: +c.sim.toFixed(1), at: +c.t.toFixed(0), hour: info.hour, kind: info.kind, errs: errs.slice(0, 2) };
}
const pre = path.join(app.getPath("userData"), "pre.js"); fs.writeFileSync(pre, PRELOAD);
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  const dirs = Object.fromEntries(vers.map(([n, d]) => [n.toLowerCase(), path.resolve(d)]));
  protocol.handle("race", (q) => { const u = new URL(q.url); return net.fetch(pathToFileURL(path.join(dirs[u.hostname], decodeURIComponent(u.pathname))).toString()); });
  for (const s of scen) for (let r = 0; r < rounds; r++) for (const [n, d] of r % 2 ? [...vers].reverse() : vers) {
    try { console.log("RACE " + JSON.stringify(await one(n, d, s))); } catch (e) { console.log("RACE " + s + " " + n + " failed: " + e.message); }
  }
  app.exit(0);
});
