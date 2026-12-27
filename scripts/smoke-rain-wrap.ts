/**
 * Rain drawn round a tornado, on hand-made rain and wind.
 *
 *  - Rain on one side is carried round the way the tornado turns.
 *  - The middle of a strong tornado stays nearly clear: drops are flung out.
 *  - No rain nearby, or no tornado wind, means nothing is wrapped.
 *  - A clockwise tornado is the mirror image, and a joined map edge changes nothing.
 */
import { Grid3D } from "../src/sim/Grid3D";
import { createFields, type SimFields } from "../src/sim/InitFromSounding";
import { PATCH_DX, PATCH_HALF, PATCH_N, PATCH_TOP, RainWrap } from "../src/sim/rainWrap";
import { RainWrapView } from "../src/render/fx/rainWrapView";
import { qsat } from "../src/sim/thermo";
import type { MapFrame, TornadoState } from "../src/sim/tornado";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

const make = (wrap: boolean): Grid3D => {
  const g = new Grid3D({ nx: 48, ny: 48, nz: 32, zTop: 16000, xExtent: 24000, yExtent: 24000 });
  g.wrap = wrap;
  return g;
};
const frame = (wrap: boolean): MapFrame => ({
  east: 0, north: 0, groundEast: 0, groundNorth: 0, move: { u: 0, v: 0 }, wrap,
});
const vortex = (x: number, y: number, wind: number, spin: 1 | -1 = 1): TornadoState => ({
  id: 1, x, y, topX: x, topY: y, base: 1000, u: 0, v: 0, wind, peakWind: wind, core: 200, width: 600,
  spin, stage: "mature", onGround: true, age: 0, rain: 0,
});

/** Rain north of a line `gap` metres north of the place, in air that turns weakly round it. */
function rainNorth(g: Grid3D, x: number, y: number, gap: number, q = 0.002, swirl = 0, humidity = 1): SimFields {
  const f = createFields(g);
  const near = (d: number, ext: number) => (g.wrap ? d - ext * Math.round(d / ext) : d);
  for (let k = 0; k < g.nz; k++) {
    f.rho0[k] = 1.1;
    f.p0[k] = 1e5 * Math.exp(-((k + 0.5) * g.dz) / 8400);
    const T = 298 - 0.0065 * (k + 0.5) * g.dz;
    const th = T / Math.pow(f.p0[k] / 1e5, 287 / 1004);
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const cx = near((i + 0.5) * g.dx - x, 24000);
        const cy = near((j + 0.5) * g.dy - y, 24000);
        f.theta[g.idx(i, j, k)] = th;
        f.qv[g.idx(i, j, k)] = humidity * qsat(T, f.p0[k]);
        if (cy > gap && cy < gap + 4000) f.qr[g.idx(i, j, k)] = q;
        const ex = near(i * g.dx - x, 24000);
        const ny = near(j * g.dy - y, 24000);
        const at = (r2: number) => (swirl * 2 * 2000) / (r2 + 4e6);
        f.u[g.uIdx(i, j, k)] = -cy * at(ex * ex + cy * cy);
        f.v[g.vIdx(i, j, k)] = cx * at(cx * cx + ny * ny);
      }
    }
  }
  return f;
}

/** Mean rain near the ground in rings and quarters around the vortex, g/kg. */
function mean(q: Float32Array, r0: number, r1: number, inside: (x: number, y: number) => boolean = () => true): number {
  let sum = 0;
  let n = 0;
  for (let j = 0; j < PATCH_N; j++) {
    for (let i = 0; i < PATCH_N; i++) {
      const x = (i + 0.5) * PATCH_DX - PATCH_HALF;
      const y = (j + 0.5) * PATCH_DX - PATCH_HALF;
      const r = Math.hypot(x, y);
      if (r < r0 || r >= r1 || !inside(x, y)) continue;
      sum += q[i + PATCH_N * (j + PATCH_N)];
      n++;
    }
  }
  return (1000 * sum) / Math.max(1, n);
}

function run(o: { wind: number; spin?: 1 | -1; gap?: number; rain?: number; minutes?: number; x?: number; wrap?: boolean; swirl?: number; humidity?: number }) {
  const g = make(!!o.wrap);
  const x = o.x ?? 12000;
  const s = vortex(x, 12000, o.wind, o.spin ?? 1);
  const w = new RainWrap();
  w.observe(g, rainNorth(g, x, 12000, o.gap ?? 700, o.rain, (o.swirl ?? 0) * s.spin, o.humidity), frame(!!o.wrap));
  const shares: number[] = [];
  const t0 = performance.now();
  let steps = 0;
  for (let t = 1000; t <= 1000 + (o.minutes ?? 8) * 60; t += 12) {
    w.advance(t, [s]);
    shares.push(s.rain);
    steps++;
  }
  return { q: w.rainOf(1)!, s, shares, ms: (performance.now() - t0) / steps, w };
}

const show = (q: Float32Array) => {
  for (let j = PATCH_N - 8; j >= 8; j -= 4) {
    let line = "";
    for (let i = 8; i < PATCH_N - 8; i += 2) line += " .:-=+*#%@"[Math.min(9, Math.floor(q[i + PATCH_N * (j + PATCH_N)] * 4500))];
    console.log("   " + line);
  }
};

