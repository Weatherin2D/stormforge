/**
 * Flux-form MUSCL (monotonized-central) reconstruction helpers for the
 * anelastic C-grid. Used by FluidSolver for momentum and scalar transport.
 */

/** Monotonized-central limited slope from left/right differences. */
export function mcSlope(dl: number, dr: number): number {
  if (dl * dr <= 0) return 0;
  const s = 0.5 * (dl + dr);
  const lim = 2 * (Math.abs(dl) < Math.abs(dr) ? dl : dr);
  if (s > 0) return s < lim ? s : lim;
  return s > lim ? s : lim;
}

/**
 * Upwind MUSCL face value at the interface between cells `a` (left/below)
 * and `b` (right/above), with outer neighbors `aL` and `bR`.
 * `vel` is the advecting face velocity; positive carries a → b.
 */
export function musclFace(
  aL: number,
  a: number,
  b: number,
  bR: number,
  vel: number,
): number {
  if (vel >= 0) {
    const s = mcSlope(a - aL, b - a);
    return a + 0.5 * s;
  }
  const s = mcSlope(b - a, bR - b);
  return b - 0.5 * s;
}

/** Clamp an index into [0, n-1]. */
export function clampIdx(i: number, n: number): number {
  return i < 0 ? 0 : i >= n ? n - 1 : i;
}

/**
 * Value of a face-wind array at a departure point, in index units.
 *
 * Cubic along the middle grid lines and linear on the outer ones, then held
 * inside the range of the eight surrounding values so it cannot overshoot.
 * First-order upwinding mixes momentum like a viscosity of |u|·dx/2, which is
 * thousands of m²/s on a storm grid and erases updrafts and gust fronts.
 *
 * A period is the number of cells after which that direction repeats, on a map
 * with wrapped edges. Zero holds the point inside the map instead.
 */
export function sampleWind(
  a: Float32Array,
  n0: number,
  n1: number,
  n2: number,
  x: number,
  y: number,
  z: number,
  period0 = 0,
  period1 = 0,
): number {
  const xx = period0 ? x - period0 * Math.floor(x / period0) : Math.min(n0 - 1, Math.max(0, x));
  const yy = period1 ? y - period1 * Math.floor(y / period1) : Math.min(n1 - 1, Math.max(0, y));
  const zz = Math.min(n2 - 1, Math.max(0, z));
  const i1 = Math.min(period0 ? period0 - 1 : Math.max(0, n0 - 2), Math.floor(xx));
  const j1 = Math.min(period1 ? period1 - 1 : Math.max(0, n1 - 2), Math.floor(yy));
  const k1 = Math.min(Math.max(0, n2 - 2), Math.floor(zz));
  const fx = xx - i1;
  const fy = yy - j1;
  const fz = zz - k1;
  const i0 = i1 > 0 ? i1 - 1 : period0 ? period0 - 1 : 0;
  const i2 = period0 ? (i1 + 1) % period0 : Math.min(n0 - 1, i1 + 1);
  const i3 = period0 ? (i1 + 2) % period0 : Math.min(n0 - 1, i1 + 2);
  const j0 = j1 > 0 ? j1 - 1 : period1 ? period1 - 1 : 0;
  const j2 = period1 ? (j1 + 1) % period1 : Math.min(n1 - 1, j1 + 1);
  const j3 = period1 ? (j1 + 2) % period1 : Math.min(n1 - 1, j1 + 2);
  const wx0 = (-fx * (fx - 1) * (fx - 2)) / 6;
  const wx1 = ((fx + 1) * (fx - 1) * (fx - 2)) / 2;
  const wx2 = (-(fx + 1) * fx * (fx - 2)) / 2;
  const wx3 = ((fx + 1) * fx * (fx - 1)) / 6;
  const wy0 = (-fy * (fy - 1) * (fy - 2)) / 6;
  const wy1 = ((fy + 1) * (fy - 1) * (fy - 2)) / 2;
  const wy2 = (-(fy + 1) * fy * (fy - 2)) / 2;
  const wy3 = ((fy + 1) * fy * (fy - 1)) / 6;
  let lo = Infinity;
  let hi = -Infinity;
  let sum = 0;
  for (let kk = -1; kk <= 2; kk++) {
    const plane = n0 * n1 * clampIdx(k1 + kk, n2);
    const r1 = plane + n0 * j1;
    const r2 = plane + n0 * j2;
    const a1 = a[r1 + i1];
    const b1 = a[r1 + i2];
    const a2 = a[r2 + i1];
    const b2 = a[r2 + i2];
    if (kk === -1 || kk === 2) {
      const wz =
        kk === -1
          ? (-fz * (fz - 1) * (fz - 2)) / 6
          : ((fz + 1) * fz * (fz - 1)) / 6;
      const l1 = a1 + (b1 - a1) * fx;
      const l2 = a2 + (b2 - a2) * fx;
      sum += wz * (l1 + (l2 - l1) * fy);
      continue;
    }
    lo = Math.min(lo, a1, b1, a2, b2);
    hi = Math.max(hi, a1, b1, a2, b2);
    const r0 = plane + n0 * j0;
    const r3 = plane + n0 * j3;
    const wz =
      kk === 0
        ? ((fz + 1) * (fz - 1) * (fz - 2)) / 2
        : (-(fz + 1) * fz * (fz - 2)) / 2;
    sum +=
      wz *
      (wy0 * (a[r0 + i1] + (a[r0 + i2] - a[r0 + i1]) * fx) +
        wy1 * (wx0 * a[r1 + i0] + wx1 * a1 + wx2 * b1 + wx3 * a[r1 + i3]) +
        wy2 * (wx0 * a[r2 + i0] + wx1 * a2 + wx2 * b2 + wx3 * a[r2 + i3]) +
        wy3 * (a[r3 + i1] + (a[r3 + i2] - a[r3 + i1]) * fx));
  }
  return Math.min(hi, Math.max(lo, sum));
}

