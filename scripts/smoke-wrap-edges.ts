/**
 * Wrapped edges and a map that moves with the storm.
 *
 * On a wrapped map no place is special, so a storm that starts on the edges has to
 * grow exactly like one that starts in the middle. A storm also has to leave through
 * one side and carry on from the other, and a map that follows it has to keep it near
 * the middle. Runs on the CPU, or on the GPU in Electron. Name a part (same, cross,
 * ground, tornado, track, fronts, air, follow) to run only that one.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { getToggles, setToggles } from "../src/sim/AdvancedSettings";
import { StormFollower, findCells } from "../src/sim/stormFollow";
import { overGround } from "../src/sim/groundWinds";
import { sampleColumn } from "../src/sim/inspect";
import type { SimFields } from "../src/sim/types";
import { createFields, initFromSounding } from "../src/sim/InitFromSounding";
import { advanceSynoptic, defaultSynoptic, getActiveSynoptic, setActiveSynoptic, setPatternScale } from "../src/sim/synoptic";
import { setBoundaryFrameShift } from "../src/sim/boundarySoundings";
import { TornadoSystem, findSwirls } from "../src/sim/tornado";
import { weismanKlemp } from "./weisman-klemp";

type Sim = FluidSolver | WebGPUBackend;
const onGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
const part = typeof process !== "undefined" ? process.argv?.[2] : new URLSearchParams(location.search).get("part");
const wanted = (name: string) => !part || part === name;
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const synoptic = {
  marine: false, latitudeDeg: 35, enabled: false, move: false,
  jetstream: false, fronts: [], centers: [],
};
const NZ = 32;

async function start(n: number, wrap: boolean, bubble: number): Promise<Sim> {
  const g = new Grid3D({ nx: n, ny: n, nz: NZ, zTop: 16000, xExtent: n * 1000, yExtent: n * 1000, wrap });
  const gpu = onGpu ? new WebGPUBackend() : null;
  await gpu?.whenReady();
  const sim: Sim = gpu ?? new FluidSolver(g);
  sim.rebuild(g, weismanKlemp(16000, 0), {
    bubbleStrength: bubble, bubbleRadiusFrac: n > 40 ? 0.08 : 0.12, synoptic,
  });
  await gpu?.whenShadersReady();
  return sim;
}

async function read(sim: Sim): Promise<SimFields> {
  if (sim instanceof WebGPUBackend) {
    const errs = sim.validationErrors();
    if (errs.length) check(false, errs[0]);
    await sim.syncFields();
  }
  return sim.fields;
}

const KEYS = ["theta", "qv", "qc", "qr", "qi", "qs", "qg", "qh", "ni", "p", "u", "v", "w"] as const;

/** Move every field sideways round the map. */
function turn(g: Grid3D, f: SimFields, di: number, dj: number): Record<string, Float32Array> {
  const out: Record<string, Float32Array> = {};
  for (const key of KEYS) {
    const a = f[key];
    const mx = key === "u" ? g.nx + 1 : g.nx;
    const my = key === "v" ? g.ny + 1 : g.ny;
    const b = new Float32Array(a.length);
    for (let id = 0; id < a.length; id++) {
      const i = id % mx;
      const j = Math.floor(id / mx) % my;
      const from = ((i - di + g.nx) % g.nx) + mx * ((j - dj + g.ny) % g.ny);
      b[id] = a[id - i - mx * j + from];
    }
    out[key] = b;
  }
  return out;
}

