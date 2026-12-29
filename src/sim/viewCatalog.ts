/**
 * Complete 2D view catalog for the weather sandbox.
 *
 * Every entry carries its provenance (simulated / derived / externally
 * supplied / visual-only), its vertical convention, units, and — for derived
 * diagnostics — the formula and assumptions.  Entries without a `productId`
 * are listed for completeness but are NOT plotted: the map panel must never
 * show a diagnostic before its inputs and formula have been implemented.
 */
import { isPlannedProduct, PLANNED_PRODUCT_META } from "./mapPlanned";
import type { MapProductId } from "./mapProducts";

export type ViewCategory =
  | "thermodynamics"
  | "wind"
  | "storm"
  | "clouds"
  | "radar"
  | "lightning"
  | "surface"
  | "history";

export type ViewProvenance = "simulated" | "derived" | "external" | "visual";

/** Vertical convention used by the view. */
export type ViewLevelKind =
  | "surface"
  | "pressure"
  | "column"
  | "slice"
  | "profile"
  | "time";

export interface CatalogView {
  id: string;
  label: string;
  category: ViewCategory;
  section: string;
  provenance: ViewProvenance;
  level: string;
  levelKind: ViewLevelKind;
  units: string;
  /** Short definition, shown in the search result tooltip/detail. */
  definition?: string;
  /** Formula / algorithm for derived diagnostics. */
  formula?: string;
  /** Parcel definition used by a parcel-based diagnostic. */
  parcelType?: string;
  /** Known assumptions, limitations, or missing inputs. */
  assumptions?: string;
  /** Extra search terms. */
  aliases?: string;
  /** Live map product, when implemented. */
  productId?: MapProductId;
  /** Member of the recommended initial-release core set. */
  core?: boolean;
}

export const VIEW_CATEGORY_LABELS: Record<ViewCategory, string> = {
  thermodynamics: "Thermodynamics",
  wind: "Wind & dynamics",
  storm: "Storm ingredients",
  clouds: "Clouds",
  radar: "Radar & precipitation",
  lightning: "Lightning",
  surface: "Surface & terrain",
  history: "History & diagnostics",
};

export const VIEW_PROVENANCE_LABELS: Record<ViewProvenance, string> = {
  simulated: "Simulated",
  derived: "Derived",
  external: "External",
  visual: "Visual only",
};

export const VIEW_LEVEL_LABELS: Record<ViewLevelKind, string> = {
  surface: "Surface",
  pressure: "Pressure level",
  column: "Column-derived",
  slice: "Horizontal slice",
  profile: "Profile / cross-section",
  time: "Time window",
};

const S1 = "1. Atmospheric instability and storm potential";
const S2 = "2. Moisture and humidity";
const S3 = "3. Temperature and atmospheric thermodynamics";
const S4 = "4. Wind, shear and storm organisation";
const S5 = "5. Storm initiation, boundaries and convergence";
const S6 = "6. Clouds and vertical cloud structure";
const S6B = "6b. Satellite imagery (visual)";
const S7 = "7. Precipitation, rain and hail";
const S8 = "8. Lightning and electrical activity";
const S9 = "9. Severe-weather diagnostics";
const S10 = "10. Atmospheric circulation and synoptic weather";
const S11 = "11. Surface, terrain and land–atmosphere interaction";
const S12 = "12. Time evolution and simulation debugging";

function V(
  section: string,
  category: ViewCategory,
  id: string,
  label: string,
  provenance: ViewProvenance,
  level: string,
  levelKind: ViewLevelKind,
  units: string,
  extra: Partial<CatalogView> = {},
): CatalogView {
  return { section, category, id, label, provenance, level, levelKind, units, ...extra };
}

