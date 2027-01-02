/* Times the 3D view of a large map in several versions of the source, frame by frame in turns, on the graphics card.
   usage: electron cloud-race.cjs <frames> name=folderOfTheRepository ...
   GRIDS=2 times only frames that trace one of every 2x2 rays; 0 is each version's own choice.
   Give folders relative to where you are (base=../old): Electron quits over what follows an argument with C:\\ in it. */
const { app, BrowserWindow } = require("electron");
const path = require("path"), fs = require("fs"), os = require("os");
const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith("cloud-race.cjs")) + 1).filter((a) => !a.startsWith("--"));
const frames = +args[0], vers = args.slice(1).map((a) => a.split("="));
for (const s of ["force_high_performance_gpu", "ignore-gpu-blocklist", "disable-gpu-vsync", "disable-frame-rate-limit"]) app.commandLine.appendSwitch(s);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudrace-"));
app.setPath("userData", dir);
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  try {
    const entry = fs.readFileSync(path.join(__dirname, "cloud-race.ts"), "utf8");
    const esbuild = require("esbuild");
    vers.forEach(([, repo], k) => esbuild.buildSync({
      stdin: { contents: entry, loader: "ts", resolveDir: path.join(path.resolve(repo), "scripts") },
      bundle: true, format: "iife", outfile: path.join(dir, `v${k}.js`), nodePaths: [path.join(__dirname, "../node_modules")], logLevel: "error",
    }));
    fs.writeFileSync(path.join(dir, "index.html"), `<body style="margin:0">${vers.map((_, k) => `<div id=b${k} style="position:absolute;width:1600px;height:900px;z-index:${9 - k}"></div><script src=v${k}.js></script>`).join("")}`);
    const w = new BrowserWindow({ width: 1620, height: 940, show: true, webPreferences: { backgroundThrottling: false } });
    w.webContents.on("console-message", (e, l, m) => { if (l === 3 || e.level === "error") console.log("ERROR " + String(m ?? e.message).slice(0, 300)); });
    await w.loadFile(path.join(dir, "index.html"));
    const js = (c) => w.webContents.executeJavaScript(c, true);
    console.log("CARD " + await js("(() => { const g = document.createElement('canvas').getContext('webgl2'); return g.getParameter(g.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL); })()"));
    await js("(async () => { for (const [k, v] of versions.entries()) await v.open(document.getElementById('b' + k)); })()");
    // Grid 0: each version chooses for itself. The first rounds are not counted: a new shader is slow until it is tuned.
    for (const grid of (process.env.GRIDS ?? "2,0").split(",").map(Number)) for (const view of await js("versions[0].views")) {
      const r = await js(`(async () => { const t = versions.map(() => []); for (const v of versions) { v.fixGrid(${grid}); v.look("${view}"); }
        for (let i = -${grid ? 25 : 120}; i < ${frames}; i++) { for (const [k, v] of versions.entries()) { const ms = v.frame(); if (i >= 0) t[k].push(ms); } await new Promise((r) => setTimeout(r)); }
        return t.map((a, k) => [+a.sort((x, y) => x - y)[a.length >> 1].toFixed(1), versions[k].grid()]); })()`);
      console.log("CLOUDS " + JSON.stringify({ view, grid: grid || "own choice", ...Object.fromEntries(vers.map(([n], k) => [n, { ms: r[k][0], grid: r[k][1] }])) }));
      if (!grid) for (const [k, [n]] of vers.entries()) {
        await js(`(async () => { ${vers.map((_, j) => `document.getElementById("b${j}").style.zIndex = ${j === k ? 99 : 9 - j};`).join("")} for (let i = 0; i < 27; i++) await new Promise((r) => requestAnimationFrame(() => r(versions[${k}].frame()))); })()`);
        fs.writeFileSync(path.join(process.cwd(), `clouds-${view.replace(" ", "-")}-${n}.png`), (await w.webContents.capturePage()).toPNG());
      }
    }
  } catch (e) { console.log("FAILED " + e.stack); }
  app.exit(0);
});
