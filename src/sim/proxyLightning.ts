import { getAdvanced, getToggles } from "./AdvancedSettings";
import type { Grid3D } from "./Grid3D";
import type { LightningCandidate, LightningKind, LightningStrike } from "./FluidSolver";
import { assignStormLightning, type StormLightningMemory } from "./lightningStorms";
import type { SimFields } from "./InitFromSounding";
import { TFromTheta } from "./thermo";

/**
 * Display flashes for backends that do not keep a charge field (WebGPU).
 * Rate comes from column ice, rain shaft, and updraft on the wall clock.
 */
export function sampleProxyLightning(
  grid: Grid3D,
  fields: SimFields,
  memory: StormLightningMemory[] = [],
): { candidates: LightningCandidate[]; product: Float32Array; memory: StormLightningMemory[] } {
  const tog = getToggles();
  if (!tog.enableLightning) {
    return {
      candidates: [],
      product: new Float32Array(grid.nx * grid.ny),
      memory: [],
    };
  }

  const { nx, ny, nz, dz } = grid;
  const nxny = nx * ny;
  const hits: LightningCandidate[] = [];
  const stride = nxny > 40_000 ? 2 : 1;
  const clampI = (v: number) => Math.max(0, Math.min(nx - 1, v));
  const clampJ = (v: number) => Math.max(0, Math.min(ny - 1, v));
  const stepAway = (i: number, j: number, minCells: number, extra: number) => {
    const cells = minCells + Math.floor(Math.random() * extra);
    const ang = Math.random() * Math.PI * 2;
    return {
      i: clampI(i + Math.round(Math.cos(ang) * cells)),
      j: clampJ(j + Math.round(Math.sin(ang) * cells)),
    };
  };

  for (let j = 0; j < ny; j += stride) {
    for (let i = 0; i < nx; i += stride) {
      const ij = i + j * nx;
      let cold = 0;
      let shaft = 0;
      let topK = 1;
      let kMid = Math.max(1, Math.floor(nz * 0.4));
      let kTop = Math.max(kMid + 2, Math.floor(nz * 0.7));
      let wMax = 0;
      for (let k = 1; k < nz - 1; k++) {
        const id = ij + k * nxny;
        const ice = fields.qi[id] + fields.qs[id] + fields.qg[id] + fields.qh[id];
        const cond = fields.qc[id] + fields.qr[id] + ice;
        if (cond > 1e-4) topK = k;
        cold += ice;
        const T = TFromTheta(fields.theta[id], fields.p0[k]) - 273.15;
        if (T > -12) shaft += fields.qr[id] + fields.qg[id] + fields.qh[id];
        const ww = 0.5 * (fields.w[id] + fields.w[id + nxny]);
        if (ww > wMax) wMax = ww;
        if (ice > 2e-4 && k > kMid) kTop = k;
      }
      const score = cold * 900 + shaft * 1400 + Math.max(0, wMax - 4) * 0.35;
      if (score < 0.55) continue;
      const rate = Math.min(32, 1.5 + score * 2.4);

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
      const wIc = tog.enableIC ? score * 1.3 : 0;
      const wNeg = tog.enableCG && shaft > 1e-4 ? score * 0.7 * cg : 0;
      const wPos = tog.enableCG && (anvil >= 1 || wMax < 12) ? score * 0.22 * cg : 0;
      const wSpi = tog.enableSpider && anvil >= 2 ? score * 0.35 * getAdvanced().anvilBias : 0;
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
          kind = Math.random() < 0.24 ? "bead" : "negcg";
          polarity = -1;
          k = kMid;
          endK = 1;
        } else {
          r -= wPos;
          if (r <= 0) {
            polarity = 1;
            k = Math.max(kTop, kMid + 4);
            endK = 1;
            if ((anvil >= 1 || wMax < 11) && Math.random() < 0.55) {
              kind = "anvil";
              const far = stepAway(i, j, 6, 8);
              endI = far.i;
              endJ = far.j;
            } else {
              kind = "poscg";
              const ground = stepAway(i, j, 2, 4);
              endI = ground.i;
              endJ = ground.j;
            }
          } else {
            kind = "spider";
            polarity = 1;
            k = Math.max(kTop, Math.min(nz - 2, topK));
            endK = k;
            const crawl = stepAway(i, j, 8, 10);
            endI = crawl.i;
            endJ = crawl.j;
          }
        }
      } else if (wMax > 12 && topK > kMid + 3 && Math.random() < 0.22) {
        kind = "ca";
        polarity = Math.random() < 0.5 ? 1 : -1;
        k = Math.max(kMid, Math.min(nz - 3, topK));
        endK = Math.min(nz - 2, k + 3 + Math.floor(Math.random() * 3));
        const air = stepAway(i, j, 1, 3);
        endI = air.i;
        endJ = air.j;
      } else if (Math.random() < 0.28) {
        kind = "ribbon";
        const icEnd = stepAway(i, j, 4, 6);
        endI = icEnd.i;
        endJ = icEnd.j;
      } else {
        const icEnd = stepAway(i, j, 3, 5);
        endI = icEnd.i;
        endJ = icEnd.j;
      }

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
  return assignStormLightning(grid, hits, memory);
}

export function rollProxyLightning(
  grid: Grid3D,
  fields: SimFields,
  dt: number,
): LightningStrike[] {
  if (dt <= 0) return [];
  const tog = getToggles();
  const { nz } = grid;
  const hits = sampleProxyLightning(grid, fields).candidates.filter(
    (hit) => Math.random() <= 1 - Math.exp(-(hit.rate / 60) * dt),
  );
  const out: LightningStrike[] = [];
  for (const hit of hits) {
    if (out.length >= 4) break;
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
      out.length < 4 &&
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
