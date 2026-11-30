import * as THREE from 'three';
import type { CloudLook, VolumetricCloudMaterial } from './VolumetricCloudMaterial';

/**
 * Starting points for matching the reference photos.
 *
 * The SHAPE of the storm comes from the sim, so these presets only set the sun geometry
 * (relative to the camera) and the appearance parameters. Tuned for Perlin-Worley carve
 * + baked-light march (spotter realism).
 */
export interface LookdevPreset {
  description: string;
  sunRelativeAzimuthDeg: number; // 0 = sun ahead (back-lit), 90 = side-lit, 180 = sun behind camera
  sunElevationDeg: number;
  look: Partial<CloudLook>;
}

export const LOOKDEV_PRESETS: Record<string, LookdevPreset> = {
  /** Default first-run hero look: afternoon supercell, strong side light. */
  heroSupercellAfternoon: {
    description:
      'Hero supercell afternoon — hard side light, crisp tower carve, luminous anvil edge',
    sunRelativeAzimuthDeg: 105,
    sunElevationDeg: 38,
    look: {
      erosionLiquid: 1.05,
      erosionIce: 0.42,
      powder: 0.95,
      powderLength: 1400,
      sigmaLiquid: 0.0125,
      sigmaIce: 0.0022,
      sigmaRain: 0.0028,
      shaftMax: 9,
      iceStretch: [0.28, 0.55, 2.6],
      ambientStrength: 0.58,
      ambientAtten: 0.85,
      hazeDensity: 1.4e-5,
      exposure: 1.12,
      phaseLiquid: [0.82, 0.16],
      backWeight: 0.32,
    },
  },
  A_towerWithAnvil: {
    description: 'Side-lit congestus with a developing anvil; the anvil shadows the tower below it',
    sunRelativeAzimuthDeg: 100,
    sunElevationDeg: 45,
    look: {
      erosionLiquid: 1.0,
      erosionIce: 0.5,
      powder: 0.92,
      sigmaLiquid: 0.0115,
      ambientStrength: 0.68,
      exposure: 1.0,
    },
  },
  B_matureAnvil: {
    description: 'Mature Cb, thin smooth anvil with striations, bluish shaded underside, hazy horizon',
    sunRelativeAzimuthDeg: 80,
    sunElevationDeg: 55,
    look: {
      erosionLiquid: 1.0,
      erosionIce: 0.38,
      iceStretch: [0.2, 0.6, 3.0],
      sigmaIce: 0.0024,
      sigmaLiquid: 0.01,
      hazeDensity: 1.0e-5,
      ambientStrength: 0.62,
      powder: 0.88,
      exposure: 1.0,
    },
  },
  C_flatBaseRain: {
    description: 'Congestus / early Cb with a flat dark base and a visible rain shaft; sun mostly behind the camera',
    sunRelativeAzimuthDeg: 150,
    sunElevationDeg: 30,
    look: {
      erosionLiquid: 1.0,
      sigmaRain: 0.0035,
      shaftMax: 10,
      ambientStrength: 0.55,
      sigmaLiquid: 0.012,
      powder: 0.9,
      exposure: 0.98,
    },
  },
  D_towerPileus: {
    description: 'Growing tower with a pileus wisp, dark flat base, strong side light',
    sunRelativeAzimuthDeg: 95,
    sunElevationDeg: 35,
    look: {
      erosionLiquid: 1.0,
      powder: 0.94,
      sigmaLiquid: 0.0115,
      ambientStrength: 0.65,
      exposure: 1.02,
    },
  },
  E_afternoonHighDeck: {
    description:
      'Soft high overcast at mid-afternoon AEST: fibrous ice sheet, milky fill light, thin drizzle shafts',
    sunRelativeAzimuthDeg: 120,
    sunElevationDeg: 47,
    look: {
      sigmaLiquid: 0.006,
      sigmaIce: 0.0014,
      erosionLiquid: 0.7,
      erosionIce: 0.36,
      iceStretch: [0.35, 1.2, 2.2],
      powder: 0.72,
      ambientStrength: 0.85,
      ambientAtten: 0.9,
      hazeDensity: 1.0e-5,
      sigmaRain: 0.0012,
      shaftMax: 4.0,
      exposure: 1.0,
    },
  },
};

export function applyLookdevPreset(
  material: VolumetricCloudMaterial,
  camera: THREE.Camera,
  name: keyof typeof LOOKDEV_PRESETS,
): void {
  const p = LOOKDEV_PRESETS[name];
  material.setLook(p.look);
  material.setSunRelativeToCamera(camera, p.sunRelativeAzimuthDeg, p.sunElevationDeg);
}
