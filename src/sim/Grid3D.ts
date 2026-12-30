import { clampClearAir, type ClearAirPlan } from "./clearAir";
import { Levels, type LayerPlan } from "./levels";

export interface GridConfig {
  nx: number;
  ny: number;
  nz: number;
  zTop: number; // meters (domain altitude)
  /**
   * Optional override for base horizontal cell size at reference resolution (64).
   * Default 1000 m. Used only when xExtent/yExtent are omitted (legacy sandbox).
   */
  dxMeters?: number;
  /**
   * Explicit physical domain width/depth in metres. When set, dx = xExtent/nx
   * (and likewise for Y) so resolution sliders change detail only and these
   * control scale.
   */
  xExtent?: number;
  yExtent?: number;
  /** Air leaving through one side comes back in through the opposite side. */
  wrap?: boolean;
  /** Thin layers near the ground and thick ones aloft. Left out: all the same. */
  layers?: LayerPlan | null;
  /** Coarser wind where there is no cloud. Left out: every cell everywhere. */
  clearAir?: ClearAirPlan | null;
}

/** Reference grid count where dx ≈ base cell size. */
const RES_REF = 64;
/** Share of resolution increase that goes to finer cells (rest grows domain). */
const DETAIL_POWER = 0.55;

function cellSizeForAxis(n: number, baseMeters: number): number {
  const scale = Math.pow(RES_REF / Math.max(8, n), DETAIL_POWER);
  return Math.max(250, Math.min(2000, baseMeters * scale));
}

/**
 * Arakawa C-grid layout:
 * - scalars at cell centers (nx × ny × nz)
 * - u on x-faces ((nx+1) × ny × nz), i = 0..nx
 * - v on y-faces (nx × (ny+1) × nz), j = 0..ny
 * - w on z-faces (nx × ny × (nz+1)), k = 0..nz
 */
export class Grid3D {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly zTop: number;
  /** Physical domain width (X), meters. */
  readonly xExtent: number;
  /** Physical domain depth (Y), meters. */
  readonly yExtent: number;
  /** Convenience: max horizontal extent. */
  readonly xyExtent: number;
  readonly dx: number;
  readonly dy: number;
  /** Layer thickness; the mean one when the layers differ. Heights come from `lv`. */
  readonly dz: number;
  readonly lv: Levels;
  /** Cell-center count. */
  readonly n: number;
  readonly nu: number;
  readonly nv: number;
  readonly nw: number;
  /**
   * Opposite sides are joined. The first and last wind face of a row are then the
   * same face, stored twice. Nests and the upstream strips are never wrapped.
   */
  readonly wrap: boolean;
  readonly clearAir: ClearAirPlan | null;

  constructor(cfg: GridConfig) {
    this.nx = Math.max(8, Math.floor(cfg.nx));
    this.ny = Math.max(8, Math.floor(cfg.ny));
    this.nz = Math.max(8, Math.floor(cfg.nz));
    this.zTop = Math.max(2000, cfg.zTop);
    this.wrap = cfg.wrap === true;
    this.clearAir = cfg.clearAir ? clampClearAir(cfg.clearAir) : null;

    if (
      cfg.xExtent != null &&
      cfg.yExtent != null &&
      Number.isFinite(cfg.xExtent) &&
      Number.isFinite(cfg.yExtent)
    ) {
      // Scale is explicit: resolution only changes cell size.
      this.xExtent = Math.max(1000, cfg.xExtent);
      this.yExtent = Math.max(1000, cfg.yExtent);
      this.dx = this.xExtent / this.nx;
      this.dy = this.yExtent / this.ny;
    } else {
      const base = Math.max(200, cfg.dxMeters ?? 1000);
      // Legacy: higher X/Y → smaller cells and a somewhat larger domain.
      this.dx = cellSizeForAxis(this.nx, base);
      this.dy = cellSizeForAxis(this.ny, base);
      this.xExtent = this.nx * this.dx;
      this.yExtent = this.ny * this.dy;
    }
    this.xyExtent = Math.max(this.xExtent, this.yExtent);
    // Z always refines with nz for fixed altitude
    this.lv = new Levels(this.nz, this.zTop, cfg.layers);
    this.dz = this.lv.dz;
    this.n = this.nx * this.ny * this.nz;
    this.nu = (this.nx + 1) * this.ny * this.nz;
    this.nv = this.nx * (this.ny + 1) * this.nz;
    this.nw = this.nx * this.ny * (this.nz + 1);
  }

