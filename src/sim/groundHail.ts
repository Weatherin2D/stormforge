import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { LF, N0H, RHO_H, hailFallSpeed } from "./coldMicrophysics";
import { TFromTheta } from "./thermo";

/** Smaller ice than this is not hail. Traces melting inside rain stay below it. */
export const HAIL_MIN_MM = 5;
/** Largest stone the picture's ground cover can say, mm. */
export const HAIL_FULL_MM = 120;
/** Stones thinner than this are gone, mm. */
const GONE_MM = 1.5;
/** With less of the falling ice in real stones than this, it is ice melting in rain, not a hail shaft. */
const SHAFT = 0.25;
/** A hail shaft holds at least this much ice for each kg of its rain. */
const SHAFT_SHARE = 0.1;
/** Less of the ground hidden than this is as good as none. */
const GONE_SHARE = 0.003;
/** Longest time one look at the falling hail may stand for, s. */
const MAX_FALL = 120;
/** Heat a 1 cm stone takes from the light wind among the grass, W/m²/K. */
const EXCHANGE = 23;
/** Warming by vapour condensing on the ice, as K of air temperature per Pa. */
const CONDENSE = 0.0155;
/** Fall speed of steady rain, m/s. */
const RAIN_FALL = 6;
/** Overhead sun taken in by the whole surface of a white stone, W/m². */
const SUN = 130;

/** Diameter that holds most of the mass, mm. Even among giant stones most of the hail is small. */
export function typicalStone(largest: number): number {
  return (0.62 * largest) / (1 + largest / 40);
}

/** Share of `content` kg/m³ of falling ice that is in stones of 5 mm or more, for the sizes the solvers assume. */
export function stoneShare(content: number): number {
  if (!(content > 0)) return 0;
  const x = HAIL_MIN_MM * 1e-3 * ((Math.PI * RHO_H * N0H) / content) ** 0.25;
  return Math.exp(-x) * (1 + x + (x * x) / 2 + (x * x * x) / 6);
}

/** Heat reaching the surface of a stone lying on the ground, W/m². */
export function meltHeat(tC: number, vapour: number, sun: number, rain: number, dMm: number): number {
  const h = EXCHANGE * Math.sqrt(10 / Math.max(3, dMm));
  // Dry air can keep ice cold above 0 °C, because some of it evaporates.
  const air = h * (tC + CONDENSE * (vapour - 611));
  // Rain runs over the stones and leaves its warmth. A quarter of a ball faces the sky.
  return air + SUN * sun + 0.25 * 4187 * rain * Math.max(0, tC);
}

/** Share of the ground hidden by `mass` kg/m² of stones of `mm`. */
export function hailCover(mass: number, mm: number): number {
  if (!(mass > 0) || !(mm > 0)) return 0;
  return 1 - Math.exp((-1.5 * mass) / (RHO_H * mm * 1e-3));
}

/** What lies on the ground, on a map that has travelled `di`, `dj` cells over it. */
export function shiftMap(a: Float32Array, nx: number, ny: number, di: number, dj: number, wrap: boolean): Float32Array<ArrayBuffer> {
  const out = new Float32Array(a.length);
  for (let j = 0; j < ny; j++) {
    let sj = j + dj;
    if (wrap) sj = ((sj % ny) + ny) % ny;
    if (sj < 0 || sj >= ny) continue;
    for (let i = 0; i < nx; i++) {
      let si = i + di;
      if (wrap) si = ((si % nx) + nx) % nx;
      if (si >= 0 && si < nx) out[i + j * nx] = a[si + sj * nx];
    }
  }
  return out;
}

/**
 * The hail lying on the ground: how much, and how big the stones are.
 *
 * It is worked out from the falling hail of either solver, so painted land and
 * the graphics card behave alike. Only real stones count, never the traces of
 * ice in rain. The layer belongs to the ground: a map that travels with a storm
 * leaves its hail behind.
 */
export class GroundHail {
  nx = 0;
  ny = 0;
  /** Ice on the ground, kg/m² (mm of water). */
  mass = new Float32Array(0);
  /** Stone size that holds most of the mass, and the largest stone, mm. */
  typical = new Float32Array(0);
  largest = new Float32Array(0);
  /** How far the map has gone past the layer's corner, in cells (at most half). */
  offI = 0;
  offJ = 0;
  private time = NaN;
  private cornerI = 0;
  private cornerJ = 0;

  clear(): void {
    this.nx = this.ny = 0;
    this.time = NaN;
  }

