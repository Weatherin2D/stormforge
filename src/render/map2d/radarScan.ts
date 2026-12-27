/**
 * Radar products drawn the way a scanning radar records them: one value per
 * gate, on beams half a degree apart from a site in the middle of the map.
 *
 * The simulation's cells are several gates wide, so on their own they would
 * give smooth blobs. A real echo is grainy below that size, because rain is
 * patchy and each gate is a noisy measurement. That grain is added here, for
 * looks only: readouts, contours, and the other map styles never see it.
 *
 * Tornadoes are smaller than a cell as well. The part of their wind the cells
 * cannot hold goes into the gates near them, averaged over the width of the beam.
 * A tornado then shows up the way it does on a real radar: strong wind toward the
 * radar right beside strong wind away from it. `signatures` holds the places
 * where the finished scan has such a pair, found without knowing where the
 * tornadoes are, so one that is too weak, too far off or in clear air is missed.
 */
import type { MapProductId } from "../../sim/mapProducts";
import { NO_DATA, Palette, lutIndex } from "./palette";

const BEAMS = 720;
/** NEXRAD super-resolution gate. */
const GATE_M = 250;
/** Gates along one beam. Beyond this the gates grow instead, as on very large areas. */
const MAX_GATES = 1840;
/** Gates over the site itself that never hold an echo. */
const BLIND_GATES = 2;
/** Weakest echo the scale shows. */
const MIN_DBZ = 5;
/** Stands in for "no echo" between cells, so echo edges fall off. */
const CLEAR_DBZ = -6;

/**
 * How far apart the two sides of a pair can be: next to each other, one degree,
 * or this many metres close to the radar, where the beams crowd together.
 */
const PAIR_BEAMS = 2;
const PAIR_M = 400;
/** Difference across a pair that makes a tornado vortex signature, m/s (70 kt). */
export const TVS_SHEAR = 36;
/** Gates of a signature after its strongest one can be this much weaker. */
const TVS_REST = 22;
/** How many gates in a row along the beam have to show the pair, one of them at full strength. */
const TVS_GATES = 3;
/** Echoes weaker than this give velocities too noisy to trust. */
const TVS_DBZ = 30;

/** A tornado's wind where the radar looks, about 1.5 km up. */
export interface ScanVortex {
  /** Share of the map from the south-west. */
  x: number;
  y: number;
  /** Strongest wind, m/s, and its distance from the middle, m. */
  wind: number;
  core: number;
  spin: 1 | -1;
  /** Width of damaging wind on the ground, m. 0 while nothing is picked up. */
  width: number;
}

/** A tornado vortex signature found in a scan. */
export interface Signature {
  /** Share of the map from the south-west. */
  x: number;
  y: number;
  /** Largest difference across the pair, m/s. */
  shear: number;
  spin: 1 | -1;
}

type Moment = "echo" | "velocity" | "derived";

const MOMENTS: Partial<Record<MapProductId, Moment>> = {
  refl: "echo",
  refl1k: "echo",
  doppler: "velocity",
  echotop: "derived",
  vil: "derived",
};

export function isRadarProduct(id: MapProductId): boolean {
  return id in MOMENTS;
}

/** Velocity is only measured where something reflects the beam. */
export function needsEcho(id: MapProductId): boolean {
  return MOMENTS[id] === "velocity";
}

export interface ScanInput {
  product: MapProductId;
  palette: Palette;
  /** Scale positions, north-up. */
  field: Float32Array;
  /** Reflectivity for a velocity map, on its own scale. */
  echo: { field: Float32Array; palette: Palette } | null;
  /** Simulation seconds. Each scan gets its own noise. */
  time: number;
  /** Speckle from insects, dust, and the ground around the site. */
  clutter: boolean;
  vortices?: ScanVortex[];
}

/** The part of the screen to fill, in device pixels. */
export interface ScanView {
  /** Left and top of the picture. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The whole map in the same pixels. */
  mapX: number;
  mapY: number;
  mapW: number;
  mapH: number;
}

export class RadarScan {
  private nx = 0;
  private ny = 0;
  private extentX = 0;
  private extentY = 0;
  private gates = 0;
  private gateM = GATE_M;
  /** Gate centres in cell units, or -1 outside the map. */
  private gx = new Float32Array(0);
  private gy = new Float32Array(0);
  /** Colour per gate, packed the way the canvas stores it. 0 is no echo. */
  private colour = new Uint32Array(0);
  /** Velocity and echo per gate of the last velocity scan. Echo is 0 where nothing was measured. */
  private speed = new Float32Array(0);
  private strength = new Float32Array(0);
  /** Tornado vortex signatures of the last scan, strongest first. */
  signatures: Signature[] = [];
  private lookup = new Int32Array(0);
  private lookupKey = "";
  private picture: ImageData | null = null;
  private painted = false;

