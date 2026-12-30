/**
 * How the simulated cloud looks from above and how much sunlight it lets through.
 * Extinction per g/m² of water follows from typical sizes: 10 µm droplets, 40 µm
 * crystals, millimetre flakes, drops and pellets.
 */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { TFromTheta } from "./thermo";

const VISIBLE = { liquid: 0.15, ice: 0.04, snow: 0.01, coarse: 0.003 };
/** Absorption in the 11 µm window, about half the visible extinction or more. */
const INFRARED = { liquid: 0.13, ice: 0.03, snow: 0.006, coarse: 0.002 };

function depthOf(f: SimFields, id: number, grams: number, k: typeof VISIBLE): number {
  return Math.max(
    0,
    grams * (k.liquid * f.qc[id] + k.ice * f.qi[id] + k.snow * f.qs[id] + k.coarse * (f.qr[id] + f.qg[id] + f.qh[id])),
  );
}

/** Visible optical depth of one cell. `grams`: air above a square metre of it, g. */
export function visibleDepth(f: SimFields, id: number, grams: number): number {
  return depthOf(f, id, grams, VISIBLE);
}

/** Visible optical depth of every column, and the height (m) one optical depth into the cloud from above. */
export function cloudDepth(grid: Grid3D, f: SimFields): { depth: Float32Array; top: Float32Array } {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  const depth = new Float32Array(nxny);
  const top = new Float32Array(nxny);
  for (let k = nz - 1; k >= 0; k--) {
    const grams = f.rho0[k] * lv.h[k] * 1000;
    for (let c = 0; c < nxny; c++) {
      const tau = depthOf(f, c + k * nxny, grams, VISIBLE);
      if (!(tau > 0)) continue;
      if (depth[c] < 1) top[c] = lv.faceHeight(k + (depth[c] + tau >= 1 ? Math.min(1, 1 - (1 - depth[c]) / tau) : 0));
      depth[c] += tau;
    }
  }
  return { depth, top };
}

/** Share of sunlight a cloud of this optical depth sends back (two-stream). */
export function cloudAlbedo(depth: number): number {
  return depth / (13 + depth);
}

/** Temperature (°C) an infrared satellite sees: the cloud top where it is thick, the ground through thin cloud. */
export function brightnessTemperature(grid: Grid3D, f: SimFields): Float32Array {
  const { nx, ny, nz, lv } = grid;
  const nxny = nx * ny;
  const out = new Float32Array(nxny);
  for (let c = 0; c < nxny; c++) {
    let through = 1;
    let sum = 0;
    for (let k = nz - 1; k >= 0 && through > 0.01; k--) {
      const id = c + k * nxny;
      const tau = depthOf(f, id, f.rho0[k] * lv.h[k] * 1000, INFRARED);
      if (tau <= 1e-5) continue;
      const kept = Math.exp(-tau);
      sum += through * (1 - kept) * (TFromTheta(f.theta[id], f.p0[k]) - 273.15);
      through *= kept;
    }
    const ground = f.t2m ? f.t2m[c] : TFromTheta(f.theta[c], f.p0[0]);
    out[c] = sum + through * (ground - 273.15);
  }
  return out;
}
