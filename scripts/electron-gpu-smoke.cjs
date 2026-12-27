/**
 * Host WebGPU smoke inside Electron so navigator.gpu exists.
 * Bundles scripts/smoke-webgpu.ts (or the scripts named on the command line) and runs them one after
 * another in one hidden window. Fails if the device is missing or a run does not form cloud.
 */
const { app, BrowserWindow } = require("electron");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "1";
app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-unsafe-webgpu");
app.commandLine.appendSwitch("enable-features", "Vulkan,WebGPU");

const root = path.join(__dirname, "..");
const named = process.argv.slice(2).filter((a) => a.startsWith("smoke-"));
const scripts = named.length ? named : ["smoke-webgpu"];
// Outside the project: it may sit in a synced folder, and two runs must not share one profile.
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stormforge-gpu-"));
app.setPath("userData", path.join(outDir, "profile"));

function bundleSmoke() {
  const esbuild = path.join(root, "node_modules", "esbuild", "bin", "esbuild");
  const node = process.env.npm_node_execpath || "node";
  const result = spawnSync(
    node,
    [
      esbuild,
      ...scripts.map((s) => path.join(root, "scripts", `${s}.ts`)),
      "--bundle",
      "--format=esm",
      `--outdir=${outDir}`,
      "--platform=browser",
    ],
    { cwd: root, encoding: "utf8" },
  );
  if (result.status !== 0) {
    console.error(result.stdout || "");
    console.error(result.stderr || "esbuild failed");
    app.exit(1);
    return false;
  }
  for (const s of scripts) {
    fs.writeFileSync(
      path.join(outDir, `${s}.html`),
      `<!doctype html><html><body><script type="module" src="./${s}.js"></script></body></html>`,
    );
  }
  return true;
}

/** Resolves with null when the test passed, else with what went wrong. */
function run(win, script) {
  return new Promise((resolve) => {
    const finish = (problem) => {
      clearTimeout(timer);
      win.webContents.removeListener("console-message", onMessage);
      win.webContents.removeListener("did-fail-load", onFail);
      resolve(problem);
    };
    const onMessage = (_e, _level, message) => {
      const text = typeof message === "string" ? message : String(message);
      console.log(text);
      if (text === "OK") finish(null);
      else if (text.startsWith("FAIL:")) finish(text);
      else if (/Error while parsing WGSL|Invalid ComputePipeline|Invalid ShaderModule|Invalid CommandBuffer/.test(text)) {
        finish(`FAIL: ${text.slice(0, 400)}`);
      }
    };
    const onFail = (_e, code, desc) => finish(`FAIL: smoke page failed to load (${code} ${desc})`);
    const timer = setTimeout(() => finish("FAIL: WebGPU smoke timed out"), 600000);
    win.webContents.on("console-message", onMessage);
    win.webContents.on("did-fail-load", onFail);
    win.loadFile(path.join(outDir, `${script}.html`)).catch(() => {});
  });
}

app.whenReady().then(async () => {
  if (!bundleSmoke()) return;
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
  const failed = [];
  for (const script of scripts) {
    const t0 = Date.now();
    const problem = await run(win, script);
    if (problem) {
      failed.push(script);
      console.error(problem);
    }
    if (scripts.length > 1) console.log(`${problem ? "FAIL" : "ok"} ${script} ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  app.exit(failed.length ? 1 : 0);
});
