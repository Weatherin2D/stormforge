/**
 * Wrapped edges and a map that moves with the storm.
 *
 * On a wrapped map no place is special, so a storm that starts on the edges has to
 * grow exactly like one that starts in the middle. A storm also has to leave through
 * one side and carry on from the other, and a map that follows it has to keep it near
 * the middle. Runs on the CPU, or on the GPU in Electron. Name a part (same, cross,
 * ground, tornado, follow) to run only that one.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { WebGPUBackend } from "../src/sim/WebGPUBackend";
import { getToggles, setToggles } from "../src/sim/AdvancedSettings";
import { stormOffset } from "../src/sim/stormFollow";
import type { SimFields } from "../src/sim/types";
import { createFields } from "../src/sim/InitFromSounding";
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
  const at = stormOffset(g, (c) => lift[c]);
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
