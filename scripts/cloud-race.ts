/**
 * The 3D view of one version over a made-up sky of storms on a 512 x 512 map, for cloud-race.cjs, which lets versions
 * take turns frame by frame. No simulation runs.
 */
import { CloudRainRenderer } from "../src/render/CloudRainRenderer";
import { Grid3D, setVolumeDisplayCaps, volumeDisplaySize } from "../src/sim/Grid3D";
const N = 512, ext = 200000;
setVolumeDisplayCaps({ nx: 256, ny: 256, nz: 96 });
let sd = 7; Math.random = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
const R: any = new CloudRainRenderer();
const g = new Grid3D({ nx: N, ny: N, nz: 48, zTop: 16000, xExtent: ext, yExtent: ext } as any);
const d = volumeDisplaySize(N, N, 48, g.lv);
// storms: x,z km from centre
const H = (x: number, y: number) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
const nse = (x: number, y: number) => { const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j, f = (t: number) => t * t * (3 - 2 * t); const a = H(i, j), b = H(i + 1, j), c = H(i, j + 1), e = H(i + 1, j + 1); return a + (b - a) * f(u) + (c - a) * f(v) + (a - b - c + e) * f(u) * f(v); };
const storms = [[-25, -30, 1], [20, -45, .9], [45, -20, .8], [-60, -60, 1], [5, -80, 1], [60, 50, .9], [-50, 40, 1], [70, -70, .9]];
const sm = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
function packs(shift: number) {
  const vol = new Uint8Array(d.nx * d.ny * d.nz * 4), edge = new Uint8Array(vol.length).fill(255);
  for (let l = 0; l < d.ny; l++) for (let i = 0; i < d.nx; i++) {
    const x = ((i + .5) / d.nx - .5) * ext / 1000 + shift, z = ((l + .5) / d.ny - .5) * ext / 1000;
    let tower = -9, anvil = -9, rain = 0;
    for (const [sx, sz, s] of storms) { const r = Math.hypot(x - sx, z - sz), ra = Math.hypot((x - sx - 10) * .7, z - sz); tower = Math.max(tower, (6.5 * s - r + 3 * (nse(x * .5, z * .5) - .5)) / 2.5); anvil = Math.max(anvil, (21 * s - ra + 6 * (nse(x * .2, z * .2) - .5)) / 7); rain = Math.max(rain, sm(6, 1, Math.hypot(x - sx - 2, z - sz + 2)) * s); }
    const cu = (nse(x * .33 + 9, z * .33) * .6 + nse(x * .8, z * .8) * .4 - .6) * 5;
    for (let j = 0; j < d.nz; j++) {
      const y = (j + .5) / d.nz * 16, o = ((l * d.nz + j) * d.nx + i) * 4;
      let liq = Math.max(Math.min(tower, (y - 1.2) * 2, (12.5 - y)), Math.min(cu, (y - 1.2) * 2, 2.5 + cu - y * .8));
      const ice = Math.min(anvil, (y - 9.3) * 1.2, (12.6 - y) * 1.2);
      vol[o] = 255 * Math.min(1, Math.max(0, liq) * .6) * (1 - sm(7, 10, y) * .7);
      vol[o + 1] = 255 * Math.min(1, Math.max(0, Math.max(ice * .5, liq * .6 * sm(6, 9, y))));
      vol[o + 2] = y < 6 ? 255 * rain * .8 : 0;
      edge[o] = 255 * Math.min(1, Math.max(0, .5 + .5 * Math.max(liq, ice)));
      edge[o + 1] = tower > -1 ? 30 : 160; edge[o + 2] = 128 + 20 * sm(0, 2, tower);
    }
  }
  const st = 2, nx = N / st, ny = N / st, nz = 48;
  return { vol, air: { nx, ny, nz, time: 600 + shift * 60, air: new Uint16Array(nx * ny * nz * 8), edge } };
}
const SN = 128;
const gl = () => R.renderer.getContext() as WebGL2RenderingContext;
const hills = () => { const n = 160; const t = new Float32Array(SN * SN), v = new Float32Array(SN * SN), s = new Float32Array(SN * SN).fill(.5); for (let j = 0; j < SN; j++) for (let i = 0; i < SN; i++) { const x = i / SN * 14, y = j / SN * 14; t[i + j * SN] = Math.max(0, 3200 * (nse(x, y) * .55 + nse(x * 2.3, y * 2.3) * .3 + nse(x * 5, y * 5) * .15 - .42)); v[i + j * SN] = nse(x * 3 + 5, y * 3); } R.setLand({ terrain: t, veg: v, soil: s }, null); if (R.plants) R.plants.visible = false; };
/** Camera: x, height, z, yaw, pitch. */
const VIEWS: Record<string, number[]> = { ground: [0, 2, 40000, 0, 0.12], air: [0, 3000, 60000, 0, 0.02], high: [-60000, 14500, 80000, -0.5, -0.25], "in cloud": [-30000, 4000, -20000, 0.3, 0.1] };
const one = {
  views: Object.keys(VIEWS),
  async open(box: HTMLElement) {
    R.attach(box);
    while (!R.ready) await new Promise((r) => setTimeout(r, 50));
    R.fxOn = false;
    R.setGrid(g);
    hills();
    R.resize();
    R.setSun(0.8, { x: 0.5, y: 0.6, z: 0.5 });
    for (const p of [packs(0), packs(0.4)]) {
      R.updateVolume((o: Uint8Array) => o.set(p.vol), 0.01, 0.01, true, p.air, null);
      R.render();
    }
    R.volumeIntervalMs = 1e9;
  },
  look(v: string) {
    const [x, y, z, yaw, pitch] = VIEWS[v];
    R.camera.position.set(x, R.groundY + y, z);
    R.yaw = yaw;
    R.pitch = pitch;
    R.camera.rotation.set(pitch, yaw, 0);
    R.bloom.cut();
  },
  /** Draws a frame and waits for it. Returns ms. */
  frame(): number {
    R.volumeMix = 0.6;
    const t = performance.now();
    R.render();
    gl().readPixels(0, 0, 1, 1, gl().RGBA, gl().UNSIGNED_BYTE, new Uint8Array(4));
    return performance.now() - t;
  },
  /** Every frame draws one of grid x grid rays. */
  grid: () => R.grid as number,
  fixGrid(n: number) {
    R.gridFixed = n > 0;
    if (n > 0) R.grid = n;
    R.resize();
  },
};
((window as any).versions ??= []).push(one);
