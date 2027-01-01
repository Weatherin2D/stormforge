/**
 * What the picture needs to know about the storms in a packed cloud volume, apart from the volume itself: where
 * towers and anvils stand, and how low and how high the cloud of each column reaches.
 *
 * A pack of a large grid holds millions of texels. So each of these walks row by row, as the volume lies in
 * memory (going up one column at a time is several times slower), and can do a few rows of columns at a time, which
 * lets the renderer spread a pack over several frames.
 */

/** Size of the pack: nx east, nUp up, nz south. Texel (i, j, l) starts at ((l * nUp + j) * nx + i) * 4. */
export interface PackSize {
  nx: number;
  nUp: number;
  nz: number;
}

/** Rotation, in steps of the edge pack, where plates begin to show and where they are full: 0.0025 and 0.007 per second. */
const TURN_LO = 8;
const TURN_HI = 22.4;
/** Deep cloud that starts below this height, m, is the tower of a storm and not its anvil. */
const TOWER_ROOT = 4500;

const ramp = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** One number for each texel, to tell clear air with a single look. */
const texels = (vol: Uint8Array): Uint32Array => new Uint32Array(vol.buffer, vol.byteOffset, vol.length >> 2);

/** Where storms stand: cloud kilometres deep, not a sheet. */
export class StormMarks2D {
  private readonly deep: Float32Array;
  private readonly tower: Float32Array;
  private readonly bulk: Float32Array;
  /** The whole storm and its tower alone, without the anvil that spreads away from it, 0..255. */
  readonly near: Uint8Array;
  readonly trunk: Uint8Array;
  /** Cloud a few kilometres thick, 0..1. */
  readonly massive: Float32Array;
  private readonly run: Int32Array;
  private readonly most: Int32Array;
  private readonly rooted: Int32Array;
  private readonly turn = new Float64Array(6 * 255 + 1);

  /** thick: bytes of cloud that count; dy: height of a texel, m. */
  constructor(
    private readonly size: PackSize,
    private readonly dy: number,
    private readonly thick: number,
  ) {
    const n = size.nx * size.nz;
    this.deep = new Float32Array(n);
    this.tower = new Float32Array(n);
    this.bulk = new Float32Array(n);
    this.near = new Uint8Array(n);
    this.trunk = new Uint8Array(n);
    this.massive = new Float32Array(n);
    this.run = new Int32Array(size.nx);
    this.most = new Int32Array(size.nx);
    this.rooted = new Int32Array(size.nx);
    for (let s = 0; s < this.turn.length; s++) this.turn[s] = ramp(TURN_LO, TURN_HI, Math.abs(s / 6 - 128));
  }

  /** First pass: how deep the cloud of each column is. */
  measure(vol: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp } = this.size;
    const { run, most, rooted, dy, thick } = this;
    const any = texels(vol);
    for (let l = l0; l < l1; l++) {
      run.fill(0);
      most.fill(0);
      rooted.fill(0);
      let t = l * nUp * nx;
      for (let j = 0; j < nUp; j++) {
        for (let i = 0; i < nx; i++, t++) {
          if (any[t] === 0 || (vol[t * 4] < thick && vol[t * 4 + 1] < thick)) {
            run[i] = 0;
            continue;
          }
          const r = ++run[i];
          if (r > most[i]) most[i] = r;
          // Cloud that reaches up from low down. A thick anvil hangs over clear air instead.
          if (r > rooted[i] && (j + 1 - r) * dy < TOWER_ROOT) rooted[i] = r;
        }
      }
      for (let i = 0; i < nx; i++) {
        this.deep[l * nx + i] = ramp(3000, 5000, most[i] * dy);
        this.tower[l * nx + i] = ramp(3000, 5000, rooted[i] * dy);
        this.bulk[l * nx + i] = ramp(1200, 2600, most[i] * dy);
      }
    }
  }

  /** Second pass, once all columns are measured: a tower's leaning sides and its low base belong to it too. */
  widen(): void {
    const { nx, nz } = this.size;
    for (let l = 0; l < nz; l++) {
      for (let i = 0; i < nx; i++) {
        let near = 0;
        let trunk = 0;
        let mass = 0;
        for (let b = Math.max(0, l - 1); b <= Math.min(nz - 1, l + 1); b++) {
          for (let a = Math.max(0, i - 1); a <= Math.min(nx - 1, i + 1); a++) {
            const c = b * nx + a;
            if (this.deep[c] > near) near = this.deep[c];
            if (this.tower[c] > trunk) trunk = this.tower[c];
            if (this.bulk[c] > mass) mass = this.bulk[c];
          }
        }
        const o = l * nx + i;
        this.near[o] = Math.round(near * 255);
        this.trunk[o] = Math.round(trunk * 255);
        this.massive[o] = mass;
      }
    }
  }

  /**
   * How far each place may be drawn in smooth stacked plates, in the free fourth slot of the edge pack, which
   * arrives full (255). Inside a storm tower only air that turns about the vertical has them, as in the mesocyclone
   * of a supercell. Stratus and other sheets keep them everywhere, but cloud a few kilometres thick is no sheet:
   * drawn quite smooth it looks like plastic, so it is let boil a little.
   */
  markTurning(edge: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp, nz } = this.size;
    const { turn } = this;
    const boils = new Float64Array(nx);
    const at = new Int32Array(nx);
    const slice = nUp * nx * 4;
    for (let l = l0; l < l1; l++) {
      let n = 0;
      for (let i = 0; i < nx; i++) {
        boils[i] = Math.max(this.near[l * nx + i] / 255, 0.74 * this.massive[l * nx + i]);
        if (boils[i] > 0) at[n++] = i;
      }
      if (n === 0) continue;
      // Averaged over a few cells: a storm-wide turn stays, the thin lines of shear at cloud edges cancel.
      const north = l > 0 ? -slice : 0;
      const south = l < nz - 1 ? slice : 0;
      for (let j = 0; j < nUp; j++) {
        const row = l * slice + j * nx * 4 + 2;
        for (let k = 0; k < n; k++) {
          const i = at[k];
          const o = row + i * 4;
          const w = i > 0 ? o - 4 : o;
          const e = i < nx - 1 ? o + 4 : o;
          const sum = 2 * edge[o] + edge[w + north] + edge[e + north] + edge[w + south] + edge[e + south];
          edge[o + 1] = Math.round(255 * (1 - boils[i] * (1 - turn[sum])));
        }
      }
    }
  }
}

