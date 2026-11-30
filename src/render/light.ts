import * as THREE from 'three'
import { flashVolumeFragment, lightVolumeFragment, lightVolumeVertex } from './shaders_meteolab'

/**
 * The light of the cloud volume, computed on the GPU into a 3D texture of the cloud texture's size: in each texel R the
 * optical depth towards the sun through the whole column (encoded 1 - exp(-od / LIGHT_OD_SCALE)), G the share of the sky
 * seen from there. The clouds and the ground read it instead of marching to the sun themselves: a tall tower shades its
 * own lower part and the anvil the ground under it, and the inside of a cloud sees less sky than its edge.
 */
export class LightVolume {
  readonly target: THREE.WebGL3DRenderTarget
  private readonly scene = new THREE.Scene(); private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private readonly material: THREE.ShaderMaterial; private readonly quad: THREE.Mesh
  private readonly layers: number
  /** What the last pass was computed for: the model time and the sun direction. */
  private time = NaN; private readonly sun = new THREE.Vector3()
  /** Incremental layer cursor so slow frames can spread the bake. */
  private nextLayer = 0
  private dirty = true

  constructor(nx: number, ny: number, nz: number, shared: Record<string, THREE.IUniform>, density: THREE.Texture) {
    this.layers = nz
    // Prefer half-float on desktop (Electron / discrete GPU) to cut banding;
    // fall back to 8-bit for broader WebGL2 coverage.
    const gl = document.createElement('canvas').getContext('webgl2')
    const halfOk = !!gl?.getExtension('EXT_color_buffer_float') || !!gl?.getExtension('EXT_color_buffer_half_float')
    const type = halfOk ? THREE.HalfFloatType : THREE.UnsignedByteType
    this.target = new THREE.WebGL3DRenderTarget(nx, ny, nz, { depthBuffer: false, type, format: THREE.RGBAFormat })
    const t = this.target.texture
    t.minFilter = t.magFilter = THREE.LinearFilter; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.wrapR = THREE.ClampToEdgeWrapping; t.generateMipmaps = false
    // Stormforge boxes are metres; the MeteoLAB fragment assumes km (60 km sun
    // cap, SHAFT_MAX / extinction). Rescale those two terms for metre paths.
    const fragment = lightVolumeFragment
      .replace(', 60.0)', ', 60000.0)')
      .replace(
        /od \+= f\.r \* 1\.1 \+ f\.g \* SHAFT_MAX \/ uExtinction;/g,
        'od += f.r * 1.1 + f.g * (SHAFT_MAX * 0.001) / max(uExtinction, 1e-6);',
      )
    this.material = new THREE.ShaderMaterial({ vertexShader: lightVolumeVertex, fragmentShader: fragment, depthTest: false, depthWrite: false, uniforms: { ...shared, uDensity: { value: density }, uLayer: { value: 0 } } })
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material); this.quad.frustumCulled = false; this.scene.add(this.quad)
  }

  get texture() { return this.target.texture }

  /**
   * Recomputes the light when the clouds (new model time) or the sun changed.
   * `maxLayers` spreads the bake across frames under load (partial updates).
   */
  update(renderer: THREE.WebGLRenderer, time: number, sun: THREE.Vector3, maxLayers?: number) {
    // Night: sun channel is unused. Skipping every volume revision here is what
    // kept night frames from hitching on a full 3D light rebuild each pack.
    const night = sun.y <= -0.02
    if (night) {
      this.time = time
      this.sun.copy(sun)
      this.dirty = false
      this.nextLayer = 0
      return
    }
    if (time !== this.time || sun.distanceToSquared(this.sun) >= 1e-5) {
      this.time = time
      this.sun.copy(sun)
      this.dirty = true
      this.nextLayer = 0
    }
    if (!this.dirty) return
    const budget = Math.max(1, Math.min(this.layers, maxLayers ?? this.layers))
    const end = Math.min(this.layers, this.nextLayer + budget)
    const before = renderer.getRenderTarget()
    for (let k = this.nextLayer; k < end; k++) {
      this.material.uniforms.uLayer.value = k
      renderer.setRenderTarget(this.target, k)
      renderer.render(this.scene, this.camera)
    }
    renderer.setRenderTarget(before)
    this.nextLayer = end
    if (this.nextLayer >= this.layers) {
      this.dirty = false
      this.nextLayer = 0
    }
  }

  dispose() { this.target.dispose(); this.material.dispose(); this.quad.geometry.dispose() }
}

/** Points of a flash's channel that light the cloud (world km). */
export const FLASH_POINTS = 16

/**
 * The light of up to 8 flashes in the cloud, in two 3D textures of 4 slots each (shaders.ts flashVolumeFragment): how
 * much light a flash of brightness 1 sends to each texel through the cloud. Recomputed only when a flash takes or
 * leaves a slot; its flicker is a brightness per slot, set every frame.
 */
export class FlashVolume {
  readonly targets: THREE.WebGL3DRenderTarget[]
  private readonly scene = new THREE.Scene(); private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private readonly material: THREE.ShaderMaterial; private readonly quad: THREE.Mesh
  private readonly layers: number
  /** Whether the volumes have been computed at least once (before that their textures hold nothing meaningful). */
  ready = false

  constructor(nx: number, ny: number, nz: number, shared: Record<string, THREE.IUniform>, density: THREE.Texture) {
    this.layers = nz
    this.targets = [0, 1].map(() => {
      const t = new THREE.WebGL3DRenderTarget(nx, ny, nz, { depthBuffer: false, type: THREE.UnsignedByteType, format: THREE.RGBAFormat }), tex = t.texture
      tex.minFilter = tex.magFilter = THREE.LinearFilter; tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.wrapR = THREE.ClampToEdgeWrapping; tex.generateMipmaps = false
      return t
    })
    this.material = new THREE.ShaderMaterial({
      vertexShader: lightVolumeVertex, fragmentShader: flashVolumeFragment, depthTest: false, depthWrite: false,
      uniforms: { ...shared, uDensity: { value: density }, uLayer: { value: 0 }, uPts: { value: Array.from({ length: 64 }, () => new THREE.Vector4()) }, uW: { value: new Array(64).fill(0) }, uCount: { value: 0 } },
    })
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material); this.quad.frustumCulled = false; this.scene.add(this.quad)
  }

  /** Recomputes the volumes holding a changed slot: points[slot] the channel's points (x, y, z, ...), null for none. */
  update(renderer: THREE.WebGLRenderer, points: (Float32Array | null)[], changed: boolean[]) {
    const before = renderer.getRenderTarget(), u = this.material.uniforms
    for (const [t, target] of this.targets.entries()) {
      if (this.ready && !changed.slice(t * 4, t * 4 + 4).some(c => c)) continue
      let n = 0
      for (let k = 0; k < 4; k++) {
        const pts = points[t * 4 + k]
        if (!pts) continue
        const count = pts.length / 3
        for (let i = 0; i < count && n < 64; i++, n++) { u.uPts.value[n].set(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2], k); u.uW.value[n] = 1 / count }
      }
      u.uCount.value = n
      for (let k = 0; k < this.layers; k++) { u.uLayer.value = k; renderer.setRenderTarget(target, k); renderer.render(this.scene, this.camera) }
    }
    this.ready = true
    renderer.setRenderTarget(before)
  }

  dispose() { this.targets.forEach(t => t.dispose()); this.material.dispose(); this.quad.geometry.dispose() }
}
