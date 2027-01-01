/** What lies about where buildings broke up: planks, sheets of roofing, bricks and pieces of wall. */
import { M, emptyBuilt, pack, type Built } from "./buildings";
import { HOLD } from "./harm";
import type { Ground } from "./plan";
import { dice } from "./specs";

/** Weaker gusts leave nothing worth drawing, m/s. */
export const LITTER = 42;

/** `footprints`: as in Built; `gustAt`: strongest gust at a place and where it blew to. */
export function layDebris(footprints: readonly number[], gustAt: (x: number, z: number) => { gust: number; way: number }, ground: Ground, out: Built = emptyBuilt()): Built {
  for (let k = 0; k < footprints.length; k += 5) {
    const [x, z, hw, hd, yaw] = footprints.slice(k, k + 5);
    const { gust, way } = gustAt(x, z);
    if (gust < LITTER) continue;
    const rnd = dice(Math.abs(Math.round(x * 7.3) * 31 + Math.round(z * 7.3) * 17) + 1);
    const hard = Math.min(1, (gust - LITTER) / 36);
    const big = Math.min(2.5, Math.sqrt((hw * hd) / 30));
    const n = Math.round((8 + 80 * hard) * big);
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    for (let q = 0; q < n; q++) {
      // Most of it lies in and beside the walls, the rest is strung out down the wind.
      const near = rnd() < 0.5 + 0.25 * hard;
      const a = (rnd() * 2 - 1) * (hw + 5);
      const b = (rnd() * 2 - 1) * (hd + 7);
      const far = near ? 0 : (2 + 42 * hard) * rnd() * rnd();
      const px = x + a * c - b * s + Math.cos(way) * far + (rnd() - 0.5) * far * 0.5;
      const pz = z + a * s + b * c + Math.sin(way) * far + (rnd() - 0.5) * far * 0.5;
      const inside = Math.abs(a) < hw && Math.abs(b) < hd && near;
      if (inside && gust < 60) continue;
      const y = ground.height(px, pz) + (inside ? 0.32 : 0.21);
      const turn = rnd() * 6.283;
      const r = rnd();
      const put = (w: number, h: number, d: number, mat: number, color: number, lean: number, up = 0) =>
        out.parts.box.push(px, y + up, pz, turn, w, h, d, mat, color, rnd(), 0, 0, x, z, HOLD.debris, lean);
      if (r < 0.5) put(1.5 + 3 * rnd(), 0.06, 0.12 + 0.12 * rnd(), M.plain, pack([0.36, 0.27, 0.17], 0.6 + 0.7 * rnd()), (rnd() - 0.5) * 0.3, 0.1 * rnd());
      else if (r < 0.66) put(1 + 2 * rnd(), 0.03, 0.8 + rnd(), M.concrete, pack(rnd() < 0.5 ? [0.42, 0.43, 0.43] : [0.24, 0.12, 0.09], 0.7 + 0.6 * rnd()), (rnd() - 0.5) * 0.7, 0.15);
      else if (r < 0.86) put(0.3 + 1.1 * rnd(), 0.15 + 0.5 * rnd(), 0.3 + 0.8 * rnd(), M.concrete, pack(rnd() < 0.5 ? [0.3, 0.15, 0.1] : [0.44, 0.42, 0.38], 0.7 + 0.5 * rnd()), (rnd() - 0.5) * 0.8);
      else put(1.2 + 2.2 * rnd(), 0.9 + 1.3 * rnd() * hard, 0.14, M.concrete, pack([0.5, 0.48, 0.44], 0.7 + 0.5 * rnd()), (rnd() < 0.5 ? -1 : 1) * (0.7 + 0.75 * rnd()), 0.1);
    }
  }
  return out;
}