  /** Column index next to an edge: the far side when wrapped, else the edge column. */
  nearI(i: number): number {
    return nearIdx(i, this.nx, this.wrap);
  }

  nearJ(j: number): number {
    return nearIdx(j, this.ny, this.wrap);
  }

  /** Scalar / cell-center index. */
  idx(i: number, j: number, k: number): number {
    return i + this.nx * (j + this.ny * k);
  }

  /** u-face index; i in [0, nx]. */
  uIdx(i: number, j: number, k: number): number {
    return i + (this.nx + 1) * (j + this.ny * k);
  }

  /** v-face index; j in [0, ny]. */
  vIdx(i: number, j: number, k: number): number {
    return i + this.nx * (j + (this.ny + 1) * k);
  }

  /** w-face index; k in [0, nz]. */
  wIdx(i: number, j: number, k: number): number {
    return i + this.nx * (j + this.ny * k);
  }

  cellCount(): number {
    return this.n;
  }

  /** Rough RAM estimate for main fields (bytes). */
  estimateBytes(): number {
    // Hydrometeors, pressure, staggered winds, surface accumulators, base columns.
    return (
      this.n * 10 +
      this.nu +
      this.nv +
      this.nw +
      this.nx * this.ny * 7 +
      this.nz * 7
    ) * 4;
  }

  /** Cell-centered u from C-grid faces. */
  uCenter(u: Float32Array, i: number, j: number, k: number): number {
    return 0.5 * (u[this.uIdx(i, j, k)] + u[this.uIdx(i + 1, j, k)]);
  }

  /** Cell-centered v from C-grid faces. */
  vCenter(v: Float32Array, i: number, j: number, k: number): number {
    return 0.5 * (v[this.vIdx(i, j, k)] + v[this.vIdx(i, j + 1, k)]);
  }

  /** Cell-centered w from C-grid faces. */
  wCenter(w: Float32Array, i: number, j: number, k: number): number {
    return 0.5 * (w[this.wIdx(i, j, k)] + w[this.wIdx(i, j, k + 1)]);
  }
}

/** An index that may lie past the edge of a row of n cells. */
export function nearIdx(i: number, n: number, wrap: boolean): number {
  if (i >= 0 && i < n) return i;
  if (wrap) return ((i % n) + n) % n;
  return i < 0 ? 0 : n - 1;
}

/** Give both copies of the joined wind faces the same value. */
export function joinFaces(g: Grid3D, u: Float32Array, v: Float32Array): void {
  if (!g.wrap) return;
  for (let k = 0; k < g.nz; k++) {
    for (let j = 0; j < g.ny; j++) u[g.uIdx(g.nx, j, k)] = u[g.uIdx(0, j, k)];
    for (let i = 0; i < g.nx; i++) v[g.vIdx(i, g.ny, k)] = v[g.vIdx(i, 0, k)];
  }
}

/** GPU cloud texture caps. Physics stays on the full grid. */
let volumeDispNx = 160;
let volumeDispNy = 160;
/** Extra vertical samples — coarse Z made towers look like stacked blocks. */
let volumeDispNz = 72;

/** Raise caps on WebGPU storm-scale; keep lower defaults for CPU / weak devices. */
export function setVolumeDisplayCaps(caps: {
  nx: number;
  ny: number;
  nz: number;
}): void {
  volumeDispNx = Math.max(64, Math.min(320, Math.floor(caps.nx)));
  volumeDispNy = Math.max(64, Math.min(320, Math.floor(caps.ny)));
  volumeDispNz = Math.max(32, Math.min(128, Math.floor(caps.nz)));
}

export function getVolumeDisplayCaps(): { nx: number; ny: number; nz: number } {
  return { nx: volumeDispNx, ny: volumeDispNy, nz: volumeDispNz };
}

