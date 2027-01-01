/* Finds what holds up the picture of a built version on a fresh profile: lists every gap between frames over half a
   second, with the shaders linked and first drawn around it and the calls that made the page wait for the graphics card.
   usage: electron freeze-probe.cjs <seconds> <storm|line|globe> <distDir> [trace.json] */
const { app, BrowserWindow, protocol, net, contentTracing } = require("electron");
const path = require("path"), os = require("os"), fs = require("fs"), { pathToFileURL } = require("url");
const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith("freeze-probe.cjs")) + 1).filter((a) => !a.startsWith("--"));
const secs = +args[0], sc = args[1], dir = path.resolve(args[2]), traceTo = args[3] && path.resolve(args[3]);
for (const s of ["force_high_performance_gpu", "ignore-gpu-blocklist", "enable-unsafe-webgpu", "disable-renderer-backgrounding", "disable-backgrounding-occluded-windows"]) app.commandLine.appendSwitch(s);
if (process.env.SOFT) { app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader"); app.commandLine.appendSwitch("enable-features", "Vulkan"); app.commandLine.appendSwitch("use-vulkan", "swiftshader"); }
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "freeze-")));
protocol.registerSchemesAsPrivileged([{ scheme: "race", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const PRELOAD = `(() => {
  const log = window.__log = []; const say = (k, o) => log.push({ t: Math.round(performance.now()), k, ...o });
  const P = WebGL2RenderingContext.prototype, src = new WeakMap(), frag = new WeakMap(), id = new WeakMap(), seen = new Set(); let n = 0, cur = null, fbo = "screen"; const fk = new WeakMap();
  const wrap = (name, f) => { const o = P[name]; P[name] = function (...a) { return f.call(this, o, a); }; };
  wrap("shaderSource", function (o, a) { src.set(a[0], a[1]); return o.apply(this, a); });
  wrap("attachShader", function (o, a) { const s = src.get(a[1]) || ""; if (!/gl_Position/.test(s)) frag.set(a[0], s); return o.apply(this, a); });
  const label = (p) => { const s = frag.get(p) || ""; const body = s.slice(Math.max(0, s.indexOf("#define OPAQUE") )); const us = [...body.matchAll(/uniform[^;]*?\\b(u[A-Z]\\w*)/g)].map((m) => m[1]).slice(0, 6).join(","); return (id.get(p) ?? "?") + ":" + s.length + "b " + us; };
  wrap("linkProgram", function (o, a) { id.set(a[0], ++n); say("link", { p: label(a[0]) }); return o.apply(this, a); });
  wrap("useProgram", function (o, a) { cur = a[0]; return o.apply(this, a); });
  wrap("bindFramebuffer", function (o, a) { if (a[0] !== this.READ_FRAMEBUFFER) { fbo = a[1] ? (fk.has(a[1]) || fk.set(a[1], ++n), "fbo" + fk.get(a[1])) : "screen"; } return o.apply(this, a); });
  for (const d of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) wrap(d, function (o, a) {
    const key = id.get(cur) + "|" + fbo; if (seen.has(key)) return o.apply(this, a); seen.add(key);
    const t = performance.now(), r = o.apply(this, a); const ms = Math.round(performance.now() - t);
    const e = { p: label(cur), to: fbo, ms }; say("first draw", e);
    const gl = this, f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
    const look = () => { if (gl.isContextLost()) return; if (rawSync.call(gl, f, gl.SYNC_STATUS) === gl.SIGNALED) { e.doneAfterMs = log[log.indexOf(log.find((x) => x.p === e.p && x.to === e.to && x.k === "first draw"))].doneAfterMs = Math.round(performance.now() - t); gl.deleteSync(f); } else setTimeout(look, 20); }; setTimeout(look, 20);
    return r; });
  const rawSync = P.getSyncParameter;
  for (const c of ["getProgramParameter", "getProgramInfoLog", "getShaderInfoLog", "getSyncParameter", "clientWaitSync", "readPixels", "getBufferSubData", "getError", "getActiveUniform", "getUniformLocation", "getActiveAttrib", "getAttribLocation", "texImage3D", "texSubImage3D", "texImage2D", "checkFramebufferStatus", "finish"]) wrap(c, function (o, a) { const t = performance.now(), r = o.apply(this, a), ms = performance.now() - t; if (ms > 150) say("wait", { call: c, ms: Math.round(ms), p: a[0] instanceof WebGLProgram ? label(a[0]) : undefined }); return r; });
  addEventListener("webglcontextlost", () => say("context lost"), true);
  let last = performance.now(); window.__open = () => { const t = performance.now(); if (t - last > 500) say("GAP", { ms: Math.round(t - last), from: Math.round(last), still: true }); return log; }; const f = () => { const t = performance.now(); if (t - last > 500) say("GAP", { ms: Math.round(t - last), from: Math.round(last) }); last = t; requestAnimationFrame(f); }; requestAnimationFrame(f);
  let s = 7; Math.random = () => (s = (s * 16807) % 2147483647) / 2147483647; })();`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pre = path.join(app.getPath("userData"), "pre.js"); fs.writeFileSync(pre, PRELOAD);
app.on("child-process-gone", (_e, d) => console.log("GONE " + JSON.stringify(d)));
app.whenReady().then(async () => {
  protocol.handle("race", (q) => net.fetch(pathToFileURL(path.join(dir, decodeURIComponent(new URL(q.url).pathname))).toString()));
  if (traceTo) await contentTracing.startRecording({ included_categories: ["gpu", "gpu.angle", "disabled-by-default-gpu.dawn", "toplevel"], excluded_categories: ["*"] });
  const w = new BrowserWindow({ width: 1280, height: 800, show: true, webPreferences: { backgroundThrottling: false, contextIsolation: false, preload: pre } });
  const js = (c) => w.webContents.executeJavaScript(c, true);
  await w.loadURL("race://site/index.html"); await wait(1500);
  const click = (re) => js(`(() => { const b = [...document.querySelectorAll('button')].filter(b => b.offsetParent && ${re}.test((b.title || '') + ' ' + b.innerText))[0]; if (!b) return false; b.click(); return true; })()`);
  await click("/Set up a storm/"); await wait(1500);
  await click({ storm: "/64 km across/", line: "/200 km across/", globe: "/10,000 km across/" }[sc]); await wait(700);
  await js("window.__log.push({ t: Math.round(performance.now()), k: 'start pressed' }), 0");
  await click("/Start simulation/"); await wait(secs * 1000);
  for (const e of await js("window.__open()")) console.log("PROBE " + JSON.stringify(e));
  if (traceTo) {
    await contentTracing.stopRecording(traceTo);
    // Long jobs inside the graphics process, longest first.
    const ev = JSON.parse(fs.readFileSync(traceTo, "utf8")).traceEvents.filter((e) => e.ph === "X" && e.dur > 3e5).sort((a, b) => b.dur - a.dur).slice(0, 40);
    for (const e of ev) console.log("TRACE " + JSON.stringify({ ms: Math.round(e.dur / 1000), name: e.name, pid: e.pid, tid: e.tid, ts: Math.round(e.ts / 1000), args: JSON.stringify(e.args || {}).slice(0, 160) }));
  }
  app.exit(0);
});
