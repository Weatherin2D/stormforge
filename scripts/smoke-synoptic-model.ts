/**
 * The synoptic model has to stay in balance on its own, grow highs and lows of a
 * realistic size, give the same weather for the same seed, and turn the other
 * way south of the equator. Switched on, it has to change the air at the edges
 * of the storm simulation smoothly; switched off, that change has to fade.
 */
import "./even-air";
import { ChannelModel } from "../src/synoptic/ChannelModel";
import { areaFrame, soundingAt } from "../src/synoptic/area";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { edgeAir } from "../src/sim/boundarySoundings";
import { addLargeScaleFrame, FIELDS, startLargeScale, stopLargeScale } from "../src/sim/largeScale";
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
// Seasons and the hour of the day.
{
  const of = (month: number) => {
    const x = new ChannelModel({ nx: 96, ny: 22, south: false, month, seed: 3, calm: true });
    x.runTo(86400);
    return x;
  };
  /** Mean of a map over land, or the most of it. */
  const overLand = (x: ChannelModel, f: Float32Array) => {
    let sum = 0;
    let n = 0;
    for (let c = 96 * 9; c < 96 * 17; c++) if (x.land[c] > 0.95) { sum += f[c]; n++; }
    return sum / n;
  };
  const jet = (x: ChannelModel) => x.maps().u250.reduce((a, b) => Math.max(a, b), 0);
  const winter = of(1);
  const summer = of(7);
  check(overLand(summer, summer.maps().t2) > overLand(winter, winter.maps().t2) + 12, "summer is warmer than winter");
  check(jet(winter) > jet(summer) + 5, `the jet is stronger in winter: ${jet(winter).toFixed(0)} and ${jet(summer).toFixed(0)} m/s`);
  /** Widest range of the temperature through one day at any place. */
  const range = (x: ChannelModel) => {
    const lo = x.maps().t2.slice();
    const hi = lo.slice();
    for (let h = 3; h <= 24; h += 3) {
      x.runTo(x.time + 3 * 3600);
      x.maps().t2.forEach((t, c) => { lo[c] = Math.min(lo[c], t); hi[c] = Math.max(hi[c], t); });
    }
    return overLand(x, hi.map((t, c) => t - lo[c]));
  };
  const [cold, warm] = [range(winter), range(summer)];
  check(warm > 3 && warm < 15 && cold < warm - 1, `days warm and nights cool the land, most in summer: ${warm.toFixed(1)} and ${cold.toFixed(1)} K`);
  // The clock can be put to another hour and back without leaving a trace.
  const was = summer.maps().t2;
  const utc = summer.utc();
  summer.setSun(utc + 12);
  const other = summer.maps().t2;
  check(other.some((t, c) => Math.abs(t - was[c]) > 2), "another hour, another temperature");
  summer.setSun(utc);
  check(summer.maps().t2.every((t, c) => Math.abs(t - was[c]) < 0.01), "the same hour, the same temperature");
  const snap = summer.snapshot();
  summer.setSun(5);
  summer.restore(snap);
  check(Math.abs(summer.utc() - utc) < 1e-6, "going back takes the clock along");
}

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
const frame = () => areaFrame(m, area, grid.lv, m.time - T0);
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
for (let t = 0; t < 2 * 3600 + 1500; t += 60) cpu.step(60);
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
startLargeScale(areaFrame(m, area, grid.lv, cpu.time), false);
cpu.step(60);
check(Math.abs(edgeAir("west", 0.5, 10).theta - quiet) < 0.1, "switching on in the middle of a run does not jump");

