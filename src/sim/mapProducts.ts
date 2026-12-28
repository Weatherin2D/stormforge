import { Grid3D } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { hailMaxDiameter } from "./coldMicrophysics";
import { largestHail } from "./hailSize";
import { lowLevelRotation, updraftHelicity } from "./tornado";
import { integrateCapeCin } from "./cape";
import {
  DERIVED_LEGENDS,
  packDerivedProduct,
  type DerivedProductId,
} from "./mapDerived";
import {
  isPlannedProduct,
  packPlannedProduct,
  PLANNED_LEGENDS,
  PLANNED_PRODUCT_META,
  type PlannedProductId,
} from "./mapPlanned";
import { surfacePressureBiasHpa } from "./synoptic";
import {
  columnBaseK,
  isSurfaceProduct,
  packSurfaceProduct,
} from "./surface";
import {
  CP,
  LV,
  TFromTheta,
  dewpointFromE,
  qsat,
  spdDirFromUv,
} from "./thermo";

export type MapProductId =
  | "refl"
  | "doppler"
  | "cape"
  | "cin"
  | "tsfc"
  | "td"
  | "wspd"
  | "psfc"
  | "ltg"
  | "vis"
  | "ir"
  // ── Thermodynamics ────────────────────────────────────────────────────────
  | "rh"
  | "thetae"
  | "lcl"
  | "lfc"
  | "el"
  | "frz"
  | "cape03"
  | "pwat"
  | "t925"
  | "t700"
  | "t500"
  | "t850"
  | "td925"
  | "td700"
  | "td500"
  | "td850"
  | "w850"
  // ── Wind and dynamics ─────────────────────────────────────────────────────
  | "wdir"
  | "wmax"
  | "w3k"
  | "shear01"
  | "shear03"
  | "shear06"
  | "conv"
  | "div"
  | "vort"
  | "mconv"
  | "uh25"
  | "rotlow"
  // ── Clouds ────────────────────────────────────────────────────────────────
  | "ctop"
  | "cbase"
  | "cfr"
  | "clwc"
  | "lwp"
  // ── Radar and precipitation ───────────────────────────────────────────────
  | "refl1k"
  | "echotop"
  | "vil"
  | "precip"
  | "paccum"
  | "snowaccum"
  | "hailaccum"
  | "preciptype"
  // ── Cold species ──────────────────────────────────────────────────────────
  | "graupel"
  | "snowice"
  | "hailsize"
  // ── Synoptic ──────────────────────────────────────────────────────────────
  | "mslp"
  // ── Derived instability and parcel diagnostics ────────────────────────────
  | "mlcape"
  | "mucape"
  | "li"
  | "showalter"
  | "kindex"
  | "totaltotals"
  | "lapse700500"
  | "lapse03"
  | "wbz"
  | "convtemp"
  | "dcape"
  | "capeshear"
  | "scp"
  | "stp"
  | "ehi"
  | "ship"
  | "mburst"
  // ── Derived moisture and surface thermodynamics ───────────────────────────
  | "dptdep"
  | "qsfc"
  | "mixratio"
  | "mflux"
  | "dryint"
  | "blrh"
  | "wetbulb"
  | "evappot"
  // ── Derived cloud structure ───────────────────────────────────────────────
  | "cice"
  | "iwp"
  | "cttemp"
  | "cdepth"
  | "overshoot"
  | "ctdiv"
  | "downdraft"
  // ── Derived wind and dynamics ─────────────────────────────────────────────
  | "w925"
  | "w700"
  | "w500"
  | "w300"
  | "w200"
  | "omega"
  | "shear08"
  | "srh01"
  | "srh03"
  | "srw"
  | "brn"
  | "llj"
  | "ulj"
  | "ucomp"
  | "vcomp"
  // ── Derived precipitation and synoptic fields ─────────────────────────────
  | "virga"
  | "vildensity"
  | "hydrometeor"
  | "rainrate"
  | "snowrate"
  | "z500"
  | "thickness"
  | "tropopause"
  | "vortadv"
  | "coldpool"
  | "pgrad"
  | "tgrad"
  | "tdgrad"
  | "elev"
  | "slope"
  | "aspect"
  | "orog"
  | "sst"
  | "coast"
  | "wkind"
  | "soilm"
  | "vegc"
  | "albedo"
  | "rough"
  // ── Newly promoted planned views ──────────────────────────────────────────
  | PlannedProductId;

export interface MapScale {
  min: number;
  max: number;
  values: number[];
}

export interface MapProductMeta {
  id: MapProductId;
  title: string;
  units: string;
  /** CSS linear-gradient for legend bar */
  legendCss: string;
  ticks: string[];
  /** When set, tick labels sit at (value − min) / (max − min). */
  scale?: MapScale;
}

type RgbaStop = [number, number, number, number];

/** Map panel background. No-echo and low CAPE use this so they stay solid. */
const MAP_BG: RgbaStop = [0, 10, 16, 28];

function hex2(n: number): string {
  return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0");
}

/** Legend position is (value − min) / (max − min), same span as the pixels. */
function legendFromStops(stops: RgbaStop[], min: number, max: number): string {
  const span = Math.max(1e-6, max - min);
  const parts = stops.map(([v, r, g, b]) => {
    const p = Math.min(100, Math.max(0, ((v - min) / span) * 100));
    return `#${hex2(r)}${hex2(g)}${hex2(b)} ${p.toFixed(1)}%`;
  });
  return `linear-gradient(90deg,${parts.join(",")})`;
}

/**
 * RadarScope standard reflectivity (WxTools / GRLevelX Color table), 5–80 dBZ.
 */
const REFL_STOPS: RgbaStop[] = [
  [5, 29, 37, 60],
  [17.5, 89, 155, 171],
  [22.5, 33, 186, 72],
  [32.5, 5, 101, 1],
  [37.5, 251, 252, 0],
  [42.5, 253, 149, 2],
  [50, 253, 38, 0],
  [60, 193, 148, 179],
  [70, 165, 2, 215],
  [75, 135, 255, 253],
  [80, 173, 99, 64],
];

/**
 * Pivotal-style radial velocity: cool inbound, warm outbound, grey near zero.
 */
const VEL_STOPS: RgbaStop[] = [
  [-40, 20, 140, 90],
  [-30, 40, 190, 130],
  [-20, 90, 220, 180],
  [-10, 150, 230, 210],
  [-3, 120, 130, 130],
  [0, 150, 150, 150],
  [3, 160, 120, 120],
  [10, 220, 90, 80],
  [20, 220, 40, 50],
  [30, 183, 3, 39],
  [40, 250, 176, 92],
];

/** Pivotal Weather 2 m temperature, −30°C to 45°C. */
const TEMP_STOPS: RgbaStop[] = [
  [-30, 116, 169, 176],
  [-20, 163, 190, 216],
  [-10, 151, 149, 196],
  [-2, 139, 97, 187],
  [5, 35, 85, 166],
  [10, 56, 92, 89],
  [14, 122, 150, 124],
  [18, 169, 175, 126],
  [22, 248, 238, 162],
  [26, 201, 163, 111],
  [30, 146, 103, 71],
  [34, 131, 50, 34],
  [38, 89, 11, 11],
  [45, 142, 92, 82],
];

/** Pivotal Weather dewpoint: brown dry → cream → green → teal → purple. */
const DEW_STOPS: RgbaStop[] = [
  [-10, 113, 85, 62],
  [-4, 85, 69, 54],
  [2, 103, 94, 77],
  [8, 150, 143, 123],
  [12, 197, 193, 169],
  [16, 200, 234, 200],
  [18, 140, 212, 140],
  [20, 95, 196, 95],
  [22, 35, 142, 35],
  [24, 62, 110, 116],
  [26, 96, 94, 148],
  [28, 125, 75, 117],
];

/** Pivotal Weather CAPE. Dark floor below ~100 J/kg. */
const CAPE_STOPS: RgbaStop[] = [
  [100, 105, 105, 105],
  [250, 67, 96, 117],
  [500, 117, 148, 162],
  [1000, 167, 200, 206],
  [1500, 232, 209, 134],
  [2000, 229, 160, 68],
  [2500, 226, 123, 18],
  [3000, 220, 65, 16],
  [3500, 184, 40, 44],
  [4000, 148, 15, 73],
  [4500, 115, 8, 138],
  [5000, 195, 121, 210],
];
const CAPE_LEGEND: RgbaStop[] = [
  [0, 10, 16, 28],
  [100, 10, 16, 28],
  ...CAPE_STOPS,
];

/** Pivotal Weather simulated IR (cold tops enhanced). */
const IR_STOPS: RgbaStop[] = [
  [-90, 233, 245, 245],
  [-80, 192, 208, 233],
  [-70, 128, 165, 210],
  [-60, 43, 108, 179],
  [-50, 44, 64, 150],
  [-40, 118, 43, 165],
  [-30, 124, 29, 94],
  [-20, 250, 48, 36],
  [-10, 171, 84, 20],
  [0, 255, 176, 25],
  [10, 239, 203, 1],
  [20, 112, 125, 123],
  [40, 167, 190, 188],
];

/** Pivotal Weather relative humidity: dry brown → saturated green. */
const RH_STOPS: RgbaStop[] = [
  [0, 100, 74, 55],
  [15, 77, 69, 58],
  [30, 138, 128, 116],
  [45, 188, 177, 163],
  [55, 196, 212, 189],
  [65, 146, 170, 148],
  [75, 114, 155, 130],
  [85, 69, 123, 97],
  [95, 24, 91, 65],
  [100, 0, 74, 47],
];

/** Pivotal Weather theta-e (same family as dewpoint / moisture). */
const THETAE_STOPS: RgbaStop[] = [
  [300, 136, 100, 72],
  [310, 105, 83, 63],
  [318, 149, 142, 122],
  [326, 203, 199, 175],
  [334, 230, 228, 202],
  [342, 200, 234, 200],
  [350, 140, 212, 140],
  [358, 48, 174, 48],
  [366, 45, 84, 87],
  [374, 83, 78, 136],
  [380, 120, 69, 115],
];

/** Pivotal Weather LCL height, 0–4000 m (CAPE-family ramp). */
const LCL_STOPS: RgbaStop[] = [
  [0, 150, 150, 150],
  [400, 67, 96, 117],
  [800, 142, 174, 184],
  [1200, 232, 209, 134],
  [1600, 229, 160, 68],
  [2000, 226, 123, 18],
  [2500, 220, 65, 16],
  [3000, 184, 40, 44],
  [3500, 115, 8, 138],
  [4000, 195, 121, 210],
];

/** Pivotal Weather precipitable water, 0–70 mm. */
const PWAT_STOPS: RgbaStop[] = [
  [0, 115, 107, 82],
  [8, 194, 190, 166],
  [15, 165, 212, 165],
  [22, 106, 162, 106],
  [30, 8, 78, 8],
  [38, 88, 150, 160],
  [45, 45, 84, 87],
  [52, 89, 87, 136],
  [58, 70, 62, 124],
  [64, 125, 76, 117],
  [70, 233, 213, 192],
];

/** Pivotal Weather bulk shear / wind speed, 0–40 m/s (~0–80 kt). */
const SHEAR_STOPS: RgbaStop[] = [
  [0, 177, 223, 252],
  [5, 146, 210, 251],
  [10, 126, 171, 237],
  [15, 143, 108, 210],
  [20, 221, 132, 211],
  [24, 188, 69, 178],
  [28, 183, 3, 39],
  [32, 220, 40, 60],
  [36, 246, 176, 92],
  [40, 250, 240, 100],
];

/** Column-max updraft — Pivotal shear-family ramp, 0–40 m/s. */
const WMAX_STOPS: RgbaStop[] = [
  [0, 177, 223, 252],
  [4, 126, 171, 237],
  [8, 143, 108, 210],
  [14, 221, 132, 211],
  [20, 183, 3, 39],
  [28, 246, 176, 92],
  [40, 250, 240, 100],
];

/** Cloud-top / echo-top height — Pivotal CAPE-family, 0–15 km. */
const TOP_STOPS: RgbaStop[] = [
  [0, 150, 150, 150],
  [2000, 67, 96, 117],
  [4000, 167, 200, 206],
  [6000, 232, 209, 134],
  [8000, 226, 123, 18],
  [10000, 220, 65, 16],
  [12000, 148, 15, 73],
  [15000, 195, 121, 210],
];