/** Lowest and highest thick cloud of every column, metres over the ground (base -1: none). */
export class CloudColumns {
  readonly base: Float32Array;
  readonly top: Float32Array;
  readonly floors = new Map<number, number>();
  readonly nx: number;
  readonly nz: number;
  private readonly run: Int32Array;

  /** thick: bytes of cloud that count; snowy: near the freezing ground the ice channel is falling snow, not cloud. */
  constructor(
    private readonly size: PackSize,
    private readonly dy: number,
    private readonly thick: number,
    private readonly snowy: boolean,
  ) {
    this.nx = size.nx;
    this.nz = size.nz;
    this.base = new Float32Array(size.nx * size.nz).fill(-1);
    this.top = new Float32Array(size.nx * size.nz);
    this.run = new Int32Array(size.nx);
  }

  measure(vol: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp } = this.size;
    const { base, top, run, dy, thick } = this;
    const any = texels(vol);
    for (let l = l0; l < l1; l++) {
      run.fill(0);
      let t = l * nUp * nx;
      for (let j = 0; j < nUp; j++) {
        const noIce = this.snowy && j * dy < 1500;
        for (let i = 0; i < nx; i++, t++) {
          if (any[t] === 0 || (vol[t * 4] < thick && (noIce || vol[t * 4 + 1] < thick))) {
            run[i] = 0;
            continue;
          }
          const r = ++run[i];
          const c = l * nx + i;
          if (base[c] < 0 && r * dy >= 500) base[c] = (j + 1 - r) * dy;
          if (base[c] >= 0) top[c] = (j + 1) * dy;
        }
      }
    }
  }
}

/** Topmost layer of cloud of every column. */
export class TopLayers {
  /** Highest and lowest texel of the layer (-1: none), and the lowest where it is thick (-1: nowhere). */
  readonly hi: Int16Array;
  readonly lo: Int16Array;
  readonly base: Int16Array;
  /** Optical depth straight up through all the cloud looked at. */
  readonly hides: Float64Array;

  /**
   * thin: bytes of cloud that count; gain: byte to cloud amount; full: optical depth of a texel at full density;
   * cirrus: how much high ice is drawn.
   */
  constructor(
    private readonly size: PackSize,
    private readonly dy: number,
    private readonly thin: number,
    private readonly gain: number,
    private readonly full: number,
    private readonly cirrus: number,
  ) {
    const n = size.nx * size.nz;
    this.hi = new Int16Array(n).fill(-1);
    this.lo = new Int16Array(n).fill(-1);
    this.base = new Int16Array(n).fill(-1);
    this.hides = new Float64Array(n);
  }

  measure(vol: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp } = this.size;
    const { hi, lo, base, hides, dy, thin, gain, full, cirrus } = this;
    const any = texels(vol);
    const done = new Uint8Array(nx);
    for (let l = l0; l < l1; l++) {
      done.fill(0);
      for (let j = nUp - 1; j >= 0; j--) {
        const row = (l * nUp + j) * nx;
        const high = ramp(5800, 8000, (j + 0.5) * dy);
        for (let i = 0; i < nx; i++) {
          const c = l * nx + i;
          if (done[i] || (any[row + i] === 0 && hi[c] < 0)) continue;
          const liquid = vol[(row + i) * 4];
          const cold = vol[(row + i) * 4 + 1];
          const v = Math.max(liquid, cold);
          if (v >= thin) {
            // High ice is drawn far thinner than cloud of drops, the more so where there is little of it.
            const cloud = Math.min(1, v * gain);
            const ice = high > 0 ? ramp(0.5, 0.85, cold / (liquid + cold + 1)) * high : 0;
            const veil = 1 - ramp(0.3, 0.9, cloud);
            const drawn = Math.max(0, cloud * 1.1 - 0.05 - 0.2 * veil) * (0.7 - 0.625 * veil) * 0.55 * cirrus;
            hides[c] += full * (0.8 * cloud + (drawn - 0.8 * cloud) * ice);
            if (v >= 1.4 * thin) base[c] = j;
            if (hi[c] < 0) hi[c] = j;
            lo[c] = j;
          } else if (hi[c] >= 0) {
            if ((hi[c] + 1 - lo[c]) * dy >= 400) done[i] = 1;
            else hi[c] = -1;
          }
        }
      }
    }
  }
}
