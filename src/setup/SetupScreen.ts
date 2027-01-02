import { DAY_LENGTHS, DEFAULT_DAY_LENGTH, dayLengthIndex } from "../sim/SurfaceRadiation";
import { drawBubble, drawMapBase, spotAt, spotText } from "../render/spotMap";
import { BUBBLE_RADIUS_FRAC, bubbleGeometry, type MapSpot } from "../sim/InitFromSounding";
import {
  Grid3D,
  gridFromExtentAndResolution,
  perfWarning,
  volumeDisplaySize,
} from "../sim/Grid3D";
import {
  BATCH_MEMORY_CAP_BYTES,
  estimateBatchBytes,
  estimateFrameCount,
} from "../sim/FrameStore";
import { BATCH_FIXED_DT } from "../sim/BatchRunner";
import { stableOuterDt } from "../sim/FluidSolver";
import { SoundingLevel } from "../sim/thermo";
import { SoundingCreator } from "../skewt/creator";
import { SynopticEditor } from "./SynopticEditor";
import { DetailControls, detailControlsHtml } from "./DetailControls";
import { TerrainEditor } from "./TerrainEditor";
import type { ClearAirPlan } from "../sim/clearAir";
import { singleCellFits } from "../sim/singleCell";
import { planOverLand, type LayerPlan } from "../sim/levels";
import { SynopticSetup } from "../sim/synoptic";
import { readWorld, type SavedWorld, type SynopticModel } from "../synoptic/SynopticModel";
import { SynopticPanel } from "../synoptic/SynopticPanel";
import type { NestRect } from "../sim/surface";
import type { RoadSpec, TownSpec } from "../town/specs";
import {
  defaultBoundarySoundings,
  isDomainEdge,
  type BoundarySoundingSetup,
  type DomainEdge,
} from "../sim/boundarySoundings";
import {
  bindSoundingFeed,
  defaultSoundingFeed,
  soundingFeedMarkup,
} from "./SoundingFeedControls";
import {
  downloadSave,
  parseSave,
  saveFromSetup,
} from "../sim/SaveFile";

export type RunMode = "live" | "batch";
export type SimScale = "storm" | "sandbox" | "mesoscale" | "continental" | "custom";

/** Preset physical domain sizes (km). Those with cells set the resolution as well. */
const SCALE_PRESETS: Record<
  Exclude<SimScale, "custom">,
  { extentKm: number; hydrostatic: boolean; cells?: { n: number; nz: number } }
> = {
  // Fine enough for the grid to hold a rotating updraft and the lowered cloud under it.
  storm: { extentKm: 48, hydrostatic: false, cells: { n: 96, nz: 56 } },
  sandbox: { extentKm: 64, hydrostatic: false, cells: { n: 64, nz: 40 } },
  mesoscale: { extentKm: 200, hydrostatic: false },
  continental: { extentKm: 10000, hydrostatic: true },
};

/** Log-mapped extent slider: 0…1000 → 16…20000 km (fine control near sandbox sizes). */
const EXTENT_KM_MIN = 16;
const EXTENT_KM_MAX = 20000;
const EXTENT_SLIDER_MAX = 1000;
const EXTENT_LOG_SPAN = Math.log(EXTENT_KM_MAX / EXTENT_KM_MIN);

function extentKmFromSlider(t: number): number {
  const u = Math.min(EXTENT_SLIDER_MAX, Math.max(0, t)) / EXTENT_SLIDER_MAX;
  const km = EXTENT_KM_MIN * Math.exp(EXTENT_LOG_SPAN * u);
  if (km >= 1000) return Math.round(km / 50) * 50;
  if (km >= 200) return Math.round(km / 10) * 10;
  return Math.round(km);
}

function sliderFromExtentKm(km: number): number {
  const clipped = Math.min(EXTENT_KM_MAX, Math.max(EXTENT_KM_MIN, km));
  return Math.round(
    (Math.log(clipped / EXTENT_KM_MIN) / EXTENT_LOG_SPAN) * EXTENT_SLIDER_MAX,
  );
}

export interface SetupValues {
  name: string;
  nx: number;
  ny: number;
  nz: number;
  zTop: number;
  bubbleStrength: number;
  /** Width of the first bubble, 1 being the usual one. Absent on older saves: 1. */
  bubbleWidth?: number;
  /** Where the first bubble goes. Absent on older saves: the middle. */
  bubbleAt?: MapSpot;
  /** Degrees north positive. */
  latitudeDeg: number;
  /** Calendar month 1–12. */
  month: number;
  /** Local solar start hour 0–24. */
  startHour: number;
  /** Storm hours a full day takes. Absent on older saves: the default. */
  dayLengthH?: number;
  runMode: RunMode;
  /** Batch: total sim seconds to integrate. */
  durationSec: number;
  /** Batch: save a frame every N sim seconds. */
  outputIntervalSec: number;
  /** Initial sounding for the run (live or batch). */
  sounding: SoundingLevel[];
  /** Edges the live sounding editor will update. All edges start on `sounding`. */
  edgeTargets?: DomainEdge[];
  /** Edges follow the drawn fronts, highs and lows. */
  synopticModelFeed?: boolean;
  /** Per-edge inflow soundings. Absent on older saves. */
  boundaries?: BoundarySoundingSetup;
  /** Fronts, highs, and lows drawn on the setup map. */
  synoptic: SynopticSetup;
  /** The synoptic model around the run. Absent on older saves. */
  world?: SavedWorld;
  /** Preset domain scale label (sandbox / mesoscale / continental / custom). */
  scale?: SimScale;
  /** Physical extent X (km) — source of truth for horizontal scale. */
  extentXKm?: number;
  /** Physical extent Y (km). */
  extentYKm?: number;
  /** Derived cell size X (km) = extentX / nx (kept for compatibility). */
  dxKm?: number;
  /** Derived cell size Y (km) = extentY / ny. */
  dyKm?: number;
  /** Use hydrostatic balance (recommended when Δx > ~5 km). */
  hydrostatic?: boolean;
  /** Air and storms leaving one side come back in through the opposite side. */
  wrapEdges?: boolean;
  /** The map moves over the ground with the storms. */
  followStorm?: boolean;
  /** Single-cell mode: one storm at a time (singleCell.ts). */
  singleCell?: boolean;
  /** Clearing of middle and high cloud, 0 to 1 (clearing.ts). Set while a run goes on. */
  clearing?: number;
  /** Multi resolution: thin layers at the ground, thick ones aloft. Absent or null: all the same. */
  layers?: LayerPlan | null;
  /** Lower resolution in clear air. Absent or null: the same everywhere. */
  clearAir?: ClearAirPlan | null;
  /** Painted height, metres, 128×128. Absent on older saves. */
  terrain?: number[];
  /** Painted sea mask, 0–1, 128×128. */
  water?: number[];
  /** 0 land, 1 lake, 2 ocean. Absent on older saves. */
  kind?: number[];
  /** Painted water temperature, °C, one value per editor cell. */
  waterTemp?: number[];
  /** Soil moisture, 0–1, land only. */
  soil?: number[];
  /** Vegetation, 0 bare to 1 forest, land only. */
  veg?: number[];
  /** Fallback water temperature (°C) when a save has no per-cell field. */
  sstC?: number;
  /** One refinement rectangle in normalized parent coordinates. */
  nest?: NestRect | null;
  /** Towns and roads on the map. Absent on older saves. */
  towns?: TownSpec[];
  roads?: RoadSpec[];
}

