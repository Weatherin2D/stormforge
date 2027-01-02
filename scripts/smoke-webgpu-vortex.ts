/**
 * A tornado's wind acting back on the air, on the graphics card.
 *
 * The same swirl and tornado on the card and on the processor give the same
 * turning wind and pressure drop, inside the map and across a wrapped edge.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { setToggles } from "../src/sim/AdvancedSettings";
import type { SimFields } from "../src/sim/InitFromSounding";
import type { TornadoState } from "../src/sim/tornado";
import { weismanKlemp } from "./weisman-klemp";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

setToggles({ enableRadiation: false });
const synoptic = { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] };

function tornado(x: number, y: number, spin: 1 | -1): TornadoState {
  return {
    id: 1, x, y, topX: x, topY: y, base: 900, u: 0, v: 0, wind: 70, peakWind: 70, core: 150,
    width: 500, spin, stage: "mature", onGround: true, age: 300, rain: 0,
  } as TornadoState;
}

/** Mean wind round the vortex 500 to 1250 m out, and pressure in the middle against 2 to 4 km out. */
function look(g: Grid3D, f: SimFields, x: number, y: number) {
  let wind = 0;
  let n = 0;
  let ring = 0;
  let rings = 0;
  let mid = 0;
  let mids = 0;
  const near = (d: number, side: number) => d - side * Math.round(d / side);
  for (let j = 0; j < g.ny; j++) {
    for (let i = 0; i < g.nx; i++) {
      const a = near((i + 0.5) * g.dx - x, g.xExtent);
      const b = near((j + 0.5) * g.dy - y, g.yExtent);
      const r = Math.hypot(a, b);
      const p = f.p[g.idx(i, j, 1)];
      if (r < 500) {
        mid += p;
        mids++;
      } else if (r < 1250) {
        wind += (a * g.vCenter(f.v, i, j, 1) - b * g.uCenter(f.u, i, j, 1)) / r;
        n++;
      } else if (r > 2000 && r < 4000) {
        ring += p;
        rings++;
      }
    }
  }
  return { wind: wind / n, low: mid / mids - ring / rings };
}

async function main(): Promise<void> {
  for (const [wrap, x, y, spin] of [[false, 10000, 10000, 1], [false, 10000, 10000, -1], [true, 0, 0, 1]] as const) {
    const make = () => new Grid3D({ nx: 40, ny: 40, nz: 24, zTop: 14400, xExtent: 20000, yExtent: 20000, wrap });
    const sounding = weismanKlemp(14400, 0);
    for (const l of sounding) l.u = l.v = 0;
    const init = { bubbleStrength: 0, synoptic } as never;
    const cpu = new FluidSolver(make());
    cpu.rebuild(cpu.grid, sounding, init);
    const gpu = new WebGPUBackend();
    await gpu.whenReady();
    gpu.rebuild(make(), sounding, init);
    await gpu.whenShadersReady();
    if (!gpu.available) throw new Error("no graphics card");
    for (let n = 0; n < 40; n++) {
      cpu.setVortices([tornado(x, y, spin)]);
      gpu.setVortices([tornado(x, y, spin)]);
      cpu.step(6);
      await gpu.step(6);
    }
    await gpu.syncFields();
    const a = look(cpu.grid, cpu.fields, x, y);
    const b = look(gpu.grid, gpu.fields, x, y);
    const name = `${wrap ? "across a wrapped edge" : "inside the map"}, ${spin > 0 ? "anticlockwise" : "clockwise"}`;
    console.log(`${name}: processor ${JSON.stringify(a)}, card ${JSON.stringify(b)}`);
    check(b.wind * spin > 5, `${name}: the air turns (${b.wind.toFixed(1)} m/s)`);
    check(b.low < 0, `${name}: pressure falls in the middle`);
    check(Math.abs(a.wind - b.wind) < 0.15 * Math.abs(a.wind), `${name}: like on the processor`);
  }
  console.log(failed ? `FAIL: ${failed}` : "OK");
}
main().catch((e) => console.log(`FAIL: ${e?.stack ?? e}`));