if (wanted("same")) {
  setToggles({ enableRadiation: false });
  const n = 32;
  // One after the other: some graphics drivers cannot run two at once.
  const run = async (shift: number) => {
    const sim = await start(n, true, 4);
    const g = sim.grid;
    const moved = turn(g, sim.fields, shift, shift);
    for (const key of KEYS) sim.fields[key].set(moved[key]);
    if (sim instanceof WebGPUBackend) {
      const inner = sim as unknown as { uploadFields(f: SimFields, g: Grid3D, b: unknown): void; b: unknown };
      inner.uploadFields(sim.fields, g, inner.b);
    }
    const seen: Record<string, Float32Array>[] = [];
    for (const minutes of [2, 12]) {
      while (sim.time < minutes * 60) await sim.step(6);
      seen.push(turn(g, await read(sim), n / 2 - shift, n / 2 - shift));
    }
    return seen;
  };
  const fromMiddle = await run(0);
  const fromEdge = await run(n / 2);
  for (const [at, minutes] of [2, 12].entries()) {
    const a = fromMiddle[at];
    const b = fromEdge[at];
    for (const [key, unit, scale] of [["w", "m/s", 1], ["u", "m/s", 1], ["theta", "K", 1], ["qc", "g/kg", 1000]] as const) {
      let worst = 0;
      let peak = 0;
      const base = key === "theta" ? 300 : 0;
      for (let id = 0; id < b[key].length; id++) {
        worst = Math.max(worst, Math.abs(a[key][id] - b[key][id]) * scale);
        peak = Math.max(peak, Math.abs(b[key][id] - base) * scale);
      }
      console.log(`     ${minutes} min ${key}: largest ${peak.toFixed(2)} ${unit}, edge start differs by ${worst.toFixed(4)}`);
      check(worst < 0.03 * peak, `${minutes} min: ${key} is the same for a storm on the edges`);
    }
  }
}

/** Where the storm is on the map, km from the middle, and how strong. */
async function storm(sim: Sim) {
  const f = await read(sim);
  const g = sim.grid;
  const lift = new Float32Array(g.nx * g.ny);
  let water = 0;
  let top = 0;
  for (let k = 0; k < g.nz; k++) {
    for (let ij = 0; ij < lift.length; ij++) {
      const id = ij + lift.length * k;
      lift[ij] = Math.max(lift[ij], f.w[id]);
      top = Math.max(top, f.w[id]);
      water += (f.rho0[k] * (f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id]) * g.dx * g.dy * g.dz) / 1e9;
    }
  }
  // The main storm nearest to the middle of the map.
  const cells = findCells(g, (c) => lift[c]);
  const at = cells
    .filter((c) => c.strength >= 0.4 * cells[0].strength)
    .map((c) => ({ x: c.x - g.xExtent / 2, y: c.y - g.yExtent / 2 }))
    .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))[0];
  return { x: (at?.x ?? NaN) / 1000, y: (at?.y ?? NaN) / 1000, top, water };
}

if (wanted("cross")) {
  setToggles({ enableRadiation: false });
  const n = 40;
  const sim = await start(n, true, 4);
  let gone = 0;
  let last: number | null = null;
  let air = 0;
  let weakest = Infinity;
  const mass = async () => {
    const f = await read(sim);
    let m = 0;
    for (let k = 0; k < NZ; k++) {
      for (let c = 0; c < n * n; c++) {
        const id = c + n * n * k;
        m += f.rho0[k] * (f.qv[id] + f.qc[id] + f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id]);
      }
    }
    return m;
  };
  const before = await mass();
  while (sim.time < 70 * 60) {
    await sim.step(6);
    if (Math.round(sim.time) % 300) continue;
    const s = await storm(sim);
    if (last !== null && Number.isFinite(s.x)) {
      const d = s.x - last;
      gone += d - n * Math.round(d / n);
    }
    if (Number.isFinite(s.x)) last = s.x;
    if (sim.time > 900) weakest = Math.min(weakest, s.top);
    console.log(`     ${sim.time / 60} min: storm at ${s.x.toFixed(1)}, ${s.y.toFixed(1)} km, travelled ${gone.toFixed(1)} km east, updraft ${s.top.toFixed(1)} m/s, water ${s.water.toFixed(2)} Mt`);
  }
  air = (await mass()) / before;
  check(gone > n / 2 + 4, "the storm goes out through the east side and carries on from the west");
  check(weakest > 10, "it stays a storm all the way");
  check(air > 0.9 && air < 1.02, `no water is made at the edges (${(100 * air).toFixed(1)}% left, rain takes some)`);
}