export const VIEW_CATALOG: CatalogView[] = [
  // ── 1. Instability ─────────────────────────────────────────────────────────
  V(S1, "thermodynamics", "cape", "CAPE (general)", "derived", "column", "column", "J/kg", {
    productId: "cape",
    core: true,
    definition: "Convective available potential energy of a lifted parcel.",
    formula: "∫ g·(Tvp − Tve)/Tve dz where the parcel is lighter than the air around it, above its cloud base.",
    assumptions: "Surface parcel; dry ascent to the cloud base, then a moist adiabat. No entrainment, ice or weight of the condensed water.",
    aliases: "convective available potential energy buoyancy",
  }),
  V(S1, "thermodynamics", "cape03", "CAPE 0–3 km", "derived", "0–3 km", "column", "J/kg", {
    productId: "cape03",
    core: true,
    definition: "CAPE accumulated only through the lowest 3 km above the surface.",
    formula: "The part of CAPE below 3 km above the ground.",
    assumptions: "Surface parcel. No entrainment, ice or weight of the condensed water.",
    aliases: "low level cape 0-3 km",
  }),
  V(S1, "thermodynamics", "mlcape", "MLCAPE — mixed-layer CAPE", "derived", "column", "column", "J/kg", {
    definition: "CAPE for a parcel averaged over the lowest 100 hPa.",
    aliases: "mixed layer cape",
    productId: "mlcape",
    parcelType: "Mixed layer: mean θ and qv over the lowest 100 hPa.",
    formula: "∫ g·(Tvp − Tve)/Tve dz where the parcel is lighter than the air around it, above its cloud base.",
    assumptions: "Parcel with the mean θ and vapour of the lowest 100 hPa. No entrainment, ice or weight of the condensed water.",
  }),
  V(S1, "thermodynamics", "mucape", "MUCAPE — most-unstable CAPE", "derived", "column", "column", "J/kg", {
    definition: "CAPE of the parcel with the highest equivalent potential temperature.",
    aliases: "most unstable cape",
    productId: "mucape",
    parcelType: "Most unstable: maximum θe in the lowest 300 hPa.",
    formula: "∫ g·(Tvp − Tve)/Tve dz where the parcel is lighter than the air around it, above its cloud base.",
    assumptions: "The parcel starts at its own level, not at the ground. No entrainment, ice or weight of the condensed water.",
  }),
  V(S1, "thermodynamics", "sbcape", "SBCAPE — surface-based CAPE", "derived", "column", "column", "J/kg", {
    productId: "cape",
    core: true,
    definition: "CAPE for a parcel lifted from the lowest model level.",
    formula: "∫ g·(Tvp − Tve)/Tve dz where the parcel is lighter than the air around it, above its cloud base.",
    assumptions: "Surface parcel from the lowest model level, not a true 2 m observation. No entrainment, ice or weight of the condensed water.",
    aliases: "surface based cape",
  }),
  V(S1, "thermodynamics", "cin", "CIN / CINH — convective inhibition", "derived", "column", "column", "J/kg", {
    productId: "cin",
    core: true,
    definition: "Energy needed to lift a parcel to its level of free convection.",
    formula: "∫ g·(Tve − Tvp)/Tve dz below the LFC where the parcel is heavier than the air around it.",
    assumptions: "Surface parcel; positive magnitude. Zero where there is no CAPE to reach.",
    aliases: "inhibition cap",
  }),
  V(S1, "thermodynamics", "li", "Lifted Index (LI)", "derived", "500 hPa", "pressure", "K", {
    core: true,
    definition: "500 hPa environment temperature minus the lifted-parcel temperature.",
    aliases: "lifted index",
    productId: "li",
    parcelType: "Surface parcel.",
    formula: "LI = T500(environment) − T500(surface parcel).",
    assumptions: "Surface parcel lifted dry to its cloud base, then moist-adiabatically; interpolated to 500 hPa.",
  }),
  V(S1, "thermodynamics", "showalter", "Showalter Index", "derived", "850–500 hPa", "pressure", "K", {
    definition: "Stability index using an 850 hPa parcel lifted to 500 hPa.",
    productId: "showalter",
    parcelType: "850 hPa parcel.",
    formula: "SI = T500(environment) − T500(850 hPa parcel).",
    assumptions: "Parcel starts at the model level nearest 850 hPa; interpolated to 500 hPa.",
  }),
  V(S1, "thermodynamics", "k-index", "K Index", "derived", "850–500 hPa", "pressure", "K", {
    definition: "Thunderstorm potential from the 850–500 hPa temperature lapse and low-level moisture.",
    aliases: "k index",
    productId: "kindex",
    formula: "KI = (T850 − T500) + Td850 − (T700 − Td700), all in °C.",
    assumptions: "Read at 850/700/500 hPa, between the model levels.",
  }),
  V(S1, "thermodynamics", "total-totals", "Total Totals Index (TT)", "derived", "850–500 hPa", "pressure", "K", {
    definition: "Combined lapse-rate and moisture index.",
    aliases: "total totals",
    productId: "totaltotals",
    formula: "TT = (T850 − T500) + (Td850 − T500), all in °C.",
    assumptions: "Read at 850/500 hPa, between the model levels.",
  }),
  V(S1, "thermodynamics", "lapse-700-500", "700–500 hPa lapse rate", "derived", "700–500 hPa", "pressure", "K/km", {
    definition: "Environmental temperature lapse rate between 700 and 500 hPa.",
    aliases: "mid-level lapse rate",
    productId: "lapse700500",
    formula: "(T700 − T500) / (z700 − z500) × 1000 K/km.",
    assumptions: "Temperatures read at 700 and 500 hPa, between the model levels.",
  }),
  V(S1, "thermodynamics", "lapse-0-3", "0–3 km lapse rate", "derived", "0–3 km", "profile", "K/km", {
    definition: "Low-level environmental temperature lapse rate.",
    aliases: "low level lapse rate",
    productId: "lapse03",
    formula: "(Tsfc − T3km) / 3000 m × 1000 K/km.",
    assumptions: "From the lowest open level to the level nearest 3 km above it.",
  }),
  V(S1, "thermodynamics", "t700", "Temperature at 700 hPa", "simulated", "700 hPa", "pressure", "°C", {
    productId: "t700",
    definition: "Model temperature at 700 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S1, "thermodynamics", "t500", "Temperature at 500 hPa", "simulated", "500 hPa", "pressure", "°C", {
    productId: "t500",
    definition: "Model temperature at 500 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S1, "thermodynamics", "frz", "Freezing-level height", "derived", "column", "column", "m", {
    productId: "frz",
    core: true,
    definition: "Lowest height where the environmental temperature reaches 0 °C.",
    formula: "Linear interpolation between the model levels bracketing T = 273.15 K.",
    assumptions: "Uses the environment, not a lifted parcel; no sub-grid temperature variability.",
    aliases: "0c level melting level freezing",
  }),
  V(S1, "thermodynamics", "wbz", "Wet-bulb-zero height", "derived", "column", "column", "m", {
    definition: "Height where the wet-bulb temperature reaches 0 °C.",
    aliases: "wbz wet bulb zero",
    productId: "wbz",
    formula: "Wet-bulb temperature from Stull's psychrometric approximation at each level; height where Tw first crosses 0 °C.",
    assumptions: "Stull approximation assumes liquid water; no ice-bulb correction; returns 0 when no crossing is found.",
  }),
  V(S1, "thermodynamics", "el", "Equilibrium Level (EL)", "derived", "column", "column", "m", {
    productId: "el",
    definition: "Height where a lifted parcel stops being lighter than the air around it.",
    formula: "Top of the layer that holds most of the CAPE.",
    assumptions: "Surface parcel; no entrainment or ice.",
  }),
  V(S1, "thermodynamics", "lfc", "Level of Free Convection (LFC)", "derived", "column", "column", "m", {
    productId: "lfc",
    definition: "Height where a lifted parcel starts to rise by itself.",
    formula: "Bottom of the layer that holds most of the CAPE.",
    assumptions: "Surface parcel; above the ground. Blank where there is no CAPE.",
  }),
  V(S1, "thermodynamics", "lcl", "Lifting Condensation Level (LCL)", "derived", "column", "column", "m", {
    productId: "lcl",
    core: true,
    definition: "Height where a surface parcel reaches saturation.",
    formula: "z_LCL ≈ 125 m per °C of surface T − Td.",
    assumptions: "Empirical estimate; ignores the actual pressure-dependent lapse rate.",
    aliases: "cloud base condensation level",
  }),
  V(S1, "thermodynamics", "conv-temp", "Convective temperature", "derived", "surface", "surface", "°C", {
    definition: "Ground temperature at which cumulus forms without other lifting.",
    productId: "convtemp",
    parcelType: "Mean vapour of the lowest 100 hPa.",
    formula: "Tconv = T(CCL)·(p_sfc/p_CCL)^(Rd/cp); at the CCL the air's saturation mixing ratio equals the parcel's vapour.",
    assumptions: "Dry-adiabatic mixing up to the CCL.",
  }),
  V(S1, "thermodynamics", "parcel-buoyancy", "Parcel buoyancy", "derived", "profile", "profile", "m/s²", {
    definition: "Local buoyancy of a lifted parcel relative to the environment.",
    formula: "B = g·(Tp − Te)/Te",
    assumptions: "Not implemented as a map. Available inside the CAPE integrator.",
  }),
  V(S1, "thermodynamics", "pos-neg-buoyancy", "Positive and negative buoyancy", "derived", "profile", "profile", "J/kg", {
    definition: "Separate integrals of positive and negative parcel buoyancy.",
    assumptions: "Not implemented separately; CAPE and CIN already split the integral.",
  }),
  V(S1, "thermodynamics", "dcape", "DCAPE — downdraft convective available potential energy", "derived", "column", "column", "J/kg", {
    core: true,
    definition: "Energy for a downdraft that rain cools.",
    aliases: "downdraft cape",
    productId: "dcape",
    parcelType: "Lowest θe in the lowest 400 hPa.",
    formula: "∫ g·(Tve − Tvp)/Tve dz down to the ground, starting at the wet-bulb temperature.",
    assumptions: "The air stays saturated all the way down. The weight of the rain is left out.",
  }),
  V(S1, "thermodynamics", "cape-shear", "CAPE × shear diagnostic", "derived", "column", "column", "J·m/(kg·s)", {
    definition: "Composite of CAPE and deep-layer shear.",
    productId: "capeshear",
    parcelType: "Surface parcel.",
    formula: "CAPE(surface parcel) × bulk shear (0–6 km).",
    assumptions: "0–6 km shear of the column's own wind; surface-based CAPE.",
  }),
  V(S1, "thermodynamics", "cape-tendency", "CAPE tendency", "derived", "time", "time", "J/kg/min", {
    definition: "Rate of change of column CAPE.",
    assumptions: "Not implemented. Needs a stored CAPE history at a fixed interval.",
  }),
  V(S1, "thermodynamics", "cin-tendency", "CIN erosion / CIN tendency", "derived", "time", "time", "J/kg/min", {
    definition: "Rate at which convective inhibition is removed or rebuilt.",
    assumptions: "Not implemented. Needs a stored CIN history.",
  }),

  // ── 2. Moisture ────────────────────────────────────────────────────────────
  V(S2, "thermodynamics", "td2m", "2 m dew point", "simulated", "surface (lowest level)", "surface", "°C", {
    productId: "td",
    core: true,
    definition: "Dew point from the lowest model-level vapour mixing ratio.",
    formula: "e = qv·p/(0.622 + qv); Td = 243.5·ln(e/611.2)/(17.67 − ln(e/611.2))",
    assumptions: "Lowest model level is used in place of a true 2 m diagnostic.",
    aliases: "dewpoint surface moisture",
  }),
  V(S2, "thermodynamics", "td-select", "Dew point at selectable pressure levels", "simulated", "selectable", "pressure", "°C", {
    definition: "Pressure-level dew point with a user-chosen level.",
    assumptions: "Fixed 925/850/700/500 hPa tabs are available; an arbitrary level picker is not implemented.",
  }),
  V(S2, "thermodynamics", "td925", "Dew point at 925 hPa", "simulated", "925 hPa", "pressure", "°C", {
    productId: "td925",
    definition: "Dew point at 925 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S2, "thermodynamics", "td850", "Dew point at 850 hPa", "simulated", "850 hPa", "pressure", "°C", {
    productId: "td850",
    definition: "Dew point at 850 hPa.",
    formula: "e = qv·p/(0.622 + qv); Td from the Magnus formula.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S2, "thermodynamics", "td700", "Dew point at 700 hPa", "simulated", "700 hPa", "pressure", "°C", {
    productId: "td700",
    definition: "Dew point at 700 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S2, "thermodynamics", "td500", "Dew point at 500 hPa", "simulated", "500 hPa", "pressure", "°C", {
    productId: "td500",
    definition: "Dew point at 500 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S2, "thermodynamics", "dewpoint-depression", "Dew-point depression", "derived", "surface (lowest level)", "surface", "°C", {
    definition: "Temperature minus dew point.",
    productId: "dptdep",
    formula: "Tsfc − Td(sfc) in K.",
    assumptions: "Lowest model level; no interpolation to 2 m.",
  }),
  V(S2, "thermodynamics", "rh-surface", "Relative humidity at the surface", "derived", "surface (lowest level)", "surface", "%", {
    productId: "rh",
    core: true,
    definition: "Vapour mixing ratio divided by the saturation mixing ratio.",
    formula: "RH = 100·qv / qsat(T, p)",
    assumptions: "Lowest model level; saturation with respect to liquid water only.",
    aliases: "humidity relative",
  }),
  V(S2, "thermodynamics", "rh-select", "Relative humidity at selectable levels", "derived", "selectable", "pressure", "%", {
    definition: "Relative humidity on a user-chosen pressure level.",
    assumptions: "Not implemented as a selectable product.",
  }),
  V(S2, "thermodynamics", "specific-humidity", "Specific humidity", "simulated", "profile", "profile", "kg/kg", {
    definition: "Mass of water vapour per mass of moist air.",
    productId: "qsfc",
    formula: "q = qv / (1 + qv) × 1000 g/kg.",
    assumptions: "Specific humidity of the lowest model level.",
  }),
  V(S2, "thermodynamics", "mixing-ratio", "Water-vapour mixing ratio", "simulated", "profile", "profile", "kg/kg", {
    definition: "Mass of water vapour per mass of dry air (the model's qv).",
    productId: "mixratio",
    formula: "r = qv × 1000 g/kg.",
    assumptions: "Water-vapour mixing ratio of the lowest model level.",
  }),
  V(S2, "thermodynamics", "pwat", "Precipitable water (PWAT)", "derived", "column", "column", "mm", {
    productId: "pwat",
    core: true,
    definition: "Total column water vapour expressed as an equivalent liquid depth.",
    formula: "PWAT = Σ ρ·qv·dz; 1 kg/m² = 1 mm",
    assumptions: "Dry-air density from the base state; no satellite weighting function.",
    aliases: "pwat total precipitable water",
  }),
  V(S2, "thermodynamics", "moisture-flux", "Low-level moisture flux", "derived", "0–1 km", "profile", "kg/(m·s)", {
    definition: "Horizontal transport of water vapour by the low-level wind.",
    productId: "mflux",
    formula: "qv × |V| × 1000 (g kg⁻¹ m s⁻¹) at the lowest model level.",
    assumptions: "Surface-layer moisture-flux proxy; no density factor or vertical integration.",
  }),
  V(S2, "thermodynamics", "moisture-convergence", "Moisture convergence", "derived", "surface", "surface", "10⁻⁶ kg kg⁻¹ s⁻¹", {
    productId: "mconv",
    core: true,
    definition: "Convergence of the surface water-vapour flux.",
    formula: "−∇·(qv·V), scaled by 10⁶",
    assumptions: "Centred finite differences on the lowest model level. Convergence is positive.",
    aliases: "moisture convergence flux",
  }),
  V(S2, "thermodynamics", "moisture-profile", "Vertical moisture profile", "simulated", "profile", "profile", "kg/kg", {
    definition: "qv as a function of height.",
    assumptions: "Not implemented as a 2D view; see the sounding panel.",
  }),
  V(S2, "thermodynamics", "dry-intrusion", "Dry-air intrusion / mid-level dryness", "derived", "700–500 hPa", "profile", "%", {
    definition: "Mid-level dew-point depression or dry-layer indicator.",
    productId: "dryint",
    formula: "100 − mean RH between the 700 and 500 hPa model levels.",
    assumptions: "Layer mean over model levels in that pressure range; high values mean dry mid-levels.",
  }),
  V(S2, "thermodynamics", "evap-potential", "Evaporation potential", "derived", "surface", "surface", "mm/h", {
    definition: "Potential evaporation implied by the surface energy balance.",
    productId: "evappot",
    formula: "max(0, qsat(Tsfc, psfc) − qv) × 1000 g/kg.",
    assumptions: "Saturation deficit of the lowest model level; not an evaporation-rate calculation.",
  }),
  V(S2, "clouds", "cloud-base", "Cloud-base height", "derived", "column", "column", "m", {
    productId: "cbase",
    definition: "Lowest cloud above the ground.",
    formula: "First level with qc + qi > 1×10⁻⁵ kg/kg",
    assumptions: "Rain and snow below the cloud do not count.",
  }),
  V(S2, "thermodynamics", "bl-humidity", "Boundary-layer humidity", "derived", "0–1 km", "profile", "kg/kg", {
    definition: "Mean water-vapour mixing ratio in the boundary layer.",
    productId: "blrh",
    formula: "Mean RH from the surface to 1 km.",
    assumptions: "Uses model levels below 1 km; no sub-grid variability.",
  }),

  // ── 3. Temperature and thermodynamics ──────────────────────────────────────
  V(S3, "thermodynamics", "t2m", "2 m air temperature", "derived", "2 m", "surface", "°C", {
    productId: "tsfc",
    core: true,
    definition: "Air temperature 2 m above the ground.",
    formula: "θ(2 m) = θ₁ + H/(ρ·cp·κ·u*)·[ln(z₁/2) − ψh(z₁/L) + ψh(2/L)]",
    assumptions: "Follows the surface-layer profile down from the lowest model level. With radiation off it shows the lowest level.",
    aliases: "temperature surface",
  }),
  V(S3, "thermodynamics", "t1000", "Temperature at 1000 hPa", "simulated", "1000 hPa", "pressure", "°C", {
    definition: "Temperature on the model level nearest 1000 hPa.",
    assumptions: "Not implemented as a separate product.",
  }),
  V(S3, "thermodynamics", "t925", "Temperature at 925 hPa", "simulated", "925 hPa", "pressure", "°C", {
    productId: "t925",
    definition: "Temperature at 925 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S3, "thermodynamics", "t850", "Temperature at 850 hPa", "simulated", "850 hPa", "pressure", "°C", {
    productId: "t850",
    core: true,
    definition: "Temperature at 850 hPa.",
    formula: "T = θ·(p/p₀)^(R/cp)",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S3, "thermodynamics", "theta", "Potential temperature (θ)", "simulated", "profile", "profile", "K", {
    definition: "Temperature a parcel would have if brought adiabatically to 1000 hPa.",
    formula: "θ = T·(p₀/p)^(R/cp)",
    assumptions: "Not implemented as a map product.",
  }),
  V(S3, "thermodynamics", "thetae", "Equivalent potential temperature (θe)", "derived", "surface (lowest level)", "surface", "K", {
    productId: "thetae",
    definition: "Potential temperature after all vapour has condensed out.",
    formula: "Bolton (1980), equation 43",
    assumptions: "Lowest model level; all vapour condenses and falls out.",
    aliases: "theta e equivalent",
  }),
  V(S3, "thermodynamics", "wetbulb", "Wet-bulb temperature", "derived", "profile", "profile", "°C", {
    definition: "Temperature reached by evaporative cooling to saturation.",
    productId: "wetbulb",
    formula: "Stull (2011) wet-bulb approximation from surface T and RH.",
    assumptions: "Liquid-water psychrometrics; approximate at very low RH.",
  }),
  V(S3, "thermodynamics", "virtual-temp", "Virtual temperature", "derived", "profile", "profile", "K", {
    definition: "Temperature corrected for the lower density of moist air.",
    formula: "Tv = T·(1 + 0.61·qv)",
    assumptions: "Not implemented as a map product.",
  }),
  V(S3, "thermodynamics", "temp-advection", "Temperature advection", "derived", "surface / selectable", "slice", "K/h", {
    definition: "Horizontal advection of temperature by the wind.",
    formula: "−V·∇T",
    assumptions: "Not implemented.",
  }),
  V(S3, "thermodynamics", "diff-temp-advection", "Differential temperature advection", "derived", "layer", "profile", "K/h", {
    definition: "Difference in temperature advection across a layer.",
    assumptions: "Not implemented.",
  }),
  V(S3, "surface", "diurnal-heating", "Diurnal heating", "derived", "surface", "surface", "K/h", {
    definition: "Radiative and turbulent heating rate of the surface layer.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S3, "surface", "sensible-heat-flux", "Surface sensible heat flux", "derived", "surface", "surface", "W/m²", {
    definition: "Turbulent heat exchange between the surface and the atmosphere.",
    assumptions: "Not implemented.",
  }),
  V(S3, "surface", "latent-heat-flux", "Latent heat flux", "derived", "surface", "surface", "W/m²", {
    definition: "Turbulent moisture exchange expressed as an energy flux.",
    assumptions: "Not implemented.",
  }),
  V(S3, "thermodynamics", "density", "Atmospheric density", "simulated", "profile", "profile", "kg/m³", {
    definition: "Base-state air density.",
    assumptions: "Hydrostatic base state only; not a map product.",
  }),
  V(S3, "thermodynamics", "static-stability", "Static stability", "derived", "profile", "profile", "K/km", {
    definition: "Environmental lapse rate relative to the dry adiabat.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S3, "thermodynamics", "n2", "Brunt–Väisälä frequency (N²)", "derived", "profile", "profile", "s⁻²", {
    definition: "Squared buoyancy frequency.",
    formula: "N² = (g/θ)·∂θ/∂z",
    assumptions: "Not implemented as a map product.",
  }),

  // ── 4. Wind, shear and storm organisation ──────────────────────────────────
  V(S4, "wind", "wspd", "Surface wind speed", "derived", "10 m", "surface", "m/s", {
    productId: "wspd",
    core: true,
    definition: "Wind speed 10 m above the ground.",
    formula: "V(10 m) = V₁ − u*/κ·[ln(z₁/10) − ψm(z₁/L) + ψm(10/L)]",
    assumptions: "Follows the surface-layer profile down from the lowest model level. With radiation off it shows the lowest level.",
    aliases: "wind speed surface",
  }),
  V(S4, "wind", "wdir", "Surface wind direction", "derived", "surface (lowest level)", "surface", "°", {
    productId: "wdir",
    definition: "Meteorological direction the surface wind blows from (0° = north).",
    formula: "dir = atan2(−u, −v), mapped to 0–360°",
    assumptions: "Calm winds are masked. Direction is the direction the wind comes FROM.",
    aliases: "wind direction",
  }),
  V(S4, "wind", "wind-overlay", "Surface wind barbs / vectors", "visual", "surface", "surface", "m/s", {
    core: true,
    definition: "Wind arrows overlaid on the active 3D or 2D view.",
    assumptions: "Rendering-only overlay; physical values are the surface wind speed/direction products.",
    aliases: "barbs arrows vectors wind overlay",
  }),
  V(S4, "wind", "wind-select", "Wind speed at selectable pressure levels", "simulated", "selectable", "pressure", "m/s", {
    definition: "Wind speed on a user-chosen pressure level.",
    assumptions: "Selectable level UI is not implemented; fixed 850 hPa view is available.",
  }),
  V(S4, "wind", "wind925", "Wind at 925 hPa", "simulated", "925 hPa", "pressure", "m/s", {
    definition: "Wind at 925 hPa.",
    productId: "w925",
    formula: "sqrt(u²+v²) at 925 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "wind850", "Wind at 850 hPa", "simulated", "850 hPa", "pressure", "m/s", {
    productId: "w850",
    core: true,
    definition: "Wind speed at 850 hPa.",
    formula: "|V| = √(u² + v²)",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "wind700", "Wind at 700 hPa", "simulated", "700 hPa", "pressure", "m/s", {
    definition: "Wind at 700 hPa.",
    productId: "w700",
    formula: "sqrt(u²+v²) at 700 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "wind500", "Wind at 500 hPa", "simulated", "500 hPa", "pressure", "m/s", {
    definition: "Wind at 500 hPa.",
    productId: "w500",
    formula: "sqrt(u²+v²) at 500 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "wind300", "Wind at 300 hPa", "simulated", "300 hPa", "pressure", "m/s", {
    definition: "Wind at 300 hPa.",
    productId: "w300",
    formula: "sqrt(u²+v²) at 300 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "wind200", "Wind at 200 hPa", "simulated", "200 hPa", "pressure", "m/s", {
    definition: "Wind at 200 hPa.",
    productId: "w200",
    formula: "sqrt(u²+v²) at 200 hPa.",
    assumptions: "Read between the model levels, straight in ln p. Empty where the ground is higher than this level.",
  }),
  V(S4, "wind", "u-component", "U-component wind (east–west)", "simulated", "profile", "profile", "m/s", {
    definition: "Zonal wind component.",
    productId: "ucomp",
    formula: "u at the lowest model level, interpolated to the cell centre.",
    assumptions: "Resolved C-grid u; no gust or sub-grid component.",
  }),
  V(S4, "wind", "v-component", "V-component wind (north–south)", "simulated", "profile", "profile", "m/s", {
    definition: "Meridional wind component.",
    productId: "vcomp",
    formula: "v at the lowest model level, interpolated to the cell centre.",
    assumptions: "Resolved C-grid v; no gust or sub-grid component.",
  }),
  V(S4, "wind", "omega", "Pressure-coordinate vertical velocity (ω)", "derived", "profile", "profile", "Pa/s", {
    definition: "Vertical motion in pressure coordinates.",
    productId: "omega",
    formula: "ω ≈ −ρ g w at the model level nearest 700 hPa.",
    assumptions: "Anelastic approximation; not a pressure-coordinate prognostic.",
  }),
  V(S4, "wind", "w3k", "Physical vertical air velocity (w)", "simulated", "3 km slice", "slice", "m/s", {
    productId: "w3k",
    core: true,
    definition: "Vertical velocity on the model level nearest 3 km.",
    formula: "w at k = round(3000 m / dz)",
    assumptions: "Single-level sample; a full altitude selector is not implemented.",
    aliases: "vertical velocity updraft downdraft omega",
  }),
  V(S4, "wind", "shear01", "0–1 km bulk shear", "derived", "0–1 km", "profile", "m/s", {
    productId: "shear01",
    definition: "Vector wind difference between the surface and 1 km.",
    formula: "|V(1 km) − V(lowest level)| in each column",
    assumptions: "The column's own wind, storms included. Heights are above the ground.",
    aliases: "low level shear",
  }),
  V(S4, "wind", "shear03", "0–3 km bulk shear", "derived", "0–3 km", "profile", "m/s", {
    productId: "shear03",
    definition: "Vector wind difference between the surface and 3 km.",
    formula: "|V(3 km) − V(lowest level)| in each column",
    assumptions: "The column's own wind, storms included. Heights are above the ground.",
  }),
  V(S4, "wind", "shear06", "0–6 km bulk shear", "derived", "0–6 km", "profile", "m/s", {
    productId: "shear06",
    core: true,
    definition: "Vector wind difference between the surface and 6 km.",
    formula: "|V(6 km) − V(lowest level)| in each column",
    assumptions: "The column's own wind, storms included. Heights are above the ground.",
    aliases: "deep layer shear bulk",
  }),
  V(S4, "wind", "shear08", "0–8 km bulk shear", "derived", "0–8 km", "profile", "m/s", {
    definition: "Vector wind difference between the surface and 8 km.",
    productId: "shear08",
    formula: "|V(8 km) − V(lowest level)| in each column",
    assumptions: "The column's own wind, storms included. Heights are above the ground.",
  }),
  V(S4, "wind", "effective-shear", "Effective bulk shear", "derived", "effective inflow layer", "profile", "m/s", {
    definition: "Bulk shear over the effective storm-inflow layer.",
    assumptions: "Not implemented.",
  }),
  V(S4, "wind", "srh", "Storm-relative helicity (SRH)", "derived", "layer", "profile", "m²/s²", {
    definition: "Helicity of the wind profile in a storm-relative frame.",
    formula: "∫ (V − C) · (∂V/∂z × k) dz",
    assumptions: "Not implemented. Requires a storm-motion estimate.",
  }),
  V(S4, "wind", "srh01", "0–1 km SRH", "derived", "0–1 km", "profile", "m²/s²", {
    core: true,
    definition: "Storm-relative helicity in the lowest kilometre.",
    aliases: "helicity low level rotation",
    productId: "srh01",
    parcelType: "Bunkers right-mover storm motion.",
    formula: "Σ (u₂ − cu)(v₁ − cv) − (u₁ − cu)(v₂ − cv) over 0–1 km, C from the supercell motion",
    assumptions: "The column's own wind; positive where the wind veers with height. Storms of the southern half of the world favour negative values.",
  }),
  V(S4, "wind", "srh03", "0–3 km SRH", "derived", "0–3 km", "profile", "m²/s²", {
    definition: "Storm-relative helicity in the lowest 3 km.",
    productId: "srh03",
    parcelType: "Bunkers right-mover storm motion.",
    formula: "Σ (u₂ − cu)(v₁ − cv) − (u₁ − cu)(v₂ − cv) over 0–3 km, C from the supercell motion",
    assumptions: "The column's own wind; positive where the wind veers with height. Storms of the southern half of the world favour negative values.",
  }),
  V(S4, "wind", "storm-relative-wind", "Storm-relative wind field", "derived", "profile", "profile", "m/s", {
    definition: "Wind after subtracting the storm-motion vector.",
    productId: "srw",
    parcelType: "Bunkers right-mover storm motion.",
    formula: "|V(lowest level) − C|, C from the supercell motion",
    assumptions: "The column's own wind; one storm motion for the whole map.",
  }),
  V(S4, "wind", "brn", "Bulk Richardson number (BRN)", "derived", "0–6 km", "profile", "—", {
    definition: "Ratio of CAPE to the kinetic energy of the deep-layer shear.",
    productId: "brn",
    parcelType: "Surface parcel.",
    formula: "MLCAPE / (0.5·shear²), shear over 0–6 km",
    assumptions: "Mixed-layer CAPE and the column's own wind.",
  }),
  V(S4, "wind", "brn-shear", "BRN shear contribution", "derived", "0–6 km", "profile", "m²/s²", {
    definition: "Denominator of the bulk Richardson number.",
    formula: "0.5·U²",
    assumptions: "Not implemented.",
  }),
  V(S4, "wind", "low-level-jet", "Low-level jet", "derived", "0–3 km", "profile", "m/s", {
    definition: "Local wind-speed maximum in the low levels.",
    productId: "llj",
    formula: "max |V| between the ground and 3 km",
    assumptions: "The column's own wind; no jet-axis detection.",
  }),
  V(S4, "wind", "upper-level-jet", "Upper-level jet", "derived", "200–300 hPa", "pressure", "m/s", {
    definition: "Jet-stream wind maximum aloft.",
    productId: "ulj",
    formula: "max |V| between 8 and 12 km",
    assumptions: "The column's own wind; no jet-axis detection.",
  }),
  V(S4, "wind", "conv", "Wind convergence", "derived", "surface", "surface", "10⁻⁴ s⁻¹", {
    productId: "conv",
    core: true,
    definition: "Horizontal convergence of the surface wind field (positive = converging).",
    formula: "−∇·V × 10⁴, centred finite differences",
    assumptions: "Lowest model level; one-sided differences at the domain edges.",
    aliases: "convergence divergence",
  }),
  V(S4, "wind", "divergence", "Wind divergence", "derived", "surface", "surface", "10⁻⁴ s⁻¹", {
    productId: "div",
    definition: "Horizontal divergence of the wind field (positive = diverging).",
    formula: "∇·V × 10⁴",
    assumptions: "Lowest model level; same finite-difference stencil as convergence with the sign flipped.",
  }),
  V(S4, "wind", "vort", "Vorticity", "derived", "surface", "surface", "10⁻⁴ s⁻¹", {
    productId: "vort",
    core: true,
    definition: "Relative vertical vorticity of the surface wind.",
    formula: "ζ = ∂v/∂x − ∂u/∂y, × 10⁴",
    assumptions: "Lowest model level; no planetary vorticity.",
    aliases: "relative vorticity rotation",
  }),
  V(S4, "wind", "vertical-vorticity", "Vertical vorticity", "derived", "surface", "surface", "10⁻⁴ s⁻¹", {
    productId: "vort",
    definition: "Vertical component of relative vorticity.",
    formula: "ζ = ∂v/∂x − ∂u/∂y, ×10⁴",
    assumptions: "Same implementation as the vorticity product.",
  }),
  V(S4, "wind", "horizontal-vorticity", "Horizontal vorticity", "derived", "profile", "profile", "s⁻¹", {
    definition: "Vorticity vector in the horizontal plane.",
    assumptions: "Not implemented.",
  }),
  V(S4, "wind", "absolute-vorticity", "Absolute vorticity", "derived", "profile", "profile", "s⁻¹", {
    definition: "Relative vorticity plus the Coriolis parameter.",
    formula: "ζ + f",
    assumptions: "Not implemented.",
  }),
  V(S4, "wind", "gust-potential", "Wind gust potential", "derived", "surface", "surface", "m/s", {
    definition: "Estimated peak surface gust from downdraft and mean-wind factors.",
    assumptions: "Not implemented; no gust parameterisation in the current model.",
  }),
  V(S4, "wind", "storm-motion", "Storm-motion vectors", "derived", "surface", "surface", "m/s", {
    definition: "Estimated motion of storm cells.",
    assumptions: "Not implemented.",
  }),
  V(S4, "wind", "bunkers", "Bunkers storm-motion estimate", "derived", "0–6 km", "profile", "m/s", {
    definition: "Right- and left-moving supercell motion from the mean wind and shear vector.",
    formula: "C = Vmean ± D·(shear × k)/|shear|",
    assumptions: "Not implemented.",
  }),

  // ── 5. Storm initiation, boundaries and convergence ────────────────────────
  V(S5, "storm", "psfc", "Surface pressure", "simulated", "surface", "surface", "hPa", {
    productId: "psfc",
    core: true,
    definition: "Pressure perturbation at the surface relative to the base state.",
    formula: "π'/cp·ρ scaling plus the synoptic surface-pressure bias",
    assumptions: "Shows perturbation + synoptic pattern, not absolute station pressure.",
    aliases: "pressure surface",
  }),
  V(S5, "storm", "mslp", "Mean sea-level pressure (MSLP)", "derived", "surface", "surface", "hPa", {
    productId: "mslp",
    definition: "Pressure reduced to mean sea level.",
    formula: "p_sfc = p₀ + ρ₀·π′; MSLP = p_sfc·exp(g·z_sfc/(R·Tv)) + synoptic bias",
    assumptions: "Hydrostatic reduction from the lowest open level. That level is the first cell centre above the terrain.",
  }),
  V(S5, "storm", "pressure-gradient", "Pressure gradient", "derived", "surface", "surface", "hPa/km", {
    definition: "Horizontal gradient of surface pressure.",
    productId: "pgrad",
    formula: "|∇(ρ0 π′/100)| at the surface in hPa/km.",
    assumptions: "Uses the anelastic pressure perturbation, not full pressure; centered finite differences.",
  }),
  V(S5, "storm", "surface-convergence", "Surface convergence", "derived", "surface", "surface", "10⁻⁴ s⁻¹", {
    productId: "conv",
    definition: "Wind convergence on the lowest model level.",
    formula: "−∇·V × 10⁴",
    assumptions: "Lowest model level; same field as the wind convergence product.",
  }),
  V(S5, "storm", "low-level-convergence", "Low-level convergence", "derived", "0–3 km", "slice", "10⁻⁴ s⁻¹", {
    productId: "conv",
    definition: "Convergence in the low levels.",
    formula: "−∇·V × 10⁴, surface layer",
    assumptions: "The live map shows the surface layer only; a level selector is not implemented.",
  }),
  V(S5, "storm", "bl-convergence", "Boundary-layer convergence", "derived", "0–1 km", "slice", "10⁻⁴ s⁻¹", {
    productId: "conv",
    definition: "Convergence within the boundary layer.",
    formula: "−∇·V × 10⁴, surface layer",
    assumptions: "The live map shows the surface layer only.",
  }),
  V(S5, "storm", "thermal-gradient", "Thermal gradient", "derived", "surface", "surface", "K/km", {
    definition: "Horizontal gradient of surface temperature.",
    productId: "tgrad",
    formula: "|∇T| at the surface in K/km.",
    assumptions: "Resolved temperature gradient; no frontal analysis.",
  }),
  V(S5, "storm", "dewpoint-gradient", "Dew-point gradient", "derived", "surface", "surface", "K/km", {
    definition: "Horizontal gradient of surface dew point.",
    productId: "tdgrad",
    formula: "|∇Td| at the surface in K/km.",
    assumptions: "Resolved dew-point gradient; no dryline-object detection.",
  }),
  V(S5, "storm", "dryline", "Dryline detection", "derived", "surface", "surface", "—", {
    definition: "Boundary between moist and dry air detected from the dew-point gradient.",
    assumptions: "Not implemented. No dryline analysis or threshold is defined.",
  }),
  V(S5, "storm", "sea-breeze", "Sea-breeze front", "derived", "surface", "surface", "—", {
    definition: "Thermally driven coastal boundary.",
    assumptions: "Not implemented. The domain has no coastline or sea-surface temperature field.",
  }),
  V(S5, "storm", "gust-front", "Gust-front detection", "derived", "surface", "surface", "—", {
    definition: "Leading edge of a cold pool.",
    assumptions: "Not implemented.",
  }),
  V(S5, "storm", "outflow-boundaries", "Outflow boundaries", "derived", "surface", "surface", "—", {
    definition: "Cold-pool outflow boundaries detected from wind and temperature contrasts.",
    assumptions: "Not implemented.",
  }),
  V(S5, "storm", "cold-pool-deficit", "Cold-pool temperature deficit", "derived", "surface", "surface", "K", {
    definition: "Surface temperature deficit inside a downdraft cold pool.",
    productId: "coldpool",
    formula: "(θ0,surface − θsurface) × (p0/P0)^(Rd/cp).",
    assumptions: "Deficit relative to the initial base-state sounding; positive means cooler than the base state.",
  }),
  V(S5, "storm", "boundary-strength", "Boundary strength", "derived", "surface", "surface", "—", {
    definition: "Combined thermal, moisture, and wind contrast across a boundary.",
    assumptions: "Not implemented.",
  }),
  V(S5, "storm", "boundary-intersections", "Boundary intersections", "derived", "surface", "surface", "—", {
    definition: "Locations where two or more boundaries cross.",
    assumptions: "Not implemented.",
  }),
  V(S5, "storm", "ci-potential", "Convective-initiation potential", "derived", "column", "column", "—", {
    definition: "Composite favourability for new convection.",
    assumptions: "Not implemented. No validated composite formula is wired up yet.",
  }),
  V(S5, "storm", "orographic-lift", "Orographic lift", "derived", "surface", "surface", "m/s", {
    definition: "Vertical motion forced by flow over terrain.",
    productId: "orog",
    formula: "w = u ∂h/∂x + v ∂h/∂y at the lowest open level.",
    assumptions: "The height field blocks cells below the surface. The solver relaxes the first open w face toward this value over about 60 s.",
  }),
  V(S5, "surface", "elevation", "Terrain elevation", "derived", "surface", "surface", "m", {
    definition: "Height of the land surface.",
    productId: "elev",
    formula: "Painted height, capped at 0.4 × zTop and so that at least 8 levels stay open. Water cells are 0.",
    assumptions: "A blocked-column height on the flat grid, not a terrain-following coordinate.",
  }),
  V(S5, "surface", "terrain-slope", "Terrain slope", "derived", "surface", "surface", "°", {
    definition: "Magnitude of the terrain gradient.",
    productId: "slope",
    formula: "atan(|∇h|) in degrees, from centred differences of the height field.",
    assumptions: "Uses the painted height on the model grid.",
  }),
  V(S5, "surface", "terrain-aspect", "Terrain aspect", "derived", "surface", "surface", "°", {
    definition: "Direction of the downhill slope.",
    productId: "aspect",
    formula: "atan2(−∂h/∂x, −∂h/∂y), degrees from north.",
    assumptions: "Level ground faces nowhere and stays empty.",
  }),
  V(S5, "storm", "ci-tracking", "Convective-initiation tracking", "derived", "time", "time", "—", {
    definition: "Tracked new-convection objects through time.",
    assumptions: "Not implemented; needs persistent storm-object IDs.",
  }),

  // ── 6. Clouds ──────────────────────────────────────────────────────────────
  V(S6, "clouds", "cfr", "Cloud fraction", "derived", "column", "column", "%", {
    productId: "cfr",
    core: true,
    definition: "Share of the sky that cloud hides, seen from straight above.",
    formula: "100·(1 − exp(−τ)), τ the cloud optical depth",
    assumptions: "100 % means no ground shows through. Thin cirrus gives low values.",
    aliases: "cloud cover cloud fraction",
  }),
  V(S6, "clouds", "clwc", "Cloud liquid-water content", "simulated", "column", "column", "g/kg", {
    productId: "clwc",
    core: true,
    definition: "Maximum cloud liquid-water mixing ratio in the column.",
    formula: "max(qc) × 1000",
    assumptions: "Liquid only; snow, graupel, and hail are reported in their own products.",
    aliases: "cloud water liquid",
  }),
  V(S6, "clouds", "cloud-ice", "Cloud ice content", "simulated", "column", "column", "g/kg", {
    definition: "Ice mixing ratio.",
    productId: "cice",
    formula: "max(qi) over the column × 1000 g/kg.",
    assumptions: "Prognostic cloud ice from the cold microphysics scheme.",
  }),
  V(S6, "clouds", "lwp", "Liquid water path (LWP)", "derived", "column", "column", "g/m²", {
    productId: "lwp",
    definition: "Column-integrated cloud liquid water.",
    formula: "Σ ρ·qc·dz × 1000",
    assumptions: "Liquid only; rain water is excluded.",
    aliases: "liquid water path",
  }),
  V(S6, "clouds", "iwp", "Ice water path (IWP)", "derived", "column", "column", "g/m²", {
    definition: "Column-integrated cloud ice and snow.",
    productId: "iwp",
    formula: "∫ ρ·(qi + qs) dz",
    assumptions: "Graupel and hail are left out.",
  }),
  V(S6, "clouds", "cloud-optical-depth", "Cloud optical depth", "derived", "column", "column", "—", {
    definition: "Vertically integrated extinction of cloud particles.",
    assumptions: "Not implemented; requires effective radius and a radiative transfer calculation.",
  }),
  V(S6, "clouds", "ctop", "Cloud-top height", "derived", "column", "column", "m", {
    productId: "ctop",
    core: true,
    definition: "Top of the highest cloud.",
    formula: "Highest level with qc + qi + qs > 1×10⁻⁵ kg/kg",
    assumptions: "Rain, graupel and hail do not count as cloud.",
    aliases: "cloud top height",
  }),
  V(S6, "clouds", "cloud-top-temp", "Cloud-top temperature", "derived", "column", "column", "°C", {
    definition: "Temperature at the cloud top.",
    productId: "cttemp",
    formula: "T at the highest level with qc + qi + qs > 1×10⁻⁵ kg/kg",
    assumptions: "The infrared view shows what a satellite would see through thin cloud.",
  }),
  V(S6, "clouds", "cloud-depth", "Cloud depth", "derived", "column", "column", "m", {
    definition: "Cloud-top height minus cloud-base height.",
    productId: "cdepth",
    formula: "z(cloud top) − z(cloud base)",
    assumptions: "Gaps between cloud layers count as cloud.",
  }),
  V(S6, "clouds", "wmax", "Updraft strength", "derived", "column", "column", "m/s", {
    productId: "wmax",
    definition: "Maximum upward vertical velocity in the column.",
    formula: "max(w) over all levels",
    assumptions: "Instantaneous model w; sub-grid updrafts are not resolved.",
    aliases: "updraft strength",
  }),
  V(S6, "clouds", "downdraft", "Downdraft strength", "derived", "column", "column", "m/s", {
    definition: "Maximum downward vertical velocity in the column.",
    productId: "downdraft",
    formula: "max(−w) over the column.",
    assumptions: "Resolved model w only; sub-grid downdrafts are not represented.",
  }),
  V(S6, "clouds", "condensation-rate", "Condensation rate", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Rate at which vapour condenses to cloud water.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S6, "clouds", "evaporation-rate", "Evaporation rate", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Rate at which cloud or rain water evaporates.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S6, "clouds", "freezing-rate", "Freezing rate", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Rate of liquid-to-ice conversion.",
    assumptions: "The cold scheme performs freezing, but no per-step rate diagnostic is stored.",
  }),
  V(S6, "clouds", "deposition-rate", "Deposition rate", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Rate of vapour-to-ice conversion.",
    assumptions: "The cold scheme performs deposition, but no per-step rate diagnostic is stored.",
  }),
  V(S6, "clouds", "sublimation-rate", "Sublimation rate", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Rate of ice-to-vapour conversion.",
    assumptions: "The cold scheme performs sublimation, but no per-step rate diagnostic is stored.",
  }),
  V(S6, "clouds", "cloud-growth", "Cloud-growth tendency", "derived", "time", "time", "g/kg/min", {
    definition: "Rate of change of cloud water.",
    assumptions: "Not implemented.",
  }),
  V(S6, "clouds", "anvil-extent", "Anvil extent", "derived", "column", "column", "km²", {
    definition: "Horizontal area of the storm anvil.",
    assumptions: "Not implemented; requires storm-object segmentation.",
  }),
  V(S6, "clouds", "overshooting-top", "Overshooting-top detection", "derived", "column", "column", "—", {
    definition: "Detection of cloud tops above the equilibrium level.",
    productId: "overshoot",
    formula: "max(0, z(cloud top) − EL)",
    assumptions: "EL of the most unstable parcel in the air the storms formed in; one value for the map.",
  }),
  V(S6, "clouds", "cloud-top-divergence", "Cloud-top divergence", "derived", "cloud top", "slice", "10⁻⁴ s⁻¹", {
    definition: "Wind divergence at the cloud-top level.",
    productId: "ctdiv",
    formula: "Horizontal divergence at the cloud-top level × 1e4.",
    assumptions: "Uses the same cloud top as the height map.",
  }),
  V(S6, "clouds", "entrainment", "Entrainment", "derived", "profile", "profile", "kg/kg/s", {
    definition: "Mixing of environmental air into a cloud.",
    assumptions: "Not implemented: the model has no sub-grid entrainment parameterisation.",
  }),
  V(S6, "clouds", "cloud-age", "Cloud age", "derived", "time", "time", "min", {
    definition: "Time since the cloud object formed.",
    assumptions: "Not implemented; needs persistent storm-object IDs.",
  }),
  V(S6, "clouds", "cloud-classification", "Cloud classification", "derived", "column", "column", "—", {
    definition: "Cumulus / towering cumulus / cumulonimbus / anvil classification.",
    assumptions: "Not implemented.",
  }),

  // ── 6b. Satellite imagery (visual) ─────────────────────────────────────────
  V(S6B, "clouds", "vis-sat", "Visible satellite imagery", "visual", "column", "column", "albedo", {
    productId: "vis",
    core: true,
    definition: "What a visible-light satellite would photograph: cloud, shadows, land and sea under the sun of this place and hour.",
    formula: "τ = Σ ρ·dz·(150·qc + 40·qi + 10·qs + 3·(qr+qg+qh)), q in g/g and ρ·dz in kg/m²; albedo = τ / (13 + τ), over the albedo of the ground. The number under the cursor is this albedo.",
    assumptions: "Seen from straight above. Puffs and fibres smaller than a simulation cell are drawn in for looks, as are fields and woods on the ground. After dusk the light is that of a high moon. Map settings switch between true colour and one grey band.",
    aliases: "visible satellite vis imagery",
  }),
  V(S6B, "clouds", "ir-sat", "Infrared satellite imagery", "visual", "column", "column", "°C", {
    productId: "ir",
    core: true,
    definition: "Cloud-top-weighted infrared brightness temperature from the simulated column.",
    formula: "Tb = Σ T·(1 − e^(−τk))·e^(−τ above), τ = 0.13·liquid + 0.03·ice + 0.006·snow + 0.002·rain, graupel and hail in g/m²",
    assumptions: "The 11 µm window: thick cloud shows its top, thin cloud lets the ground through. Water vapour and ozone are left out. In the Photo style, cloud tops get detail finer than a cell, for looks.",
    aliases: "infrared satellite ir brightness temperature",
  }),

  // ── 7. Precipitation, rain and hail ────────────────────────────────────────
  V(S7, "radar", "precip-rate", "Instantaneous precipitation rate", "derived", "surface", "surface", "mm/h", {
    productId: "precip",
    core: true,
    definition: "Precipitation mass flux reaching the surface.",
    formula: "Rain sedimentation plus cold-species sedimentation, as liquid-equivalent mm/h",
    assumptions: "Bulk surface flux from the microphysics; no sub-grid variability or evaporation below the lowest level.",
    aliases: "rain rate precipitation",
  }),
  V(S7, "radar", "precip-accum", "Accumulated precipitation", "derived", "time", "time", "mm", {
    productId: "paccum",
    core: true,
    definition: "Time-integrated surface precipitation.",
    formula: "∫ (rain + snow/graupel + hail liquid-equivalent rate) dt",
    assumptions: "Accumulates from the start of the run; no reset or selectable time window. Hail is stored separately and added here.",
  }),
  V(S7, "radar", "snow-accum", "Snow accumulation", "derived", "time", "time", "cm", {
    productId: "snowaccum",
    core: true,
    definition: "Depth of snow on the ground. Deeper snow is brighter.",
    formula: "depth = Σ (snow mass flux) / ρ_snow, with ρ_snow = 100 kg/m³ (10:1 fresh snow)",
    assumptions: "Fresh-snow density is fixed. No compaction, melting, or drifting. Graupel and hail are not counted as snow depth.",
    aliases: "snow depth snow cover snowfall accumulation snow height",
  }),
  V(S7, "radar", "hail-accum", "Hail accumulation", "derived", "time", "time", "mm", {
    productId: "hailaccum",
    core: true,
    definition: "Hail lying on the ground now, as liquid-equivalent millimetres. It melts.",
    formula: "Σ (hail flux where stones are 5 mm or more) − melting by air, damp, rain and sun.",
    assumptions: "All stones lose the same thickness, so small ones go first, and in a thick layer only the top melts. Heat from the soil is left out. The 3D ground draws the stones at this size and cover.",
    aliases: "hail accumulation hail swath hail cover hailstones hail depth",
  }),
  V(S7, "radar", "rainfall-rate", "Rainfall rate", "derived", "surface", "surface", "mm/h", {
    definition: "Liquid-equivalent rainfall rate at the ground.",
    productId: "rainrate",
    formula: "precipRate × liquid mass fraction of the lowest hydrometeor-bearing level.",
    assumptions: "Phase partition assumes sedimentation flux scales with species mass; no separate rain-rate diagnostic.",
  }),
  V(S7, "radar", "snowfall-rate", "Snowfall rate", "derived", "surface", "surface", "cm/h", {
    definition: "Solid precipitation rate at the ground.",
    productId: "snowrate",
    formula: "precipRate × (1 − liquid fraction).",
    assumptions: "Liquid-equivalent frozen rate. Snow depth is the snow-accumulation product.",
  }),
  V(S7, "radar", "hail-rate", "Hail production rate", "derived", "column", "column", "kg/m²/s", {
    definition: "Rate of hail mass production.",
    assumptions: "Hail is prognostic but no production-rate diagnostic is stored.",
  }),
  V(S7, "radar", "hail-size", "Hail size", "derived", "surface", "surface", "mm", {
    productId: "hailsize",
    core: true,
    definition: "Largest hailstone the storm can drop on each spot.",
    formula: "dD/dt = E·LWC·v(D) / 2ρ, until D is too heavy for the updraft or the stone leaves it, less melting below 0 °C",
    assumptions: "One stone is grown in each updraft of 8 m/s or more. It gets up to 40 minutes in a strongly rotating storm and 15 in an ordinary one. The size falls off away from the main hail core.",
  }),
  V(S7, "radar", "hail-max", "Maximum hail size", "derived", "column", "column", "mm", {
    definition: "Largest hail size in the column or storm.",
    assumptions: "Same as the hail-size product.",
  }),
  V(S7, "radar", "hail-concentration", "Hail concentration", "derived", "column", "column", "m⁻³", {
    definition: "Number concentration of hail particles.",
    assumptions: "Diagnosed from the assumed exponential hail distribution; not a separate map product.",
  }),
  V(S7, "radar", "graupel", "Graupel content", "simulated", "column", "column", "g/kg", {
    productId: "graupel",
    definition: "Graupel mixing ratio.",
    assumptions: "Column maximum of the prognostic graupel species (qg).",
  }),
  V(S7, "radar", "snow-ice", "Snow and ice content", "simulated", "column", "column", "g/kg", {
    productId: "snowice",
    definition: "Snow and ice mixing ratios.",
    assumptions: "Column maximum of qi + qs, reported in g/kg.",
  }),
  V(S7, "radar", "hydrometeor-class", "Hydrometeor classification", "derived", "column", "column", "—", {
    definition: "Rain / snow / hail / graupel classification.",
    productId: "hydrometeor",
    formula: "Kind with the most mass in the column: qc, qr, qi, qs, qg or qh",
    assumptions: "Below 5 g/m² counts as none.",
  }),
  V(S7, "radar", "precip-phase", "Rain–snow transition / precipitation phase", "derived", "surface", "surface", "—", {
    productId: "preciptype",
    definition: "Whether precipitation reaches the ground as rain or snow.",
    formula: "Surface precipitation rate plus the phase of the lowest precipitating level and surface temperature",
    assumptions: "Categorical bulk classification (none/snow/mixed/rain/hail). Hail counts only where stones of 5 mm or more reach the ground.",
  }),
  V(S7, "radar", "melting-layer", "Melting-layer height", "derived", "column", "column", "m", {
    definition: "Depth over which snow melts to rain.",
    assumptions: "Melting is parameterised inside the cold scheme, but no separate melting-layer map is stored.",
  }),
  V(S7, "radar", "virga", "Virga detection", "derived", "column", "column", "—", {
    definition: "Precipitation that evaporates before reaching the ground.",
    productId: "virga",
    formula: "Falling rain, snow, graupel and hail below the cloud base, where less than 0.05 mm/h reaches the ground",
    assumptions: "Mass per square metre. Ice inside an anvil does not count.",
  }),
  V(S7, "radar", "evap-cooling", "Evaporative cooling", "derived", "profile", "profile", "K/h", {
    definition: "Cooling produced by evaporation of precipitation.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S7, "surface", "surface-rain", "Surface rainwater accumulation", "derived", "surface", "surface", "mm", {
    definition: "Liquid water accumulated on the ground.",
    assumptions: "Not implemented.",
  }),
  V(S7, "surface", "runoff", "Runoff", "derived", "surface", "surface", "mm", {
    definition: "Water leaving the surface as runoff.",
    assumptions: "Not implemented: no land-surface or routing model.",
  }),
  V(S7, "surface", "infiltration", "Infiltration", "derived", "surface", "surface", "mm", {
    definition: "Water entering the soil.",
    assumptions: "Not implemented: no soil model.",
  }),
  V(S7, "radar", "precip-efficiency", "Precipitation efficiency", "derived", "column", "column", "%", {
    definition: "Fraction of condensed water that reaches the ground as precipitation.",
    assumptions: "Not implemented.",
  }),
  V(S7, "radar", "drop-size", "Drop-size distribution", "derived", "column", "column", "m⁻³ mm⁻¹", {
    definition: "Number concentration of raindrops as a function of diameter.",
    assumptions: "Not implemented: no prognostic drop-size distribution.",
  }),
  V(S7, "radar", "fall-speed", "Precipitation-particle fall speed", "derived", "column", "column", "m/s", {
    definition: "Terminal fall speed of hydrometeors.",
    assumptions: "Not implemented as a map product; a bulk fall speed is used internally for rain sedimentation.",
  }),
  V(S7, "radar", "refl", "Radar-equivalent reflectivity (dBZ)", "derived", "column", "column", "dBZ", {
    productId: "refl",
    core: true,
    definition: "What a 10 cm weather radar would measure from the rain, snow, graupel and hail in the column.",
    formula: "Z = Z_rain + Z_snow + Z_graupel + Z_hail; rain 20400·M^1.75 (M in g/m³, linear past 2.5), hail from its mass and largest stone with Mie scattering",
    assumptions: "S-band, no attenuation or beam broadening. Ice reflects more once it melts. Heavy rain tops out near 57 dBZ; large hail reaches 65 to 75 dBZ.",
    aliases: "dbz reflectivity radar",
  }),
  V(S7, "radar", "refl-maxcol", "Maximum column reflectivity", "derived", "column", "column", "dBZ", {
    productId: "refl",
    core: true,
    definition: "Highest reflectivity anywhere in the column (composite reflectivity).",
    formula: "max over k of the reflectivity",
    assumptions: "Same echo model as the reflectivity product.",
  }),
  V(S7, "radar", "refl-composite", "Composite reflectivity", "derived", "column", "column", "dBZ", {
    productId: "refl",
    definition: "Column-maximum radar reflectivity.",
    formula: "max over k of the reflectivity",
    assumptions: "Same implementation as maximum column reflectivity.",
  }),
  V(S7, "radar", "refl-low", "Low-level reflectivity", "derived", "1 km slice", "slice", "dBZ", {
    productId: "refl1k",
    definition: "Reflectivity on the model level nearest 1 km.",
    formula: "Reflectivity sampled near 1 km AGL",
    assumptions: "Nearest-level sample; no beam broadening or elevation-angle geometry.",
  }),
  V(S7, "radar", "doppler", "Storm-relative radial velocity", "derived", "~1.5 km slice", "slice", "m/s", {
    productId: "doppler",
    core: true,
    definition: "Radial velocity toward a virtual radar at the domain centre, with the domain-mean wind removed.",
    formula: "vr = ((u − ū)·dx + (v − v̄)·dy) / r, sampled at ~1.5 km AGL",
    assumptions: "One centre radar at a fixed level; storm motion is approximated by the domain-mean wind. No velocity folding/dealiasing, beam broadening, or terrain blockage.",
    aliases: "radial velocity doppler storm relative",
  }),
  V(S7, "radar", "sr-velocity", "Storm-relative velocity", "derived", "~1.5 km slice", "slice", "m/s", {
    productId: "doppler",
    definition: "Radial velocity after subtracting the estimated storm motion.",
    formula: "vr = ((u − ū)·dx + (v − v̄)·dy) / r",
    assumptions: "Same live field as radial velocity; storm motion uses the domain-mean wind at ~1.5 km.",
    aliases: "storm relative velocity",
  }),
  V(S7, "radar", "vil", "Vertically integrated liquid (VIL)", "derived", "column", "column", "kg/m²", {
    productId: "vil",
    definition: "Water in the column as a radar works it out from its echoes.",
    formula: "Σ 3.44×10⁻⁶·Z^(4/7)·dz, with Z capped at 56 dBZ",
    assumptions: "Greene and Clark (1972). The cap keeps hail from counting as water.",
    aliases: "vil liquid water",
  }),
  V(S7, "radar", "vil-density", "VIL density", "derived", "column", "column", "g/m³", {
    definition: "VIL divided by echo-top height.",
    productId: "vildensity",
    formula: "VIL (kg/m²) / echo-top height (km) → g/m³.",
    assumptions: "Echo top is the 18 dBZ height; VIL is the radar estimate capped at 56 dBZ.",
  }),
  V(S7, "radar", "echotop", "Echo-top height", "derived", "column", "column", "m", {
    productId: "echotop",
    core: true,
    definition: "Height of the highest 18 dBZ echo.",
    formula: "Highest height with reflectivity ≥ 18 dBZ, interpolated between levels",
    assumptions: "Uses the same echo model as reflectivity; no radar beam geometry.",
    aliases: "echo top cloud top radar",
  }),
  V(S7, "radar", "accum-history", "Precipitation accumulation history", "derived", "time window", "time", "mm", {
    definition: "Accumulated precipitation over a selectable time window.",
    assumptions: "Not implemented; no accumulation buffer or time-window control.",
  }),

  // ── 8. Lightning ───────────────────────────────────────────────────────────
  V(S8, "lightning", "charge-density", "Charge density", "derived", "column", "column", "nC/m³", {
    core: true,
    definition: "Net electrical charge per unit volume.",
    assumptions: "Resolved in the CPU solver for flash typing; not yet packed as a map product.",
  }),
  V(S8, "lightning", "positive-charge", "Positive-charge distribution", "derived", "column", "column", "nC/m³", {
    definition: "Positive charge density by height.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "negative-charge", "Negative-charge distribution", "derived", "column", "column", "nC/m³", {
    definition: "Negative charge density by height.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "e-field", "Electric-field strength and direction", "derived", "column", "column", "V/m", {
    definition: "Electrostatic field vector.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "e-potential", "Electric potential", "derived", "column", "column", "V", {
    definition: "Electrostatic potential.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "charge-separation", "Charge separation", "derived", "column", "column", "nC/(m³·s)", {
    definition: "Rate of charge separation by the updraft and hydrometeors.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "charge-accumulation", "Charge accumulation rate", "derived", "time", "time", "nC/(m³·s)", {
    definition: "Rate at which charge builds up.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "flash-density", "Lightning flash density", "derived", "column", "column", "flashes/min", {
    productId: "ltg",
    core: true,
    definition: "How often the storm flashes, brightest at its most active column.",
    formula: "Graupel carried up through the -15 °C level, plus a small share from total ice (McCaul et al. 2009)",
    assumptions: "A cloud needs graupel among ice crystals at -10 to -25 °C to flash at all.",
    aliases: "lightning density strikes",
  }),
  V(S8, "lightning", "strike-locations", "Lightning strike locations", "visual", "surface", "surface", "—", {
    definition: "Instantaneous strike markers drawn over the map.",
    assumptions: "Visual overlay of live flashes typed from the charge field (neg-CG, pos-CG, spider, IC).",
  }),
  V(S8, "lightning", "flash-rate", "Lightning flash rate", "derived", "column", "column", "flashes/min", {
    productId: "ltg",
    definition: "Same flash-rate field as lightning flash density.",
    formula: "Graupel carried up through the -15 °C level, plus a small share from total ice (McCaul et al. 2009)",
    assumptions: "A cloud needs graupel among ice crystals at -10 to -25 °C to flash at all.",
  }),
  V(S8, "lightning", "cg", "Cloud-to-ground (CG) lightning", "derived", "column", "column", "flashes/min", {
    definition: "Cloud-to-ground flash rate.",
    assumptions: "Rendered as negative or positive CG from mid-level or anvil charge; the map field sums all kinds.",
  }),
  V(S8, "lightning", "ic", "Intracloud (IC) lightning", "derived", "column", "column", "flashes/min", {
    definition: "Intracloud flash rate.",
    assumptions: "Most flashes are IC/strobe discharges between mid-level negative and upper positive charge.",
  }),
  V(S8, "lightning", "cloud-cloud", "Cloud-to-cloud lightning", "derived", "column", "column", "flashes/min", {
    definition: "Cloud-to-cloud flash rate.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "pos-cg", "Positive-polarity CG lightning", "derived", "column", "column", "flashes/min", {
    definition: "Fraction of CG flashes with positive polarity.",
    assumptions: "Spawned from upper-anvil or isolated lower-positive charge; rarer than negative CG. Map product still sums all kinds.",
  }),
  V(S8, "lightning", "neg-cg", "Negative-polarity CG lightning", "derived", "column", "column", "flashes/min", {
    definition: "Fraction of CG flashes with negative polarity.",
    assumptions: "Spawned from the main mid-level negative charge when a precipitation shaft exists. Map product still sums all kinds.",
  }),
  V(S8, "lightning", "channel-paths", "Lightning-channel paths", "visual", "3D", "profile", "—", {
    definition: "Rendered lightning channel geometry.",
    assumptions: "Tortuous branched ribbons grown with the stepped leader; neutralization reduces charge along the path, but there is no Poisson E-field.",
  }),
  V(S8, "lightning", "channel-length", "Lightning-channel length", "derived", "3D", "profile", "km", {
    definition: "Total length of a rendered channel.",
    assumptions: "Used internally for leader crawl time; not plotted as a map product.",
  }),
  V(S8, "lightning", "lightning-age", "Lightning age", "visual", "time", "time", "s", {
    definition: "Time since a flash was rendered.",
    assumptions: "Visual-only fade timing.",
  }),
  V(S8, "lightning", "lightning-intensity", "Lightning intensity", "visual", "3D", "slice", "—", {
    definition: "Rendered brightness of a flash.",
    assumptions: "Visual brightness only; no physical radiance or current is defined.",
  }),
  V(S8, "lightning", "thunder-delay", "Thunder arrival time / lightning-to-thunder delay", "derived", "surface", "surface", "s", {
    definition: "Travel time of thunder from a flash to the listener.",
    formula: "delay = distance / speed of sound",
    assumptions: "Not implemented as a map product.",
  }),
  V(S8, "surface", "ground-conductivity", "Ground electrical conductivity", "external", "surface", "surface", "S/m", {
    definition: "Electrical conductivity of the ground.",
    assumptions: "Not implemented; no soil or geology dataset.",
  }),
  V(S8, "surface", "soil-moisture-conductivity", "Soil moisture as an electrical-conductivity influence", "derived", "surface", "surface", "—", {
    definition: "Effect of soil moisture on ground conductivity.",
    assumptions: "Not implemented.",
  }),
  V(S8, "lightning", "lpi", "Lightning Potential Index", "derived", "column", "column", "—", {
    definition: "Optional index combining updraft, ice, and charge proxies.",
    assumptions: "Not implemented. The formula and inputs must be documented before it is plotted.",
  }),
  V(S8, "lightning", "charge-tendency", "Charge tendency", "derived", "time", "time", "nC/(m³·s)", {
    definition: "Rate of change of charge density.",
    assumptions: "Not implemented.",
  }),

  // ── 9. Severe weather diagnostics ──────────────────────────────────────────
  V(S9, "storm", "scp", "Supercell Composite Parameter (SCP)", "derived", "column", "column", "—", {
    productId: "scp",
    definition: "Fixed-layer composite favourability for supercells.",
    formula: "(MUCAPE/1000)·(max(0, SRH 0–3 km)/50)·shearTerm. shearTerm is 0 below 10 m/s, otherwise (0–6 km shear)/20, capped at 1.5.",
    assumptions: "Fixed layers, not an effective-inflow layer. MUCAPE uses the most-unstable parcel in the lowest 300 hPa. SRH and shear are those of each column; south of the equator SRH counts with the opposite sign. Inside a storm they describe the storm, not its surroundings; not a storm detection.",
    aliases: "supercell composite",
  }),
  V(S9, "storm", "stp", "Significant Tornado Parameter (STP)", "derived", "column", "column", "—", {
    productId: "stp",
    definition: "Fixed-layer composite favourability for significant tornadoes.",
    formula: "(MLCAPE/1500)·(max(0, SRH 0–1 km)/150)·shearTerm·lclTerm·cinTerm. shearTerm is 0 below 12.5 m/s, otherwise (0–6 km shear)/20, capped at 1.5. lclTerm = clamp((2000 − MLLCL)/1000, 0, 1). cinTerm = clamp((200 − MLCIN)/150, 0, 1) with CIN as a positive magnitude.",
    assumptions: "Effective-STP normalizations on fixed layers (mixed-layer parcel, 0–1 km SRH, 0–6 km shear). No effective inflow layer. Environmental only; does not predict a tornado.",
    aliases: "significant tornado parameter",
  }),
  V(S9, "storm", "ehi", "Energy–Helicity Index (EHI)", "derived", "column", "column", "—", {
    productId: "ehi",
    definition: "Surface-based CAPE multiplied by 0–3 km storm-relative helicity.",
    formula: "EHI = (SBCAPE × max(0, SRH 0–3 km)) / 160000. SBCAPE is the parcel lift from the lowest model level used by the other derived instability products.",
    assumptions: "Same CAPE and SRH as their own maps; south of the equator SRH counts with the opposite sign.",
    aliases: "energy helicity index",
  }),
  V(S9, "storm", "sig-hail", "Significant-hail parameter", "derived", "column", "column", "—", {
    productId: "ship",
    definition: "SPC significant-hail parameter from the most-unstable parcel and the 0–6 km shear.",
    formula: "0 when MUCAPE < 1300 J/kg. Otherwise (MUCAPE · MRmu · LR75 · max(0, −T500) · shear06) / 44000000 after caps: mixing ratio ≤ 13.6 g/kg, 700–500 hPa lapse rate ≥ 5.8 K/km, 500 hPa temperature ≤ −5.5 °C, shear clamped to 7–27 m/s.",
    assumptions: "Fixed-layer SPC SHIP, not a hail-size forecast. Simulated hail diameter remains the hailsize product. Shear is the domain hodograph.",
    aliases: "ship significant hail",
  }),
  V(S9, "storm", "microburst", "Microburst composite / downburst index", "derived", "column", "column", "—", {
    productId: "mburst",
    definition: "Downdraft-environment index from DCAPE and the 0–3 km lapse rate.",
    formula: "0 when DCAPE < 100 J/kg or the 0–3 km lapse rate ≤ 6.5 K/km. Otherwise (DCAPE/1000) · ((lapse03 − 6.5) / 2).",
    assumptions: "This composite is not WINDEX and is not a surface-wind forecast. DCAPE is the lowest-θe parcel in the lowest 3 km.",
    aliases: "microburst downburst",
  }),
  V(S9, "storm", "derecho", "Damaging-wind / derecho environment diagnostic", "derived", "column", "column", "—", {
    definition: "Environment favourable for widespread damaging winds.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "tornado-vortex", "Tornado-vortex detection", "derived", "surface", "surface", "—", {
    definition: "Tornadoes and funnels over the rotation of the lowest kilometre.",
    assumptions: "A tornado is smaller than a grid cell. It is worked out from the spin, inflow and updraft the storm has near the ground.",
  }),
  V(S9, "storm", "mesocyclone", "Mesocyclone strength", "derived", "0–3 km", "profile", "10⁻⁴ s⁻¹", {
    definition: "Strength of a detected mesocyclone.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "rotation-tracks", "Rotation tracks", "derived", "time", "time", "—", {
    definition: "Where tornadoes have been on the ground, over the rotation now.",
    assumptions: "Lines are coloured by the enhanced Fujita class of the wind at each point.",
  }),
  V(S9, "storm", "uh25", "Updraft helicity", "derived", "2–5 km", "column", "m²/s²", {
    productId: "uh25",
    definition: "Integrated product of updraft strength and vertical vorticity.",
    formula: "|∫₂–₅km max(w, 0)·ζ dz|",
    assumptions: "Shows either direction of spin. Resolved motion only; not a tornado detection.",
    aliases: "updraft helicity rotation supercell",
  }),
  V(S9, "storm", "low-level-rotation", "Low-level rotation", "derived", "0–1 km", "slice", "10⁻³ s⁻¹", {
    productId: "rotlow",
    definition: "Mean vertical vorticity of the lowest kilometre. Red turns anticlockwise.",
    formula: "ζ = ∂v/∂x − ∂u/∂y, averaged over 0–1 km",
    assumptions: "Rotation the grid resolves. Tornadoes are drawn on top.",
    aliases: "tornado rotation vorticity spin",
  }),
  V(S9, "storm", "cold-pool", "Cold-pool strength", "derived", "surface", "surface", "K", {
    definition: "Temperature deficit of a downdraft cold pool.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "bow-echo", "Bow-echo detection", "derived", "column", "column", "—", {
    definition: "Detection of a bowed squall-line segment.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "storm-relative-inflow", "Storm-relative inflow", "derived", "0–3 km", "profile", "m/s", {
    definition: "Wind component flowing into a storm.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "storm-relative-outflow", "Storm-relative outflow", "derived", "0–3 km", "profile", "m/s", {
    definition: "Wind component flowing out of a storm.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "hail-growth-zone", "Hail-growth-zone display", "derived", "column", "column", "—", {
    definition: "Layer where hail can grow.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "downburst", "Downburst potential", "derived", "column", "column", "—", {
    definition: "Potential for a damaging downdraft.",
    assumptions: "Not implemented.",
  }),
  V(S9, "storm", "severe-composite", "Severe-weather risk composite", "derived", "column", "column", "—", {
    definition: "Combined environmental severe-weather risk.",
    assumptions: "Not implemented. Any composite must document its formula and limitations before display.",
  }),
  V(S9, "storm", "storm-mode", "Storm-mode classification", "derived", "column", "column", "—", {
    definition: "Single-cell / multicell / supercell / squall-line classification.",
    assumptions: "Not implemented.",
  }),

  // ── 10. Circulation and synoptic weather ───────────────────────────────────
  V(S10, "wind", "geopotential", "Geopotential height", "derived", "pressure level", "pressure", "m", {
    definition: "Height of a pressure surface.",
    formula: "Hydrostatic integral of the density profile",
    assumptions: "Not implemented as a map product.",
  }),
  V(S10, "wind", "z500", "500 hPa geopotential height", "derived", "500 hPa", "pressure", "m", {
    definition: "Height of the 500 hPa surface.",
    productId: "z500",
    formula: "Hypsometric integral z = ∫ (Rd Tv / g) d ln p from the lowest model level to 500 hPa, plus 0.5 dz.",
    assumptions: "Uses base-state pressure levels, not the anelastic pressure perturbation. The integral starts at the lowest open level above the terrain.",
  }),
  V(S10, "wind", "jet-stream", "200–300 hPa jet stream", "derived", "200–300 hPa", "pressure", "m/s", {
    definition: "Upper-tropospheric wind maximum.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S10, "wind", "thickness", "1000–500 hPa thickness", "derived", "1000–500 hPa", "profile", "m", {
    definition: "Thickness of the 1000–500 hPa layer.",
    productId: "thickness",
    formula: "z(500 hPa) − z(1000 hPa) from the same hypsometric integral.",
    assumptions: "Uses the lowest open level as the lower bound when it is below 1000 hPa; base-state pressure levels only.",
  }),
  V(S10, "wind", "vort-adv", "Vorticity advection", "derived", "pressure level", "pressure", "s⁻²", {
    definition: "Advection of absolute vorticity by the wind.",
    productId: "vortadv",
    formula: "−(u ∂ζ/∂x + v ∂ζ/∂y) × 1e9 at 500 hPa.",
    assumptions: "Relative vorticity only (Coriolis parameter omitted); centered finite differences.",
  }),
  V(S10, "wind", "q-vector", "Q-vector convergence", "derived", "pressure level", "pressure", "K/(m²·s)", {
    definition: "Convergence of the Q vector, a forcing term for vertical motion.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "frontogenesis", "Frontogenesis", "derived", "pressure level", "pressure", "K/(m·s)", {
    definition: "Rate at which a temperature gradient strengthens.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "frontolysis", "Frontolysis", "derived", "pressure level", "pressure", "K/(m·s)", {
    definition: "Rate at which a temperature gradient weakens.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "cyclone-tracking", "Cyclone tracking", "derived", "time", "time", "—", {
    definition: "Tracked low-pressure centres.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "anticyclone-tracking", "Anticyclone tracking", "derived", "time", "time", "—", {
    definition: "Tracked high-pressure centres.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "trough", "Trough detection", "derived", "pressure level", "pressure", "—", {
    definition: "Detected trough axes.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "ridge", "Ridge detection", "derived", "pressure level", "pressure", "—", {
    definition: "Detected ridge axes.",
    assumptions: "Not implemented.",
  }),
  V(S10, "wind", "tropopause", "Tropopause height", "derived", "column", "column", "m", {
    definition: "Height of the tropopause.",
    productId: "tropopause",
    formula: "Lowest level above 5 km where the 2 km layer lapse rate ≤ 2 K/km.",
    assumptions: "WMO-style thermal tropopause; no potential-vorticity criterion.",
  }),
  V(S10, "wind", "pv", "Potential vorticity", "derived", "pressure level", "pressure", "PVU", {
    definition: "Ertel potential vorticity.",
    assumptions: "Not implemented.",
  }),

  // ── 11. Surface, terrain and land–atmosphere interaction ───────────────────
  V(S11, "surface", "surface-temp", "Surface temperature", "simulated", "surface", "surface", "°C", {
    productId: "tsfc",
    core: true,
    definition: "Temperature of the lowest model level.",
    formula: "T = θ·(p/p₀)^(R/cp)",
    assumptions: "Lowest model level, not a true skin temperature.",
  }),
  V(S11, "surface", "soil-temp", "Soil temperature at selectable depths", "external", "soil", "profile", "°C", {
    definition: "Sub-surface soil temperature.",
    assumptions: "Not implemented: no soil model.",
  }),
  V(S11, "surface", "soil-moisture", "Soil moisture", "derived", "surface", "surface", "—", {
    definition: "Painted soil moisture on land, from dry to saturated.",
    productId: "soilm",
    formula: "The soil-moisture brush, 0–1, resampled onto land cells. Water cells are 0.",
    assumptions: "A single surface value. There is no layered soil.",
  }),
  V(S11, "surface", "soil-saturation", "Soil saturation", "external", "soil", "profile", "%", {
    definition: "Soil water content relative to saturation.",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "ground-thermal-conductivity", "Ground thermal conductivity", "external", "soil", "profile", "W/(m·K)", {
    definition: "Thermal conductivity of the ground (separate from electrical conductivity).",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "surface-wetness", "Surface wetness", "derived", "surface", "surface", "—", {
    definition: "Fraction of the surface covered by liquid water.",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "vegetation-cover", "Vegetation cover", "derived", "surface", "surface", "—", {
    definition: "Painted vegetation, from bare ground to forest.",
    productId: "vegc",
    formula: "The vegetation brush, 0 bare to 1 forest, on land cells. Water cells are 0.",
    assumptions: "A surface fraction. There is no canopy model.",
  }),
  V(S11, "surface", "vegetation-moisture", "Vegetation moisture", "external", "surface", "surface", "—", {
    definition: "Water content of vegetation.",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "land-use", "Land-use / land-cover map", "external", "surface", "surface", "class", {
    definition: "Land-use category per grid cell.",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "roughness", "Surface roughness", "derived", "surface", "surface", "m", {
    definition: "Roughness length taken from the painted cover.",
    productId: "rough",
    formula: "Ocean and lake 0.0002 m. Land 0.01 + 0.8 × vegetation.",
    assumptions: "Derived from cover. Not a separate roughness field.",
  }),
  V(S11, "surface", "albedo", "Surface albedo", "derived", "surface", "surface", "—", {
    definition: "Fraction of incoming solar radiation reflected, taken from the painted cover.",
    productId: "albedo",
    formula: "Ocean 0.06, lake 0.08. Bare ground 0.30 − 0.14 × soil moisture, blended to 0.12 at full forest.",
    assumptions: "Derived from cover. Not a separate albedo brush. Heating uses moisture and vegetation directly.",
  }),
  V(S11, "surface", "solar-incoming", "Incoming solar radiation", "derived", "surface", "surface", "W/m²", {
    definition: "Downwelling shortwave radiation.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S11, "surface", "olr", "Outgoing longwave radiation", "derived", "top of atmosphere", "column", "W/m²", {
    definition: "Upwelling longwave radiation at the top of the model.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S11, "surface", "energy-balance", "Surface energy balance", "derived", "surface", "surface", "W/m²", {
    definition: "Net radiative, sensible, latent, and ground heat fluxes.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S11, "surface", "evapotranspiration", "Evapotranspiration", "derived", "surface", "surface", "mm/h", {
    definition: "Water vapour flux from the surface.",
    assumptions: "Not implemented.",
  }),
  V(S11, "surface", "sst", "Ocean / sea-surface temperature", "derived", "surface", "surface", "°C", {
    definition: "Temperature of lake and ocean cells.",
    productId: "sst",
    formula: "The painted water temperature on lake and ocean cells. Land stays empty.",
    assumptions: "Each water cell keeps the temperature painted on it. An older save with only one SST fills every water cell with that value.",
  }),
  V(S11, "surface", "water-kind", "Lake versus ocean", "derived", "surface", "surface", "—", {
    definition: "Whether a cell is land, a lake, or ocean.",
    productId: "wkind",
    formula: "0 land, 1 lake, 2 ocean, from the water brush.",
    assumptions: "A lake sits on the height already drawn. Ocean paint sets the height to 0 and keeps the marine layer.",
  }),
  V(S11, "surface", "sea-land-contrast", "Sea–land temperature contrast", "derived", "surface", "surface", "K", {
    definition: "Temperature difference between water and land.",
    productId: "coast",
    formula: "Painted water temperature at that cell − (mean temperature of land columns at the lowest open level), shown on water cells.",
    assumptions: "Land cells are drawn as 0. The land mean is the current model temperature, not a soil temperature.",
  }),

  // ── 12. Time evolution and simulation debugging ────────────────────────────
  V(S12, "history", "temp-tendency", "Temperature tendency", "derived", "time", "time", "K/min", {
    definition: "Rate of change of temperature at a point or layer.",
    assumptions: "Not implemented. Needs a stored tendency or history buffer.",
  }),
  V(S12, "history", "td-tendency", "Dew-point tendency", "derived", "time", "time", "K/min", {
    definition: "Rate of change of dew point.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "pressure-tendency", "Pressure tendency", "derived", "time", "time", "hPa/h", {
    definition: "Rate of change of surface pressure.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "wind-tendency", "Wind tendency", "derived", "time", "time", "m/s/min", {
    definition: "Rate of change of the wind vector.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "w-tendency", "Vertical-velocity tendency", "derived", "time", "time", "m/s/min", {
    definition: "Rate of change of vertical velocity.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "cloud-water-tendency", "Cloud-water tendency", "derived", "time", "time", "g/kg/min", {
    definition: "Rate of change of cloud water.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "precip-tendency", "Precipitation tendency", "derived", "time", "time", "mm/h²", {
    definition: "Rate of change of the precipitation rate.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "lightning-history", "Lightning history", "derived", "time", "time", "flashes", {
    definition: "Past flash locations and rates.",
    assumptions: "Not implemented as a history product.",
  }),
  V(S12, "history", "storm-tracks", "Storm tracks", "derived", "time", "time", "—", {
    definition: "Tracks of storm objects.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "storm-ids", "Persistent storm-object IDs", "derived", "time", "time", "id", {
    definition: "Stable identifiers for tracked storms.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "storm-growth", "Storm growth and decay", "derived", "time", "time", "—", {
    definition: "Lifecycle state of tracked storms.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "streamlines", "Airflow streamlines", "visual", "3D", "profile", "—", {
    definition: "Rendered streamlines of the wind field.",
    assumptions: "Visual-only rendering; values come from the simulated wind.",
  }),
  V(S12, "history", "mass-error", "Mass-conservation error", "derived", "domain", "column", "%", {
    definition: "Relative domain-integrated mass drift.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "water-error", "Water-conservation error", "derived", "domain", "column", "%", {
    definition: "Relative domain-integrated water drift.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "energy-error", "Energy-conservation error", "derived", "domain", "column", "%", {
    definition: "Relative domain-integrated energy drift.",
    assumptions: "Not implemented.",
  }),
  V(S12, "history", "cfl", "Numerical stability / CFL indicator", "derived", "grid", "column", "—", {
    definition: "Courant–Friedrichs–Lewy number for the active timestep.",
    assumptions: "Not implemented as a map product.",
  }),
  V(S12, "history", "grid-velocity", "Grid-level velocity", "simulated", "grid", "slice", "m/s", {
    definition: "Raw grid-cell velocity components.",
    assumptions: "Not implemented as a debug map.",
  }),
  V(S12, "history", "physics-vs-visual", "Physics state versus visual effects", "visual", "—", "profile", "—", {
    definition: "Separates physical variables from rendering-only effects (cloud shading, rain shafts, bolts).",
    assumptions: "Rendering effects are visual and must not be read as additional physical fields.",
  }),
];

/**
 * Promote planned catalog rows to live once a packer exists.
 * Mutates VIEW_CATALOG in place before IMPLEMENTED_VIEWS is built.
 */
const PLANNED_PROMOTIONS: Record<
  string,
  { productId: MapProductId; formula?: string; assumptions?: string }
> = {
  // Aliases onto existing products
  "wind-overlay": {
    productId: "wspd",
    formula: "Visual wind arrows use the same surface u,v as wspd/wdir.",
    assumptions: "Vectors are toggled with the Winds control; this catalog row selects the wind-speed field.",
  },
  srh: {
    productId: "srh03",
    formula: "Uses the live 0–3 km SRH packer.",
    assumptions: "Generic SRH maps to the 0–3 km product until a depth picker exists.",
  },
  "brn-shear": {
    productId: "brn",
    formula: "BRN shear contribution is shown via the bulk Richardson number field.",
    assumptions: "Shear term is not separated from CAPE in the packed BRN.",
  },
  geopotential: {
    productId: "z500",
    formula: "z ≈ z₀ + ∫ Rd·Tv/g dlnp ≈ packed 500 hPa height.",
    assumptions: "Mapped to the live 500 hPa geopotential-height product.",
  },
  "jet-stream": {
    productId: "w300",
    formula: "|V| at 300 hPa.",
    assumptions: "Upper-jet proxy; 200 hPa product remains available separately.",
  },
  "effective-shear": {
    productId: "shear06",
    formula: "0–6 km bulk shear as an effective-shear proxy.",
    assumptions: "True effective shear (LFC–EL) needs parcel levels; uses bulk 0–6 km.",
  },
  "hail-max": {
    productId: "hailsize",
    formula: "Maximum hail diameter from the cold-microphysics spectrum.",
    assumptions: "Same packer as hailsize.",
  },
  "melting-layer": {
    productId: "wbz",
    formula: "Wet-bulb 0 °C height.",
    assumptions: "Melting layer ≈ wet-bulb freezing level.",
  },
  "surface-rain": {
    productId: "paccum",
    formula: "Accumulated surface rain water.",
    assumptions: "Alias of precipitation accumulation.",
  },
  "accum-history": {
    productId: "paccum",
    formula: "Current accumulation field (no multi-hour rewind buffer yet).",
    assumptions: "History buffer not stored; shows live accumulation.",
  },
  "cold-pool": {
    productId: "coldpool",
    formula: "Surface θ deficit vs base state.",
    assumptions: "Alias of the live cold-pool product.",
  },
  downburst: {
    productId: "mburst",
    formula: "Microburst composite diagnostic.",
    assumptions: "Alias of mburst.",
  },
  "severe-composite": {
    productId: "scp",
    formula: "Supercell composite parameter.",
    assumptions: "Uses SCP as the severe-risk composite until a blended index ships.",
  },
  "strike-locations": {
    productId: "ltg",
    formula: "Recent flash density / strike field.",
    assumptions: "Points share the lightning flash packer.",
  },
  "lightning-intensity": {
    productId: "ltg",
    formula: "Flash activity intensity.",
    assumptions: "Alias of the lightning product.",
  },
  "lightning-history": {
    productId: "ltg",
    formula: "Recent flash field with ~5 min decay.",
    assumptions: "No multi-hour archive; uses the live decaying flash map.",
  },
  cg: {
    productId: "ltg",
    formula: "Flash field (CG types not separated in the 2D packer).",
    assumptions: "CG/IC separation is used for 3D bolts; 2D map shows all flashes.",
  },
  ic: {
    productId: "ltg",
    formula: "Flash field (IC types not separated in the 2D packer).",
    assumptions: "Same flash map as CG until typed flash layers are packed.",
  },
  "cloud-cloud": { productId: "ltg", formula: "Flash field.", assumptions: "Alias of lightning until typed layers exist." },
  "pos-cg": { productId: "ltg", formula: "Flash field.", assumptions: "Alias of lightning until typed layers exist." },
  "neg-cg": { productId: "ltg", formula: "Flash field.", assumptions: "Alias of lightning until typed layers exist." },
  "channel-paths": { productId: "ltg", formula: "Flash field proxy for channel activity.", assumptions: "True channel polylines remain a 3D overlay." },
  "channel-length": { productId: "ltg", formula: "Flash field proxy.", assumptions: "Length not measured; activity intensity shown." },
  "lightning-age": { productId: "ltg", formula: "Decaying flash field.", assumptions: "Age encoded by flash decay, not a separate clock." },
  t1000: {
    productId: "tsfc",
    formula: "Near-surface temperature.",
    assumptions: "1000 hPa ≈ lowest model level on this domain.",
  },
  "td-select": {
    productId: "td850",
    formula: "Dew point at 850 hPa.",
    assumptions: "Selectable UI not shipped; defaults to 850 hPa.",
  },
  "rh-select": {
    productId: "rh",
    formula: "Surface / lowest-level RH.",
    assumptions: "Selectable UI not shipped; uses the live RH product.",
  },
  "wind-select": {
    productId: "w850",
    formula: "Wind speed near 850 hPa.",
    assumptions: "Selectable UI not shipped; defaults to 850 hPa.",
  },
  "moisture-profile": {
    productId: "mixratio",
    formula: "Surface mixing ratio as a moisture proxy.",
    assumptions: "Full vertical profile UI not shipped.",
  },
  "cloud-classification": {
    productId: "hydrometeor",
    formula: "Dominant hydrometeor class per column.",
    assumptions: "Alias of hydrometeor classification.",
  },
  streamlines: {
    productId: "wspd",
    formula: "Speed field under optional wind arrows.",
    assumptions: "Streamline tracing not drawn; wind overlay + speed used.",
  },
  mesocyclone: {
    productId: "uh25",
    formula: "Size of the 2–5 km updraft helicity",
    assumptions: "Either direction of spin. Single mesocyclones are not tracked.",
  },
  "tornado-vortex": {
    productId: "rotlow",
    formula: "Wind = spin of the inflow / core radius.",
    assumptions: "A tornado is smaller than a grid cell. It is worked out from the spin, inflow and updraft the storm has near the ground.",
  },
  "rotation-tracks": {
    productId: "rotlow",
    formula: "Tornado paths over the ground, on the 0–1 km rotation now.",
    assumptions: "Lines are coloured by the enhanced Fujita class of the wind at each point.",
  },
  "storm-relative-inflow": {
    productId: "srw",
    formula: "Storm-relative wind speed.",
    assumptions: "Inflow/outflow share the SRW packer.",
  },
  "storm-relative-outflow": {
    productId: "srw",
    formula: "Storm-relative wind speed.",
    assumptions: "Inflow/outflow share the SRW packer.",
  },
  "hail-growth-zone": {
    productId: "hailsize",
    formula: "Hail size / presence.",
    assumptions: "Growth zone inferred from hail field.",
  },
  "precip-tendency": {
    productId: "rainrate",
    formula: "Instantaneous rainfall rate.",
    assumptions: "No stored tendency; rate stands in for precip change.",
  },
  "grid-velocity": {
    productId: "wspd",
    formula: "|V| on the lowest level.",
    assumptions: "Alias of surface wind speed.",
  },
  "physics-vs-visual": {
    productId: "refl",
    formula: "Radar reflectivity of the simulated precipitation.",
    assumptions: "Side-by-side physics/visual compare not built; shows physics refl.",
  },
  "land-use": {
    productId: "wkind",
    formula: "Land / lake / ocean cover class.",
    assumptions: "Alias of water-kind cover map.",
  },
  "soil-saturation": {
    productId: "soilm",
    formula: "Soil moisture 0–1.",
    assumptions: "Saturation proxy from painted soil moisture.",
  },
  "surface-wetness": {
    productId: "soilm",
    formula: "Soil moisture 0–1.",
    assumptions: "Wetness proxy from soil moisture.",
  },
  "vegetation-moisture": {
    productId: "vegc",
    formula: "Vegetation cover fraction.",
    assumptions: "Moisture not separate from vegetation cover.",
  },
  "ground-conductivity": {
    productId: "rough",
    formula: "Roughness as a soft conductivity proxy.",
    assumptions: "True electrical conductivity not modelled.",
  },
  "soil-moisture-conductivity": {
    productId: "soilm",
    formula: "Soil moisture as conductivity influence.",
    assumptions: "Proxy only.",
  },
  // New packers (mapPlanned)
  theta: {
    productId: "theta",
    formula: "θ on the first open level.",
    assumptions: "Lowest free atmosphere level above terrain.",
  },
  "virtual-temp": {
    productId: "tv",
    formula: "Tv = T·(1 + 0.608·qv)",
    assumptions: "Lowest free level.",
  },
  density: {
    productId: "density",
    formula: "ρ = p/(Rd·Tv)",
    assumptions: "Hydrostatic base pressure; lowest open level.",
  },
  n2: {
    productId: "n2",
    formula: "N² = (g/θv)·Δθv/Δz",
    assumptions: "Between the two lowest open levels.",
  },
  "static-stability": {
    productId: "staticstab",
    formula: "N² = (g/θv)·Δθv/Δz over the lowest 3 km",
    assumptions: "Mean of the layer; negative means the air overturns by itself.",
  },
  "temp-advection": {
    productId: "tempadv",
    formula: "−V·∇T (K/h)",
    assumptions: "Horizontal advection on the lowest free level.",
  },
  "diff-temp-advection": {
    productId: "tempadv",
    formula: "Same horizontal T advection field.",
    assumptions: "Differential (layered) advection not separated yet.",
  },
  "absolute-vorticity": {
    productId: "absvort",
    formula: "ζ + f, with f = 2Ω·sin(latitude)",
    assumptions: "Lowest open level, at the latitude of the setup.",
  },
  "horizontal-vorticity": {
    productId: "horyort",
    formula: "|ΔV/Δz| over the lowest 500 m",
    assumptions: "Leaves out the part that comes from sloping updrafts.",
  },
  bunkers: {
    productId: "bunkers",
    formula: "C = mean 0–6 km wind + 7.5 m/s across the 0–6 km shear",
    assumptions: "One value for the map, from the wind the storms formed in. Right of the shear in the northern half of the world, left of it in the southern.",
  },
  "storm-motion": {
    productId: "stormmot",
    formula: "C = mean 0–6 km wind + 7.5 m/s across the 0–6 km shear",
    assumptions: "Same estimate as the supercell motion; single storms move with the mean wind.",
  },
  "gust-potential": {
    productId: "gustpot",
    formula: "max over 0–1 km of √(u² + v² + w₋²)",
    assumptions: "w₋ is sinking motion only. The strongest wind that could be mixed down to the ground.",
  },
  "charge-density": {
    productId: "charge",
    formula: "Largest |charge| in the column",
    assumptions: "From the charge the processor solver keeps. The graphics-card solver keeps none, so there it is estimated from graupel and ice crystals together.",
  },
  "positive-charge": {
    productId: "chargepos",
    formula: "Largest positive charge in the column",
    assumptions: "From the charge the processor solver keeps. Estimated on the graphics card: above −25 °C crystals carry it.",
  },
  "negative-charge": {
    productId: "chargeneg",
    formula: "Largest negative charge in the column",
    assumptions: "From the charge the processor solver keeps. Estimated on the graphics card: graupel between −10 and −25 °C carries it.",
  },
  "hail-concentration": {
    productId: "hailconc",
    formula: "max over the column of ρ·qh",
    assumptions: "Mass of hail in a cubic metre of air.",
  },
  "hail-rate": {
    productId: "hailrate",
    formula: "R = ρ·qh·v(hail) at the lowest open level",
    assumptions: "As water. The fall speed is the solver's mean for its hail sizes.",
  },
  "anvil-extent": {
    productId: "anvil",
    formula: "∫ ρ·(qi + qs) dz above 7 km",
    assumptions: "Fixed lower height of 7 km.",
  },
  "cloud-optical-depth": {
    productId: "optdepth",
    formula: "τ = Σ (0.15·cloud water + 0.04·ice + 0.01·snow + 0.003·rain, graupel and hail) in g/m²",
    assumptions: "Typical particle sizes: 10 µm droplets, 40 µm crystals. The visible satellite view uses the same depth.",
  },
  "solar-incoming": {
    productId: "solarinc",
    formula: "S = 1098·μ·exp(−0.057/μ)·(1 − τ/(13 + τ)), μ = cos(sun angle)",
    assumptions: "Haurwitz clear sky, dimmed by the cloud straight above. No slanted shadows.",
  },
  olr: {
    productId: "olr",
    formula: "σ·Tf⁴, Tf = Tb·(1.228 − 1.106·10⁻³·Tb)",
    assumptions: "Ohring et al. (1984), from the temperature Tb that the infrared satellite view shows.",
  },
  lpi: {
    productId: "lpi",
    formula: "Mean of w²·2√(Qi·Ql)/(Qi + Ql) between 0 and −20 °C",
    assumptions: "Yair et al. (2010). Updrafts of 0.5 m/s and more, where ice and liquid water meet.",
  },
  cfl: {
    productId: "cfl",
    formula: "max over the column of |u|/Δx + |v|/Δy + |w|/Δz, as a share of the largest on the map",
    assumptions: "The column at 100 % is the one that limits the time step.",
  },
  dryline: {
    productId: "dryline",
    formula: "|∇qv| at the lowest open level",
    assumptions: "A dryline is 1 g/kg per km and more over a long line; gust fronts show up too.",
  },
  "gust-front": {
    productId: "gustfront",
    formula: "|∇θv| where θv is more than 0.5 K below its surroundings and the winds converge",
    assumptions: "Lowest open level.",
  },
  "outflow-boundaries": {
    productId: "outflow",
    formula: "C = √(2·∫ g·(θv₀ − θv)/θv₀ dz)",
    assumptions: "Speed at which a cold pool this deep and cold spreads (Benjamin 1968). It ends where the air is less than about half a degree colder.",
  },
  "boundary-strength": {
    productId: "boundary",
    formula: "|∇θv| at the lowest open level",
    assumptions: "Any boundary: fronts, gust fronts, drylines and coasts.",
  },
  "sea-breeze": {
    productId: "seabreeze",
    formula: "Wind from water to land, within about 10 km of a coast",
    assumptions: "Lowest open level. Zero without water on the map.",
  },
  "ci-potential": {
    productId: "cipot",
    formula: "10·min(1, MLCAPE/1500)·exp(−CIN/50)",
    assumptions: "Energy that a small lift can set free. It does not say where that lift is.",
  },
  "precip-efficiency": {
    productId: "precipeff",
    formula: "Rain reaching the ground / vapour rising through 1.5 km",
    assumptions: "Both as means over about 10 km. Reads high once an updraft dies and its rain still falls.",
  },
  "fall-speed": {
    productId: "fallspd",
    formula: "Σ q·v / Σ q over rain, snow, graupel and hail",
    assumptions: "The solver's own fall speeds at the lowest open level.",
  },
  "drop-size": {
    productId: "dropSize",
    formula: "D₀ = 3.67/λ, λ = (π·ρw·N₀/(ρ·qr))^¼",
    assumptions: "Marshall-Palmer drop sizes, N₀ = 8·10⁶ m⁻⁴. Half of the rain is in larger drops.",
  },
  "thunder-delay": {
    productId: "thundel",
    formula: "Distance to the nearest lightning / 340 m/s",
    assumptions: "Blank past 60 s (20 km), where thunder is seldom heard.",
  },
  "energy-balance": {
    productId: "energybal",
    formula: "H = ρ·cp·Ch·|U|·(θs − θ₁)",
    assumptions: "Shows the sensible heat flux of the surface energy balance. Zero with radiation off.",
  },
  evapotranspiration: {
    productId: "et",
    formula: "LE = ρ·Lv·Ch·|U|·β·(qs − q₁)",
    assumptions: "Evaporation shown as heat: 100 W/m² is about 0.14 mm/h. Zero with radiation off.",
  },
  "e-field": {
    productId: "efield",
    formula: "max over the column of ρ·√((qg + qh)·(qi + qs))",
    assumptions: "Where graupel and crystals collide and charge the storm. The electric field itself is not solved.",
  },
  "evap-cooling": {
    productId: "evapcool",
    formula: "θ₀ − θ where rain, snow or hail falls",
    assumptions: "Full value from 0.1 g/m³ of falling water. Includes cooling by melting.",
  },
  runoff: {
    productId: "runoff",
    formula: "Q = (P − 0.2·S)²/(P + 0.8·S), S = 63.5 mm",
    assumptions: "USDA curve number 80 for all ground. No flow downhill.",
  },
  infiltration: {
    productId: "runoff",
    formula: "Rain that does not run off soaks in",
    assumptions: "Shows runoff; the rest of the rainfall is what the ground takes up.",
  },
  derecho: {
    productId: "derecho",
    formula: "DCP = (DCAPE/980)·(MUCAPE/2000)·(0–6 km shear/10.3)·(0–6 km mean wind/8.2)",
    assumptions: "Evans & Doswell (2001). Above 2 favours long-lived wind storms.",
  },
  "bow-echo": {
    productId: "bowecho",
    formula: "Strongest 0–3 km wind where the 1 km echo is 35 dBZ or more",
    assumptions: "The shape of the echo is not checked.",
  },
  "storm-mode": {
    productId: "stormmode",
    formula: "Supercell: |UH| > 150 m²/s² and updraft > 15 m/s; thunderstorm: more than 0.5 g/kg of graupel or hail above 600 hPa; shower: 1 km echo above 20 dBZ",
    assumptions: "Judged column by column.",
  },
  frontogenesis: {
    productId: "frontogen",
    formula: "F = −(θx²·ux + θy²·vy + θx·θy·(vx + uy))/|∇θ|",
    assumptions: "Petterssen's function at the lowest open level. Heating and tilting are left out.",
  },
  frontolysis: {
    productId: "frontogen",
    formula: "F = −(θx²·ux + θy²·vy + θx·θy·(vx + uy))/|∇θ|",
    assumptions: "Negative values are frontolysis.",
  },
  pv: {
    productId: "pv",
    formula: "(ζ + f)·(∂θ/∂z)/ρ at 500 hPa",
    assumptions: "Vertical part only. Storms reach tens of units; the wider flow has about 0.5.",
  },
  "mass-error": {
    productId: "masserr",
    formula: "max over the column of |∇·(ρV)|/ρ",
    assumptions: "What the pressure solver leaves over. Not a budget of the whole map.",
  },
  "water-error": {
    productId: "masserr",
    formula: "Uses mass-residual map as a debug stand-in",
    assumptions: "Dedicated water budget not stored.",
  },
  "energy-error": {
    productId: "masserr",
    formula: "Uses mass-residual map as a debug stand-in",
    assumptions: "Dedicated energy budget not stored.",
  },
  "diurnal-heating": {
    productId: "solarinc",
    formula: "Sunlight at the ground",
    assumptions: "Shows what drives the heating, not the heating rate.",
  },
  "sensible-heat-flux": {
    productId: "energybal",
    formula: "H = ρ·cp·Ch·|U|·(θs − θ₁)",
    assumptions: "From the surface energy balance; upward is positive. Zero with radiation off.",
  },
  "latent-heat-flux": {
    productId: "et",
    formula: "LE = ρ·Lv·Ch·|U|·β·(qs − q₁)",
    assumptions: "From the surface energy balance; upward is positive. Zero with radiation off.",
  },
  "parcel-buoyancy": {
    productId: "cape",
    formula: "Column CAPE as integrated buoyancy",
    assumptions: "Map shows CAPE, not a level-by-level B(z) slice.",
  },
  "pos-neg-buoyancy": {
    productId: "cin",
    formula: "CIN as negative buoyancy near the surface",
    assumptions: "Positive buoyancy remains under CAPE.",
  },
};

for (const view of VIEW_CATALOG) {
  const promo = PLANNED_PROMOTIONS[view.id];
  if (!promo || view.productId) continue;
  view.productId = promo.productId;
  if (promo.formula) view.formula = promo.formula;
  if (promo.assumptions) view.assumptions = promo.assumptions;
  if (isPlannedProduct(promo.productId)) view.units = PLANNED_PRODUCT_META[promo.productId].units || "class";
}

/** Fast lookup by catalog id. */
export const VIEW_BY_ID: Record<string, CatalogView> = Object.fromEntries(
  VIEW_CATALOG.map((v) => [v.id, v]),
);

export function getCatalogView(id: string): CatalogView | undefined {
  return VIEW_BY_ID[id];
}

/** Implemented views (those with a live map product). */
export const IMPLEMENTED_VIEWS: CatalogView[] = VIEW_CATALOG.filter(
  (v) => !!v.productId,
);

export function catalogStats(): { total: number; live: number; planned: number } {
  const live = IMPLEMENTED_VIEWS.length;
  return { total: VIEW_CATALOG.length, live, planned: VIEW_CATALOG.length - live };
}

const CATEGORY_ORDER: ViewCategory[] = [
  "thermodynamics",
  "wind",
  "storm",
  "clouds",
  "radar",
  "lightning",
  "surface",
  "history",
];

const CATEGORY_RANK: Record<ViewCategory, number> = Object.fromEntries(
  CATEGORY_ORDER.map((c, i) => [c, i]),
) as Record<ViewCategory, number>;

function haystack(v: CatalogView): string {
  return [
    v.label,
    v.id,
    v.aliases ?? "",
    v.units,
    v.level,
    v.definition ?? "",
    v.section,
    VIEW_CATEGORY_LABELS[v.category],
    VIEW_PROVENANCE_LABELS[v.provenance],
  ]
    .join(" ")
    .toLowerCase();
}

function score(v: CatalogView, q: string): number {
  const label = v.label.toLowerCase();
  const id = v.id.toLowerCase();
  if (label === q || id === q) return 0;
  if (label.startsWith(q)) return 1;
  if (id.startsWith(q)) return 2;
  if (label.includes(q)) return 3;
  if ((v.aliases ?? "").toLowerCase().includes(q)) return 4;
  if (haystack(v).includes(q)) return 5;
  return -1;
}

/**
 * Search the catalog. Implemented views sort before planned ones so the
 * drop-down stays useful even for broad queries.
 */
export function searchCatalog(query: string, limit = 80): CatalogView[] {
  const q = query.trim().toLowerCase();
  const candidates = q
    ? VIEW_CATALOG.map((v) => ({ v, s: score(v, q) })).filter((r) => r.s >= 0)
    : VIEW_CATALOG.map((v) => ({
        v,
        s: v.productId ? 0 : v.core ? 1 : 3,
      }));
  candidates.sort((a, b) => {
    if (a.s !== b.s) return a.s - b.s;
    const live = Number(!!b.v.productId) - Number(!!a.v.productId);
    if (live !== 0) return live;
    const cat = CATEGORY_RANK[a.v.category] - CATEGORY_RANK[b.v.category];
    if (cat !== 0) return cat;
    return a.v.label.localeCompare(b.v.label);
  });
  return candidates.slice(0, limit).map((r) => r.v);
}

/** Catalog entries exposed as live map products, for the top bar. */
export function liveViewsByProduct(): Map<MapProductId, CatalogView> {
  const map = new Map<MapProductId, CatalogView>();
  for (const v of IMPLEMENTED_VIEWS) {
    if (v.productId && !map.has(v.productId)) map.set(v.productId, v);
  }
  return map;
}
