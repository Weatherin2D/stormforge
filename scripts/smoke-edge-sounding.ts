/**
 * Updating an edge sounding must not reset the run.
 * Cold air then has to enter through the west edge only.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import { defaultBoundarySoundings } from "../src/sim/boundarySoundings";
import { setToggles } from "../src/sim/AdvancedSettings";

function cool(levels: ReturnType<typeof defaultSounding>, dT: number) {
  return levels.map((l) => ({ ...l, T: l.T - dT, Td: l.Td - dT }));
}

const sounding = defaultSounding(8000, 21);
const g = new Grid3D({ nx: 24, ny: 16, nz: 16, zTop: 8000, xExtent: 48000, yExtent: 32000 });
const s = new FluidSolver(g);
setToggles({
  enableSynoptic: false,
  enableFronts: false,
  enableProfileNudge: false,
  enableRadiation: false,
});
s.rebuild(g, sounding, {
  bubbleStrength: 0,
  synoptic: {
    marine: false,
    latitudeDeg: 35,
    enabled: false,
    fronts: [],
    centers: [],
  },
});

const mid = g.idx(Math.floor(g.nx / 2), Math.floor(g.ny / 2), 2);
const west = g.idx(0, Math.floor(g.ny / 2), 2);
const beforeMid = s.fields.theta[mid];
const beforeWest = s.fields.theta[west];
const t0 = s.time;

const cold = cool(sounding, 12);
const setup = defaultBoundarySoundings(sounding);
setup.west = cold;
s.setBoundarySoundings(setup);

if (s.time !== t0) {
  console.error("FAIL: edge update moved the clock", s.time, t0);
  process.exit(2);
}
if (Math.abs(s.fields.theta[mid] - beforeMid) > 1e-4) {
  console.error("FAIL: edge update changed the interior", s.fields.theta[mid], beforeMid);
  process.exit(2);
}
if (Math.abs(s.fields.theta[west] - beforeWest) > 1e-4) {
  console.error("FAIL: edge update rewrote the west column immediately");
  process.exit(2);
}

// The new air comes in gradually, not as a wall.
for (let i = 0; i < 3; i++) s.step(20);
if (s.fields.theta[west] < beforeWest - 1) {
  console.error("FAIL: the new air came in all at once", s.fields.theta[west], beforeWest);
  process.exit(2);
}
for (let i = 0; i < 97; i++) s.step(20);

const afterWest = s.fields.theta[west];
const afterMid = s.fields.theta[mid];
if (!(afterWest < beforeWest - 2)) {
  console.error("FAIL: west inflow did not cool", afterWest, beforeWest);
  process.exit(2);
}
if (Math.abs(afterMid - beforeMid) > 0.5 * (beforeWest - afterWest)) {
  console.error("FAIL: the cold air did not come in from the west", afterMid, beforeMid);
  process.exit(2);
}

console.log("edge sounding smoke:", {
  beforeWest: beforeWest.toFixed(2),
  afterWest: afterWest.toFixed(2),
  beforeMid: beforeMid.toFixed(2),
  afterMid: afterMid.toFixed(2),
  time: s.time.toFixed(1),
});
console.log("OK");