if (wanted("ground")) {
  // The ground, the sun and the drag also work across the edges: calm air stays even.
  const was = getToggles().enableRadiation;
  setToggles({ enableRadiation: true });
  const n = 24;
  const sim = await start(n, true, 0);
  sim.setRadiation({ latitudeDeg: 35, month: 7, solarHour: 11 });
  while (sim.time < 1800) await sim.step(20);
  const f = await read(sim);
  const g = sim.grid;
  const edge = { n: 0, u: 0, th: 0 };
  const middle = { n: 0, u: 0, th: 0 };
  for (let k = 0; k < 4; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const near = Math.min(i, j, n - 1 - i, n - 1 - j) < 2;
        const s = near ? edge : middle;
        s.n++;
        s.u += g.uCenter(f.u, i, j, k);
        s.th += f.theta[g.idx(i, j, k)];
      }
    }
  }
  const du = edge.u / edge.n - middle.u / middle.n;
  const dth = edge.th / edge.n - middle.th / middle.n;
  check(Math.abs(du) < 0.25, `low wind is the same near the edges as inside (${du.toFixed(3)} m/s apart)`);
  check(Math.abs(dth) < 0.15, `low air is as warm near the edges as inside (${dth.toFixed(3)} K apart)`);
  let seam = 0;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < n; j++) seam = Math.max(seam, Math.abs(f.u[g.uIdx(0, j, k)] - f.u[g.uIdx(n, j, k)]));
    for (let i = 0; i < n; i++) seam = Math.max(seam, Math.abs(f.v[g.vIdx(i, 0, k)] - f.v[g.vIdx(i, n, k)]));
  }
  check(seam < 1e-4, `both sides of the joint have the same wind (${seam.toExponential(1)} m/s apart)`);
  setToggles({ enableRadiation: was });
}

if (wanted("tornado")) {
  // A rotating storm centred on a corner, carried east at 10 m/s.
  const n = 40;
  const g = new Grid3D({ nx: n, ny: n, nz: NZ, zTop: 16000, xExtent: n * 1000, yExtent: n * 1000, wrap: true });
  const carry = (f: SimFields, cx: number) => {
    const near = (d: number) => d - n * Math.round(d / n);
    const spin = (a: number, b: number) => 0.012 * Math.exp(-(a * a + b * b) / 8) * 1000;
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < n; j++) {
        for (let i = 0; i <= n; i++) f.u[g.uIdx(i, j, k)] = 10 - near(j + 0.5) * spin(near(i - cx), near(j + 0.5));
        for (let i = 0; i < n; i++) f.qc[g.idx(i, j, k)] = k > 1 && k < 24 && near(i + 0.5 - cx) ** 2 + near(j + 0.5) ** 2 < 9 ? 0.002 : 0;
        for (let i = 0; i < n; i++) f.w[g.wIdx(i, j, k)] = k && k < 28 ? 30 * Math.exp(-(near(i + 0.5 - cx) ** 2 + near(j + 0.5) ** 2) / 8) : 0;
      }
      for (let j = 0; j <= n; j++) {
        for (let i = 0; i < n; i++) f.v[g.vIdx(i, j, k)] = near(i + 0.5 - cx) * spin(near(i + 0.5 - cx), near(j));
      }
    }
  };
  const f = createFields(g);
  carry(f, 0);
  check(findSwirls(g, f).length === 1, "a rotating storm on the corner of the map is seen once");
  const storms = new TornadoSystem();
  const frame = { east: 0, north: 0, groundEast: 0, groundNorth: 0, wrap: true };
  carry(f, n - 5);
  storms.force(g, f, 60, frame);
  let inside = true;
  let x = 0;
  for (let t = 20; t <= 800; t += 20) {
    carry(f, n - 5 + t / 100);
    storms.observe(g, f, t, undefined, frame);
    const s = storms.report().active[0];
    if (t < 200) continue;
    inside &&= !!s && s.x >= 0 && s.x <= g.xExtent && s.y >= 0 && s.y <= g.yExtent;
    x = (s?.x ?? NaN) / 1000;
  }
  const paths = storms.report().tracks;
  const leap = Math.max(...paths.flatMap((r) => r.points.slice(1).map((p, i) => Math.hypot(p.x - r.points[i].x, p.y - r.points[i].y))));
  check(inside && x > 0.5 && x < 6, `a tornado goes out one side and in through the other (${x.toFixed(1)} km from the west side)`);
  check(leap < 3000, `its path has no line across the map (longest piece ${leap.toFixed(0)} m)`);
}

