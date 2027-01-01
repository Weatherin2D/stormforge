/**
 * Flux-form MUSCL (monotonized-central) advection on the anelastic C-grid.
 */

import { Grid3D, joinFaces } from "./Grid3D";
import { SimFields } from "./InitFromSounding";
import { TFromTheta, humidityLimit, qsat } from "./thermo";
import { sampleSynoptic } from "./synoptic";
import { inflowHumidity, sampleBoundaryInflow } from "./boundarySoundings";
import { musclFace, sampleWind } from "./advection";
import { anchorsAlong, type ClearAirMask } from "./clearAir";

/** Displacement of a row of faces over one step, in cells. */
const moved = { x: new Float64Array(0), y: new Float64Array(0), z: new Float64Array(0) };

/**
 * sampleWind for faces from..to-1 of row j on level k, each reached from `moved` cells away.
 * Points with all their neighbours on the map take a short way to the same number.
 */
function carryRow(
  dst: Float32Array, src: Float32Array, n0: number, n1: number, n2: number,
  from: number, to: number, j: number, k: number, px: number, py: number,
): void {
  const { x: mx, y: my, z: mz } = moved;
  const at = n0 * (j + n1 * k);
  const n01 = n0 * n1;
  const xEnd = (px || n0) - 2;
  const yEnd = (py || n1) - 2;
  const top = n2 - 1;
  const lastK = n2 > 2 ? n2 - 2 : 0;
  for (let i = from; i < to; i++) {
    const x = i - mx[i];
    const y = j - my[i];
    const z = k - mz[i];
    if (!(x >= 1 && x < xEnd && y >= 1 && y < yEnd && z === z)) {
      dst[at + i] = sampleWind(src, n0, n1, n2, x, y, z, px, py);
      continue;
    }
    const zz = z > top ? top : z > 0 ? z : 0;
    const i1 = x | 0;
    const j1 = y | 0;
    const kz = zz | 0;
    const k1 = kz > lastK ? lastK : kz;
    const fx = x - i1;
    const fy = y - j1;
    const fz = zz - k1;
    const wx0 = (-fx * (fx - 1) * (fx - 2)) / 6;
    const wx1 = ((fx + 1) * (fx - 1) * (fx - 2)) / 2;
    const wx2 = (-(fx + 1) * fx * (fx - 2)) / 2;
    const wx3 = ((fx + 1) * fx * (fx - 1)) / 6;
    const wy0 = (-fy * (fy - 1) * (fy - 2)) / 6;
    const wy1 = ((fy + 1) * (fy - 1) * (fy - 2)) / 2;
    const wy2 = (-(fy + 1) * fy * (fy - 2)) / 2;
    const wy3 = ((fy + 1) * fy * (fy - 1)) / 6;

    // The level below, straight lines only.
    let p = i1 + n0 * j1 + n01 * (k1 > 0 ? k1 - 1 : 0);
    let a1 = src[p];
    let a2 = src[p + n0];
    let l1 = a1 + (src[p + 1] - a1) * fx;
    let l2 = a2 + (src[p + n0 + 1] - a2) * fx;
    let sum = ((-fz * (fz - 1) * (fz - 2)) / 6) * (l1 + (l2 - l1) * fy);

    p = i1 + n0 * j1 + n01 * k1;
    a1 = src[p];
    let b1 = src[p + 1];
    a2 = src[p + n0];
    let b2 = src[p + n0 + 1];
    let lo = Math.min(Math.min(a1, b1), Math.min(a2, b2));
    let hi = Math.max(Math.max(a1, b1), Math.max(a2, b2));
    let s = src[p - n0];
    let n = src[p + 2 * n0];
    sum +=
      (((fz + 1) * (fz - 1) * (fz - 2)) / 2) *
      (wy0 * (s + (src[p - n0 + 1] - s) * fx) +
        wy1 * (wx0 * src[p - 1] + wx1 * a1 + wx2 * b1 + wx3 * src[p + 2]) +
        wy2 * (wx0 * src[p + n0 - 1] + wx1 * a2 + wx2 * b2 + wx3 * src[p + n0 + 2]) +
        wy3 * (n + (src[p + 2 * n0 + 1] - n) * fx));

    p = i1 + n0 * j1 + n01 * (k1 < top ? k1 + 1 : top);
    a1 = src[p];
    b1 = src[p + 1];
    a2 = src[p + n0];
    b2 = src[p + n0 + 1];
    lo = Math.min(lo, Math.min(Math.min(a1, b1), Math.min(a2, b2)));
    hi = Math.max(hi, Math.max(Math.max(a1, b1), Math.max(a2, b2)));
    s = src[p - n0];
    n = src[p + 2 * n0];
    sum +=
      ((-(fz + 1) * fz * (fz - 2)) / 2) *
      (wy0 * (s + (src[p - n0 + 1] - s) * fx) +
        wy1 * (wx0 * src[p - 1] + wx1 * a1 + wx2 * b1 + wx3 * src[p + 2]) +
        wy2 * (wx0 * src[p + n0 - 1] + wx1 * a2 + wx2 * b2 + wx3 * src[p + n0 + 2]) +
        wy3 * (n + (src[p + 2 * n0 + 1] - n) * fx));

    p = i1 + n0 * j1 + n01 * (k1 + 2 < top ? k1 + 2 : top);
    a1 = src[p];
    a2 = src[p + n0];
    l1 = a1 + (src[p + 1] - a1) * fx;
    l2 = a2 + (src[p + n0 + 1] - a2) * fx;
    sum += (((fz + 1) * fz * (fz - 1)) / 6) * (l1 + (l2 - l1) * fy);

    dst[at + i] = Math.min(hi, Math.max(lo, sum));
  }
}

