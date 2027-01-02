import { poisson } from "./flashSpawn";
import type { Grid3D } from "./Grid3D";
import type { LightningCandidate } from "./FluidSolver";
import type { SimFields } from "./InitFromSounding";
import { columnBaseK } from "./surface";
import { exnerFromP } from "./thermo";

export interface StormLightningMemory {
  x: number;
  y: number;
  rate: number;
}

export interface StormLightningAssign {
  candidates: LightningCandidate[];
  product: Float32Array;
  memory: StormLightningMemory[];
}

/** Lowest storm flash rate worth showing, per minute. */
const MIN_RATE = 0.4;
/** Graupel plus hail needed among ice crystals at -10 to -25 C to charge a cloud, kg/kg. */
const CHARGING_GRAUPEL = 5e-4;

/**
 * Flash rate of every thunderstorm, in flashes per minute.
 *
 * Clouds charge when graupel collides with ice crystals in supercooled air, so
 * a cloud without both there is not a thunderstorm however strong its updraft
 * or rain. The rate is the lightning threat of McCaul et al. (2009): graupel
 * carried up through the -15 C level, with a small share from the total ice,
 * added up over the storm. The hottest column holds the whole storm's rate and
 * the others are scaled to it.
 */
export function thunderstormFlashRates(grid: Grid3D, f: SimFields): Float32Array {
  const { nx, ny, nz, dx, dy, lv } = grid;
  const nxny = nx * ny;
  const threat = new Float32Array(nxny);
  const graupel = new Float32Array(nxny);
  // Layer by layer, as the fields lie in memory: going up one column at a time is several times slower.
  const ice = new Float64Array(nxny);
  const flux = new Float64Array(nxny).fill(-1);
  const floor = Int32Array.from({ length: nxny }, (_, ij) => columnBaseK(nx, ij % nx, Math.floor(ij / nx)));
  const { qg, qh, qi, qs, w, theta } = f;
  for (let k = 0; k < nz; k++) {
    const exner = exnerFromP(f.p0[k]);
    const rho = f.rho0[k];
    const h = lv.h[k];
    const row = k * nxny;
    for (let ij = 0; ij < nxny; ij++) {
      if (k < floor[ij]) continue;
      const id = ij + row;
      const rimer = qg[id] + qh[id];
      const crystals = qi[id] + qs[id];
      ice[ij] += rho * (rimer + crystals) * h;
      const tc = theta[id] * exner - 273.15;
      if (flux[ij] < 0 && tc <= -15) {
        flux[ij] = Math.max(0, 0.5 * (w[id] + w[id + nxny])) * rimer * 1000;
      }
      if (tc <= -10 && tc >= -25 && crystals > 1e-5 && rimer > graupel[ij]) graupel[ij] = rimer;
    }
  }
  // Flashes per 5 minutes and km2.
  for (let ij = 0; ij < nxny; ij++) {
    threat[ij] = 0.95 * 0.042 * Math.max(0, flux[ij]) + 0.05 * 0.2 * ice[ij];
  }

  const out = new Float32Array(nxny);
  const seen = new Uint8Array(nxny);
  // Coarse cells average a storm core with the clear air around it.
  const needed = CHARGING_GRAUPEL * Math.min(1, 2000 / Math.max(dx, dy));
  const perCell = (dx * dy) / 1e6 / 5;
  for (let start = 0; start < nxny; start++) {
    if (seen[start] || threat[start] < 0.01) continue;
    const cells = [start];
    seen[start] = 1;
    let sum = 0;
    let peak = 0;
    let core = 0;
    for (let n = 0; n < cells.length; n++) {
      const ij = cells[n];
      sum += threat[ij] * perCell;
      peak = Math.max(peak, threat[ij]);
      core = Math.max(core, graupel[ij]);
      const ci = ij % nx;
      const cj = (ij / nx) | 0;
      for (let nj = Math.max(0, cj - 1); nj <= Math.min(ny - 1, cj + 1); nj++) {
        for (let ni = Math.max(0, ci - 1); ni <= Math.min(nx - 1, ci + 1); ni++) {
          const nij = ni + nj * nx;
          if (seen[nij] || threat[nij] < 0.01) continue;
          seen[nij] = 1;
          cells.push(nij);
        }
      }
    }
    const rate = stormFlashRate(sum);
    if (core < needed || rate <= 0) continue;
    for (const ij of cells) out[ij] = (rate * threat[ij]) / peak;
  }
  return out;
}

/**
 * Roll which columns flash within dt wall seconds. A storm's rate belongs to the
 * whole storm, so its columns share it by how active each one is. A column can
 * flash more than once.
 */
