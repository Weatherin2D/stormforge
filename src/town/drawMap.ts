/** Towns and roads on a flat, north-up map. */
import { ROAD_KINDS, type RoadKind, type RoadSpec, type SuburbKind, type TownSpec } from "./specs";
import { sketch, type TownCell, type TownPlan } from "./plan";

export const SUBURB_COLOURS: Record<SuburbKind, string> = {
  downtown: "#7d8fb3",
  inner: "#a98fa8",
  terrace: "#b98a73",
  leafy: "#8fae7c",
  estate: "#b5b088",
  shops: "#d3a95c",
  industrial: "#8b8f96",
  campus: "#79a9ad",
  park: "#5f9a58",
};

const ROAD_COLOURS: Record<RoadKind, string> = {
  motorway: "#f3a35c",
  highway: "#f7cf6d",
  avenue: "#ffffff",
  road: "#f2f0ea",
  lane: "#dedbd2",
  gravel: "#cfc3ab",
  dirt: "#b98f62",
  path: "#e8b7a4",
};

/** Turns places on the ground, m east and south of the middle of the map, into places on the picture. */
export interface MapScale {
  x(m: number): number;
  y(m: number): number;
  /** Pixels in a metre. */
  k: number;
}

export function mapScale(w: number, h: number, mapW: number, mapH: number): MapScale {
  return { x: (m) => (m / mapW + 0.5) * w, y: (m) => (m / mapH + 0.5) * h, k: Math.sqrt((w / mapW) * (h / mapH)) };
}

/** Kept while the settings stay the same: a large city takes a while to lay out. */
let kept: { key: string; plan: TownPlan }[] = [];
export function mapPlan(towns: readonly TownSpec[], roads: readonly RoadSpec[], mapW: number, mapH: number): TownPlan {
  const key = JSON.stringify([towns, roads, mapW, mapH]);
  const known = kept.find((o) => o.key === key);
  if (known) return known.plan;
  const plan = sketch(towns, roads, mapW, mapH);
  kept = [{ key, plan }, ...kept.slice(0, 2)];
  return plan;
}

export function drawTowns(ctx: CanvasRenderingContext2D, plan: TownPlan, at: MapScale): void {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const outline = (c: TownCell) => {
    for (const [s, t] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const [x, z] = c.at(s, t);
      if (s + t === 0) ctx.moveTo(at.x(x), at.y(z));
      else ctx.lineTo(at.x(x), at.y(z));
    }
    ctx.closePath();
  };
  for (const kind of Object.keys(SUBURB_COLOURS) as SuburbKind[]) {
    ctx.beginPath();
    for (const c of plan.cells) if (c.kind === kind) outline(c);
    ctx.fillStyle = ctx.strokeStyle = SUBURB_COLOURS[kind];
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  // Small streets first, so the large ones lie on top.
  for (const kind of [...ROAD_KINDS].reverse()) {
    const mine = plan.strokes.filter((s) => s.style.kind === kind);
    if (!mine.length) continue;
    for (const casing of [true, false]) {
      ctx.strokeStyle = casing ? "rgba(20, 22, 26, 0.75)" : ROAD_COLOURS[kind];
      ctx.setLineDash(!casing && (kind === "dirt" || kind === "path") ? [5, 4] : []);
      for (const drawn of [false, true]) {
        // Streets of a town thin out when the whole map is in view; drawn roads always show.
        const least = drawn ? (kind === "motorway" ? 3.2 : kind === "highway" ? 2.6 : 1.8) : kind === "avenue" ? 0.9 : 0.35;
        const real = 2 * mine[0].style.half * at.k;
        const width = Math.max(least, real);
        if (casing && width < 1.5) continue;
        ctx.globalAlpha = width < 0.6 ? 0.55 : 1;
        ctx.lineWidth = width + (casing ? 2 : 0);
        ctx.beginPath();
        for (const s of mine) {
          if (s.road >= 0 !== drawn) continue;
          ctx.moveTo(at.x(s.pts[0]), at.y(s.pts[1]));
          for (let q = 2; q < s.pts.length; q += 2) ctx.lineTo(at.x(s.pts[q]), at.y(s.pts[q + 1]));
        }
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

/** White letters with a dark rim. */
export function label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size = 12): void {
  ctx.save();
  ctx.font = `600 ${size}px Hanken Grotesk, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
  ctx.fillStyle = "#ffffff";
  ctx.strokeText(text, x, y);
  ctx.fillText(text, x, y);
  ctx.restore();
}

/** People on a hectare of each kind of suburb, roughly. */
const PEOPLE: Record<SuburbKind, number> = {
  downtown: 130, inner: 190, terrace: 95, leafy: 26, estate: 34, shops: 6, industrial: 2, campus: 35, park: 0,
};

/** Rough size of a town: people, and kilometres of street. */
export function census(plan: TownPlan, town: TownSpec, index: number): { people: number; streetKm: number } {
  let people = 0;
  for (const c of plan.cells) if (c.town === index) people += ((c.w * c.h) / 1e4) * PEOPLE[c.kind] * town.density * (c.suburb?.density ?? 1) * (c.suburb?.height ?? 1);
  let m = 0;
  for (const s of plan.strokes) if (s.town === index) for (let q = 2; q < s.pts.length; q += 2) m += Math.hypot(s.pts[q] - s.pts[q - 2], s.pts[q + 1] - s.pts[q - 1]);
  return { people, streetKm: m / 1000 };
}