  setArea(nx: number, ny: number, extentX: number, extentY: number): void {
    if (
      nx === this.nx &&
      ny === this.ny &&
      extentX === this.extentX &&
      extentY === this.extentY
    ) {
      return;
    }
    this.nx = nx;
    this.ny = ny;
    this.extentX = extentX;
    this.extentY = extentY;
    const range = Math.hypot(extentX, extentY) / 2;
    this.gateM = Math.max(GATE_M, range / MAX_GATES);
    this.gates = Math.ceil(range / this.gateM);
    const n = BEAMS * this.gates;
    this.gx = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.colour = new Uint32Array(n);
    this.speed = new Float32Array(n);
    this.strength = new Float32Array(n);
    this.lookupKey = "";
    for (let b = 0; b < BEAMS; b++) {
      const a = ((b + 0.5) / BEAMS) * Math.PI * 2;
      const east = Math.sin(a) / extentX;
      const north = Math.cos(a) / extentY;
      for (let g = 0; g < this.gates; g++) {
        const r = (g + 0.5) * this.gateM;
        const u = 0.5 + east * r;
        const v = 0.5 - north * r;
        const i = b * this.gates + g;
        // A gate that straddles the map edge still needs a value.
        const slack = this.gateM / Math.min(extentX, extentY);
        const inside = u > -slack && v > -slack && u < 1 + slack && v < 1 + slack;
        this.gx[i] = inside ? u * nx - 0.5 : -1e6;
        this.gy[i] = v * ny - 0.5;
      }
    }
  }

  /** Measure every gate of one sweep. */
  sweep(input: ScanInput): void {
    this.painted = false;
    const { palette, field, product, time } = input;
    const moment = MOMENTS[product] ?? "derived";
    const scale = palette.meta.scale!;
    const span = scale.max - scale.min;
    const colours = packedColours(palette);
    const near = this.nearVortices(input.vortices ?? []);
    const grain = grainTable();
    const normal = normalTable();
    const echo = moment === "echo" ? { field, palette } : input.echo;
    const echoScale = echo?.palette.meta.scale;
    const echoSpan = echoScale ? echoScale.max - echoScale.min : 1;
    const clear = echoScale ? (CLEAR_DBZ - echoScale.min) / echoSpan : 0;

    // Fine structure lives a few minutes, then blends into the next pattern.
    const slot = Math.floor(time / 180);
    const turn = (time / 180 - slot) * (Math.PI / 2);
    const mixA = Math.cos(turn);
    const mixB = Math.sin(turn);
    const shiftA = hash(slot * 7919 + 13);
    const shiftB = hash((slot + 1) * 7919 + 13);
    const seed = hash(Math.round(time * 10) + 77);
    const cellM = this.extentX / this.nx;
    const texel = (cellM * GRAIN_PER_M * GATE_M) / this.gateM;
    const grainAt = (x: number, y: number, shift: number): number => {
      const tx = ((x * texel) | 0) + (shift & 511);
      const ty = ((y * texel) | 0) + ((shift >>> 9) & 511);
      return grain[((ty & 511) << 9) | (tx & 511)];
    };
    // Very large areas have gates to match, so the speckle reaches further too.
    const clutterM = 15_000 * (this.gateM / GATE_M);

    for (let i = 0; i < this.colour.length; i++) {
      this.colour[i] = 0;
      this.strength[i] = 0;
      const x = this.gx[i];
      const g = i % this.gates;
      if (x < -1e5 || g < BLIND_GATES) continue;
      const y = this.gy[i];
      const h = hash(i ^ seed);
      const g1 = grainAt(x + 9, y + 9, shiftA) * mixA + grainAt(x + 9, y + 9, shiftB) * mixB;
      const g2 = grainAt(y + 40, x + 70, shiftB) * mixA + grainAt(y + 40, x + 70, shiftA) * mixB;
      // Up to about half a cell of ragged edge.
      const sx = x + g1 * 0.3;
      const sy = y + g2 * 0.3;

      const vortex = near.get(i);
      let dbz = 0;
      let seen = true;
      if (echo && echoScale) {
        const rain = echoScale.min + this.at(echo.field, sx, sy, clear) * echoSpan;
        const base = Math.max(rain, vortex?.debris ?? -99);
        const body = Math.min(1, Math.max(0, (base - CLEAR_DBZ) / 12));
        dbz = base + body * (g1 * 2.6 + normal[h & 0xffff] * (2.6 - body));
        // Near the noise floor some gates get through and some do not.
        seen = dbz >= MIN_DBZ && unit(hash(h + 5)) > (0.55 * (15 - dbz)) / 10;
        if (!seen && input.clutter) {
          const r = (g + 0.5) * this.gateM;
          const chance = (moment === "velocity" ? 0.26 : 0.42) * Math.exp(-((r / clutterM) ** 1.3)) * (1 + 0.5 * g2);
          if (unit(h) < chance) {
            const close = Math.exp(-r / (clutterM * 0.12));
            dbz = MIN_DBZ + Math.abs(normal[(h >>> 12) & 0xffff]) * (4 + 7 * close);
            seen = true;
          }
        }
      }
      if (!seen) continue;

      let t: number;
      if (moment === "echo") {
        // Reflectivity is sent in half-dBZ steps.
        t = (Math.round(dbz * 2) / 2 - scale.min) / span;
      } else if (moment === "velocity") {
        const weak = Math.min(1, Math.max(0, (32 - dbz) / 25));
        let v = scale.min + this.at(field, sx, sy, 0.5) * span;
        v += vortex?.speed ?? 0;
        v += g1 * 0.9 + normal[(h >>> 7) & 0xffff] * (0.7 + 2.1 * weak);
        // Now and then a weak gate gives a velocity that means nothing.
        if (unit(hash(h)) < 0.03 * weak) v = (unit(hash(h + 1)) - 0.5) * 56;
        this.speed[i] = v;
        this.strength[i] = echo ? dbz : 99;
        t = (Math.round(v * 2) / 2 - scale.min) / span;
      } else {
        const base = this.at(field, sx, sy, -0.03);
        // Next to nothing, not a measurement.
        if (base < 0.012) continue;
        t = base * (1 + g1 * 0.05 + normal[h & 0xffff] * 0.035);
      }
      this.colour[i] = colours[lutIndex(Math.min(1, Math.max(0, t))) / 3];
    }
    this.signatures = moment === "velocity" ? this.findSignatures() : [];
  }

