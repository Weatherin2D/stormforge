/**
 * Runs many smoke tests at once and prints one line for each.
 *
 *   npm run smoke-all                     every test for the processor
 *   npm run smoke-all -- thermo rain      only tests whose name contains one of these words
 *   npm run smoke-all -- --gpu            the tests that need the graphics card, in one Electron window
 *   npm run smoke-all -- --list           names only
 *   npm run smoke-all -- --jobs=3 --limit=300
 *
 * All tests are bundled in one go into the system's temp folder, so neither the many small source
 * files nor the results pass through a synced project folder again and again.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, otherwise) => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit === undefined ? otherwise : hit.includes("=") ? hit.split("=")[1] : true;
};
const words = args.filter((a) => !a.startsWith("--")).map((w) => w.replace(/^smoke-/, ""));
const wanted = (name) => !words.length || words.some((w) => name.includes(w));

const all = fs
  .readdirSync(here)
  .filter((f) => /^smoke-.*\.ts$/.test(f))
  .map((f) => f.slice(0, -3));
/** These need a browser with a graphics card. */
const onlyGpu = (name) => name.startsWith("smoke-webgpu");
/** These run on either and check the solver that is there. */
const BOTH = ["smoke-wrap-edges"];

if (flag("gpu", false)) {
  const names = all.filter((n) => (onlyGpu(n) || BOTH.includes(n)) && wanted(n));
  if (flag("list", false)) console.log(names.join("\n"));
  else {
    const electron = (await import("electron")).default;
    const env = { ...process.env, npm_node_execpath: process.execPath };
    delete env.ELECTRON_RUN_AS_NODE;
    const p = spawn(electron, [path.join(here, "electron-gpu-smoke.cjs"), ...names], { stdio: "inherit", env });
    p.on("close", (code) => (process.exitCode = code ?? 1));
  }
} else {
  const names = all.filter((n) => !onlyGpu(n) && wanted(n));
  if (flag("list", false)) console.log(names.join("\n"));
  else await runAll(names);
}

async function runAll(names) {
  const began = performance.now();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "stormforge-smoke-"));
  await build({
    entryPoints: names.map((n) => path.join(here, `${n}.ts`)),
    bundle: true,
    platform: "node",
    format: "esm",
    outdir: out,
    outExtension: { ".js": ".mjs" },
    logLevel: "warning",
  });
  const limit = Number(flag("limit", 900));
  // Each test holds a few hundred MB, and the machine should stay usable.
  const room = Math.floor(os.freemem() / 4e8);
  const jobs = Number(flag("jobs", Math.max(2, Math.min(os.cpus().length - 2, 6, room))));
  console.log(`${names.length} tests, ${jobs} at a time`);
  const queue = [...names];
  const failed = [];
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const t0 = performance.now();
      const { code, text } = await runOne(path.join(out, `${name}.mjs`), limit);
      const took = `${((performance.now() - t0) / 1000).toFixed(0)} s`.padStart(6);
      console.log(`${code === 0 ? "ok  " : "FAIL"} ${took}  ${name}`);
      if (code !== 0) {
        failed.push(name);
        console.log(text.trim().split("\n").slice(-12).map((l) => `            ${l}`).join("\n"));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, names.length) }, worker));
  fs.rmSync(out, { recursive: true, force: true });
  const took = ((performance.now() - began) / 1000).toFixed(0);
  console.log(failed.length ? `${failed.length} FAILED in ${took} s: ${failed.join(", ")}` : `all ${names.length} passed in ${took} s`);
  if (failed.length) process.exitCode = 1;
}

function runOne(file, limit) {
  return new Promise((done) => {
    const p = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    const add = (d) => (text += d);
    p.stdout.on("data", add);
    p.stderr.on("data", add);
    const timer = setTimeout(() => {
      text += `\nstopped after ${limit} s`;
      p.kill();
    }, limit * 1000);
    p.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, text });
    });
  });
}