// 6. Clouds and rain drift in through the edge the wind blows from, and front air warms one side first.
{
  const damp = defaultSounding(12000, 41).map((l) => ({ ...l, Td: l.T - 0.4, u: 15, v: 0 }));
  const make = (time: number, wet: number, warm: number) => {
    const n = 5;
    const data = new Float32Array(FIELDS * grid.nz * n * n);
    for (let k = 0; k < grid.nz; k++) {
      for (let c = 0; c < n * n; c++) {
        data[(6 * grid.nz + k) * n * n + c] = k > 2 && k < 9 ? wet * 4e-4 : 0;
        data[(7 * grid.nz + k) * n * n + c] = k < 7 ? wet * 2e-4 : 0;
        data[k * n * n + c] = warm * (1 - (c % n) / (n - 1));
      }
    }
    return { time, n, nz: grid.nz, data };
  };
  const water = (i: number) => {
    let sum = 0;
    for (let k = 0; k < 10; k++) for (let j = 0; j < grid.ny; j++) sum += cpu.fields.qc[grid.idx(i, j, k)] + cpu.fields.qi[grid.idx(i, j, k)];
    return (1000 * sum) / grid.ny;
  };
  const fell = () => cpu.fields.rainAccum.reduce((a, x) => a + x, 0) / cpu.fields.rainAccum.length;
  const dry = () => {
    cpu.rebuild(grid, damp, { bubbleStrength: 0, largeScale: make(0, 0, 0) });
    for (let t = 0; t < 1500; t += 30) cpu.step(30);
    return { west: water(1), rain: fell() };
  };
  const without = dry();
  cpu.rebuild(grid, damp, { bubbleStrength: 0, largeScale: make(0, 0, 0) });
  addLargeScaleFrame(make(60, 1, 0));
  cpu.step(300);
  for (let t = 0; t < 1200; t += 30) cpu.step(30);
  check(water(1) > without.west + 0.5, `clouds drift in: ${without.west.toFixed(2)} without, ${water(1).toFixed(2)} g/kg with them`);
  check(fell() > without.rain + 0.005, `and rain falls out of them: ${without.rain.toFixed(3)} and ${fell().toFixed(3)} mm`);
  cpu.rebuild(grid, damp, { bubbleStrength: 0, largeScale: make(0, 1, 0) });
  check(water(12) > 1, "a run that starts under clouds has them at once");
  cpu.rebuild(grid, damp.map((l) => ({ ...l, Td: l.T - 25 })), { bubbleStrength: 0, largeScale: make(0, 1, 0) });
  check(water(12) === 0 && edgeAir("west", 0.5, 5).qc === 0, "no cloud comes into a sounding far too dry for it");
  cpu.rebuild(grid, damp, { bubbleStrength: 0, largeScale: make(0, 0, 0) });
  const was = cpu.fields.theta.slice();
  addLargeScaleFrame(make(300, 0, 3));
  for (let t = 0; t < 1500; t += 30) cpu.step(30);
  const rose = (i: number) => cpu.fields.theta[grid.idx(i, 12, 12)] - was[grid.idx(i, 12, 12)];
  check(Math.abs(rose(16)) < 0.6, `the middle and the far side wait for it: ${rose(16).toFixed(1)} K`);
  check(rose(2) > rose(21) + 1.5, `a front warms the west first: ${rose(2).toFixed(1)} and ${rose(21).toFixed(1)} K`);
}

// 7. Storms act back: rain of the simulation inside heats the air aloft, dries the low air, and shows on the map.
{
  const place = { lon: -95, lat: 40, xExtent: 600e3, yExtent: 600e3 };
  const n = 12;
  const snap = m.snapshot();
  const after = (rain: number | null) => {
    m.restore(snap);
    m.stormInside(rain === null ? null : { ...place, n, rain: new Float32Array(n * n).fill(rain) });
    m.runTo(m.time + 3600);
    m.prepareColumns();
    const c = m.column(place.lon, place.lat);
    const far = m.column(80, 45);
    return { aloft: c.theta[6], vapour: c.q[1], far: far.theta[6], rain: m.maps().rain[Math.floor((place.lon + 180) / m.dLon) + m.nx * Math.floor((place.lat - m.lat0) / m.dLat)] };
  };
  const none = after(0);
  const storm = after(3);
  const alone = after(null);
  check(storm.aloft - none.aloft > 0.2 && storm.aloft - none.aloft < 6, `storms warm the air aloft by ${(storm.aloft - none.aloft).toFixed(1)} K in an hour`);
  check(storm.vapour < none.vapour, "and take vapour from below");
  check(storm.rain > none.rain + 0.5, `their rain is on the map: ${storm.rain.toFixed(1)} mm/h`);
  check(Math.abs(storm.far - none.far) < 0.05, "nothing changes at once on the other side of the Earth");
  check(m.healthy() && Number.isFinite(alone.aloft), "and the model stays sound");
  m.stormInside(null);
}

// 8. Without the model nothing of it is left behind.
cpu.rebuild(grid, defaultSounding(12000, 41), { bubbleStrength: 0 });
const plain = edgeAir("west", 0.5, 10);
cpu.step(60);
check(Math.abs(plain.theta - cpu.fields.theta0[10]) < 9 && cpu.fields.u.every(Number.isFinite), "a run without the model starts clean");

if (bad) {
  console.error(`FAIL: ${bad} checks`);
  process.exitCode = 1;
} else console.log("OK");