  /** What each tornado adds to the gates around it. */
  private nearVortices(vortices: ScanVortex[]): Map<number, { speed: number; debris: number }> {
    const out = new Map<number, { speed: number; debris: number }>();
    const cell = Math.max(this.extentX / this.nx, this.extentY / this.ny);
    for (const s of vortices) {
      const east = (s.x - 0.5) * this.extentX;
      const north = (s.y - 0.5) * this.extentY;
      const range = Math.hypot(east, north);
      const reach = Math.max(1500, 2.5 * cell);
      // The cells hold the wind outside about this distance (see vortexForce.ts).
      const held = Math.max(s.core, 0.6 * cell) ** 2;
      const core2 = s.core * s.core;
      const gamma = 2 * s.wind * s.core * s.spin;
      const g0 = Math.max(BLIND_GATES, Math.floor((range - reach) / this.gateM));
      const g1 = Math.min(this.gates - 1, Math.ceil((range + reach) / this.gateM));
      const middle = (Math.atan2(east, north) / (Math.PI * 2)) * BEAMS;
      const wide = Math.min(
        BEAMS / 2 - 1,
        Math.ceil((Math.asin(Math.min(1, reach / Math.max(range, 1))) / (Math.PI * 2)) * BEAMS) + 1,
      );
      for (let d = -wide; d <= wide; d++) {
        const b = (((Math.floor(middle) + d) % BEAMS) + BEAMS) % BEAMS;
        for (let g = g0; g <= g1; g++) {
          let speed = 0;
          let close = Infinity;
          // A gate sees everything in the beam at once, not one point.
          for (let across = -1; across <= 1; across++) {
            const a = ((b + 0.5 + across * 0.5) / BEAMS) * Math.PI * 2;
            for (let along = -1; along <= 1; along++) {
              const r = (g + 0.5 + along / 3) * this.gateM;
              const x = Math.sin(a) * r - east;
              const y = Math.cos(a) * r - north;
              const r2 = x * x + y * y;
              close = Math.min(close, r2);
              const fade = Math.max(0, 1 - r2 / (reach * reach));
              const turn = gamma * (1 / (r2 + core2) - 1 / (r2 + held)) * fade;
              speed += (turn * (Math.cos(a) * x - Math.sin(a) * y)) / 9;
            }
          }
          if (close > reach * reach) continue;
          const i = b * this.gates + g;
          const old = out.get(i);
          // Lofted debris reflects even where there is no rain.
          const size = 0.5 * s.width + 200;
          const debris = s.width > 0 ? 30 + 0.25 * s.wind - 12 * (close / (size * size)) : -99;
          out.set(i, { speed: speed + (old?.speed ?? 0), debris: Math.max(debris, old?.debris ?? -99) });
        }
      }
    }
    return out;
  }

