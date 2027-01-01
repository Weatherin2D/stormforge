/**
 * The two switches that share out the resolution: "Multi resolution" (thin layers at the ground, thick ones aloft)
 * and "Clear air at lower resolution", each with settings and ready-made choices for slow and fast computers.
 */
import { DEFAULT_CLEAR_AIR, clampClearAir, type ClearAirPlan } from "../sim/clearAir";
import { Levels, type LayerPlan } from "../sim/levels";

interface Row {
  id: string;
  name: string;
  tip: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  /** Slider position from the value, and back. Left out: the same number. */
  toBar?: (v: number) => number;
  toValue?: (bar: number) => number;
  show?: (v: number) => string;
}

/** Small numbers and large ones on one slider: 100 positions to a factor of ten. */
const log = { toBar: (v: number) => Math.round(100 * Math.log10(v)), toValue: (b: number) => Number((10 ** (b / 100)).toPrecision(2)) };

type LayerKey = keyof LayerPlan;
const LAYER_ROWS: Record<LayerKey, Row> = {
  surfaceM: { id: "surface", name: "Surface layer", tip: "Thickness of the lowest layers. Thinner shows gusts, inflow and tornadoes near the ground in finer detail, but shortens the steps.", min: 10, max: 400, step: 5, unit: "m" },
  fineM: { id: "fine", name: "Finest up to", tip: "Height the layers stay that thin to, before they start to thicken", min: 0, max: 4000, step: 50, unit: "m" },
  shape: { id: "shape", name: "Gradient", tip: "Low: thickens soon and evenly. High: the middle stays fine and the top gets very coarse.", min: 0.5, max: 4, step: 0.1, unit: "", show: (v) => (v < 1.05 ? "early" : v < 2.05 ? "even" : v < 3.05 ? "late" : "very late") + ` (${v.toFixed(1)})` },
  maxM: { id: "max", name: "Thickest layer", tip: "No layer near the top gets thicker than this, as far as the number of layers allows", min: 300, max: 5000, step: 100, unit: "m" },
  rounds: { id: "rounds", name: "Pressure rounds", tip: "Passes of the pressure solver in each step. Fewer is faster, more keeps strong drafts truer.", min: 3, max: 16, step: 1, unit: "" },
};

type ClearKey = Exclude<keyof ClearAirPlan, "under">;
const CLEAR_ROWS: Record<ClearKey, Row> = {
  block: { id: "block", name: "Clear air taken as one", tip: "Cells of clear air worked out together, along each side", min: 2, max: 8, step: 1, unit: "", show: (v) => `${v} × ${v} cells` },
  marginM: { id: "margin", name: "Full detail around clouds", tip: "How far out from a cloud every cell is still worked out by itself", min: 0, max: 20000, step: 500, unit: "km", show: (v) => (v / 1000).toFixed(1) },
  depthM: { id: "depth", name: "Full detail above and below", tip: "The same, up and down", min: 0, max: 3000, step: 100, unit: "m" },
  topM: { id: "top", name: "Low detail above", tip: "Over this height even clouds get the lower resolution. All the way right: nowhere.", min: 4000, max: 24500, step: 500, unit: "", toBar: (v) => (v > 0 ? v : 24500), toValue: (b) => (b > 24000 ? 0 : b), show: (v) => (v > 0 ? `${(v / 1000).toFixed(1)} km` : "off") },
  cloud: { id: "cloud", name: "Counts as cloud from", tip: "Cloud water, rain or ice in a kilogram of air. Lower also keeps thin veils in full detail.", min: -400, max: 0, step: 10, unit: "g/kg", ...log, show: (v) => String(v) },
  lift: { id: "lift", name: "Counts as a draft from", tip: "Air rising or sinking faster than this gets full detail, cloud or not", min: 0.2, max: 10, step: 0.1, unit: "m/s", show: (v) => v.toFixed(1) },
  heat: { id: "heat", name: "Counts as a front from", tip: "A difference in temperature inside one block. Lower follows gust fronts and dry lines more closely.", min: 0.1, max: 5, step: 0.1, unit: "K", show: (v) => v.toFixed(1) },
  settleS: { id: "settle", name: "Old detail fades in", tip: "How soon fine swirls left behind in clear air are smoothed away", min: 10, max: 600, step: 10, unit: "s" },
  every: { id: "every", name: "Look for clouds every", tip: "Steps between two looks at where the clouds are", min: 1, max: 20, step: 1, unit: "steps" },
};

type Level = "low" | "balanced" | "high" | "extreme";
const LEVELS: [Level, string, string][] = [
  ["low", "Low end", "For laptops and older computers"],
  ["balanced", "Balanced", "For most computers"],
  ["high", "High end", "For a fast graphics card"],
  ["extreme", "Extreme", "For the fastest graphics cards. Expect it to run slowly elsewhere."],
];

