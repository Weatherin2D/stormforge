/** Towns and roads: the street network holds together, houses stand clear of roads, and files keep it all. */
import { parseTerrainFile, toTerrainFile } from "../src/sim/TerrainFile";
import { landIsPainted } from "../src/sim/surface";
import { buildCell, emptyBuilt } from "../src/town/buildings";
import { LINE, MASS, SHEET, masses, roadLines, sheets } from "../src/town/farShapes";
import { planRoads, type Ground } from "../src/town/plan";
import { GROUND_VERTEX, GroundMesh, layEdge, layNode, sections } from "../src/town/roadMesh";
import { ROAD_KINDS, newRoad, newTown, readRoads, readTowns } from "../src/town/specs";

let bad = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad++;
};

const W = 16000;
const hills: Ground = { height: (x, z) => 60 + 40 * Math.sin(x / 1500) * Math.cos(z / 1900), wet: (x, z) => Math.abs(x - 2600 + z * 0.1) < 60 };
const roads = [
  newRoad(1, "motorway", [{ x: 0.02, y: 0.42 }, { x: 0.4, y: 0.45 }, { x: 0.98, y: 0.4 }]),
  newRoad(2, "highway", [{ x: 0.5, y: 0.5 }, { x: 0.55, y: 0.75 }, { x: 0.45, y: 0.98 }]),
  newRoad(3, "dirt", [{ x: 0.55, y: 0.75 }, { x: 0.8, y: 0.8 }]),
];

for (const layout of ["grid", "organic", "radial"] as const) {
  const town = { ...newTown(1, 0.5, 0.5, 1500), layout };
  const plan = planRoads([town], roads, W, W, hills);
  const again = planRoads([town], roads, W, W, hills);
  check(plan.edges.length > 100 && plan.edges.length === again.edges.length && plan.edges.every((e, k) => e.length === again.edges[k].length), `${layout}: ${plan.edges.length} streets, the same every time`);

  let loose = 0;
  let gap = 0;
  let steep = 0;
  for (const e of plan.edges) {
    const last = e.x.length - 1;
    loose = Math.max(loose, Math.hypot(e.x[0] - plan.nodes[e.a].x, e.z[0] - plan.nodes[e.a].z), Math.hypot(e.x[last] - plan.nodes[e.b].x, e.z[last] - plan.nodes[e.b].z));
    gap = Math.max(gap, Math.abs(e.y[0] - plan.nodes[e.a].y), Math.abs(e.y[last] - plan.nodes[e.b].y));
    for (let i = 1; i <= last; i++) steep = Math.max(steep, Math.abs(e.y[i] - e.y[i - 1]) / Math.max(4, e.s[i] - e.s[i - 1]));
  }
  check(loose < 0.6 && gap < 0.05, `${layout}: streets meet at their junctions (${loose.toFixed(2)} m, ${gap.toFixed(3)} m high)`);
  check(steep < 0.4, `${layout}: no street climbs like a wall (${(100 * steep).toFixed(0)}%)`);
  check(plan.overs.length > 0 && plan.overs.every((o) => o.over - o.under > 4.4), `${layout}: ${plan.overs.length} bridges leave room below`);

  const built = emptyBuilt();
  for (const c of plan.cells) buildCell(c, { town, ground: hills, clear: plan.clear }, built);
  let onRoad = 0;
  let wet = 0;
  let count = 0;
  const F = built.footprints;
  for (let k = 0; k < F.length; k += 5) {
    count++;
    if (plan.clear(F[k], F[k + 1], 5) < 1) onRoad++;
    if (hills.wet(F[k], F[k + 1])) wet++;
  }
  check(count > 800 && onRoad === 0, `${layout}: ${count} buildings, ${onRoad} on a drawn road`);
  check(wet === 0, `${layout}: ${wet} buildings in water`);
  const numbers = [...Object.values(built.parts).flat(), ...built.trees.flatMap((t) => [t.x, t.z, t.h, t.seed])];
  check(numbers.every(Number.isFinite), `${layout}: ${numbers.length} numbers, all finite`);

  // Seen from afar.
  const boxes: number[] = [];
  masses(built, 3, boxes);
  const feet = new Set<string>();
  for (let k = 0; k < boxes.length; k += MASS) feet.add(`${boxes[k + 12]},${boxes[k + 13]}`);
  const parts = Object.values(built.parts).reduce((a, p) => a + p.length / 16, 0);
  check(boxes.every(Number.isFinite) && feet.size > 0.9 * count * 0.8 && boxes.length / MASS < 0.3 * parts, `${layout}: ${boxes.length / MASS} boxes stand for ${parts} solids from afar`);
  const flat = { v: [] as number[], index: [] as number[] };
  for (const c of plan.cells) sheets(c, 0, hills, flat);
  check(flat.v.every(Number.isFinite) && Math.max(...flat.index) < flat.v.length / SHEET, `${layout}: the ground of its blocks is ${flat.index.length / 3} triangles`);
  const lines: number[] = [];
  plan.edges.forEach((_, k) => roadLines(plan, k, () => lines));
  let far = 0;
  for (let k = 0; k < lines.length; k += LINE) far += Math.hypot(lines[k + 4] - lines[k], lines[k + 6] - lines[k + 2]);
  const near = plan.edges.reduce((a, e) => a + e.length, 0);
  check(lines.every(Number.isFinite) && Math.abs(far / near - 1) < 0.03, `${layout}: ${(far / 1000).toFixed(1)} of ${(near / 1000).toFixed(1)} km of road in ${lines.length / LINE} straight stretches`);

  const mesh = new GroundMesh(0, 0);
  const o = { mesh, built, glows: [], ground: hills };
  plan.edges.forEach((e, k) => layEdge(plan, k, 0, sections(e).length - 1, [town], o));
  plan.nodes.forEach((_, k) => layNode(plan, k, o));
  check(mesh.v.every(Number.isFinite) && mesh.index.every((i) => i * GROUND_VERTEX < mesh.v.length), `${layout}: junction surface of ${mesh.index.length / 3} triangles`);
}

for (const kind of ROAD_KINDS) {
  const plan = planRoads([], [newRoad(1, kind, [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }]), newRoad(2, kind, [{ x: 0.5, y: 0.1 }, { x: 0.5, y: 0.9 }])], W, W, hills);
  check(plan.nodes.some((n) => n.arms.length === 4) || plan.overs.length > 0, `two of kind ${kind} cross`);
}

const towns = [newTown(1, 0.3, 0.6)];
const back = parseTerrainFile(JSON.stringify(toTerrainFile({ towns, roads })));
check(JSON.stringify(back.towns) === JSON.stringify(towns) && JSON.stringify(back.roads) === JSON.stringify(roads), "a saved map keeps cities and roads");
check(readTowns([{ x: "a", radius: 1e9, suburbs: 3 }, null, 7]).every((t) => Number.isFinite(t.x) && t.radius <= 10000), "damaged cities are repaired");
check(readRoads([{ points: [{ x: 1 }] }, "x"]).every((r) => r.points.length > 1), "damaged roads are left out");
check(!landIsPainted({ n: 128, terrain: null, land: null, soil: null, veg: null, towns, roads } as never), "cities alone do not count as painted hills, water or soil");

if (bad) {
  console.error(`${bad} failed`);
  process.exitCode = 1;
}
