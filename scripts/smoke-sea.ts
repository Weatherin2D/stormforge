/** Waves grow with the wind and the open water, turn with it, and die down without it. */
import { SEA_BINS, SEA_DIRS, SEA_N, SeaState, describeSea, whitecapShare } from "../src/sim/SeaState";

let failed = 0;
function check(name: string, ok: boolean, note: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${note}`);
  if (!ok) failed++;
}
const bins = new Float32Array(SEA_BINS);
const at = (s: SeaState, x = 0.5, y = 0.5) => {
  s.spectrumAt(x, y, bins);
  return describeSea(bins);
};
const run = (s: SeaState, hours: number, e: number, n: number, dt = 60) => {
  for (let t = 0; t < hours * 3600; t += dt) s.step(dt, () => ({ e, n }));
};
const heading = (v: { east: number; north: number }) => (Math.atan2(v.north, v.east) * 180) / Math.PI;
const sea = () => new SeaState(() => true, 64e3, 64e3);

// From calm water: the height after a while in a steady wind.
{
  const s = sea();
  s.step(1, () => ({ e: 0, n: 0 }));
  run(s, 1, 15, 0);
  const h1 = at(s).height;
  run(s, 5, 15, 0);
  const h6 = at(s).height;
  run(s, 42, 15, 0);
  const h48 = at(s).height;
  // Shore Protection Manual, 15 m/s: about 1.2 m after 1 h, 3.2 m after 6 h, held by 200 km of open water at about 3.6 m.
  check("15 m/s for 1 h", h1 > 0.7 && h1 < 1.8, `${h1.toFixed(2)} m`);
  check("15 m/s for 6 h", h6 > 2.2 && h6 < 4.2, `${h6.toFixed(2)} m`);
  check("15 m/s for 48 h", h48 >= h6 && h48 < 4.8, `${h48.toFixed(2)} m, period ${at(s).period.toFixed(1)} s`);
}

// Stronger wind, bigger waves.
{
  const h = [4, 8, 12, 18, 25].map((u) => {
    const s = sea();
    run(s, 0.1, u, 0);
    return at(s).height;
  });
  check("waves follow the wind", h.every((v, i) => i === 0 || v > h[i - 1] * 1.2), h.map((v) => v.toFixed(2)).join(" < ") + " m");
}

// The wind turns by 90 degrees.
{
  const s = sea();
  run(s, 3, 14, 0);
  const before = at(s);
  let bent = 0;
  let old0 = 0;
  const along = (d: number) => {
    let sum = 0;
    for (let k = 0; k < SEA_BINS / SEA_DIRS; k++) sum += bins[k * SEA_DIRS + d];
    return sum;
  };
  old0 = along(0);
  const new0 = along(SEA_DIRS / 4);
  run(s, 1, 0, 14);
  bent = heading(at(s));
  const old1 = along(0);
  const new1 = along(SEA_DIRS / 4);
  run(s, 11, 0, 14);
  const after = at(s);
  check("old waves weaken after a turn", old1 < old0 * 0.95, `${old0.toFixed(4)} to ${old1.toFixed(4)} m2`);
  check("new waves form in the new direction", new1 > new0 * 5, `${new0.toFixed(4)} to ${new1.toFixed(4)} m2`);
  check("the sea swings round", Math.abs(heading(before)) < 2 && bent > 3 && heading(after) > 65, `${heading(before).toFixed(0)}, ${bent.toFixed(0)}, ${heading(after).toFixed(0)} deg`);
}

// The wind drops: chop goes first, swell lasts.
{
  const s = sea();
  run(s, 6, 15, 0);
  const a = at(s);
  run(s, 2, 0.5, 0);
  const b = at(s);
  check("the sea calms without wind", b.height < a.height * 0.95 && b.period >= a.period - 0.01, `${a.height.toFixed(2)} m to ${b.height.toFixed(2)} m, period ${a.period.toFixed(1)} to ${b.period.toFixed(1)} s`);
}

// Behind land the waves are small, and a pond never gets a sea.
{
  const coast = new SeaState((x) => x > 0.3, 64e3, 64e3);
  run(coast, 3, 15, 0);
  const lee = at(coast, 0.34).height;
  const far = at(coast, 0.98).height;
  check("sheltered behind the coast", lee < far * 0.6, `${lee.toFixed(2)} m near, ${far.toFixed(2)} m far`);
  const pond = new SeaState((x, y) => Math.hypot(x - 0.5, y - 0.5) < 0.02, 64e3, 64e3);
  run(pond, 6, 15, 0);
  check("small lake", at(pond).height < 0.75, `${at(pond).height.toFixed(2)} m`);
}

check("white water", whitecapShare(4) < 0.001 && whitecapShare(10) > 0.004 && whitecapShare(20) > 0.05, [4, 10, 20].map((u) => (whitecapShare(u) * 100).toFixed(2) + " %").join(", "));

// Large and small steps agree, and doing a share of the squares at a time does too.
{
  const a = sea();
  const b = sea();
  a.step(1, () => ({ e: 3, n: 0 }));
  b.step(1, () => ({ e: 3, n: 0 }));
  for (let i = 0; i < 360; i++) a.step(10, () => ({ e: 16, n: 4 }));
  for (let i = 0; i < 60; i++) b.step(60, () => ({ e: 16, n: 4 }), 4);
  const ha = at(a).height;
  const hb = at(b).height;
  check("step length does not matter", Math.abs(ha - hb) < 0.12 * ha, `${ha.toFixed(3)} and ${hb.toFixed(3)} m`);
  const t = performance.now();
  for (let i = 0; i < 80; i++) a.step(1, () => ({ e: 16, n: 4 }), 8);
  const ms = (performance.now() - t) / 80;
  check("cost", ms < 4, `${ms.toFixed(2)} ms per call, ${SEA_N * SEA_N} squares`);
}
if (failed) process.exit(1);
