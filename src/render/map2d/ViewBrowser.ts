/** List of every 2D view: pinned ones first, then by subject, with search. */
import { MAP_PRODUCTS, type MapProductId } from "../../sim/mapProducts";
import {
  VIEW_CATEGORY_LABELS,
  liveViewsByProduct,
  searchCatalog,
  type CatalogView,
  type ViewCategory,
} from "../../sim/viewCatalog";

const PIN_KEY = "stormforge.map2d.pins.v3";
const DEFAULT_PINS: MapProductId[] = [
  "refl",
  "cape",
  "mucape",
  "shear06",
  "tsfc",
  "td",
  "rh",
  "vis",
  "ctop",
  "snowaccum",
  "hailaccum",
  "hailsize",
];
const ORDER: ViewCategory[] = [
  "radar",
  "storm",
  "thermodynamics",
  "wind",
  "clouds",
  "lightning",
  "surface",
  "history",
];

export class ViewBrowser {
  readonly root: HTMLElement;
  onPick: ((id: MapProductId) => void) | null = null;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly live = liveViewsByProduct();
  private readonly pins = loadPins();
  private readonly open = new Set<string>(["pinned"]);
  private current: MapProductId = "refl";
  private recordedOnly = false;

  constructor() {
    this.root = document.createElement("aside");
    this.root.className = "map-browser";
    this.root.setAttribute("aria-label", "2D views");
    this.root.innerHTML = `
      <div class="map-browser__search">
        <input id="map2d-search" type="search" autocomplete="off" spellcheck="false"
          placeholder="Search ${this.live.size} views" aria-label="Search 2D views" />
      </div>
      <div class="map-browser__list" id="map2d-views"></div>
    `;
    this.input = this.root.querySelector("input")!;
    this.list = this.root.querySelector(".map-browser__list")!;
    this.input.addEventListener("input", () => this.render());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    this.list.addEventListener("click", (e) => this.onClick(e));
    this.render();
  }

  /** True when Escape had something to clear here. */
  clearSearch(): boolean {
    if (!this.input.value) return false;
    this.input.value = "";
    this.render();
    return true;
  }

  focusSearch(): void {
    this.input.focus();
    this.input.select();
  }

  setCurrent(id: MapProductId): void {
    if (id === this.current) return;
    this.current = id;
    for (const row of this.list.querySelectorAll<HTMLElement>(".map-view")) {
      this.paintRow(row);
    }
  }

  setRecordedOnly(on: boolean): void {
    if (on === this.recordedOnly) return;
    this.recordedOnly = on;
    this.render();
  }

  private render(): void {
    const q = this.input.value.trim();
    this.list.replaceChildren();
    if (q) {
      const seen = new Set<string>();
      const hits = searchCatalog(q).filter((v) => {
        const key = v.productId ?? v.id;
        return seen.has(key) ? false : !!seen.add(key);
      });
      for (const v of hits) this.list.append(this.row(v));
      if (!hits.length) {
        const none = document.createElement("p");
        none.className = "map-browser__none";
        none.textContent = `Nothing matches “${q}”. Try CAPE, shear, rain, or cloud top.`;
        this.list.append(none);
      }
      return;
    }
    const pinned = [...this.pins]
      .map((id) => this.live.get(id))
      .filter((v): v is CatalogView => !!v);
    this.group("pinned", "Pinned", pinned);
    const all = [...this.live.values()];
    for (const cat of ORDER) {
      this.group(cat, VIEW_CATEGORY_LABELS[cat], all.filter((v) => v.category === cat));
    }
  }

  private group(key: string, title: string, views: CatalogView[]): void {
    if (!views.length) return;
    const box = document.createElement("details");
    box.className = "map-group";
    box.open = this.open.has(key);
    const head = document.createElement("summary");
    const name = document.createElement("span");
    name.textContent = title;
    const count = document.createElement("small");
    count.textContent = String(views.length);
    head.append(name, count);
    box.append(head);
    // Rows are built when a group opens: most of the list is never looked at.
    const fill = () => {
      if (box.childElementCount === 1) box.append(...views.map((v) => this.row(v)));
    };
    if (box.open) fill();
    box.addEventListener("toggle", () => {
      if (box.open) {
        this.open.add(key);
        fill();
      } else this.open.delete(key);
    });
    this.list.append(box);
  }

  private row(view: CatalogView): HTMLElement {
    const row = document.createElement("div");
    row.className = "map-view";
    const id = view.productId;
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "map-view__pick";
    const name = document.createElement("span");
    name.textContent = id ? MAP_PRODUCTS[id].title : view.label;
    const units = document.createElement("small");
    units.textContent = id ? cleanUnits(MAP_PRODUCTS[id].units) : "Planned";
    pick.append(name, units);
    row.append(pick);
    if (id) {
      row.dataset.product = id;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "map-view__pin";
      pin.innerHTML =
        '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/></svg>';
      row.append(pin);
    } else {
      pick.disabled = true;
      pick.title = "Listed for later. The simulation does not produce this yet.";
    }
    this.paintRow(row);
    return row;
  }

  private paintRow(row: HTMLElement): void {
    const id = row.dataset.product as MapProductId | undefined;
    if (!id) return;
    const pick = row.querySelector(".map-view__pick") as HTMLButtonElement;
    const pin = row.querySelector(".map-view__pin") as HTMLButtonElement;
    const on = id === this.current;
    row.classList.toggle("active", on);
    pick.setAttribute("aria-pressed", String(on));
    pick.disabled = this.recordedOnly && id !== "refl";
    pick.title = pick.disabled
      ? "Recorded runs keep reflectivity only"
      : this.live.get(id)?.definition ?? "";
    const pinned = this.pins.has(id);
    pin.classList.toggle("on", pinned);
    pin.setAttribute("aria-pressed", String(pinned));
    pin.setAttribute("aria-label", `${pinned ? "Unpin" : "Pin"} ${MAP_PRODUCTS[id].title}`);
    pin.title = pinned ? "Unpin" : "Pin to the top";
  }

  private onClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const row = target.closest(".map-view") as HTMLElement | null;
    const id = row?.dataset.product as MapProductId | undefined;
    if (!row || !id) return;
    if (target.closest(".map-view__pin")) {
      if (this.pins.has(id)) this.pins.delete(id);
      else this.pins.add(id);
      savePins(this.pins);
      const top = this.list.scrollTop;
      this.render();
      this.list.scrollTop = top;
      return;
    }
    if (target.closest(".map-view__pick:not(:disabled)")) this.onPick?.(id);
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === "Enter") {
      const first = this.list.querySelector<HTMLButtonElement>(
        ".map-view[data-product] .map-view__pick:not(:disabled)",
      );
      if (this.input.value.trim()) first?.click();
    }
  }
}

export function cleanUnits(units: string): string {
  return /^[—–]$/.test(units) ? "" : units;
}

function loadPins(): Set<MapProductId> {
  const pins = new Set<MapProductId>();
  try {
    const raw = localStorage.getItem(PIN_KEY);
    const saved: unknown = raw ? JSON.parse(raw) : DEFAULT_PINS;
    if (Array.isArray(saved)) {
      for (const id of saved) if (MAP_PRODUCTS[id as MapProductId]) pins.add(id);
    }
  } catch {
    for (const id of DEFAULT_PINS) pins.add(id);
  }
  return pins;
}

function savePins(pins: Set<MapProductId>): void {
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify([...pins]));
  } catch {
    /* Private mode: pins last for this visit. */
  }
}
