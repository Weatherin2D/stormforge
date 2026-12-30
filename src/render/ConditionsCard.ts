/** The conditions where the viewer stands, in the bottom right corner of the 3D view. */
import { feelsLike, type AirSample } from "../sim/pointAir";

export interface Conditions {
  air: AirSample | null;
  /** Wind over the ground at the viewer, m/s and the bearing it comes from. */
  windMs: number;
  windFromDeg: number;
  /** Height of the eyes over the ground, m. */
  aglM: number;
}

interface Units {
  label: string;
  temp: (c: number) => string;
  wind: (ms: number) => string;
  draft: (ms: number) => string;
  pressure: (hPa: number) => string;
}

const celsius = (c: number) => `${c.toFixed(1)} °C`;
const hectopascal = (p: number) => `${p.toFixed(1)} hPa`;
const metres = (ms: number) => `${ms.toFixed(1)} m/s`;

const UNITS: Units[] = [
  { label: "°C · m/s", temp: celsius, wind: (w) => `${w.toFixed(0)} m/s`, draft: metres, pressure: hectopascal },
  { label: "°C · km/h", temp: celsius, wind: (w) => `${(w * 3.6).toFixed(0)} km/h`, draft: metres, pressure: hectopascal },
  { label: "°C · kt", temp: celsius, wind: (w) => `${(w * 1.943844).toFixed(0)} kt`, draft: metres, pressure: hectopascal },
  {
    label: "°F · mph",
    temp: (c) => `${(c * 1.8 + 32).toFixed(0)} °F`,
    wind: (w) => `${(w * 2.236936).toFixed(0)} mph`,
    draft: (w) => `${(w * 196.85).toFixed(0)} ft/min`,
    pressure: (p) => `${(p * 0.02953).toFixed(2)} inHg`,
  },
];

const DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

/** Compass letters for a bearing. */
export function compass(deg: number): string {
  return DIRS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

const KEY = "stormforge.conditions";
const ROWS = ["dew", "rh", "feels", "wind", "pressure", "draft"] as const;
type Row = (typeof ROWS)[number];
const NAMES: Record<Row, string> = {
  dew: "Dewpoint", rh: "Humidity", feels: "Feels like", wind: "Wind", pressure: "Pressure", draft: "Air rising",
};

export class ConditionsCard {
  readonly root = document.createElement("section");
  /** The viewer wants to see it. Remembered between visits. */
  on = true;
  private units = 0;
  private last: Conditions | null = null;
  private readonly temp: HTMLElement;
  private readonly unitBtn: HTMLButtonElement;
  private readonly rows = {} as Record<Row, { name: HTMLElement; value: HTMLElement }>;

  constructor() {
    this.root.className = "conditions";
    this.root.setAttribute("aria-label", "Conditions where you are");
    this.root.innerHTML = `
      <header><strong data-temp>…</strong><button type="button" title="Change the units"></button></header>
      <dl>${ROWS.map((r) => `<div data-row="${r}"><dt>${NAMES[r]}</dt><dd>…</dd></div>`).join("")}</dl>`;
    this.temp = this.root.querySelector("[data-temp]")!;
    this.unitBtn = this.root.querySelector("button")!;
    for (const r of ROWS) {
      const row = this.root.querySelector(`[data-row="${r}"]`)!;
      this.rows[r] = { name: row.querySelector("dt")!, value: row.querySelector("dd")! };
    }
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as { on?: unknown; units?: unknown } | null;
      if (typeof saved?.on === "boolean") this.on = saved.on;
      const n = UNITS.findIndex((u) => u.label === saved?.units);
      if (n >= 0) this.units = n;
    } catch {
      // Nothing saved, or no storage: the defaults will do.
    }
    this.unitBtn.addEventListener("click", () => {
      this.units = (this.units + 1) % UNITS.length;
      this.save();
      this.draw();
    });
    this.draw();
  }

  setOn(on: boolean): void {
    this.on = on;
    this.save();
  }

  update(c: Conditions): void {
    this.last = c;
    this.draw();
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify({ on: this.on, units: UNITS[this.units].label }));
    } catch {
      // Private windows may refuse: the choice then lasts for this visit.
    }
  }

  private draw(): void {
    const u = UNITS[this.units];
    this.unitBtn.textContent = u.label;
    const c = this.last;
    const air = c?.air;
    const set = (r: Row, text: string | null) => {
      const el = this.rows[r].value;
      el.parentElement!.classList.toggle("hidden", text === null);
      if (text !== null && el.textContent !== text) el.textContent = text;
    };
    if (!c || !air) {
      this.temp.textContent = "…";
      for (const r of ROWS) set(r, "…");
      set("draft", null);
      return;
    }
    const low = c.aglM < 50;
    this.temp.textContent = u.temp(air.tC);
    set("dew", u.temp(air.tdC));
    set("rh", `${Math.round(air.rh)}%`);
    set("feels", low ? u.temp(feelsLike(air.tC, air.tdC, c.windMs)) : null);
    set("wind", c.windMs < 0.5 ? "Calm" : `${compass(c.windFromDeg)} ${u.wind(c.windMs)}`);
    set("pressure", u.pressure(air.hPa));
    this.rows.draft.name.textContent = air.w < 0 ? "Air sinking" : "Air rising";
    set("draft", low ? null : u.draft(Math.abs(air.w)));
  }
}
