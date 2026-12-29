/**
 * Synoptic model: the large-scale weather of one hemisphere.
 *
 * Hydrostatic primitive equations on a sphere, all the way round between two
 * latitudes, on an Arakawa C-grid with twelve layers that follow the surface
 * pressure up to 40 hPa. Highs, lows, fronts and the jet stream are not drawn:
 * they grow out of the temperature contrast between low and high latitudes
 * (baroclinic instability), and the sea, the land and condensation feed them.
 *
 * Kept simple on purpose: flat ground, no day and night (the storm model does
 * that), radiation as a slow pull toward the climate of the season.
 *
 * Layers count upward from the ground, rows from south to north.
 */
import { CP, G, LV, RD, exnerFromP, esatFast } from "../sim/thermo";
import { landShare, landTempK, seaTempK } from "./earth";

const R_EARTH = 6.371e6;
const OMEGA = 7.2921e-5;
/** Pressure at the top of the model, Pa. */
const PT = 4000;
/** Layer edges, as share of the way from the top to the ground. */
const EDGES = [1, 0.975, 0.93, 0.87, 0.79, 0.69, 0.58, 0.47, 0.36, 0.26, 0.17, 0.09, 0];
export const NZ = EDGES.length - 1;
/** Where the winds of the lowest latitudes would no longer balance. */
const F_FLOOR = 4.5e-5;
/** Steps of the flow between two updates of heating, rain and mixing. */
const PHYS_EVERY = 3;

/** Lowest and highest latitude of the channel, degrees from the equator. */
export const CHANNEL_LAT = [12, 72] as const;

export interface ChannelOptions {
  nx: number;
  ny: number;
  south: boolean;
  /** 1–12. */
  month: number;
  seed: number;
}

/** The air over one place. All arrays run upward, one value per layer. */
export interface ModelColumn {
  /** Surface pressure, Pa. */
  ps: number;
  z: Float64Array;
  p: Float64Array;
  theta: Float64Array;
  q: Float64Array;
  u: Float64Array;
  v: Float64Array;
  /** Wind that balances the pressure pattern. */
  ug: Float64Array;
  vg: Float64Array;
}

/** What the map can show: nx × ny values each, south row first. */
export interface ModelMaps {
  /** Sea-level pressure, hPa. */
  mslp: Float32Array;
  /** Temperature near the ground, °C. */
  t2: Float32Array;
  /** Temperature at 850 hPa, °C. */
  t850: Float32Array;
  /** Height of the 500 hPa surface, m. */
  z500: Float32Array;
  /** Rain and snow over the last hours, mm/h. */
  rain: Float32Array;
  /** Cloud cover, 0–1. */
  cloud: Float32Array;
  /** Wind near the ground and at 250 hPa, m/s. */
  u10: Float32Array;
  v10: Float32Array;
  u250: Float32Array;
  v250: Float32Array;
  /** Energy a rising parcel of low-level air would gain, J/kg. */
  cape: Float32Array;
}

export interface ModelSnapshot {
  mu: Float32Array;
  th: Float32Array;
  q: Float32Array;
  u: Float32Array;
  v: Float32Array;
  rainRate: Float32Array;
  time: number;
}

/** Exner function by pressure, read from a fine table: it is needed at every layer edge. */
const EX_STEP = 50;
const EX_TABLE = new Float64Array(2300);
for (let i = 0; i < EX_TABLE.length; i++) EX_TABLE[i] = exnerFromP(Math.max(1, i * EX_STEP));
function exner(p: number): number {
  const x = p / EX_STEP;
  const i = x | 0;
  return EX_TABLE[i] + (EX_TABLE[i + 1] - EX_TABLE[i]) * (x - i);
}

