/** The tornadoes the 3D view draws: eased between updates, with their wind and roar. */
import { Vector4 } from "three";
import { vortexWind, type TornadoState, type TornadoTrack } from "../../sim/tornado";
import { PATH_SLOTS, TORNADO_SLOTS } from "../shaft/tornadoShader";

/** How far the funnel reaches into the cloud, m: the ragged underside never leaves a gap. */
const INTO_CLOUD = 200;

interface Shown {
  id: number;
  /** World metres: x east, z south. */
  x: number;
  z: number;
  topX: number;
  topZ: number;
  core: number;
  wind: number;
  spin: 1 | -1;
  dust: number;
  /** Where the funnel ends inside the cloud, m above the ground. */
  base: number;
  /** Offset of the drawn cloud from the simulated top, m. */
  hangX: number;
  hangZ: number;
  /** 0..1, down to nothing when there is no cloud over it. */
  roofed: number;
  rope: number;
  /** How far the pattern has turned, radians. */
  turn: number;
  target: Target | null;
}

interface Target {
  x: number;
  z: number;
  topX: number;
  topZ: number;
  state: TornadoState;
}

export interface TornadoSight {
  state: TornadoState;
  /** Metres and compass bearing from the viewer. */
  dist: number;
  deg: number;
}

export class TornadoView {
  private shown: Shown[] = [];
  visible = true;
  readonly a = slots();
  readonly b = slots();
  readonly c = slots();
  readonly turn = new Float32Array(TORNADO_SLOTS);
  count = 0;
  /** Damage on the ground for the shader, newest paths first: x, z, half width (m until scaled), strength. */
  readonly path = Array.from({ length: PATH_SLOTS }, () => new Vector4());
  pathCount = 0;

  /**
   * Paths on the ground, metres from the 3D area's south-west corner once `east` and `north`
   * are taken off. The newest get the points; a long path is thinned out.
   */
  setPaths(tracks: TornadoTrack[], east: number, north: number, spanX: number, spanZ: number, unit: number): void {
    let n = 0;
    for (const track of [...tracks].reverse()) {
      const pts = track.points;
      if (pts.length < 2 || n > PATH_SLOTS - 4) continue;
      const room = Math.min(PATH_SLOTS - n, n === 0 ? 24 : 12, pts.length);
      for (let k = 0; k < room; k++) {
        const p = pts[Math.round((k * (pts.length - 1)) / (room - 1))];
        const half = Math.max(12, p.width / 2) / unit;
        this.path[n++].set(
          (p.x - east - spanX / 2) / unit,
          (spanZ / 2 - (p.y - north)) / unit,
          k === 0 ? -half : half,
          clamp01((p.wind - 20) / 35),
        );
      }
    }
    this.pathCount = n;
  }

  /** Latest positions. `west` and `south` are the map corner of the 3D area, m. */
  set(list: TornadoState[], west: number, south: number, spanX: number, spanZ: number): void {
    for (const s of this.shown) s.target = null;
    for (const state of list) {
      const t: Target = {
        x: state.x - west - spanX / 2,
        z: spanZ / 2 - (state.y - south),
        topX: state.topX - west - spanX / 2,
        topZ: spanZ / 2 - (state.topY - south),
        state,
      };
      const old = this.shown.find((s) => s.id === state.id);
      if (old) old.target = t;
      else {
        this.shown.push({
          id: state.id,
          x: t.x,
          z: t.z,
          topX: t.topX,
          topZ: t.topZ,
          core: state.core,
          wind: 0,
          spin: state.spin,
          dust: 0,
          base: 0,
          hangX: 0,
          hangZ: 0,
          roofed: 0,
          rope: 0,
          turn: 0,
          target: t,
        });
      }
    }
  }

  clear(): void {
    this.shown = [];
    this.count = 0;
    this.pathCount = 0;
  }

