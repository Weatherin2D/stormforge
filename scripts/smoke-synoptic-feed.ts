/**
 * A cold front on the west edge has to change the air that enters there, as
 * long as nobody has edited that edge or the synoptic-model feed is on. An
 * edited edge with the feed off keeps its own sounding.
 */
import "./even-air";
import { Grid3D } from "../src/sim/Grid3D";
import { FluidSolver } from "../src/sim/FluidSolver";
import { defaultSounding } from "../src/sim/thermo";
import {
  advanceBoundaries,
  defaultBoundarySoundings,
  edgeFaceWind,
  sampleBoundaryInflow,
  setActiveBoundarySoundings,
} from "../src/sim/boundarySoundings";
import { setActiveSynoptic, type SynopticSetup } from "../src/sim/synoptic";
import { setToggles } from "../src/sim/AdvancedSettings";

const sounding = defaultSounding(8000, 21);
const g = new Grid3D({
  nx: 24,
  ny: 16,
  nz: 16,
  zTop: 8000,
  xExtent: 48000,
  yExtent: 32000,
});

const front: SynopticSetup = {
  marine: false,
  latitudeDeg: 35,
  enabled: true,
  move: false,
  fronts: [
    {
      id: "west-cold",
      kind: "cold",
      enabled: true,
      points: [
        { x: 0.02, y: 0.05 },
        { x: 0.02, y: 0.95 },
      ],
    },
  ],
  centers: [],
};

setToggles({
  enableSynoptic: true,
  enableFronts: true,
  enableProfileNudge: false,
  enableRadiation: false,
});

const s = new FluidSolver(g);
s.rebuild(g, sounding, {
  bubbleStrength: 0,
  synoptic: front,
  boundaries: defaultBoundarySoundings(sounding),
});

const untouched = sampleBoundaryInflow(0, 8, g.nx, g.ny, 1, 8, 0);
const edited = defaultBoundarySoundings(sounding);
edited.west = edited.west.map((l) => ({ ...l, T: l.T + 0.01 }));
s.setBoundarySoundings(edited);
// The edge goes over to its own sounding gradually.
for (let i = 0; i < 60; i++) advanceBoundaries(60);

const plain = sampleBoundaryInflow(0, 8, g.nx, g.ny, 1, 8, 0);
if (!plain) {
  console.error("FAIL: west inflow was not sampled");
  process.exit(2);
}

if (!untouched || !(untouched.theta < plain.theta - 2)) {
  console.error("FAIL: the drawn front did not reach an unedited edge", untouched?.theta, plain.theta);
  process.exit(2);
}

const modelSetup = defaultBoundarySoundings(sounding);
modelSetup.synopticModel = true;
s.setBoundarySoundings(modelSetup);
setActiveSynoptic(front);
setActiveBoundarySoundings(modelSetup, g.lv, sounding);

const model = sampleBoundaryInflow(0, 8, g.nx, g.ny, 1, 8, 0);
const wind = edgeFaceWind("west", 0.5, 1);
if (!model) {
  console.error("FAIL: model inflow was not sampled");
  process.exit(2);
}
if (!(model.theta < plain.theta - 2)) {
  console.error(
    "FAIL: synoptic model did not cool the west sounding",
    model.theta,
    plain.theta,
  );
  process.exit(2);
}
if (Math.abs(wind.u - model.u) > 1e-3) {
  console.error("FAIL: west face wind does not match the model sounding");
  process.exit(2);
}

const mid = g.idx(12, 8, 1);
const before = s.fields.theta[mid];
const t0 = s.time;
for (let i = 0; i < 8; i++) s.step(10);
if (s.time <= t0) {
  console.error("FAIL: model feed stopped the clock");
  process.exit(2);
}
if (Math.abs(s.fields.theta[mid] - before) > 3) {
  console.error("FAIL: model feed reset the interior", s.fields.theta[mid], before);
  process.exit(2);
}

console.log("synoptic feed smoke:", {
  plain: plain.theta.toFixed(2),
  model: model.theta.toFixed(2),
  u: wind.u.toFixed(2),
  time: s.time.toFixed(1),
});
console.log("OK");
