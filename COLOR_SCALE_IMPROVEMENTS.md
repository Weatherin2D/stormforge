# Color Scale Improvements
**Date:** December 31, 2026  
**Commit:** `7efc594`

---

## Overview

Improved color scales across all MeteoLab map products to provide better visual gradation and easier interpretation of meteorological data. Focus on even spacing and smooth color transitions.

---

## Temperature Scale (`temp`)

**Range:** -30°C to 45°C (75°C total)  
**Previous:** 14 irregularly spaced stops  
**Improved:** 16 evenly spaced stops (every 5°C)

### Color Progression:
- **-30°C to -10°C**: Deep cyan → Light cyan-blue (very cold)
- **-5°C to 0°C**: Blue-purple → Purple (approaching freezing)
- **5°C to 15°C**: Dark blue-gray → Sage green (cool to mild)
- **20°C to 25°C**: Yellow-green → Pale yellow (warm)
- **30°C to 40°C**: Tan → Burnt orange (hot)
- **45°C**: Deep red-brown (very hot)

### Benefits:
- Every 5°C interval has consistent visual weight
- Easier to estimate temperature from color at a glance
- Freezing point (0°C) clearly marked with purple
- Room temperature (~20°C) in distinctive yellow-green

### Used By:
- Convective temperature
- Surface wet-bulb temperature
- Virtual temperature
- Sea-surface temperature

---

## Diverging Scale (`diverging`)

**Previous:** 5 stops  
**Improved:** 7 evenly spaced stops

### Color Progression:
- **0.00**: Deep blue (strong negative)
- **0.17**: Medium blue
- **0.33**: Light blue
- **0.50**: White (neutral/zero point)
- **0.67**: Light orange
- **0.83**: Medium orange-red
- **1.00**: Deep red (strong positive)

### Benefits:
- Smoother transitions through zero point
- More stops for better gradient appearance
- Symmetrical around neutral point
- Better distinction between weak and strong signals

### Used By:
- Temperature departure (θ anomaly)
- Vertical velocity (updraft/downdraft)
- Vertical vorticity
- Temperature advection
- Absolute vorticity
- Vorticity advection
- Pressure gradient
- Temperature gradient
- Dew-point gradient

---

## Unstable Scale (`unstable`)

**Previous:** 5 stops  
**Improved:** 7 evenly spaced stops (inverted diverging)

### Color Progression:
Inverted version of diverging scale - warm colors indicate instability (negative values), cool colors indicate stability (positive values).

### Used By:
- Stability indices (N²)
- Static stability measures
- Indices where negative values indicate instability

---

## Spectral Scale (`spectral`)

**Previous:** 8 irregularly spaced stops  
**Improved:** 8 evenly spaced stops (every ~14.3%)

### Color Progression:
- **0.00**: Deep violet (coldest/lowest)
- **0.14**: Blue-violet
- **0.29**: Cyan-blue
- **0.43**: Teal
- **0.57**: Light green
- **0.71**: Yellow
- **0.86**: Orange
- **1.00**: Deep red (warmest/highest)

### Benefits:
- Smooth rainbow progression
- Even spacing across full range
- Better for height and temperature fields
- Classic meteorological color scheme

### Used By:
- Potential temperature
- Air density
- Upper-air temperatures
- Tropopause height
- Height fields

---

## Scalar Scale (`scalar`)

**Previous:** 7 irregularly spaced stops  
**Improved:** 9 more evenly distributed stops

### Color Progression:
- **0.10**: Dark blue-gray (low values)
- **0.20**: Medium blue
- **0.30**: Light cyan (moderate)
- **0.40**: Pale yellow
- **0.50**: Yellow-orange
- **0.60**: Orange (high)
- **0.75**: Red-orange
- **0.88**: Deep red-purple (severe)
- **1.00**: Purple (extreme)

### Benefits:
- More stops in the high-value range (severe weather focus)
- Smoother progression from safe to dangerous
- Purple reserved for truly extreme values
- Better visual separation of severity levels