/** sampleWind for a kernel whose wind buffer is called `name`. */
export function sampleWindWgsl(name: string): string {
  return /* wgsl */ `
fn cubicWeights(t: f32) -> vec4<f32> {
  return vec4<f32>(
    -t * (t - 1.0) * (t - 2.0) / 6.0,
    (t + 1.0) * (t - 1.0) * (t - 2.0) / 2.0,
    -(t + 1.0) * t * (t - 2.0) / 2.0,
    (t + 1.0) * t * (t - 1.0) / 6.0,
  );
}

// Needs a kernel whose parameters have par.wrap.
fn windRow(i: i32, n: i32, period: i32) -> i32 {
  let side = i32(par.wrap) * period;
  return clamp(i + select(0, side, i < 0) - select(0, side, i >= period), 0, n - 1);
}

// period: cells after which x and y repeat when the edges are wrapped.
fn sampleWind(n: vec3<i32>, period: vec2<i32>, at: vec3<f32>) -> f32 {
  let wrapped = par.wrap > 0.5;
  let top = n - vec3<i32>(1);
  let held = clamp(at, vec3<f32>(0.0), vec3<f32>(top));
  let per = vec2<f32>(period);
  let turned = vec3<f32>(at.xy - per * floor(at.xy / per), held.z);
  let q = select(held, turned, wrapped);
  let last = max(vec3<i32>(0), n - vec3<i32>(2));
  let b = min(select(last, vec3<i32>(period - vec2<i32>(1), last.z), wrapped), vec3<i32>(q));
  let f = q - vec3<f32>(b);
  let wx = cubicWeights(f.x);
  let wy = cubicWeights(f.y);
  let wz = cubicWeights(f.z);
  let i0 = windRow(b.x - 1, n.x, period.x);
  let i2 = windRow(b.x + 1, n.x, period.x);
  let i3 = windRow(b.x + 2, n.x, period.x);
  let j0 = windRow(b.y - 1, n.y, period.y);
  let j2 = windRow(b.y + 1, n.y, period.y);
  let j3 = windRow(b.y + 2, n.y, period.y);
  var lo = 1e30;
  var hi = -1e30;
  var sum = 0.0;
  for (var kk: i32 = 0; kk < 4; kk = kk + 1) {
    let plane = n.x * n.y * clamp(b.z + kk - 1, 0, top.z);
    let r1 = plane + n.x * b.y;
    let r2 = plane + n.x * j2;
    let a1 = ${name}[r1 + b.x];
    let b1 = ${name}[r1 + i2];
    let a2 = ${name}[r2 + b.x];
    let b2 = ${name}[r2 + i2];
    if (kk == 0 || kk == 3) {
      sum = sum + wz[kk] * mix(mix(a1, b1, f.x), mix(a2, b2, f.x), f.y);
      continue;
    }
    lo = min(lo, min(min(a1, b1), min(a2, b2)));
    hi = max(hi, max(max(a1, b1), max(a2, b2)));
    let r0 = plane + n.x * j0;
    let r3 = plane + n.x * j3;
    let line = vec4<f32>(
      mix(${name}[r0 + b.x], ${name}[r0 + i2], f.x),
      dot(wx, vec4<f32>(${name}[r1 + i0], a1, b1, ${name}[r1 + i3])),
      dot(wx, vec4<f32>(${name}[r2 + i0], a2, b2, ${name}[r2 + i3])),
      mix(${name}[r3 + b.x], ${name}[r3 + i2], f.x),
    );
    sum = sum + wz[kk] * dot(wy, line);
  }
  return clamp(sum, lo, hi);
}
`;
}