/** Wind of one layer worked out at every block-th face, for clear air. */
let anchorRows = new Float32Array(0);

/**
 * Carry layer k of a wind. Where `mask` wants full detail each face is worked out by itself, in the rest only
 * every block-th face is, and the others take the change that lies between (see clearAir.ts).
 * `moves` sets how far the faces from..to-1 of row j come from. Faces before `i0` and from `i1` on stay as they are.
 */
function carryLayer(
  mask: ClearAirMask | null, dt: number, dst: Float32Array, src: Float32Array,
  n0: number, n1: number, n2: number, k: number, px: number, py: number,
  i0: number, i1: number, j0: number, j1: number,
  moves: (j: number, from: number, to: number) => void,
  /** Layers of cells this layer of faces touches. */
  kA: number, kB: number,
): void {
  const layer = mask ? mask.bx * mask.by : 0;
  let open = false;
  if (mask) for (let c = 0; c < layer && !open; c++) open = !mask.on[c + kA * layer] && !mask.on[c + kB * layer];
  if (!mask || !open) {
    for (let j = j0; j < j1; j++) {
      moves(j, i0, i1);
      carryRow(dst, src, n0, n1, n2, i0, i1, j, k, px, py);
    }
    return;
  }
  const { bx, by, on, plan } = mask;
  const b = plan.block;
  const keep = Math.exp(-dt / plan.settleS);
  const clear = (p: number, q: number) => {
    const c = Math.min(bx - 1, p) + bx * Math.min(by - 1, q);
    return !on[c + kA * layer] && !on[c + kB * layer];
  };
  const ax = anchorsAlong(n0, b);
  const ay = anchorsAlong(n1, b);
  if (anchorRows.length < ax * ay) anchorRows = new Float32Array(ax * ay);
  const plane = n0 * n1 * k;
  // What the anchors gain, with the detail that fades taken off.
  for (let q = 0; q < ay; q++) {
    const j = Math.min(q * b, n1 - 1);
    for (let p = 0; p < ax; p++) {
      const i = Math.min(p * b, n0 - 1);
      const p0 = Math.max(0, p - 1);
      const q0 = Math.max(0, q - 1);
      if (!(clear(p0, q0) || clear(p, q0) || clear(p0, q) || clear(p, q))) continue;
      const at = i + n0 * j + plane;
      let v = src[at];
      if (i >= i0 && i < i1 && j >= j0 && j < j1) {
        moves(j, i, i + 1);
        carryRow(dst, src, n0, n1, n2, i, i + 1, j, k, px, py);
        v = dst[at];
      }
      anchorRows[p + ax * q] = v - keep * src[at];
    }
  }
  for (let j = j0; j < j1; j++) {
    const q = Math.floor(j / b);
    const row = n0 * j + plane;
    const q1 = Math.min(q + 1, ay - 1);
    const fy = (j - q * b) / Math.max(1, Math.min(q * b + b, n1 - 1) - q * b);
    // A face lies between two cells: both have to be clear.
    const qB = j % b === 0 ? Math.max(0, q - 1) : q;
    for (let i = i0; i < i1; ) {
      const p = Math.floor(i / b);
      const end = Math.min(i1, (p + 1) * b);
      let from = i;
      if (clear(p, q) && clear(p, qB)) {
        // The first face of a block belongs to the block before it as well.
        const first = i % b === 0 && p > 0 && !(clear(p - 1, q) && clear(p - 1, qB)) ? 1 : 0;
        if (first) {
          moves(j, i, i + 1);
          carryRow(dst, src, n0, n1, n2, i, i + 1, j, k, px, py);
        }
        const p1 = Math.min(p + 1, ax - 1);
        const a = anchorRows[p + ax * q] * (1 - fy) + anchorRows[p + ax * q1] * fy;
        const z = anchorRows[p1 + ax * q] * (1 - fy) + anchorRows[p1 + ax * q1] * fy;
        const step = (z - a) / Math.max(1, Math.min(p * b + b, n0 - 1) - p * b);
        for (from = i + first; from < end; from++) dst[row + from] = keep * src[row + from] + a + step * (from - p * b);
      } else {
        moves(j, i, end);
        carryRow(dst, src, n0, n1, n2, i, end, j, k, px, py);
      }
      i = end;
    }
  }
}

