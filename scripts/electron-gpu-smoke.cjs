/**
 * Host WebGPU smoke inside Electron so navigator.gpu exists.
 * Bundles scripts/smoke-webgpu.ts (or the script named on the command line), opens a hidden window, and fails if the
 * device is missing or the run does not form cloud.
 */
const { app, BrowserWindow } = require("electron");
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-unsafe-webgpu");
app.commandLine.appendSwitch("enable-features", "Vulkan,WebGPU");

const root = path.join(__dirname, "..");
const script = process.argv.slice(2).find((a) => a.startsWith("smoke-")) ?? "smoke-webgpu";
const outDir = path.join(root, ".smoke-gpu");
const bundle = path.join(outDir, `${script}.js`);
const html = path.join(outDir, `${script}.html`);

function bundleSmoke() {
  fs.mkdirSync(outDir, { recursive: true });
  const esbuild = path.join(root, "node_modules", "esbuild", "bin", "esbuild");
  const node = process.env.npm_node_execpath || "node";
  const result = spawnSync(
    node,
    [
      esbuild,
      path.join(root, "scripts", `${script}.ts`),
      "--bundle",
      "--format=esm",
      `--outfile=${bundle}`,
      "--platform=browser",
    ],
    { cwd: root, encoding: "utf8" },
  );
  if (result.status !== 0) {
    console.error(result.stdout || "");
    console.error(result.stderr || "esbuild failed");
    process.exit(1);
  }
  fs.writeFileSync(
    html,
    `<!doctype html><html><body><script type="module" src="./${script}.js"></script></body></html>`,
  );
}

app.whenReady().then(async () => {
  bundleSmoke();
  const win = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let settled = false;
  const finish = (code, msg) => {
    if (settled) return;
    settled = true;
    if (msg) (code === 0 ? console.log : console.error)(msg);
    app.exit(code);
  };

  win.webContents.on("console-message", (_e, _level, message) => {
    const text = typeof message === "string" ? message : String(message);
    console.log(text);
    if (text === "OK") finish(0);
    if (text.startsWith("FAIL:")) finish(1, text);
    if (/Error while parsing WGSL|Invalid ComputePipeline|Invalid ShaderModule|Invalid CommandBuffer/.test(text)) {
      finish(1, `FAIL: ${text.slice(0, 400)}`);
    }
  });
  win.webContents.on("did-fail-load", (_e, code, desc) => {
    finish(1, `FAIL: smoke page failed to load (${code} ${desc})`);
  });

  await win.loadFile(html);
  setTimeout(() => finish(1, "FAIL: WebGPU smoke timed out"), 600000);
});
