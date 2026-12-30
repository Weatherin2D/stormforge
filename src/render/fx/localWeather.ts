/**
 * Local weather under a point, read from the same packed volume the cloud
 * shader draws. The rain channel just above the ground gives reflectivity (dBZ),
 * which gives rain rate (Marshall-Palmer Z = 200 R^1.6) and so the drop count
 * and the rain sound; the hail channel gives the stones.
 *
 * Pack layout (see FluidSolver.packVolumeRGBA): texel index
 *   ((south * nUp + up) * nx + east) * 4
 * R = cloud liquid, G = cold / ice cloud, B = rain ((qr/1.5 g/kg)^0.65),
 * A = hail core ((qh/0.8 g/kg)^0.65).
 * A byte is full at those amounts. Where it is, the simulation's own water (PrecipLoad) says how much more there is.
 */
import { Levels } from "../../sim/levels";
import { HAIL_FULL, lowLevels, lowWeight, PACK_POW, RAIN_FULL, type PrecipLoad } from "../../sim/precipLoad";
import { hailZ, rainZ, zToDbz } from "../../sim/reflectivity";

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const ss = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export interface LocalWx {
  /** Rain channel 0..1 just above the ground (0 = dry air). */
  rr: number;
  /** Radar reflectivity, dBZ (0 when dry). */
  dbz: number;
  /** Rain rate, mm/h. */
  rate: number;
  /**
   * How much rain the eye should see, 0..1. Follows the rain rate for heavy rain but keeps light
   * and moderate rain well above zero, so a drizzle still gives drops. Drives the particles and sound.
   */
  vis: number;
  /** Hail share 0..1: how much of the precipitation here is stones. */
  hs: number;
  /** Largest stones here, cm (0 when none). */
  hail: number;
  /** 0..1: inside the hail core, not only its fringe. */
  prox: number;
  /** Falling snow (or ice crystals aloft), 0..1. */
  snow: number;
  /** Rain, hail and snow with no ceiling, on the scale of the channels: 1 = a full one, more in a violent storm. */
  rainAll: number;
  hailAll: number;
  snowAll: number;
}

export const DRY: LocalWx = {
  rr: 0, dbz: 0, rate: 0, vis: 0, hs: 0, hail: 0, prox: 0, snow: 0, rainAll: 0, hailAll: 0, snowAll: 0,
};

