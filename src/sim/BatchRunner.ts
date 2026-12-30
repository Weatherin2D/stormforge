import type { SimBackend } from "./SimBackend";
import { FrameStore } from "./FrameStore";
import { stableOuterDt } from "./FluidSolver";
import { volumeDisplaySize } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { precipLoad } from "./precipLoad";

/** Used only when a grid is not available yet. Runs use stableOuterDt. */
export const BATCH_FIXED_DT = 1;

/** Physics step for a batch: one CFL-sized pass, and never past an output frame. */
export function batchStepDt(
  solver: SimBackend,
  outputIntervalSec: number,
  requested?: number,
): number {
  const g = solver.grid;
  const horiz = Math.min(g.dx, g.dy);
  const hydro =
    solver.hydrostatic === "on" ||
    (solver.hydrostatic === "auto" && horiz > 5000);
  const stable = stableOuterDt(g.dx, g.dy, g.dz, hydro);
  const every = Math.max(0.25, outputIntervalSec);
  const asked = requested != null && requested > 0 ? requested : stable;
  return Math.max(0.25, Math.min(asked, stable, every));
}

export interface BatchProgress {
  frac: number;
  t: number;
  frames: number;
  message: string;
}

export interface BatchConfig {
  durationSec: number;
  outputIntervalSec: number;
  /** Physics step (sim seconds). Omit to use one CFL-sized pass. */
  fixedDt?: number;
  onProgress?: (p: BatchProgress) => void;
  shouldCancel?: () => boolean;
}

function yieldToUi(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/**
 * Integrate a fixed duration at fixed dt, capturing packed volume + refl
 * every outputIntervalSec. Yields to the UI between chunks.
 */
export async function runBatch(
  solver: SimBackend,
  cfg: BatchConfig,
): Promise<FrameStore> {
  const duration = Math.max(1, cfg.durationSec);
  const every = Math.max(0.5, cfg.outputIntervalSec);
  const fixedDt = batchStepDt(solver, every, cfg.fixedDt);
  const shown = solver.displayGrid;
  const disp = volumeDisplaySize(shown.nx, shown.ny, shown.nz, shown.lv);
  solver.setMapDomain?.(shown === solver.grid ? "parent" : "nest");
  const store = new FrameStore(disp.nx, disp.ny, disp.nz);
  const gpu = solver as SimBackend & {
    syncDisplay?: () => Promise<void>;
    syncFields?: () => Promise<void>;
    packGpuMap?: (id: "refl", out: Uint8Array) => Promise<boolean>;
    displayFields?: SimFields;
    displayOpenK?: Uint16Array | null;
  };

  const capture = async (): Promise<void> => {
    // The radar map sizes its hail from the copy of the fields.
    await Promise.all([gpu.syncDisplay?.(), gpu.syncFields?.()]);
    const volume = new Uint8Array(disp.nx * disp.ny * disp.nz * 4);
    const radar = new Uint8Array(shown.nx * shown.ny * 4);
    solver.packVolumeRGBA(volume);
    let packed = false;
    if (gpu.packGpuMap && shown === solver.grid) {
      packed = await gpu.packGpuMap("refl", radar);
    }
    if (!packed) solver.packMapProduct("refl", radar);
    store.push({
      t: solver.time,
      solarHour: solver.radiation.solarHour,
      volume,
      radar,
      load: precipLoad(shown, gpu.displayFields ?? solver.fields, gpu.displayOpenK),
    });
  };

  await capture();
  let nextOut = every;
  cfg.onProgress?.({
    frac: 0,
    t: solver.time,
    frames: store.length,
    message: "Recording…",
  });

  while (solver.time < duration - 1e-6) {
    if (cfg.shouldCancel?.()) {
      throw new Error("Batch cancelled");
    }

    const chunkDeadline = performance.now() + 20;
    while (performance.now() < chunkDeadline && solver.time < duration - 1e-6) {
      const remain = duration - solver.time;
      const stepped = solver.step(Math.min(fixedDt, remain)) as void | Promise<void>;
      if (stepped && typeof (stepped as Promise<void>).then === "function") {
        await stepped;
      }

      while (nextOut <= duration + 1e-6 && solver.time + 1e-6 >= nextOut) {
        await capture();
        nextOut += every;
      }
    }

    const frac = Math.min(1, solver.time / duration);
    cfg.onProgress?.({
      frac,
      t: solver.time,
      frames: store.length,
      message: `Integrating t=${solver.time.toFixed(0)}s / ${duration.toFixed(0)}s`,
    });
    await yieldToUi();
  }

  // Always keep a frame at the final time if the last interval missed it
  const last = store.last();
  if (!last || solver.time - last.t > 0.05) {
    await capture();
  }

  cfg.onProgress?.({
    frac: 1,
    t: solver.time,
    frames: store.length,
    message: "Done",
  });

  return store;
}