/** Stride-sampled volume size under the current display caps. */
export function volumeDisplaySize(
  nx: number,
  ny: number,
  nz: number,
  /** Layers of the grid. Unequal ones are drawn on slices of equal height, as many as the caps allow. */
  lv?: Levels,
): { nx: number; ny: number; nz: number; sx: number; sy: number; sz: number } {
  const sx = Math.max(1, Math.ceil(nx / volumeDispNx));
  const sy = Math.max(1, Math.ceil(ny / volumeDispNy));
  if (lv && !lv.even) {
    // Room for the thin layers, as far as the card may be asked for it.
    const most = Math.min(128, Math.round(volumeDispNz * 1.75));
    const rows = Math.min(most, Math.max(nz, Math.ceil(lv.zTop / lv.hMin)));
    return { sx, sy, sz: 1, nx: Math.ceil(nx / sx), ny: Math.ceil(ny / sy), nz: rows };
  }
  const sz = Math.max(1, Math.ceil(nz / volumeDispNz));
  return {
    sx,
    sy,
    sz,
    nx: Math.ceil(nx / sx),
    ny: Math.ceil(ny / sy),
    nz: Math.ceil(nz / sz),
  };
}

/** Which layers slice `row` of `rows` equally high slices shows. */
export interface SliceSource {
  /** Its middle lies between layer lo and the next one, this share of the way up. */
  lo: number;
  up: number;
  /** Layers whose middle lies inside the slice, first and one past the last. */
  from: number;
  to: number;
}

export function sliceSource(lv: Levels, rows: number, row: number): SliceSource {
  const high = lv.zTop / rows;
  const at = Math.max(0, Math.min(lv.nz - 1, lv.levelOf((row + 0.5) * high)));
  const lo = Math.min(lv.nz - 2, Math.floor(at));
  const first = (z: number) => Math.max(0, Math.min(lv.nz, Math.ceil(lv.levelOf(z) - 1e-9)));
  return { lo, up: at - lo, from: first(row * high), to: row === rows - 1 ? lv.nz : first((row + 1) * high) };
}

/**
 * Fill a display volume of a grid with unequal layers. A slice thinner than the layers blends the two around it,
 * a thicker one shows the strongest of those inside, so thin fog is not lost.
 * `write` puts the four bytes of display column i, j on layer k at an offset of the buffer `into` was given.
 */
export function restack(
  lv: Levels,
  d: { nx: number; ny: number; nz: number },
  out: Uint8Array,
  write: (o: number, i: number, j: number, k: number) => void,
  into: (tmp: Uint8Array) => void,
): void {
  const plane = d.nx * d.ny * 4;
  const tmp = new Uint8Array(plane * lv.nz);
  into(tmp);
  for (let k = 0, o = 0; k < lv.nz; k++) {
    for (let j = 0; j < d.ny; j++) for (let i = 0; i < d.nx; i++, o += 4) write(o, i, j, k);
  }
  const wide = d.nx * 4;
  for (let row = 0; row < d.nz; row++) {
    const s = sliceSource(lv, d.nz, row);
    for (let j = 0; j < d.ny; j++) {
      const to = wide * (row + d.nz * (d.ny - 1 - j));
      const at = wide * j;
      const a = s.lo * plane + at;
      const b = a + plane;
      for (let x = 0; x < wide; x++) {
        let v = tmp[a + x] + (tmp[b + x] - tmp[a + x]) * s.up;
        for (let k = s.from; k < s.to; k++) if (tmp[k * plane + at + x] > v) v = tmp[k * plane + at + x];
        out[to + x] = v;
      }
    }
  }
}

