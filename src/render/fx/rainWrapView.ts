/** The rain drawn round each tornado, from the simulation's fine patches to the cloud shader. */
import * as THREE from "three";
import { PATCH_HALF, PATCH_N, PATCH_NZ, PATCH_SLOTS, PATCH_TOP, type RainPatches } from "../../sim/rainWrap";

const ONE = PATCH_N * PATCH_N * PATCH_NZ;

export interface PlacedRain {
  patches: RainPatches;
  /** Map corner of the 3D area, m. */
  west: number;
  south: number;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

export class RainWrapView {
  /** R rain of the pack on the way in, G of the one before. */
  private readonly data = new Uint8Array(new ArrayBuffer(ONE * PATCH_SLOTS * 2));
  readonly texture = new THREE.Data3DTexture(this.data, PATCH_N, PATCH_NZ, PATCH_N * PATCH_SLOTS);
  /** Centre of each patch in the box (x, z 0 to 1): now and before. */
  readonly at = Array.from({ length: PATCH_SLOTS }, () => new THREE.Vector4());
  /** 1 where there is a patch: now and before. */
  readonly on = Array.from({ length: PATCH_SLOTS }, () => new THREE.Vector2());
  /** Half width along x, height, and half width along z, as shares of the box. */
  readonly size = new THREE.Vector3(1, 1, 1);
  count = 0;
  private ids: number[] = [];

  constructor() {
    const t = this.texture;
    t.format = THREE.RGFormat;
    t.type = THREE.UnsignedByteType;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
  }

  /** Shown together with a new cloud pack. `jump` leaves out the fade from the last one. */
  show(next: PlacedRain | null, spanX: number, spanZ: number, spanY: number, jump: boolean): void {
    const list = next ? next.patches.at.slice(0, PATCH_SLOTS) : [];
    if (!list.length && this.count === 0) return;
    this.size.set(PATCH_HALF / spanX, PATCH_TOP / spanY, PATCH_HALF / spanZ);
    // A patch keeps its slot, so that it fades into itself.
    const slots: (number | null)[] = this.ids.map((id) => {
      const n = list.findIndex((p) => p.id === id);
      return n < 0 ? null : n;
    });
    while (slots.length < PATCH_SLOTS) slots.push(null);
    list.forEach((_, n) => {
      if (!slots.includes(n)) slots[slots.indexOf(null)] = n;
    });
    const d = this.data;
    slots.forEach((n, slot) => {
      const from = slot * ONE * 2;
      const p = n === null ? null : list[n];
      const same = !jump && !!p && this.ids[slot] === p.id;
      const on = this.on[slot];
      const at = this.at[slot];
      if (same || !p) {
        for (let i = 0; i < ONE; i++) d[from + 2 * i + 1] = d[from + 2 * i];
        on.y = on.x;
        at.z = at.x;
        at.w = at.y;
      } else on.y = 0;
      on.x = p ? 1 : 0;
      if (p && next) {
        at.x = (p.x - next.west) / spanX;
        at.y = 1 - (p.y - next.south) / spanZ;
        const src = n! * ONE;
        for (let i = 0; i < ONE; i++) d[from + 2 * i] = next.patches.rain[src + i];
      }
      this.ids[slot] = p ? p.id : -1;
    });
    this.count = this.on.some((o) => o.x + o.y > 0) ? PATCH_SLOTS : 0;
    this.texture.needsUpdate = true;
  }

  /**
   * Put the mean of the fine rain into the coarse pack, for everything that reads the pack
   * itself: light and shade, and the drops, sound and readings at the viewer.
   */
  static intoPack(next: PlacedRain, pack: Uint8Array, nx: number, nz: number, levels: number, spanX: number, spanZ: number, spanY: number): void {
    const dx = spanX / nx;
    const dz = spanZ / nz;
    const dy = spanY / levels;
    next.patches.at.slice(0, PATCH_SLOTS).forEach((p, n) => {
      // Corner of the patch in the box, north-west.
      const x0 = p.x - next.west - PATCH_HALF;
      const z0 = spanZ - (p.y - next.south) - PATCH_HALF;
      const i1 = Math.min(nx - 1, Math.floor((x0 + 2 * PATCH_HALF) / dx));
      const j1 = Math.min(nz - 1, Math.floor((z0 + 2 * PATCH_HALF) / dz));
      const k1 = Math.min(levels - 1, Math.floor(PATCH_TOP / dy));
      const cut = (v: number, size: number, max: number) => Math.min(max, Math.max(0, Math.floor(v / size)));
      const cell = (2 * PATCH_HALF) / PATCH_N;
      for (let j = Math.max(0, Math.floor(z0 / dz)); j <= j1; j++) {
        for (let i = Math.max(0, Math.floor(x0 / dx)); i <= i1; i++) {
          const ex = (i + 0.5) * dx - x0 - PATCH_HALF;
          const ez = (j + 0.5) * dz - z0 - PATCH_HALF;
          const side = 1 - smooth(0.7, 0.93, Math.hypot(ex, ez) / PATCH_HALF);
          if (side <= 0) continue;
          const a0 = cut(i * dx - x0, cell, PATCH_N - 1);
          const a1 = Math.max(a0, cut((i + 1) * dx - x0 - 1, cell, PATCH_N - 1));
          const b0 = cut(j * dz - z0, cell, PATCH_N - 1);
          const b1 = Math.max(b0, cut((j + 1) * dz - z0 - 1, cell, PATCH_N - 1));
          for (let k = 0; k <= k1; k++) {
            const h = ((k + 0.5) * dy) / PATCH_TOP;
            const w = side * (1 - smooth(0.75, 0.98, h));
            if (w <= 0) continue;
            const c = Math.min(PATCH_NZ - 1, Math.floor(h * PATCH_NZ));
            let sum = 0;
            for (let b = b0; b <= b1; b++) {
              const o = n * ONE + PATCH_N * (c + PATCH_NZ * b);
              for (let a = a0; a <= a1; a++) sum += next.patches.rain[o + a];
            }
            const to = (i + nx * (k + levels * j)) * 4 + 2;
            pack[to] += (sum / ((a1 - a0 + 1) * (b1 - b0 + 1)) - pack[to]) * w;
          }
        }
      }
    });
  }

  clear(): void {
    this.ids = [];
    this.count = 0;
    for (const o of this.on) o.set(0, 0);
  }

  dispose(): void {
    this.texture.dispose();
  }
}