if (wanted("track")) {
  // Made-up storms with known paths, seen by the tracker alone.
  type Made = { x: number; y: number; w: number };
  const play = (wrap: boolean, minutes: number, storms: (t: number, map: { east: number; north: number }) => Made[]) => {
    const n = 64;
    const g = new Grid3D({ nx: n, ny: n, nz: 4, zTop: 12000, xExtent: n * 1000, yExtent: n * 1000, wrap });
    const follower = new StormFollower();
    const frame = { u: 8, v: 4 };
    const gone = { east: 0, north: 0 };
    let far = 0;
    let end = 0;
    let jerk = 0;
    follower.due(0);
    for (let t = 20; t <= minutes * 60; t += 20) {
      gone.east += frame.u * 20;
      gone.north += frame.v * 20;
      const made = storms(t, gone);
      const lift = new Float32Array(n * n);
      const near = (d: number) => (wrap ? d - n * 1000 * Math.round(d / (n * 1000)) : d);
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          for (const s of made) {
            const dx = near((i + 0.5) * 1000 + gone.east - s.x);
            const dy = near((j + 0.5) * 1000 + gone.north - s.y);
            lift[i + n * j] = Math.max(lift[i + n * j], s.w * Math.exp(-(dx * dx + dy * dy) / 4e6));
          }
        }
      }
      if (!follower.due(t)) continue;
      const d = follower.steer(t, g, (c) => lift[c], frame, gone);
      frame.u += d.u;
      frame.v += d.v;
      jerk = Math.max(jerk, Math.hypot(d.u, d.v));
      end = Math.hypot(near(made[0].x - gone.east - 32000), near(made[0].y - gone.north - 32000)) / 1000;
      if (t > 2400) far = Math.max(far, end);
    }
    return { far, end, jerk, u: frame.u, v: frame.v };
  };
  const main = (t: number): Made => ({ x: 26000 + 14 * t, y: 30000 + 3 * t, w: 30 + 8 * Math.sin(t / 90) });
  for (const wrap of [false, true]) {
    const name = wrap ? "wrapped map" : "open map";
    const one = play(wrap, 90, (t) => [main(t)]);
    check(one.far < 2 && Math.hypot(one.u - 14, one.v - 3) < 1, `${name}: a lone storm is held in the middle (${one.far.toFixed(1)} km off)`);
    const busy = play(wrap, 90, (t, map) => [
      main(t),
      // New updrafts that pop up all round, and are stronger for a few minutes.
      ...[0, 1, 2, 3, 4].map((q) => ({
        x: map.east + 32000 + 20000 * Math.cos(q * 2.1 + Math.floor(t / 420) * 1.3),
        y: map.north + 32000 + 20000 * Math.sin(q * 2.1 + Math.floor(t / 420) * 1.3),
        w: t % 420 < 300 ? 36 : 0,
      })),
    ]);
    check(busy.far < 3, `${name}: updrafts that come and go elsewhere do not pull the map away (${busy.far.toFixed(1)} km off)`);
    const split = play(wrap, 90, (t) => [
      { ...main(t), y: 30000 + 3 * t - 3 * Math.max(0, t - 1500) },
      ...(t > 1500 ? [{ x: 26000 + 14 * t, y: 30000 + 3 * t + 8 * (t - 1500), w: 22 }] : []),
    ]);
    check(split.far < 9 && split.end < 3, `${name}: after a split the map keeps both halves, then goes with the stronger (at most ${split.far.toFixed(1)}, at last ${split.end.toFixed(1)} km off)`);
    const pair = play(wrap, 90, (t) => [
      { x: 24000 + 12 * t, y: 26000 + 8 * t, w: 25 },
      { x: 40000 + 12 * t, y: 38000 + 8 * t, w: 25 },
    ]);
    check(Math.abs(pair.far - 10) < 1.5 && Math.abs(pair.end - 10) < 1.5, `${name}: two like storms are kept on either side of the middle (one is ${pair.end.toFixed(1)} km off, 10 when even)`);
    const late = play(wrap, 40, (t) => [{ x: 45000 + 10 * t, y: 54000 + 12 * t, w: 30 }]);
    check(late.end < 3, `${name}: a storm 26 km away is brought to the middle within 40 minutes (${late.end.toFixed(1)} km off)`);
    const turn = play(wrap, 90, (t) => [{ x: 30000 + 12 * t, y: 30000 + 6 * Math.min(t, 2700) - 8 * Math.max(0, t - 2700), w: 30 }]);
    check(turn.far < 7 && turn.end < 2, `${name}: the map turns with a storm that changes course (at most ${turn.far.toFixed(1)}, at last ${turn.end.toFixed(1)} km off)`);
    const lull = play(wrap, 90, (t) => [{ ...main(t), w: t % 1200 < 240 ? 3 : 30 }]);
    check(lull.far < 2, `${name}: a lull of four minutes does not lose the storm (${lull.far.toFixed(1)} km off)`);
    const gone = play(wrap, 120, (t) => (t < 2000
      ? [{ x: 40000 + 9 * t, y: 24000 + 6 * t, w: 20 }, main(t)]
      : [{ x: 40000 + 9 * t, y: 24000 + 6 * t, w: 20 }]).map((s) => s));
    check(Math.hypot(gone.u - 9, gone.v - 6) < 1, `${name}: when its storm dies the map takes the other one`);
    const jerk = Math.max(one.jerk, busy.jerk, split.jerk, lull.jerk, gone.jerk, pair.jerk, late.jerk, turn.jerk);
    check(jerk <= 0.81, `${name}: the map changes speed gently (at most ${jerk.toFixed(2)} m/s at once)`);
  }
}

