/** Recorded maps for the replay loop. */
import type { SurfaceWindSample } from "../../sim/surfaceWinds";
import type { DrawnFront } from "../../sim/synoptic";
import type { ScanVortex } from "./radarScan";

export interface MapFrame {
  /** Simulation seconds. */
  time: number;
  /** Local solar hour. */
  hour: number;
  rgba: Uint8Array;
  /** Reflectivity at the same moment, for velocity maps. */
  echo?: Uint8Array;
  /** Tornadoes in the air at that moment, for radar maps. */
  vortices?: ScanVortex[];
  winds: SurfaceWindSample[];
  fronts: DrawnFront[];
}

const MAX_FRAMES = 72;
const MAX_BYTES = 48 * 1024 * 1024;

/**
 * Keeps the whole run in a fixed number of frames. When it fills up, every
 * second frame goes and the spacing doubles, so the loop always reaches back
 * to the start.
 */
export class MapHistory {
  readonly frames: MapFrame[] = [];
  private spacing = 0;

  clear(): void {
    this.frames.length = 0;
    this.spacing = 0;
  }

  add(frame: MapFrame): void {
    const last = this.frames[this.frames.length - 1];
    // A reset or a loaded save starts the clock again.
    if (last && frame.time < last.time) this.clear();
    else if (last && frame.time - last.time < Math.max(1e-6, this.spacing)) return;
    this.frames.push(frame);
    const cap = Math.max(8, Math.min(MAX_FRAMES, Math.floor(MAX_BYTES / (frame.rgba.length + (frame.echo?.length ?? 0)))));
    if (this.frames.length <= cap) return;
    const total = this.frames[this.frames.length - 1].time - this.frames[0].time;
    this.spacing = (total / this.frames.length) * 2;
    for (let i = this.frames.length - 2; i > 0; i -= 2) this.frames.splice(i, 1);
  }

  /** Last frame at or before a time, else the first one. */
  at(time: number): MapFrame | null {
    let best: MapFrame | null = this.frames[0] ?? null;
    for (const f of this.frames) if (f.time <= time + 1e-6) best = f;
    return best;
  }
}