### Used By:
- CAPE (all variants)
- Helicity (all variants)
- Bulk wind shear
- Lapse rates
- CAPE × shear products
- Downdraft CAPE
- Severe weather composite indices

---

## Wind Scale (`wind`)

**Previous:** 9 irregularly spaced stops  
**Improved:** 11 more evenly spaced stops

### Color Progression:
- **0.07**: Dark blue-gray (light winds)
- **0.13**: Medium blue
- **0.20**: Light blue
- **0.30**: Blue-purple (moderate)
- **0.40**: Purple
- **0.50**: Purple-pink
- **0.60**: Magenta (strong)
- **0.70**: Deep magenta-red
- **0.80**: Orange-red (severe)
- **0.90**: Orange-yellow
- **1.00**: Bright yellow (extreme)

### Benefits:
- More granular progression through wind speeds
- Better visual distinction at high wind speeds
- Bright yellow reserved for extreme winds
- Smooth purple → magenta → red → yellow progression

### Used By:
- 10 m wind speed
- Wind gust
- Supercell motion (Bunkers)
- Mean wind products
- Shear magnitude

---

## Technical Details

### Implementation
All color scales are defined in `src/sim/mapRamps.ts` as arrays of `[position, R, G, B]` stops where:
- Position ranges from 0.0 to 1.0
- RGB values range from 0 to 255
- Linear interpolation between stops

### Rendering
- Color scales are converted to CSS gradients for legends
- Map pixels use `paintNorm()` to map data values → color positions
- 2D overlays use texture lookup with linear filtering

### Backward Compatibility
- All existing map products continue to work
- Value ranges unchanged (only color stops modified)
- Legend tick marks unchanged
- No changes to data processing

---

## Visual Impact

### Before:
- Temperature scale had awkward jumps (irregular spacing)
- Diverging scales lacked intermediate steps
- Some scales appeared "banded" rather than smooth
- Hard to estimate intermediate values

### After:
- Smooth, even gradation across all scales
- Temperature readable at 5°C intervals
- Diverging scales symmetrical and balanced
- Professional meteorological appearance
- Easier value estimation from color alone

---

## Testing Recommendations

1. **Visual Check:**
   - View temperature maps and verify 0°C (purple) and 20°C (yellow-green) are distinct
   - Check updraft/downdraft visualization for smooth blue-white-red transition
   - Verify wind maps show smooth progression to yellow at extremes

2. **Legend Verification:**
   - Confirm legend gradients render smoothly without banding
   - Check that tick marks align with meaningful values
   - Verify color contrast is sufficient at all positions

3. **Value Mapping:**
   - Spot-check that specific temperatures map to expected colors
   - Verify diverging scales center properly on zero
   - Confirm extreme values reach full color saturation

---

## Future Enhancements

Potential improvements for future work:

1. **Perceptually Uniform Scales:**
   - Migrate to Lab or Oklch color space for uniform perceived brightness
   - Consider colorblind-friendly alternatives

2. **Dynamic Range:**
   - Allow user to adjust scale ranges
   - Auto-scale to data min/max

3. **Alternative Scales:**
   - Add option for inverted scales
   - Provide preset alternatives (e.g., blue-red vs blue-orange)

4. **3D Field Colors:**
   - Update MeteoLab 3D overlay scales (currently in `src/render/fields.ts`)
   - Consider matching 2D and 3D scale appearance

---

## Summary

✅ **Temperature scale**: Now has stops every 5°C for precise reading  
✅ **Diverging scales**: Smoother transitions, better symmetry  
✅ **Spectral scale**: Even rainbow progression  
✅ **Scalar scale**: More stops in severe range  
✅ **Wind scale**: Finer gradation at high speeds  
✅ **All scales**: Professional meteorological appearance  
✅ **Website updated**: Changes live on public site

The improved color scales make data interpretation faster and more accurate across all MeteoLab products.