  /** Beams between the two sides of a pair at most, at a gate. */
  private pairWidth(g: number): number {
    const beam = ((g + 0.5) * this.gateM * Math.PI * 2) / BEAMS;
    return Math.min(BEAMS / 6, Math.max(PAIR_BEAMS, Math.round(PAIR_M / beam)));
  }

  /** Look for neighbouring beams with strong wind toward and away from the radar. */
  private findSignatures(): Signature[] {
    const { gates, speed, strength } = this;
    const pairs: { b: number; g: number; shear: number }[] = [];
    for (let b = 0; b < BEAMS; b++) {
      for (let g = BLIND_GATES + 1; g < gates; g++) {
        const i = b * gates + g;
        if (strength[i] < TVS_DBZ) continue;
        const wide = this.pairWidth(g);
        for (let d = Math.ceil(wide / 2); d <= wide; d += Math.max(1, Math.floor(wide / 4))) {
          const o = ((b + d) % BEAMS) * gates + g;
          if (strength[o] < TVS_DBZ) continue;
          // Later beams lie clockwise: away there and toward here turns anticlockwise.
          const shear = speed[o] - speed[i];
          if (Math.abs(shear) >= TVS_REST) pairs.push({ b: b + d / 2, g, shear });
        }
      }
    }
    pairs.sort((p, q) => Math.abs(q.shear) - Math.abs(p.shear));
    const out: Signature[] = [];
    const reach = Math.max(1000, 3 * this.gateM);
    const spot = (p: { b: number; g: number }): [number, number] => {
      const a = ((p.b + 0.5) / BEAMS) * Math.PI * 2;
      const r = (p.g + 0.5) * this.gateM;
      return [Math.sin(a) * r, Math.cos(a) * r];
    };
    const used = new Set<object>();
    for (const top of pairs) {
      if (Math.abs(top.shear) < TVS_SHEAR) break;
      if (used.has(top)) continue;
      const [x, y] = spot(top);
      const rows = new Set<number>([top.g]);
      let wx = 0;
      let wy = 0;
      let w = 0;
      for (const p of pairs) {
        const [px, py] = spot(p);
        if (Math.hypot(px - x, py - y) > reach) continue;
        used.add(p);
        if (Math.sign(p.shear) !== Math.sign(top.shear)) continue;
        let off = Math.abs(p.b - top.b);
        off = Math.min(off, BEAMS - off);
        if (off <= this.pairWidth(top.g)) rows.add(p.g);
        const m = Math.abs(p.shear) - TVS_REST + 1;
        wx += m * px;
        wy += m * py;
        w += m;
      }
      let row = 1;
      for (let g = top.g - 1; rows.has(g); g--) row++;
      for (let g = top.g + 1; rows.has(g); g++) row++;
      if (row < TVS_GATES) continue;
      out.push({
        x: 0.5 + wx / w / this.extentX,
        y: 0.5 + wy / w / this.extentY,
        shear: Math.abs(top.shear),
        spin: top.shear > 0 ? 1 : -1,
      });
    }
    return out;
  }

  /** Paint the last sweep. Every screen pixel takes the gate it falls in. */
  paint(ctx: CanvasRenderingContext2D, view: ScanView): void {
    const { w, h } = view;
    if (w < 1 || h < 1) return;
    // Overlays redraw far more often than the radar turns.
    if (this.aim(view)) this.painted = false;
    if (this.painted && ctx.canvas.width === w && ctx.canvas.height === h) return;
    this.painted = true;
    if (!this.picture || this.picture.width !== w || this.picture.height !== h) {
      this.picture = ctx.createImageData(w, h);
    }
    const out = new Uint32Array(this.picture.data.buffer);
    const { colour, lookup } = this;
    for (let p = 0; p < out.length; p++) out[p] = lookup[p] < 0 ? 0 : colour[lookup[p]];
    ctx.canvas.width = w;
    ctx.canvas.height = h;
    ctx.putImageData(this.picture, 0, 0);
  }

