/**
 * Local weather under a point, read from the same packed volume the cloud
 * shader draws. The rain channel at the lowest slice gives reflectivity (dBZ),
 * which gives rain rate (Marshall-Palmer Z = 200 R^1.6) and so the drop count
 * and the rain sound; the hail channel gives the stones.
 *
 * Pack layout (see FluidSolver.packVolumeRGBA): texel index
 *   ((south * nUp + up) * nx + east) * 4
 * R = cloud liquid, G = cold / ice cloud, B = rain ((qr/1.5 g/kg)^0.65),
 * A = hail core ((qh/0.8 g/kg)^0.65).
 */

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const ss = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export interface LocalWx {
  /** Rain channel 0..1 at the lowest slice (0 = dry air). */
  rr: number;
  /** Radar reflectivity, dBZ (0 when dry). */
  dbz: number;
  /** Rain rate, mm/h. */
  rate: number;
  /** Hail share 0..1: how much of the precipitation here is stones. */
  hs: number;
  /** Largest stones here, cm (0 when none). */
  hail: number;
  /** 0..1: inside the hail core, not only its fringe. */
  prox: number;
}

export const DRY: LocalWx = { rr: 0, dbz: 0, rate: 0, hs: 0, hail: 0, prox: 0 };

/** Air density near the ground, kg/m^3. */
const RHO0 = 1.15;
/** Packed rain channel saturates here, kg/kg. */
const RAIN_UNIT = 0.0015;
const HAIL_UNIT = 0.0008;
const FIELD_GAIN = 2.4;

export class LocalWeather {
  private data: Uint8Array | null = null;
  private nx = 0;
  private nUp = 0;
  private nz = 0;
  private spanX = 1;
  private spanZ = 1;
  private height = 1;
  /** The renderer's density / rain look scales, applied to sound-path optical depths. */
  dens = 1;
  rain = 1;
  /** Largest stone shown, cm (stones scale up to this with the hail amount). */
  hailMaxCm = 5;

  setDomain(spanX: number, spanZ: number, height: number): void {
    this.spanX = Math.max(1, spanX);
    this.spanZ = Math.max(1, spanZ);
    this.height = Math.max(1, height);
  }

  setPack(data: Uint8Array | null, nx: number, nUp: number, nz: number): void {
    this.data = data;
    this.nx = nx;
    this.nUp = nUp;
    this.nz = nz;
  }

  /** Byte at (east i, up j, south l), channel c, 0 outside the domain. */
  private at(i: number, j: number, l: number, c: number): number {
    if (!this.data || i < 0 || j < 0 || l < 0 || i >= this.nx || j >= this.nUp || l >= this.nz) return 0;
    return this.data[((l * this.nUp + j) * this.nx + i) * 4 + c] / 255;
  }

  /** Bilinear value of channel c on the lowest slice. x, z in metres from the domain centre (z south). */
  private ground(x: number, z: number, c: number): number {
    const fx = (x / this.spanX + 0.5) * this.nx - 0.5;
    const fz = (z / this.spanZ + 0.5) * this.nz - 0.5;
    const i = Math.floor(fx);
    const l = Math.floor(fz);
    const u = fx - i;
    const v = fz - l;
    const a = this.at(i, 0, l, c) * (1 - u) + this.at(i + 1, 0, l, c) * u;
    const b = this.at(i, 0, l + 1, c) * (1 - u) + this.at(i + 1, 0, l + 1, c) * u;
    return a * (1 - v) + b * v;
  }

  /** Weather at a spot on the ground. */
  sample(x: number, z: number): LocalWx {
    if (!this.data) return DRY;
    const rr = this.ground(x, z, 2);
    const ha = this.ground(x, z, 3);
    if (rr < 0.004 && ha < 0.02) return DRY;
    // Rain and hail water content -> reflectivity (Z in mm^6/m^3).
    const qr = RAIN_UNIT * Math.pow(rr, 1 / 0.65);
    const qh = HAIL_UNIT * Math.pow(ha, 1 / 0.65);
    const mr = qr * 1000 * RHO0;
    const mh = qh * 1000 * RHO0;
    const zr = mr > 1e-5 ? Math.pow(10, (43.1 + 17.5 * Math.log10(mr)) / 10) : 0;
    // Ice reflects less per gram than rain, but hail stones are far bigger.
    const zh = mh > 1e-5 ? Math.pow(10, (49 + 17.5 * Math.log10(mh)) / 10) : 0;
    const zt = zr + zh;
    const dbz = zt > 1 ? 10 * Math.log10(zt) : 0;
    const rate = dbz < 10 ? 0 : Math.min(200, Math.pow(zt / 200, 0.625));
    const hs = ss(0.06, 0.35, ha);
    return {
      rr,
      dbz,
      rate,
      hs,
      hail: hs > 0 ? 0.6 + (this.hailMaxCm - 0.6) * Math.pow(ha, 1.2) : 0,
      prox: ss(0.04, 0.25, ha),
    };
  }

  /** Strongest rain-channel cell on the lowest slice, as [x, z] metres, or null when dry. */
  findCore(): [number, number] | null {
    if (!this.data) return null;
    let best = 0;
    let bi = 0;
    let bl = 0;
    for (let l = 0; l < this.nz; l++) {
      for (let i = 0; i < this.nx; i++) {
        const v = this.at(i, 0, l, 2) + 0.5 * this.at(i, 0, l, 3);
        if (v > best) {
          best = v;
          bi = i;
          bl = l;
        }
      }
    }
    if (best < 0.02) return null;
    return [((bi + 0.5) / this.nx - 0.5) * this.spanX, ((bl + 0.5) / this.nz - 0.5) * this.spanZ];
  }

  /**
   * Cloud and rain optical depth (km-equivalents) along a straight path, for
   * sound. a, b in km from the domain centre, y in km above the ground.
   */
  medium(a: [number, number, number], b: [number, number, number]): [number, number] {
    const d = this.data;
    if (!d) return [0, 0];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const L = Math.hypot(dx, dy, dz);
    if (L < 1e-3) return [0, 0];
    const n = Math.max(3, Math.min(26, Math.ceil(L / 0.45)));
    const st = L / n;
    let c = 0;
    let r = 0;
    const sx = this.spanX / 1000;
    const sz = this.spanZ / 1000;
    const h = this.height / 1000;
    for (let k = 0; k < n; k++) {
      const f = (k + 0.5) / n;
      const i = Math.floor(((a[0] + dx * f) / sx + 0.5) * this.nx);
      const j = Math.floor(((a[1] + dy * f) / h) * this.nUp);
      const l = Math.floor(((a[2] + dz * f) / sz + 0.5) * this.nz);
      if (i < 0 || i >= this.nx || j < 0 || j >= this.nUp || l < 0 || l >= this.nz) continue;
      const o = ((l * this.nUp + j) * this.nx + i) * 4;
      c += Math.min(1, (Math.max(d[o], d[o + 1]) / 255) * FIELD_GAIN);
      r += Math.min(1, (d[o + 2] / 255) * FIELD_GAIN);
    }
    return [c * st * this.dens, r * st * this.rain];
  }
}
