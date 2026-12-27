/**
 * Steers a map that moves with its storms.
 *
 * The map starts at the motion the wind profile suggests. Real storms split,
 * turn and chase their inflow, so every couple of minutes the strong updrafts are
 * measured and the speed of the map is changed a little to bring them back to the
 * middle. Changing the speed of the map takes the same amount off every wind, so
 * the storm itself does not feel it.
 */
import type { Grid3D } from "./Grid3D";
import { getAdvanced, getToggles } from "./AdvancedSettings";
import { domainMotionFromProfile } from "./sounding";

/** Seconds between two looks at the storms. */
const INTERVAL = 120;
/** Updrafts weaker than this are not a storm, m/s. */
const STORM_LIFT = 5;
/** Time to match the storms' speed, and to carry them back to the middle, s. */
const MATCH = 240;
const CENTRE = 2400;
/** Largest change of the map's speed at one look, and its largest speed, m/s. */
const MAX_CHANGE = 2;
const MAX_SPEED = 40;
/** Faster than this the updrafts did not move: other ones took over, m/s. */
const MAX_DRIFT = 20;

/** Speed the map starts with. */
export function startingFrame(u0: Float32Array, v0: Float32Array, dz: number): { u: number; v: number } {
  const m = domainMotionFromProfile(u0, v0, dz);
  const gain = getToggles().enableFollowStormGain ? Math.max(0.2, getAdvanced().followStormGain) : 1;
  return { u: m.u * gain, v: m.v * gain };
}

/** Where the strong updrafts are, in metres from the middle of the map. */
export function stormOffset(
  grid: Grid3D,
  lift: (column: number) => number,
): { x: number; y: number } | null {
  const { nx, ny, xExtent, yExtent } = grid;
  const alongX = new Float64Array(nx);
  const alongY = new Float64Array(ny);
  let total = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const w = lift(i + nx * j) - STORM_LIFT;
      if (!(w > 0)) continue;
      alongX[i] += w * w;
      alongY[j] += w * w;
      total += w * w;
    }
  }
  if (!(total > 0)) return null;
  const x = middle(alongX, total, grid.wrap);
  const y = middle(alongY, total, grid.wrap);
  return x === null || y === null ? null : { x: x * xExtent, y: y * yExtent };
}

/** Mean position along a side, -0.5 to 0.5. */
function middle(weight: Float64Array, total: number, wrap: boolean): number | null {
  const n = weight.length;
  if (!wrap) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += weight[i] * ((i + 0.5) / n - 0.5);
    return sum / total;
  }
  // The two ends touch, so the mean is taken round a circle.
  let c = 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * ((i + 0.5) / n - 0.5);
    c += weight[i] * Math.cos(a);
    s += weight[i] * Math.sin(a);
  }
  // Storms spread evenly round the map have no middle.
  return Math.hypot(c, s) < 0.1 * total ? null : Math.atan2(s, c) / (2 * Math.PI);
}

export class StormFollower {
  private looked: number | null = null;
  private seen: { x: number; y: number } | null = null;

  reset(): void {
    this.looked = null;
    this.seen = null;
  }

  due(time: number): boolean {
    if (this.looked === null || time < this.looked) {
      this.looked = time;
      this.seen = null;
    }
    return time - this.looked >= INTERVAL;
  }

  /** Change of the map's speed, m/s. `lift` is the strongest updraft of a column. */
  steer(
    time: number,
    grid: Grid3D,
    lift: (column: number) => number,
    frame: { u: number; v: number },
  ): { u: number; v: number } {
    const gone = Math.max(1, time - (this.looked ?? time));
    this.looked = time;
    const before = this.seen;
    const now = stormOffset(grid, lift);
    this.seen = now;
    if (!now) return { u: 0, v: 0 };
    const share = 1 - Math.exp(-gone / MATCH);
    const change = (at: number, was: number | undefined, side: number, speed: number) => {
      let moved = was === undefined ? 0 : at - was;
      if (grid.wrap) moved -= side * Math.round(moved / side);
      const drift = Math.abs(moved) / gone > MAX_DRIFT ? 0 : moved / gone;
      const want = share * (drift + at / CENTRE);
      const step = Math.max(-MAX_CHANGE, Math.min(MAX_CHANGE, want));
      return Math.max(-MAX_SPEED, Math.min(MAX_SPEED, speed + step)) - speed;
    };
    return {
      u: change(now.x, before?.x, grid.xExtent, frame.u),
      v: change(now.y, before?.y, grid.yExtent, frame.v),
    };
  }
}