if (wanted("fronts")) {
  // A wrapped run keeps its drawn fronts in the setup but switches them off. None of
  // them may be left in the starting air.
  const grid = new Grid3D({ nx: 24, ny: 24, nz: 20, zTop: 12000, xExtent: 48000, yExtent: 48000, wrap: true });
  const f = createFields(grid);
  initFromSounding(grid, weismanKlemp(12000, 0), f, { bubbleStrength: 0, synoptic: { ...defaultSynoptic(), enabled: false } });
  let apart = 0;
  for (let c = 0; c < grid.n; c++) {
    const k = Math.floor(c / 576);
    apart = Math.max(apart, Math.abs(f.theta[c] - f.theta0[k]), 1000 * Math.abs(f.qv[c] - f.qv0[k]));
  }
  check(apart < 1e-3, `fronts that are switched off leave no trace in the starting air (${apart.toFixed(3)} K or g/kg)`);
}

if (wanted("fronts")) {
  // Drawn fronts travel over the ground, each the way its symbols point: a map that moves east faster
  // than they do leaves them behind in the west, and one that moves north leaves them in the south.
  setPatternScale(60000, 30000, 300, 1e5);
  const at = () => getActiveSynoptic().fronts[0].points[0];
  const from = { ...defaultSynoptic().fronts[0].points[0] };
  const travel = (u: number, v: number) => {
    setActiveSynoptic(defaultSynoptic());
    setBoundaryFrameShift(-u, -v);
    advanceSynoptic(600);
    const p = at();
    setBoundaryFrameShift(0, 0);
    return { x: (p.x - from.x) * 60000, y: (p.y - from.y) * 30000 };
  };
  const still = travel(0, 0);
  const moving = travel(12, 5);
  const speed = (35 / 3.6) * 600;
  check(Math.abs(Math.hypot(still.x, still.y) - speed) < 1 && still.x > 0 && still.y < 0, `on a map at rest a cold front goes southeast at the set speed (${still.x.toFixed(0)}, ${still.y.toFixed(0)} m in ten minutes)`);
  check(Math.abs(moving.x + 7200 - still.x) < 1 && Math.abs(moving.y + 3000 - still.y) < 1, `on a moving map it keeps that speed over the ground (${moving.x.toFixed(0)}, ${moving.y.toFixed(0)} m on the map)`);
}