/** Carry the face winds along the flow (semi-Lagrangian, see sampleWind). */
export function musclAdvectVelocity(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  tmpU: Float32Array,
  tmpV: Float32Array,
  tmpW: Float32Array,
  openK?: Uint16Array | null,
  useEdgeSoundings = true,
  mask: ClearAirMask | null = null,
): void {
  const g = grid;
  const { nx, ny, nz, dx, dy, lv, wrap } = g;
  const { u, v, w } = f;
  const cx = dt / dx;
  const cy = dt / dy;
  const px = wrap ? nx : 0;
  const py = wrap ? ny : 0;
  const nxny = nx * ny;
  if (moved.x.length !== nx + 1) {
    moved.x = new Float64Array(nx + 1);
    moved.y = new Float64Array(nx + 1);
    moved.z = new Float64Array(nx + 1);
  }
  const { x: mx, y: my, z: mz } = moved;

  // --- u ---
  for (let k = 0; k < nz; k++) {
    const cz = dt / lv.h[k];
    carryLayer(mask, dt, tmpU, u, nx + 1, ny, nz, k, px, py, wrap ? 0 : 1, wrap ? nx + 1 : nx, 0, ny, (j, from, to) => {
      const at = (nx + 1) * (j + ny * k);
      const vRow = nx * (j + (ny + 1) * k);
      const wRow = nx * j + nxny * k;
      for (let i = from; i < to; i++) {
        const iL = i > 0 ? i - 1 : nx - 1;
        const iR = i < nx ? i : 0;
        const vc = 0.25 * (v[vRow + iL] + v[vRow + iR] + v[vRow + nx + iL] + v[vRow + nx + iR]);
        const wc = 0.25 * (w[wRow + iL] + w[wRow + iR] + w[wRow + nxny + iL] + w[wRow + nxny + iR]);
        mx[i] = u[at + i] * cx;
        my[i] = vc * cy;
        mz[i] = wc * cz;
      }
    }, k, k);
    for (let j = 0; j < ny; j++) {
      const at = (nx + 1) * (j + ny * k);
      if (!wrap) {
        // openEdges() sets the real edge wind; carry the old value to it.
        for (let i = 0; i <= nx; i += nx) {
          tmpU[at + i] = useEdgeSoundings
            ? u[at + i]
            : f.u0[k] + sampleSynoptic(i === 0 ? 0 : 1, j / Math.max(1, ny - 1), lv.zc[k]).du;
        }
      }
      if (openK) {
        for (let i = 0; i <= nx; i++) {
          if (k < openK[g.nearI(i - 1) + j * nx] || k < openK[g.nearI(i) + j * nx]) tmpU[at + i] = 0;
        }
      }
    }
  }

  // --- v ---
  for (let k = 0; k < nz; k++) {
    const cz = dt / lv.h[k];
    carryLayer(mask, dt, tmpV, v, nx, ny + 1, nz, k, px, py, 0, nx, wrap ? 0 : 1, wrap ? ny + 1 : ny, (j, from, to) => {
      const at = nx * (j + (ny + 1) * k);
      const jB = g.nearJ(j - 1);
      const jT = g.nearJ(j);
      const uB = (nx + 1) * (jB + ny * k);
      const uT = (nx + 1) * (jT + ny * k);
      const wB = nx * jB + nxny * k;
      const wT = nx * jT + nxny * k;
      for (let i = from; i < to; i++) {
        const uc = 0.25 * (u[uB + i] + u[uB + i + 1] + u[uT + i] + u[uT + i + 1]);
        const wc = 0.25 * (w[wB + i] + w[wT + i] + w[wB + nxny + i] + w[wT + nxny + i]);
        mx[i] = uc * cx;
        my[i] = v[at + i] * cy;
        mz[i] = wc * cz;
      }
    }, k, k);
    for (let j = 0; j <= ny; j++) {
      const at = nx * (j + (ny + 1) * k);
      const jB = g.nearJ(j - 1);
      const jT = g.nearJ(j);
      if (!wrap && (j === 0 || j === ny)) {
        for (let i = 0; i < nx; i++) {
          tmpV[at + i] = useEdgeSoundings
            ? v[at + i]
            : f.v0[k] + sampleSynoptic(i / Math.max(1, nx - 1), j === 0 ? 0 : 1, lv.zc[k]).dv;
        }
      }
      if (openK) {
        for (let i = 0; i < nx; i++) {
          if (k < openK[i + jB * nx] || k < openK[i + jT * nx]) tmpV[at + i] = 0;
        }
      }
    }
  }

  // --- w ---
  tmpW.fill(0, 0, nxny);
  tmpW.fill(0, nz * nxny, (nz + 1) * nxny);
  for (let k = 1; k < nz; k++) {
    const cz = dt / lv.hw[k];
    carryLayer(mask, dt, tmpW, w, nx, ny, nz + 1, k, px, py, 0, nx, 0, ny, (j, from, to) => {
      const at = nx * j + nxny * k;
      const uHi = (nx + 1) * (j + ny * k);
      const uLo = uHi - (nx + 1) * ny;
      const vHi = nx * (j + (ny + 1) * k);
      const vLo = vHi - nx * (ny + 1);
      for (let i = from; i < to; i++) {
        const uc = 0.25 * (u[uLo + i] + u[uLo + i + 1] + u[uHi + i] + u[uHi + i + 1]);
        const vc = 0.25 * (v[vLo + i] + v[vLo + nx + i] + v[vHi + i] + v[vHi + nx + i]);
        mx[i] = uc * cx;
        my[i] = vc * cy;
        mz[i] = w[at + i] * cz;
      }
    }, k - 1, k);
    if (openK) {
      for (let ij = 0; ij < nxny; ij++) if (k < openK[ij]) tmpW[ij + nxny * k] = 0;
    }
  }

  f.u.set(tmpU);
  f.v.set(tmpV);
  f.w.set(tmpW);
  joinFaces(g, f.u, f.v);
}

