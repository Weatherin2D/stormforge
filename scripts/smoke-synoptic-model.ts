/**
 * The synoptic model has to stay in balance on its own, grow highs and lows of a
 * realistic size, give the same weather for the same seed, and turn the other
 * way south of the equator. Switched on, it has to change the air at the edges
 * of the storm simulation smoothly; switched off, that change has to fade.
 */
import { ChannelModel } from "../src/synoptic/ChannelModel";
import { areaFrame, soundingAt } from "../src/synoptic/area";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { edgeAir } from "../src/sim/boundarySoundings";
import { addLargeScaleFrame, startLargeScale, stopLargeScale } from "../src/sim/largeScale";
import { defaultSounding } from "../src/sim/thermo";

let bad = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "  ok" : "FAIL"}  ${what}`);
  if (!ok) bad++;
};
const DAY = 86400;

// 1. A week of winter.
const m = new ChannelModel({ nx: 80, ny: 22, south: false, month: 1, seed: 3 });
const start = m.budget();
m.runTo(8 * DAY);
const b = m.budget();
check(m.healthy(), "still sound after eight days");
check(Math.abs(b.mass / start.mass - 1) < 1e-4, `keeps its air: ${start.mass.toFixed(1)} to ${b.mass.toFixed(1)} Pa`);
check(b.minP > 940 && b.minP < 1000, `deepest low ${b.minP.toFixed(0)} hPa`);
check(b.maxP > 1015 && b.maxP < 1060, `strongest high ${b.maxP.toFixed(0)} hPa`);
check(b.maxWind > 28 && b.maxWind < 110, `jet stream ${b.maxWind.toFixed(0)} m/s`);
check(b.rainMmDay > 0.3 && b.rainMmDay < 6, `rain ${b.rainMmDay.toFixed(1)} mm a day`);

// 2. Wind near the middle of the air follows the isobars, low pressure on the left in the north.
const turn = (model: ChannelModel) => {
  model.prepareColumns();
  let along = 0;
  let size = 0;
  for (let lon = -180; lon < 180; lon += 15) {
    for (const lat of [35, 45, 55]) {
      const c = model.column(lon, model.south ? -lat : lat);
      along += c.u[5] * c.ug[5] + c.v[5] * c.vg[5];
      size += c.ug[5] ** 2 + c.vg[5] ** 2;
    }
  }
  return along / size;
};
const north = turn(m);
check(north > 0.75 && north < 1.15, `wind is close to balance: ${north.toFixed(2)}`);
const s = new ChannelModel({ nx: 80, ny: 22, south: true, month: 1, seed: 3 });
s.runTo(3 * DAY);
const south = turn(s);
check(s.healthy() && south > 0.75 && south < 1.15, `the same in the south: ${south.toFixed(2)}`);
s.prepareColumns();
check(s.column(0, -45).theta[2] < s.column(0, -25).theta[2], "in the south it is colder toward the south");

// 3. The same seed gives the same weather, another seed other weather.
const run = (seed: number) => {
  const x = new ChannelModel({ nx: 40, ny: 12, south: false, month: 4, seed });
  x.runTo(DAY);
  return x.maps().mslp;
};
const one = run(7);
const gap = (a: Float32Array, c: Float32Array) => a.reduce((most, x, i) => Math.max(most, Math.abs(x - c[i])), 0);
check(gap(one, run(7)) === 0, "one seed, one weather");
check(gap(one, run(8)) > 2, "another seed, other weather");

// 4. The storm simulation inside it.
const grid = new Grid3D({ nx: 24, ny: 24, nz: 24, zTop: 12000, xExtent: 64000, yExtent: 64000 });
const area = { lon: -95, lat: 40, xExtent: 64000, yExtent: 64000 };
const sounding = soundingAt(m, area.lon, area.lat, 12000);
check(sounding.every((l) => l.Td <= l.T + 1e-6), "sounding from the model is not over-saturated");
const T0 = m.time;
const frame = () => areaFrame(m, area, grid.nz, grid.dz, m.time - T0);
const first = frame();
/** A quiet place changes little in two hours. Fifteen times that shows whether the storm simulation follows. */
const strong = () => {
  const f = frame();
  f.data.forEach((x, i) => (f.data[i] = first.data[i] + 15 * (x - first.data[i])));
  return f;
};
const opts = { bubbleStrength: 0, largeScale: first };
const cpu = new FluidSolver(grid);
cpu.rebuild(grid, sounding, opts);
const west0 = edgeAir("west", 0.5, 10);
const wind0 = cpu.fields.uBal![grid.uIdx(12, 12, 14)];
const theta0 = cpu.fields.theta0[14];
check(Math.abs(west0.theta - cpu.fields.theta[grid.idx(0, 12, 10)]) < 0.05, "edge air matches the air inside at the start");
while (m.time < T0 + 2 * 3600) {
  m.runTo(m.time + 900);
  addLargeScaleFrame(strong());
}
const last = strong();
// The storm simulation looks at the model every few minutes: a while without change lets it catch up.
addLargeScaleFrame({ ...last, time: last.time + 900 });
for (let t = 0; t < 2 * 3600 + 600; t += 60) cpu.step(60);
const N = first.n;
const at = (f: number, k: number, j: number, i: number) => (f * grid.nz + k) * N * N + j * N + i;
const want = last.data[at(0, 10, 2, 0)] - first.data[at(0, 10, 2, 0)];
const mid = (f: number, k: number) => at(f, k, 2, 2);
const wantWind = last.data[mid(4, 14)] - first.data[mid(4, 14)];
const wantHeat = last.data[mid(0, 14)] - first.data[mid(0, 14)];
const gotWind = cpu.fields.uBal![grid.uIdx(12, 12, 14)] - wind0;
const gotHeat = cpu.fields.theta0[14] - theta0;
console.log({ want, wantWind, gotWind, wantHeat, gotHeat });
check(Math.abs(gotWind - wantWind) < 0.15 + 0.1 * Math.abs(wantWind), "the balanced wind follows the pressure pattern");
check(Math.abs(gotHeat - wantHeat) < 0.05 + 0.1 * Math.abs(wantHeat), "the base air follows the model");
let wMax = 0;
for (const w of cpu.fields.w) wMax = Math.max(wMax, Math.abs(w));
check(wMax < 6, `no storm out of nowhere: rising air ${wMax.toFixed(2)} m/s`);

// 5. Off, and on again while the run goes on.
const before = edgeAir("west", 0.5, 10).theta;
stopLargeScale(cpu.time);
cpu.step(300);
const soon = edgeAir("west", 0.5, 10).theta;
check(Math.abs(soon - before) < 0.4, `switching off does not jump: ${(soon - before).toFixed(2)} K`);
for (let t = 0; t < 3900; t += 60) cpu.step(60);
check(Math.abs(cpu.fields.uBal![grid.uIdx(12, 12, 14)] - wind0) < 0.05, "an hour later the change is gone");
const quiet = edgeAir("west", 0.5, 10).theta;
startLargeScale(areaFrame(m, area, grid.nz, grid.dz, cpu.time), false);
cpu.step(60);
check(Math.abs(edgeAir("west", 0.5, 10).theta - quiet) < 0.1, "switching on in the middle of a run does not jump");

// 6. Without the model nothing of it is left behind.
cpu.rebuild(grid, defaultSounding(12000, 41), { bubbleStrength: 0 });
const plain = edgeAir("west", 0.5, 10);
cpu.step(60);
check(Math.abs(plain.theta - cpu.fields.theta0[10]) < 9 && cpu.fields.u.every(Number.isFinite), "a run without the model starts clean");

if (bad) {
  console.error(`FAIL: ${bad} checks`);
  process.exitCode = 1;
} else console.log("OK");