/** `nz` is the number of layers that goes with the choice. */
export const LAYER_PRESETS: Record<Level, LayerPlan & { nz: number }> = {
  low: { nz: 28, surfaceM: 150, fineM: 300, shape: 1.2, maxM: 1500, rounds: 5 },
  balanced: { nz: 40, surfaceM: 80, fineM: 500, shape: 1.5, maxM: 1500, rounds: 8 },
  high: { nz: 64, surfaceM: 40, fineM: 600, shape: 1.6, maxM: 1000, rounds: 8 },
  extreme: { nz: 96, surfaceM: 20, fineM: 600, shape: 1.8, maxM: 800, rounds: 10 },
};
export const CLEAR_PRESETS: Record<Level, ClearAirPlan> = {
  low: { ...DEFAULT_CLEAR_AIR, block: 6, marginM: 2000, depthM: 300, cloud: 0.03, lift: 2.5, heat: 1.5, settleS: 40, every: 8 },
  balanced: DEFAULT_CLEAR_AIR,
  high: { ...DEFAULT_CLEAR_AIR, block: 3, marginM: 5000, depthM: 1000, cloud: 0.003, lift: 0.8, heat: 0.5, settleS: 120, every: 3 },
  extreme: { ...DEFAULT_CLEAR_AIR, block: 2, marginM: 8000, depthM: 1500, cloud: 0.001, lift: 0.5, heat: 0.3, settleS: 300, every: 2 },
};

const row = (part: string, r: Row) => `
  <label class="slide" title="${r.tip}">
    <span class="slide__name">${r.name}</span>
    <span class="slide__val"><span id="sf-${part}-${r.id}-val"></span> ${r.unit}</span>
    <input id="sf-${part}-${r.id}" type="range" min="${r.min}" max="${r.max}" step="${r.step}" />
  </label>`;
const choices = (part: string, label: string) => `
  <div class="seg seg--fill" id="sf-${part}-presets" role="group" aria-label="${label}">
    ${LEVELS.map(([id, name, tip]) => `<button type="button" data-level="${id}" title="${tip}">${name}</button>`).join("")}
  </div>`;

export const detailControlsHtml = `
  <section class="setup-group" id="sf-detail">
    <h2>Resolution</h2>
    <label class="check-inline" title="Very thin layers at the ground that thicken with height, so the detail goes where storms do their damage">
      <input id="sf-multires" type="checkbox" />
      Multi resolution
    </label>
    <p class="hint">Extremely fine at the surface, coarser and coarser towards the top.</p>
    <div class="detail-more" id="sf-layer-more" hidden>
      ${choices("layer", "Multi resolution for")}
      <div class="layer-view">
        <canvas id="sf-layer-view" width="88" height="280" aria-hidden="true"></canvas>
        <p class="hint" id="sf-layer-hint"></p>
      </div>
      <label class="slide" title="Layers from the ground to the top. The same number as Z under Area.">
        <span class="slide__name">Layers</span>
        <span class="slide__val"><span id="sf-layer-nz-val"></span></span>
        <input id="sf-layer-nz" type="range" min="16" max="96" step="4" />
      </label>
      ${Object.values(LAYER_ROWS).map((r) => row("layer", r)).join("")}
    </div>
    <label class="check-inline" title="Works out the wind in clear air on larger blocks of cells, which saves time. Clouds, drafts and fronts keep every cell.">
      <input id="sf-clearair" type="checkbox" />
      Clear air at lower resolution
    </label>
    <p class="hint">Full detail in and around the clouds only. Faster, most of all on large maps with few storms.</p>
    <div class="detail-more" id="sf-clear-more" hidden>
      ${choices("clear", "Clear air resolution for")}
      <p class="hint" id="sf-clear-hint"></p>
      ${Object.values(CLEAR_ROWS).map((r) => row("clear", r)).join("")}
      <label class="check-inline" title="Gusts, inflow and tornadoes form in the clear air under a storm">
        <input id="sf-clear-under" type="checkbox" checked />
        Keep full detail under clouds
      </label>
    </div>
  </section>`;

export interface DetailValues {
  layers: LayerPlan | null;
  clearAir: ClearAirPlan | null;
}

export class DetailControls {
  private layers: LayerPlan;
  private clear: ClearAirPlan = { ...CLEAR_PRESETS.balanced };

  /** `nz` is the box for the number of layers under Area. */
  constructor(private readonly root: HTMLElement, private readonly nz: HTMLInputElement, private readonly changed: () => void) {
    const { nz: _count, ...plan } = LAYER_PRESETS.balanced;
    this.layers = plan;
    for (const [part, rows, plan] of [["layer", LAYER_ROWS, () => this.layers], ["clear", CLEAR_ROWS, () => this.clear]] as const) {
      for (const [key, r] of Object.entries(rows) as [string, Row][]) {
        const bar = this.input(`sf-${part}-${r.id}`);
        bar.addEventListener("input", () => {
          const v = Number(bar.value);
          (plan() as unknown as Record<string, number>)[key] = r.toValue ? r.toValue(v) : v;
          this.changed();
        });
      }
      this.root.querySelector(`#sf-${part}-presets`)!.addEventListener("click", (e) => {
        const level = (e.target as HTMLElement).closest<HTMLElement>("[data-level]")?.dataset.level as Level | undefined;
        if (level) this.choose(part, level);
      });
    }
    const bar = this.input("sf-layer-nz");
    bar.addEventListener("input", () => {
      this.nz.value = bar.value;
      this.changed();
    });
    this.input("sf-clear-under").addEventListener("change", (e) => {
      this.clear.under = (e.target as HTMLInputElement).checked;
      this.changed();
    });
    for (const id of ["sf-multires", "sf-clearair"]) this.input(id).addEventListener("change", () => this.changed());
  }

