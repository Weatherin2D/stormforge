/** Vertical slice between two map points, with height and distance axes. */
import type { MapProductMeta } from "../../sim/mapProducts";
import { MAP_PRODUCTS } from "../../sim/mapProducts";
import type { SectionImage, SectionVariable } from "../../sim/inspect";
import { niceStep } from "./contours";
import { bandLevels, makeFill } from "./bands";
import { paintSmooth } from "./fieldImage";
import { MAP_FONT } from "./overlays";
import { NO_DATA, Palette } from "./palette";

// The ramps in inspect.ts: θe runs 320–380 K, w runs ±20 m/s.
const THETAE: MapProductMeta = {
  id: "thetae",
  title: "Equivalent potential temperature",
  units: "K",
  legendCss:
    "linear-gradient(90deg,#2b6cb3 0%,#a7c8ce 35%,#e8d186 55%,#e27b12 75%,#dc4110 100%)",
  ticks: [],
  scale: { min: 320, max: 380, values: [] },
};
const W: MapProductMeta = {
  id: "w3k",
  title: "Vertical wind",
  units: "m/s",
  legendCss:
    "linear-gradient(90deg,#2b6cb3 0%,#80a5d2 25%,#eeeeee 50%,#e27b12 75%,#dc4110 100%)",
  ticks: [],
  scale: { min: -20, max: 20, values: [] },
};
const PALETTES: Record<SectionVariable, Palette> = {
  refl: new Palette(MAP_PRODUCTS.refl),
  thetae: new Palette(THETAE),
  w: new Palette(W),
};
const GROUND: [number, number, number] = [90, 78, 62];

export class SectionView {
  readonly root: HTMLElement;
  onVariable: ((v: SectionVariable) => void) | null = null;
  onClose: (() => void) | null = null;
  variable: SectionVariable = "refl";
  private readonly canvas: HTMLCanvasElement;
  private readonly info: HTMLElement;
  private readonly picture = document.createElement("canvas");
  private field = new Float32Array(1);
  private data: SectionImage | null = null;
  private zTop = 12_000;
  private hover: { x: number; y: number } | null = null;

