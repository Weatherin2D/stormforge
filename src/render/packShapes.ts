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

const ramp = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** One number for each texel, to tell clear air with a single look. */
const texels = (vol: Uint8Array): Uint32Array => new Uint32Array(vol.buffer, vol.byteOffset, vol.length >> 2);

/** Where storms stand: cloud kilometres deep, not a sheet. */
export class StormMarks2D {
  private readonly deep: Float32Array;
  private readonly bulk: Float32Array;
  /** The whole storm, 0..255. */
  readonly near: Uint8Array;
  /** Cloud a few kilometres thick, 0..1. */
  readonly massive: Float32Array;
  private readonly run: Int32Array;
  private readonly most: Int32Array;
  private readonly turn = new Float64Array(6 * 255 + 1);

  /** thick: bytes of cloud that count; dy: height of a texel, m. */
  constructor(
    private readonly size: PackSize,
    private readonly dy: number,
    private readonly thick: number,
  ) {
    const n = size.nx * size.nz;
    this.deep = new Float32Array(n);
    this.bulk = new Float32Array(n);
    this.near = new Uint8Array(n);
    this.massive = new Float32Array(n);
    this.run = new Int32Array(size.nx);
    this.most = new Int32Array(size.nx);
    for (let s = 0; s < this.turn.length; s++) this.turn[s] = ramp(TURN_LO, TURN_HI, Math.abs(s / 6 - 128));
  }

  /** First pass: how deep the cloud of each column is. */
  measure(vol: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp } = this.size;
    const { run, most, dy, thick } = this;
    const any = texels(vol);
    for (let l = l0; l < l1; l++) {
      run.fill(0);
      most.fill(0);
      let t = l * nUp * nx;
      for (let j = 0; j < nUp; j++) {
        for (let i = 0; i < nx; i++, t++) {
          if (any[t] === 0 || (vol[t * 4] < thick && vol[t * 4 + 1] < thick)) {
            run[i] = 0;
            continue;
          }
          const r = ++run[i];
          if (r > most[i]) most[i] = r;
        }
      }
      for (let i = 0; i < nx; i++) {
        this.deep[l * nx + i] = ramp(3000, 5000, most[i] * dy);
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
        let mass = 0;
        for (let b = Math.max(0, l - 1); b <= Math.min(nz - 1, l + 1); b++) {
          for (let a = Math.max(0, i - 1); a <= Math.min(nx - 1, i + 1); a++) {
            const c = b * nx + a;
            if (this.deep[c] > near) near = this.deep[c];
            if (this.bulk[c] > mass) mass = this.bulk[c];
          }
        }
        const o = l * nx + i;
        this.near[o] = Math.round(near * 255);
        this.massive[o] = mass;
      }
    }
  }

  /**
   * How far each place may be drawn in smooth stacked plates, in the fourth slot of the edge pack, which takeIdle()
   * has left full (255). Inside a storm tower only air that turns about the vertical has them, as in the mesocyclone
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

/** Added to how idle the air is (0..255) where there is cloud, so that a plain sum over neighbours also counts those with cloud. */
const CLOUDY = 1 << 16;

/**
 * Where cold air has stopped rising arrives in the fourth slot of the edge pack (0 there, 255 elsewhere), which is needed for
 * something else: takes it out and leaves the slot full. idle: for markSteepness(); nothing in clear air.
 */
export function takeIdle(edge: Uint8Array, vol: Uint8Array, idle: Uint32Array, size: PackSize, l0: number, l1: number): void {
  const slice = size.nUp * size.nx;
  for (let t = l0 * slice; t < l1 * slice; t++) {
    const o = t * 4;
    idle[t] = (vol[o] | vol[o + 1]) !== 0 ? CLOUDY + 255 - edge[o + 3] : 0;
    edge[o + 3] = 255;
  }
}

/** Change of moisture per storm unit that B = 255 in the edge pack stands for. */
const STEEPEST = 4;
/** Values of B below this say how idle the air is, and those above how steep the edge. */
const IDLE_BELOW = 0.3;

/**
 * How steep the edge of the cloud is in every place, put in the third slot of the edge pack, which the turning of the air
 * held until now. The shader makes puffs the same size with it on all sides of a storm. Where cold air has stopped rising
 * there are no puffs, so the lowest values tell that instead. cell: size of a texel in storm units.
 */