/**
 * Values on a row of n cell faces (see musclFace): a and b are the cells on either side, aL and bR the
 * ones beyond them, all as places in src where the row begins. o is where the row goes in out.
 */
function faceRow(
  out: Float64Array, o: number, src: Float32Array,
  aL: number, a: number, b: number, bR: number,
  vel: Float32Array, v: number, n: number,
): void {
  for (let i = 0; i < n; i++) {
    const pa = src[a + i];
    const pb = src[b + i];
    const mid = pb - pa;
    let from: number;
    let dl: number;
    let dr: number;
    const along = vel[v + i] >= 0;
    if (along) {
      from = pa;
      dl = pa - src[aL + i];
      dr = mid;
    } else {
      from = pb;
      dl = mid;
      dr = src[bR + i] - pb;
    }
    if (!(dl * dr <= 0)) {
      let s = 0.5 * (dl + dr);
      const lim = 2 * (Math.abs(dl) < Math.abs(dr) ? dl : dr);
      if (s > 0 ? s >= lim : s <= lim) s = lim;
      from = along ? from + 0.5 * s : from - 0.5 * s;
    }
    out[o + i] = from;
  }
}

/**
 * One row of cells without ground in the way, from the values on their faces: `x` faces along the row, `y` from
 * `s` south and from `n` north, `below` and `z` under and over it. `rD`, `rU`: air density there relative to here.
 * `flux` keeps the whole flux (condensate); otherwise it carries the difference from the cell's own value.
 */
