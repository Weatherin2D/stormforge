/**
 * Polar PPI presentation for the 2D map canvas.
 *
 * The packed map is a Cartesian grid. A weather radar paints range–azimuth
 * gates: each gate is one sample, azimuth bins stay a fixed angle, and the
 * gate widens with range. This resampler snaps every output pixel onto that
 * gate lattice, then copies the source colour. Gate centres are sampled
 * nearest-neighbour so the RadarScope LUT is not blended into fringe colours.
 *
 * The look follows the polar gate raster used by the radar creator
 * (CloudScan range–azimuth wedges) and the polar coverage of a PPI sweep.
 */

const MAP_BG_R = 10;
const MAP_BG_G = 16;
const MAP_BG_B = 28;

export interface RealisticRadarOptions {
  /** Domain width in metres. */
  extentX: number;
  /** Domain depth in metres. North is the top of the image. */
  extentY: number;
  /** Source grid columns. */
  nx: number;
  /** Source grid rows. */
  ny: number;
}

function hash32(n: number): number {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function isMapBackground(r: number, g: number, b: number): boolean {
  return (
    Math.abs(r - MAP_BG_R) <= 2 &&
    Math.abs(g - MAP_BG_G) <= 2 &&
    Math.abs(b - MAP_BG_B) <= 2
  );
}

/**
 * Rewrite a north-up RGBA map as a polar PPI.
 * `src` is nx*ny*4. `dst` is outW*outH*4 and may be the same buffer only when
 * the sizes match and a scratch copy is supplied by the caller.
 */
export function paintRealisticRadar(
  src: ArrayLike<number>,
  outW: number,
  outH: number,
  dst: { [i: number]: number },
  opts: RealisticRadarOptions,
): void {
  const nx = Math.max(1, opts.nx | 0);
  const ny = Math.max(1, opts.ny | 0);
  const extentX = Math.max(1, opts.extentX);
  const extentY = Math.max(1, opts.extentY);
  const w = Math.max(1, outW | 0);
  const h = Math.max(1, outH | 0);

  const cx = extentX * 0.5;
  const cy = extentY * 0.5;
  // Cover the rectangular domain. The coverage circle meets the corners.
  const maxRange = 0.5 * Math.hypot(extentX, extentY);
  const cellM = Math.min(extentX / nx, extentY / ny);
  // Legacy NEXRAD azimuth is 1°. Range bins stay near one model cell, and
  // grow slowly so distant gates read as wedges rather than square pixels.
  const azStep = Math.PI / 180;
  const baseGate = Math.max(cellM * 0.9, Math.min(extentX, extentY) / 220);

  for (let py = 0; py < h; py++) {
    const yM = (1 - (py + 0.5) / h) * extentY;
    for (let px = 0; px < w; px++) {
      const xM = ((px + 0.5) / w) * extentX;
      const dx = xM - cx;
      const dy = yM - cy;
      const range = Math.hypot(dx, dy);
      const o = (px + py * w) * 4;

      if (range > maxRange || range < baseGate * 0.35) {
        dst[o] = MAP_BG_R;
        dst[o + 1] = MAP_BG_G;
        dst[o + 2] = MAP_BG_B;
        dst[o + 3] = 255;
        continue;
      }

      const az = Math.atan2(dx, dy); // 0 = north, clockwise
      const gateLen = baseGate * (1 + 0.55 * (range / maxRange));
      const azBin = Math.floor((az + Math.PI) / azStep);
      const rangeBin = Math.floor(range / gateLen);
      const azMid = -Math.PI + (azBin + 0.5) * azStep;
      const rangeMid = (rangeBin + 0.5) * gateLen;

      const sxM = cx + Math.sin(azMid) * rangeMid;
      const syM = cy + Math.cos(azMid) * rangeMid;
      const si = Math.min(nx - 1, Math.max(0, Math.floor((sxM / extentX) * nx)));
      const sjFromNorth = Math.floor((1 - syM / extentY) * ny);
      const sj = Math.min(ny - 1, Math.max(0, sjFromNorth));
      const si4 = (si + sj * nx) * 4;

      let r = src[si4] ?? MAP_BG_R;
      let g = src[si4 + 1] ?? MAP_BG_G;
      let b = src[si4 + 2] ?? MAP_BG_B;

      const speck = hash32(azBin * 73856093 + rangeBin * 19349663);
      if (isMapBackground(r, g, b)) {
        // Clear-air speckle and a little ground clutter near the site.
        const clutter = range < maxRange * 0.08 && (speck & 31) === 0;
        const noise = (speck & 63) === 0;
        if (clutter) {
          const lift = 18 + (speck % 22);
          r = MAP_BG_R + lift;
          g = MAP_BG_G + lift + 4;
          b = MAP_BG_B + (lift >> 1);
        } else if (noise) {
          const lift = 6 + (speck % 8);
          r = MAP_BG_R + lift;
          g = MAP_BG_G + lift;
          b = MAP_BG_B + lift;
        }
      } else {
        // Radar returns are speckled; keep the shift small so the LUT stays readable.
        const gain = 0.9 + ((speck % 21) / 100);
        r = Math.max(0, Math.min(255, Math.round(r * gain)));
        g = Math.max(0, Math.min(255, Math.round(g * gain)));
        b = Math.max(0, Math.min(255, Math.round(b * gain)));
      }

      dst[o] = r;
      dst[o + 1] = g;
      dst[o + 2] = b;
      dst[o + 3] = 255;
    }
  }
}

/** Ring spacing in km for a PPI whose corners sit at `maxRangeM`. */
export function radarRingStepKm(maxRangeM: number): number {
  const km = maxRangeM / 1000;
  if (km <= 8) return 2;
  if (km <= 20) return 5;
  if (km <= 60) return 10;
  if (km <= 160) return 25;
  if (km <= 400) return 50;
  return 100;
}
