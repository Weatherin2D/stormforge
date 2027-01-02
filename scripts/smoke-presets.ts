/**
 * The built-in soundings: every one in the menu exists, is air that could be there,
 * and has what its name promises (instability, shear, helicity, rain or snow).
 * The setups with the strongest wind shear also get a storm going with their own bubble.
 */
import "./even-air";
import { calcDiagnostics } from "../src/skewt/creator/creatorPhysics";
import { loadPreset, NAT_HEMI, presetBubbleWidth, PRESET_GROUPS, PRESETS } from "../src/skewt/creator/creatorPresets";
import { toSoundingLevels } from "../src/skewt/creator/soundingBridge";
import type { Diagnostics } from "../src/skewt/creator/types";
import { setToggles } from "../src/sim/AdvancedSettings";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { BUBBLE_RADIUS_FRAC } from "../src/sim/InitFromSounding";

let failed = 0;
function check(ok: boolean, text: string): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
}

const ids = PRESET_GROUPS.flatMap((g) => g.options.map((o) => o.value));
check(new Set(ids).size === ids.length, `${ids.length} presets, each once in the menu`);
const stored = ["0", ...Object.keys(PRESETS)];
check(stored.every((id) => ids.includes(id)) && ids.every((id) => stored.includes(id)), "the menu and the stored soundings are the same set");

const all: Record<string, Diagnostics> = {};
for (const id of ids) {
  const native = NAT_HEMI[id] ?? "N";
  const levels = loadPreset(id, native);
  const wrong: string[] = [];
  for (let n = 0; n < levels.length; n++) {
    const l = levels[n];
    if (![l.p, l.T, l.Td, l.d, l.s].every(Number.isFinite)) wrong.push(`no number at ${l.p}`);
    if (l.Td > l.T + 0.01) wrong.push(`dewpoint above temperature at ${l.p}`);
    if (l.d < 0 || l.d > 360 || l.s < 0 || l.s > 200) wrong.push(`wind at ${l.p}`);
    if (!n) continue;
    const b = levels[n - 1];
    if (l.p >= b.p) wrong.push(`order at ${l.p}`);
    // Above the lowest 50 hPa no layer may cool faster with height than dry air that rises.
    const potential = (x: typeof l) => (x.T + 273.15) * Math.pow(1000 / x.p, 0.2854);
    if (b.p < levels[0].p - 50 && potential(l) < potential(b) - 0.6) wrong.push(`overturning air at ${l.p}`);
  }
  if (levels[levels.length - 1].p > 101) wrong.push("stops too low");
  const d = (all[id] = calcDiagnostics(levels, native));
  const south = calcDiagnostics(loadPreset(id, native === "N" ? "S" : "N"), native === "N" ? "S" : "N");
  if (Math.abs(south.s1 - d.s1) > 1) wrong.push("does not mirror");
  console.log(
    `  ${id.padEnd(16)} SB ${d.P.SB.cape.toFixed(0)} ML ${d.P.ML.cape.toFixed(0)}/${d.P.ML.cin.toFixed(0)} MU ${d.P.MU.cape.toFixed(0)} LCL ${d.lcl.toFixed(0)} SRH1 ${d.s1.toFixed(0)} SRH3 ${d.s3?.toFixed(0)} shear ${d.sh.map((x) => x?.toFixed(0)).join("/")} STP ${d.stp?.toFixed(1)} PW ${d.pw.toFixed(0)} ${d.hz.map((h) => h.label).join(", ")}`,
  );
  check(!wrong.length, `${id} is possible air${wrong.length ? `: ${wrong.join("; ")}` : ""}`);
}

const is = (id: string, ok: (d: Diagnostics) => boolean, text: string) => check(ok(all[id]), `${id}: ${text}`);
const stp = (d: Diagnostics) => d.stp ?? 0;
const deep = (d: Diagnostics) => d.sh[2] ?? 0;
for (const id of ["2", "violent", "moore1999", "tuscaloosa2011", "oklahoma2010", "andover1991", "xenia1974", "topeka1966", "vilonia2014"])
  is(id, (d) => stp(d) > 3 && d.lcl < 1200, "strong tornado setup");
for (const id of ["night", "qlcs", "hattiesburg2013"])
  is(id, (d) => d.P.ML.cape > 200 && d.P.ML.cape < 1600 && d.s1 > 200, "little instability, strong turning");
is("coldcore", (d) => d.P.ML.cape > 200 && d.P.ML.cape < 1200 && d.lcl < 1000, "shallow instability, low cloud base");
for (const id of ["landspout", "waterspout", "wetburst", "dryburst"])
  is(id, (d) => d.P.SB.cape > 300 && deep(d) < 30, "storms with weak shear");
is("waterspout", (d) => d.lcl < 900, "low cloud base");
is("dryburst", (d) => d.lcl > 2500, "high cloud base");
is("lp", (d) => d.lcl > 1500 && d.pw < 28 && deep(d) > 35, "dry supercell");
is("hp", (d) => d.pw > 42 && deep(d) > 35 && (d.s3 ?? 0) > 150, "wet supercell");
is("split", (d) => deep(d) > 35 && Math.abs(d.s1) < 80, "strong shear, little turning");
is("cap", (d) => d.P.ML.cape > 3500 && d.P.ML.cin < -50, "large instability under a cap");
is("training", (d) => d.pw > 50 && d.P.MU.cape > 800, "very moist and unstable");
is("thundersnow", (d) => d.P.MU.cape > 10 && d.P.SB.cape < 5, "unstable only above the ground");
is("fair", (d) => d.P.ML.cape < 100, "no storms");
for (const id of ["lakeeffect", "thundersnow"])
  check(loadPreset(id, "N").every((l) => l.T <= 0), `${id}: below freezing all the way`);
check(loadPreset("sleet", "N").some((l) => l.T > 0) && loadPreset("sleet", "N")[0].T < 0, "sleet: a warm layer over cold ground");

setToggles({ enableRadiation: false });
/** Strongest updraft of the first 12 minutes at the default map height, m/s. */
function updraft(id: string, width: number): number {
  const n = 32;
  const levels = loadPreset(id, "N");
  calcDiagnostics(levels, "N");
  const sim = new FluidSolver(new Grid3D({ nx: n, ny: n, nz: 24, zTop: 12000, xExtent: n * 1000, yExtent: n * 1000 }));
  sim.rebuild(sim.grid, toSoundingLevels(levels), {
    bubbleStrength: 3,
    bubbleRadiusFrac: BUBBLE_RADIUS_FRAC * width,
    synoptic: { marine: false, latitudeDeg: 35, enabled: false, move: false, jetstream: false, fronts: [], centers: [] },
  });
  let peak = 0;
  for (let s = 1; s <= 72; s++) {
    sim.step(10);
    if (s % 6 === 0) for (const w of sim.fields.w) peak = Math.max(peak, w);
  }
  return peak;
}
for (const id of ["2", "violent", "night", "qlcs", "hattiesburg2013", "xenia1974"]) {
  const peak = updraft(id, presetBubbleWidth(id));
  check(peak > 15, `${id}: grows a storm (updraft ${peak.toFixed(0)} m/s)`);
}

console.log(failed ? `${failed} failed` : "OK");
process.exitCode = failed ? 1 : 0;