function cellRow(
  dst: Float32Array, src: Float32Array, row: number, nx: number, dt: number, flux: boolean, nonNeg: boolean,
  u: Float32Array, uRow: number, x: Float64Array, dx: number,
  v: Float32Array, vRow: number, y: Float64Array, s: number, n: number, dy: number,
  w: Float32Array, wRow: number, wTop: number, below: Float64Array, col: number, z: Float64Array,
  rD: number, rU: number, dz: number,
): void {
  let uL = u[uRow];
  let xL = x[0];
  for (let i = 0; i < nx; i++) {
    const own = src[row + i];
    const from = flux ? 0 : own;
    const up = z[i];
    const uR = u[uRow + i + 1];
    const xR = x[i + 1];
    const tend =
      -((uR * (xR - from) - uL * (xL - from)) / dx +
        (v[vRow + nx + i] * (y[n + i] - from) - v[vRow + i] * (y[s + i] - from)) / dy +
        (rU * w[wTop + i] * (up - from) - rD * w[wRow + i] * (below[col + i] - from)) / dz);
    const next = own + tend * dt;
    dst[row + i] = nonNeg && next <= 0 ? 0 : next;
    below[col + i] = up;
    uL = uR;
    xL = xR;
  }
}

/** Kept between calls, for the grid they were last used on. */
const work = {
  /** Faces along x, one row. */
  x: new Float64Array(0),
  /** Faces south and north of a row. */
  y: new Float64Array(0),
  /** Faces on top of the level below, one level; and the level each row of it belongs to. */
  below: new Float64Array(0),
  belowK: new Int32Array(0),
  /** Faces on top of a row. */
  z: new Float64Array(0),
  /** Rows that hold anything at all. */
  any: new Uint8Array(0),
};

function workFor(nx: number, ny: number, nz: number): typeof work {
  if (work.below.length !== nx * ny || work.any.length !== ny * nz || work.z.length !== nx) {
    work.x = new Float64Array(nx + 1);
    work.y = new Float64Array(2 * nx);
    work.below = new Float64Array(nx * ny);
    work.belowK = new Int32Array(ny);
    work.z = new Float64Array(nx);
    work.any = new Uint8Array(ny * nz);
  }
  return work;
}

/**
 * Flux-form MUSCL advection of θ, qv, and all condensate species.
 * Lateral inflow uses the edge sounding plus the synoptic perturbation.
 * Condensate is zero on inflow. Nest grids keep the domain base state.
 *
 * Every face is worked out once and serves the cells on both its sides, and rows without a trace of a
 * condensate anywhere near stay empty without being looked at.
 */
