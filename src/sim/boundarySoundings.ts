/**
 * Per-edge soundings that feed lateral inflow.
 *
 * The domain interior keeps the sounding the run was started with.
 * Updating an edge sounding changes only the air that later flows in
 * through that edge. With the synoptic-model feed on, each point on an
 * edge builds its sounding from that background plus the live pattern
 * (fronts, pressure centers, marine layer, jetstream).
 */

import {
  SoundingLevel,
  TFromTheta,
  eFromDewpointC,
  interpolateProfile,
  mixingRatio,
  qsat,
  thetaFromT,
} from "./thermo";
import { getActiveSynoptic, sampleSynoptic } from "./synoptic";

export const DOMAIN_EDGES = ["west", "east", "south", "north"] as const;
export type DomainEdge = (typeof DOMAIN_EDGES)[number];

export interface BoundarySoundingSetup {
  /** When true, inflow should come from the synoptic model. */
  synopticModel: boolean;
  west: SoundingLevel[];
  east: SoundingLevel[];
  south: SoundingLevel[];
  north: SoundingLevel[];
}

export interface BoundaryState {
  theta: number;
  qv: number;
  u: number;
  v: number;
}

interface EdgeProfile {
  theta: Float32Array;
  qv: Float32Array;
  u: Float32Array;
  v: Float32Array;
  p: Float32Array;
}

function cloneLevels(levels: SoundingLevel[]): SoundingLevel[] {
  return levels.map((l) => ({ ...l }));
}

function emptyProfile(nz: number): EdgeProfile {
  return {
    theta: new Float32Array(nz),
    qv: new Float32Array(nz),
    u: new Float32Array(nz),
    v: new Float32Array(nz),
    p: new Float32Array(nz),
  };
}

/** Same column the domain initializer builds from a sounding. */
export function profileFromSounding(
  sounding: SoundingLevel[],
  nz: number,
  dz: number,
): EdgeProfile {
  const profile = emptyProfile(nz);
  for (let k = 0; k < nz; k++) {
    const z = (k + 0.5) * dz;
    const lvl = interpolateProfile(sounding, z);
    const e = eFromDewpointC(lvl.Td - 273.15);
    profile.theta[k] = thetaFromT(lvl.T, lvl.p);
    profile.qv[k] = Math.min(mixingRatio(e, lvl.p), qsat(lvl.T, lvl.p) * 0.98);
    profile.u[k] = lvl.u;
    profile.v[k] = lvl.v;
    profile.p[k] = lvl.p;
  }
  return profile;
}

export function defaultBoundarySoundings(
  sounding: SoundingLevel[],
): BoundarySoundingSetup {
  const copy = cloneLevels(sounding);
  return {
    synopticModel: false,
    west: cloneLevels(copy),
    east: cloneLevels(copy),
    south: cloneLevels(copy),
    north: cloneLevels(copy),
  };
}

export function cloneBoundarySoundings(
  setup: BoundarySoundingSetup,
): BoundarySoundingSetup {
  return {
    synopticModel: !!setup.synopticModel,
    west: cloneLevels(setup.west),
    east: cloneLevels(setup.east),
    south: cloneLevels(setup.south),
    north: cloneLevels(setup.north),
  };
}

export function isDomainEdge(value: string): value is DomainEdge {
  return (DOMAIN_EDGES as readonly string[]).includes(value);
}

function edgeCoord(edge: DomainEdge, along: number): { xn: number; yn: number } {
  const a = Math.max(0, Math.min(1, along));
  if (edge === "west") return { xn: 0, yn: a };
  if (edge === "east") return { xn: 1, yn: a };
  if (edge === "south") return { xn: a, yn: 0 };
  return { xn: a, yn: 1 };
}

/** Steering added at init when the drawn systems translate east. */
function steeringU(): number {
  const setup = getActiveSynoptic();
  if (!setup.move || !setup.moveSpeed) return 0;
  return (Math.max(0, setup.moveSpeed) * 1000) / 3600;
}

/**
 * Sounding the synoptic model feeds at one point on an edge.
 * The edge sounding is the background; the live pattern sets the local
 * air mass and wind at that place and height.
 */
export function sampleSynopticModelSounding(
  edge: DomainEdge,
  along: number,
  k: number,
): BoundaryState | null {
  const kk = Math.max(0, Math.min(active.nz - 1, k | 0));
  const p = active.profiles[edge];
  if (!p.theta.length) return null;
  const { xn, yn } = edgeCoord(edge, along);
  const z = (kk + 0.5) * active.dz;
  const syn = sampleSynoptic(xn, yn, z);
  const theta = p.theta[kk] + syn.dTheta;
  const pressure = p.p[kk] > 0 ? p.p[kk] : 100000;
  const cap = qsat(TFromTheta(theta, pressure), pressure) * 0.98;
  return {
    theta,
    qv: Math.min(cap, Math.max(0, p.qv[kk] * syn.qScale)),
    u: p.u[kk] + syn.du + steeringU(),
    v: p.v[kk] + syn.dv,
  };
}