  /** `sizes`: largest stone in the air of each column, mm. `east`, `north`: the map's corner over the ground, m. `openK`: lowest open level over painted land. */
  observe(
    grid: Grid3D,
    f: SimFields,
    sizes: Float32Array,
    time: number,
    /** Sine of the sun's height, 0 at night: one for the whole map, or by column. */
    sunFrac: number | ((s: number) => number),
    east = 0,
    north = 0,
    openK: ArrayLike<number> | null = null,
  ): void {
    const { nx, ny, nz, lv } = grid;
    const nxy = nx * ny;
    if (this.nx !== nx || this.ny !== ny || time < this.time) {
      this.nx = nx;
      this.ny = ny;
      this.mass = new Float32Array(nxy);
      this.typical = new Float32Array(nxy);
      this.largest = new Float32Array(nxy);
      this.cornerI = Math.round(east / grid.dx);
      this.cornerJ = Math.round(north / grid.dy);
      this.time = time;
    }
    this.follow(grid, east / grid.dx, north / grid.dy);
    const dt = time - this.time;
    this.time = time;
    if (!(dt > 0)) return;
    const fall = Math.min(dt, MAX_FALL);
    const { mass, typical, largest } = this;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const ij = i + j * nx;
        const lying = mass[ij] > 0;
        const size = sizes[ij];
        if (!lying && size < HAIL_MIN_MM) continue;
        const k0 = openK ? Math.min(nz - 1, openK[ij]) : 0;
        const id = ij + nxy * k0;
        const rho = f.rho0[k0];
        if (lying) {
          const sun = Math.max(0, Math.min(1, typeof sunFrac === "number" ? sunFrac : sunFrac(ij)));
          let path = 0;
          if (sun > 0) {
            // Nothing gets through more than a kilogram of cloud per square metre.
            for (let k = k0; k < nz && path < 1; k++) {
              const c = ij + nxy * k;
              path += (f.qc[c] + f.qi[c] + 0.5 * (f.qs[c] + f.qg[c])) * f.rho0[k] * lv.h[k];
            }
          }
          const p = f.p0[k0];
          const heat = meltHeat(
            TFromTheta(f.theta[id], p) - 273.15,
            (f.qv[id] * p) / (0.622 + f.qv[id]),
            sun * Math.exp(-path / 0.2),
            f.qr[id] * rho * RAIN_FALL,
            typical[ij],
          );
          if (heat > 0) this.melt(ij, (2000 * heat * dt) / (RHO_H * LF));
        }
        if (size < HAIL_MIN_MM || f.qh[id] < SHAFT_SHARE * f.qr[id]) continue;
        const real = stoneShare(f.qh[id] * rho);
        if (real < SHAFT) continue;
        const landed = real * f.qh[id] * rho * hailFallSpeed(f.qh[id], rho) * fall;
        const all = mass[ij] + landed;
        typical[ij] = (typical[ij] * mass[ij] + typicalStone(size) * landed) / all;
        mass[ij] = all;
        largest[ij] = Math.max(largest[ij], size);
      }
    }
  }

  /** Every stone loses the same thickness, so small ones go first. Side by side they shelter each other, and in a thick layer only the top melts. */
  private melt(ij: number, thin: number): void {
    const d = this.typical[ij];
    const crowd = Math.max(1, (3 * 1500 * this.mass[ij]) / (RHO_H * d));
    const loss = thin / crowd;
    const big = this.largest[ij] - loss;
    const left = d - loss;
    if (big < GONE_MM || left <= 0.1 * d || hailCover(this.mass[ij], d) < GONE_SHARE) {
      this.mass[ij] = this.typical[ij] = this.largest[ij] = 0;
      return;
    }
    this.mass[ij] *= (left / d) ** 3;
    // What is left over are the bigger stones.
    this.typical[ij] = Math.max(left, 0.8 * typicalStone(big));
    this.largest[ij] = big;
  }

  /** Move the layer by whole cells when the map has travelled over the ground. */
  private follow(grid: Grid3D, ci: number, cj: number): void {
    const di = Math.round(ci) - this.cornerI;
    const dj = Math.round(cj) - this.cornerJ;
    this.cornerI += di;
    this.cornerJ += dj;
    this.offI = ci - this.cornerI;
    this.offJ = cj - this.cornerJ;
    if (!di && !dj) return;
    const move = (a: Float32Array) => shiftMap(a, this.nx, this.ny, di, dj, grid.wrap);
    this.mass = move(this.mass);
    this.typical = move(this.typical);
    this.largest = move(this.largest);
  }

  /** Write size (B) and covered share (A) into the ground cover, south row first. */
  pack(out: Uint8Array): void {
    const n = this.nx * this.ny;
    if (out.length < n * 4) return;
    for (let s = 0; s < n; s++) {
      const on = this.mass[s] > 0;
      out[s * 4 + 2] = on ? Math.min(255, Math.ceil((255 * this.largest[s]) / HAIL_FULL_MM)) : 0;
      out[s * 4 + 3] = on ? Math.round(255 * hailCover(this.mass[s], this.typical[s])) : 0;
    }
  }
}
