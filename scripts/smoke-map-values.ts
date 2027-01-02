/**
 * Numbers on the 2D maps against values worked out by hand or published, and
 * the painted colours read back the way the map panel does it.
 */
import "./even-air";
import { Palette } from "../src/render/map2d/palette";
import { brightnessTemperature, cloudDepth } from "../src/sim/cloudOptics";
import { FluidSolver } from "../src/sim/FluidSolver";
import { Grid3D } from "../src/sim/Grid3D";
import { columnShear, columnSrh, stormMotion } from "../src/sim/hodograph";
import { plannedField } from "../src/sim/mapPlanned";
import { MAP_PRODUCTS, type MapProductId } from "../src/sim/mapProducts";
import { downdraftCape, liftParcel, mixedParcel, thetaE, wetBulbK } from "../src/sim/parcel";
import { defaultSynoptic, setActiveSynoptic } from "../src/sim/synoptic";
import { qsat, TFromTheta } from "../src/sim/thermo";
import { weismanKlemp } from "./weisman-klemp";

let failed = 0;
function near(name: string, got: number, want: number, off: number): void {
  const ok = Math.abs(got - want) <= off;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got.toFixed(2)}, expected ${want} ± ${off}`);
}

// Bolton (1980) θe and a wet bulb from the psychrometric tables.
near("θe of 20 °C air with 14.7 g/kg at 1000 hPa", thetaE(293.15, 1e5, 0.0147), 335.5, 1);
near("wet bulb of 30 °C air at 40 % humidity", wetBulbK(303.15, 1e5, 0.4 * qsat(303.15, 1e5)) - 273.15, 20.1, 0.4);

// Weisman & Klemp (1982): 14 g/kg gives about 2200 J/kg, more vapour gives more.
const zTop = 18000;
const g = new Grid3D({ nx: 40, ny: 40, nz: 60, zTop, xExtent: 40000, yExtent: 40000 });
const s = new FluidSolver(g);
function column(vapour: number) {
  s.rebuild(g, weismanKlemp(zTop, 14, 60, { ground: 300, vapour }), {
    bubbleStrength: 0,
    // No fronts: these are numbers of one and the same air everywhere.
    synoptic: { ...defaultSynoptic(), enabled: false },
  });
  const f = s.fields;
  const z = Array.from({ length: g.nz }, (_, k) => (k + 0.5) * g.dz);
  const T = z.map((_, k) => TFromTheta(f.theta0[k], f.p0[k]));
  const air = mixedParcel(f.p0, T, f.qv0, g.nz);
  return {
    f,
    lift: liftParcel(z, f.p0, T, f.qv0, g.nz, 0, air.t, air.qv),
    dcape: downdraftCape(z, f.p0, T, f.qv0, g.nz),
  };
}
const wk = column(0.014);
near("Weisman-Klemp CAPE", wk.lift.cape, 2200, 450);
near("Weisman-Klemp cloud base, m", wk.lift.lcl, 1100, 350);
near("Weisman-Klemp equilibrium level, m", wk.lift.el, 11700, 1200);
near("Weisman-Klemp inhibition", wk.lift.cin, 30, 30);
near("Weisman-Klemp downdraft energy", wk.dcape, 900, 500);
const rich = column(0.016).lift.cape;
near("2 g/kg more vapour adds CAPE", rich - wk.lift.cape, 1100, 600);

// A wind that turns clockwise with height: a quarter circle of radius R has
// R²·angle of helicity for a storm at its centre. The lowest level is already
// one twentieth of the way round.
const { f } = column(0.014);
const R = 10;
const zq = 3000;
for (let k = 0; k < g.nz; k++) {
  const a = Math.min(1, ((k + 0.5) * g.dz) / zq) * (Math.PI / 2);
  const u = -R * Math.cos(a);
  const v = R * Math.sin(a);
  f.u0[k] = u;
  f.v0[k] = v;
  f.u.fill(u, k * (g.nx + 1) * g.ny, (k + 1) * (g.nx + 1) * g.ny);
  f.v.fill(v, k * g.nx * (g.ny + 1), (k + 1) * g.nx * (g.ny + 1));
}
near("helicity of a quarter circle", columnSrh(g, f, 20, 20, 0, 3000, { u: 0, v: 0 }), R * R * (Math.PI / 2) * 0.95, 6);
near("shear across it", columnShear(g, f, 20, 20, 0, 6000), R * Math.SQRT2, 0.6);
setActiveSynoptic({ ...defaultSynoptic(), latitudeDeg: 40 });
const north = stormMotion(g, f);
setActiveSynoptic({ ...defaultSynoptic(), latitudeDeg: -34 });
const south = stormMotion(g, f);
setActiveSynoptic({ ...defaultSynoptic(), latitudeDeg: 40 });
// The shear points to the northeast, so the right mover goes southeast of the left mover.
near("right and left movers are 15 m/s apart", Math.hypot(north.u - south.u, north.v - south.v), 15, 0.1);
near("the northern storm turns right", north.u - south.u, 10.6, 1);

// Colours read back as the number that was painted.
const out = new Uint8Array(g.nx * g.ny * 4);
const shown = new Float32Array(g.nx * g.ny);
function read(id: MapProductId, c = 20 + 20 * g.nx): number {
  s.packMapProduct(id, out);
  const meta = MAP_PRODUCTS[id];
  new Palette(meta).decode(out, shown);
  const x = c % g.nx;
  const y = Math.floor(c / g.nx);
  return meta.scale!.min + shown[x + (g.ny - 1 - y) * g.nx] * (meta.scale!.max - meta.scale!.min);
}
near("shear map 0–8 km", read("shear08"), columnShear(g, f, 20, 20, 0, 8000), 0.6);
near("helicity map 0–3 km", read("srh03"), columnSrh(g, f, 20, 20, 0, 3000, north), 15);
near("jet map", read("ulj"), 10, 1);
near("storm-relative wind map", read("srw"), Math.hypot(-R - north.u, -north.v), 0.8);
const T0 = TFromTheta(f.theta[820], f.p0[0]);
near("wet-bulb map", read("wetbulb"), wetBulbK(T0, f.p0[0], f.qv[820]) - 273.15, 1.5);
// This profile holds its vapour up to 1 km while θ rises, so the best parcel starts above the ground.
const zs = Array.from({ length: g.nz }, (_, k) => (k + 0.5) * g.dz);
const Ts = zs.map((_, k) => TFromTheta(f.theta0[k], f.p0[k]));
const from = (k: number) => liftParcel(zs, f.p0, Ts, f.qv0, g.nz, k, Ts[k], f.qv0[k]).cape;
const best = Math.max(...zs.map((z, k) => (z < 3000 ? from(k) : 0)));
near("MUCAPE above SBCAPE", read("mucape") - read("cape"), best - from(0), 60);
if (!(read("scp") > 0 && read("ehi") > 0)) {
  failed++;
  console.log("FAIL a veering wind with CAPE must favour supercells");
}

// Cloud: 200 g/m² of droplets is opaque and hides the ground from every satellite.
near("infrared of clear air is the ground", brightnessTemperature(g, f)[0], (f.t2m ? f.t2m[0] : TFromTheta(f.theta[0], f.p0[0])) - 273.15, 0.1);
const k5 = Math.round(5000 / g.dz);
const cell = 20 + g.nx * (20 + g.ny * k5);
f.qc[cell] = 0.2 / (f.rho0[k5] * g.dz);
near("optical depth of 200 g/m² of droplets", cloudDepth(g, f).depth[820], 30, 0.1);
near("infrared of that cloud", brightnessTemperature(g, f)[820], TFromTheta(f.theta[cell], f.p0[k5]) - 273.15, 0.5);
near("cloud fraction over it", read("cfr"), 100, 1);
near("cloud-top height", read("ctop"), (k5 + 1) * g.dz, 200);
near("sunlight under it, overhead sun", plannedField("solarinc", g, f, { sunFrac: 1 })[820], 1098 * Math.exp(-0.057) * (13 / 43), 3);
near("longwave from the clear ground", plannedField("olr", g, f)[0], 285, 25);

// Rain, runoff, thunder and an outflow, each with a known answer.
f.qr[820] = 0.001 / f.rho0[0];
near("typical drop at 1 g/m³ of rain, mm", plannedField("dropSize", g, f)[820], 1.64, 0.05);
f.rainAccum[820] = 100;
near("runoff of 100 mm of rain", plannedField("runoff", g, f)[820], 50.5, 0.5);
const flash = new Float32Array(g.nx * g.ny);
flash[820] = 1;
near("thunder from 10 km away, s", plannedField("thundel", g, f, { flash })[830], 10000 / 340, 0.1);
near("thunder diagonal, s", plannedField("thundel", g, f, { flash })[820 + 7 + 5 * g.nx], (Math.hypot(7, 5) * 1000) / 340, 0.1);
const deep = Math.round(900 / g.dz);
for (let k = 0; k < deep; k++) f.theta[820 + k * g.nx * g.ny] = f.theta0[k] - 6;
near("speed of a 900 m deep, 6 K cold pool", plannedField("outflow", g, f)[820], Math.sqrt((2 * 9.81 * 6 * 900) / 300), 0.5);


if (failed) {
  console.error(`${failed} map values are off`);
  process.exitCode = 1;
} else console.log("map values pass");
