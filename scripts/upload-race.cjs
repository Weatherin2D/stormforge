/* How best to fill a 3D texture of a large grid: for each way, how long the page is held up, when the graphics card
   is done, and how much memory the graphics process takes on Windows.
   usage: electron upload-race.cjs [way ...] */
const { app, BrowserWindow } = require("electron");
const run = require("util").promisify(require("child_process").execFile), fs = require("fs"), os = require("os"), path = require("path");
const ways = process.argv.slice(process.argv.findIndex((a) => a.endsWith("upload-race.cjs")) + 1).filter((a) => !a.startsWith("--"));
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "uploadrace-")));
app.on("window-all-closed", () => {});
const sharedMB = async () => {
  if (process.platform !== "win32") return null;
  const pid = app.getAppMetrics().find((m) => m.type === "GPU")?.pid;
  const ask = `((Get-Counter '\\GPU Process Memory(pid_${pid}*)\\Shared Usage').CounterSamples | Measure-Object CookedValue -Sum).Sum`;
  try { return Math.round((await run("powershell", ["-NoProfile", "-Command", ask])).stdout.replace(",", ".") / 1e6); } catch { return null; }
};
function page() {
  const nx = 512, up = 40, nz = 512, one = nx * up * 4, data = new Uint8Array(one * nz).map((_, i) => i * 31);
  const gl = document.createElement("canvas").getContext("webgl2"), tex = [0, 1].map(() => {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.texStorage3D(gl.TEXTURE_3D, 9, gl.RGBA8, nx, up, nz); return t; });
  const way = gl.createBuffer(), fb = gl.createFramebuffer(), px = new Uint8Array(4);
  const direct = (a, b) => gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, a, nx, up, b - a, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(a * one, b * one));
  const buffer = (a, b) => { gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, way); gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data.subarray(a * one, b * one), gl.STREAM_DRAW);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, a, nx, up, b - a, gl.RGBA, gl.UNSIGNED_BYTE, 0); gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null); };
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  // MB in a piece, pieces in a frame.
  const WAYS = { whole: [direct, 42, 1], direct1: [direct, 1, 8], buffer1: [buffer, 1, 8], buffer4: [buffer, 4, 2], bufferWhole: [buffer, 42, 1] };
  window.go = async (name) => {
    const [send, mb, per] = WAYS[name], n = Math.max(1, Math.round((mb * 1e6) / one)); let worst = 0, late = 0, all = 0;
    for (let k = 0; k < 8; k++) {
      gl.bindTexture(gl.TEXTURE_3D, tex[k % 2]);
      for (let z = 0; z < nz; ) {
        await frame(); gl.bindTexture(gl.TEXTURE_3D, tex[k % 2]); const t = performance.now();
        for (let p = 0; p < per && z < nz; p++, z += n) send(z, Math.min(nz, z + n));
        gl.flush(); const a = performance.now() - t; gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex[k % 2], 0, nz - 1);
        gl.readPixels(nx - 1, up - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); const b = performance.now() - t; worst = Math.max(worst, a); late = Math.max(late, b); all += b;
      }
      gl.generateMipmap(gl.TEXTURE_3D);
    }
    const right = [0, 1, 2, 3].every((c) => px[c] === data[data.length - 4 + c]);
    return { way: name, worstPageMs: +worst.toFixed(1), worstCardMs: +late.toFixed(1), perPictureMs: +(all / 8).toFixed(1), right, error: gl.getError() };
  };
}
app.whenReady().then(async () => {
  for (const name of ways.length ? ways : ["whole", "direct1", "buffer1", "buffer4", "bufferWhole"]) {
    const w = new BrowserWindow({ width: 500, height: 300, webPreferences: { backgroundThrottling: false } });
    await w.loadURL("data:text/html,<body>"); await w.webContents.executeJavaScript(`(${page})()`);
    const before = await sharedMB(); const going = w.webContents.executeJavaScript(`go("${name}")`, true); let peak = 0, over = false;
    const r = going.then((x) => ((over = true), x));
    while (!over && process.platform === "win32") { peak = Math.max(peak, (await sharedMB()) ?? 0); await new Promise((q) => setTimeout(q, 20)); }
    const out = await r; console.log("UPLOAD " + JSON.stringify({ ...out, beforeMB: before, peakMB: Math.max(peak, (await sharedMB()) ?? 0) })); w.destroy(); await new Promise((q) => setTimeout(q, 3000));
  }
  app.exit(0);
});
