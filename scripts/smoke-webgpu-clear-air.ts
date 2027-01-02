/**
 * Clear air at a lower resolution on the graphics card: the same blocks keep full detail as on the processor,
 * and a storm grows as it does with full detail everywhere, on equal and on unequal layers. Runs in Electron.
 */
import "./even-air";
import { setToggles } from "../src/sim/AdvancedSettings";
import { ClearAirMask, DEFAULT_CLEAR_AIR } from "../src/sim/clearAir";
import { Grid3D } from "../src/sim/Grid3D";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { defaultSounding } from "../src/sim/thermo";

const bad: string[] = [];
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? "ok " : "BAD"} ${text}`);
  if (!ok) bad.push(text);
};

setToggles({ enableRadiation: false });
const layers = { surfaceM: 80, fineM: 600, shape: 1.5, maxM: 1500, rounds: 8 };
for (const [name, more] of [["equal layers", {}], ["thin layers at the ground, joined edges", { layers, wrap: true }]] as const) {
  const ends: { up: number; cloud: number; water: number; heat: number; u: Float32Array }[] = [];
  for (const block of [0, 3, 8]) {
    // 50 is no multiple of the blocks.
    const clearAir = block ? { ...DEFAULT_CLEAR_AIR, block, every: 1 } : null;
    const g = new Grid3D({ nx: 50, ny: 50, nz: 32, zTop: 16000, xExtent: 50000, yExtent: 50000, clearAir, ...more });
    const s = new WebGPUBackend();
    await s.whenReady();
    s.setRadiation({ enabled: false, latitudeDeg: 35, month: 6, solarHour: 13, diurnalSpeed: 1 });
    s.rebuild(g, defaultSounding(16000, 65), { bubbleStrength: 4 });
    await s.whenShadersReady();
    if (!s.available) check(false, `graphics card: ${s.initFailure}`);
    for (let t = 0; t < 38; t++) await s.step(12);
    if (clearAir) {
      // Look at one and the same storm with both.
      await s.syncFields();
      const cpu = new ClearAirMask(g, clearAir);
      cpu.look(s.fields);
      await s.step(1e-3);
      const gpu = await s.readDetail();
      let off = 0;
      for (let c = 0; c < cpu.on.length; c++) if ((gpu[c] > 0.5) !== (cpu.on[c] === 1)) off++;
      check(off <= 0.005 * cpu.on.length && cpu.share() < 0.9, `${name}, blocks of ${block}: ${(100 * cpu.share()).toFixed(0)}% in full detail, ${off} of ${cpu.on.length} blocks differ from the processor`);
    }
    await s.syncFields();
    const f = s.fields;
    const n = g.nx * g.ny;
    const out = { up: 0, cloud: 0, water: 0, heat: 0, u: f.u.slice() };
    for (let k = 0; k < g.nz; k++) for (let id = k * n; id < (k + 1) * n; id++) {
      const m = (f.rho0[k] * g.lv.h[k]) / n;
      const c = f.qc[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id];
      out.cloud += m * c;
      out.water += m * (f.qv[id] + f.qr[id] + c);
      out.heat += m * f.theta[id];
      out.up = Math.max(out.up, f.w[id]);
    }
    ends.push(out);
    const errs = s.validationErrors();
    check(errs.length === 0, `no errors from the graphics card ${errs[0] ?? ""}`);
    if (!block) continue;
    const full = ends[0];
    let sum = 0;
    for (let i = 0; i < full.u.length; i++) sum += (full.u[i] - out.u[i]) ** 2;
    const rms = Math.sqrt(sum / full.u.length);
    const at = `${name}, blocks of ${block}:`;
    check(full.up > 20 && Math.abs(out.up / full.up - 1) < 0.05, `${at} updraft ${out.up.toFixed(2)}, in full detail ${full.up.toFixed(2)} m/s`);
    check(Math.abs(out.cloud / full.cloud - 1) < 0.05, `${at} cloud ${out.cloud.toFixed(4)}, in full detail ${full.cloud.toFixed(4)} mm`);
    check(Math.abs(out.water / full.water - 1) < 0.001 && Math.abs(out.heat / full.heat - 1) < 0.0002, `${at} the same water and heat`);
    check(rms < 0.3, `${at} wind ${rms.toFixed(3)} m/s apart`);
  }
}
console.log(bad.length ? `FAIL: ${bad.length} of the checks, first: ${bad[0]}` : "OK");