/** Pivotal Weather cloud cover, 0–100 %. */
const CFR_STOPS: RgbaStop[] = [
  [0, 243, 243, 241],
  [20, 219, 218, 214],
  [35, 183, 182, 181],
  [50, 142, 141, 146],
  [65, 89, 97, 111],
  [80, 43, 66, 93],
  [90, 14, 73, 131],
  [100, 49, 140, 206],
];

/** Cloud liquid water — Pivotal precip-family. */
const CLWC_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [0.3, 106, 162, 106],
  [0.8, 232, 209, 134],
  [1.5, 226, 123, 18],
  [2.5, 220, 65, 16],
  [4, 148, 15, 73],
  [6, 195, 121, 210],
];

/** Liquid water path — Pivotal precip-family. */
const LWP_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [60, 106, 162, 106],
  [180, 232, 209, 134],
  [380, 226, 123, 18],
  [650, 220, 65, 16],
  [900, 148, 15, 73],
  [1200, 233, 213, 192],
];

/** Pivotal-style VIL (kg/m²). */
const VIL_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [5, 106, 162, 106],
  [10, 232, 209, 134],
  [20, 226, 123, 18],
  [35, 220, 65, 16],
  [50, 148, 15, 73],
  [65, 195, 121, 210],
  [80, 233, 213, 192],
];

/** Pivotal Weather QPF / precip rate family. */
const PRECIP_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [0.5, 165, 212, 165],
  [2, 106, 162, 106],
  [6, 232, 209, 134],
  [12, 226, 123, 18],
  [25, 220, 65, 16],
  [40, 148, 15, 73],
  [60, 195, 121, 210],
];

/** Storm-total accumulation — Pivotal QPF family. */
const ACCUM_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [2, 165, 212, 165],
  [8, 106, 162, 106],
  [20, 232, 209, 134],
  [40, 226, 123, 18],
  [65, 220, 65, 16],
  [100, 148, 15, 73],
];

/** Snow depth — pale blue into white, centimetres of fresh snow. */
const SNOW_DEPTH_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [1, 70, 96, 128],
  [4, 132, 164, 190],
  [10, 186, 208, 222],
  [20, 224, 234, 240],
  [40, 248, 250, 252],
];

/** Hail on the ground — cool gray into bright white, mm liquid equivalent. */
const HAIL_ACCUM_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [0.5, 88, 104, 132],
  [2, 150, 162, 178],
  [6, 196, 198, 204],
  [15, 228, 226, 220],
  [40, 255, 250, 240],
];

/** Graupel mixing ratio — Pivotal precip-family. */
const GRAUPEL_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [0.1, 106, 162, 106],
  [0.4, 232, 209, 134],
  [0.9, 226, 123, 18],
  [1.5, 220, 65, 16],
  [2.2, 148, 15, 73],
  [3, 195, 121, 210],
];

/** Snow + cloud ice — cool Pivotal moisture ramp. */
const SNOW_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [0.2, 167, 200, 206],
  [0.8, 128, 165, 210],
  [1.8, 96, 94, 148],
  [3.2, 195, 121, 210],
  [6, 233, 245, 245],
];

/** Hail diameter — Pivotal severe ramp. */
const HAIL_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [5, 167, 200, 206],
  [12, 232, 209, 134],
  [25, 226, 123, 18],
  [40, 220, 65, 16],
  [60, 148, 15, 73],
  [80, 195, 121, 210],
  [120, 233, 245, 245],
];

/** Pivotal Weather MSLP, 980–1040 hPa. */
const MSLP_STOPS: RgbaStop[] = [
  [980, 44, 64, 150],
  [990, 43, 108, 179],
  [1000, 128, 165, 210],
  [1010, 233, 245, 245],
  [1016, 248, 238, 162],
  [1024, 226, 123, 18],
  [1032, 220, 65, 16],
  [1040, 148, 15, 73],
];

/** Updraft helicity — Pivotal CAPE-family, 0–300 m²/s². */
const UH_STOPS: RgbaStop[] = [
  [0, 22, 32, 48],
  [25, 67, 96, 117],
  [75, 167, 200, 206],
  [125, 232, 209, 134],
  [175, 226, 123, 18],
  [225, 220, 65, 16],
  [275, 148, 15, 73],
  [300, 195, 121, 210],
];

/** Meteorological wind direction, circular 0–360°. */
const WDIR_STOPS: RgbaStop[] = [
  [0, 220, 65, 16],
  [45, 226, 123, 18],
  [90, 232, 209, 134],
  [135, 106, 162, 106],
  [180, 67, 96, 117],
  [225, 143, 108, 210],
  [270, 221, 132, 211],
  [315, 183, 3, 39],
  [360, 220, 65, 16],
];

/** Same ramp as `divergingToRgba`, so the legend shows the colours on the map. */
function divergingLegend(limit: number): string {
  return legendFromStops(
    [
      [-limit, 32, 64, 255],
      [0, 240, 240, 240],
      [limit, 255, 32, 32],
    ],
    -limit,
    limit,
  );
}

/**
 * Legends for the surface and terrain maps. These repeat the ramps in
 * `surface.ts`; scripts/smoke-map-legends.ts fails if the two drift apart.
 */
const SURFACE_LEGENDS = {
  elev: legendFromStops([[0, 48, 92, 48], [800, 140, 150, 90], [1800, 170, 140, 90], [3000, 210, 200, 190], [4500, 245, 245, 245]], 0, 4500),
  slope: legendFromStops([[0, 24, 32, 28], [5, 90, 140, 70], [15, 220, 170, 60], [30, 180, 50, 40]], 0, 30),
  aspect: legendFromStops([[0, 220, 65, 16], [90, 232, 209, 134], [180, 67, 96, 117], [270, 143, 108, 210], [360, 220, 65, 16]], 0, 360),
  orog: legendFromStops([[-5, 43, 108, 179], [0, 238, 238, 238], [5, 220, 65, 16]], -5, 5),
  sst: legendFromStops([[-5, 43, 108, 179], [5, 167, 200, 206], [15, 232, 209, 134], [25, 226, 123, 18], [35, 180, 40, 30]], -5, 35),
  coast: legendFromStops([[-12, 43, 108, 179], [0, 238, 238, 238], [12, 220, 65, 16]], -12, 12),
  wkind: legendFromStops([[0, 120, 100, 70], [1, 140, 200, 214], [2, 18, 72, 120]], 0, 2),
  soilm: legendFromStops([[0, 150, 100, 52], [0.5, 90, 110, 130], [1, 30, 80, 170]], 0, 1),
  vegc: legendFromStops([[0, 150, 130, 80], [0.5, 80, 130, 60], [1, 20, 90, 36]], 0, 1),
  albedo: legendFromStops([[0, 20, 30, 40], [0.15, 90, 110, 80], [0.35, 220, 210, 180]], 0, 0.35),
  rough: legendFromStops([[0, 40, 80, 110], [0.2, 140, 140, 90], [1, 40, 90, 30]], 0, 1),
};

/** Compact metadata builder for the derived-scalar products. */
function pm(
  id: MapProductId,
  title: string,
  units: string,
  legendCss: string,
  min: number,
  max: number,
  values: number[],
  ticks: string[],
): MapProductMeta {
  return {
    id,
    title,
    units,
    legendCss,
    ticks,
    scale: { min, max, values },
  };
}