export function musclAdvectScalars(
  grid: Grid3D,
  f: SimFields,
  dt: number,
  tmp: {
    th: Float32Array;
    qv: Float32Array;
    qc: Float32Array;
    qr: Float32Array;
    qi: Float32Array;
    qs: Float32Array;
    qg: Float32Array;
    qh: Float32Array;
    ni: Float32Array;
  },
  openK?: Uint16Array | null,
  useEdgeSoundings = true,
): void {
  const g = grid;
  const { nx, ny, nz, dx, dy, lv } = g;
  const nxny = nx * ny;
  const { u, v, w } = f;
  const fields = [f.theta, f.qv, f.qc, f.qr, f.qi, f.qs, f.qg, f.qh, f.ni];
  const outs = [tmp.th, tmp.qv, tmp.qc, tmp.qr, tmp.qi, tmp.qs, tmp.qg, tmp.qh, tmp.ni];
  const { x: fx, y: fy, below, belowK, z: fz, any } = workFor(nx, ny, nz);

  for (let s = 0; s < fields.length; s++) {
    const src = fields[s];
    const dst = outs[s];
    const isTheta = s === 0;
    const isQv = s === 1;
    const isCondensate = s >= 2;
    let empty = false;
    if (isCondensate) {
      empty = true;
      for (let r = 0; r < ny * nz; r++) {
        let some = 0;
        for (let id = r * nx, end = id + nx; id < end; id++) {
          if (src[id] !== 0) {
            some = 1;
            break;
          }
        }
        any[r] = some;
        if (some) empty = false;
      }
    }
    if (empty) {
      dst.fill(0);
      continue;
    }
    belowK.fill(-1);

    for (let k = 0; k < nz; k++) {
      const base = isTheta ? f.theta0[k] : isQv ? f.qv0[k] : 0;
      // Air density at the faces below and above, relative to this level.
      const rho = f.rho0[k];
      const rD = (0.5 * (rho + f.rho0[Math.max(0, k - 1)])) / rho;
      const rU = (0.5 * (rho + f.rho0[Math.min(nz - 1, k + 1)])) / rho;
      const kD1 = k > 0 ? k - 1 : 0;
      const kD2 = k > 1 ? k - 2 : 0;
      const kU1 = k + 1 < nz ? k + 1 : nz - 1;
      const kU2 = k + 2 < nz ? k + 2 : nz - 1;
      const plane = k * nxny;
      const dz = lv.h[k];
      /** The row whose north faces are in the second half of fy. */
      let southOf = -1;
      let lower = 0;
      let upper = nx;
      for (let j = 0; j < ny; j++) {
        const row = plane + j * nx;
        const jB = g.nearJ(j - 1);
        const jT = g.nearJ(j + 1);
        const jBB = g.nearJ(j - 2);
        const jTT = g.nearJ(j + 2);
        if (
          isCondensate &&
          !(any[j + k * ny] | any[jB + k * ny] | any[jT + k * ny] | any[jBB + k * ny] | any[jTT + k * ny] |
            any[j + kD1 * ny] | any[j + kD2 * ny] | any[j + kU1 * ny] | any[j + kU2 * ny])
        ) {
          dst.fill(0, row, row + nx);
          continue;
        }

        // --- faces of this row ---
        const uRow = (nx + 1) * (j + ny * k);
        const vRow = nx * (j + (ny + 1) * k);
        const wRow = row;
        fx[0] = musclFace(src[row + g.nearI(-2)], src[row + g.nearI(-1)], src[row], src[row + g.nearI(1)], u[uRow]);
        if (nx > 3) {
          fx[1] = musclFace(src[row + g.nearI(-1)], src[row], src[row + 1], src[row + 2], u[uRow + 1]);
          faceRow(fx, 2, src, row, row + 1, row + 2, row + 3, u, uRow + 2, nx - 3);
          fx[nx - 1] = musclFace(src[row + nx - 3], src[row + nx - 2], src[row + nx - 1], src[row + g.nearI(nx)], u[uRow + nx - 1]);
        } else {
          for (let i = 1; i < nx; i++) {
            fx[i] = musclFace(src[row + g.nearI(i - 2)], src[row + i - 1], src[row + i], src[row + g.nearI(i + 1)], u[uRow + i]);
          }
        }
        fx[nx] = musclFace(src[row + g.nearI(nx - 2)], src[row + nx - 1], src[row + g.nearI(nx)], src[row + g.nearI(nx + 1)], u[uRow + nx]);

        const swap = lower;
        lower = upper;
        upper = swap;
        if (southOf !== j) {
          faceRow(fy, lower, src, plane + jBB * nx, plane + jB * nx, row, plane + jT * nx, v, vRow, nx);
        }
        faceRow(fy, upper, src, plane + jB * nx, row, plane + jT * nx, plane + jTT * nx, v, vRow + nx, nx);
        southOf = j + 1;

        const col = j * nx;
        const known = belowK[j] === k - 1 && k > 0;
        if (openK) {
          // The ground may stand anywhere, and nothing below it counts.
          for (let i = 0; i < nx; i++) {
            const floor = openK[col + i];
            if (k < floor) continue;
            const id = row + i;
            const d1 = col + i + Math.max(floor, kD1) * nxny;
            const u1 = col + i + kU1 * nxny;
            if (!known) {
              below[col + i] = musclFace(src[col + i + Math.max(floor, kD2) * nxny], src[d1], src[id], src[u1], w[wRow + i]);
            } else if (k === floor) {
              below[col + i] = src[id];
            }
            fz[i] = musclFace(src[d1], src[id], src[u1], src[col + i + kU2 * nxny], w[wRow + nxny + i]);
          }
        } else {
          if (!known) {
            faceRow(below, col, src, col + kD2 * nxny, col + kD1 * nxny, row, col + kU1 * nxny, w, wRow, nx);
          }
          faceRow(fz, 0, src, col + kD1 * nxny, row, col + kU1 * nxny, col + kU2 * nxny, w, wRow + nxny, nx);
        }
        belowK[j] = k;

        // --- cells ---
        if (!openK) {
          cellRow(
            dst, src, row, nx, dt, isCondensate, isCondensate || isQv, u, uRow, fx, dx, v, vRow, fy, lower, upper, dy,
            w, wRow, wRow + nxny, below, col, fz, rD, rU, dz,
          );
        } else if (isCondensate) {
          // Flux form keeps it positive, and the fluxes carry air mass so its ratio does not thin as it rises.
          for (let i = 0; i < nx; i++) {
            if (k < openK[col + i]) {
              dst[row + i] = 0;
              continue;
            }
            const up = fz[i];
            const tend =
              -((u[uRow + i + 1] * fx[i + 1] - u[uRow + i] * fx[i]) / dx +
                (v[vRow + nx + i] * fy[upper + i] - v[vRow + i] * fy[lower + i]) / dy +
                (rU * w[wRow + nxny + i] * up - rD * w[wRow + i] * below[col + i]) / dz);
            const next = src[row + i] + tend * dt;
            dst[row + i] = next <= 0 ? 0 : next;
            below[col + i] = up;
          }
        } else {
          // Fluxes of the difference from the cell's own value, weighted by air mass: what leaves one cell
          // enters the next, and leftover divergence in the wind makes no heat or water. The mean wind
          // times the difference across the cell does make heat wherever the wind varies between faces.
          for (let i = 0; i < nx; i++) {
            if (k < openK[col + i]) {
              dst[row + i] = base;
              continue;
            }
            const own = src[row + i];
            const up = fz[i];
            const tend =
              -((u[uRow + i + 1] * (fx[i + 1] - own) - u[uRow + i] * (fx[i] - own)) / dx +
                (v[vRow + nx + i] * (fy[upper + i] - own) - v[vRow + i] * (fy[lower + i] - own)) / dy +
                (rU * w[wRow + nxny + i] * (up - own) - rD * w[wRow + i] * (below[col + i] - own)) / dz);
            const next = own + tend * dt;
            dst[row + i] = isQv && next <= 0 ? 0 : next;
            below[col + i] = up;
          }
        }
      }
    }
  }

  if (!g.wrap) {
    // Edge inflow: replace with the sounding feeding that edge.
    for (let k = 0; k < nz; k++) {
      const most = useEdgeSoundings ? inflowHumidity(k) : humidityLimit(f.theta0[k], f.qv0[k], f.p0[k]);
      for (let j = 0; j < ny; j++) {
        const inner = j > 0 && j < ny - 1;
        for (let i = 0; i < nx; i += inner && nx > 1 && i === 0 ? nx - 1 : 1) {
          if (openK && k < openK[i + j * nx]) continue;
          const id = i + j * nx + k * nxny;
          const uu = 0.5 * (u[g.uIdx(i, j, k)] + u[g.uIdx(i + 1, j, k)]);
          const vv = 0.5 * (v[g.vIdx(i, j, k)] + v[g.vIdx(i, j + 1, k)]);
          const inflow = useEdgeSoundings ? sampleBoundaryInflow(i, j, nx, ny, k, uu, vv) : null;
          const legacyInflow =
            !useEdgeSoundings &&
            ((uu < 0 && i === 0) ||
              (uu > 0 && i === nx - 1) ||
              (vv < 0 && j === 0) ||
              (vv > 0 && j === ny - 1));
          if (!inflow && !legacyInflow) continue;
          // Manual edge soundings enter as stored. The synoptic model
          // sounding already includes the local pattern. Nest edges keep
          // the older base-state plus synoptic inflow.
          const syn = inflow
            ? { dTheta: 0, qScale: 1 }
            : sampleSynoptic(i / Math.max(1, nx - 1), j / Math.max(1, ny - 1), lv.zc[k]);
          const th = (inflow ? inflow.theta : f.theta0[k]) + syn.dTheta;
          const cap = qsat(TFromTheta(th, f.p0[k]), f.p0[k]) * Math.max(most, inflow && inflow.qc + inflow.qi > 0 ? 1 : 0);
          outs[0][id] = th;
          outs[1][id] = Math.min(cap, Math.max(0, (inflow ? inflow.qv : f.qv0[k]) * syn.qScale));
          for (let s = 2; s < outs.length; s++) outs[s][id] = 0;
          if (inflow) {
            // Clouds and rain of the synoptic model drift in with the air.
            outs[2][id] = inflow.qc;
            outs[3][id] = inflow.qr;
            outs[4][id] = inflow.qi;
            outs[5][id] = inflow.qs;
          }
        }
      }
    }
  }

  for (let s = 0; s < fields.length; s++) fields[s].set(outs[s]);
}