/** True when lateral inflow is taken from the synoptic model. */
export function boundaryUsesSynopticModel(): boolean {
  return active.synopticModel;
}

class ActiveBoundaries {
  synopticModel = false;
  nz = 0;
  dz = 1;
  frameU = 0;
  frameV = 0;
  levels: Record<DomainEdge, SoundingLevel[]> = {
    west: [],
    east: [],
    south: [],
    north: [],
  };
  profiles: Record<DomainEdge, EdgeProfile> = {
    west: emptyProfile(0),
    east: emptyProfile(0),
    south: emptyProfile(0),
    north: emptyProfile(0),
  };
}

let active = new ActiveBoundaries();

export function setActiveBoundarySoundings(
  setup: BoundarySoundingSetup | undefined,
  nz: number,
  dz: number,
  fallback: SoundingLevel[],
): void {
  const src = setup ?? defaultBoundarySoundings(fallback);
  const next = new ActiveBoundaries();
  next.synopticModel = !!src.synopticModel;
  next.nz = nz;
  next.dz = dz;
  next.frameU = active.frameU;
  next.frameV = active.frameV;
  for (const edge of DOMAIN_EDGES) {
    const levels = src[edge]?.length ? src[edge] : fallback;
    next.levels[edge] = cloneLevels(levels);
    next.profiles[edge] = profileFromSounding(levels, nz, dz);
  }
  active = next;
}

/** Galilean frame shift applied to inflow winds while follow-storm is on. */
export function setBoundaryFrameShift(du: number, dv: number): void {
  active.frameU = du;
  active.frameV = dv;
}

export function getActiveBoundarySoundings(): BoundarySoundingSetup {
  return {
    synopticModel: active.synopticModel,
    west: cloneLevels(active.levels.west),
    east: cloneLevels(active.levels.east),
    south: cloneLevels(active.levels.south),
    north: cloneLevels(active.levels.north),
  };
}

function readEdge(edge: DomainEdge, along: number, k: number): BoundaryState {
  if (active.synopticModel) {
    const fromModel = sampleSynopticModelSounding(edge, along, k);
    if (fromModel) {
      return {
        theta: fromModel.theta,
        qv: fromModel.qv,
        u: fromModel.u + active.frameU,
        v: fromModel.v + active.frameV,
      };
    }
  }
  const kk = Math.max(0, Math.min(active.nz - 1, k | 0));
  const p = active.profiles[edge];
  if (!p.theta.length) {
    return { theta: 300, qv: 0.01, u: 0, v: 0 };
  }
  return {
    theta: p.theta[kk],
    qv: p.qv[kk],
    u: p.u[kk] + active.frameU,
    v: p.v[kk] + active.frameV,
  };
}

/**
 * Inflow state for a lateral cell.
 * Corners average every edge that is actually flowing in.
 */
export function sampleBoundaryInflow(
  i: number,
  j: number,
  nx: number,
  ny: number,
  k: number,
  uu: number,
  vv: number,
): BoundaryState | null {
  const edges: { edge: DomainEdge; along: number }[] = [];
  // Positive u/v carries air into the domain from the west/south edges.
  if (i === 0 && uu > 0) edges.push({ edge: "west", along: j / Math.max(1, ny - 1) });
  if (i === nx - 1 && uu < 0) {
    edges.push({ edge: "east", along: j / Math.max(1, ny - 1) });
  }
  if (j === 0 && vv > 0) edges.push({ edge: "south", along: i / Math.max(1, nx - 1) });
  if (j === ny - 1 && vv < 0) {
    edges.push({ edge: "north", along: i / Math.max(1, nx - 1) });
  }
  if (!edges.length) return null;

  let theta = 0;
  let qv = 0;
  let u = 0;
  let v = 0;
  for (const item of edges) {
    const s = readEdge(item.edge, item.along, k);
    theta += s.theta;
    qv += s.qv;
    u += s.u;
    v += s.v;
  }
  const n = edges.length;
  return { theta: theta / n, qv: qv / n, u: u / n, v: v / n };
}

/** Dirichlet winds on the outer normal faces, from the matching edge sounding. */
export function edgeFaceWind(
  edge: DomainEdge,
  along: number,
  k: number,
): { u: number; v: number } {
  const s = readEdge(edge, along, k);
  return { u: s.u, v: s.v };
}