  /** Ease toward the latest state and fill the shader values. `roofAt` finds the drawn cloud near a world point. */
  update(dt: number, unit: number, roofAt: (x: number, z: number) => { x: number; z: number; base: number } | null, camX: number, camZ: number): void {
    const near = 1 - Math.exp(-dt / 0.45);
    const slow = 1 - Math.exp(-dt / 1.4);
    for (const s of this.shown) {
      const t = s.target;
      if (t) {
        s.x += (t.x - s.x) * near;
        s.z += (t.z - s.z) * near;
        s.topX += (t.topX - s.topX) * near;
        s.topZ += (t.topZ - s.topZ) * near;
        s.core += (t.state.core - s.core) * slow;
      }
      const st = t?.state;
      s.wind += ((st?.wind ?? 0) - s.wind) * slow;
      s.dust += ((st?.onGround ? clamp01((st.wind - 24) / 45) : 0) - s.dust) * slow;
      const roof = roofAt(s.topX, s.topZ);
      s.roofed += ((roof ? 1 : 0) - s.roofed) * near;
      if (roof) {
        const first = s.base <= 0;
        const ease = first ? 1 : slow;
        s.hangX += (roof.x - s.topX - s.hangX) * ease;
        s.hangZ += (roof.z - s.topZ - s.hangZ) * ease;
        const end = roof.base + INTO_CLOUD;
        // Quick when the cloud base rises, so that it never pulls away from the funnel.
        s.base += (end - s.base) * (end > s.base ? Math.max(ease, near) : ease);
      }
      s.rope += ((st?.stage === "dying" ? 1 : 0) - s.rope) * slow * 0.4;
      // A real core turns once in 10 to 20 seconds.
      s.turn = (s.turn + dt * Math.min(1.2, s.wind / Math.max(30, s.core))) % (200 * Math.PI);
    }
    this.shown = this.shown.filter((s) => s.target || s.wind > 6);

    this.count = 0;
    if (!this.visible) return;
    const order = [...this.shown].sort(
      (p, q) => Math.hypot(p.x - camX, p.z - camZ) - Math.hypot(q.x - camX, q.z - camZ),
    );
    for (const s of order.filter((s) => s.base > 0 && s.roofed > 0.03).slice(0, TORNADO_SLOTS)) {
      const n = this.count++;
      this.a[n].set(s.x / unit, s.z / unit, Math.max(15, s.core) / unit, s.wind);
      this.b[n].set((s.topX + s.hangX) / unit, (s.topZ + s.hangZ) / unit, s.base / unit, s.spin);
      this.c[n].set(s.dust * s.roofed, s.roofed, s.rope, (s.id * 2.399) % 6.283);
      this.turn[n] = s.turn;
    }
  }

  /** Wind the tornadoes add near the ground at a world point, m/s east and north. */
  windAt(x: number, z: number): { e: number; n: number } {
    let e = 0;
    let n = 0;
    for (const s of this.shown) {
      if (!s.target?.state.onGround) continue;
      const w = vortexWind(s, x - s.x, s.z - z);
      e += w.u;
      n += w.v;
    }
    return { e, n };
  }

  /** 0..1 roar at a world point: heard from a couple of kilometres. */
  roarAt(x: number, z: number): number {
    let roar = 0;
    for (const s of this.shown) {
      if (!s.target?.state.onGround) continue;
      const reach = 1200 + 40 * s.wind;
      const far = clamp01(1 - Math.hypot(s.x - x, s.z - z) / reach);
      roar = Math.max(roar, far * clamp01(s.wind / 50));
    }
    return roar;
  }

  /** The strongest tornado, or null. */
  strongest(x: number, z: number): (TornadoSight & { x: number; z: number }) | null {
    let best: Shown | null = null;
    for (const s of this.shown) {
      if (s.target && (!best || s.target.state.wind > best.target!.state.wind)) best = s;
    }
    if (!best) return null;
    const dx = best.x - x;
    const dz = best.z - z;
    return {
      state: best.target!.state,
      x: best.x,
      z: best.z,
      dist: Math.hypot(dx, dz),
      deg: ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360,
    };
  }
}

function slots(): Vector4[] {
  return Array.from({ length: TORNADO_SLOTS }, () => new Vector4());
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}
