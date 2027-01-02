/**
 * Winds must not all rotate together when the simulation starts.
 *
 * A drawn low gives the wind a different direction in every part of the
 * domain. Coriolis has to act on the departure from that balanced flow: if it
 * rotates the full wind, every direction turns clockwise by f·t and the drawn
 * pattern is lost (about 40° after two hours at 40°N).
 *
 * The test applies only the Coriolis step, so lateral inflow, friction and
 * the other forces in the full solver cannot hide it. It also checks that a
 * real perturbation still undergoes inertial rotation.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import type { SynopticSetup } from "../src/sim/synoptic";
import { resetAdvanced } from "../src/sim/AdvancedSettings";
import { applyCoriolis, coriolisF } from "../src/sim/turbulence";

resetAdvanced();

const setup: SynopticSetup = {
  marine: false,
  latitudeDeg: 40,
  enabled: true,
  jetstream: false,
  move: false,
  fronts: [],
  centers: [
    { id: "low1", kind: "low", enabled: true, x: 0.5, y: 0.5, hPa: 10 },
  ],
};

const n = 16;
const g = new Grid3D({
  nx: n,
  ny: n,
  nz: 16,
  zTop: 12000,
  xExtent: 320000,
  yExtent: 320000,
});
const s = new FluidSolver(g);
s.hydrostatic = "on";
s.rebuild(g, defaultSounding(12000, 25), { bubbleStrength: 0, synoptic: setup });
const f = s.fields;

function dirs(k: number): number[] {
  const out: number[] = [];
  for (let j = 2; j < n - 2; j += 2) {
    for (let i = 2; i < n - 2; i += 2) {
      out.push(Math.atan2(g.vCenter(f.v, i, j, k), g.uCenter(f.u, i, j, k)));
    }
  }
  return out;
}

function meanTurnDeg(a: number[], b: number[]): number {
  let sum = 0;
  for (let q = 0; q < a.length; q++) {
    let d = b[q] - a[q];
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    sum += (d * 180) / Math.PI;
  }
  return sum / a.length;
}

function spread(a: number[]): number {
  // Circular spread of the directions: 0 when every wind points one way.
  let c = 0;
  let sn = 0;
  for (const d of a) {
    c += Math.cos(d);
    sn += Math.sin(d);
  }
  return 1 - Math.hypot(c, sn) / a.length;
}

const k = 1;
const before = dirs(k);
const spreadBefore = spread(before);
const hours = 2;
const dt = 60;
for (let t = 0; t < (hours * 3600) / dt; t++) {
  applyCoriolis(g, f, dt, 40);
}
const after = dirs(k);
const turn = meanTurnDeg(before, after);
const expectedFull =
  ((coriolisF(40) * hours * 3600) * 180) / Math.PI; // what full rotation does
console.log(
  `balanced wind turned ${turn.toFixed(2)}° in ${hours} h ` +
    `(full-wind rotation would be ${expectedFull.toFixed(0)}°)`,
);
console.log(
  `direction spread ${spreadBefore.toFixed(3)} -> ${spread(after).toFixed(3)}`,
);

// A real perturbation must still rotate (inertial oscillation).
const kk = 4;
const probeI = 8;
const probeJ = 8;
const uid = g.uIdx(probeI, probeJ, kk);
const vid = g.vIdx(probeI, probeJ, kk);
const u0 = f.u[uid] - f.uBal![uid];
const v0 = f.v[vid] - f.vBal![vid];
f.u[uid] += 5;
f.v[vid] += 0;
for (let t = 0; t < 600; t++) applyCoriolis(g, f, dt, 40);
const du = f.u[uid] - f.uBal![uid];
const dv = f.v[vid] - f.vBal![vid];
console.log(`perturbation u'/v' ${u0 + 5}/${v0} -> ${du.toFixed(2)}/${dv.toFixed(2)}`);

let fail = false;
if (Math.abs(turn) > 1) {
  console.error("FAIL: balanced winds rotated under Coriolis", turn);
  fail = true;
}
if (Math.abs(spread(after) - spreadBefore) > 0.02) {
  console.error("FAIL: wind directions collapsed toward one direction");
  fail = true;
}
if (!(Math.abs(du - (u0 + 5)) > 0.5)) {
  console.error("FAIL: perturbation no longer feels Coriolis");
  fail = true;
}
// Moving air turns right in the northern hemisphere and left in the southern.
for (const lat of [40, -40]) {
  f.u.set(f.uBal!);
  f.v.set(f.vBal!);
  for (let i = 0; i < f.u.length; i++) f.u[i] += 5;
  for (let t = 0; t < 60; t++) applyCoriolis(g, f, dt, lat);
  const north = f.v[vid] - f.vBal![vid];
  console.log(`eastward push at ${lat}: northward part ${north.toFixed(2)} m/s after 1 h`);
  if (!(lat > 0 ? north < -1 : north > 1)) {
    console.error("FAIL: Coriolis turns the wind the wrong way for this hemisphere");
    fail = true;
  }
  // The drawn pattern's latitude wins, so switch it for the southern pass.
  s.rebuild(g, defaultSounding(12000, 25), {
    bubbleStrength: 0, synoptic: { ...setup, latitudeDeg: -40 },
  });
}
if (fail) process.exit(1);
console.log("OK");