export const MAP_PRODUCTS: Record<MapProductId, MapProductMeta> = {
  refl: {
    id: "refl",
    title: "Column-max reflectivity",
    units: "dBZ",
    legendCss: legendFromStops(REFL_STOPS, 5, 80),
    ticks: ["5", "20", "35", "50", "65", "80"],
    scale: { min: 5, max: 80, values: [5, 20, 35, 50, 65, 80] },
  },
  doppler: {
    id: "doppler",
    title: "Radial velocity (center radar)",
    units: "m/s",
    legendCss: legendFromStops(VEL_STOPS, -40, 40),
    ticks: ["−40", "−20", "0", "+20", "+40"],
    scale: { min: -40, max: 40, values: [-40, -20, 0, 20, 40] },
  },
  cape: {
    id: "cape",
    title: "Surface-based CAPE",
    units: "J/kg",
    legendCss: legendFromStops(CAPE_LEGEND, 0, 5000),
    ticks: ["0", "1000", "2500", "5000"],
    scale: { min: 0, max: 5000, values: [0, 1000, 2500, 5000] },
  },
  cin: {
    id: "cin",
    title: "Surface-based CIN",
    units: "J/kg",
    legendCss: legendFromStops(
      [
        [0, 10, 16, 28],
        [10, 10, 16, 28],
        [10, 105, 105, 105],
        [50, 67, 96, 117],
        [100, 167, 200, 206],
        [200, 232, 209, 134],
        [300, 220, 65, 16],
        [400, 115, 8, 138],
      ],
      0,
      400,
    ),
    ticks: ["0", "50", "150", "300", "400"],
    scale: { min: 0, max: 400, values: [0, 50, 150, 300, 400] },
  },
  tsfc: {
    id: "tsfc",
    title: "Surface temperature",
    units: "°C",
    legendCss: legendFromStops(TEMP_STOPS, -30, 45),
    ticks: ["-30", "-15", "0", "15", "30", "45"],
    scale: { min: -30, max: 45, values: [-30, -15, 0, 15, 30, 45] },
  },
  td: {
    id: "td",
    title: "Surface dewpoint",
    units: "°C",
    legendCss: legendFromStops(DEW_STOPS, -10, 28),
    ticks: ["-10", "0", "10", "20", "28"],
    scale: { min: -10, max: 28, values: [-10, 0, 10, 20, 28] },
  },
  wspd: {
    id: "wspd",
    title: "Surface wind speed",
    units: "m/s",
    legendCss: legendFromStops(SHEAR_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  psfc: {
    id: "psfc",
    title: "Surface pressure anomaly",
    units: "hPa",
    legendCss: divergingLegend(12),
    ticks: ["−12", "0", "+12"],
    scale: { min: -12, max: 12, values: [-12, 0, 12] },
  },
  ltg: {
    id: "ltg",
    title: "Lightning hotspots",
    units: "/min",
    legendCss: legendFromStops(
      [
        [0, 10, 16, 28],
        [0.4, 10, 16, 28],
        [0.4, 226, 123, 18],
        [5, 220, 65, 16],
        [15, 148, 15, 73],
        [30, 233, 213, 192],
      ],
      0,
      30,
    ),
    ticks: ["0", "5", "15", "30"],
    scale: { min: 0, max: 30, values: [0, 5, 15, 30] },
  },
  vis: {
    id: "vis",
    title: "Visible satellite",
    units: "albedo",
    legendCss: "linear-gradient(90deg,#121216 0%,#fbfbff 98.3%,#ffffff 100%)",
    ticks: ["clear", "thin", "thick"],
    scale: { min: 0, max: 1, values: [0, 0.5, 1] },
  },
  ir: {
    id: "ir",
    title: "Infrared satellite",
    units: "°C",
    legendCss: legendFromStops(IR_STOPS, -90, 40),
    ticks: ["40", "0", "-40", "-70", "-90"],
    scale: { min: -90, max: 40, values: [40, 0, -40, -70, -90] },
  },
  rh: {
    id: "rh",
    title: "Surface relative humidity",
    units: "%",
    legendCss: legendFromStops(RH_STOPS, 0, 100),
    ticks: ["0", "25", "50", "75", "100"],
    scale: { min: 0, max: 100, values: [0, 25, 50, 75, 100] },
  },
  thetae: {
    id: "thetae",
    title: "Surface equivalent potential temperature",
    units: "K",
    legendCss: legendFromStops(THETAE_STOPS, 300, 380),
    ticks: ["300", "320", "340", "360", "380"],
    scale: { min: 300, max: 380, values: [300, 320, 340, 360, 380] },
  },
  lcl: {
    id: "lcl",
    title: "Lifting condensation level (surface parcel)",
    units: "m",
    legendCss: legendFromStops(LCL_STOPS, 0, 4000),
    ticks: ["0", "1000", "2000", "3000", "4000"],
    scale: { min: 0, max: 4000, values: [0, 1000, 2000, 3000, 4000] },
  },
  lfc: {
    id: "lfc",
    title: "Level of free convection",
    units: "m",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "3k", "6k", "9k", "12k", "15k"],
    scale: { min: 0, max: 15000, values: [0, 3000, 6000, 9000, 12000, 15000] },
  },
  el: {
    id: "el",
    title: "Equilibrium level",
    units: "m",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "3k", "6k", "9k", "12k", "15k"],
    scale: { min: 0, max: 15000, values: [0, 3000, 6000, 9000, 12000, 15000] },
  },
  frz: {
    id: "frz",
    title: "Freezing-level height",
    units: "m",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "3k", "6k", "9k", "12k", "15k"],
    scale: { min: 0, max: 15000, values: [0, 3000, 6000, 9000, 12000, 15000] },
  },
  cape03: {
    id: "cape03",
    title: "0–3 km CAPE",
    units: "J/kg",
    legendCss: legendFromStops(CAPE_LEGEND, 0, 5000),
    ticks: ["0", "1000", "2500", "5000"],
    scale: { min: 0, max: 5000, values: [0, 1000, 2500, 5000] },
  },
  pwat: {
    id: "pwat",
    title: "Precipitable water",
    units: "mm",
    legendCss: legendFromStops(PWAT_STOPS, 0, 70),
    ticks: ["0", "15", "30", "45", "60", "70"],
    scale: { min: 0, max: 70, values: [0, 15, 30, 45, 60, 70] },
  },
  t850: {
    id: "t850",
    title: "850 hPa temperature",
    units: "°C",
    legendCss: legendFromStops(TEMP_STOPS, -30, 45),
    ticks: ["-30", "-15", "0", "15", "30", "45"],
    scale: { min: -30, max: 45, values: [-30, -15, 0, 15, 30, 45] },
  },
  td850: {
    id: "td850",
    title: "850 hPa dewpoint",
    units: "°C",
    legendCss: legendFromStops(DEW_STOPS, -10, 28),
    ticks: ["-10", "0", "10", "20", "28"],
    scale: { min: -10, max: 28, values: [-10, 0, 10, 20, 28] },
  },
  w850: {
    id: "w850",
    title: "850 hPa wind speed",
    units: "m/s",
    legendCss: legendFromStops(SHEAR_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  wdir: {
    id: "wdir",
    title: "Surface wind direction (from)",
    units: "°",
    legendCss: legendFromStops(WDIR_STOPS, 0, 360),
    ticks: ["N", "E", "S", "W", "N"],
    scale: { min: 0, max: 360, values: [0, 90, 180, 270, 360] },
  },
  wmax: {
    id: "wmax",
    title: "Column-max updraft",
    units: "m/s",
    legendCss: legendFromStops(WMAX_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  w3k: {
    id: "w3k",
    title: "3 km vertical velocity",
    units: "m/s",
    legendCss: divergingLegend(15),
    ticks: ["−15", "−5", "0", "+5", "+15"],
    scale: { min: -15, max: 15, values: [-15, -5, 0, 5, 15] },
  },
  shear06: {
    id: "shear06",
    title: "0–6 km bulk shear",
    units: "m/s",
    legendCss: legendFromStops(SHEAR_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  conv: {
    id: "conv",
    title: "Surface wind convergence",
    units: "10⁻⁴ s⁻¹",
    legendCss: divergingLegend(20),
    ticks: ["−20", "0", "+20"],
    scale: { min: -20, max: 20, values: [-20, 0, 20] },
  },
  vort: {
    id: "vort",
    title: "Surface relative vorticity",
    units: "10⁻⁴ s⁻¹",
    legendCss: divergingLegend(20),
    ticks: ["−20", "0", "+20"],
    scale: { min: -20, max: 20, values: [-20, 0, 20] },
  },
  mconv: {
    id: "mconv",
    title: "Surface moisture convergence",
    units: "10⁻⁶ kg kg⁻¹ s⁻¹",
    legendCss: divergingLegend(30),
    ticks: ["−30", "0", "+30"],
    scale: { min: -30, max: 30, values: [-30, 0, 30] },
  },
  rotlow: {
    id: "rotlow",
    title: "0–1 km rotation",
    units: "10⁻³ s⁻¹",
    legendCss: divergingLegend(6),
    ticks: ["−6", "0", "+6"],
    scale: { min: -6, max: 6, values: [-6, 0, 6] },
  },
  uh25: {
    id: "uh25",
    title: "2–5 km updraft helicity",
    units: "m²/s²",
    legendCss: legendFromStops(UH_STOPS, 0, 300),
    ticks: ["0", "75", "150", "225", "300"],
    scale: { min: 0, max: 300, values: [0, 75, 150, 225, 300] },
  },
  ctop: {
    id: "ctop",
    title: "Cloud-top height",
    units: "m",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "3k", "6k", "9k", "12k", "15k"],
    scale: { min: 0, max: 15000, values: [0, 3000, 6000, 9000, 12000, 15000] },
  },
  cbase: {
    id: "cbase",
    title: "Cloud-base height",
    units: "m",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "3k", "6k", "9k", "12k", "15k"],
    scale: { min: 0, max: 15000, values: [0, 3000, 6000, 9000, 12000, 15000] },
  },
  cfr: {
    id: "cfr",
    title: "Cloud fraction",
    units: "%",
    legendCss: legendFromStops(CFR_STOPS, 0, 100),
    ticks: ["0", "25", "50", "75", "100"],
    scale: { min: 0, max: 100, values: [0, 25, 50, 75, 100] },
  },
  clwc: {
    id: "clwc",
    title: "Column-max cloud liquid water",
    units: "g/kg",
    legendCss: legendFromStops(CLWC_STOPS, 0, 6),
    ticks: ["0", "1", "2", "4", "6"],
    scale: { min: 0, max: 6, values: [0, 1, 2, 4, 6] },
  },
  lwp: {
    id: "lwp",
    title: "Liquid water path",
    units: "g/m²",
    legendCss: legendFromStops(LWP_STOPS, 0, 1200),
    ticks: ["0", "200", "400", "800", "1200"],
    scale: { min: 0, max: 1200, values: [0, 200, 400, 800, 1200] },
  },
  refl1k: {
    id: "refl1k",
    title: "1 km reflectivity",
    units: "dBZ",
    legendCss: legendFromStops(REFL_STOPS, 5, 80),
    ticks: ["5", "20", "35", "50", "65", "80"],
    scale: { min: 5, max: 80, values: [5, 20, 35, 50, 65, 80] },
  },
  echotop: {
    id: "echotop",
    title: "18 dBZ echo-top height",
    units: "km",
    legendCss: legendFromStops(TOP_STOPS, 0, 15000),
    ticks: ["0", "4", "8", "12", "15"],
    scale: { min: 0, max: 15000, values: [0, 4000, 8000, 12000, 15000] },
  },
  vil: {
    id: "vil",
    title: "Vertically integrated liquid",
    units: "kg/m²",
    legendCss: legendFromStops(VIL_STOPS, 0, 80),
    ticks: ["0", "10", "20", "35", "50", "65", "80"],
    scale: { min: 0, max: 80, values: [0, 10, 20, 35, 50, 65, 80] },
  },
  t925: {
    id: "t925",
    title: "925 hPa temperature",
    units: "°C",
    legendCss: legendFromStops(TEMP_STOPS, -30, 45),
    ticks: ["-30", "-15", "0", "15", "30", "45"],
    scale: { min: -30, max: 45, values: [-30, -15, 0, 15, 30, 45] },
  },
  t700: {
    id: "t700",
    title: "700 hPa temperature",
    units: "°C",
    legendCss: legendFromStops(TEMP_STOPS, -30, 45),
    ticks: ["-30", "-15", "0", "15", "30", "45"],
    scale: { min: -30, max: 45, values: [-30, -15, 0, 15, 30, 45] },
  },
  t500: {
    id: "t500",
    title: "500 hPa temperature",
    units: "°C",
    legendCss: legendFromStops(TEMP_STOPS, -30, 45),
    ticks: ["-30", "-15", "0", "15", "30", "45"],
    scale: { min: -30, max: 45, values: [-30, -15, 0, 15, 30, 45] },
  },
  td925: {
    id: "td925",
    title: "925 hPa dewpoint",
    units: "°C",
    legendCss: legendFromStops(DEW_STOPS, -10, 28),
    ticks: ["-10", "0", "10", "20", "28"],
    scale: { min: -10, max: 28, values: [-10, 0, 10, 20, 28] },
  },
  td700: {
    id: "td700",
    title: "700 hPa dewpoint",
    units: "°C",
    legendCss: legendFromStops(DEW_STOPS, -10, 28),
    ticks: ["-10", "0", "10", "20", "28"],
    scale: { min: -10, max: 28, values: [-10, 0, 10, 20, 28] },
  },
  td500: {
    id: "td500",
    title: "500 hPa dewpoint",
    units: "°C",
    legendCss: legendFromStops(DEW_STOPS, -10, 28),
    ticks: ["-10", "0", "10", "20", "28"],
    scale: { min: -10, max: 28, values: [-10, 0, 10, 20, 28] },
  },
  shear01: {
    id: "shear01",
    title: "0–1 km bulk shear",
    units: "m/s",
    legendCss: legendFromStops(SHEAR_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  shear03: {
    id: "shear03",
    title: "0–3 km bulk shear",
    units: "m/s",
    legendCss: legendFromStops(SHEAR_STOPS, 0, 40),
    ticks: ["0", "10", "20", "30", "40"],
    scale: { min: 0, max: 40, values: [0, 10, 20, 30, 40] },
  },
  div: {
    id: "div",
    title: "Surface wind divergence",
    units: "10⁻⁴ s⁻¹",
    legendCss: divergingLegend(20),
    ticks: ["−20", "0", "+20"],
    scale: { min: -20, max: 20, values: [-20, 0, 20] },
  },
  precip: {
    id: "precip",
    title: "Surface precipitation rate",
    units: "mm/h",
    legendCss: legendFromStops(PRECIP_STOPS, 0, 60),
    ticks: ["0", "2", "6", "12", "25", "40", "60"],
    scale: { min: 0, max: 60, values: [0, 2, 6, 12, 25, 40, 60] },
  },
  paccum: {
    id: "paccum",
    title: "Accumulated precipitation",
    units: "mm",
    legendCss: legendFromStops(ACCUM_STOPS, 0, 100),
    ticks: ["0", "2", "8", "20", "40", "65", "100"],
    scale: { min: 0, max: 100, values: [0, 2, 8, 20, 40, 65, 100] },
  },
  snowaccum: {
    id: "snowaccum",
    title: "Snow accumulation",
    units: "cm",
    legendCss: legendFromStops(SNOW_DEPTH_STOPS, 0, 40),
    ticks: ["0", "1", "4", "10", "20", "40"],
    scale: { min: 0, max: 40, values: [0, 1, 4, 10, 20, 40] },
  },
  hailaccum: {
    id: "hailaccum",
    title: "Hail on the ground",
    units: "mm",
    legendCss: legendFromStops(HAIL_ACCUM_STOPS, 0, 40),
    ticks: ["0", "0.5", "2", "6", "15", "40"],
    scale: { min: 0, max: 40, values: [0, 0.5, 2, 6, 15, 40] },
  },
  preciptype: {
    id: "preciptype",
    title: "Precipitation type at the surface",
    units: "—",
    legendCss:
      "linear-gradient(90deg,#141820 0%,#3c78e0 26%,#b07ad8 52%,#38b060 78%,#dcf0ff 100%)",
    ticks: ["none", "snow", "mixed", "rain"],
  },
  graupel: {
    id: "graupel",
    title: "Column-max graupel",
    units: "g/kg",
    legendCss: legendFromStops(GRAUPEL_STOPS, 0, 3),
    ticks: ["0", "0.4", "0.9", "1.5", "2.2", "3"],
    scale: { min: 0, max: 3, values: [0, 0.4, 0.9, 1.5, 2.2, 3] },
  },
  snowice: {
    id: "snowice",
    title: "Column-max snow and cloud ice",
    units: "g/kg",
    legendCss: legendFromStops(SNOW_STOPS, 0, 6),
    ticks: ["0", "0.8", "1.8", "3.2", "6"],
    scale: { min: 0, max: 6, values: [0, 0.8, 1.8, 3.2, 6] },
  },
  hailsize: {
    id: "hailsize",
    title: "Largest hail",
    units: "mm",
    legendCss: legendFromStops(HAIL_STOPS, 0, 120),
    ticks: ["0", "12", "25", "40", "60", "80", "120"],
    scale: { min: 0, max: 120, values: [0, 12, 25, 40, 60, 80, 120] },
  },
  mslp: {
    id: "mslp",
    title: "Mean sea-level pressure",
    units: "hPa",
    legendCss: legendFromStops(MSLP_STOPS, 980, 1040),
    ticks: ["980", "995", "1005", "1013", "1021", "1030", "1040"],
    scale: { min: 980, max: 1040, values: [980, 995, 1005, 1013, 1021, 1030, 1040] },
  },
  // ── Derived instability and parcel diagnostics ────────────────────────────
  mlcape: pm("mlcape", "Mixed-layer CAPE (lowest 100 hPa)", "J/kg", DERIVED_LEGENDS.scalar, 0, 5000, [0, 1000, 2500, 5000], ["0", "1000", "2500", "5000"]),
  mucape: pm("mucape", "Most-unstable CAPE", "J/kg", DERIVED_LEGENDS.scalar, 0, 5000, [0, 1000, 2500, 5000], ["0", "1000", "2500", "5000"]),
  li: pm("li", "Lifted index (500 hPa)", "K", DERIVED_LEGENDS.diverging, -10, 10, [-10, 0, 10], ["-10", "0", "+10"]),
  showalter: pm("showalter", "Showalter index", "K", DERIVED_LEGENDS.diverging, -8, 8, [-8, 0, 8], ["-8", "0", "+8"]),
  kindex: pm("kindex", "K index", "K", DERIVED_LEGENDS.scalar, 0, 50, [0, 15, 30, 50], ["0", "15", "30", "50"]),
  totaltotals: pm("totaltotals", "Total totals index", "K", DERIVED_LEGENDS.scalar, 40, 70, [40, 50, 60, 70], ["40", "50", "60", "70"]),
  lapse700500: pm("lapse700500", "700–500 hPa lapse rate", "K/km", DERIVED_LEGENDS.scalar, 3, 10, [3, 5, 7, 10], ["3", "5", "7", "10"]),
  lapse03: pm("lapse03", "0–3 km lapse rate", "K/km", DERIVED_LEGENDS.scalar, 3, 10, [3, 5, 7, 10], ["3", "5", "7", "10"]),
  wbz: pm("wbz", "Wet-bulb-zero height", "m", DERIVED_LEGENDS.scalar, 0, 5000, [0, 1000, 2000, 3000, 5000], ["0", "1k", "2k", "3k", "5k"]),
  convtemp: pm("convtemp", "Convective temperature", "°C", DERIVED_LEGENDS.scalar, 5, 45, [5, 15, 25, 35, 45], ["5", "15", "25", "35", "45"]),
  dcape: pm("dcape", "Downdraft CAPE (DCAPE)", "J/kg", DERIVED_LEGENDS.scalar, 0, 2000, [0, 500, 1000, 2000], ["0", "500", "1000", "2000"]),
  capeshear: pm("capeshear", "CAPE × 0–6 km shear", "J·m/(kg·s)", DERIVED_LEGENDS.scalar, 0, 300000, [0, 75000, 150000, 300000], ["0", "75k", "150k", "300k"]),
  scp: pm("scp", "Supercell composite parameter", "—", DERIVED_LEGENDS.scalar, 0, 10, [0, 1, 4, 10], ["0", "1", "4", "10"]),
  stp: pm("stp", "Significant tornado parameter", "—", DERIVED_LEGENDS.scalar, 0, 5, [0, 1, 2, 5], ["0", "1", "2", "5"]),
  ehi: pm("ehi", "Energy–helicity index", "—", DERIVED_LEGENDS.scalar, 0, 5, [0, 1, 2, 5], ["0", "1", "2", "5"]),
  ship: pm("ship", "Significant hail parameter", "—", DERIVED_LEGENDS.scalar, 0, 5, [0, 0.5, 1, 5], ["0", "0.5", "1", "5"]),
  mburst: pm("mburst", "Microburst index", "—", DERIVED_LEGENDS.scalar, 0, 5, [0, 1, 2, 5], ["0", "1", "2", "5"]),
  elev: pm("elev", "Terrain elevation", "m", SURFACE_LEGENDS.elev, 0, 4500, [0, 800, 1800, 3000, 4500], ["0", "800", "1800", "3000", "4500"]),
  slope: pm("slope", "Terrain slope", "°", SURFACE_LEGENDS.slope, 0, 30, [0, 5, 15, 30], ["0", "5", "15", "30"]),
  aspect: pm("aspect", "Terrain aspect", "°", SURFACE_LEGENDS.aspect, 0, 360, [0, 90, 180, 270, 360], ["0", "90", "180", "270", "360"]),
  orog: pm("orog", "Orographic lift", "m/s", SURFACE_LEGENDS.orog, -5, 5, [-5, 0, 5], ["−5", "0", "+5"]),
  sst: pm("sst", "Sea-surface temperature", "°C", SURFACE_LEGENDS.sst, -5, 35, [-5, 5, 15, 25, 35], ["−5", "5", "15", "25", "35"]),
  coast: pm("coast", "Sea–land temperature contrast", "K", SURFACE_LEGENDS.coast, -12, 12, [-12, 0, 12], ["−12", "0", "+12"]),
  wkind: pm("wkind", "Lake versus ocean", "—", SURFACE_LEGENDS.wkind, 0, 2, [0, 1, 2], ["Land", "Lake", "Ocean"]),
  soilm: pm("soilm", "Soil moisture", "—", SURFACE_LEGENDS.soilm, 0, 1, [0, 0.5, 1], ["0", "0.5", "1"]),
  vegc: pm("vegc", "Vegetation cover", "—", SURFACE_LEGENDS.vegc, 0, 1, [0, 0.5, 1], ["Bare", "0.5", "Forest"]),
  albedo: pm("albedo", "Surface albedo", "—", SURFACE_LEGENDS.albedo, 0, 0.35, [0, 0.15, 0.35], ["0", "0.15", "0.35"]),
  rough: pm("rough", "Surface roughness", "m", SURFACE_LEGENDS.rough, 0, 1, [0, 0.2, 1], ["0", "0.2", "1"]),
  // ── Derived moisture and surface thermodynamics ───────────────────────────
  dptdep: pm("dptdep", "Surface dew-point depression", "K", DERIVED_LEGENDS.scalar, 0, 30, [0, 10, 20, 30], ["0", "10", "20", "30"]),
  qsfc: pm("qsfc", "Surface specific humidity", "g/kg", DERIVED_LEGENDS.scalar, 0, 25, [0, 5, 10, 15, 25], ["0", "5", "10", "15", "25"]),
  mixratio: pm("mixratio", "Surface water-vapour mixing ratio", "g/kg", DERIVED_LEGENDS.scalar, 0, 25, [0, 5, 10, 15, 25], ["0", "5", "10", "15", "25"]),
  mflux: pm("mflux", "Surface moisture flux", "g kg⁻¹ m s⁻¹", DERIVED_LEGENDS.scalar, 0, 400, [0, 100, 200, 300, 400], ["0", "100", "200", "300", "400"]),
  dryint: pm("dryint", "Mid-level dry-air intrusion", "%", DERIVED_LEGENDS.scalar, 0, 100, [0, 25, 50, 75, 100], ["0", "25", "50", "75", "100"]),
  blrh: pm("blrh", "Boundary-layer relative humidity", "%", DERIVED_LEGENDS.scalar, 0, 100, [0, 25, 50, 75, 100], ["0", "25", "50", "75", "100"]),
  wetbulb: pm("wetbulb", "Surface wet-bulb temperature", "°C", DERIVED_LEGENDS.scalar, -30, 45, [-30, -15, 0, 15, 30, 45], ["-30", "-15", "0", "15", "30", "45"]),
  evappot: pm("evappot", "Surface evaporation potential", "g/kg", DERIVED_LEGENDS.scalar, 0, 20, [0, 5, 10, 20], ["0", "5", "10", "20"]),
  // ── Derived cloud structure ───────────────────────────────────────────────
  cice: pm("cice", "Column-max cloud ice", "g/kg", DERIVED_LEGENDS.scalar, 0, 3, [0, 0.5, 1, 2, 3], ["0", "0.5", "1", "2", "3"]),
  iwp: pm("iwp", "Ice water path", "g/m²", DERIVED_LEGENDS.scalar, 0, 600, [0, 50, 150, 300, 600], ["0", "50", "150", "300", "600"]),
  cttemp: pm("cttemp", "Cloud-top temperature", "°C", DERIVED_LEGENDS.cold, -80, 20, [-80, -60, -40, -20, 0, 20], ["-80", "-60", "-40", "-20", "0", "20"]),
  cdepth: pm("cdepth", "Cloud depth", "m", DERIVED_LEGENDS.scalar, 0, 15000, [0, 3000, 6000, 9000, 15000], ["0", "3k", "6k", "9k", "15k"]),
  overshoot: pm("overshoot", "Overshooting-top depth", "m", DERIVED_LEGENDS.scalar, 0, 3000, [0, 500, 1000, 2000, 3000], ["0", "500", "1k", "2k", "3k"]),
  ctdiv: pm("ctdiv", "Cloud-top divergence", "10⁻⁴ s⁻¹", DERIVED_LEGENDS.diverging, -20, 20, [-20, 0, 20], ["-20", "0", "+20"]),
  downdraft: pm("downdraft", "Column-max downdraft", "m/s", DERIVED_LEGENDS.scalar, 0, 20, [0, 5, 10, 15, 20], ["0", "5", "10", "15", "20"]),
  // ── Derived wind and dynamics ─────────────────────────────────────────────
  w925: pm("w925", "925 hPa wind speed", "m/s", legendFromStops(SHEAR_STOPS, 0, 40), 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40+"]),
  w700: pm("w700", "700 hPa wind speed", "m/s", legendFromStops(SHEAR_STOPS, 0, 40), 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40+"]),
  w500: pm("w500", "500 hPa wind speed", "m/s", legendFromStops(SHEAR_STOPS, 0, 40), 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40+"]),
  w300: pm("w300", "300 hPa wind speed", "m/s", legendFromStops(SHEAR_STOPS, 0, 40), 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40+"]),
  w200: pm("w200", "200 hPa wind speed", "m/s", legendFromStops(SHEAR_STOPS, 0, 40), 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40+"]),
  omega: pm("omega", "700 hPa pressure vertical velocity", "Pa/s", DERIVED_LEGENDS.diverging, -5, 5, [-5, 0, 5], ["-5", "0", "+5"]),
  shear08: pm("shear08", "0–8 km bulk shear", "m/s", DERIVED_LEGENDS.scalar, 0, 50, [0, 10, 20, 35, 50], ["0", "10", "20", "35", "50"]),
  srh01: pm("srh01", "0–1 km storm-relative helicity", "m²/s²", DERIVED_LEGENDS.diverging, -150, 150, [-150, 0, 150], ["-150", "0", "+150"]),
  srh03: pm("srh03", "0–3 km storm-relative helicity", "m²/s²", DERIVED_LEGENDS.diverging, -300, 300, [-300, 0, 300], ["-300", "0", "+300"]),
  srw: pm("srw", "Surface storm-relative wind speed", "m/s", DERIVED_LEGENDS.scalar, 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40"]),
  brn: pm("brn", "Bulk Richardson number", "–", DERIVED_LEGENDS.scalar, 0, 100, [0, 10, 25, 50, 100], ["0", "10", "25", "50", "100"]),
  llj: pm("llj", "Low-level jet (0–3 km max wind)", "m/s", DERIVED_LEGENDS.scalar, 0, 40, [0, 10, 20, 30, 40], ["0", "10", "20", "30", "40"]),
  ulj: pm("ulj", "Upper-level jet (8–12 km max wind)", "m/s", DERIVED_LEGENDS.scalar, 0, 70, [0, 15, 30, 50, 70], ["0", "15", "30", "50", "70"]),
  ucomp: pm("ucomp", "Surface u-component wind", "m/s", DERIVED_LEGENDS.diverging, -30, 30, [-30, 0, 30], ["-30", "0", "+30"]),
  vcomp: pm("vcomp", "Surface v-component wind", "m/s", DERIVED_LEGENDS.diverging, -30, 30, [-30, 0, 30], ["-30", "0", "+30"]),
  // ── Derived precipitation and synoptic fields ─────────────────────────────
  virga: pm("virga", "Virga water path", "g/m²", DERIVED_LEGENDS.scalar, 0, 1200, [0, 100, 300, 600, 1200], ["0", "100", "300", "600", "1200"]),
  vildensity: pm("vildensity", "VIL density", "g/m³", DERIVED_LEGENDS.scalar, 0, 5, [0, 1, 2, 3, 5], ["0", "1", "2", "3", "5"]),
  hydrometeor: pm("hydrometeor", "Dominant hydrometeor class", "–", DERIVED_LEGENDS.hydro, 0, 6, [0, 1, 2, 3, 4, 5, 6], ["none", "cloud", "rain", "ice", "snow", "graupel", "hail"]),
  rainrate: pm("rainrate", "Liquid rainfall rate", "mm/h", DERIVED_LEGENDS.scalar, 0, 60, [0, 2, 6, 12, 25, 40, 60], ["0", "2", "6", "12", "25", "40", "60"]),
  snowrate: pm("snowrate", "Frozen precipitation rate", "mm/h", DERIVED_LEGENDS.scalar, 0, 60, [0, 2, 6, 12, 25, 40, 60], ["0", "2", "6", "12", "25", "40", "60"]),
  z500: pm("z500", "500 hPa geopotential height", "m", DERIVED_LEGENDS.scalar, 4800, 6000, [4800, 5200, 5500, 5800, 6000], ["4800", "5200", "5500", "5800", "6000"]),
  thickness: pm("thickness", "1000–500 hPa thickness", "m", DERIVED_LEGENDS.scalar, 4800, 6000, [4800, 5200, 5500, 5800, 6000], ["4800", "5200", "5500", "5800", "6000"]),
  tropopause: pm("tropopause", "Tropopause height", "m", DERIVED_LEGENDS.scalar, 5000, 16000, [5000, 8000, 11000, 14000, 16000], ["5k", "8k", "11k", "14k", "16k"]),
  vortadv: pm("vortadv", "500 hPa vorticity advection", "10⁻⁹ s⁻²", DERIVED_LEGENDS.diverging, -50, 50, [-50, 0, 50], ["-50", "0", "+50"]),
  coldpool: pm("coldpool", "Surface cold-pool temperature deficit", "K", DERIVED_LEGENDS.scalar, 0, 10, [0, 2, 4, 7, 10], ["0", "2", "4", "7", "10"]),
  pgrad: pm("pgrad", "Surface pressure gradient", "hPa/km", DERIVED_LEGENDS.scalar, 0, 5, [0, 1, 2, 3, 5], ["0", "1", "2", "3", "5"]),
  tgrad: pm("tgrad", "Surface temperature gradient", "K/km", DERIVED_LEGENDS.scalar, 0, 10, [0, 2, 4, 7, 10], ["0", "2", "4", "7", "10"]),
  tdgrad: pm("tdgrad", "Surface dew-point gradient", "K/km", DERIVED_LEGENDS.scalar, 0, 10, [0, 2, 4, 7, 10], ["0", "2", "4", "7", "10"]),
  // ── Newly promoted planned views ──────────────────────────────────────────
  ...Object.fromEntries(
    (Object.keys(PLANNED_PRODUCT_META) as PlannedProductId[]).map((id) => {
      const m = PLANNED_PRODUCT_META[id];
      const legend =
        m.legend === "diverging"
          ? PLANNED_LEGENDS.diverging
          : PLANNED_LEGENDS.scalar;
      return [
        id,
        pm(id, m.title, m.units, legend, m.min, m.max, [m.min, (m.min + m.max) / 2, m.max], m.ticks),
      ];
    }),
  ) as Record<PlannedProductId, MapProductMeta>,
};

/** Paint a legend bar and its ticks from one product definition. */
export function paintLegend(
  bar: HTMLElement,
  ticks: HTMLElement,
  meta: MapProductMeta,
): void {
  bar.style.background = meta.legendCss;
  ticks.classList.toggle("scaled", !!meta.scale);
  ticks.innerHTML = legendTickHtml(meta);
}

/** Tick labels. Scaled products place each label on its value. */
export function legendTickHtml(meta: MapProductMeta): string {
  const scale = meta.scale;
  if (!scale) return meta.ticks.map((t) => `<span>${t}</span>`).join("");
  const span = Math.max(1e-6, scale.max - scale.min);
  return scale.values
    .map((v, i) => {
      const p = ((v - scale.min) / span) * 100;
      const label = meta.ticks[i] ?? String(v);
      const shift = p <= 1 ? "0" : p >= 99 ? "-100%" : "-50%";
      return `<span style="left:${p.toFixed(2)}%;transform:translateX(${shift})">${label}</span>`;
    })
    .join("");
}

export function packMapProduct(
  id: MapProductId,
  grid: Grid3D,
  fields: SimFields,
  out: Uint8Array,
): void {
  switch (id) {
    case "refl":
      packReflectivity(grid, fields, out);
      break;
    case "doppler":
      packDoppler(grid, fields, out);
      break;
    case "cape":
      packThermo(grid, fields, out, "cape");
      break;
    case "cin":
      packThermo(grid, fields, out, "cin");
      break;
    case "tsfc":
      packSurfaceT(grid, fields, out);
      break;
    case "td":
      packDewpoint(grid, fields, out);
      break;
    case "wspd":
      packWindSpeed(grid, fields, out);
      break;
    case "psfc":
      packSurfacePressure(grid, fields, out);
      break;
    case "ltg":
      break;
    case "vis":
      packVisible(grid, fields, out);
      break;
    case "ir":
      packInfrared(grid, fields, out);
      break;
    case "rh":
      packSurfaceRh(grid, fields, out);
      break;
    case "thetae":
      packSurfaceThetaE(grid, fields, out);
      break;
    case "lcl":
      packLcl(grid, fields, out);
      break;
    case "lfc":
      packThermo(grid, fields, out, "lfc");
      break;
    case "el":
      packThermo(grid, fields, out, "el");
      break;
    case "frz":
      packFreezingLevel(grid, fields, out);
      break;
    case "cape03":
      packThermo(grid, fields, out, "cape03");
      break;
    case "pwat":
      packPwat(grid, fields, out);
      break;
    case "t850":
      packTempAt(grid, fields, out, 85000);
      break;
    case "t500":
      packTempAt(grid, fields, out, 50000);
      break;
    case "t700":
      packTempAt(grid, fields, out, 70000);
      break;
    case "t925":
      packTempAt(grid, fields, out, 92500);
      break;
    case "td850":
      packDewAt(grid, fields, out, 85000);
      break;
    case "td500":
      packDewAt(grid, fields, out, 50000);
      break;
    case "td700":
      packDewAt(grid, fields, out, 70000);
      break;
    case "td925":
      packDewAt(grid, fields, out, 92500);
      break;
    case "w850":
      packWindAt(grid, fields, out, 85000);
      break;
    case "wdir":
      packWindDirection(grid, fields, out);
      break;
    case "wmax":
      packColumnMaxW(grid, fields, out);
      break;
    case "w3k":
      packVerticalVelocityAt(grid, fields, out, 3000);
      break;
    case "shear03":
      packBulkShear(grid, fields, out, 3000);
      break;
    case "shear01":
      packBulkShear(grid, fields, out, 1000);
      break;
    case "shear06":
      packBulkShear06(grid, fields, out);
      break;
    case "conv":
      packSurfaceConvergence(grid, fields, out, true);
      break;
    case "div":
      packSurfaceConvergence(grid, fields, out, false);
      break;
    case "vort":
      packSurfaceVorticity(grid, fields, out);
      break;
    case "mconv":
      packMoistureConvergence(grid, fields, out);
      break;
    case "uh25":
      packUpdraftHelicity(grid, fields, out);
      break;
    case "rotlow":
      packLowRotation(grid, fields, out);
      break;
    case "ctop":
      packCloudTop(grid, fields, out);
      break;
    case "cbase":
      packCloudBase(grid, fields, out);
      break;
    case "cfr":
      packCloudFraction(grid, fields, out);
      break;
    case "clwc":
      packCloudLwc(grid, fields, out);
      break;
    case "lwp":
      packLiquidWaterPath(grid, fields, out);
      break;
    case "refl1k":
      packReflectivityAt(grid, fields, out, 1000);
      break;
    case "echotop":
      packEchoTop(grid, fields, out);
      break;
    case "vil":
      packVil(grid, fields, out);
      break;
    case "precip":
      packPrecip(grid, fields, out);
      break;
    case "paccum":
      packPaccum(grid, fields, out);
      break;
    case "snowaccum":
      packSnowAccum(grid, fields, out);
      break;
    case "hailaccum":
      packHailAccum(grid, fields, out);
      break;
    case "preciptype":
      packPrecipType(grid, fields, out);
      break;
    case "graupel":
      packGraupel(grid, fields, out);
      break;
    case "snowice":
      packSnowIce(grid, fields, out);
      break;
    case "hailsize":
      packHailSize(grid, fields, out);
      break;
    case "mslp":
      packMslp(grid, fields, out);
      break;
    case "w925":
      packWindAt(grid, fields, out, 92500);
      break;
    case "w700":
      packWindAt(grid, fields, out, 70000);
      break;
    case "w500":
      packWindAt(grid, fields, out, 50000);
      break;
    case "w300":
      packWindAt(grid, fields, out, 30000);
      break;
    case "w200":
      packWindAt(grid, fields, out, 20000);
      break;
    case "mlcape":
    case "mucape":
    case "li":
    case "showalter":
    case "kindex":
    case "totaltotals":
    case "lapse700500":
    case "lapse03":
    case "wbz":
    case "convtemp":
    case "dcape":
    case "capeshear":
    case "scp":
    case "stp":
    case "ehi":
    case "ship":
    case "mburst":
    case "dptdep":
    case "qsfc":
    case "mixratio":
    case "mflux":
    case "dryint":
    case "blrh":
    case "wetbulb":
    case "evappot":
    case "cice":
    case "iwp":
    case "cttemp":
    case "cdepth":
    case "overshoot":
    case "ctdiv":
    case "downdraft":
    case "omega":
    case "shear08":
    case "srh01":
    case "srh03":
    case "srw":
    case "brn":
    case "llj":
    case "ulj":
    case "ucomp":
    case "vcomp":
    case "virga":
    case "vildensity":
    case "hydrometeor":
    case "rainrate":
    case "snowrate":
    case "z500":
    case "thickness":
    case "tropopause":
    case "vortadv":
    case "coldpool":
    case "pgrad":
    case "tgrad":
    case "tdgrad":
      packDerivedProduct(id as DerivedProductId, grid, fields, out);
      break;
    case "elev":
    case "slope":
    case "aspect":
    case "orog":
    case "sst":
    case "coast":
    case "wkind":
    case "soilm":
    case "vegc":
    case "albedo":
    case "rough":
      if (isSurfaceProduct(id)) packSurfaceProduct(id, grid, fields, out);
      break;
    default:
      if (isPlannedProduct(id)) {
        packPlannedProduct(id, grid, fields, out);
      }
      break;
  }
}

/** Image / texture row 0 = north (+j) so maps are north-up. */
function mapPix(i: number, j: number, nx: number, ny: number): number {
  return (i + (ny - 1 - j) * nx) * 4;
}

/**
 * Column maximum. `stepped` gives each echo the colour its class starts with, the same bytes as the
 * graphics card's map (mapReflWgsl), so pictures from either can follow each other in one replay.
 */
export function packReflectivity(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  stepped = false,
): void {
  const { nx, ny, nz } = grid;
  const nxny = nx * ny;
  const stepK = nz > 48 ? Math.ceil(nz / 48) : 1;
  const { qr, qc, qi, qs, qg, qh, w } = f;
  // Level by level, the way the fields lie in memory. A cell that has no more of anything than the
  // strongest one of its column so far cannot beat it, and most cells are settled by that.
  const best = new Float64Array(nxny).fill(-30);
  const top = new Float64Array(nxny * 4);
  for (let k = 0; k < nz; k += stepK) {
    for (let c = 0; c < nxny; c++) {
      const id = c + k * nxny;
      if (!(qr[id] >= 1e-8 || qc[id] >= 5e-5 || qi[id] > 0 || qs[id] > 0 || qg[id] > 0 || qh[id] > 0)) continue;
      const ice = coldReflectivityMass(f, id);
      const ww = 0.5 * (w[id] + w[id + nxny]);
      const o = c * 4;
      if (qr[id] <= top[o] && qc[id] <= top[o + 1] && ice <= top[o + 2] && ww <= top[o + 3]) continue;
      const dbz = reflectivityDbz(qr[id], qc[id], ww, ice);
      if (dbz <= best[c]) continue;
      best[c] = dbz;
      top[o] = qr[id];
      top[o + 1] = qc[id];
      top[o + 2] = ice;
      top[o + 3] = Math.max(4, ww);
    }
  }
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const dbz = best[i + j * nx];
      dbzToRgba(stepped ? classStart(dbz) : dbz, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Lowest value of the colour class an echo falls in. 75 dBZ and up are one class. */
function classStart(dbz: number): number {
  let start = dbz;
  for (const [v] of REFL_STOPS) if (v <= dbz && v <= 75) start = v;
  return start;
}

/** Visible satellite: column cloud thickness. Clear ground stays dark. */
function packVisible(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  const nxny = nx * ny;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let tau = 0;
      for (let k = 0; k < nz; k++) {
        const id = i + j * nx + k * nxny;
        tau +=
          f.qc[id] * 520 +
          f.qr[id] * 180 +
          (f.qi[id] + f.qs[id]) * 400 +
          (f.qg[id] + f.qh[id]) * 520;
      }
      const alb = 1 - Math.exp(-tau);
      const g = (18 + alb * 237) | 0;
      const o = mapPix(i, j, nx, ny);
      out[o] = g;
      out[o + 1] = g;
      out[o + 2] = Math.min(255, g + 4);
      out[o + 3] = 255;
    }
  }
}

/**
 * Infrared brightness temperature. Optical depth is accumulated from the top,
 * so a clear column stays at the surface temperature, a thin edge stays warmer,
 * and only a thick core takes the cold cloud temperature.
 */
function packInfrared(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  const nxny = nx * ny;
  const dzN = dz / 300;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const sfc = i + j * nx;
      const tSfc = TFromTheta(f.theta[sfc], f.p0[0]) - 273.15;
      let trans = 1;
      let acc = 0;
      for (let k = nz - 1; k >= 0 && trans > 0.02; k--) {
        const id = sfc + k * nxny;
        const dTau =
          (f.qc[id] * 40 +
            f.qr[id] * 18 +
            (f.qi[id] + f.qs[id]) * 42 +
            (f.qg[id] + f.qh[id]) * 60) *
          dzN;
        if (dTau <= 1e-6) continue;
        const emit = 1 - Math.exp(-dTau);
        const tC = TFromTheta(f.theta[id], f.p0[k]) - 273.15;
        acc += tC * emit * trans;
        trans *= Math.exp(-dTau);
      }
      irToRgba(acc + tSfc * trans, out, mapPix(i, j, nx, ny));
    }
  }
}

function irToRgba(tC: number, out: Uint8Array, o: number): void {
  lerpStops(Math.min(40, Math.max(-90, tC)), IR_STOPS, out, o, 255);
}

/** Storm-relative radial velocity toward domain-center virtual radar, ~1.5 km. */
function packDoppler(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  const cx = (nx - 1) * 0.5;
  const cy = (ny - 1) * 0.5;
  const kRadar = Math.max(
    1,
    Math.min(nz - 2, Math.round(1500 / Math.max(dz, 1))),
  );

  // Domain-mean wind at that level for storm-relative (C-grid → cell center)
  let uSum = 0;
  let vSum = 0;
  let n = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      uSum += grid.uCenter(f.u, i, j, kRadar);
      vSum += grid.vCenter(f.v, i, j, kRadar);
      n++;
    }
  }
  const uBar = uSum / Math.max(1, n);
  const vBar = vSum / Math.max(1, n);

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const dx = i - cx;
      const dy = j - cy;
      const r = Math.hypot(dx, dy);
      let vr = 0;
      if (r > 0.5) {
        const uRel = grid.uCenter(f.u, i, j, kRadar) - uBar;
        const vRel = grid.vCenter(f.v, i, j, kRadar) - vBar;
        vr = (uRel * dx + vRel * dy) / r;
      }
      velocityToRgba(vr, out, mapPix(i, j, nx, ny));
    }
  }
}

let thermoN = 0;
let thermoZ: Float64Array = new Float64Array(0);
let thermoP: Float64Array = new Float64Array(0);
let thermoT: Float64Array = new Float64Array(0);
let thermoTd: Float64Array = new Float64Array(0);

function ensureThermo(n: number): void {
  if (n <= thermoN) return;
  thermoN = n;
  thermoZ = new Float64Array(n);
  thermoP = new Float64Array(n);
  thermoT = new Float64Array(n);
  thermoTd = new Float64Array(n);
}

function packThermo(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  which: "cape" | "cin" | "cape03" | "lfc" | "el",
): void {
  const { nx, ny, nz, dz, zTop } = grid;
  const stepK = Math.max(1, Math.floor(nz / 20));
  const ks: number[] = [];
  for (let k = 0; k < nz; k += stepK) ks.push(k);
  if (ks[ks.length - 1] !== nz - 1) ks.push(nz - 1);
  const nLev = ks.length;
  ensureThermo(nLev);

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      for (let n = 0; n < nLev; n++) {
        const k = ks[n];
        const id = grid.idx(i, j, k);
        const p = f.p0[k];
        const T = TFromTheta(f.theta[id], p);
        const qv = Math.max(0, f.qv[id]);
        const e = (qv * p) / (0.622 + qv);
        thermoZ[n] = (k + 0.5) * dz;
        thermoP[n] = p;
        thermoT[n] = T;
        thermoTd[n] = Math.min(T, dewpointFromE(Math.max(1, e)) + 273.15);
      }
      const idx = integrateCapeCin(
        thermoZ,
        thermoP,
        thermoT,
        thermoTd,
        nLev,
        zTop,
      );
      const pix = mapPix(i, j, nx, ny);
      if (which === "cape") capeToRgba(idx.cape, out, pix);
      else if (which === "cin") cinToRgba(idx.cin, out, pix);
      else if (which === "cape03") capeToRgba(idx.cape0to3, out, pix);
      else if (which === "lfc") topToRgba(idx.lfcM, out, pix);
      else topToRgba(idx.elM, out, pix);
    }
  }
}

function topToRgba(heightM: number, out: Uint8Array, o: number): void {
  if (heightM <= 0) {
    out[o] = MAP_BG[1];
    out[o + 1] = MAP_BG[2];
    out[o + 2] = MAP_BG[3];
    out[o + 3] = 255;
    return;
  }
  lerpStops(clamp(heightM, 0, 15000), TOP_STOPS, out, o, 255);
}

/** Height where the environment first reaches 0 °C, linearly interpolated. */
function packFreezingLevel(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let height = 0;
      const k0 = Math.min(nz - 1, columnBaseK(nx, i, j));
      let prevT = TFromTheta(f.theta[grid.idx(i, j, k0)], f.p0[k0]);
      for (let k = k0 + 1; k < nz; k++) {
        const T = TFromTheta(f.theta[grid.idx(i, j, k)], f.p0[k]);
        if (prevT > 273.15 && T <= 273.15) {
          const frac = (prevT - 273.15) / Math.max(1e-6, prevT - T);
          height = (k - 1 + frac + 0.5) * dz;
          break;
        }
        prevT = T;
      }
      topToRgba(height, out, mapPix(i, j, nx, ny));
    }
  }
}

function packSurfaceT(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const tK = f.t2m ? f.t2m[i + j * nx] : TFromTheta(f.theta[grid.idx(i, j, k)], f.p0[k]);
      const tC = tK - 273.15;
      tempToRgba(tC, out, mapPix(i, j, nx, ny));
    }
  }
}

