import { getAdvanced, getToggles } from "./AdvancedSettings";
import { holdBoltInCloud, stepBoltAway } from "./boltScale";
import type { Grid3D } from "./Grid3D";
import {
  isCgKind,
  type LightningCandidate,
  type LightningKind,
  type LightningStrike,
} from "./FluidSolver";
import {
  assignStormLightning,
  rollStormFlashes,
  thunderstormFlashRates,
  type StormLightningMemory,
} from "./lightningStorms";
import type { SimFields } from "./InitFromSounding";
import { exnerFromP } from "./thermo";

/**
 * Display flashes for backends that do not keep a charge field (WebGPU).
 * Which clouds flash, and how often, comes from thunderstormFlashRates().
 */
export function sampleProxyLightning(
  grid: Grid3D,
  fields: SimFields,
  memory: StormLightningMemory[] = [],
  /** Rates of these fields, if they are known already. */
  rates: Float32Array | null = null,
): { candidates: LightningCandidate[]; product: Float32Array; memory: StormLightningMemory[] } {
  const tog = getToggles();
  if (!tog.enableLightning) {
    return {
      candidates: [],
      product: new Float32Array(grid.nx * grid.ny),
      memory: [],
    };
  }

  const { nx, ny, nz, dx, dy, lv } = grid;
  const nxny = nx * ny;
  const hits: LightningCandidate[] = [];
  const flashRate = rates ?? thunderstormFlashRates(grid, fields);
  const stride = nxny > 40_000 ? 2 : 1;
  const stepAway = (i: number, j: number, minCells: number, extra: number) =>
    stepBoltAway(i, j, nx, ny, dx, dy, minCells, extra);
  const exner = Float64Array.from({ length: nz }, (_, k) => exnerFromP(fields.p0[k]));
  const cloudyCell = (ii: number, jj: number, kk: number) => {
    const id = ii + nx * (jj + ny * kk);
    return (
      fields.qc[id] > 2.5e-5 ||
      fields.qi[id] + fields.qs[id] + fields.qg[id] + fields.qh[id] > 3e-5 ||
      fields.qr[id] > 2e-5
    );
  };
  const cloudyCol = (ii: number, jj: number) => {
    for (let kk = 1; kk < nz - 1; kk++) {
      if (cloudyCell(ii, jj, kk)) return true;
    }
    return false;
  };
  const cloudLevel = (ii: number, jj: number, prefer: number) => {
    let best = prefer;
    let bestD = 1e9;
    for (let kk = 1; kk < nz - 1; kk++) {
      if (!cloudyCell(ii, jj, kk)) continue;
      const d = Math.abs(kk - prefer);
      if (d < bestD) {
        best = kk;
        bestD = d;
      }
    }
    return best;
  };

  for (let j = 0; j < ny; j += stride) {
    for (let i = 0; i < nx; i += stride) {
      const ij = i + j * nx;
      const rate = flashRate[ij];
      if (rate < 0.4) continue;
      let shaft = 0;
      let topK = 1;
      let kMid = Math.max(1, lv.rung(0.4));
      let kTop = Math.max(kMid + 2, lv.rung(0.7));
      let wMax = 0;
      for (let k = 1; k < nz - 1; k++) {
        const id = ij + k * nxny;
        const ice = fields.qi[id] + fields.qs[id] + fields.qg[id] + fields.qh[id];
        const cond = fields.qc[id] + fields.qr[id] + ice;
        if (cond > 1e-4) topK = k;
        const T = fields.theta[id] * exner[k] - 273.15;
        if (T > -12) shaft += fields.qr[id] + fields.qg[id] + fields.qh[id];
        const ww = 0.5 * (fields.w[id] + fields.w[id + nxny]);
        if (ww > wMax) wMax = ww;
        if (ice > 2e-4 && k > kMid) kTop = k;
      }
      const score = rate / 3;

      let anvil = 0;
      const gate = tog.enableAnvilLightning ? 0.35 : 1e9;
      for (let dj = -stride; dj <= stride; dj += stride) {
        for (let di = -stride; di <= stride; di += stride) {
          if (!di && !dj) continue;
          const ni = i + di;
          const nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
          let nCold = 0;
          for (let k = kTop; k < Math.min(nz - 1, kTop + 4); k++) {
            const id = ni + nx * (nj + ny * k);
            nCold += fields.qi[id] + fields.qs[id] + fields.qg[id];
          }
          if (nCold > gate * 1e-4) anvil++;
        }
      }

      const cg = Math.max(0.2, getAdvanced().cgFraction);
      const wIc = tog.enableIC ? score * 0.16 : 0;
      const wNeg = tog.enableCG && shaft > 1e-4 ? score * 1.95 * cg : 0;
      const wPos = tog.enableCG && (anvil >= 1 || wMax < 12) ? score * 1.2 * cg : 0;
      const wSpi =
        tog.enableSpider && anvil >= 1 ? score * 1.45 * getAdvanced().anvilBias : 0;
      const tot = wIc + wNeg + wPos + wSpi;
      if (tot <= 0) continue;

      let r = Math.random() * tot;
      let kind: LightningKind = "ic";
      let polarity: 1 | -1 = 1;
      let k = kMid;
      let endI = i;
      let endJ = j;
      let endK = Math.max(kMid + 3, kTop, Math.min(nz - 2, topK));
      r -= wIc;
      if (r > 0) {
        r -= wNeg;
        if (r <= 0) {
          // Both are rare: a strike that breaks up into beads, or that the wind blows sideways between its strokes.
          const rare = Math.random();
          kind = rare < 0.03 ? "bead" : rare < 0.08 ? "ribbon" : "negcg";
          polarity = -1;
          k = kMid;
          endK = 1;
        } else {
          r -= wPos;
          if (r <= 0) {
            polarity = 1;
            k = Math.max(kTop, kMid + 4);
            endK = 1;
            if ((anvil >= 1 || wMax < 12) && Math.random() < 0.82) {
              kind = "anvil";
              const far = stepAway(i, j, 3, 4);
              endI = far.i;
              endJ = far.j;
            } else {
              kind = "poscg";
              const ground = stepAway(i, j, 1, 2);
              endI = ground.i;
              endJ = ground.j;
            }
          } else {
            kind = "spider";
            polarity = 1;
            k = Math.max(kTop, Math.min(nz - 2, topK));
            endK = k;
            const crawl = stepAway(i, j, 4, 5);
            endI = crawl.i;
            endJ = crawl.j;
          }
        }
      } else if (wMax > 10 && topK > kMid + 2 && Math.random() < 0.08) {
        kind = "ca";
        polarity = Math.random() < 0.5 ? 1 : -1;
        k = Math.max(kMid, Math.min(nz - 3, topK));
        endK = Math.min(nz - 2, k + 3 + Math.floor(Math.random() * 3));
        const air = stepAway(i, j, 1, 1);
        endI = air.i;
        endJ = air.j;
      } else {
        const icEnd = Math.random() < 0.62 ? stepAway(i, j, 2, 3) : stepAway(i, j, 1, 3);
        endI = icEnd.i;
        endJ = icEnd.j;
      }

      const held = holdBoltInCloud(i, j, endI, endJ, cloudyCol);
      endI = held.i;
      endJ = held.j;
      k = cloudLevel(i, j, k);
      if (!isCgKind(kind)) endK = cloudLevel(endI, endJ, endK);

      hits.push({
        i,
        j,
        k,
        endI,
        endJ,
        endK,
        kind,
        polarity,
        score,
        rate,
        stormId: 0,
        product: rate,
      });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  return assignStormLightning(grid, hits, memory, stride);
}

export function rollProxyLightning(
  grid: Grid3D,
  fields: SimFields,
  dt: number,
  rates: Float32Array | null = null,
): LightningStrike[] {
  if (dt <= 0) return [];
  const tog = getToggles();
  const { nz } = grid;
  const hits = rollStormFlashes(sampleProxyLightning(grid, fields, [], rates).candidates, dt);
  const out: LightningStrike[] = [];
  for (const hit of hits) {
    out.push({
      i: hit.i,
      j: hit.j,
      k: hit.k,
      kind: hit.kind,
      polarity: hit.polarity,
      endI: hit.endI,
      endJ: hit.endJ,
      endK: hit.endK,
    });
    if (
      tog.enableSprites &&
      (hit.kind === "poscg" || hit.kind === "anvil") &&
      hit.score > 6 &&
      Math.random() < 0.1
    ) {
      out.push({
        i: hit.i,
        j: hit.j,
        k: Math.min(nz - 2, hit.k),
        kind: "sprite",
        polarity: 1,
        endI: hit.i,
        endJ: hit.j,
        endK: nz - 2,
      });
    }
  }
  return out;
}