  /** Which gate each pixel shows. False when the map has not moved or changed size. */
  private aim(view: ScanView): boolean {
    const key = Object.values(view).join(",");
    if (key === this.lookupKey) return false;
    this.lookupKey = key;
    const { w, h } = view;
    if (this.lookup.length !== w * h) this.lookup = new Int32Array(w * h);
    const perX = this.extentX / view.mapW;
    const perY = this.extentY / view.mapH;
    const beam = BEAMS / (Math.PI * 2);
    for (let py = 0; py < h; py++) {
      const north = this.extentY / 2 - (view.y + py + 0.5 - view.mapY) * perY;
      for (let px = 0; px < w; px++) {
        const east = (view.x + px + 0.5 - view.mapX) * perX - this.extentX / 2;
        const g = (Math.sqrt(east * east + north * north) / this.gateM) | 0;
        let b = Math.floor(Math.atan2(east, north) * beam);
        if (b < 0) b += BEAMS;
        this.lookup[py * w + px] = g < this.gates ? Math.min(BEAMS - 1, b) * this.gates + g : -1;
      }
    }
    return true;
  }

  /** Scale position between cells, with `clear` where a cell has no data. */
  private at(field: Float32Array, x: number, y: number, clear: number): number {
    const { nx, ny } = this;
    const cx = Math.min(nx - 1, Math.max(0, x));
    const cy = Math.min(ny - 1, Math.max(0, y));
    const i = Math.min(nx - 2, cx | 0);
    const j = Math.min(ny - 2, cy | 0);
    if (i < 0 || j < 0) return field[0] === NO_DATA ? clear : field[0];
    const u = cx - i;
    const v = cy - j;
    const o = j * nx + i;
    const a = field[o] < 0 ? clear : field[o];
    const b = field[o + 1] < 0 ? clear : field[o + 1];
    const c = field[o + nx] < 0 ? clear : field[o + nx];
    const d = field[o + nx + 1] < 0 ? clear : field[o + nx + 1];
    return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
  }
}

function hash(n: number): number {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

/** A hash as a number from 0 to 1. */
function unit(h: number): number {
  return (h >>> 0) / 4294967296;
}

const packed = new WeakMap<Palette, Uint32Array>();

function packedColours(palette: Palette): Uint32Array {
  let out = packed.get(palette);
  if (!out) {
    const { lut } = palette;
    const bytes = new Uint8Array((lut.length / 3) * 4);
    for (let i = 0; i < lut.length / 3; i++) {
      bytes.set([lut[i * 3], lut[i * 3 + 1], lut[i * 3 + 2], 255], i * 4);
    }
    out = new Uint32Array(bytes.buffer);
    packed.set(palette, out);
  }
  return out;
}

let normals: Float32Array | null = null;

/** Bell-curve random numbers, looked up by hash. */
function normalTable(): Float32Array {
  if (normals) return normals;
  normals = new Float32Array(65536);
  for (let i = 0; i < normals.length; i++) {
    const r = Math.sqrt(-2 * Math.log(1 - unit(hash(i * 2 + 1))));
    normals[i] = r * Math.cos(Math.PI * 2 * unit(hash(i * 2 + 2)));
  }
  return normals;
}

/** Grain table texels per metre: one covers 125 m. */
const GRAIN_PER_M = 1 / 125;
let grains: Float32Array | null = null;

/** Repeating 512 x 512 patchy noise from 4 km down to 500 m, unit variance. */
function grainTable(): Float32Array {
  if (grains) return grains;
  const n = 512;
  const out = new Float32Array(n * n);
  for (const [step, gain] of [[32, 1], [16, 0.9], [8, 0.8], [4, 0.6]]) {
    const cells = n / step;
    const knot = (x: number, y: number) =>
      unit(hash((y % cells) * 1031 + (x % cells) + step * 65537)) - 0.5;
    for (let y = 0; y < n; y++) {
      const j = Math.floor(y / step);
      const v = ease(y / step - j);
      for (let x = 0; x < n; x++) {
        const i = Math.floor(x / step);
        const u = ease(x / step - i);
        const top = knot(i, j) * (1 - u) + knot(i + 1, j) * u;
        const low = knot(i, j + 1) * (1 - u) + knot(i + 1, j + 1) * u;
        out[y * n + x] += gain * (top * (1 - v) + low * v);
      }
    }
  }
  let sum = 0;
  let squares = 0;
  for (const v of out) {
    sum += v;
    squares += v * v;
  }
  const mean = sum / out.length;
  const spread = Math.sqrt(squares / out.length - mean * mean);
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - mean) / spread;
  grains = out;
  return out;
}

function ease(t: number): number {
  return t * t * (3 - 2 * t);
}
