/** The damage paths for the ground shader, thinned out to the few points it has room for. */
import { Vector4 } from "three";
import type { PathLine, PathPoint } from "../../sim/damage";
import { PATH_SLOTS } from "../shaft/tornadoShader";

/** Bends smaller than this share of the distance to the viewer do not show. */
const FINE = 0.004;

export class PathSlots {
  /** x, z, core radius (storm units, below 0 where a new path starts), wind (m/s, below 0 when it turned clockwise). */
  readonly at = Array.from({ length: PATH_SLOTS }, () => new Vector4());
  /** Distance along the path, storm units. */
  readonly along = new Float32Array(PATH_SLOTS);
  count = 0;

  clear(): void {
    this.count = 0;
  }

  /** The newest paths come first and get the most points, most of them near the viewer. */
  set(lines: PathLine[], camX: number, camZ: number, unit: number): void {
    let n = 0;
    for (const line of [...lines].reverse()) {
      if (n > PATH_SLOTS - 3) break;
      const room = Math.min(PATH_SLOTS - n, n === 0 ? 24 : 12);
      thinned(line.points, room, camX, camZ).forEach((p, k) => {
        this.at[n].set(p.x / unit, p.z / unit, ((k === 0 ? -1 : 1) * p.core) / unit, p.wind * line.spin);
        this.along[n++] = p.along / unit;
      });
    }
    this.count = n;
  }
}

/** At most `room` points that follow the path best as seen from the viewer. The rest of the shape is left out. */
export function thinned(points: PathPoint[], room: number, camX: number, camZ: number): PathPoint[] {
  const last = points.length - 1;
  if (points.length <= room) return points;
  /** The point between two kept ones that is missed most. */
  const worst = (a: number, b: number): { k: number; miss: number } => {
    const p = points[a];
    const q = points[b];
    const dx = q.x - p.x;
    const dz = q.z - p.z;
    const l2 = Math.max(1e-6, dx * dx + dz * dz);
    let best = { k: -1, miss: 0 };
    for (let k = a + 1; k < b; k++) {
      const r = points[k];
      const h = Math.min(1, Math.max(0, ((r.x - p.x) * dx + (r.z - p.z) * dz) / l2));
      const miss =
        (Math.hypot(r.x - p.x - dx * h, r.z - p.z - dz * h) +
          2 * Math.abs(r.core - p.core - (q.core - p.core) * h) +
          2 * Math.abs(r.wind - p.wind - (q.wind - p.wind) * h)) /
        Math.max(300, Math.hypot(r.x - camX, r.z - camZ));
      if (miss > best.miss) best = { k, miss };
    }
    return best;
  };
  const parts = [{ a: 0, b: last, ...worst(0, last) }];
  while (parts.length + 1 < room) {
    let m = 0;
    for (let q = 1; q < parts.length; q++) if (parts[q].miss > parts[m].miss) m = q;
    const { a, b, k, miss } = parts[m];
    if (k < 0 || miss < FINE) break;
    parts.splice(m, 1, { a, b: k, ...worst(a, k) }, { a: k, b, ...worst(k, b) });
  }
  return [...parts.map((p) => points[p.a]), points[last]];
}