  private input(id: string): HTMLInputElement {
    return this.root.querySelector(`#${id}`) as HTMLInputElement;
  }

  private choose(part: "layer" | "clear", level: Level): void {
    if (part === "layer") {
      const { nz, ...plan } = LAYER_PRESETS[level];
      this.layers = plan;
      this.nz.value = String(nz);
    } else {
      this.clear = { ...CLEAR_PRESETS[level] };
    }
    this.changed();
  }

  read(): DetailValues {
    return {
      layers: this.input("sf-multires").checked ? { ...this.layers } : null,
      clearAir: this.input("sf-clearair").checked ? { ...this.clear } : null,
    };
  }

  /** From a save. Older ones have neither. */
  write(v: { layers?: LayerPlan | null; clearAir?: ClearAirPlan | null }): void {
    this.input("sf-multires").checked = !!v.layers;
    this.input("sf-clearair").checked = !!v.clearAir;
    if (v.layers) this.layers = { ...this.layers, ...v.layers };
    if (v.clearAir) this.clear = clampClearAir(v.clearAir);
  }

  /** Show the settings as they are. `lv` are the layers of the run, `cellM` the width of a cell. */
  sync(lv: Levels, cellM: number, hydrostatic: boolean, painted: boolean): void {
    const multi = this.input("sf-multires").checked;
    const clear = this.input("sf-clearair").checked;
    (this.root.querySelector("#sf-layer-more") as HTMLElement).hidden = !multi;
    (this.root.querySelector("#sf-clear-more") as HTMLElement).hidden = !clear;
    this.input("sf-layer-nz").value = this.nz.value;
    this.text("sf-layer-nz-val", this.nz.value);
    for (const [part, rows, plan] of [["layer", LAYER_ROWS, this.layers], ["clear", CLEAR_ROWS, this.clear]] as const) {
      for (const [key, r] of Object.entries(rows) as [string, Row][]) {
        const v = (plan as unknown as Record<string, number>)[key];
        this.input(`sf-${part}-${r.id}`).value = String(r.toBar ? r.toBar(v) : v);
        this.text(`sf-${part}-${r.id}-val`, r.show ? r.show(v) : String(v));
      }
    }
    this.input("sf-clear-under").checked = this.clear.under;
    this.mark("layer", ([id]) => {
      const { nz, ...plan } = LAYER_PRESETS[id];
      return nz === Number(this.nz.value) && same(plan, this.layers);
    });
    this.mark("clear", ([id]) => same(CLEAR_PRESETS[id], this.clear));
    if (multi) this.showLayers(lv, painted);
    if (clear) {
      const km = (this.clear.block * cellM) / 1000;
      this.text("sf-clear-hint", hydrostatic
        ? "Has no effect with hydrostatic balance."
        : `Wind in clear air is worked out every ${km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`}, in and around clouds every ${cellM < 1000 ? `${Math.round(cellM)} m` : `${(cellM / 1000).toFixed(1)} km`}. Heat and moisture keep every cell.`);
    }
  }

  private text(id: string, text: string): void {
    this.root.querySelector(`#${id}`)!.textContent = text;
  }

  private mark(part: string, on: (level: [Level, string, string]) => boolean): void {
    for (const level of LEVELS) {
      const btn = this.root.querySelector(`#sf-${part}-presets [data-level="${level[0]}"]`)!;
      const active = on(level);
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  private showLayers(lv: Levels, painted: boolean): void {
    const canvas = this.root.querySelector("#sf-layer-view") as HTMLCanvasElement;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const { width: w, height: h } = canvas;
      const line = getComputedStyle(canvas).color;
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const z of lv.zf) {
        const y = Math.min(h - 0.5, Math.max(0.5, Math.round(h * (1 - z / lv.zTop)) + 0.5));
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
      }
      ctx.stroke();
    }
    if (lv.even) {
      this.text("sf-layer-hint", `With ${lv.nz} layers the surface cannot get finer than this: all are ${Math.round(lv.dz)} m thick. Add layers, or make the surface layer thinner.`);
      return;
    }
    const low = Math.floor(lv.faceOf(1000));
    this.text("sf-layer-hint",
      `The lowest layer is ${Math.round(lv.h[0])} m thick and the top one ${Math.round(lv.h[lv.nz - 1])} m. ` +
      `${low} of the ${lv.nz} layers are in the lowest kilometre, instead of ${Math.max(1, Math.floor(1000 / lv.dz))} when all are equal.` +
      (painted ? " On your painted land the fine layers reach up over the highest ground." : ""));
  }
}

function same(a: object, b: object): boolean {
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return Object.keys(x).every((k) => x[k] === y[k]);
}