function packDewpoint(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const qv = Math.max(0, f.qv[grid.idx(i, j, k)]);
      const p0 = f.p0[k];
      const e = (qv * p0) / (0.622 + qv);
      const tdC = dewpointFromE(Math.max(1, e));
      dewToRgba(tdC, out, mapPix(i, j, nx, ny));
    }
  }
}

function packWindSpeed(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const spd = f.wind10
        ? f.wind10[i + j * nx]
        : Math.hypot(grid.uCenter(f.u, i, j, k), grid.vCenter(f.v, i, j, k));
      speedToRgba(spd, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Anelastic π' at the surface, scaled as a pressure perturbation in hPa. */
function packSurfacePressure(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const scale = f.rho0[k] / 100;
      const xn = i / Math.max(1, nx - 1);
      const yn = j / Math.max(1, ny - 1);
      const hPa = f.p[grid.idx(i, j, k)] * scale + surfacePressureBiasHpa(xn, yn);
      divergingToRgba(hPa, -12, 12, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Flash rate in flashes per minute. */
export function packLightning(
  grid: Grid3D,
  flashPerMin: Float32Array,
  out: Uint8Array,
): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const rate = flashPerMin[i + j * nx] ?? 0;
      lightningToRgba(rate, out, mapPix(i, j, nx, ny));
    }
  }
}

/** Bottom and top of the reflectivity color bar. Shaft opacity uses the same span. */
export const DBZ_FLOOR = 0;
export const DBZ_SCALE_MAX = 70;

/** 0 at 0 dBZ, 1 at 70 dBZ with specified gradient. */
export function dbzOpacity(dbz: number): number {
  if (dbz <= 0) return 0;
  if (dbz <= 10) {
    const t = (dbz - 0) / 10;
    return 0.25 * t;
  }
  if (dbz <= 25) {
    const t = (dbz - 10) / 15;
    return 0.25 + (0.5 - 0.25) * t;
  }
  if (dbz <= 42) {
    const t = (dbz - 25) / 17;
    return 0.5 + (0.75 - 0.5) * t;
  }
  if (dbz <= 65) {
    const t = (dbz - 42) / 23;
    return 0.75 + (0.95 - 0.75) * t;
  }
  if (dbz >= 70) return 1.0;
  const t = (dbz - 65) / 5;
  return 0.95 + (1.0 - 0.95) * t;
}

/**
 * Reflectivity from bulk mixing ratios.
 * The prefactor maps the rain this model actually holds onto 5–70 dBZ.
 * A strong updraft over heavy rain adds a compact core so pink and white
 * stay inside the updraft instead of painting the whole echo.
 * `ice` is a pre-weighted cold-species mass (see `coldReflectivityMass`):
 * snow contributes little, graupel and hail a lot.
 */
export function reflectivityDbz(
  qr: number,
  qc: number,
  w = 0,
  ice = 0,
): number {
  const qrp = Math.max(0, qr);
  const qcp = Math.max(0, qc);
  const qip = Math.max(0, ice);
  if (qrp < 1e-8 && qcp < 5e-5 && qip < 1e-9) return -30;
  const ze =
    8.0e8 * Math.pow(qrp, 1.6) +
    2.0e5 * qcp * qcp +
    4.0e9 * Math.pow(qip, 1.6);
  let dbz = 10 * Math.log10(Math.max(ze, 1e-8));
  if (w > 4 && qrp > 2e-4) {
    const up = Math.min(1, (w - 4) / 12);
    const rain = Math.min(1, qrp / 0.004);
    dbz += 16 * up * rain;
  }
  return dbz;
}

/**
 * Radar-relevant cold mass: cloud ice at face value, snow heavily discounted
 * for its low density, graupel and hail boosted.
 */
export function coldReflectivityMass(f: SimFields, id: number): number {
  return (
    Math.max(0, f.qi[id]) +
    0.6 * Math.max(0, f.qs[id]) +
    2.0 * Math.max(0, f.qg[id]) +
    3.5 * Math.max(0, f.qh[id])
  );
}

/** Same reflectivity colors as the column-max map. */
export function writeReflectivityRgba(
  dbz: number,
  out: Uint8Array,
  o: number,
): void {
  dbzToRgba(dbz, out, o);
}

function dbzToRgba(dbz: number, out: Uint8Array, o: number): void {
  if (!Number.isFinite(dbz) || dbz < 5) {
    out[o] = MAP_BG[1];
    out[o + 1] = MAP_BG[2];
    out[o + 2] = MAP_BG[3];
    out[o + 3] = 255;
    return;
  }
  lerpStops(Math.min(80, dbz), REFL_STOPS, out, o, 255);
}

function velocityToRgba(vr: number, out: Uint8Array, o: number): void {
  lerpStops(Math.min(40, Math.max(-40, vr)), VEL_STOPS, out, o, 255);
}

function tempToRgba(tC: number, out: Uint8Array, o: number): void {
  lerpStops(Math.min(45, Math.max(-30, tC)), TEMP_STOPS, out, o, 255);
}

function dewToRgba(tdC: number, out: Uint8Array, o: number): void {
  lerpStops(Math.min(28, Math.max(-10, tdC)), DEW_STOPS, out, o, 255);
}

function cinToRgba(cin: number, out: Uint8Array, o: number): void {
  if (cin < 10) {
    out[o] = MAP_BG[1];
    out[o + 1] = MAP_BG[2];
    out[o + 2] = MAP_BG[3];
    out[o + 3] = 255;
    return;
  }
  const stops: [number, number, number, number][] = [
    [10, 105, 105, 105],
    [50, 67, 96, 117],
    [100, 167, 200, 206],
    [200, 232, 209, 134],
    [300, 220, 65, 16],
    [400, 115, 8, 138],
  ];
  lerpStops(Math.min(400, cin), stops, out, o, 255);
}

function speedToRgba(spd: number, out: Uint8Array, o: number): void {
  lerpStops(Math.min(40, Math.max(0, spd)), SHEAR_STOPS, out, o, 255);
}

function lightningToRgba(rate: number, out: Uint8Array, o: number): void {
  if (rate < 0.4) {
    out[o] = MAP_BG[1];
    out[o + 1] = MAP_BG[2];
    out[o + 2] = MAP_BG[3];
    out[o + 3] = 255;
    return;
  }
  const stops: [number, number, number, number][] = [
    [0.4, 226, 123, 18],
    [5, 220, 65, 16],
    [15, 148, 15, 73],
    [30, 233, 213, 192],
  ];
  lerpStops(Math.min(40, rate), stops, out, o, 255);
}

function capeToRgba(cape: number, out: Uint8Array, o: number): void {
  if (cape < 100) {
    out[o] = MAP_BG[1];
    out[o + 1] = MAP_BG[2];
    out[o + 2] = MAP_BG[3];
    out[o + 3] = 255;
    return;
  }
  lerpStops(Math.min(5000, cape), CAPE_STOPS, out, o, 255);
}

function divergingToRgba(
  v: number,
  vMin: number,
  vMax: number,
  out: Uint8Array,
  o: number,
): void {
  const t = (v - vMin) / Math.max(1e-6, vMax - vMin);
  const x = Math.min(1, Math.max(0, t));
  // blue → white → red
  if (x < 0.5) {
    const u = x * 2;
    out[o] = (32 + (240 - 32) * u) | 0;
    out[o + 1] = (64 + (240 - 64) * u) | 0;
    out[o + 2] = (255 - (255 - 240) * u) | 0;
  } else {
    const u = (x - 0.5) * 2;
    out[o] = (240 + (255 - 240) * u) | 0;
    out[o + 1] = (240 - (240 - 32) * u) | 0;
    out[o + 2] = (240 - (240 - 32) * u) | 0;
  }
  out[o + 3] = 255;
}

function lerpStops(
  value: number,
  stops: [number, number, number, number][],
  out: Uint8Array,
  o: number,
  alpha: number,
): void {
  const v = Number.isFinite(value) ? value : stops[0][0];
  let i = 0;
  while (i < stops.length - 1 && v > stops[i + 1][0]) i++;
  const a = stops[i];
  const b = stops[Math.min(stops.length - 1, i + 1)];
  const raw =
    a[0] === b[0] ? 0 : (v - a[0]) / Math.max(1e-6, b[0] - a[0]);
  const t = Math.min(1, Math.max(0, raw));
  out[o] = (a[1] + (b[1] - a[1]) * t) | 0;
  out[o + 1] = (a[2] + (b[2] - a[2]) * t) | 0;
  out[o + 2] = (a[3] + (b[3] - a[3]) * t) | 0;
  out[o + 3] = alpha;
}

// ───────────────────────────────────────────────────────────────────────────
// Derived 2D fields (see src/sim/viewCatalog.ts for provenance and formulas)
// ───────────────────────────────────────────────────────────────────────────

/** Cloud and rain are treated as "present" above this mixing ratio (kg/kg). */
const CLOUD_THRESHOLD = 1e-4;
/** Echo top uses this radar-equivalent threshold. */
const ECHO_TOP_DBZ = 18;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Index of the model level whose base pressure is closest to `pPa`. */
function pressureLevelK(f: SimFields, pPa: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let k = 0; k < f.p0.length; k++) {
    const d = Math.abs(f.p0[k] - pPa);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}

/** Surface temperature / dewpoint (°C) from the lowest model level. */
function surfaceTdC(f: SimFields, id: number, p0: number): number {
  const qv = Math.max(0, f.qv[id]);
  if (qv <= 1e-12) return -80;
  return dewpointFromE(Math.max(1, (qv * p0) / (0.622 + qv)));
}

function packSurfaceRh(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const p = f.p0[k];
      const T = TFromTheta(f.theta[id], p);
      const qs = qsat(T, p);
      const rh = qs > 1e-12 ? (Math.max(0, f.qv[id]) / qs) * 100 : 0;
      lerpStops(clamp(rh, 0, 100), RH_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

function packSurfaceThetaE(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const p = f.p0[k];
      const T = TFromTheta(f.theta[id], p);
      const qv = Math.max(0, f.qv[id]);
      const thetaE = f.theta[id] * Math.exp((LV * qv) / (CP * Math.max(T, 1)));
      lerpStops(
        clamp(thetaE, 300, 380),
        THETAE_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** LCL from the surface parcel: 125 m per °C of T−Td (rough estimate). */
function packLcl(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const id = grid.idx(i, j, k);
      const p = f.p0[k];
      const tC = TFromTheta(f.theta[id], p) - 273.15;
      const tdC = surfaceTdC(f, id, p);
      const lcl = clamp(125 * (tC - tdC), 0, 4000);
      lerpStops(lcl, LCL_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/** Column water vapour: Σ ρ·qv·dz. 1 kg/m² = 1 mm of precipitable water. */
function packPwat(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let pw = 0;
      const k0 = Math.min(nz - 1, columnBaseK(nx, i, j));
      for (let k = k0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        pw += f.rho0[k] * Math.max(0, f.qv[id]) * dz;
      }
      lerpStops(clamp(pw, 0, 70), PWAT_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

function packTempAt(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  pPa: number,
): void {
  const { nx, ny } = grid;
  const k = pressureLevelK(f, pPa);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id = grid.idx(i, j, k);
      tempToRgba(
        TFromTheta(f.theta[id], f.p0[k]) - 273.15,
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

function packDewAt(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  pPa: number,
): void {
  const { nx, ny } = grid;
  const k = pressureLevelK(f, pPa);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id = grid.idx(i, j, k);
      dewToRgba(
        surfaceTdC(f, id, f.p0[k]),
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

function packWindAt(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  pPa: number,
): void {
  const { nx, ny } = grid;
  const k = pressureLevelK(f, pPa);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const spd = Math.hypot(
        grid.uCenter(f.u, i, j, k),
        grid.vCenter(f.v, i, j, k),
      );
      lerpStops(
        clamp(spd, 0, 40),
        SHEAR_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Meteorological direction the surface wind blows FROM. Calm is dark. */
function packWindDirection(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const u = grid.uCenter(f.u, i, j, 0);
      const v = grid.vCenter(f.v, i, j, 0);
      const { dir, spd } = spdDirFromUv(u, v);
      const o = mapPix(i, j, nx, ny);
      if (spd < 0.1) {
        out[o] = MAP_BG[1];
        out[o + 1] = MAP_BG[2];
        out[o + 2] = MAP_BG[3];
        out[o + 3] = 255;
      } else {
        lerpStops(dir, WDIR_STOPS, out, o, 255);
      }
    }
  }
}

function packColumnMaxW(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let wMax = 0;
      for (let k = 0; k < nz; k++) {
        const w = grid.wCenter(f.w, i, j, k);
        if (w > wMax) wMax = w;
      }
      lerpStops(
        clamp(wMax, 0, 40),
        WMAX_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Bulk shear between surface and height zM from the base-state sounding (uniform). */
function packBulkShear(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  zM: number,
): void {
  const { nx, ny, nz, dz } = grid;
  const k1 = Math.min(nz - 1, Math.max(0, Math.round(zM / Math.max(dz, 1))));
  const shear = Math.hypot(f.u0[k1] - f.u0[0], f.v0[k1] - f.v0[0]);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      lerpStops(
        clamp(shear, 0, 40),
        SHEAR_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** 0–6 km bulk shear from the base-state sounding (uniform in x/y). */
function packBulkShear06(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  packBulkShear(grid, f, out, 6000);
}

function packVerticalVelocityAt(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  zM: number,
): void {
  const { nx, ny, nz, dz } = grid;
  const k = Math.min(nz - 2, Math.max(0, Math.round(zM / Math.max(dz, 1))));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      divergingToRgba(
        clamp(grid.wCenter(f.w, i, j, k), -15, 15),
        -15,
        15,
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

/** Horizontal wind convergence at the surface: −(∂u/∂x + ∂v/∂y) × 10⁴. */
function packSurfaceConvergence(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  convergentPositive = true,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      const duDx =
        (grid.uCenter(f.u, ip, j, k) - grid.uCenter(f.u, im, j, k)) /
        Math.max(1e-3, (ip - im) * dx);
      const dvDy =
        (grid.vCenter(f.v, i, jp, k) - grid.vCenter(f.v, i, jm, k)) /
        Math.max(1e-3, (jp - jm) * dy);
      const conv = -(duDx + dvDy) * 1e4;
      const val = convergentPositive ? conv : -conv;
      divergingToRgba(
        clamp(val, -20, 20),
        -20,
        20,
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}


/** Relative vorticity at the surface: ∂v/∂x − ∂u/∂y, × 10⁴. */
function packSurfaceVorticity(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      const dvDx =
        (grid.vCenter(f.v, ip, j, k) - grid.vCenter(f.v, im, j, k)) /
        Math.max(1e-3, (ip - im) * dx);
      const duDy =
        (grid.uCenter(f.u, i, jp, k) - grid.uCenter(f.u, i, jm, k)) /
        Math.max(1e-3, (jp - jm) * dy);
      const zeta = (dvDx - duDy) * 1e4;
      divergingToRgba(
        clamp(zeta, -20, 20),
        -20,
        20,
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

/** Surface moisture convergence: −∇·(qv·V), scaled to 10⁻⁶ kg kg⁻¹ s⁻¹. */
function packMoistureConvergence(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
): void {
  const { nx, ny, nz, dx, dy } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = Math.min(nz - 1, columnBaseK(nx, i, j));
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      const qip = Math.max(0, f.qv[grid.idx(ip, j, k)]);
      const qim = Math.max(0, f.qv[grid.idx(im, j, k)]);
      const qjp = Math.max(0, f.qv[grid.idx(i, jp, k)]);
      const qjm = Math.max(0, f.qv[grid.idx(i, jm, k)]);
      const dquDx =
        (qip * grid.uCenter(f.u, ip, j, k) -
          qim * grid.uCenter(f.u, im, j, k)) /
        Math.max(1e-3, (ip - im) * dx);
      const dqvDy =
        (qjp * grid.vCenter(f.v, i, jp, k) -
          qjm * grid.vCenter(f.v, i, jm, k)) /
        Math.max(1e-3, (jp - jm) * dy);
      const mconv = -(dquDx + dqvDy) * 1e6;
      divergingToRgba(
        clamp(mconv, -30, 30),
        -30,
        30,
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

/**
 * 2–5 km updraft helicity: ∫ w·ζ dz over the 2–5 km layer, updrafts only.
 * This is a storm-scale diagnostic, not an observed rotation measurement.
 */
function packUpdraftHelicity(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
): void {
  const { nx, ny, nz, dz, dx, dy } = grid;
  const k0 = Math.max(1, Math.floor(2000 / Math.max(dz, 1)));
  const k1 = Math.min(nz - 2, Math.ceil(5000 / Math.max(dz, 1)));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const ip = Math.min(nx - 1, i + 1);
      const im = Math.max(0, i - 1);
      const jp = Math.min(ny - 1, j + 1);
      const jm = Math.max(0, j - 1);
      let uh = 0;
      for (let k = k0; k <= k1; k++) {
        const w = grid.wCenter(f.w, i, j, k);
        if (w <= 0) continue;
        const dvDx =
          (grid.vCenter(f.v, ip, j, k) - grid.vCenter(f.v, im, j, k)) /
          Math.max(1e-3, (ip - im) * dx);
        const duDy =
          (grid.uCenter(f.u, i, jp, k) - grid.uCenter(f.u, i, jm, k)) /
          Math.max(1e-3, (jp - jm) * dy);
        uh += w * (dvDx - duDy) * dz;
      }
      lerpStops(
        clamp(uh, 0, 300),
        UH_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Height (m) of the highest level containing cloud or rain water. */
function packCloudTop(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let top = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        if (f.qc[id] +
          f.qr[id] +
          f.qi[id] +
          f.qs[id] +
          f.qg[id] +
          f.qh[id] >
          CLOUD_THRESHOLD) top = (k + 0.5) * dz;
      }
      lerpStops(
        clamp(top, 0, 15000),
        TOP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Height (m) of the lowest level containing cloud or rain water. */
function packCloudBase(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let base = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        if (f.qc[id] +
          f.qr[id] +
          f.qi[id] +
          f.qs[id] +
          f.qg[id] +
          f.qh[id] >
          CLOUD_THRESHOLD) {
          base = (k + 0.5) * dz;
          break;
        }
      }
      lerpStops(
        clamp(base, 0, 15000),
        TOP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Fraction of column levels that carry cloud or rain water. */
function packCloudFraction(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let n = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        if (f.qc[id] +
          f.qr[id] +
          f.qi[id] +
          f.qs[id] +
          f.qg[id] +
          f.qh[id] >
          CLOUD_THRESHOLD) n++;
      }
      const frac = (n / Math.max(1, nz)) * 100;
      lerpStops(frac, CFR_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/** Column-max cloud liquid-water content (g/kg). Ice is not modelled. */
function packCloudLwc(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let lwc = 0;
      for (let k = 0; k < nz; k++) {
        const qc = Math.max(0, f.qc[grid.idx(i, j, k)]);
        if (qc > lwc) lwc = qc;
      }
      lerpStops(
        clamp(lwc * 1000, 0, 6),
        CLWC_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Column-integrated cloud liquid water (g/m²). */
function packLiquidWaterPath(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let lwp = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        lwp += f.rho0[k] * Math.max(0, f.qc[id]) * dz * 1000;
      }
      lerpStops(
        clamp(lwp, 0, 1200),
        LWP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Reflectivity at a fixed height (used for the 1 km product). */
function packReflectivityAt(
  grid: Grid3D,
  f: SimFields,
  out: Uint8Array,
  zM: number,
): void {
  const { nx, ny, nz, dz } = grid;
  const k = Math.min(nz - 1, Math.max(0, Math.round(zM / Math.max(dz, 1))));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id = grid.idx(i, j, k);
      const w = grid.wCenter(f.w, i, j, k);
      dbzToRgba(
        reflectivityDbz(
          f.qr[id],
          f.qc[id],
          w,
          coldReflectivityMass(f, id),
        ),
        out,
        mapPix(i, j, nx, ny),
      );
    }
  }
}

/** Highest level whose radar-equivalent reflectivity reaches 18 dBZ. */
function packEchoTop(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let top = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        const w = grid.wCenter(f.w, i, j, k);
        if (
          reflectivityDbz(
            f.qr[id],
            f.qc[id],
            w,
            coldReflectivityMass(f, id),
          ) >= ECHO_TOP_DBZ
        ) {
          top = (k + 0.5) * dz;
        }
      }
      lerpStops(
        clamp(top, 0, 15000),
        TOP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Vertically integrated liquid water (kg/m²). */
function packVil(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz, dz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let vil = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        vil +=
          f.rho0[k] *
          (Math.max(0, f.qr[id]) +
            Math.max(0, f.qi[id]) +
            Math.max(0, f.qs[id]) +
            Math.max(0, f.qg[id]) +
            Math.max(0, f.qh[id])) *
          dz;
      }
      lerpStops(clamp(vil, 0, 80), VIL_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/**
 * Precipitation-type categories. Positions match the legend gradient in
 * `MAP_PRODUCTS.preciptype` (0 none, 26 snow, 52 mixed, 78 rain, 100 hail).
 */
const PRECIP_TYPE_STOPS: RgbaStop[] = [
  [0, 20, 24, 32],
  [26, 60, 120, 224],
  [52, 176, 122, 216],
  [78, 56, 176, 96],
  [100, 220, 240, 255],
];

/** Surface precipitation rate (mm/h). */
function packPrecip(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const rate = Math.max(0, f.precipRate[i + j * nx] || 0);
      lerpStops(
        clamp(rate, 0, 60),
        PRECIP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Storm-total rain plus frozen accumulation (mm liquid equivalent). */
function packPaccum(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const mm = surfacePrecipMm(f, s);
      lerpStops(clamp(mm, 0, 100), ACCUM_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/** Fresh-snow depth on the ground (cm). 10:1 at 100 kg/m³. */
function packSnowAccum(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const cm = Math.max(0, f.snowDepth[i + j * nx] || 0) * 100;
      lerpStops(
        clamp(cm, 0, 40),
        SNOW_DEPTH_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Hail water that has reached the ground (mm liquid equivalent). */
function packHailAccum(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const mm = Math.max(0, (f.hailLying ?? f.hailAccum)[i + j * nx] || 0);
      lerpStops(
        clamp(mm, 0, 40),
        HAIL_ACCUM_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

function surfacePrecipMm(f: SimFields, s: number): number {
  return (
    Math.max(0, f.rainAccum[s] || 0) +
    Math.max(0, f.snowAccum[s] || 0) +
    Math.max(0, f.hailAccum[s] || 0)
  );
}

/** Column-max graupel mixing ratio (g/kg). */
function packGraupel(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let g = 0;
      for (let k = 0; k < nz; k++) {
        const qg = Math.max(0, f.qg[grid.idx(i, j, k)]);
        if (qg > g) g = qg;
      }
      lerpStops(
        clamp(g * 1000, 0, 3),
        GRAUPEL_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Column-max cloud ice plus snow mixing ratio (g/kg). */
function packSnowIce(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let s = 0;
      for (let k = 0; k < nz; k++) {
        const id = grid.idx(i, j, k);
        const q = Math.max(0, f.qi[id]) + Math.max(0, f.qs[id]);
        if (q > s) s = q;
      }
      lerpStops(
        clamp(s * 1000, 0, 6),
        SNOW_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/** Column-max hailstone diameter (mm). */
function packHailSize(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const size = largestHail(grid, f, updraftHelicity(grid, f));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      lerpStops(clamp(size[i + nx * j], 0, 120), HAIL_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/** Mean vertical vorticity of the lowest kilometre, where a tornado takes its spin from. */
function packLowRotation(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny } = grid;
  const zeta = lowLevelRotation(grid, f);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      divergingToRgba(clamp(zeta[i + nx * j] * 1e3, -6, 6), -6, 6, out, mapPix(i, j, nx, ny));
    }
  }
}

/**
 * Mean sea-level pressure from the surface perturbation, hydrostatically
 * reduced to z = 0 and combined with the synoptic high/low pattern.
 */
function packMslp(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, dz } = grid;
  const gOverR = 9.80665 / 287.05;
  const xDen = Math.max(1, nx - 1);
  const yDen = Math.max(1, ny - 1);
  for (let j = 0; j < ny; j++) {
    const yn = j / yDen;
    for (let i = 0; i < nx; i++) {
      const k = columnBaseK(nx, i, j);
      const s = grid.idx(i, j, k);
      const p0 = f.p0[k];
      const rho0 = f.rho0[k];
      const zSfc = (k + 0.5) * dz;
      const pSfc = p0 + rho0 * f.p[s];
      const tV =
        TFromTheta(f.theta[s], p0) * (1 + 0.608 * Math.max(0, f.qv[s]));
      const reduced = pSfc * Math.exp((gOverR * zSfc) / Math.max(180, tV));
      const hpa = reduced / 100 + surfacePressureBiasHpa(i / xDen, yn);
      lerpStops(
        clamp(hpa, 980, 1040),
        MSLP_STOPS,
        out,
        mapPix(i, j, nx, ny),
        255,
      );
    }
  }
}

/**
 * Surface precipitation type. Uses the lowest precipitating level to decide
 * whether the column is delivering snow, a rain/snow mix, graupel/sleet,
 * rain, or hail.
 */
function packPrecipType(grid: Grid3D, f: SimFields, out: Uint8Array): void {
  const { nx, ny, nz } = grid;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const s = i + j * nx;
      const rate = Math.max(0, f.precipRate[s] || 0);
      const accum = surfacePrecipMm(f, s);
      const code = precipTypeCode(grid, f, i, j, nz, rate, accum);
      lerpStops(code * 26, PRECIP_TYPE_STOPS, out, mapPix(i, j, nx, ny), 255);
    }
  }
}

/** 0 none, 1 snow, 2 mixed, 3 rain, 4 hail — on the legend's 0–100 scale. */
function precipTypeCode(
  grid: Grid3D,
  f: SimFields,
  i: number,
  j: number,
  nz: number,
  rate: number,
  accum: number,
): number {
  if (rate < 0.05 && accum < 0.01) return 0;

  let kLow = -1;
  for (let k = 0; k < nz; k++) {
    const id = grid.idx(i, j, k);
    if (
      f.qr[id] + f.qi[id] + f.qs[id] + f.qg[id] + f.qh[id] >
      1e-5
    ) {
      kLow = k;
      break;
    }
  }
  const s = i + j * grid.nx;
  const tSfc = TFromTheta(f.theta[s], f.p0[0]) - 273.15;

  let hailMM = 0;
  for (let k = 0; k < nz; k++) {
    const id = grid.idx(i, j, k);
    const qh = Math.max(0, f.qh[id]);
    if (qh > 0) {
      const mm = hailMaxDiameter(qh, f.rho0[k]) * 1000;
      if (mm > hailMM) hailMM = mm;
    }
  }
  if (hailMM >= 10) return 4;

  if (kLow >= 0) {
    const id = grid.idx(i, j, kLow);
    const liquid = Math.max(0, f.qr[id]);
    const frozen =
      Math.max(0, f.qi[id]) +
      Math.max(0, f.qs[id]) +
      Math.max(0, f.qg[id]) +
      Math.max(0, f.qh[id]);
    const rimed = Math.max(0, f.qg[id]) + Math.max(0, f.qh[id]);
    if (rimed > liquid + frozen * 0.5 && tSfc < 8) return 2;
    if (frozen > liquid * 1.5 && tSfc <= 1) return 1;
    if (frozen > liquid && tSfc <= 3) return 2;
  }

  if (tSfc <= 0.5) return 1;
  if (tSfc <= 3) return 2;
  return 3;
}
