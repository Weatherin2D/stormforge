/** Display settings for the maps: wind barb mesh and radar imagery. */

export interface MapDisplay {
  /** Cells between wind barbs. 0 picks a spacing that suits the zoom. */
  barbCells: number;
  /** Barb size, 1 is normal. */
  barbSize: number;
  /** Clear-air and ground speckle around the radar site. */
  clutter: boolean;
  rangeRings: boolean;
  /** Visible satellite in natural colours instead of grey. */
  trueColour: boolean;
  /** Hills, woods and water of the area under the maps. */
  ground: boolean;
}

export const DEFAULT_DISPLAY: MapDisplay = {
  barbCells: 0,
  barbSize: 1,
  clutter: true,
  rangeRings: false,
  trueColour: true,
  ground: true,
};

/** Barb spacings on offer, in cells. */
const MESH = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32];

export function readDisplay(saved: unknown): MapDisplay {
  const out = { ...DEFAULT_DISPLAY };
  if (!saved || typeof saved !== "object") return out;
  const s = saved as Partial<Record<keyof MapDisplay, unknown>>;
  if (MESH.includes(s.barbCells as number)) out.barbCells = s.barbCells as number;
  if (typeof s.barbSize === "number" && s.barbSize >= 0.5 && s.barbSize <= 2) {
    out.barbSize = s.barbSize;
  }
  if (typeof s.clutter === "boolean") out.clutter = s.clutter;
  if (typeof s.rangeRings === "boolean") out.rangeRings = s.rangeRings;
  if (typeof s.trueColour === "boolean") out.trueColour = s.trueColour;
  if (typeof s.ground === "boolean") out.ground = s.ground;
  return out;
}

export class MapSettings {
  readonly root = document.createElement("section");
  onChange: (() => void) | null = null;
  private readonly mesh: HTMLInputElement;
  private readonly size: HTMLInputElement;
  private cellKm = 1;
  private finest = 1;
  private auto = 1;

  constructor(private readonly display: MapDisplay) {
    this.root.className = "map-settings hidden";
    this.root.innerHTML = `
      <h3>Map settings</h3>
      <h4>Ground</h4>
      <label class="check-inline"><input type="checkbox" id="map2d-ground" />Hills, woods and water under the maps</label>
      <h4>Wind barbs</h4>
      <label class="slide">
        <span class="slide__name">Mesh spacing</span><span class="slide__val" data-val="mesh"></span>
        <input type="range" id="map2d-barb-mesh" min="0" max="${MESH.length - 1}" step="1" />
      </label>
      <p class="hint" data-val="note"></p>
      <label class="slide">
        <span class="slide__name">Barb size</span><span class="slide__val" data-val="size"></span>
        <input type="range" id="map2d-barb-size" min="0.5" max="2" step="0.1" />
      </label>
      <h4>Radar imagery</h4>
      <label class="check-inline"><input type="checkbox" id="map2d-clutter" />Speckle around the radar</label>
      <label class="check-inline"><input type="checkbox" id="map2d-rings" />Range rings</label>
      <p class="hint">The grain in the radar gates is added for looks. The number under the cursor is the simulation's own value.</p>
      <h4>Satellite imagery</h4>
      <label class="check-inline"><input type="checkbox" id="map2d-true-colour" />True colour in the visible view</label>
      <p class="hint">Off shows the single grey band of a weather satellite. Cloud detail finer than a simulation cell is added for looks. The number under the cursor is the simulation's own value.</p>
      <button type="button" id="map2d-settings-reset">Reset to defaults</button>
    `;
    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    this.mesh = q("#map2d-barb-mesh");
    this.size = q("#map2d-barb-size");
    const clutter = q<HTMLInputElement>("#map2d-clutter");
    const rings = q<HTMLInputElement>("#map2d-rings");
    const colour = q<HTMLInputElement>("#map2d-true-colour");
    const ground = q<HTMLInputElement>("#map2d-ground");
    const pull = () => {
      ground.checked = display.ground;
      this.mesh.value = String(Math.max(0, MESH.indexOf(display.barbCells)));
      this.size.value = String(display.barbSize);
      clutter.checked = display.clutter;
      rings.checked = display.rangeRings;
      colour.checked = display.trueColour;
      this.label();
    };
    this.root.addEventListener("input", () => {
      display.barbCells = MESH[Number(this.mesh.value)];
      display.barbSize = Number(this.size.value);
      display.clutter = clutter.checked;
      display.rangeRings = rings.checked;
      display.trueColour = colour.checked;
      display.ground = ground.checked;
      this.onChange?.();
      this.label();
    });
    q("#map2d-settings-reset").addEventListener("click", () => {
      Object.assign(display, DEFAULT_DISPLAY);
      this.onChange?.();
      pull();
    });
    pull();
  }

  show(on: boolean): void {
    this.root.classList.toggle("hidden", !on);
  }

  /** What the spacing means on the current map. */
  describe(cellKm: number, finest: number, auto: number): void {
    if (cellKm === this.cellKm && finest === this.finest && auto === this.auto) return;
    this.cellKm = cellKm;
    this.finest = finest;
    this.auto = auto;
    this.label();
  }

  private label(): void {
    const { barbCells, barbSize } = this.display;
    const set = (key: string, text: string) => {
      this.root.querySelector(`[data-val="${key}"]`)!.textContent = text;
    };
    const shown = barbCells ? Math.max(this.finest, barbCells) : this.auto;
    const km = shown * this.cellKm;
    const every = shown === 1 ? "every cell" : `every ${shown} cells`;
    set("mesh", barbCells ? `${km < 10 ? km.toFixed(1) : Math.round(km)} km` : "Auto");
    set(
      "note",
      barbCells
        ? `One barb ${every}.${barbCells < this.finest ? " That is the finest mesh this area can show." : ""}`
        : `Follows the zoom. Now one barb ${every}, ${km < 10 ? km.toFixed(1) : Math.round(km)} km.`,
    );
    set("size", `${Math.round(barbSize * 100)}%`);
  }
}