/** The grid a run with these values gets. */
export function runGrid(v: SetupValues): Grid3D {
  let highest = 0;
  for (const h of v.terrain ?? []) highest = Math.max(highest, h);
  return gridFromExtentAndResolution(
    v.nx,
    v.ny,
    v.nz,
    v.zTop,
    (v.extentXKm ?? 64) * 1000,
    (v.extentYKm ?? 64) * 1000,
    v.wrapEdges === true,
    planOverLand(v.layers, highest),
    v.clearAir ?? null,
  );
}

function fmtHour(h: number): string {
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

export class SetupScreen {
  readonly root: HTMLElement;
  private warnEl: HTMLElement;
  private onStart: (values: SetupValues) => void;
  private creator: SoundingCreator;
  private sounding: SoundingLevel[];
  /** Where the first bubble goes; the middle when not chosen. */
  private bubbleAt: MapSpot | undefined;
  private spotFrame = 0;
  private soundingFeed: ReturnType<typeof bindSoundingFeed> | null = null;
  private fronts: SynopticEditor;
  private terrain: TerrainEditor;
  private detail: DetailControls;
  private world: SynopticPanel;
  /** The sounding is being set by the app, not drawn by the user. */
  private settingLevels = false;
  private airAsk = 0;

  constructor(onStart: (values: SetupValues) => void, private readonly model: SynopticModel) {
    this.onStart = onStart;
    this.root = document.createElement("div");
    this.root.id = "setup-screen";
    this.root.className = "screen active";
    this.root.innerHTML = `
      <header class="setup-bar">
        <span class="wordmark">Stormforge</span>
        <label class="setup-bar__name">
          <span class="sr-only">Run name</span>
          <input id="sf-name" type="text" value="Stormforge Run" maxlength="64" title="Run name" />
        </label>
        <nav class="seg setup-tabs" role="tablist" aria-label="Setup sections">
          <button type="button" role="tab" id="sf-tab-sounding" data-tab="sf-sec-sounding" aria-controls="sf-sec-sounding">Sounding</button>
          <button type="button" role="tab" id="sf-tab-fronts" data-tab="sf-sec-fronts" aria-controls="sf-sec-fronts">Fronts</button>
          <button type="button" role="tab" id="sf-tab-world" data-tab="sf-sec-world" aria-controls="sf-sec-world">Synoptic model</button>
          <button type="button" role="tab" id="sf-tab-land" data-tab="sf-sec-land" aria-controls="sf-sec-land">Land and water</button>
        </nav>
        <div class="setup-bar__actions">
          <button type="button" id="sf-save" title="Save sounding, fronts, land maps, and settings to a .sfz file">Save</button>
          <label class="file-btn" title="Open a .sfz save (weather, terrain, and settings)">
            Open
            <input id="sf-load" type="file" accept=".sfz,.json" hidden />
          </label>
          <button type="button" class="primary" id="sf-start">Start simulation</button>
        </div>
      </header>

      <div class="setup-body">
        <aside class="setup-side" aria-label="Run settings">
          <p class="hint" id="sf-save-msg" hidden></p>
          <div id="sf-perf-warn" class="perf-warn"></div>

          <section class="setup-group">
            <h2>Area</h2>
            <div class="seg seg--fill" id="sf-scale-buttons" role="group" aria-label="Area size">
              <button type="button" data-scale="storm" title="One storm in detail, 48 km across on 500 m cells: wall clouds and sculpted updrafts. Runs slower. With a fast graphics card, set 144 cells below for even more.">48 km fine</button>
              <button type="button" data-scale="sandbox" title="One storm, 64 km across on 1 km cells. Fast.">64 km</button>
              <button type="button" data-scale="mesoscale" title="A line or cluster of storms, 200 km across">200 km</button>
              <button type="button" data-scale="continental" title="Highs, lows, and fronts, 10,000 km across">10,000 km</button>
              <button type="button" data-scale="custom" title="Set your own size below">Custom</button>
            </div>
            <select id="sf-scale" hidden aria-hidden="true" tabindex="-1">
              <option value="storm">Storm in detail (48 km)</option>
              <option value="sandbox" selected>Sandbox (64 km)</option>
              <option value="mesoscale">Mesoscale (200 km)</option>
              <option value="continental">Continental (10,000 km)</option>
              <option value="custom">Custom</option>
            </select>
                <label class="slide">
                  <span class="slide__name">East to west</span>
                  <span class="slide__val"><span id="sf-extentx-val">64</span> km</span>
                  <input id="sf-extentx" type="range" min="0" max="1000" step="1" value="194" />
                </label>
                <label class="slide">
                  <span class="slide__name">South to north</span>
                  <span class="slide__val"><span id="sf-extenty-val">64</span> km</span>
                  <input id="sf-extenty" type="range" min="0" max="1000" step="1" value="194" />
                </label>
            <label class="check-inline">
              <input id="sf-lock-square" type="checkbox" checked />
              Keep it square
            </label>
                <label class="slide">
                  <span class="slide__name">Height</span>
                  <span class="slide__val"><span id="sf-ztop-val">12000</span> m</span>
                  <input id="sf-ztop" type="range" min="5000" max="24000" step="500" value="12000" />
                </label>
            <div class="cells-row">
              <span class="slide__name">Cells</span>
              <label><span>X</span><input id="sf-nx" type="number" min="16" max="512" step="8" value="64" /></label>
              <label><span>Y</span><input id="sf-ny" type="number" min="16" max="512" step="8" value="64" /></label>
              <label><span>Z</span><input id="sf-nz" type="number" min="16" max="96" step="4" value="40" /></label>
            </div>
            <p class="hint" id="sf-domain-hint"></p>
            <label class="check-inline" title="Recommended when cells are wider than 5 km">
              <input id="sf-hydrostatic" type="checkbox" />
              Hydrostatic balance, for cells over 5 km
            </label>
            <label class="check-inline" title="A storm that leaves to the north comes back in from the south">
              <input id="sf-wrap-edges" type="checkbox" />
              Wrap edges
            </label>
            <label class="check-inline" title="The map travels over the ground with the storms, so they stay near the middle">
              <input id="sf-follow-storm" type="checkbox" />
              Move with the storm
            </label>
            <label class="check-inline" title="Only one storm can exist at a time. Other clouds stay small until it has died or left the map.">
              <input id="sf-single-cell" type="checkbox" />
              Single cell: one storm at a time
            </label>
            <p class="hint" id="sf-single-hint" hidden>Single cell needs grid cells of 4 km or less and no hydrostatic balance.</p>
            <p class="hint" id="sf-land-hint" hidden></p>
            <p class="hint" id="sf-wrap-hint" hidden>With wrapped edges, fronts, highs and lows are left out and no outside air comes in.</p>
          </section>

          ${detailControlsHtml}

          <section class="setup-group">
            <h2>First storm</h2>
                <label class="slide" title="A pocket of warm air that starts the first storm">
                  <span class="slide__name">Warm bubble</span>
                  <span class="slide__val"><span id="sf-bubble-val">3.0</span> K</span>
                  <input id="sf-bubble" type="range" min="0" max="8" step="0.25" value="3" />
                </label>
                <label class="slide" title="Strong wind shear tears a narrow bubble apart. Presets with such winds set a wider one.">
                  <span class="slide__name">Bubble width</span>
                  <span class="slide__val"><span id="sf-bubble-width-val">1.0</span> ×</span>
                  <input id="sf-bubble-width" type="range" min="0.5" max="4" step="0.1" value="1" />
                </label>
                <div class="bubble-spot" id="sf-bubble-spot">
                  <canvas id="sf-bubble-map" width="264" height="264" aria-label="Map for choosing where the first storm starts"></canvas>
                  <div class="bubble-spot__side">
                    <span class="hint">Click the map to choose where it starts.</span>
                    <span id="sf-bubble-where">Middle of the map</span>
                    <button type="button" id="sf-bubble-middle">Move to middle</button>
                  </div>
                </div>
          </section>

          <section class="setup-group">
            <h2>Sun and season</h2>
                <label class="slide" title="Negative is south of the equator">
                  <span class="slide__name">Latitude</span>
                  <span class="slide__val"><span id="sf-lat-val">-34</span>°</span>
                  <input id="sf-lat" type="range" min="-60" max="60" step="1" value="-34" />
                </label>
                <label class="slide">
                  <span class="slide__name">Month</span>
                  <span class="slide__val"><span id="sf-month-val">Nov</span></span>
                  <input id="sf-month" type="range" min="1" max="12" step="1" value="11" />
                </label>
                <label class="slide">
                  <span class="slide__name">Start time</span>
                  <span class="slide__val"><span id="sf-hour-val">15:00</span> local</span>
                  <input id="sf-hour" type="range" min="0" max="23.75" step="0.25" value="15" />
                </label>
                <label class="slide" title="Storm time a full day and night takes. 24 h is a true day; shorter days give the sun less time to heat the ground.">
                  <span class="slide__name">Day length</span>
                  <span class="slide__val"><span id="sf-day-val">${DEFAULT_DAY_LENGTH}</span> h</span>
                  <input id="sf-day" type="range" min="0" max="${DAY_LENGTHS.length - 1}" step="1" value="${dayLengthIndex(DEFAULT_DAY_LENGTH)}" />
                </label>
          </section>

          <section class="setup-group">
            <h2>How to run</h2>
            <fieldset class="seg seg--fill run-mode">
              <legend class="sr-only">Mode</legend>
              <label><input type="radio" name="sf-runmode" value="live" checked /><span>Live</span></label>
              <label><input type="radio" name="sf-runmode" value="batch" /><span>Record, then review</span></label>
            </fieldset>
            <p class="hint" id="sf-start-hint"></p>
            <div id="sf-batch-fields" class="batch-fields hidden">
              <div class="field-row">
                <label>
                  Length (s)
                  <input id="sf-duration" type="number" min="30" max="7200" step="30" value="300" />
                </label>
                <label>
                  Save every (s)
                  <input id="sf-outint" type="number" min="1" max="120" step="1" value="5" />
                </label>
                <label>
                  Step (s)
                  <input id="sf-batchdt" type="number" min="0.5" max="600" step="0.5" value="${BATCH_FIXED_DT}" disabled />
                </label>
              </div>
              <p class="hint" id="sf-batch-hint">~120 frames · ~75 MB</p>
            </div>
          </section>
        </aside>

        <main class="setup-work">
          <section id="sf-sec-sounding" role="tabpanel" aria-labelledby="sf-tab-sounding">
            <p class="hint" id="sf-air-hint" hidden></p>
            <div id="sf-creator-host"></div>
            ${soundingFeedMarkup("sf")}
          </section>
          <section id="sf-sec-fronts" class="fronts-embedded-host" role="tabpanel" aria-labelledby="sf-tab-fronts">
            <p class="hint" id="sf-fronts-hint" hidden>The synoptic model is on, so the run leaves out what is drawn here.</p>
          </section>
          <section id="sf-sec-world" role="tabpanel" aria-labelledby="sf-tab-world">
            <label class="check-inline" id="sf-air-row" hidden title="Drawing on the sounding turns this off">
              <input id="sf-world-air" type="checkbox" checked />
              Start with the air at my area as the sounding
            </label>
          </section>
          <section id="sf-sec-land" class="terrain-host" role="tabpanel" aria-labelledby="sf-tab-land"></section>
        </main>
      </div>
    `;

    this.warnEl = this.root.querySelector("#sf-perf-warn") as HTMLElement;
    this.fronts = new SynopticEditor({ embedded: true });
    this.terrain = new TerrainEditor();
    this.root.querySelector("#sf-sec-fronts")!.append(this.fronts.root);
    this.root.querySelector("#sf-sec-land")!.append(this.terrain.root);
    this.world = new SynopticPanel({
      model,
      live: false,
      onToggle: () => this.updateWarn(),
      onPlace: ({ lat }) => this.writeLatitude(Math.round(lat)),
      onHour: (hour) => this.writeHour(hour),
      onAir: () => void this.loadAir(),
    });
    this.root.querySelector("#sf-sec-world")!.prepend(this.world.root);
    this.checkbox("#sf-world-air").addEventListener("change", () => {
      this.updateWarn();
      void this.loadAir();
    });
    this.root.querySelector(".setup-tabs")!.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button[data-tab]") as HTMLButtonElement | null;
      if (btn?.dataset.tab) this.showTab(btn.dataset.tab);
    });
    this.showTab("sf-sec-sounding");
    const scaleSelect = this.root.querySelector("#sf-scale") as HTMLSelectElement;
    this.root.querySelector("#sf-scale-buttons")!.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button[data-scale]") as HTMLButtonElement | null;
      if (!btn?.dataset.scale) return;
      scaleSelect.value = btn.dataset.scale;
      scaleSelect.dispatchEvent(new Event("input"));
    });
    this.fronts.latitude = () => Number((this.root.querySelector("#sf-lat") as HTMLInputElement).value);
    this.fronts.onMarine = (on) => {
      if (on) this.terrain.paintSoutheast();
      else this.terrain.clearOcean();
    };
    this.terrain.onMarine = (on) => this.fronts.setMarine(on);
    this.terrain.onPainted = () => this.updateWarn();

    this.creator = new SoundingCreator();
    this.creator.setHemisphere(
      Number((this.root.querySelector("#sf-lat") as HTMLInputElement).value) < 0 ? "S" : "N",
    );
    this.sounding = this.creator.getLevels();
    this.creator.onPreset = (width) => {
      this.writeBubbleWidth(width);
      this.updateWarn();
    };
    this.creator.onChange = (levels) => {
      this.sounding = levels;
      if (this.settingLevels || !this.world.on || !this.checkbox("#sf-world-air").checked) return;
      this.checkbox("#sf-world-air").checked = false;
      this.updateWarn();
    };
    this.root.querySelector("#sf-creator-host")!.appendChild(this.creator.root);
    this.soundingFeed = bindSoundingFeed(this.root, "sf", (state) => {
      this.soundingFeed?.setStatus(
        state.synopticModel
          ? "After start, the edges follow the drawn fronts, highs and lows. This profile is the background."
          : "The run starts with this sounding on every edge. Edge choices apply after start.",
      );
    });
    this.soundingFeed.setStatus(
      "The run starts with this sounding on every edge. Edge choices apply after start.",
    );
    this.fronts.resize();
    this.terrain.resize();
    this.terrain.setTerrainCeiling(12000);

    const monthNames = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];

    const bind = () => this.updateWarn();
    for (const id of [
      "sf-nx", "sf-ny", "sf-nz", "sf-ztop", "sf-bubble", "sf-bubble-width",
      "sf-lat", "sf-month", "sf-hour", "sf-day", "sf-duration", "sf-outint",
      "sf-scale", "sf-extentx", "sf-extenty",
    ]) {
      this.root.querySelector("#" + id)?.addEventListener("input", () => {
        if (id === "sf-ztop") {
          const v = (this.root.querySelector("#sf-ztop") as HTMLInputElement).value;
          (this.root.querySelector("#sf-ztop-val") as HTMLElement).textContent = v;
          this.setSounding(() => this.creator.setZTop(Number(v)));
          void this.loadAir();
          this.terrain.setTerrainCeiling(Number(v));
        }
        if (id === "sf-bubble") {
          const v = Number(
            (this.root.querySelector("#sf-bubble") as HTMLInputElement).value,
          );
          (this.root.querySelector("#sf-bubble-val") as HTMLElement).textContent =
            v.toFixed(1);
        }
        if (id === "sf-bubble-width") {
          this.writeBubbleWidth(Number(this.checkbox("#sf-bubble-width").value));
        }
        if (id === "sf-lat") {
          const v = Number((this.root.querySelector("#sf-lat") as HTMLInputElement).value);
          this.world.setLatitude(v);
          // The model has no weather close to the equator or the pole.
          this.writeLatitude(this.world.on ? Math.round(this.world.place.lat) : v);
        }
        if (id === "sf-month") {
          const v = Number(
            (this.root.querySelector("#sf-month") as HTMLInputElement).value,
          );
          (this.root.querySelector("#sf-month-val") as HTMLElement).textContent =
            monthNames[v - 1] ?? String(v);
        }
        if (id === "sf-hour") {
          const v = Number(
            (this.root.querySelector("#sf-hour") as HTMLInputElement).value,
          );
          (this.root.querySelector("#sf-hour-val") as HTMLElement).textContent =
            fmtHour(v);
        }
        if (id === "sf-day") {
          (this.root.querySelector("#sf-day-val") as HTMLElement).textContent = String(
            DAY_LENGTHS[Number((this.root.querySelector("#sf-day") as HTMLInputElement).value)],
          );
        }
        if (id === "sf-scale") this.syncScaleUi();
        if (id === "sf-extentx" || id === "sf-extenty") {
          const lock = (
            this.root.querySelector("#sf-lock-square") as HTMLInputElement
          ).checked;
          if (lock) {
            const src = this.root.querySelector(
              "#" + id,
            ) as HTMLInputElement;
            const other = this.root.querySelector(
              id === "sf-extentx" ? "#sf-extenty" : "#sf-extentx",
            ) as HTMLInputElement;
            other.value = src.value;
          }
          this.syncExtentLabels();
          this.markScaleCustom();
          this.suggestHydrostatic();
        }
        bind();
      });
    }

    const spotMap = this.root.querySelector("#sf-bubble-map") as HTMLCanvasElement;
    spotMap.addEventListener("click", (e) => {
      this.bubbleAt = spotAt(spotMap, e) ?? this.bubbleAt;
      this.drawBubbleSpot();
    });
    this.root.querySelector("#sf-bubble-middle")!.addEventListener("click", () => {
      this.bubbleAt = undefined;
      this.drawBubbleSpot();
    });

    this.root.querySelector("#sf-lock-square")?.addEventListener("change", () => {
      const lock = (
        this.root.querySelector("#sf-lock-square") as HTMLInputElement
      ).checked;
      if (lock) {
        const x = (this.root.querySelector("#sf-extentx") as HTMLInputElement)
          .value;
        (this.root.querySelector("#sf-extenty") as HTMLInputElement).value = x;
        this.syncExtentLabels();
        bind();
      }
    });

    this.root.querySelector("#sf-hydrostatic")?.addEventListener("change", () => {
      (
        this.root.querySelector("#sf-hydrostatic") as HTMLInputElement
      ).dataset.userTouched = "1";
      bind();
    });
    this.checkbox("#sf-wrap-edges").addEventListener("change", bind);
    this.detail = new DetailControls(this.root, this.checkbox("#sf-nz"), bind);

    for (const radio of this.root.querySelectorAll('input[name="sf-runmode"]')) {
      radio.addEventListener("change", () => this.syncRunModeUi());
    }

    this.root.querySelector("#sf-start")?.addEventListener("click", () => {
      const values = this.readValues();
      const grid = runGrid(values);
      const stateBytes = grid.estimateBytes();
      const maxStateBytes = 2 * 1024 * 1024 * 1024;
      if (stateBytes > maxStateBytes) {
        this.warnEl.textContent =
          `Estimated state ~${(stateBytes / (1024 * 1024 * 1024)).toFixed(1)} GB exceeds the 2 GB soft cap. Use fewer cells.`;
        this.warnEl.classList.add("visible");
        return;
      }
      if (values.runMode === "batch") {
        const frames = estimateFrameCount(
          values.durationSec,
          values.outputIntervalSec,
        );
        const disp = volumeDisplaySize(values.nx, values.ny, values.nz, grid.lv);
        const bytes = estimateBatchBytes(
          disp.nx,
          disp.ny,
          disp.nz,
          frames,
        );
        if (bytes > BATCH_MEMORY_CAP_BYTES) {
          this.warnEl.textContent =
            `Batch strip ~${(bytes / (1024 * 1024)).toFixed(0)} MB exceeds the ${(BATCH_MEMORY_CAP_BYTES / (1024 * 1024)).toFixed(0)} MB cap. Raise “Save every”, shorten duration, or lower resolution.`;
          this.warnEl.classList.add("visible");
          return;
        }
      }
      this.world.flush();
      this.onStart(values);
    });

    this.root.querySelector("#sf-save")?.addEventListener("click", () => {
      const values = this.readValues();
      downloadSave(saveFromSetup(values));
      this.setSaveMessage(`Saved “${values.name}.sfz”.`, true);
    });

    const loadInput = this.root.querySelector("#sf-load") as HTMLInputElement | null;
    loadInput?.addEventListener("change", () => {
      const file = loadInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const save = parseSave(String(reader.result ?? ""));
          this.applyValues(save.setup);
          this.setSaveMessage(`Imported “${file.name}”.`, true);
        } catch (err) {
          this.setSaveMessage(
            err instanceof Error ? err.message : String(err),
            false,
          );
        }
        loadInput.value = "";
      };
      reader.onerror = () => {
        this.setSaveMessage("Could not read that file.", false);
        loadInput.value = "";
      };
      reader.readAsText(file);
    });

    this.syncRunModeUi();
    this.syncScaleUi();
    this.syncExtentLabels();
    this.updateWarn();

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.creator.resize();
        this.fronts.resize();
        this.terrain.resize();
      });
    });
  }

  /** One editor at a time, each with the whole work area. */
  private showTab(id: string): void {
    for (const btn of this.root.querySelectorAll<HTMLElement>(".setup-tabs button")) {
      const on = btn.dataset.tab === id;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    }
    for (const panel of this.root.querySelectorAll<HTMLElement>(".setup-work > section")) {
      panel.classList.toggle("hidden", panel.id !== id);
    }
    this.world.show(id === "sf-sec-world");
    // Canvases measure themselves, so they can only be drawn once shown.
    requestAnimationFrame(() => {
      this.creator?.resize();
      this.fronts.resize();
      this.terrain.resize();
    });
  }

  show(): void {
    this.root.classList.add("active");
    this.world.show(!this.root.querySelector("#sf-sec-world")!.classList.contains("hidden"));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.creator.resize();
        this.fronts.resize();
        this.terrain.resize();
      });
    });
  }

  hide(): void {
    this.root.classList.remove("active");
    this.world.show(false);
  }

  readValues(): SetupValues {
    const modeRadio = this.root.querySelector(
      'input[name="sf-runmode"]:checked',
    ) as HTMLInputElement | null;
    const runMode = (modeRadio?.value === "batch" ? "batch" : "live") as RunMode;
    this.sounding = this.creator.getLevels();
    const feed = this.soundingFeed?.getState() ?? defaultSoundingFeed();
    const scaleRaw = (this.root.querySelector(
      "#sf-scale",
    ) as HTMLSelectElement).value;
    const scale = (
      scaleRaw === "storm" ||
      scaleRaw === "mesoscale" ||
      scaleRaw === "continental" ||
      scaleRaw === "custom"
        ? scaleRaw
        : "sandbox"
    ) as SimScale;
    const extentXKm = this.readExtentKm("sf-extentx");
    const extentYKm = this.readExtentKm("sf-extenty");
    const nx = this.readNumber("#sf-nx", 8, 512, 64);
    const ny = this.readNumber("#sf-ny", 8, 512, 64);
    const dxKm = extentXKm / nx;
    const dyKm = extentYKm / ny;
    const hydrostatic = (
      this.root.querySelector("#sf-hydrostatic") as HTMLInputElement
    ).checked;

    return {
      name:
        (this.root.querySelector("#sf-name") as HTMLInputElement).value.trim() ||
        "Stormforge Run",
      nx,
      ny,
      nz: this.readNumber("#sf-nz", 8, 96, 40),
      zTop: Number(
        (this.root.querySelector("#sf-ztop") as HTMLInputElement).value,
      ),
      bubbleStrength: Number(
        (this.root.querySelector("#sf-bubble") as HTMLInputElement).value,
      ),
      bubbleWidth: Number(this.checkbox("#sf-bubble-width").value),
      bubbleAt: this.bubbleAt,
      latitudeDeg: Number(
        (this.root.querySelector("#sf-lat") as HTMLInputElement).value,
      ),
      month: Number(
        (this.root.querySelector("#sf-month") as HTMLInputElement).value,
      ),
      startHour: Number(
        (this.root.querySelector("#sf-hour") as HTMLInputElement).value,
      ),
      dayLengthH: DAY_LENGTHS[
        Number((this.root.querySelector("#sf-day") as HTMLInputElement).value)
      ],
      runMode,
      durationSec: this.readNumber("#sf-duration", 30, 7200, 300),
      outputIntervalSec: this.readNumber("#sf-outint", 1, 120, 5),
      sounding: this.sounding.map((l) => ({ ...l })),
      edgeTargets: feed.edges,
      synopticModelFeed: feed.synopticModel,
      boundaries: {
        ...defaultBoundarySoundings(this.sounding),
        synopticModel: feed.synopticModel,
      },
      synoptic: this.readSynoptic(),
      world: { ...this.world.save(), air: this.checkbox("#sf-world-air").checked },
      scale,
      extentXKm,
      extentYKm,
      dxKm,
      dyKm,
      hydrostatic,
      wrapEdges: this.checkbox("#sf-wrap-edges").checked,
      // Painted land does not move, so a map with land on it cannot either.
      followStorm: this.checkbox("#sf-follow-storm").checked && !this.terrain.isFixed(),
      singleCell: this.checkbox("#sf-single-cell").checked,
      ...this.detail?.read(),
      ...this.terrain.exportSurface(),
    };
  }

  /** A whole number from a box that may be empty or out of range while it is being typed in. */
  private readNumber(id: string, min: number, max: number, empty: number): number {
    const { value } = this.checkbox(id);
    const v = value.trim() === "" ? empty : Number(value);
    return Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : empty;
  }

  private writeBubbleWidth(width: number): void {
    this.checkbox("#sf-bubble-width").value = String(width);
    (this.root.querySelector("#sf-bubble-width-val") as HTMLElement).textContent = width.toFixed(1);
  }

  private writeLatitude(lat: number): void {
    (this.root.querySelector("#sf-lat") as HTMLInputElement).value = String(lat);
    (this.root.querySelector("#sf-lat-val") as HTMLElement).textContent = String(lat);
    this.setSounding(() => this.creator.setHemisphere(lat < 0 ? "S" : "N"));
  }

  private setSounding(change: () => void): void {
    this.settingLevels = true;
    change();
    this.settingLevels = false;
  }

  /** Show the air of the synoptic model at the chosen place in the sounding editor. */
  private async loadAir(): Promise<void> {
    if (!this.world.drives || !this.model.ready || !this.checkbox("#sf-world-air").checked) return;
    const ask = ++this.airAsk;
    const { lon, lat } = this.world.place;
    const zTop = Number((this.root.querySelector("#sf-ztop") as HTMLInputElement).value);
    try {
      const levels = await this.model.sounding(lon, lat, zTop);
      if (ask !== this.airAsk || !levels.length || !this.checkbox("#sf-world-air").checked) return;
      this.setSounding(() => this.creator.setLevels(levels));
      this.sounding = this.creator.getLevels();
    } catch {
      // Other weather was asked for meanwhile; it brings its own air.
    }
  }

  private checkbox(id: string): HTMLInputElement {
    return this.root.querySelector(id) as HTMLInputElement;
  }

  /** Restore domain, sun, sounding, fronts, and land maps from a save. */
  applyValues(v: SetupValues): void {
    const monthNames = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];

    (this.root.querySelector("#sf-name") as HTMLInputElement).value =
      v.name || "Stormforge Run";

    const runMode = v.runMode === "batch" ? "batch" : "live";
    for (const radio of this.root.querySelectorAll(
      'input[name="sf-runmode"]',
    )) {
      const input = radio as HTMLInputElement;
      input.checked = input.value === runMode;
    }

    const scale: SimScale =
      v.scale === "storm" ||
      v.scale === "mesoscale" ||
      v.scale === "continental" ||
      v.scale === "custom" ||
      v.scale === "sandbox"
        ? v.scale
        : "custom";
    (this.root.querySelector("#sf-scale") as HTMLSelectElement).value = scale;

    const extentX = v.extentXKm ?? (v.dxKm ? v.dxKm * v.nx : 64);
    const extentY = v.extentYKm ?? (v.dyKm ? v.dyKm * v.ny : extentX);
    this.writeExtentKm("sf-extentx", extentX);
    this.writeExtentKm("sf-extenty", extentY);
    (this.root.querySelector("#sf-lock-square") as HTMLInputElement).checked =
      Math.abs(extentX - extentY) < 0.5;

    (this.root.querySelector("#sf-nx") as HTMLInputElement).value = String(v.nx);
    (this.root.querySelector("#sf-ny") as HTMLInputElement).value = String(v.ny);
    (this.root.querySelector("#sf-nz") as HTMLInputElement).value = String(v.nz);
    (this.root.querySelector("#sf-ztop") as HTMLInputElement).value = String(v.zTop);
    (this.root.querySelector("#sf-ztop-val") as HTMLElement).textContent = String(
      v.zTop,
    );
    (this.root.querySelector("#sf-bubble") as HTMLInputElement).value = String(
      v.bubbleStrength,
    );
    (this.root.querySelector("#sf-bubble-val") as HTMLElement).textContent =
      Number(v.bubbleStrength).toFixed(1);
    this.writeBubbleWidth(Number.isFinite(v.bubbleWidth) ? v.bubbleWidth! : 1);
    const at = v.bubbleAt;
    this.bubbleAt = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: at.x, y: at.y } : undefined;

    const hydro = this.root.querySelector(
      "#sf-hydrostatic",
    ) as HTMLInputElement;
    hydro.checked = v.hydrostatic === true;
    hydro.dataset.userTouched = "1";
    this.checkbox("#sf-wrap-edges").checked = v.wrapEdges === true;
    this.detail.write(v);
    this.checkbox("#sf-follow-storm").checked = v.followStorm === true;
    this.checkbox("#sf-single-cell").checked = v.singleCell === true;

    (this.root.querySelector("#sf-duration") as HTMLInputElement).value = String(
      v.durationSec,
    );
    (this.root.querySelector("#sf-outint") as HTMLInputElement).value = String(
      v.outputIntervalSec,
    );

    (this.root.querySelector("#sf-lat") as HTMLInputElement).value = String(
      v.latitudeDeg,
    );
    (this.root.querySelector("#sf-lat-val") as HTMLElement).textContent = String(
      v.latitudeDeg,
    );
    (this.root.querySelector("#sf-month") as HTMLInputElement).value = String(
      v.month,
    );
    (this.root.querySelector("#sf-month-val") as HTMLElement).textContent =
      monthNames[v.month - 1] ?? String(v.month);
    (this.root.querySelector("#sf-hour") as HTMLInputElement).value = String(
      v.startHour,
    );
    (this.root.querySelector("#sf-hour-val") as HTMLElement).textContent =
      fmtHour(v.startHour);
    const day = dayLengthIndex(v.dayLengthH);
    (this.root.querySelector("#sf-day") as HTMLInputElement).value = String(day);
    (this.root.querySelector("#sf-day-val") as HTMLElement).textContent = String(DAY_LENGTHS[day]);

    this.setSounding(() => {
      this.creator.setZTop(v.zTop);
      this.creator.setLevels(v.sounding);
      this.creator.setHemisphere(v.latitudeDeg < 0 ? "S" : "N");
    });
    const world = readWorld(v.world);
    this.checkbox("#sf-world-air").checked = world ? world.air === true : true;
    if (world) this.world.restore(world, v.month);
    else {
      this.world.setOn(false);
      this.world.setLatitude(v.latitudeDeg);
    }
    this.sounding = this.creator.getLevels();
    const edges = (v.edgeTargets ?? []).filter((edge) => isDomainEdge(edge));
    this.soundingFeed?.setState({
      edges: edges.length ? edges : defaultSoundingFeed().edges,
      synopticModel: !!v.synopticModelFeed || !!v.boundaries?.synopticModel,
    });

    this.terrain.setTerrainCeiling(v.zTop);
    this.terrain.importSurface(
      {
        terrain: v.terrain,
        water: v.water,
        kind: v.kind,
        waterTemp: v.waterTemp,
        soil: v.soil,
        veg: v.veg,
        sstC: v.sstC,
        nest: v.nest,
        towns: v.towns,
        roads: v.roads,
      },
      { syncMarine: false },
    );

    const synoptic = {
      ...v.synoptic,
      latitudeDeg: v.latitudeDeg,
    };
    this.fronts.setSetup(synoptic);

    this.syncRunModeUi();
    this.updateWarn();
    requestAnimationFrame(() => {
      this.creator.resize();
      this.fronts.resize();
      this.terrain.resize();
    });
  }

  private setSaveMessage(text: string, ok: boolean): void {
    const el = this.root.querySelector("#sf-save-msg") as HTMLElement | null;
    if (!el) return;
    el.hidden = !text;
    el.textContent = text;
    el.style.color = ok ? "var(--ok)" : "var(--danger)";
  }

  private readSynoptic(): SynopticSetup {
    const synoptic = this.fronts.getSetup();
    synoptic.latitudeDeg = Number(
      (this.root.querySelector("#sf-lat") as HTMLInputElement).value,
    );
    // On a painted map the sea is where it is painted, never hidden in a corner.
    if (this.terrain.isPainted()) synoptic.marine = this.terrain.hasOcean();
    return synoptic;
  }

  private syncRunModeUi(): void {
    const values = this.readValues();
    const batch = values.runMode === "batch";
    this.root
      .querySelector("#sf-batch-fields")
      ?.classList.toggle("hidden", !batch);
    const startBtn = this.root.querySelector(
      "#sf-start",
    ) as HTMLButtonElement | null;
    const hint = this.root.querySelector("#sf-start-hint") as HTMLElement | null;
    if (startBtn) {
      startBtn.textContent = batch ? "Record run" : "Start simulation";
    }
    if (hint) {
      hint.textContent = batch
        ? "Simulates the full length first, then plays it back. Maps show reflectivity only."
        : "Runs as you watch. You can keep editing the sounding and fronts.";
    }
    this.updateWarn();
  }

  private readExtentKm(id: string): number {
    const el = this.root.querySelector("#" + id) as HTMLInputElement;
    return extentKmFromSlider(Number(el.value));
  }

  private writeExtentKm(id: string, km: number): void {
    const el = this.root.querySelector("#" + id) as HTMLInputElement;
    el.value = String(sliderFromExtentKm(km));
    const labelId = id === "sf-extentx" ? "#sf-extentx-val" : "#sf-extenty-val";
    (this.root.querySelector(labelId) as HTMLElement).textContent = String(
      extentKmFromSlider(Number(el.value)),
    );
  }

  private syncExtentLabels(): void {
    (this.root.querySelector("#sf-extentx-val") as HTMLElement).textContent =
      String(this.readExtentKm("sf-extentx"));
    (this.root.querySelector("#sf-extenty-val") as HTMLElement).textContent =
      String(this.readExtentKm("sf-extenty"));
  }

  private syncScaleUi(): void {
    const scale = (this.root.querySelector(
      "#sf-scale",
    ) as HTMLSelectElement).value as SimScale;
    const preset = scale !== "custom" ? SCALE_PRESETS[scale] : null;
    if (preset) {
      this.writeExtentKm("sf-extentx", preset.extentKm);
      this.writeExtentKm("sf-extenty", preset.extentKm);
      (this.root.querySelector("#sf-lock-square") as HTMLInputElement).checked =
        true;
      const hydro = this.root.querySelector(
        "#sf-hydrostatic",
      ) as HTMLInputElement;
      hydro.checked = preset.hydrostatic;
      if (preset.cells) {
        const put = (id: string, n: number) => {
          (this.root.querySelector(id) as HTMLInputElement).value = String(n);
        };
        put("#sf-nx", preset.cells.n);
        put("#sf-ny", preset.cells.n);
        put("#sf-nz", preset.cells.nz);
      }
      delete hydro.dataset.userTouched;
    }
    this.suggestHydrostatic();
    this.updateWarn();
  }

  /** When the user drags extent away from a preset, flip the select to Custom. */
  private markScaleCustom(): void {
    const sel = this.root.querySelector("#sf-scale") as HTMLSelectElement;
    const scale = sel.value as SimScale;
    if (scale === "custom") return;
    const preset = SCALE_PRESETS[scale];
    const x = this.readExtentKm("sf-extentx");
    const y = this.readExtentKm("sf-extenty");
    if (x !== preset.extentKm || y !== preset.extentKm) sel.value = "custom";
  }

  private suggestHydrostatic(): void {
    const v = this.readValues();
    const dxKm = (v.extentXKm ?? 64) / v.nx;
    const dyKm = (v.extentYKm ?? 64) / v.ny;
    const box = this.root.querySelector(
      "#sf-hydrostatic",
    ) as HTMLInputElement | null;
    if (!box || box.dataset.userTouched === "1") return;
    box.checked = Math.max(dxKm, dyKm) > 5;
  }

  /** Redrawn once per frame at most, because painting land asks for it many times. */
  private drawBubbleSpot(): void {
    if (this.spotFrame) return;
    this.spotFrame = requestAnimationFrame(() => {
      this.spotFrame = 0;
      const map = this.root.querySelector("#sf-bubble-map") as HTMLCanvasElement;
      const ctx = map.getContext("2d");
      if (!ctx) return;
      const v = this.readValues();
      const xKm = v.extentXKm ?? 64;
      const yKm = v.extentYKm ?? 64;
      const { width: w, height: h } = map;
      drawMapBase(ctx, w, h, this.terrain.exportSurface(), xKm * 1000, null, null, [xKm * 1000, yKm * 1000]);
      const at = this.bubbleAt ?? { x: 0.5, y: 0.5 };
      if (v.bubbleStrength > 0) {
        const { bubbleR } = bubbleGeometry(runGrid(v), BUBBLE_RADIUS_FRAC * (v.bubbleWidth ?? 1), at);
        drawBubble(ctx, at.x * w, (1 - at.y) * h, (bubbleR / xKm / 1000) * w, (bubbleR / yKm / 1000) * h);
      }
      this.root.querySelector("#sf-bubble-spot")!.classList.toggle("off", !(v.bubbleStrength > 0));
      this.root.querySelector("#sf-bubble-where")!.textContent = spotText(this.bubbleAt, xKm, yKm);
      (this.root.querySelector("#sf-bubble-middle") as HTMLButtonElement).disabled = !this.bubbleAt;
    });
  }

  /** The start time follows the synoptic model while its weather runs. */
  private writeHour(hour: number): void {
    const v = (Math.round(hour * 4) / 4) % 24;
    const slider = this.root.querySelector("#sf-hour") as HTMLInputElement;
    if (slider.value === String(v)) return;
    slider.value = String(v);
    (this.root.querySelector("#sf-hour-val") as HTMLElement).textContent = fmtHour(v);
  }

  private updateWarn(): void {
    const v = this.readValues();
    this.drawBubbleSpot();
    for (const btn of this.root.querySelectorAll<HTMLElement>("#sf-scale-buttons button")) {
      btn.classList.toggle("active", btn.dataset.scale === v.scale);
      btn.setAttribute("aria-pressed", String(btn.dataset.scale === v.scale));
    }
    const grid = runGrid(v);
    const hint = this.root.querySelector("#sf-domain-hint") as HTMLElement | null;
    if (hint) {
      const xKm = (grid.xExtent / 1000).toFixed(0);
      const yKm = (grid.yExtent / 1000).toFixed(0);
      const zKm = (grid.zTop / 1000).toFixed(1);
      const dx = grid.dx >= 1000
        ? `${(grid.dx / 1000).toFixed(grid.dx >= 10000 ? 0 : 1)} km`
        : `${Math.round(grid.dx)} m`;
      const dy = grid.dy >= 1000
        ? `${(grid.dy / 1000).toFixed(grid.dy >= 10000 ? 0 : 1)} km`
        : `${Math.round(grid.dy)} m`;
      const { h, even } = grid.lv;
      const dz = even ? `${Math.round(grid.dz)}` : `${Math.round(h[0])} (at the ground) to ${Math.round(h[grid.nz - 1])} (at the top)`;
      hint.textContent =
        `Each cell is ${dx} × ${dy} × ${dz} m. ${xKm} × ${yKm} × ${zKm} km in ${grid.cellCount().toLocaleString()} cells.`;
    }

    const wrapHint = this.root.querySelector("#sf-wrap-hint") as HTMLElement | null;
    if (wrapHint) wrapHint.hidden = !v.wrapEdges;
    this.world.setRun({ month: v.month, hour: v.startHour, xKm: v.extentXKm ?? 64, yKm: v.extentYKm ?? 64, wrapped: v.wrapEdges === true });
    const { drives } = this.world;
    (this.root.querySelector("#sf-fronts-hint") as HTMLElement).hidden = !drives;
    (this.root.querySelector("#sf-air-row") as HTMLElement).hidden = !this.world.on;
    const air = this.root.querySelector("#sf-air-hint") as HTMLElement;
    air.hidden = !drives;
    air.textContent = this.checkbox("#sf-world-air").checked
      ? "This is the air of the synoptic model at your area. Draw on it to start with your own sounding instead."
      : "The run starts with your own sounding, inside the weather of the synoptic model.";
    (this.root.querySelector("#sf-single-hint") as HTMLElement).hidden =
      !v.singleCell || singleCellFits(grid, v.hydrostatic === true);
    const painted = this.terrain.isPainted();
    this.detail?.sync(grid.lv, Math.min(grid.dx, grid.dy), v.hydrostatic === true, painted);
    const landHint = this.root.querySelector("#sf-land-hint") as HTMLElement;
    landHint.hidden = !this.terrain.isFixed();
    landHint.textContent = `${painted ? "Painted land stays" : "Cities and roads stay"} put, so the map cannot move with the storm.`;
    this.checkbox("#sf-follow-storm").disabled = this.terrain.isFixed();
    this.terrain.setExtent(v.extentXKm ?? 64, v.extentYKm ?? 64);

    const batchHint = this.root.querySelector(
      "#sf-batch-hint",
    ) as HTMLElement | null;
    if (batchHint && v.runMode === "batch") {
      const frames = estimateFrameCount(v.durationSec, v.outputIntervalSec);
      const disp = volumeDisplaySize(v.nx, v.ny, v.nz, grid.lv);
      const bytes = estimateBatchBytes(disp.nx, disp.ny, disp.nz, frames);
      const mb = bytes / (1024 * 1024);
      const hydro = !!(
        this.root.querySelector("#sf-hydrostatic") as HTMLInputElement | null
      )?.checked;
      const stable = stableOuterDt(grid.dx, grid.dy, grid.dz, hydro);
      const step = Math.min(v.outputIntervalSec, stable);
      const dtEl = this.root.querySelector("#sf-batchdt") as HTMLInputElement | null;
      if (dtEl) dtEl.value = String(Math.round(step * 10) / 10);
      const stepLabel = step < 10 ? step.toFixed(1) : String(Math.round(step));
      batchHint.textContent =
        `~${frames} frames · ~${mb.toFixed(0)} MB · step ${stepLabel}s`;
    }

    const msgs: string[] = [];
    const perf = perfWarning(grid);
    if (perf) msgs.push(perf);

    const stateBytes = grid.estimateBytes();
    const stateGB = stateBytes / (1024 * 1024 * 1024);
    const maxStateGB = 2;
    if (stateGB > maxStateGB) {
      msgs.push(
        `Estimated state ~${stateGB.toFixed(1)} GB exceeds the ${maxStateGB} GB soft cap — use fewer cells.`,
      );
    } else if (stateGB > maxStateGB * 0.6) {
      msgs.push(
        `Estimated state ~${stateGB.toFixed(1)} GB — large run, expect slower startup and higher memory use.`,
      );
    }

    if (v.runMode === "batch") {
      const frames = estimateFrameCount(v.durationSec, v.outputIntervalSec);
      const disp = volumeDisplaySize(v.nx, v.ny, v.nz, grid.lv);
      const bytes = estimateBatchBytes(disp.nx, disp.ny, disp.nz, frames);
      if (bytes > BATCH_MEMORY_CAP_BYTES) {
        msgs.push(
          `Batch strip ~${(bytes / (1024 * 1024)).toFixed(0)} MB exceeds the ${(BATCH_MEMORY_CAP_BYTES / (1024 * 1024)).toFixed(0)} MB cap. Raise “Save every”, shorten duration, or lower resolution.`,
        );
      } else if (bytes > BATCH_MEMORY_CAP_BYTES * 0.6) {
        msgs.push(
          `Batch strip ~${(bytes / (1024 * 1024)).toFixed(0)} MB is large — consider a longer output interval.`,
        );
      }
    }

    if (msgs.length) {
      this.warnEl.textContent = msgs.join(" ");
      this.warnEl.classList.add("visible");
    } else {
      this.warnEl.textContent = "";
      this.warnEl.classList.remove("visible");
    }
  }
}
