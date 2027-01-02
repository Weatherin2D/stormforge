/** Grids of the synoptic model, by the width of their cells at 45° of latitude. */
export interface Grid {
  nx: number;
  ny: number;
}

/** Cells from coarse to fine, km, with the columns all the way round. */
const SIZES: [km: number, nx: number][] = [[200, 144], [150, 192], [100, 288], [75, 384], [50, 576], [37.5, 768], [25, 1152], [18.75, 1536], [12.5, 2304]];
/** Finer cells than a whole hemisphere can have: they lie in windows around the storm simulation (domains.ts). */
const FINE = [8, 4, 2, 1];

export const MODEL_KM = [...SIZES.map((x) => x[0]), ...FINE];
export const DEFAULT_KM = 75;
/** Graphics memory that a column of air takes, about; smoke-webgpu-channel checks it. */
export const BYTES_PER_COLUMN = 920;

/** The step of the slider that fits a width best. */
export function kmIndex(km: number | undefined): number {
  const want = Math.log(km ?? DEFAULT_KM);
  let best = 0;
  MODEL_KM.forEach((x, i) => {
    if (Math.abs(Math.log(x) - want) < Math.abs(Math.log(MODEL_KM[best]) - want)) best = i;
  });
  return best;
}

export function gridFor(km: number): Grid {
  const nx = SIZES[Math.min(SIZES.length - 1, kmIndex(km))][1];
  return { nx, ny: Math.round((nx * 88) / 384) };
}

export function kmOf(nx: number): number {
  return (SIZES.find((x) => x[1] >= nx) ?? SIZES[SIZES.length - 1])[0];
}
