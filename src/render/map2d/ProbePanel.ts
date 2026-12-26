/** Sounding, hodograph, and history of the pinned column. */
import type { ColumnProbe } from "../../sim/inspect";
import { spdDirFromUv } from "../../sim/thermo";
import {
  drawHodograph,
  drawSkewT,
  readCreatorCss,
} from "../../skewt/creator/creatorDraw";
import { calcDiagnostics } from "../../skewt/creator/creatorPhysics";
import type { CreatorLevel } from "../../skewt/creator/types";
import { MAP_FONT } from "./overlays";

const KT = 1.943844;

interface Sample {
  t: number;
  dbz: number;
  w: number;
  rain: number;
}

export class ProbePanel {
  readonly root: HTMLElement;
  private readonly where: HTMLElement;
  private readonly stats: HTMLElement;
  private readonly skew: HTMLCanvasElement;
  private readonly hodo: HTMLCanvasElement;
  private readonly trend: HTMLCanvasElement;
  private key = "";
  private series: Sample[] = [];

  constructor() {
    this.root = document.createElement("section");
    this.root.className = "map-probe hidden";
    this.root.innerHTML = `
      <h3>Column sounding</h3>
      <p class="map-probe__where">Reading the column…</p>
      <dl class="map-probe__stats"></dl>
      <canvas id="map2d-skewt"></canvas>
      <canvas id="map2d-hodo"></canvas>
      <h4>At this point over time</h4>
      <canvas id="map2d-spark" class="map-probe__trend"></canvas>
    `;
    const q = <T extends HTMLElement>(s: string) => this.root.querySelector(s) as T;
    this.where = q(".map-probe__where");
    this.stats = q(".map-probe__stats");
    this.skew = q("#map2d-skewt");
    this.hodo = q("#map2d-hodo");
    this.trend = q("#map2d-spark");
  }

  show(on: boolean): void {
    this.root.classList.toggle("hidden", !on);
  }

  set(s: ColumnProbe, south: boolean): void {
    this.where.textContent = `${s.xKm.toFixed(1)} km east, ${s.yKm.toFixed(1)} km north`;
    const ix = s.indices;
    const n = (v: number, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : "—");
    const rows: [string, string][] = [
      ["CAPE", `${n(ix.sbcape)} J/kg`],
      ["CIN", `${n(ix.sbcin)} J/kg`],
      ["LCL", `${n(ix.sblcl)} m`],
      ["Supercell", n(ix.scp, 1)],
      ["Tornado", n(ix.stp, 1)],
      ["Energy-helicity", n(ix.ehi, 1)],
      ["Hail", n(ix.ship, 1)],
      ["Microburst", n(ix.mburst, 1)],
    ];
    this.stats.innerHTML = rows
      .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
      .join("");
    this.track(s);
    this.charts(s, south);
  }

  private track(s: ColumnProbe): void {
    const key = `${s.i},${s.j}`;
    const last = this.series[this.series.length - 1];
    if (key !== this.key || (last && s.t < last.t)) this.series = [];
    this.key = key;
    if (!this.series.length || this.series[this.series.length - 1].t !== s.t) {
      this.series.push({ t: s.t, dbz: s.dbz, w: s.w, rain: s.rain });
      if (this.series.length > 90) this.series.shift();
    }
    this.drawTrend();
  }

  /** Three small rows sharing one time axis, each with its latest value. */
  private drawTrend(): void {
    const c = this.trend;
    const w = c.clientWidth;
    if (w < 60) return;
    const rows: { name: string; units: string; floor: number; pick: (s: Sample) => number }[] = [
      { name: "Reflectivity", units: "dBZ", floor: 0, pick: (s) => Math.max(0, s.dbz) },
      { name: "Strongest updraft", units: "m/s", floor: 0, pick: (s) => s.w },
      { name: "Rain rate", units: "mm/h", floor: 0, pick: (s) => s.rain },
    ];
    const rowH = 46;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = Math.round(w * dpr);
    c.height = Math.round(rowH * rows.length * dpr);
    c.style.height = `${rowH * rows.length}px`;
    const x = c.getContext("2d")!;
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(this.root);
    const ink = css.color;
    const muted = css.getPropertyValue("--muted").trim() || "#a0a8ad";
    x.font = `500 12px ${MAP_FONT}`;
    rows.forEach((row, r) => {
      const y0 = r * rowH;
      const vals = this.series.map(row.pick);
      const hi = Math.max(1, ...vals);
      x.fillStyle = muted;
      x.textAlign = "left";
      x.fillText(row.name, 0, y0 + 12);
      x.fillStyle = ink;
      x.textAlign = "right";
      x.fillText(`${(vals[vals.length - 1] ?? 0).toFixed(1)} ${row.units}`, w, y0 + 12);
      x.strokeStyle = "rgba(235, 240, 244, 0.16)";
      x.lineWidth = 1;
      x.beginPath();
      x.moveTo(0, y0 + rowH - 5.5);
      x.lineTo(w, y0 + rowH - 5.5);
      x.stroke();
      if (vals.length < 2) return;
      x.strokeStyle = ink;
      x.lineWidth = 1.5;
      x.lineJoin = "round";
      x.beginPath();
      vals.forEach((v, i) => {
        const px = (i / (vals.length - 1)) * w;
        const py = y0 + rowH - 6 - (v / hi) * (rowH - 26);
        if (i === 0) x.moveTo(px, py);
        else x.lineTo(px, py);
      });
      x.stroke();
    });
  }

  private charts(s: ColumnProbe, south: boolean): void {
    const step = Math.max(1, Math.ceil(s.nz / 32));
    const levels: CreatorLevel[] = [];
    for (let k = 0; k < s.nz; k += step) levels.push(toLevel(s, k));
    if ((s.nz - 1) % step !== 0) levels.push(toLevel(s, s.nz - 1));
    const usable = levels.filter((l) => Number.isFinite(l.p) && l.p > 1);
    if (usable.length < 2) return;
    let diagnostics;
    try {
      diagnostics = calcDiagnostics(usable, south ? "S" : "N");
    } catch {
      return;
    }
    const css = readCreatorCss(this.root);
    drawSkewT(this.skew, usable, diagnostics, "SB", css, { markers: false });
    const maxKt = Math.max(20, ...usable.map((l) => l.s));
    const range = Math.max(40, Math.ceil(maxKt / 20) * 20);
    drawHodograph(this.hodo, usable, diagnostics, range, css, { markers: false });
  }
}

function toLevel(s: ColumnProbe, k: number): CreatorLevel {
  const o = k * 6;
  const lv = s.levels;
  const u = lv[o + 4] || 0;
  const v = lv[o + 5] || 0;
  const wind = spdDirFromUv(u, v);
  const T = lv[o + 2];
  // Probe winds are m/s; the sounding charts work in knots.
  return {
    z: lv[o],
    p: lv[o + 1],
    T,
    Td: Math.min(T, lv[o + 3]),
    d: wind.dir,
    s: wind.spd * KT,
    u: u * KT,
    v: v * KT,
  };
}
