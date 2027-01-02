/**
 * The synoptic model on the graphics card has to give the weather of the processor: the same
 * highs, lows, winds, clouds and rain after a day, also with sliders and with storms inside.
 * Runs in a window with a graphics card (npm run smoke-all -- --gpu channel).
 */
import { ChannelModel } from "../src/synoptic/ChannelModel";
import { GpuChannel, openCard } from "../src/synoptic/gpuChannel";
import { neutral } from "../src/synoptic/shaping";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  throw new Error(msg);
}

const card = await openCard(true);
if (!card) fail("no graphics card");
const o = { nx: 72, ny: 20, south: false, month: 4, seed: 5 };
const first = new ChannelModel(o);
first.runTo(3 * 86400);
const start = first.snapshot();
const cpu = new ChannelModel(o);
const gpu = new ChannelModel(o);
const engine = await GpuChannel.create(card, gpu);
const bad: string[] = [];

/** Difference, as a share of how much the field varies over the map. */
function compare(what: string, limit: number): void {
  const a = cpu.maps();
  const b = gpu.maps();
  for (const key of ["mslp", "t850", "z500", "u250", "v10", "rain", "cloud"] as const) {
    let mean = 0;
    for (const x of a[key]) mean += x / a[key].length;
    let off = 0;
    let all = 0;
    a[key].forEach((x, i) => {
      off += (x - b[key][i]) ** 2;
      all += (x - mean) ** 2;
    });
    const share = Math.sqrt(off / all);
    const most = key === "rain" || key === "cloud" ? 4 * limit : limit;
    const ok = share <= most;
    console.log(`${ok ? "ok  " : "BAD "} ${what}, ${key}: off by ${(100 * share).toFixed(3)} % of its spread (limit ${100 * most})`);
    if (!ok) bad.push(`${what} ${key}`);
  }
}

async function both(steps: number): Promise<void> {
  for (let n = 0; n < steps; n++) cpu.step();
  await engine.run(gpu, steps);
}

cpu.restore(start);
gpu.restore(start);
await both(1);
compare("one step", 0.0005);
await both(5);
compare("six steps", 0.0025);
await both(Math.round(86400 / cpu.dt) - 6);
compare("a day", 0.01);
if (Math.abs(cpu.time - gpu.time) > 1e-6) fail("the clocks differ");

for (const m of [cpu, gpu]) {
  m.restore(start);
  m.shape({ tuning: { ...neutral(), temp: 4, moist: 140, friction: 150, contrast: 120 }, pieces: [] }, false);
  m.stormInside({ lon: 20, lat: 40, xExtent: 900e3, yExtent: 900e3, n: 12, rain: new Float32Array(144).fill(4) });
}
await both(36);
compare("sliders and storms", 0.01);
if (!gpu.healthy()) fail("the model broke");
if (bad.length) fail(bad.join("; "));
console.log("OK");