export function markSteepness(
  edge: Uint8Array, idle: Uint32Array, size: PackSize, cell: readonly number[], l0: number, l1: number,
): void {
  const { nx, nUp, nz } = size;
  const row = nx * 4;
  const slice = nUp * row;
  // R runs from 0 to 255 for a moisture of -1 to 1, and each difference spans two texels.
  const [kx, ky, kz] = cell.map((c) => 1 / (255 * c));
  for (let l = l0; l < l1; l++) {
    const north = l > 0 ? -slice : 0;
    const south = l < nz - 1 ? slice : 0;
    for (let j = 0; j < nUp; j++) {
      const under = j > 0 ? -row : 0;
      const over = j < nUp - 1 ? row : 0;
      let o = l * slice + j * row;
      for (let i = 0; i < nx; i++, o += 4) {
        const west = i > 0 ? -4 : 0;
        const east = i < nx - 1 ? 4 : 0;
        const x = (edge[o + east] - edge[o + west]) * kx;
        const y = (edge[o + over] - edge[o + under]) * ky;
        const z = (edge[o + south] - edge[o + north]) * kz;
        const steep = IDLE_BELOW + (1 - IDLE_BELOW) * Math.min(1, Math.sqrt(Math.sqrt(x * x + y * y + z * z) / STEEPEST));
        // Blended with the cloud around it, or the last puffs would end in a hard outline behind the first threads. Clear
        // air says nothing about the cloud beside it, whose rim reaches half way here, so it only follows that cloud.
        const t = o >> 2;
        const sum = 3 * idle[t] + idle[t + (west >> 2)] + idle[t + (east >> 2)] + idle[t + (under >> 2)] + idle[t + (over >> 2)]
          + idle[t + (north >> 2)] + idle[t + (south >> 2)];
        const rest = sum & (CLOUDY - 1);
        edge[o + 2] = (rest === 0 ? 255 : 255 - rest / (sum >> 16)) * steep + 0.5;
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

  /** edge: its edge pack, once markSteepness() has been over it. */
  measure(vol: Uint8Array, edge: Uint8Array | null, l0: number, l1: number): void {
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
            // Ice left to the wind is drawn far thinner than cloud of drops, the more so where there is little of it.
            const cloud = Math.min(1, v * gain);
            const idle = edge ? Math.max(0, 1 - edge[(row + i) * 4 + 2] / (255 * IDLE_BELOW)) : high;
            const ice = idle > 0 ? ramp(0, 0.7, ramp(0.5, 0.85, cold / (liquid + cold + 1)) * idle) : 0;
            const veil = 1 - ramp(0.3, 0.9, cloud);
            const drawn = Math.max(0, cloud * 1.1 - 0.2 - 0.2 * veil) * (0.18 - 0.165 * veil) * 0.45 * cirrus;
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

/** Texels to a side of the blocks that ClearAir looks at. */
const BLOCK = 4;
/** Clear distances are kept in quarters of a storm unit, in a byte. */
export const CLEAR_STEP = 0.25;

/**
 * How far it is from each part of the box to the nearest cloud or rain, so that a ray can cross clear air in long
 * steps without asking at each one whether there is anything. Never too far: it holds for every point of a block, in
 * every direction, and allows for the bends the picture puts into the cloud.
 */
export class ClearAir {
  readonly nx: number;
  readonly nUp: number;
  readonly nz: number;
  readonly far: Uint8Array;
  private readonly d: Float32Array;

  /** cell: size of a texel in storm units (x, up, z); most: no need to look further than this, storm units. */
  constructor(
    private readonly size: PackSize,
    private readonly cell: [number, number, number],
    private readonly most: number,
  ) {
    this.nx = Math.ceil(size.nx / BLOCK);
    this.nUp = Math.ceil(size.nUp / BLOCK);
    this.nz = Math.ceil(size.nz / BLOCK);
    this.d = new Float32Array(this.nx * this.nUp * this.nz).fill(most);
    this.far = new Uint8Array(this.d.length);
  }

  /** Finds the blocks with something in them. Less than this does not show: see rainOf(), snowOf() and carve(). */
  measure(vol: Uint8Array, l0: number, l1: number): void {
    const { nx, nUp } = this.size;
    const any = texels(vol);
    let t = l0 * nUp * nx;
    for (let l = l0; l < l1; l++) {
      for (let j = 0; j < nUp; j++) {
        const row = ((l >> 2) * this.nUp + (j >> 2)) * this.nx;
        for (let i = 0; i < nx; i++, t++) {
          if (any[t] === 0) continue;
          const o = t * 4;
          if (vol[o] > 1 || vol[o + 1] > 1 || vol[o + 2] > 9) this.d[row + (i >> 2)] = 0;
        }
      }
    }
  }

  /** Spreads the distances, one direction after the other: the largest of the three gaps counts. */
  spread(): void {
    const { nx, nUp, nz, cell } = this;
    // The picture bends its look-ups by up to a cell and a half, and lets pouches hang down.
    this.along(1, nx, nUp * nz, nx, cell[0], 2.5 * cell[0]);
    this.along(nx, nUp, nx * nz, nx * nUp, cell[1], 2 * cell[1] + 0.45);
    this.along(nx * nUp, nz, nx * nUp, 0, cell[2], 2.5 * cell[2]);
    for (let o = 0; o < this.far.length; o++) this.far[o] = Math.min(255, Math.max(0, this.d[o]) / CLEAR_STEP);
  }

  private along(step: number, n: number, lines: number, jump: number, cell: number, margin: number): void {
    const { d, most } = this;
    const line = new Float32Array(n);
    const side = BLOCK * cell;
    const reach = Math.min(n - 1, Math.ceil((most + margin) / side) + 1);
    for (let k = 0; k < lines; k++) {
      // Lines of a direction start at every place of the two others.
      const start = step === 1 ? k * jump : jump ? Math.floor(k / step) * jump + (k % step) : k;
      for (let i = 0; i < n; i++) line[i] = d[start + i * step];
      for (let i = 0; i < n; i++) {
        let best = line[i];
        for (let q = 1; q <= reach; q++) {
          const gap = (q - 1) * side - margin;
          if (gap >= best) break;
          const a = i >= q ? line[i - q] : most;
          const b = i + q < n ? line[i + q] : most;
          best = Math.min(best, Math.max(gap, Math.min(a, b)));
        }
        d[start + i * step] = best;
      }
    }
  }
}