/** Copy a full-resolution RGBA volume into a stride-sampled display buffer. */
export function copyFullVolumeToDisplay(
  src: Uint8Array,
  nx: number,
  ny: number,
  nz: number,
  dst: Uint8Array,
  lv?: Levels,
): void {
  const d = volumeDisplaySize(nx, ny, nz, lv);
  const need = d.nx * d.ny * d.nz * 4;
  if (dst.length < need || src.length < nx * ny * nz * 4) return;
  if (lv && !lv.even) {
    let tmp = dst;
    restack(lv, d, dst, (o, i, j, k) => {
      const s = (Math.min(nx - 1, i * d.sx) + nx * (k + nz * (ny - 1 - Math.min(ny - 1, j * d.sy)))) * 4;
      for (let c = 0; c < 4; c++) tmp[o + c] = src[s + c];
    }, (t) => (tmp = t));
    return;
  }
  if (d.sx === 1 && d.sy === 1 && d.sz === 1) {
    dst.set(src.subarray(0, need));
    return;
  }
  // Same layout as packVolumeRGBA: X east, Y up, Z south.
  for (let k = 0; k < d.nz; k++) {
    const ks = Math.min(nz - 1, k * d.sz);
    for (let j = 0; j < d.ny; j++) {
      const js = Math.min(ny - 1, j * d.sy);
      const srcRow = ks + nz * (ny - 1 - js);
      const dstRow = k + d.nz * (d.ny - 1 - j);
      for (let i = 0; i < d.nx; i++) {
        const is = Math.min(nx - 1, i * d.sx);
        const s = (is + nx * srcRow) * 4;
        const o = (i + d.nx * dstRow) * 4;
        dst[o] = src[s];
        dst[o + 1] = src[s + 1];
        dst[o + 2] = src[s + 2];
        dst[o + 3] = src[s + 3];
      }
    }
  }
}

export function perfWarning(grid: Grid3D): string | null {
  const cells = grid.cellCount();
  if (cells > 512 * 512 * 64) {
    return `Very high resolution (${cells.toLocaleString()} cells). Storm-scale WebGPU can hold this better than the CPU fallback; hydrostatic, nests, and painted terrain still run on CPU.`;
  }
  if (cells > 96 * 96 * 48) {
    return `High resolution (${cells.toLocaleString()} cells). Interactive rates depend on WebGPU storm-scale stepping and view packing.`;
  }
  return null;
}

/**
 * Extent + resolution description of a domain, independent of cell count.
 * nx/ny are derived from extent/dx; physical extent is the source of truth.
 * Kept separate from GridConfig (cell-count driven) so a continental extent
 * can be specified with a chosen resolution rather than deriving dx from nx.
 */
export interface DomainConfig {
  extentX: number; // meters
  extentY: number; // meters
  dx: number; // target cell size X (m)
  dy: number; // target cell size Y (m)
  nz: number;
  zTop: number;
}

/** Translate a DomainConfig into a GridConfig that preserves physical extent. */
export function gridConfigFromDomain(domain: DomainConfig): GridConfig {
  const nx = Math.max(8, Math.ceil(domain.extentX / Math.max(1e-3, domain.dx)));
  const ny = Math.max(8, Math.ceil(domain.extentY / Math.max(1e-3, domain.dy)));
  return {
    nx,
    ny,
    nz: Math.max(8, Math.floor(domain.nz)),
    zTop: Math.max(2000, domain.zTop),
    xExtent: domain.extentX,
    yExtent: domain.extentY,
  };
}

/** Build a Grid3D from an extent + cell-size request (extent is the source of truth). */
export function gridFromDomain(domain: DomainConfig): Grid3D {
  return new Grid3D(gridConfigFromDomain(domain));
}

/** Build a grid from cell counts and an explicit physical domain size (km→m upstream). */
export function gridFromExtentAndResolution(
  nx: number,
  ny: number,
  nz: number,
  zTop: number,
  extentX: number,
  extentY: number,
  wrap = false,
  layers: LayerPlan | null = null,
  clearAir: ClearAirPlan | null = null,
): Grid3D {
  return new Grid3D({
    nx,
    ny,
    nz,
    zTop,
    xExtent: extentX,
    yExtent: extentY,
    wrap,
    layers,
    clearAir,
  });
}

/** Report the realized extent/cell size of an existing grid as a DomainConfig
 *  (backward-compatible translation of the old nx/ny-driven grid). */
export function domainFromGrid(grid: Grid3D): DomainConfig {
  return {
    extentX: grid.xExtent,
    extentY: grid.yExtent,
    dx: grid.dx,
    dy: grid.dy,
    nz: grid.nz,
    zTop: grid.zTop,
  };
}