export function randomFrom(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sigF = EDGES;
const sig = new Float64Array(NZ);
const dSig = new Float64Array(NZ);
for (let k = 0; k < NZ; k++) {
  sig[k] = (EDGES[k] + EDGES[k + 1]) / 2;
  dSig[k] = EDGES[k] - EDGES[k + 1];
}

/** Saturation mixing ratio, bounded where the air is very thin. */
function qSat(T: number, p: number): number {
  const e = Math.min(esatFast(T), 0.3 * p);
  return (0.622 * e) / (p - e);
}

export class ChannelModel {
  readonly nx: number;
  readonly ny: number;
  readonly south: boolean;
  readonly month: number;
  readonly seed: number;
  /** Latitude of the southern wall, degrees. */
  readonly lat0: number;
  readonly dLat: number;
  readonly dLon: number;
  /** Step of the flow, s. */
  readonly dt: number;
  /** Seconds since the start. */
  time = 0;
  readonly land: Float32Array;

  /** Mass of the column: surface pressure less the pressure at the top. */
  private mu: Float32Array;
  private th: Float32Array;
  private q: Float32Array;
  private u: Float32Array;
  private v: Float32Array;
  /** Rain since `rainFrom`, mm. */
  private rainSum: Float32Array;
  private rainRate: Float32Array;

  private dMu: Float32Array;
  private dA: Float32Array;
  /** Pressure force on the wind. */
  private dU: Float32Array;
  private dV: Float32Array;
  /** Everything else that changes the wind, for this step and the two before. */
  private gU: Float32Array[];
  private gV: Float32Array[];
  private known = 0;
  private meanMu = 1e5;
  private phi: Float32Array;
  private pi: Float32Array;
  private mfx: Float32Array;
  private mfy: Float32Array;
  /** Mass flux down through the lower edge of each layer. */
  private sd: Float32Array;

  private fluxX: Float32Array;
  private fluxY: Float32Array;

  private dx: Float64Array;
  private cosC: Float64Array;
  private cosF: Float64Array;
  private tanC: Float64Array;
  private tanF: Float64Array;
  private fC: Float64Array;
  private fF: Float64Array;
  private readonly dy: number;
  private xm1: Int32Array;
  private xm2: Int32Array;
  private xp1: Int32Array;
  private xp2: Int32Array;
  /** Surface temperature, K, and how wet the surface is. */
  private ts: Float32Array;
  private wet: Float32Array;
  /** Climate of each row: potential temperature and wind. */
  private thClim: Float64Array;
  private uClim: Float64Array;
  private steps = 0;

  constructor(o: ChannelOptions) {
    const { nx, ny } = o;
    this.nx = nx;
    this.ny = ny;
    this.south = o.south;
    this.month = o.month;
    this.seed = o.seed;
    this.dLat = (CHANNEL_LAT[1] - CHANNEL_LAT[0]) / ny;
    this.dLon = 360 / nx;
    this.lat0 = o.south ? -CHANNEL_LAT[1] : CHANNEL_LAT[0];
    const n = nx * ny;
    const nv = nx * (ny + 1);
    const f = (len: number) => new Float32Array(len);
    this.mu = f(n); this.dMu = f(n);
    this.th = f(n * NZ); this.q = f(n * NZ); this.dA = f(n * NZ);
    this.u = f(n * NZ); this.dU = f(n * NZ);
    this.v = f(nv * NZ); this.dV = f(nv * NZ);
    this.gU = [f(n * NZ), f(n * NZ), f(n * NZ)];
    this.gV = [f(nv * NZ), f(nv * NZ), f(nv * NZ)];
    this.phi = f(n * NZ); this.pi = f(n * NZ);
    this.mfx = f(n * NZ); this.mfy = f(nv * NZ); this.sd = f(n * (NZ + 1));
    this.fluxX = f(n); this.fluxY = f(nv);
    this.rainSum = f(n); this.rainRate = f(n);
    this.ts = f(n); this.wet = f(n);
    this.thClim = new Float64Array(ny * NZ);
    this.uClim = new Float64Array(ny * NZ);

    const rad = Math.PI / 180;
    this.dy = R_EARTH * this.dLat * rad;
    const row = () => new Float64Array(ny + 1);
    this.dx = row(); this.cosC = row(); this.cosF = row(); this.tanC = row(); this.tanF = row(); this.fC = row(); this.fF = row();
    for (let j = 0; j <= ny; j++) {
      const c = (this.lat0 + (j + 0.5) * this.dLat) * rad;
      const s = (this.lat0 + j * this.dLat) * rad;
      this.cosC[j] = Math.cos(c);
      this.cosF[j] = Math.cos(s);
      this.tanC[j] = Math.tan(c) / R_EARTH;
      this.tanF[j] = Math.tan(s) / R_EARTH;
      this.fC[j] = 2 * OMEGA * Math.sin(c);
      this.fF[j] = 2 * OMEGA * Math.sin(s);
      this.dx[j] = R_EARTH * Math.cos(c) * this.dLon * rad;
    }
    const at = (d: number) => Int32Array.from({ length: nx }, (_, i) => (i + d + nx) % nx);
    this.xm1 = at(-1); this.xm2 = at(-2); this.xp1 = at(1); this.xp2 = at(2);

    // Sound-like gravity waves and the jet must not cross more than a cell in a step.
    let dxMin = Infinity;
    for (let j = 0; j < ny; j++) dxMin = Math.min(dxMin, this.dx[j]);
    const limit = 2 / (2 * 330 * Math.hypot(1 / dxMin, 1 / this.dy));
    this.dt = Math.floor((limit * 0.88) / 5) * 5;

    this.land = landShare(nx, ny, this.lat0, this.dLat);
    this.setGround();
    this.setAir();
  }

  /** Sea and land temperature. Land close to the sea is milder than land far inland. */
  private setGround(): void {
    const { nx, ny, land } = this;
    const reach = Math.max(1, Math.round(9 / this.dLon));
    for (let j = 0; j < ny; j++) {
      const lat = this.lat0 + (j + 0.5) * this.dLat;
      const sea = seaTempK(lat, this.month);
      const ground = landTempK(lat, this.month);
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        let around = 0;
        let count = 0;
        for (let b = -reach; b <= reach; b++) {
          const jj = Math.min(ny - 1, Math.max(0, j + b));
          for (let a = -reach; a <= reach; a++) {
            around += land[((i + a + nx) % nx) + jj * nx];
            count++;
          }
        }
        const far = land[c] * (0.35 + 0.65 * (around / count));
        this.ts[c] = sea + (ground - sea) * far;
        this.wet[c] = 1 - 0.62 * land[c];
      }
    }
  }

  /** Air at rest with its climate, wind in balance, and a first set of weak highs and lows. */
  private setAir(): void {
    const { nx, ny } = this;
    const n = nx * ny;
    const rnd = randomFrom(this.seed);
    const MU = 101300 - PT;
    for (let j = 0; j < ny; j++) {
      const lat = Math.abs(this.lat0 + (j + 0.5) * this.dLat);
      let mean = 0;
      for (let i = 0; i < nx; i++) mean += this.ts[i + j * nx] / nx;
      const s2 = Math.sin((lat * Math.PI) / 180) ** 2;
      // Drier and more stable toward the pole, with a lower and warmer tropopause.
      const lapse = 0.0066 - 0.0018 * s2 - 0.0008 * Math.max(0, (273 - mean) / 25);
      const strat = 203 + 17 * s2;
      for (let k = 0; k < NZ; k++) {
        const p = PT + sig[k] * MU;
        const T0 = (mean - 1.5) * Math.pow(p / (PT + MU), (RD * lapse) / G);
        const T = strat + 4 * Math.log1p(Math.exp((T0 - strat) / 4));
        this.thClim[j + k * ny] = T / exnerFromP(p);
        const rh = 0.78 * Math.max(0.08, (sig[k] - 0.15) / 0.85);
        for (let i = 0; i < nx; i++) {
          const id = i + nx * (j + ny * k);
          this.th[id] = this.thClim[j + k * ny];
          this.q[id] = rh * qSat(T, p);
        }
      }
    }
    this.mu.fill(MU);
    this.balance();
    for (let k = 0; k < NZ; k++) for (let j = 0; j < ny; j++) this.uClim[j + k * ny] = this.u[nx * (j + ny * k)];

    // Highs and lows of a developed sky, with cold and warm air beside them.
    const waves = Math.round(26 * (0.8 + 0.4 * rnd()));
    for (let w = 0; w < waves; w++) {
      const lon = rnd() * 360;
      const lat = 28 + 34 * rnd();
      const r = 700e3 + 700e3 * rnd();
      const hPa = (rnd() < 0.5 ? -1 : 1) * (4 + 7 * rnd());
      const warm = (rnd() < 0.5 ? -1 : 1) * (1.5 + 3 * rnd());
      for (let j = 0; j < ny; j++) {
        const here = this.lat0 + (j + 0.5) * this.dLat;
        const dy = ((Math.abs(here) - lat) * this.dy) / this.dLat;
        for (let i = 0; i < nx; i++) {
          const dLon = ((((i + 0.5) * this.dLon - lon + 540) % 360) - 180) / this.dLon;
          const dx = dLon * this.dx[j];
          const g = Math.exp(-(dx * dx + dy * dy) / (r * r));
          if (g < 1e-3) continue;
          const c = i + j * nx;
          this.mu[c] += hPa * 100 * g;
          // The warm and cold air lies a quarter wave to the side of the centre.
          const side = Math.exp(-((dx - 0.8 * r) ** 2 + dy * dy) / (r * r));
          for (let k = 0; k < 9; k++) this.th[c + k * n] += warm * side * (1 - k / 9);
        }
      }
    }
    this.balance();
  }

  /** Set the wind that balances the present pressure and temperature. */
  private balance(): void {
    const { nx, ny } = this;
    const n = nx * ny;
    this.pressure();
    this.dU.fill(0);
    this.dV.fill(0);
    this.pressureForce();
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < ny; j++) {
        const fc = this.floorF(this.fC[j]);
        const ff = this.floorF(this.fF[j]);
        for (let i = 0; i < nx; i++) {
          const id = i + nx * j + n * k;
          const vb = k * nx * (ny + 1);
          const e = i;
          const w = this.xm1[i];
          // The outer rows have no force across the wall: take the one inside.
          const lo = Math.max(1, j) * nx + vb;
          const hi = Math.min(ny - 1, j + 1) * nx + vb;
          const fy = 0.25 * (this.dV[lo + e] + this.dV[lo + w] + this.dV[hi + e] + this.dV[hi + w]);
          this.u[id] = fy / fc;
          if (j === 0) {
            this.v[i + vb] = 0;
            continue;
          }
          const r1 = this.xp1[i];
          const fx = 0.25 * (this.dU[id] + this.dU[id - nx] + this.dU[r1 + nx * j + n * k] + this.dU[r1 + nx * (j - 1) + n * k]);
          this.v[i + nx * j + vb] = -fx / ff;
        }
      }
      for (let i = 0; i < nx; i++) this.v[i + nx * ny + k * nx * (ny + 1)] = 0;
    }
  }

  private floorF(f: number): number {
    return Math.sign(f) * Math.max(F_FLOOR, Math.abs(f));
  }

  /** Exner function and height of every layer, integrated up from the ground. */
  private pressure(): void {
    const { nx, ny, mu, th, q, phi, pi } = this;
    const n = nx * ny;
    for (let c = 0; c < n; c++) {
      const m = mu[c];
      let below = exner(PT + m);
      let h = 0;
      for (let k = 0; k < NZ; k++) {
        const id = c + k * n;
        const mid = exner(PT + sig[k] * m);
        const above = exner(PT + sigF[k + 1] * m);
        const thv = CP * th[id] * (1 + 0.608 * q[id]);
        h += thv * (below - mid);
        phi[id] = h;
        pi[id] = mid;
        h += thv * (mid - above);
        below = above;
      }
    }
  }

  /** Adds the pressure force to the wind tendencies. */
  private pressureForce(): void {
    const { nx, ny, th, q, phi, pi, dU, dV, dx, dy, xm1 } = this;
    const n = nx * ny;
    const half = 0.5 * CP;
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      const vb = k * nx * (ny + 1);
      for (let j = 0; j < ny; j++) {
        const rx = 1 / dx[j];
        const ry = 1 / dy;
        const r = b + j * nx;
        for (let i = 0; i < nx; i++) {
          const c = r + i;
          const w = r + xm1[i];
          const tc = th[c] * (1 + 0.608 * q[c]);
          dU[c] -= rx * (phi[c] - phi[w] + half * (tc + th[w] * (1 + 0.608 * q[w])) * (pi[c] - pi[w]));
          if (j === 0) continue;
          const s = c - nx;
          dV[vb + j * nx + i] -= ry * (phi[c] - phi[s] + half * (tc + th[s] * (1 + 0.608 * q[s])) * (pi[c] - pi[s]));
        }
      }
    }
  }

  /** Air passing through every side of every cell. */
  private massFlow(): void {
    const { nx, ny, mu, u, v, dMu, mfx, mfy, sd, dx, dy, cosC, cosF, xm1, xp1 } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    // Air through the sides of every cell, and what that leaves to pass up and down.
    for (let k = 0; k < NZ; k++) {
      for (let j = 0; j < ny; j++) {
        const r = j * nx;
        for (let i = 0; i < nx; i++) {
          const c = r + i;
          mfx[c + k * n] = 0.5 * (mu[c] + mu[r + xm1[i]]) * u[c + k * n];
          if (j > 0) mfy[c + k * nxv] = 0.5 * (mu[c] + mu[c - nx]) * v[c + k * nxv] * cosF[j];
        }
      }
    }
    for (let j = 0; j < ny; j++) {
      const rx = 1 / dx[j];
      const ry = 1 / (dy * cosC[j]);
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const e = xp1[i] + j * nx;
        let sum = 0;
        // From the top down: sd holds the mass going down through each edge.
        sd[c + NZ * n] = 0;
        for (let k = NZ - 1; k >= 0; k--) {
          const kv = k * nxv;
          sum += dSig[k] * (rx * (mfx[e + k * n] - mfx[c + k * n]) + ry * (mfy[c + nx + kv] - mfy[c + kv]));
          sd[c + k * n] = -sum;
        }
        dMu[c] = -sum;
        for (let k = 0; k < NZ; k++) sd[c + k * n] += sigF[k] * sum;
        sd[c] = 0;
      }
    }

  }

  /**
   * Heat or vapour carried by the air: what leaves one cell enters the next.
   * Third-order upwind in space and time (Hundsdorfer and Trompert 1994).
   */
  private carry(a: Float32Array, upwind: boolean): void {
    const { nx, ny, dA, mu, dMu, sd, dt } = this;
    const n = nx * ny;
    for (let k = 0; k < NZ; k++) {
      this.sideFluxes(a, k);
      this.gather(dA, k);
    }
    // Up and down. Mass going down leaves through the lower edge of a layer.
    for (let k = 1; k < NZ; k++) {
      const up = k * n;
      const lo = up - n;
      const ru = 1 / dSig[k];
      const rl = 1 / dSig[k - 1];
      const rate = (2 * dt) / (dSig[k] + dSig[k - 1]);
      for (let c = 0; c < n; c++) {
        const s = sd[up + c];
        const x = a[up + c];
        const y = a[lo + c];
        // Share of the layer that passes in this step; vapour leans further to the side it comes from.
        const cr = Math.min(1, Math.max(-1, (s * rate) / mu[c]));
        const lean = upwind ? (s > 0 ? 0.35 + 0.65 * cr : -0.35 + 0.65 * cr) : cr;
        const f = 0.5 * s * (x + y + lean * (x - y));
        dA[up + c] -= ru * f;
        dA[lo + c] += rl * f;
      }
    }
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      for (let c = 0; c < n; c++) a[b + c] = (mu[c] * a[b + c] + dt * dA[b + c]) / (mu[c] + dt * dMu[c]);
    }
  }

  /** Flux of `a` through the west and south face of each cell of one layer. */
  private sideFluxes(a: Float32Array, k: number): void {
    const { nx, ny, mfx, mfy, fluxX, fluxY, dx, dy, cosF, dt } = this;
    const b = k * nx * ny;
    const kv = k * nx * (ny + 1);
    const perMass = 1 / this.meanMu;
    for (let j = 0; j < ny; j++) {
      const row = j * nx;
      const r = b + row;
      const cx = (dt / dx[j]) * perMass;
      let a0 = a[r + nx - 2];
      let a1 = a[r + nx - 1];
      let a2 = a[r];
      for (let i = 0; i < nx; i++) {
        const a3 = a[i + 1 < nx ? r + i + 1 : r];
        const s = mfx[r + i];
        const cr = Math.abs(s) * cx;
        const d0 = ((2 - cr) * (1 - cr)) * (1 / 6);
        const d1 = (1 - cr * cr) * (1 / 6);
        fluxX[row + i] = s * (s >= 0 ? a1 + d0 * (a2 - a1) + d1 * (a1 - a0) : a2 + d0 * (a1 - a2) + d1 * (a2 - a3));
        a0 = a1;
        a1 = a2;
        a2 = a3;
      }
      if (j === 0) continue;
      const s2 = j > 1 ? r - 2 * nx : r - nx;
      const s1 = r - nx;
      const n1 = j < ny - 1 ? r + nx : r;
      const v = kv + row;
      const cy = (dt / (dy * cosF[j])) * perMass;
      for (let i = 0; i < nx; i++) {
        const s = mfy[v + i];
        const lo = a[s1 + i];
        const hi = a[r + i];
        const cr = Math.abs(s) * cy;
        const d0 = ((2 - cr) * (1 - cr)) * (1 / 6);
        const d1 = (1 - cr * cr) * (1 / 6);
        fluxY[row + i] = s * (s >= 0 ? lo + d0 * (hi - lo) + d1 * (lo - a[s2 + i]) : hi + d0 * (lo - hi) + d1 * (hi - a[n1 + i]));
      }
    }
  }

  private gather(out: Float32Array, k: number): void {
    const { nx, ny, fluxX, fluxY, dx, dy, cosC } = this;
    const b = k * nx * ny;
    for (let j = 0; j < ny; j++) {
      const rx = 1 / dx[j];
      const ry = 1 / (dy * cosC[j]);
      const row = j * nx;
      for (let i = 0; i < nx; i++) {
        const c = row + i;
        const e = i + 1 < nx ? c + 1 : row;
        out[b + c] = -(rx * (fluxX[e] - fluxX[c]) + ry * (fluxY[c + nx] - fluxY[c]));
      }
    }
  }

  /** Carrying of the wind by itself, and the turning of the Earth, for one row of one layer. */
  private windRow(j: number, k: number): void {
    const { nx, ny, u, v, mu, sd, dx, dy, xm1, xm2, xp1, xp2 } = this;
    const gU = this.gU[0];
    const gV = this.gV[0];
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const b = k * n;
    const row = j * nx;
    const r = b + row;
    const vr = row + k * nxv;
    const rs = 0.5 / dSig[k];
    const up = k < NZ - 1;
    const down = k > 0;
    const sixth = 1 / 6;
    const rx = sixth / dx[j];
    const ry = sixth / dy;
    const f = this.fC[j];
    const tan = this.tanC[j];
    const s1 = j > 0 ? -nx : 0;
    const s2 = j > 1 ? -2 * nx : s1;
    const n1 = j < ny - 1 ? nx : 0;
    const n2 = j < ny - 2 ? 2 * nx : n1;
    for (let i = 0; i < nx; i++) {
      const c = r + i;
      const w = xm1[i];
      const m1 = r + w;
      const uc = u[c];
      const vc = 0.25 * (v[vr + i] + v[vr + w] + v[vr + nx + i] + v[vr + nx + w]);
      // Third-order upwind differences: smooth where the flow is, and no grid noise.
      const ux = uc >= 0
        ? 2 * u[r + xp1[i]] + 3 * uc - 6 * u[m1] + u[r + xm2[i]]
        : -2 * u[m1] - 3 * uc + 6 * u[r + xp1[i]] - u[r + xp2[i]];
      const uy = vc >= 0
        ? 2 * u[c + n1] + 3 * uc - 6 * u[c + s1] + u[c + s2]
        : -2 * u[c + s1] - 3 * uc + 6 * u[c + n1] - u[c + n2];
      let du = (f + uc * tan) * vc - uc * ux * rx - vc * uy * ry;
      const rm = rs / (mu[row + i] + mu[row + w]);
      if (down) du += rm * (sd[c] + sd[m1]) * (u[c - n] - uc);
      if (up) du += rm * (sd[c + n] + sd[m1 + n]) * (uc - u[c + n]);
      gU[c] = du;
    }
    if (j === 0) return;
    const ff = this.fF[j];
    const tanF = this.tanF[j];
    const rxF = sixth / (0.5 * (dx[j] + dx[j - 1]));
    const vS = j > 1 ? -nx : 0;
    const vS2 = j > 2 ? -2 * nx : vS;
    const vN2 = j < ny - 1 ? 2 * nx : nx;
    for (let i = 0; i < nx; i++) {
      const c = r + i;
      const e = r + xp1[i];
      const vi = vr + i;
      const vv = v[vi];
      const uv = 0.25 * (u[c] + u[e] + u[c - nx] + u[e - nx]);
      const vx = uv >= 0
        ? 2 * v[vr + xp1[i]] + 3 * vv - 6 * v[vr + xm1[i]] + v[vr + xm2[i]]
        : -2 * v[vr + xm1[i]] - 3 * vv + 6 * v[vr + xp1[i]] - v[vr + xp2[i]];
      const vy = vv >= 0
        ? 2 * v[vi + nx] + 3 * vv - 6 * v[vi + vS] + v[vi + vS2]
        : -2 * v[vi + vS] - 3 * vv + 6 * v[vi + nx] - v[vi + vN2];
      let dv = -(ff + uv * tanF) * uv - uv * vx * rxF - vv * vy * ry;
      const rn = rs / (mu[row + i] + mu[row + i - nx]);
      if (down) dv += rn * (sd[c] + sd[c - nx]) * (v[vi - nxv] - vv);
      if (up) dv += rn * (sd[c + n] + sd[c + n - nx]) * (vv - v[vi + nxv]);
      gV[vi] = dv;
    }
  }

  /**
   * One step of the flow. Pressure, heat and vapour move first, with the wind as
   * it is; the wind then answers to the new pressure. The carrying of the wind is
   * taken from this step and the two before it (Adams-Bashforth).
   */
  step(): void {
    const { nx, ny, mu, q, u, v, dMu, dU, dV, dt } = this;
    const n = nx * ny;
    this.gU.unshift(this.gU.pop()!);
    this.gV.unshift(this.gV.pop()!);
    let sum = 0;
    for (let c = 0; c < n; c++) sum += mu[c];
    this.meanMu = sum / n;
    this.massFlow();
    for (let k = 0; k < NZ; k++) for (let j = 0; j < ny; j++) this.windRow(j, k);
    this.carry(this.th, false);
    this.carry(q, true);
    for (let c = 0; c < n; c++) mu[c] += dt * dMu[c];
    for (let i = 0; i < q.length; i++) if (q[i] < 1e-9) q[i] = 0;
    this.pressure();
    dU.fill(0);
    dV.fill(0);
    this.pressureForce();
    this.known = Math.min(3, this.known + 1);
    const [a, b, c] = this.known === 3 ? [23 / 12, -16 / 12, 5 / 12] : this.known === 2 ? [1.5, -0.5, 0] : [1, 0, 0];
    this.push(u, dU, this.gU, a, b, c);
    this.push(v, dV, this.gV, a, b, c);
    this.calmDivergence();
    this.time += dt;
    if (++this.steps % PHYS_EVERY === 0) this.physics(dt * PHYS_EVERY);
  }

  private push(w: Float32Array, force: Float32Array, g: Float32Array[], a: number, b: number, c: number): void {
    const { dt } = this;
    const [g0, g1, g2] = g;
    for (let i = 0; i < w.length; i++) w[i] += dt * (force[i] + a * g0[i] + b * g1[i] + c * g2[i]);
  }

  /** Damps gravity waves, which carry noise and no weather. */
  private calmDivergence(): void {
    const { nx, ny, u, v, dx, dy, cosC, cosF, xm1, xp1, phi } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      const vb = k * nxv;
      // Stronger near the top, so waves do not come back down from the lid.
      const top = k >= NZ - 2 ? 3 : 1;
      for (let j = 0; j < ny; j++) {
        const ry = 1 / (dy * cosC[j]);
        for (let i = 0; i < nx; i++) {
          phi[i + j * nx] =
            (u[b + j * nx + xp1[i]] - u[b + j * nx + i]) / dx[j] +
            (v[vb + (j + 1) * nx + i] * cosF[j + 1] - v[vb + j * nx + i] * cosF[j]) * ry;
        }
      }
      for (let j = 0; j < ny; j++) {
        const nu = 0.02 * top * Math.min(dx[j], dy) ** 2;
        for (let i = 0; i < nx; i++) {
          const c = i + j * nx;
          u[b + c] += (nu / dx[j]) * (phi[c] - phi[xm1[i] + j * nx]);
          if (j > 0) v[vb + c] += (nu / dy) * (phi[c] - phi[c - nx]);
        }
      }
    }
  }

  /** Everything but the flow: ground, mixing, rain, thunderstorms, radiation, and the walls. */
  private physics(dt: number): void {
    const { nx, ny, mu, th, q, u, v, ts, wet, land, xm1, xp1, rainSum, rainRate } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const T = new Float64Array(NZ);
    const Q = new Float64Array(NZ);
    const P = new Float64Array(NZ);
    const E = new Float64Array(NZ);
    const dm = new Float64Array(NZ);
    /** Drag at each column, used for the wind afterwards. */
    const drag = this.phi;
    const keep = Math.exp(-dt / (2 * 3600));
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const m = mu[c];
        for (let k = 0; k < NZ; k++) {
          P[k] = PT + sig[k] * m;
          E[k] = exner(P[k]);
          T[k] = th[c + k * n];
          Q[k] = q[c + k * n];
          dm[k] = (dSig[k] * m) / G;
        }
        // Heat and vapour from the ground.
        const uu = 0.5 * (u[c] + u[xp1[i] + j * nx]);
        const vv = 0.5 * (v[c] + v[c + nx]);
        const speed = Math.hypot(uu, vv);
        const ps = PT + m;
        const thG = ts[c] / exner(ps);
        const unstable = thG > T[0] ? 1 : 0.35;
        const rho = P[0] / (RD * T[0] * E[0]);
        const ex = (rho * (speed + 3) * (0.0012 + 0.0012 * land[c]) * unstable * dt) / dm[0];
        const f = ex / (1 + ex);
        T[0] += f * (thG - T[0]);
        const qG = qSat(ts[c], ps);
        if (qG * 0.98 > Q[0]) Q[0] += wet[c] * f * (0.98 * qG - Q[0]);
        drag[c] = 1 / (1 + (rho * (speed + 1) * (0.0013 + 0.0032 * land[c]) * dt) / dm[0]);
        // Turbulence near the ground, and overturning wherever warm air lies under cold.
        for (let pass = 0; pass < 2; pass++) {
          for (let k = 0; k < NZ - 1; k++) {
            const lift = T[k] * (1 + 0.608 * Q[k]) - T[k + 1] * (1 + 0.608 * Q[k + 1]);
            const rate = lift > 0 ? 1 : k < 3 ? 0.5 * (dt / 7200) * Math.min(2, speed / 8) : 0;
            if (rate <= 0) continue;
            const share = dm[k] / (dm[k] + dm[k + 1]);
            const mT = T[k] * share + T[k + 1] * (1 - share);
            const mQ = Q[k] * share + Q[k + 1] * (1 - share);
            T[k] += rate * (mT - T[k]);
            T[k + 1] += rate * (mT - T[k + 1]);
            Q[k] += rate * (mQ - Q[k]);
            Q[k + 1] += rate * (mQ - Q[k + 1]);
          }
        }
        let rain = this.convect(T, Q, P, E, dm, dt);
        // Cloud and rain where the air is saturated.
        for (let k = 0; k < NZ; k++) {
          const t = T[k] * E[k];
          const qs = qSat(t, P[k]);
          const limit = k < 2 ? 0.98 : 0.94;
          if (Q[k] <= limit * qs) continue;
          const gain = (LV / CP) * ((qs * 4303) / ((t - 29.65) * (t - 29.65)));
          const out = (Q[k] - limit * qs) / (1 + limit * gain);
          Q[k] -= out;
          T[k] += ((LV / CP) * out) / E[k];
          rain += out * dm[k];
        }
        rainSum[c] += rain;
        rainRate[c] = rainRate[c] * keep + ((rain * 3600) / dt) * (1 - keep);
        // Radiation: a slow pull toward the season's climate, slower near the ground where the surface rules.
        for (let k = 0; k < NZ; k++) {
          const tau = (sig[k] > 0.75 ? 25 : 16) * 86400;
          th[c + k * n] = T[k] + (dt / tau) * (this.thClim[j + k * ny] - T[k]);
          q[c + k * n] = Q[k];
        }
      }
    }
    // Friction of the ground, shared with the layers it stirs.
    for (let j = 0; j < ny; j++) {
      const edge = Math.min(j, ny - 1 - j);
      const wall = edge < 4 ? (dt / 21600) * (1 - edge / 4) : 0;
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        const dU = 0.5 * (drag[c] + drag[xm1[i] + j * nx]);
        u[c] *= dU;
        if (j > 0) v[c] *= 0.5 * (drag[c] + drag[c - nx]);
        for (let k = 0; k < 3; k++) {
          const mix = (k === 2 ? 0.12 : 0.3) * Math.min(1, dt / 1800);
          const a = c + k * n;
          const share = dSig[k] / (dSig[k] + dSig[k + 1]);
          const mu1 = u[a] * share + u[a + n] * (1 - share);
          u[a] += mix * (mu1 - u[a]);
          u[a + n] += mix * (mu1 - u[a + n]);
          if (j === 0) continue;
          const d = c + k * nxv;
          const mv = v[d] * share + v[d + nxv] * (1 - share);
          v[d] += mix * (mv - v[d]);
          v[d + nxv] += mix * (mv - v[d + nxv]);
        }
        // Weather that reaches a wall fades into the climate there.
        const lid = dt / (1.5 * 86400);
        for (let k = 0; k < NZ; k++) {
          const w = Math.min(1, wall + (k === NZ - 1 ? lid : 0));
          if (w === 0) continue;
          const id = c + k * n;
          u[id] += w * (this.uClim[j + k * ny] - u[id]);
          if (j > 0) v[c + k * nxv] -= w * v[c + k * nxv];
          if (wall > 0) th[id] += wall * (this.thClim[j + k * ny] - th[id]);
        }
      }
    }
  }

  private tRef = new Float64Array(NZ);
  private qRef = new Float64Array(NZ);

  /**
   * Showers and thunderstorms, which are far smaller than a cell. Where low air
   * can rise freely, the column is brought toward the state such storms leave
   * behind (Betts and Miller 1986, as simplified by Frierson 2007).
   * T is potential temperature. Returns the rain, mm.
   */
  private convect(T: Float64Array, Q: Float64Array, P: Float64Array, E: Float64Array, dm: Float64Array, dt: number): number {
    const { tRef, qRef } = this;
    const from = T[1] * (1 + 0.61 * Q[1]) > T[0] * (1 + 0.61 * Q[0]) + 1 ? 1 : 0;
    const cape = this.lift(T, Q, P, E, from);
    if (cape.j < 150 || cape.cin > 60) return 0;
    const share = 1 - Math.exp(-dt / (3 * 3600));
    let dq = 0;
    let dh = 0;
    let mass = 0;
    for (let k = from; k <= cape.top; k++) {
      const t = tRef[k];
      qRef[k] = Math.min(0.78 * qSat(t, P[k]), 1);
      dq += (Q[k] - qRef[k]) * dm[k];
      dh += (t - T[k] * E[k]) * dm[k];
      mass += dm[k];
    }
    if (dq <= 0) return 0;
    // Heating and rain must match: shift the target temperature until they do.
    const fix = ((LV / CP) * dq - dh) / mass;
    const cap = Math.min(1, 6 / Math.max(6, Math.abs(fix)));
    for (let k = from; k <= cape.top; k++) {
      const t = T[k] * E[k];
      T[k] = (t + share * cap * (tRef[k] + fix - t)) / E[k];
      Q[k] += share * cap * (qRef[k] - Q[k]);
    }
    return share * cap * dq;
  }

  private lifted = { j: 0, cin: 0, top: 0 };

  /** Lift air from layer `from`; leaves its temperature on the way up in tRef. */
  private lift(T: Float64Array, Q: Float64Array, P: Float64Array, E: Float64Array, from: number) {
    const { tRef, lifted } = this;
    let t = T[from] * E[from];
    let qp = Q[from];
    let j = 0;
    let cin = 0;
    let best = 0;
    let top = from;
    let dip = 0;
    tRef[from] = t;
    for (let k = from + 1; k < NZ - 1; k++) {
      // Dry ascent, then condense what is too much. Two rounds are enough.
      t *= E[k] / E[k - 1];
      for (let r = 0; r < 2; r++) {
        const qs = qSat(t, P[k]);
        if (qp <= qs && r === 0) break;
        const out = (qp - qs) / (1 + ((LV * LV) / (CP * 461.5)) * (qs / (t * t)));
        qp -= out;
        t += (LV / CP) * out;
      }
      tRef[k] = t;
      const env = T[k] * E[k] * (1 + 0.608 * Q[k]);
      const gain = RD * (t * (1 + 0.608 * qp) - env) * Math.log(P[k - 1] / P[k]);
      j += gain;
      if (j < dip) dip = j;
      if (j - dip > best) {
        best = j - dip;
        cin = -dip;
        top = k;
      }
      if (gain < 0 && best > 0 && j - dip < best * 0.6) break;
    }
    lifted.j = best;
    lifted.cin = cin;
    lifted.top = top;
    return lifted;
  }

  /** Step until `until` seconds. */
  runTo(until: number): void {
    while (this.time < until - 1e-6) this.step();
  }

  /** False once numbers have gone out of any weather's range. */
  healthy(): boolean {
    for (let c = 0; c < this.mu.length; c += 7) {
      const m = this.mu[c];
      if (!(m > 80000 && m < 112000)) return false;
    }
    for (let c = 0; c < this.u.length; c += 13) if (!(Math.abs(this.u[c]) < 180)) return false;
    return true;
  }

  /** A copy to come back to with `restore`. */
  snapshot(): ModelSnapshot {
    const { mu, th, q, u, v, rainRate, time } = this;
    return { mu: mu.slice(), th: th.slice(), q: q.slice(), u: u.slice(), v: v.slice(), rainRate: rainRate.slice(), time };
  }

  restore(s: ModelSnapshot): void {
    for (const key of ["mu", "th", "q", "u", "v", "rainRate"] as const) this[key].set(s[key]);
    this.time = s.time;
    this.known = 0;
  }

  /** Continue the weather of a coarser model on this grid. */
  takeFrom(o: ChannelModel): void {
    const { nx, ny } = this;
    const n = nx * ny;
    const no = o.nx * o.ny;
    const read = (a: Float32Array, base: number, rows: number, x: number, y: number) => {
      const yy = Math.min(rows - 1, Math.max(0, y));
      const j0 = Math.min(rows - 2, Math.floor(yy));
      const fy = yy - j0;
      const xx = ((x % o.nx) + o.nx) % o.nx;
      const i0 = Math.floor(xx) % o.nx;
      const i1 = (i0 + 1) % o.nx;
      const fx = xx - Math.floor(xx);
      const at = base + j0 * o.nx;
      return (
        (a[at + i0] * (1 - fx) + a[at + i1] * fx) * (1 - fy) +
        (a[at + o.nx + i0] * (1 - fx) + a[at + o.nx + i1] * fx) * fy
      );
    };
    const sx = o.nx / nx;
    const sy = o.ny / ny;
    for (let j = 0; j <= ny; j++) {
      const yc = (j + 0.5) * sy - 0.5;
      const yf = j * sy;
      for (let i = 0; i < nx; i++) {
        const xc = (i + 0.5) * sx - 0.5;
        const xf = i * sx;
        const c = i + j * nx;
        if (j < ny) {
          this.mu[c] = read(o.mu, 0, o.ny, xc, yc);
          this.rainRate[c] = read(o.rainRate, 0, o.ny, xc, yc);
        }
        for (let k = 0; k < NZ; k++) {
          if (j < ny) {
            this.th[c + k * n] = read(o.th, k * no, o.ny, xc, yc);
            this.q[c + k * n] = read(o.q, k * no, o.ny, xc, yc);
            this.u[c + k * n] = read(o.u, k * no, o.ny, xf, yc);
          }
          this.v[c + k * nx * (ny + 1)] =
            j === 0 || j === ny ? 0 : read(o.v, k * o.nx * (o.ny + 1), o.ny + 1, xc, yf);
        }
      }
    }
    this.time = o.time;
    this.known = 0;
  }

  /** Grid position of a place. */
  private locate(lon: number, lat: number): { x: number; y: number } {
    return {
      x: ((((lon + 180) % 360) + 360) % 360) / this.dLon,
      y: Math.min(this.ny - 1.01, Math.max(1.01, (lat - this.lat0) / this.dLat)),
    };
  }

  /** Get ready for a round of `column` calls: heights and pressure forces of this moment. */
  prepareColumns(): void {
    this.pressure();
    this.dU.fill(0);
    this.dV.fill(0);
    this.pressureForce();
  }

  /** The air over a place. Call `prepareColumns` first. */
  column(lon: number, lat: number): ModelColumn {
    const { nx, ny } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const { x, y } = this.locate(lon, lat);
    const read = (a: Float32Array, base: number, px: number, py: number) => {
      const j = Math.min(ny - 2, Math.max(0, Math.floor(py)));
      const fy = Math.min(1, Math.max(0, py - j));
      const fl = Math.floor(px);
      const fx = px - fl;
      const i = ((fl % nx) + nx) % nx;
      const e = (i + 1) % nx;
      const at = base + j * nx;
      return (a[at + i] * (1 - fx) + a[at + e] * fx) * (1 - fy) + (a[at + nx + i] * (1 - fx) + a[at + nx + e] * fx) * fy;
    };
    const f = this.floorF(2 * OMEGA * Math.sin((lat * Math.PI) / 180));
    const make = () => new Float64Array(NZ);
    const out: ModelColumn = {
      ps: PT + read(this.mu, 0, x - 0.5, y - 0.5),
      z: make(), p: make(), theta: make(), q: make(), u: make(), v: make(), ug: make(), vg: make(),
    };
    for (let k = 0; k < NZ; k++) {
      const b = k * n;
      out.z[k] = read(this.phi, b, x - 0.5, y - 0.5) / G;
      out.p[k] = PT + sig[k] * (out.ps - PT);
      out.theta[k] = read(this.th, b, x - 0.5, y - 0.5);
      out.q[k] = read(this.q, b, x - 0.5, y - 0.5);
      out.u[k] = read(this.u, b, x, y - 0.5);
      out.v[k] = read(this.v, k * nxv, x - 0.5, y);
      out.ug[k] = read(this.dV, k * nxv, x - 0.5, y) / f;
      out.vg[k] = -read(this.dU, b, x, y - 0.5) / f;
    }
    return out;
  }

  /** Fields for the map. */
  maps(): ModelMaps {
    const { nx, ny, mu, th, q, u, v, xp1 } = this;
    const n = nx * ny;
    const nxv = nx * (ny + 1);
    const f = () => new Float32Array(n);
    const m: ModelMaps = {
      mslp: f(), t2: f(), t850: f(), z500: f(), rain: this.rainRate.slice(), cloud: f(),
      u10: f(), v10: f(), u250: f(), v250: f(), cape: f(),
    };
    this.pressure();
    const T = new Float64Array(NZ);
    const Q = new Float64Array(NZ);
    const P = new Float64Array(NZ);
    const E = new Float64Array(NZ);
    for (let c = 0; c < n; c++) {
      const i = c % nx;
      const e = c - i + xp1[i];
      let clear = 1;
      for (let k = 0; k < NZ; k++) {
        P[k] = PT + sig[k] * mu[c];
        E[k] = this.pi[c + k * n];
        T[k] = th[c + k * n];
        Q[k] = q[c + k * n];
        const rh = Q[k] / qSat(T[k] * E[k], P[k]);
        if (k > 0 && k < NZ - 2) clear *= 1 - 0.8 * Math.min(1, Math.max(0, (rh - 0.76) / 0.2)) ** 2;
      }
      m.cloud[c] = 1 - clear;
      m.mslp[c] = (PT + mu[c]) / 100;
      m.t2[c] = T[0] * exner(PT + mu[c]) - 273.15;
      const level = (p: number) => {
        let k = 0;
        while (k < NZ - 2 && P[k + 1] > p) k++;
        return { k, w: Math.min(1.5, Math.max(-0.5, Math.log(P[k] / p) / Math.log(P[k] / P[k + 1]))) };
      };
      const a = level(85000);
      m.t850[c] = T[a.k] * E[a.k] * (1 - a.w) + T[a.k + 1] * E[a.k + 1] * a.w - 273.15;
      const b = level(50000);
      m.z500[c] = (this.phi[c + b.k * n] * (1 - b.w) + this.phi[c + (b.k + 1) * n] * b.w) / G;
      const h = level(25000);
      const uAt = (k: number) => 0.5 * (u[c + k * n] + u[e + k * n]);
      const vAt = (k: number) => 0.5 * (v[c + k * nxv] + v[c + nx + k * nxv]);
      m.u250[c] = uAt(h.k) * (1 - h.w) + uAt(h.k + 1) * h.w;
      m.v250[c] = vAt(h.k) * (1 - h.w) + vAt(h.k + 1) * h.w;
      m.u10[c] = uAt(0) * 0.8;
      m.v10[c] = vAt(0) * 0.8;
      m.cape[c] = this.lift(T, Q, P, E, 0).j;
    }
    return m;
  }

  /** Totals for the tests. */
  budget(): { mass: number; minP: number; maxP: number; maxWind: number; rainMmDay: number } {
    let mass = 0;
    let area = 0;
    let minP = Infinity;
    let maxP = -Infinity;
    let rain = 0;
    for (let c = 0; c < this.mu.length; c++) {
      const w = this.cosC[Math.floor(c / this.nx)];
      mass += this.mu[c] * w;
      rain += this.rainSum[c] * w;
      area += w;
      minP = Math.min(minP, this.mu[c]);
      maxP = Math.max(maxP, this.mu[c]);
    }
    let maxWind = 0;
    for (const x of this.u) maxWind = Math.max(maxWind, Math.abs(x));
    return {
      mass: mass / area,
      minP: (minP + PT) / 100,
      maxP: (maxP + PT) / 100,
      maxWind,
      rainMmDay: (rain / area / Math.max(1, this.time)) * 86400,
    };
  }
}