const strong = run({ wind: 60 });
const mirror = run({ wind: 60, spin: -1 });
const none = run({ wind: 0 });
if (process.argv[2] === "show") { show(strong.q); console.log(); show(mirror.q); }
console.log(`     hidden at first ${strong.shares[0].toFixed(2)}, after 8 min ${strong.s.rain.toFixed(2)}, without wind ${none.s.rain.toFixed(2)}; ${strong.ms.toFixed(0)} ms for 12 s of storm`);
const west = (x: number, y: number) => x < 0 && y < 300;
const south = (_x: number, y: number) => y < -200;
check(strong.s.rain > none.s.rain + 0.2, "a tornado draws rain round itself");
check(mean(strong.q, 300, 1500, south) > 0.1 && mean(none.q, 300, 1500, south) < 0.01, `rain from the north reaches its south side (${mean(strong.q, 300, 1500, south).toFixed(2)} against ${mean(none.q, 300, 1500, south).toFixed(2)} g/kg)`);
const early = run({ wind: 60, minutes: 0 });
const lateral = mean(early.q, 300, 1500, west) - mean(early.q, 300, 1500, (x, y) => west(-x, y));
const other = run({ wind: 60, spin: -1, minutes: 0 });
const back = mean(other.q, 300, 1500, west) - mean(other.q, 300, 1500, (x, y) => west(-x, y));
check(lateral > 0 && back < 0, `it comes round the side the wind blows to (${lateral.toFixed(2)} and ${back.toFixed(2)} g/kg west minus east)`);
let off = 0;
let all = 0;
for (let j = 0; j < PATCH_N; j++) {
  for (let i = 0; i < PATCH_N; i++) {
    const a = strong.q[i + PATCH_N * (j + PATCH_N)];
    const b = mirror.q[PATCH_N - 1 - i + PATCH_N * (j + PATCH_N)];
    off += Math.abs(a - b);
    all += a;
  }
}
check(off < 0.1 * all, `clockwise is the mirror image (${((100 * off) / all).toFixed(1)}% apart)`);
const inner = mean(strong.q, 0, 160);
const ring = mean(strong.q, 500, 1200);
check(inner < 0.35 * ring, `the middle stays nearly clear (${inner.toFixed(3)} against ${ring.toFixed(3)} g/kg around it)`);
let top = 0;
for (const v of strong.q) top = Math.max(top, v);
check(top <= 0.0051 && strong.q.every((v) => v >= 0), `rain stays within bounds (${(1000 * top).toFixed(1)} g/kg at most)`);
const dry = run({ wind: 60, gap: 5000 });
check(dry.s.rain === 0, "with no rain near the storm's rotation it stays in the open");
const parched = run({ wind: 60, humidity: 0.6 });
check(mean(parched.q, 300, 1500, south) < 0.8 * mean(strong.q, 300, 1500, south) && mean(parched.q, 300, 1500, south) > 0,
  `dry air uses some of it up on the way round (${mean(parched.q, 300, 1500, south).toFixed(2)} g/kg on the south side)`);
const weak = run({ wind: 20, minutes: 1 });
const quick = run({ wind: 60, minutes: 1 });
check(weak.s.rain < quick.s.rain, `a weak one wraps less (${weak.s.rain.toFixed(2)} against ${quick.s.rain.toFixed(2)})`);
const joined = run({ wind: 60, wrap: true, x: 200 });
const middle = run({ wind: 60, wrap: true, x: 12200 });
let apart = 0;
for (let n = 0; n < joined.q.length; n++) apart = Math.max(apart, Math.abs(joined.q[n] - middle.q[n]));
check(apart < 1e-5, `a joined map edge changes nothing (${apart.toExponential(1)})`);
const packed = strong.w.pack()!;
check(packed.at.length === 1 && packed.rain.some((v) => v > 0), "the picture gets its rain");
{
  const view = new RainWrapView();
  view.show({ patches: packed, west: 0, south: 0 }, 24000, 48000, 16000, true);
  check(Math.abs(view.size.x * 24000 - PATCH_HALF) < 1 && Math.abs(view.size.z * 48000 - PATCH_HALF) < 1 && Math.abs(view.size.y * 16000 - PATCH_TOP) < 1 && view.count > 0,
    "the shader is told the right size of the patch along each axis");
  // The coarse pack takes it over too, in the right place: rain north of the vortex, less at it.
  const pack = new Uint8Array(48 * 48 * 32 * 4);
  RainWrapView.intoPack({ patches: packed, west: 0, south: 0 }, pack, 48, 48, 32, 24000, 24000, 16000);
  const at = (x: number, y: number) => pack[(Math.floor(x / 500) + 48 * (0 + 32 * Math.floor((24000 - y) / 500))) * 4 + 2];
  check(at(12250, 13750) > 60 && at(12250, 13750) > 2 * at(12250, 9750) && at(4000, 13750) === 0,
    `and so does the coarse pack (${at(12250, 13750)} north, ${at(12250, 9750)} south, ${at(4000, 13750)} outside)`);
}

console.log(failed ? `${failed} failed` : "all good");
if (failed) process.exit(1);
