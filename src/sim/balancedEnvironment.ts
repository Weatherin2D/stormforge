import { getToggles } from "./AdvancedSettings";
import type { Grid3D } from "./Grid3D";
import type { SimFields } from "./InitFromSounding";
import { addLargeScaleContrast, largeScaleVersion } from "./largeScale";
import { paintedSeaVersion } from "./surface";
import {
  fillSynopticEnvironment,
  FRONT_KINDS,
  getActiveSynoptic,
  nextSynoptic,
  patternScaleStamp,
  type SynopticSetup,
} from "./synoptic";

/**
 * The balanced air a solver measures buoyancy against (see
 * fillSynopticEnvironment). It only changes when the pattern moves or the base
 * air changes, so it is kept until then, and it can be worked out ahead of the
 * step that needs it, while the graphics card is still busy with this one.
 */
export class BalancedEnvironment {
  theta: Float32Array<ArrayBuffer> = new Float32Array(0);
  qv: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** Amplitude of the warm ridge along the fronts (K), per column. */
  liftK: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** Distance to the nearest front, per column. */
  frontDist: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** Goes up each time the values change. */
  version = 0;
  /** Everything the values were worked out from. */
  private stamp: number[] = [];
  /** A nest lies inside the map, so the synoptic model reaches it through its parent. */
  private nest = false;

  /** Bring the values up to date with the running pattern. */
  refresh(g: Grid3D, f: SimFields, hold = heldPattern(), nest = false): void {
    this.nest = nest;
    this.fill(g, f, hold ? getActiveSynoptic() : null);
  }

  /** Work out the values for the pattern as it will be after dt seconds. */
  prepare(g: Grid3D, f: SimFields, dt: number): void {
    if (!heldPattern()) return;
    const next = nextSynoptic(dt, g.xExtent, g.yExtent);
    if (next) this.fill(g, f, next);
  }

  private fill(g: Grid3D, f: SimFields, setup: SynopticSetup | null): void {
    const stamp = environmentStamp(g, f, setup);
    if (!this.nest) stamp.push(largeScaleVersion());
    if (sameNumbers(stamp, this.stamp)) return;
    const nxy = g.nx * g.ny;
    if (this.theta.length !== g.n) {
      this.theta = new Float32Array(g.n);
      this.qv = new Float32Array(g.n);
    }
    if (this.liftK.length !== nxy) {
      this.liftK = new Float32Array(nxy);
      this.frontDist = new Float32Array(nxy);
    }
    if (setup) {
      fillSynopticEnvironment(
        g, f.theta0, f.qv0, f.p0, this.theta, this.qv, this.liftK, this.frontDist, setup,
      );
    } else {
      for (let k = 0; k < g.nz; k++) {
        this.theta.fill(f.theta0[k], k * nxy, (k + 1) * nxy);
        this.qv.fill(f.qv0[k], k * nxy, (k + 1) * nxy);
      }
      this.liftK.fill(0);
      this.frontDist.fill(1);
    }
    if (!this.nest) addLargeScaleContrast(g, this.theta, this.qv);
    this.stamp = stamp;
    this.version++;
  }
}

/** Whether the running pattern shapes the balanced air. */
function heldPattern(): boolean {
  const tog = getToggles();
  return tog.enableSynoptic || tog.enableFronts;
}

function environmentStamp(g: Grid3D, f: SimFields, setup: SynopticSetup | null): number[] {
  const s = [g.nx, g.ny, g.nz, g.dz, g.lv.h[0]];
  for (let k = 0; k < g.nz; k++) s.push(f.theta0[k], f.qv0[k], f.p0[k]);
  if (!setup) return s;
  if (setup.enabled === false) {
    s.push(0);
    return s;
  }
  s.push(1, setup.latitudeDeg, setup.marine ? 1 : 0, paintedSeaVersion(), ...patternScaleStamp());
  for (const front of setup.fronts) {
    if (!front.enabled || front.points.length < 2) continue;
    s.push(-1, FRONT_KINDS.indexOf(front.kind), front.points.length);
    for (const p of front.points) s.push(p.x, p.y);
  }
  for (const c of setup.centers) {
    if (c.enabled) s.push(-2, c.kind === "low" ? 1 : 0, c.x, c.y, c.hPa);
  }
  return s;
}

function sameNumbers(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}
