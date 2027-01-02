/**
 * Which grids the synoptic model runs: the hemisphere, which goes all the way round, and inside it windows
 * with finer cells, each in the one before. A window covers a continent or region that was chosen, or the
 * neighbourhood of the storm simulation once its cells have to be finer than a whole domain can have.
 */
import { CHANNEL_LAT, RING } from "./ChannelModel";
import { BYTES_PER_COLUMN, gridFor, type Grid } from "./grids";

/** A part of the world that can be run on its own, with finer cells than its surroundings. */
export interface Domain {
  id: string;
  label: string;
  /** Continent, or a part of one. */
  kind: "continent" | "region";
  south: boolean;
  /** Degrees east of Greenwich, and degrees from the equator. */
  west: number;
  east: number;
  near: number;
  far: number;
}

const domain = (id: string, label: string, kind: Domain["kind"], south: boolean, west: number, east: number, near: number, far: number): Domain =>
  ({ id, label, kind, south, west, east, near, far });

export const DOMAINS: Domain[] = [
  domain("north-america", "North America", "continent", false, -130, -60, 16, 66),
  domain("europe", "Europe", "continent", false, -14, 42, 33, 70),
  domain("asia", "Asia", "continent", false, 58, 148, 13, 68),
  domain("africa-north", "North Africa and Arabia", "continent", false, -18, 58, 13, 40),
  domain("australia", "Australia", "continent", true, 110, 156, 13, 46),
  domain("south-america", "South America", "continent", true, -82, -34, 13, 57),
  domain("africa-south", "Southern Africa", "continent", true, 8, 42, 13, 40),
  domain("great-plains", "US Great Plains", "region", false, -110, -86, 27, 50),
  domain("us-east", "Eastern United States", "region", false, -94, -66, 25, 49),
  domain("western-europe", "Western Europe", "region", false, -11, 18, 39, 61),
  domain("japan", "Japan and Korea", "region", false, 122, 150, 27, 47),
  domain("australia-southeast", "Southeast Australia", "region", true, 134, 156, 23, 45),
  domain("australia-north", "Northern Australia", "region", true, 112, 154, 13, 27),
  domain("new-zealand", "New Zealand", "region", true, 163, 180, 31, 50),
  domain("pampas", "Argentina and Uruguay", "region", true, -72, -48, 23, 43),
];

export const domainOf = (id: string | undefined): Domain | null => DOMAINS.find((d) => d.id === id) ?? null;

/** A window: where it lies in the grid before it, and what that makes of it. */
export interface Level {
  i0: number;
  j0: number;
  ratio: number;
  nx: number;
  ny: number;
  lon0: number;
  lat0: number;
  dLon: number;
  dLat: number;
  /** Width of a cell at 45°, km. */
  km: number;
  /** Lies around the storm simulation and moves with it. */
  around: boolean;
}

export interface GridPlan {
  root: Grid;
  windows: Level[];
  /** Width of the finest cells, km. */
  km: number;
}

export interface GridWish {
  km: number;
  domain: Domain | null;
  south: boolean;
  /** Middle of the storm simulation, and its larger side, km. */
  lon: number;
  lat: number;
  areaKm: number;
  /** A graphics card does the work. */
  card: boolean;
}

/** Km per degree of longitude at 45°. */
const KM_PER_DEG = 111.195 * Math.SQRT1_2;
/** Columns of air in the window over a domain, at most. */
const DOMAIN_COLUMNS = { card: 420_000, processor: 10_000 };
/** Cells along the sides of a window around the storm simulation. */
const AROUND = { least: 144, most: 320 };