if (wanted("air")) {
  // Two hours of storms. Air away from them has to stay like the sounding it came from,
  // and a sounding must show the wind over the ground however the map moves.
  // The surroundings run with the sun and the ground, which other parts switch off.
  setToggles({ enableRadiation: true });
  const n = 40;
  const sim = await start(n, true, 4);
  const g = sim.grid;
  const wind = (f: SimFields) => {
    const s = sampleColumn(g, overGround(f, sim.frameVelocity()), 2, 2, 0)!;
    return Array.from({ length: g.nz }, (_, k) => [s.levels[6 * k + 4], s.levels[6 * k + 5]]);
  };
  const still = wind(await read(sim));
  sim.setFollowStorm(true);
  const moving = wind(await read(sim));
  const off = Math.max(...still.map((w, k) => Math.hypot(w[0] - moving[k][0], w[1] - moving[k][1])));
  const speed = Math.hypot(sim.frameVelocity().u, sim.frameVelocity().v);
  check(speed > 5 && off < 0.01, `a sounding shows the same wind on a map that moves at ${speed.toFixed(0)} m/s (${off.toFixed(3)} m/s apart)`);
  while (sim.time < 120 * 60) await sim.step(8);
  const f = overGround(await read(sim), sim.frameVelocity());
  const middle = (at: (c: number) => number) => {
    const a = Float64Array.from({ length: n * n }, (_, c) => at(c)).sort();
    return a[a.length >> 1];
  };
  const shape: string[] = [];
  let warm = 0;
  let dry = 0;
  let blown = 0;
  for (let k = 0; k < g.nz && (k + 0.5) * g.dz < 12000; k++) {
    if (k % 3 === 0) shape.push((middle((c) => f.theta[c + n * n * k]) - f.theta0[k]).toFixed(1));
    warm = Math.max(warm, Math.abs(middle((c) => f.theta[c + n * n * k]) - f.theta0[k]));
    dry = Math.max(dry, Math.abs(middle((c) => f.qv[c + n * n * k]) - f.qv0[k]) * 1000);
    blown = Math.max(blown, Math.abs(middle((c) => g.uCenter(f.u, c % n, Math.floor(c / n), k)) - f.u0[k]));
  }
  console.log(`     after two hours: ${warm.toFixed(1)} K, ${dry.toFixed(1)} g/kg, ${blown.toFixed(1)} m/s from the start (warmer by ${shape.join(" ")} K upwards)`);
  check(warm < 4 && dry < 3 && blown < 5, "the air of a wrapped map stays like its sounding");
}

if (wanted("follow")) {
  setToggles({ enableRadiation: false });
  for (const wrap of [false, true]) {
    const n = 48;
    const sim = await start(n, wrap, 4);
    sim.setFollowStorm(true);
    const first = sim.frameVelocity();
    let jump = 0;
    let speed = first;
    let far = 0;
    let end = { x: NaN, y: NaN, top: 0, water: 0 };
    while (sim.time < 75 * 60) {
      await sim.step(6);
      const now = sim.frameVelocity();
      jump = Math.max(jump, Math.hypot(now.u - speed.u, now.v - speed.v));
      speed = now;
      if (Math.round(sim.time) % 300) continue;
      end = await storm(sim);
      if (sim.time > 1800) far = Math.max(far, Math.hypot(end.x, end.y));
      console.log(`     ${sim.time / 60} min: storm ${end.x.toFixed(1)}, ${end.y.toFixed(1)} km from the middle, updraft ${end.top.toFixed(1)}, map moves ${now.u.toFixed(1)}, ${now.v.toFixed(1)} m/s`);
    }
    const name = wrap ? "wrapped map" : "open map";
    const went = sim.frameOffset();
    check(end.top > 10, `${name}: the storm lives on`);
    check(far < 14, `${name}: it stays near the middle (at most ${far.toFixed(1)} km away)`);
    check(jump < 3, `${name}: the map never changes speed abruptly (${jump.toFixed(2)} m/s at once)`);
    check(Math.hypot(went.east, went.north) > 20000, `${name}: the map travelled ${(Math.hypot(went.east, went.north) / 1000).toFixed(0)} km over the ground`);
  }
}

if (failures.length) {
  console.error("FAIL: " + failures.join("; "));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error(failures.join("; "));
}
console.log("OK");
