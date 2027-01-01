/**
 * Stormforge save-file format.
 *
 * A save is a plain JSON file (*.sfz) that stores:
 *  - the full setup config (grid, sounding, synoptic, radiation, land maps)
 *  - the display/render preferences
 *  - the sim-time and solar hour at the moment of saving
 *
 * This is enough to reproduce an identical starting environment and restore
 * the viewer to the same look without requiring a binary physics snapshot.
 */

import type { RepairPace } from "../town/harm";
import type { SetupValues } from "../setup/SetupScreen";
import type { MapProductId } from "./mapProducts";
import type { OverlayField } from "../render/fields";
import type { AdvancedToggles, AdvancedValues } from "./AdvancedSettings";

/** Simulation-time rates (sim seconds per wall second) offered in the live menu. */
export const SIM_SPEEDS = [1, 5, 15, 40, 75, 100, 250, 1000, 5000] as const;
export type SimSpeed = (typeof SIM_SPEEDS)[number];

export function asSimSpeed(n: number): SimSpeed {
  for (let i = 0; i < SIM_SPEEDS.length; i++) {
    if (SIM_SPEEDS[i] === n) return SIM_SPEEDS[i];
  }
  return 40;
}

/** Persisted render/display state. */
export interface SavedView {
  showClouds: boolean;
  showRadar3d: boolean;
  showRadar2d: boolean;
  showSurfaceWinds: boolean;
  /** Rain/snow particles. Absent in older saves means on. */
  showDroplets?: boolean;
  /** Storms harm trees and ground. Absent in older saves means off. */
  showDamage?: boolean;
  /** How long towns take to mend. Absent in older saves means fast. */
  repairs?: RepairPace;
  /** Layers of the 3D view. Absent in older saves means off, and on for the tornadoes. */
  showSwath?: boolean;
  showColdPool?: boolean;
  showTornadoes?: boolean;
  fieldMode?: OverlayField;
  mapProduct: MapProductId;
  simSpeed: SimSpeed;
  cloudLookPreset: string;
  cloudTune: {
    gain: number;
    sigmaLiquid: number;
    sigmaRain: number;
    erosionLiquid: number;
    erosionIce: number;
    /** Metres; how far volumetric clouds stay readable before haze. Optional on older saves. */
    lodDistance?: number;
    /** Green cast of a severe storm, 0..1. Absent in older saves means none. */
    greenHue?: number;
  };
  lightningFreq: number;
  clockPaused: boolean;
  /** Optional advanced slider bag (additive; older saves omit it). */
  advanced?: Partial<AdvancedValues>;
  /** Optional advanced feature toggles (additive; older saves omit it). */
  advancedToggles?: Partial<AdvancedToggles>;
}

/** Top-level save document. */
export interface StormforgeSave {
  /** Incremented when the schema changes in a breaking way. */
  version: 1;
  /** ISO-8601 timestamp of when the file was written. */
  created: string;
  /** Human-readable label (matches the run name). */
  name: string;

  /**
   * Full setup configuration — sufficient to reconstruct the exact initial
   * conditions when passed back into App.startRun().
   */
  setup: SetupValues;

  /**
   * Sim time (seconds) and solar hour at save time.
   * Applied after startRun() so the solar clock continues from where you left off.
   */
  simTime: number;
  solarHour: number;

  /** Render and display preferences. */
  view: SavedView;
}

/** Defaults used when saving from the setup screen (no live viewer yet). */
export const DEFAULT_SAVED_VIEW: SavedView = {
  showClouds: true,
  showRadar3d: false,
  showRadar2d: false,
  showSurfaceWinds: false,
  showDroplets: true,
  mapProduct: "refl",
  simSpeed: 40,
  cloudLookPreset: "",
  cloudTune: {
    gain: 1,
    sigmaLiquid: 0.011,
    sigmaRain: 0.0024,
    erosionLiquid: 1.0,
    erosionIce: 0.5,
    lodDistance: 28000,
  },
  lightningFreq: 1,
  clockPaused: false,
};

/** Build a .sfz document from setup values (weather, terrain, domain, sun). */
export function saveFromSetup(
  setup: SetupValues,
  view: SavedView = DEFAULT_SAVED_VIEW,
): StormforgeSave {
  return {
    version: 1,
    created: new Date().toISOString(),
    name: setup.name,
    setup,
    simTime: 0,
    solarHour: setup.startHour,
    view: { ...view },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Serialisation helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Trigger a browser download of the save file. */
export function downloadSave(save: StormforgeSave): void {
  const json = JSON.stringify(save);
  saveFile(new Blob([json], { type: "application/json" }), save.name, "sfz");
}

/** Hand a file to the browser to download, with a name that every system accepts. */
export function saveFile(blob: Blob, name: string, ending: string): void {
  const a = document.createElement("a");
  const safeName = name.replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "_") || "stormforge";
  a.href = URL.createObjectURL(blob);
  a.download = `${safeName}.${ending}`;
  a.click();
  // Some browsers only start reading a little later.
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/** Parse and validate a JSON string as a StormforgeSave. Throws on failure. */
export function parseSave(json: string): StormforgeSave {
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    throw new Error("Invalid save file: not valid JSON.");
  }
  if (typeof obj !== "object" || obj === null) {
    throw new Error("Invalid save file: expected a JSON object.");
  }
  const o = obj as Record<string, unknown>;
  if (o["version"] !== 1) {
    throw new Error(
      `Unsupported save version: ${String(o["version"])}. Expected 1.`,
    );
  }
  if (!o["setup"] || typeof o["setup"] !== "object") {
    throw new Error("Invalid save file: missing 'setup' block.");
  }
  const setup = o["setup"] as Record<string, unknown>;
  if (
    typeof setup["nx"] !== "number" ||
    typeof setup["ny"] !== "number" ||
    typeof setup["nz"] !== "number" ||
    !Array.isArray(setup["sounding"])
  ) {
    throw new Error("Invalid save file: 'setup' is missing required fields.");
  }
  return obj as StormforgeSave;
}