/** Steps of at most five from one grid to the next. */
function steps(total: number): number[] {
  const out: number[] = [];
  let left = total;
  for (let n = total > 1 ? Math.ceil(Math.log(total) / Math.log(5) - 1e-9) : 0; n > 0; n--) {
    const r = Math.max(2, Math.round(left ** (1 / n)));
    out.push(r);
    left /= r;
  }
  return out;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

interface Frame {
  nx: number;
  ny: number;
  lon0: number;
  lat0: number;
  dLon: number;
  dLat: number;
}

/** A window of `w` × `h` cells of `p`, its middle as close to (lon, lat) as the edges allow. */
function inside(p: Frame, whole: boolean, w: number, h: number, lon: number, lat: number, ratio: number, around: boolean): Level {
  w = clamp(Math.ceil(w), 8, p.nx - (whole ? 0 : 4));
  h = clamp(Math.ceil(h), 8, p.ny - 2);
  const east = (((lon - p.lon0) % 360) + 360) % 360;
  let i0 = Math.round(east / p.dLon - w / 2);
  if (!whole) i0 = clamp(Math.round((east > 180 + (p.nx * p.dLon) / 2 ? east - 360 : east) / p.dLon - w / 2), 2, p.nx - 2 - w);
  const j0 = clamp(Math.round((lat - p.lat0) / p.dLat - h / 2), 1, p.ny - 1 - h);
  const dLon = p.dLon / ratio;
  return {
    i0, j0, ratio, nx: w * ratio, ny: h * ratio, dLon, dLat: p.dLat / ratio,
    lon0: p.lon0 + i0 * p.dLon, lat0: p.lat0 + j0 * p.dLat, km: dLon * KM_PER_DEG, around,
  };
}

/** The grids for what is wished. */
export function planGrids(wish: GridWish): GridPlan {
  const { card, domain: d } = wish;
  let root: Grid;
  if (!card) root = wish.km >= 150 && !d ? { nx: 144, ny: 40 } : { nx: 192, ny: 54 };
  else if (d) root = gridFor(wish.km >= 37.5 ? 150 : 75);
  else root = gridFor(Math.max(12.5, wish.km >= 12.5 ? wish.km : 75));
  const rootFrame: Frame = { ...root, lon0: -180, lat0: wish.south ? -CHANNEL_LAT[1] : CHANNEL_LAT[0], dLon: 360 / root.nx, dLat: (CHANNEL_LAT[1] - CHANNEL_LAT[0]) / root.ny };
  // How much finer than the whole map the finest cells are to be.
  const nominal = card ? 28800 / root.nx : 150;
  const total = Math.max(1, Math.round(nominal / wish.km));
  const windows: Level[] = [];
  let frame = rootFrame;
  let done = 1;
  if (d) {
    const lat = (d.south ? -1 : 1) * (d.near + d.far) / 2;
    const w = (d.east - d.west) / rootFrame.dLon;
    const h = (d.far - d.near) / rootFrame.dLat;
    const room = Math.floor(Math.sqrt((card ? DOMAIN_COLUMNS.card : DOMAIN_COLUMNS.processor) / (w * h)));
    const ratios = steps(Math.max(1, Math.min(total, room)));
    for (const [n, ratio] of ratios.entries()) {
      // The grids on the way to the finest one over the domain are a little wider than it.
      const margin = 2 * (ratios.length - 1 - n);
      const level = inside(frame, n === 0, (d.east - d.west) / frame.dLon + 2 * margin, (d.far - d.near) / frame.dLat + 2 * margin, (d.west + d.east) / 2, lat, ratio, false);
      windows.push(level);
      frame = level;
      done *= ratio;
    }
  }
  if (card && total / done >= 1.5) {
    const ratios = steps(Math.round(total / done));
    const dLons: number[] = [];
    ratios.reduce((dLon, r) => (dLons.push(dLon / r), dLon / r), frame.dLon);
    // Width of each window, degrees, from the finest outward: each holds the next with its edges to spare.
    const wide: number[] = [];
    for (let n = ratios.length - 1; n >= 0; n--) {
      const need = n === ratios.length - 1
        ? clamp((1.4 * wish.areaKm) / (dLons[n] * KM_PER_DEG) + 2 * RING, AROUND.least, AROUND.most) * dLons[n]
        : Math.max(AROUND.least * dLons[n], wide[n + 1] + 2 * (RING + 6) * dLons[n]);
      wide[n] = need;
    }
    for (const [n, ratio] of ratios.entries()) {
      // As many kilometres north to south as east to west, in the middle of the storm's area.
      const high = wide[n] * Math.cos((wish.lat * Math.PI) / 180);
      const level = inside(frame, windows.length === 0, wide[n] / frame.dLon, high / frame.dLat, wish.lon, wish.lat, ratio, true);
      windows.push(level);
      frame = level;
    }
  }
  return { root, windows, km: frame.dLon * KM_PER_DEG };
}

/** Graphics memory that all the grids take, bytes. */
export function planBytes(p: GridPlan): number {
  return BYTES_PER_COLUMN * (p.root.nx * p.root.ny + p.windows.reduce((sum, w) => sum + w.nx * w.ny, 0));
}
