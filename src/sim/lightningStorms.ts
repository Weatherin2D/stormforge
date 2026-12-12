import type { Grid3D } from "./Grid3D";
import type { LightningCandidate } from "./FluidSolver";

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

/**
 * Storm flash rate from the lightning-product peak.
 * Weak electrified storms stay sparse; high product responses become continuous.
 */
export function stormFlashRate(productPeak: number): number {
  if (productPeak < 0.4) return 0;
  const t = Math.min(1, productPeak / 30);
  const base = 0.55 + 42 * Math.pow(t, 1.25);
  const extreme = Math.max(0, productPeak - 30) * 1.4;
  return Math.min(90, base + extreme);
}

/** Cluster electrified columns into storms and give each storm one flash rate. */
export function assignStormLightning(
  grid: Grid3D,
  raw: LightningCandidate[],
  memory: StormLightningMemory[],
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
      if (seen[start] || product[start] < 0.4) continue;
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
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (!di && !dj) continue;
            const ni = ci + di;
            const nj = cj + dj;
            if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
            const nij = ni + nj * nx;
            if (seen[nij] || product[nij] < 0.4) continue;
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
