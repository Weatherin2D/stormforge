/** Small north-up maps for picking a place: teleporting, and where a warm bubble goes. */
import type { MapSpot } from "../sim/InitFromSounding";
import type { NestRect, SurfaceSpec } from "../sim/surface";
import { drawSurfaceRelief } from "../setup/landRelief";
import { drawTowns, mapPlan, mapScale } from "../town/drawMap";
import { hasLand } from "./land/LandMap";

/** Land (or plain ground), towns, grid lines and compass letters. `whole`: size of the whole map, m; else `spanM` is that of the part. */
export function drawMapBase(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  land: SurfaceSpec | null,
  spanM: number,
  part: NestRect | null,
  over?: CanvasImageSource | null,
  whole: readonly [number, number] | null = null,
): void {
  ctx.clearRect(0, 0, w, h);
  if (hasLand(land)) {
    drawSurfaceRelief(ctx, w, h, land, spanM, part);
  } else {
    ctx.fillStyle = "#1d4a30";
    ctx.fillRect(0, 0, w, h);
  }
  if (land?.towns?.length || land?.roads?.length) {
    const { x0, y0, x1, y1 } = part ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
    const [mapW, mapH] = whole ?? [spanM / Math.max(1e-3, x1 - x0), spanM / Math.max(1e-3, y1 - y0)];
    const wide = w / Math.max(1e-3, x1 - x0);
    const high = h / Math.max(1e-3, y1 - y0);
    ctx.save();
    ctx.translate(-x0 * wide, -(1 - y1) * high);
    drawTowns(ctx, mapPlan(land.towns ?? [], land.roads ?? [], mapW, mapH), mapScale(wide, high, mapW, mapH));
    ctx.restore();
  }
  if (over) ctx.drawImage(over, 0, 0, w, h);
  ctx.strokeStyle = "rgba(190, 230, 200, 0.28)";
  ctx.lineWidth = 1;
  for (let i = 1; i < 8; i++) {
    const x = (i / 8) * w;
    const y = (i / 8) * h;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  ctx.strokeStyle = "#e4f2e8";
  ctx.strokeRect(1, 1, w - 2, h - 2);
  ctx.fillStyle = "#e8eef8";
  ctx.font = "12px Segoe UI, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText("N", w / 2, 6);
  ctx.textBaseline = "bottom";
  ctx.fillText("S", w / 2, h - 4);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText("E", w - 16, h / 2);
  ctx.textAlign = "right";
  ctx.fillText("W", 16, h / 2);
}

/** Where the viewer stands: a blue dot, with a beam to the side they face (compass degrees) when that is given. */
export function drawViewer(ctx: CanvasRenderingContext2D, x: number, y: number, facingDeg?: number): void {
  ctx.save();
  ctx.translate(x, y);
  if (facingDeg !== undefined) {
    const reach = 34;
    const half = (32 * Math.PI) / 180;
    ctx.rotate((facingDeg * Math.PI) / 180);
    const beam = ctx.createRadialGradient(0, 0, 6, 0, 0, reach);
    beam.addColorStop(0, "rgba(47, 129, 247, 0.85)");
    beam.addColorStop(1, "rgba(47, 129, 247, 0)");
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, reach, -Math.PI / 2 - half, -Math.PI / 2 + half);
    ctx.closePath();
    ctx.fill();
  }
  // Dark, white, blue: one of them stands out from any map colour.
  for (const [r, color] of [[9, "rgba(8, 10, 12, 0.6)"], [7.75, "#ffffff"], [5.25, "#2f81f7"]] as const) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Outline of a warm bubble at its real size, but never too small to see. */
export function drawBubble(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  strong = true,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(5, rx), Math.max(5, ry), 0, 0, Math.PI * 2);
  ctx.fillStyle = strong ? "rgba(255, 122, 61, 0.45)" : "rgba(255, 122, 61, 0.2)";
  ctx.fill();
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = "rgba(11, 13, 15, 0.7)";
  ctx.stroke();
  ctx.lineWidth = 1.75;
  ctx.strokeStyle = "#ffb38a";
  ctx.stroke();
  ctx.restore();
}

/** The place under the pointer, or null when it is off the map. */
export function spotAt(el: HTMLElement, e: MouseEvent): MapSpot | null {
  const r = el.getBoundingClientRect();
  const x = (e.clientX - r.left) / Math.max(1, r.width);
  const y = 1 - (e.clientY - r.top) / Math.max(1, r.height);
  return x < 0 || y < 0 || x > 1 || y > 1 ? null : { x, y };
}

/** Distance from the middle of the map, such as "4.0 km E · 12.5 km N". */
export function spotText(at: MapSpot | undefined, xKm: number, yKm: number): string {
  const e = at ? (at.x - 0.5) * xKm : 0;
  const n = at ? (at.y - 0.5) * yKm : 0;
  const near = Math.min(xKm, yKm) * 0.005;
  if (Math.abs(e) < near && Math.abs(n) < near) return "Middle of the map";
  const fmt = (km: number, pos: string, neg: string) =>
    `${Math.abs(km).toFixed(Math.max(xKm, yKm) >= 1000 ? 0 : 1)} km ${km >= 0 ? pos : neg}`;
  return `${fmt(e, "E", "W")} · ${fmt(n, "N", "S")}`;
}
