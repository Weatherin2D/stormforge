/**
 * The rain, hail and snow round the viewer must follow the simulation all the way up.
 *
 * The volume the clouds are drawn from has one byte for each, full at 1.5 g/kg of rain. A violent storm holds
 * many times that, and then more drops must fall and less must be seen, with no ceiling. Up to a full byte
 * nothing may differ from what the volume says, and it must rain where the simulation says it does.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { precipLoad } from "../src/sim/precipLoad";
import { LocalWeather, type LocalWx } from "../src/render/fx/localWeather";
import { surplus } from "../src/render/fx/NearFieldFX";
import { murk } from "../src/render/fx/RainVeil";

let bad = 0;
const check = (ok: boolean, what: string): void => {
  if (!ok) bad++;
  console.log(ok ? "ok  " : "FAIL", what);
};

const g = new Grid3D({ nx: 32, ny: 24, nz: 28, zTop: 14000, xExtent: 32000, yExtent: 24000 });
const s = new FluidSolver(g);
s.rebuild(g, defaultSounding(g.zTop, g.nz + 1), {
  bubbleStrength: 0,
  synoptic: { marine: false, latitudeDeg: 35, enabled: false, jetstream: false, fronts: [], centers: [] },
});
const f = s.fields;
const lw = new LocalWeather();
lw.setDomain(g.xExtent, g.yExtent, g.zTop);
const show = { rain: true, hail: true, snow: true };

/** A shaft 5 x 5 cells wide round cell I, J, from the ground up to 8 km, and what a viewer at x, z then meets. */
const I = 9;
const J = 17;
const X = ((I + 0.5) / g.nx - 0.5) * g.xExtent;
const Z = (0.5 - (J + 0.5) / g.ny) * g.yExtent;
function meet(q: Float32Array, grams: number, x = X, z = Z, agl = 2): LocalWx {
  for (const a of [f.qr, f.qh, f.qs, f.qi, f.qg, f.qc]) a.fill(0);
  for (let k = 0; k < 16; k++) {
    for (let j = J - 2; j <= J + 2; j++) for (let i = I - 2; i <= I + 2; i++) q[g.idx(i, j, k)] = grams / 1000;
  }
  const px = new Uint8Array(g.nx * g.ny * g.nz * 4);
  s.packVolumeRGBA(px);
  lw.setPack(px, g.nx, g.nz, g.ny);
  lw.setLoad(precipLoad(g, f));
  return lw.sample(x, z, agl);
}

const AMOUNTS = [0.2, 0.6, 1.2, 2, 4, 8, 16, 32];
const kinds = [
  { name: "rain", q: f.qr, all: (w: LocalWx) => w.rainAll, byte: (w: LocalWx) => w.rr, more: surplus.rain, freeze: 4000 },
  { name: "hail", q: f.qh, all: (w: LocalWx) => w.hailAll, byte: null, more: surplus.hail, freeze: 4000 },
  { name: "snow", q: f.qs, all: (w: LocalWx) => w.snowAll, byte: (w: LocalWx) => w.snow, more: surplus.snow, freeze: -1000 },
];
for (const kind of kinds) {
  lw.freezeM = kind.freeze;
  const met = AMOUNTS.map((a) => meet(kind.q, a));
  const all = met.map(kind.all);
  const hides = met.map((w) => murk(w, 5, 2, show));
  console.log(kind.name.padEnd(5), AMOUNTS.map((a, i) => `${a} g/kg: x${kind.more(all[i]).toFixed(1)}, see ${(3.9 / hides[i]).toFixed(0)} m`).join(" | "));
  const past = AMOUNTS.map((_, i) => i).filter((i) => AMOUNTS[i] >= 2);
  check(past.every((i) => kind.more(all[i]) > kind.more(all[i - 1]) * 1.2), `${kind.name}: twice as much always means clearly more particles`);
  check(past.every((i) => hides[i] > hides[i - 1] * 1.2), `${kind.name}: twice as much always hides clearly more`);
  if (kind.byte) check(met.every((w) => kind.all(w) >= kind.byte!(w) - 1e-6), `${kind.name}: never less than the volume shows`);
}

lw.freezeM = 4000;
const light = meet(f.qr, 0.6);
check(Math.abs(light.rainAll - light.rr) < 1e-6, "ordinary rain is what the volume says");
check(meet(f.qr, 8, -X, Z).rainAll < 0.01 && meet(f.qr, 8, X, -Z).rainAll < 0.01, "dry where the simulation is dry");
const low = meet(f.qr, 8).rainAll;
const high = meet(f.qr, 8, X, Z, 3000).rainAll;
check(high > 2 && low > 2, `just as heavy when flying through it (${low.toFixed(1)} on the ground, ${high.toFixed(1)} at 3 km)`);
meet(f.qr, 8);
lw.setLoad(null);
check(lw.sample(X, Z, 2).rainAll <= 1, "a recording without the amounts still plays");

if (bad) process.exit(2);
console.log("PASS");
