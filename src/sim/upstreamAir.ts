/**
 * Air upstream of the map.
 *
 * Air blown in through an edge has crossed land or sea under the same sun. If it
 * keeps the starting sounding, only air that has already crossed most of the map
 * is warm enough for storms, so they can form only near the downwind edge.
 *
 * Each edge gets a strip of eight columns with that edge's surface. They run the
 * same ground, boundary-layer, and Coriolis physics as the interior, but have no
 * storms. Their change since the start is added to the edge sounding.
 */
import { Grid3D } from "./Grid3D";
import { createFields, type SimFields } from "./InitFromSounding";
import { stepSlowColumnPhysics } from "./boundaryLayer";
import {
  DOMAIN_EDGES,
  EDGE_COLUMNS,
  edgeProfile,
  setBoundaryEvolution,
  type DomainEdge,
} from "./boundarySoundings";
import { restoreProfile } from "./profileRestore";
import { initSurfaceState, type SurfaceContext, type SurfaceState } from "./surfaceEnergy";
import { columnPlace, type ColumnPlace } from "./SurfaceRadiation";
import { THERMAL_MAX_DX, thermalKick } from "./thermals";
import { applyCoriolis } from "./turbulence";

interface Strip {
  fields: SimFields;
  ground: SurfaceState | null;
}

const N = EDGE_COLUMNS;

export class UpstreamAir {
  /** Largest temperature swing (K) that thermals bring in with the air. */
  thermalSwing = 0;
  /** Mean change of the air of all edges since the start, per level. */
  mean: { theta: Float32Array; qv: Float32Array; u: Float32Array; v: Float32Array } | null = null;
  private strips = new Map<DomainEdge, Strip>();
  private grid: Grid3D;
  /** Where the columns of the map lie on the Earth. */
  private place: ColumnPlace;

  constructor(private map: Grid3D, private base: SimFields) {
    this.grid = new Grid3D({
      nx: N, ny: N, nz: map.nz, zTop: map.zTop,
      xExtent: N * map.dx, yExtent: N * map.dy, layers: map.lv.plan,
    });
    this.place = columnPlace(map);
    for (const edge of DOMAIN_EDGES) this.restart(edge);
  }

  /** Start one edge again from its sounding. */
  restart(edge: DomainEdge): void {
    const { nz } = this.grid;
    const n2 = N * N;
    const f = createFields(this.grid);
    const p = edgeProfile(edge);
    const b = this.base;
    f.theta0.set(p.theta); f.qv0.set(p.qv); f.u0.set(p.u); f.v0.set(p.v);
    f.p0.set(b.p0); f.rho0.set(b.rho0); f.rho0w.set(b.rho0w);
    for (let k = 0; k < nz; k++) {
      f.theta.fill(p.theta[k], k * n2, (k + 1) * n2);
      f.qv.fill(p.qv[k], k * n2, (k + 1) * n2);
      f.u.fill(p.u[k], k * (N + 1) * N, (k + 1) * (N + 1) * N);
      f.v.fill(p.v[k], k * (N + 1) * N, (k + 1) * (N + 1) * N);
    }
    f.uBal = f.u.slice();
    f.vBal = f.v.slice();
    this.strips.set(edge, { fields: f, ground: null });
    setBoundaryEvolution(edge, null);
  }

  step(dt: number, mapCtx: SurfaceContext, restore: boolean): void {
    const { nz } = this.grid;
    let kick = 0;
    const mean = {
      theta: new Float32Array(nz), qv: new Float32Array(nz), u: new Float32Array(nz), v: new Float32Array(nz),
    };
    for (const [edge, strip] of this.strips) {
      const f = strip.fields;
      const ctx = this.edgeContext(edge, mapCtx);
      strip.ground ??= initSurfaceState(this.grid, f, ctx);
      applyCoriolis(this.grid, f, dt, mapCtx.radiation.latitudeDeg);
      stepSlowColumnPhysics(this.grid, f, dt, ctx, strip.ground);
      if (restore) restoreProfile(this.grid, f, dt);
      const g = strip.ground;
      for (let s = 0; s < N; s++) {
        kick += thermalKick(g.sh[s], g.zi[s], f.rho0[0], f.theta[s], 1e9) / (4 * N);
      }
      const change = {
        theta: new Float32Array(N * nz),
        qv: new Float32Array(N * nz),
        u: new Float32Array(N * nz),
        v: new Float32Array(N * nz),
      };
      const j = N >> 1;
      for (let k = 0; k < nz; k++) {
        for (let i = 0; i < N; i++) {
          const id = i + N * (j + N * k);
          const o = i + N * k;
          change.theta[o] = f.theta[id] - f.theta0[k];
          change.qv[o] = f.qv[id] - f.qv0[k];
          change.u[o] = this.grid.uCenter(f.u, i, j, k) - f.u0[k];
          change.v[o] = this.grid.vCenter(f.v, i, j, k) - f.v0[k];
          for (const key of ["theta", "qv", "u", "v"] as const) mean[key][k] += change[key][o] / (4 * N);
        }
      }
      setBoundaryEvolution(edge, change);
    }
    this.mean = mean;
    this.thermalSwing = Math.min(this.map.dx, this.map.dy) > THERMAL_MAX_DX ? 0 : 3 * kick;
  }

  /** The surface along one edge, sampled at the strip's columns. */
  private edgeContext(edge: DomainEdge, c: SurfaceContext): SurfaceContext {
    const { nx, ny } = this.map;
    const along = edge === "west" || edge === "east" ? ny : nx;
    const cell = (i: number) => {
      const a = Math.round((i / (N - 1)) * (along - 1));
      if (edge === "west") return a * nx;
      if (edge === "east") return a * nx + nx - 1;
      return edge === "south" ? a : a + (ny - 1) * nx;
    };
    const pick = <T extends Float32Array | Uint16Array>(src: T | null | undefined, make: T) => {
      if (!src) return null;
      for (let s = 0; s < N * N; s++) make[s] = src[cell(s % N)];
      return make;
    };
    return {
      landMask: pick(c.landMask, new Float32Array(N * N))!,
      openK: pick(c.openK, new Uint16Array(N * N)),
      soil: pick(c.soil, new Float32Array(N * N)),
      veg: pick(c.veg, new Float32Array(N * N)),
      kind: pick(c.kind, new Float32Array(N * N)),
      waterTemp: pick(c.waterTemp, new Float32Array(N * N)),
      radiation: c.radiation,
      place: {
        x: pick(this.place.x, new Float32Array(N * N))!,
        y: pick(this.place.y, new Float32Array(N * N))!,
      },
      sunHeld: c.sunHeld,
    };
  }
}