  constructor() {
    this.root = document.createElement("section");
    this.root.className = "map-section hidden";
    this.root.innerHTML = `
      <header>
        <h3>Cross-section A to B</h3>
        <div class="seg" role="group" aria-label="Cross-section variable">
          <button type="button" data-sec="refl" class="active">Reflectivity</button>
          <button type="button" data-sec="thetae">θe</button>
          <button type="button" data-sec="w">Vertical wind</button>
        </div>
        <span class="map-section__info"></span>
        <button type="button" class="icon-btn" data-close aria-label="Close cross-section">×</button>
      </header>
      <canvas id="map2d-curtain"></canvas>
    `;
    this.canvas = this.root.querySelector("canvas")!;
    this.info = this.root.querySelector(".map-section__info")!;
    this.root.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn) return;
      if (btn.dataset.close !== undefined) this.onClose?.();
      const v = btn.dataset.sec as SectionVariable | undefined;
      if (!v || v === this.variable) return;
      this.variable = v;
      for (const b of this.root.querySelectorAll<HTMLElement>("[data-sec]")) {
        b.classList.toggle("active", b.dataset.sec === v);
      }
      this.onVariable?.(v);
    });
    this.canvas.addEventListener("pointermove", (e) => {
      const r = this.canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
      this.draw();
    });
    this.canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      this.draw();
    });
  }

  setDepth(zTop: number): void {
    this.zTop = Math.max(1, zTop);
  }

  show(on: boolean): void {
    this.root.classList.toggle("hidden", !on);
    if (!on) this.data = null;
  }

  set(image: SectionImage): void {
    this.data = image;
    const { width, nz } = image;
    const palette = PALETTES[image.variable];
    this.field = new Float32Array(width * nz);
    palette.decode(image.rgba, this.field);
    const ground: number[] = [];
    for (let i = 0; i < this.field.length; i++) {
      const o = i * 4;
      if (GROUND.every((c, n) => image.rgba[o + n] === c)) {
        ground.push(i);
        this.field[i] = NO_DATA;
      }
    }
    const f = Math.max(2, Math.min(10, Math.floor(800 / width)));
    this.picture.width = width * f;
    this.picture.height = nz * f;
    const ctx = this.picture.getContext("2d")!;
    const out = ctx.createImageData(width * f, nz * f);
    // Radar echoes flow; the air is filled in steps like the charts.
    const { min, max } = palette.meta.scale!;
    const fill = makeFill(palette, image.variable === "refl" ? [] : bandLevels(palette, min, max));
    paintSmooth(this.field, width, nz, fill.rgba, f, out.data);
    ctx.putImageData(out, 0, 0);
    ctx.fillStyle = `rgb(${GROUND.join(",")})`;
    for (const i of ground) {
      ctx.fillRect((i % width) * f, Math.floor(i / width) * f, f, f);
    }
    this.draw();
  }

  draw(): void {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w < 40 || h < 40) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    const ctx = this.canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = `500 11px ${MAP_FONT}`;
    const box = { x: 44, y: 8, w: w - 60, h: h - 32 };
    ctx.fillStyle = "#0b1016";
    ctx.fillRect(box.x, box.y, box.w, box.h);
    if (!this.data) {
      ctx.fillStyle = "#a9b2b8";
      ctx.fillText("Slicing…", box.x + 10, box.y + 20);
      return;
    }
    ctx.drawImage(this.picture, box.x, box.y, box.w, box.h);
    const topKm = this.zTop / 1000;
    const zStep = niceStep((topKm * 26) / box.h);
    const xStep = niceStep((this.data.lengthKm * 80) / box.w);
    ctx.strokeStyle = "rgba(235, 240, 244, 0.16)";
    ctx.fillStyle = "#a9b2b8";
    ctx.lineWidth = 1;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let z = 0; z <= topKm + 1e-6; z += zStep) {
      const y = Math.round(box.y + box.h * (1 - z / topKm)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(box.x, y);
      ctx.lineTo(box.x + box.w, y);
      ctx.stroke();
      const last = z + zStep > topKm + 1e-6;
      ctx.fillText(`${Number(z.toPrecision(4))}${last ? " km" : ""}`, box.x - 6, y + (last ? 3 : 0));
    }
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    for (let d = 0; d <= this.data.lengthKm + 1e-6; d += xStep) {
      const x = box.x + (d / Math.max(1e-6, this.data.lengthKm)) * box.w;
      const name = d === 0 ? "A" : `${Number(d.toPrecision(4))}`;
      if (x < box.x + box.w - 24) ctx.fillText(name, x, box.y + box.h + 6);
    }
    ctx.fillText("B", box.x + box.w, box.y + box.h + 6);
    this.readout(ctx, box);
  }

  private readout(
    ctx: CanvasRenderingContext2D,
    box: { x: number; y: number; w: number; h: number },
  ): void {
    const d = this.data!;
    const p = this.hover;
    const u = p ? (p.x - box.x) / box.w : -1;
    const v = p ? (p.y - box.y) / box.h : -1;
    if (u < 0 || v < 0 || u >= 1 || v >= 1) {
      this.info.textContent = `${d.lengthKm.toFixed(1)} km long`;
      return;
    }
    const t = this.field[Math.floor(u * d.width) + Math.floor(v * d.nz) * d.width];
    const value = PALETTES[d.variable].format(t);
    this.info.textContent =
      `${(u * d.lengthKm).toFixed(1)} km from A, ` +
      `${(((1 - v) * this.zTop) / 1000).toFixed(1)} km up: ${value}`;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
    ctx.beginPath();
    ctx.moveTo(p!.x, box.y);
    ctx.lineTo(p!.x, box.y + box.h);
    ctx.moveTo(box.x, p!.y);
    ctx.lineTo(box.x + box.w, p!.y);
    ctx.stroke();
  }
}