export function rollStormFlashes(candidates: LightningCandidate[], dt: number): LightningCandidate[] {
  const total = new Map<number, number>();
  for (const c of candidates) total.set(c.stormId, (total.get(c.stormId) ?? 0) + c.product);
  return candidates.flatMap((c) => {
    const share = c.product / Math.max(1e-9, total.get(c.stormId) ?? 0);
    return Array<LightningCandidate>(poisson(((c.rate * share) / 60) * dt)).fill(c);
  });
}

/**
 * Storm flash rate (flashes per minute) read straight off the "Lightning
 * hotspots" product: the storm flashes as often as its hottest cell says.
 * The product already is a rate in /min, so there is no separate curve, and no
 * upper limit: violent storms reach several hundred a minute, as real ones do.
 */
export function stormFlashRate(productPeak: number): number {
  if (productPeak < MIN_RATE) return 0;
  return productPeak;
}

/**
 * Cluster electrified columns into storms and give each storm one flash rate. `apart`: how many columns lie from one
 * that was looked at to the next. Large maps skip some, and those that are left still belong together.
 */
export function assignStormLightning(
  grid: Grid3D,
  raw: LightningCandidate[],
  memory: StormLightningMemory[],
  apart = 1,
): StormLightningAssign {
  const { nx, ny } = grid;
  const product = new Float32Array(nx * ny);
  const byCell = new Map<number, LightningCandidate>();
  for (const hit of raw) {
    const ij = hit.i + hit.j * nx;
    const value = Math.max(hit.product || hit.rate, hit.rate);
    if (value > product[ij]) product[ij] = value;
    const prev = byCell.get(ij);
    if (!prev || value >= (prev.product || prev.rate)) byCell.set(ij, hit);
  }

  const seen = new Uint8Array(nx * ny);
  const storms: {
    id: number;
    cells: number[];
    peak: number;
    cx: number;
    cy: number;
  }[] = [];
  const stack: number[] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const start = i + j * nx;
      if (seen[start] || product[start] < MIN_RATE) continue;
      const cells: number[] = [];
      let peak = 0;
      let sx = 0;
      let sy = 0;
      let wsum = 0;
      stack.length = 0;
      stack.push(start);
      seen[start] = 1;
      while (stack.length) {
        const ij = stack.pop()!;
        cells.push(ij);
        const v = product[ij];
        if (v > peak) peak = v;
        const ci = ij % nx;
        const cj = (ij / nx) | 0;
        sx += ci * v;
        sy += cj * v;
        wsum += v;
        for (let dj = -apart; dj <= apart; dj += apart) {
          for (let di = -apart; di <= apart; di += apart) {
            if (!di && !dj) continue;
            const ni = ci + di;
            const nj = cj + dj;
            if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
            const nij = ni + nj * nx;
            if (seen[nij] || product[nij] < MIN_RATE) continue;
            seen[nij] = 1;
            stack.push(nij);
          }
        }
      }
      storms.push({
        id: storms.length + 1,
        cells,
        peak,
        cx: wsum ? sx / wsum : i,
        cy: wsum ? sy / wsum : j,
      });
    }
  }

  const used = new Set<number>();
  const nextMemory: StormLightningMemory[] = [];
  const candidates: LightningCandidate[] = [];
  for (const storm of storms) {
    let rate = stormFlashRate(storm.peak);
    let best = -1;
    let bestD = 1e9;
    for (let m = 0; m < memory.length; m++) {
      if (used.has(m)) continue;
      const d = Math.hypot(memory[m].x - storm.cx, memory[m].y - storm.cy);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    if (best >= 0 && bestD <= 8) {
      used.add(best);
      rate = memory[best].rate * 0.65 + rate * 0.35;
    }
    nextMemory.push({ x: storm.cx, y: storm.cy, rate });
    for (const ij of storm.cells) {
      const hit = byCell.get(ij);
      if (!hit) continue;
      candidates.push({
        ...hit,
        stormId: storm.id,
        product: product[ij],
        rate,
      });
    }
  }

  return { candidates, product, memory: nextMemory };
}

/**
 * A sample of at most about `most` columns, for the thread that draws: under a sky full of storms there are tens of
 * thousands, and just handing them over would stop the picture. Every storm keeps its share, its rate and its most
 * active column. Each new copy of the fields brings another sample, so no place is left out for long.
 */
export function thinnedOut(candidates: LightningCandidate[], most: number, random: () => number = Math.random): LightningCandidate[] {
  if (candidates.length <= most) return candidates;
  const every = candidates.length / most;
  const out: LightningCandidate[] = [];
  // The columns of a storm lie one behind the other.
  for (let from = 0; from < candidates.length; ) {
    let to = from;
    let top = from;
    while (to < candidates.length && candidates[to].stormId === candidates[from].stormId) {
      if (candidates[to].product > candidates[top].product) top = to;
      to++;
    }
    out.push(candidates[top]);
    for (let at = from + random() * every; at < to; at += every) {
      const c = Math.floor(at);
      if (c !== top) out.push(candidates[c]);
    }
    from = to;
  }
  return out;
}