/** Air density near the ground, kg/m^3. */
const RHO0 = 1.15;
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
  /** Largest stone the storm drops on each column, mm (south row first). */
  private hailMap: { nx: number; ny: number; mm: Float32Array } | null = null;
  /** How hard it rains, hails and snows in every column, where a byte of the volume cannot say (south row first). */
  private load: PrecipLoad | null = null;

  /** Height of the ground over the bottom of the model at x, z, m. */
  landHeight: (x: number, z: number) => number = () => 0;

  /** Height of 0 deg C above the bottom of the model, m; snow only falls above it and a little way below. */
  freezeM = 1e9;

  setDomain(spanX: number, spanZ: number, height: number): void {
    this.spanX = Math.max(1, spanX);
    this.spanZ = Math.max(1, spanZ);
    this.height = Math.max(1, height);
  }

  setHail(map: { nx: number; ny: number; mm: Float32Array } | null): void {
    this.hailMap = map && map.mm.length >= map.nx * map.ny ? map : null;
  }

  setLoad(load: PrecipLoad | null): void {
    this.load = load;
  }

  /**
   * How much really falls at x, z, given what a channel of the volume reads there (c: 0 rain, 1 hail, 2 snow).
   * The two agree until the channel is nearly full; from there on the column's own amount takes over.
   */
  private beyond(x: number, z: number, agl: number, c: number, read: number): number {
    const m = this.load;
    const k = m ? ss(0.8, 1, read) : 0;
    if (!m || k <= 0) return read;
    const up = agl < 12 ? 0 : ss(30, 150, agl);
    const fi = clamp((x / this.spanX + 0.5) * m.nx - 0.5, 0, m.nx - 1);
    const fj = clamp((0.5 - z / this.spanZ) * m.ny - 0.5, 0, m.ny - 1);
    const i = Math.min(m.nx - 2, Math.floor(fi));
    const j = Math.min(m.ny - 2, Math.floor(fj));
    const u = fi - i;
    const v = fj - j;
    const at = (a: number, b: number) => {
      const o = (a + b * m.nx) * 3 + c;
      return m.low[o] * (1 - up) + m.top[o] * up;
    };
    const all =
      (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
    return read + k * Math.max(0, all - read);
  }

  /** Largest stone at x, z in cm. Recorded runs have no size map, so the hail amount stands in. */
  private hailCm(x: number, z: number, amount: number): number {
    const m = this.hailMap;
    if (!m) return 0.6 + 4.4 * Math.pow(amount, 1.2);
    const fi = clamp((x / this.spanX + 0.5) * m.nx - 0.5, 0, m.nx - 1);
    const fj = clamp((0.5 - z / this.spanZ) * m.ny - 0.5, 0, m.ny - 1);
    const i = Math.min(m.nx - 2, Math.floor(fi));
    const j = Math.min(m.ny - 2, Math.floor(fj));
    const u = fi - i;
    const v = fj - j;
    const at = (a: number, b: number) => m.mm[a + b * m.nx];
    const mm =
      (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) +
      (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
    return Math.max(0.5, mm / 10);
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

  /** Bilinear value of channel c on up-slice j. x, z in metres from the domain centre (z south). */
  private slice(x: number, z: number, j: number, c: number): number {
    const fx = (x / this.spanX + 0.5) * this.nx - 0.5;
    const fz = (z / this.spanZ + 0.5) * this.nz - 0.5;
    const i = Math.floor(fx);
    const l = Math.floor(fz);
    const u = fx - i;
    const v = fz - l;
    const a = this.at(i, j, l, c) * (1 - u) + this.at(i + 1, j, l, c) * u;
    const b = this.at(i, j, l + 1, c) * (1 - u) + this.at(i + 1, j, l + 1, c) * u;
    return a * (1 - v) + b * v;
  }

  private slices = new Levels(1, 1);

  /** How many of the lowest slices count as "the air you stand in" (about the lowest LOW_M metres). */
  private lowSlices(): number {
    if (this.slices.nz !== this.nUp || this.slices.zTop !== this.height) this.slices = new Levels(Math.max(1, this.nUp), this.height);
    return lowLevels(this.slices);
  }

  /**
   * Precipitation that reaches the viewer, channel c: the strongest of the lowest slices, the higher
   * ones counting a little less. Model rain thins out and partly evaporates in the first kilometre or so,
   * so reading only the bottom slice made the ground look dry under a shaft that is plainly
   * falling. This keeps the drops tied to rain the sim has actually produced just above the ground.
   */
  private ground(x: number, z: number, land: number, c: number): number {
    const n = this.lowSlices();
    const j0 = Math.floor((land * this.nUp) / this.height);
    let best = 0;
    for (let j = 0; j < n; j++) {
      const v = this.slice(x, z, j0 + j, c) * lowWeight(j, n);
      if (v > best) best = v;
    }
    return best;
  }

  /** Channel c at height alt (m) over the bottom of the model, interpolated between slices. */
  private atAlt(x: number, z: number, alt: number, c: number): number {
    const fy = alt / (this.height / Math.max(1, this.nUp)) - 0.5;
    if (fy <= 0) return this.slice(x, z, 0, c);
    const j0 = Math.min(this.nUp - 1, Math.floor(fy));
    const j1 = Math.min(this.nUp - 1, j0 + 1);
    const t = Math.min(1, fy - j0);
    return this.slice(x, z, j0, c) * (1 - t) + this.slice(x, z, j1, c) * t;
  }

  /**
   * What reaches a viewer standing at x, z and `agl` metres up: the air just above the ground when
   * they are near it, and the air at their own height when they are flying through a shaft.
   */
  private reach(x: number, z: number, land: number, agl: number, c: number): number {
    if (agl < 12) return this.ground(x, z, land, c);
    const low = this.ground(x, z, land, c) * (1 - ss(30, 150, agl));
    return Math.max(low, this.atAlt(x, z, land + agl, c));
  }

  /** Weather at x, z, `agl` metres over the ground (0 = standing on it). */
  sample(x: number, z: number, agl = 0): LocalWx {
    if (!this.data) return DRY;
    const land = this.landHeight(x, z);
    const rr = this.reach(x, z, land, agl, 2);
    const ha = this.reach(x, z, land, agl, 3);
    // The cold channel is ice and snow; below the melting layer what is left of it is slush, not flakes.
    const cold = ss(this.freezeM - 420, this.freezeM - 60, land + agl);
    const snow = cold > 0 ? cold * ss(0.05, 1, Math.pow(this.reach(x, z, land, agl, 1), 1.15)) : 0;
    const snowAll = snow * Math.max(1, this.beyond(x, z, agl, 2, snow) / Math.max(snow, 0.01));
    if (rr < 0.006 && ha < 0.012) return snow > 0.004 ? { ...DRY, snow, snowAll } : DRY;
    const rainAll = this.beyond(x, z, agl, 0, rr);
    const hailAll = this.beyond(x, z, agl, 1, ha);
    // Rain and hail water content -> reflectivity (Z in mm^6/m^3).
    const qr = RAIN_FULL * Math.pow(rainAll, 1 / PACK_POW);
    const qh = HAIL_FULL * Math.pow(hailAll, 1 / PACK_POW);
    const mr = qr * 1000 * RHO0;
    const mh = qh * 1000 * RHO0;
    const zr = mr > 1e-6 ? Math.pow(10, (43.1 + 17.5 * Math.log10(mr)) / 10) : 0;
    // Ice reflects less per gram than rain, but hail stones are far bigger.
    const zh = mh > 1e-6 ? Math.pow(10, (49 + 17.5 * Math.log10(mh)) / 10) : 0;
    const zt = zr + zh;
    // The same echo the radar maps show, with the size of the stones in it.
    const hail = ha > 0.02 ? this.hailCm(x, z, ha) : 0;
    const wet = 1 - ss(this.freezeM - 250, this.freezeM, land + agl);
    const dbz = Math.max(0, zToDbz(rainZ(mr) + (mh > 1e-6 ? hailZ(mh, hail * 10, wet) : 0)));
    // Marshall-Palmer all the way down: light rain is light, not zero.
    const rate = zt > 0.02 ? Math.pow(zt / 200, 0.625) : 0;
    const lvRate = clamp(Math.log10(1 + rate) / 2.3, 0, 1);
    // The sim's rain byte already boosts drizzle, so it is a fair measure of "how much do I see".
    const lvSeen = 0.62 * Math.pow(clamp((rr - 0.01) / 0.55, 0, 1), 0.6);
    const hs = ss(0.02, 0.2, ha);
    return {
      rr,
      dbz,
      rate,
      vis: Math.max(lvRate, lvSeen),
      hs,
      hail: hs > 0 ? hail : 0,
      prox: ss(0.012, 0.15, ha),
      snow,
      rainAll,
      hailAll,
      snowAll,
    };
  }

  /** Nearest rain on the ground (distance m, compass bearing the rain lies in), or null when there is none. */
  nearestRain(x: number, z: number, minRr = 0.05): { dist: number; deg: number } | null {
    if (!this.data) return null;
    const n = this.lowSlices();
    const st = Math.max(1, Math.floor(Math.max(this.nx, this.nz) / 96));
    let best = Infinity;
    let bx = 0;
    let bz = 0;
    for (let l = 0; l < this.nz; l += st) {
      for (let i = 0; i < this.nx; i += st) {
        let v = 0;
        for (let j = 0; j < n; j++) {
          v = Math.max(v, this.at(i, j, l, 2) * lowWeight(j, n));
        }
        if (v < minRr) continue;
        const dx = ((i + 0.5) / this.nx - 0.5) * this.spanX - x;
        const dz = ((l + 0.5) / this.nz - 0.5) * this.spanZ - z;
        const d = Math.hypot(dx, dz);
        if (d < best) {
          best = d;
          bx = dx;
          bz = dz;
        }
      }
    }
    if (!Number.isFinite(best)) return null;
    return { dist: best, deg: ((Math.atan2(bx, -bz) * 180) / Math.PI + 360) % 360 };
  }

  /** Strongest rain-channel cell in the lowest slices, as [x, z] metres, or null when dry. */
  findCore(): [number, number] | null {
    if (!this.data) return null;
    let best = 0;
    let bi = 0;
    let bl = 0;
    const nLow = this.lowSlices();
    for (let l = 0; l < this.nz; l++) {
      for (let i = 0; i < this.nx; i++) {
        let v = 0;
        for (let j = 0; j < nLow; j++) v = Math.max(v, this.at(i, j, l, 2) + 0.5 * this.at(i, j, l, 3) + (this.freezeM < 400 ? this.at(i, j, l, 1) : 0));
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
