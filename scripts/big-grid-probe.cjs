/* Measures how smoothly the 3D view of a large grid runs, and what holds up the frames that come late. Versions take
   turns. For each: frames a second, slow frames, and for the slowest ones how long the page itself was busy, what
   it sent to the graphics card, and whether a new storm picture had just come in.
   usage: electron big-grid-probe.cjs <seconds> <cells> <layers> <rounds> name=distDir ...
   Give folders relative to where you are (base=../old): Electron quits over what follows an argument with C:\\ in it. */
const { app, BrowserWindow, protocol, net } = require("electron");
const path = require("path"), os = require("os"), fs = require("fs"), { pathToFileURL } = require("url");
const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith("big-grid-probe.cjs")) + 1).filter((a) => !a.startsWith("--"));
const [secs, cells, layers, rounds] = args.slice(0, 4).map(Number), vers = args.slice(4).map((a) => a.split("="));
for (const s of ["force_high_performance_gpu", "ignore-gpu-blocklist", "enable-unsafe-webgpu", "disable-renderer-backgrounding", "disable-backgrounding-occluded-windows", "disable-background-timer-throttling"]) app.commandLine.appendSwitch(s);
if (process.env.SOFT) { app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader"); app.commandLine.appendSwitch("enable-features", "Vulkan"); app.commandLine.appendSwitch("use-vulkan", "swiftshader"); }
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "biggrid-")));
protocol.registerSchemesAsPrivileged([{ scheme: "race", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const PRELOAD = `(() => {
  const now = () => performance.now(); let s = 7; Math.random = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const P = window.__p = { frames: [], busy: 0, up: 0, upMs: 0, vol: 0, msg: 0, views: 0, t: 0, kind: "", on: false };
  const W = window.Worker; window.Worker = class extends W {
    constructor(u, o) { super(u, o); }
    set onmessage(f) { super.onmessage = (e) => { const d = e.data, a = now(); if (d && d.type === "state") { P.t = d.time; P.kind = d.solverKind || P.kind; if (d.volume) { P.vol = 1; P.views++; } } f(e); const ms = now() - a; P.busy += ms; P.msg += ms; }; } };
  const G = WebGL2RenderingContext.prototype;
  for (const n of ["texImage3D", "texSubImage3D", "texImage2D", "texSubImage2D"]) { const o = G[n]; G[n] = function (...a) { const t = now(), r = o.apply(this, a); P.upMs += now() - t; const d = a.find((x) => x && x.byteLength > 1e5); if (d) P.up += n.includes("3D") && n.includes("Sub") ? a[5] * a[6] * a[7] * (a[9] === 5131 ? 8 : 4) : d.byteLength; return r; }; }
  const raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (f) => raf((t) => { const a = now(); f(t); P.busy += now() - a; });
  let last = 0; P.since = () => now() - last; const tick = () => { const t = now(); if (P.on && last) P.frames.push([t - last, P.busy, P.up / 1e6, P.upMs, P.vol, P.msg]); last = t; P.busy = P.up = P.upMs = P.vol = P.msg = 0; raf(tick); }; raf(tick);
})();`;
/** The graphics process (a new pid: it was restarted) and the memory that is left, MB. */
const card = () => { const g = app.getAppMetrics().find((m) => m.type === "GPU"); return { gpuPid: g?.pid, gpuMB: Math.round((g?.memory.workingSetSize || 0) / 1024), freeMB: Math.round(os.freemem() / 1e6) }; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pre = path.join(app.getPath("userData"), "pre.js"); fs.writeFileSync(pre, PRELOAD);
async function one(name) {
  const w = new BrowserWindow({ width: 1600, height: 900, show: true, webPreferences: { backgroundThrottling: false, contextIsolation: false, preload: pre } });
  const js = (c) => w.webContents.executeJavaScript(c, true);
  const errs = []; w.webContents.on("console-message", (_e, l, m) => { if ((_e.level ?? l) === "error" || l === 3) errs.push(String(m ?? _e.message).slice(0, 160)); });
  await w.loadURL(`race://${name}/index.html`); await wait(2000);
  const click = (re) => js(`(() => { const b = [...document.querySelectorAll('button')].filter(b => b.offsetParent && ${re}.test((b.title || '') + ' ' + b.innerText))[0]; if (!b) return false; b.click(); return true; })()`);
  await click("/Set up a storm/"); await wait(1500); await click("/200 km across/"); await wait(700);
  await js(`for (const [k, v] of [['nx', ${cells}], ['ny', ${cells}], ['nz', ${layers}]]) { const e = document.querySelector('#sf-' + k); e.value = v; for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); }`);
  await wait(500); const size = await js("['nx','ny','nz'].map(k => document.querySelector('#sf-' + k).value).join('x')");
  await click("/Start simulation/");
  const t0 = Date.now(); while (Date.now() - t0 < 180000 && !((await js("window.__p.t")) > 0 && (await js("window.__p.views")) > 2)) await wait(500);
  await js("(() => { const e = document.querySelector('#sim-speed'); e.value = '40'; for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); })()");
  // A shader that was just built is slow until the driver has tuned it, and the first clouds need time to grow.
  await wait(45000);
  const read = async (what) => {
    const a = await js("(() => { const p = window.__p; p.frames = []; p.views = 0; p.on = true; return p.t; })()"); await wait(secs * 1000);
    const r = await js("(() => { const p = window.__p; p.on = false; return { f: p.frames, t: p.t, v: p.views, kind: p.kind }; })()");
    const ms = r.f.map((f) => f[0]).sort((x, y) => x - y), q = (k) => +(ms[Math.floor(k * (ms.length - 1))] || 0).toFixed(1), sum = ms.reduce((x, y) => x + y, 0), mid = q(0.5);
    const cols = (f) => ({ ms: Math.round(f[0]), page: Math.round(f[1]), ofMessage: Math.round(f[5]), sentMB: Math.round(f[2]), sendMs: Math.round(f[3]), picture: f[4] });
    console.log("BIG " + JSON.stringify({ name, what, size, kind: r.kind, fps: +(1000 * ms.length / sum).toFixed(1), median: mid, p95: q(0.95), p99: q(0.99), worst: q(1), slowShare: +(ms.filter((x) => x > 2 * mid).reduce((x, y) => x + y, 0) / sum).toFixed(3), pictures: r.v, stormSeconds: Math.round(r.t - a), at: Math.round(r.t), sinceLastFrame: Math.round(await js("window.__p.since()")), ...card() }));
    for (const f of [...r.f].sort((x, y) => y[0] - x[0]).slice(0, 8)) console.log("  SLOW " + JSON.stringify(cols(f)));
    const i = r.f.findIndex((f) => f[4]); if (i >= 0) console.log("  AROUND A PICTURE " + JSON.stringify(r.f.slice(Math.max(0, i - 3), i + 14).map((f) => [Math.round(f[0]), Math.round(f[1]), Math.round(f[2])])));
  };
  await read("running");
  // Paused: the same picture without the physics, which tells the cost of drawing alone.
  await js("document.querySelector('#btn-pause').click()"); await wait(4000); await read("paused");
  fs.writeFileSync(path.join(process.cwd(), `big-${name}-${Date.now() % 1e6}.png`), (await w.webContents.capturePage()).toPNG());
  if (errs.length) console.log("  ERRORS " + JSON.stringify(errs.slice(0, 4)));
  w.destroy();
}
app.on("window-all-closed", () => {});
app.on("child-process-gone", (_e, d) => console.log("GONE " + JSON.stringify(d)));
app.whenReady().then(async () => {
  const dirs = Object.fromEntries(vers.map(([n, d]) => [n, path.resolve(d)]));
  protocol.handle("race", (q) => { const u = new URL(q.url); return net.fetch(pathToFileURL(path.join(dirs[u.hostname], decodeURIComponent(u.pathname))).toString()); });
  for (let r = 0; r < rounds; r++) for (const [n] of r % 2 ? [...vers].reverse() : vers) { try { await one(n); } catch (e) { console.log("BIG " + n + " failed: " + e.message); } }
  app.exit(0);
});
