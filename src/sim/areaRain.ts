/** What the synoptic model hears from the storm simulation: how much rain has come down, and where. */
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";

/** Rain over the last while in mm/h, on n × n fields of the map, south-west first. */
export interface AreaRain {
  n: number;
  rain: Float32Array;
}

/** Storm time between two reports, s. */
const EVERY = 300;
const FIELDS_PER_SIDE = 48;

export class AreaRainWatch {
  private last: { time: number; mm: Float32Array; n: number } | null = null;

  clear(): void {
    this.last = null;
  }

  /** A report is due, so a fresh copy of the fields is wanted. */
  due(time: number): boolean {
    return !this.last || time - this.last.time >= EVERY;
  }

  /** Rain since the last report, or nothing when there is none to compare with. */
  look(g: Grid3D, f: SimFields, time: number): AreaRain | null {
    const n = Math.min(FIELDS_PER_SIDE, g.nx, g.ny);
    const mm = new Float32Array(n * n);
    const count = new Float32Array(n * n);
    for (let j = 0; j < g.ny; j++) {
      const b = Math.floor((j * n) / g.ny) * n;
      for (let i = 0; i < g.nx; i++) {
        const o = b + Math.floor((i * n) / g.nx);
        mm[o] += f.rainAccum[i + j * g.nx] || 0;
        count[o]++;
      }
    }
    for (let o = 0; o < mm.length; o++) mm[o] /= count[o];
    const { last } = this;
    this.last = { time, mm, n };
    if (!last || last.n !== n || time <= last.time) return null;
    const perHour = 3600 / (time - last.time);
    return { n, rain: mm.map((x, o) => Math.max(0, x - last.mm[o]) * perHour) };
  }
}
