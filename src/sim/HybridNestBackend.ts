import type { StirAction } from "./stir";
/**
 * Phase 4 hybrid: GPU parent dynamics (pack-resident) + CPU one-way nest.
 * Nest blend / follow / auto-spawn stay on the CPU FluidSolver host; the
 * parent step runs on WebGPU and mirrors fields only when the nest needs them.
 */
import { Grid3D } from "./Grid3D";
import type { SimBackend, SolverKind, HydrostaticMode } from "./SimBackend";
import type { SimFields, InitOptions } from "./InitFromSounding";
import type { SoundingLevel } from "./thermo";
import type { RadiationOptions, SolarStatus } from "./SurfaceRadiation";
import type { MapProductId } from "./mapProducts";
import type { LightningStrike } from "./FluidSolver";
import { FluidSolver } from "./FluidSolver";
import { WebGPUBackend } from "./WebGPUBackend";
import type { SynopticSetup } from "./synoptic";
import type { TornadoState } from "./tornado";
import type { BoundarySoundingSetup } from "./boundarySoundings";
import { setupNeedsCpu, type SurfaceSpec } from "./surface";

export class HybridNestBackend implements SimBackend {
  readonly kind: SolverKind = "gpu";
  private gpu: WebGPUBackend;
  private host: FluidSolver;
  private nestActive = false;

  constructor(gpu: WebGPUBackend, host: FluidSolver) {
    this.gpu = gpu;
    this.host = host;
    this.gpu.fullReadback = false;
  }

  get grid(): Grid3D {
    return this.gpu.grid;
  }
  get displayGrid(): Grid3D {
    return this.host.displayGrid;
  }
  get fields(): SimFields {
    return this.host.fields;
  }
  set fields(v: SimFields) {
    this.host.fields = v;
  }
  get time(): number {
    return this.gpu.time;
  }
  set time(v: number) {
    this.gpu.time = v;
    this.host.time = v;
  }
  get stepCount(): number {
    return this.gpu.stepCount;
  }
  get clockPaused(): boolean {
    return this.gpu.clockPaused;
  }
  set clockPaused(v: boolean) {
    this.gpu.clockPaused = v;
    this.host.clockPaused = v;
  }
  get hydrostatic(): HydrostaticMode {
    return this.gpu.hydrostatic;
  }
  set hydrostatic(v: HydrostaticMode) {
    this.gpu.hydrostatic = v;
    this.host.hydrostatic = v;
  }
  get radiation(): RadiationOptions {
    return this.gpu.radiation;
  }
  get vorticityStrength(): number {
    return this.gpu.vorticityStrength;
  }
  set vorticityStrength(v: number) {
    this.gpu.vorticityStrength = v;
    this.host.vorticityStrength = v;
  }

  static async create(
    grid: Grid3D,
    sounding: SoundingLevel[],
    opts: InitOptions,
  ): Promise<HybridNestBackend | FluidSolver | WebGPUBackend> {
    const surface = opts.surface as SurfaceSpec | null | undefined;
    const needsNest = !!(surface && surface.nest);
    const complexTerrain = setupNeedsCpu(
      surface ? { ...surface, nest: null } : null,
    );

    if (complexTerrain) {
      const cpu = new FluidSolver(grid);
      cpu.rebuild(grid, sounding, opts);
      return cpu;
    }

    const gpu = WebGPUBackend.take();
    await gpu.whenReady();
    if (!gpu.available) {
      const cpu = new FluidSolver(grid);
      cpu.rebuild(grid, sounding, opts);
      return cpu;
    }

    if (!needsNest) {
      gpu.rebuild(grid, sounding, opts);
      await gpu.whenShadersReady();
      if (!gpu.available) {
        const cpu = new FluidSolver(grid);
        cpu.rebuild(grid, sounding, opts);
        return cpu;
      }
      return gpu;
    }

    gpu.rebuild(grid, sounding, { ...opts, surface: surface ? { ...surface, nest: null } : null });
    await gpu.whenShadersReady();
    if (!gpu.available) {
      const cpu = new FluidSolver(grid);
      cpu.rebuild(grid, sounding, opts);
      return cpu;
    }
    const host = new FluidSolver(grid);
    host.rebuild(grid, sounding, opts);
    const hybrid = new HybridNestBackend(gpu, host);
    hybrid.nestActive = true;
    return hybrid;
  }

  rebuild(grid: Grid3D, sounding: SoundingLevel[], opts: InitOptions): void {
    const surface = opts.surface as SurfaceSpec | null | undefined;
    this.nestActive = !!(surface && surface.nest);
    this.gpu.rebuild(
      grid,
      sounding,
      surface ? { ...opts, surface: { ...surface, nest: null } } : opts,
    );
    this.host.rebuild(grid, sounding, opts);
  }

  reset(sounding: SoundingLevel[], opts: InitOptions): void {
    const surface = opts.surface as SurfaceSpec | null | undefined;
    this.nestActive = !!(surface && surface.nest);
    this.gpu.reset(
      sounding,
      surface ? { ...opts, surface: { ...surface, nest: null } } : opts,
    );
    this.host.reset(sounding, opts);
  }

  setSynoptic(setup: SynopticSetup): void {
    this.gpu.setSynoptic(setup);
    this.host.setSynoptic(setup);
  }

  setBoundarySoundings(setup: BoundarySoundingSetup): void {
    this.gpu.setBoundarySoundings(setup);
    this.host.setBoundarySoundings(setup);
  }

  setRadiation(partial: Partial<RadiationOptions>): void {
    this.gpu.setRadiation(partial);
    this.host.setRadiation(partial);
  }
  setSolarHour(hour: number): void {
    this.gpu.setSolarHour(hour);
    this.host.setSolarHour(hour);
  }
  getSolarStatus(): SolarStatus {
    return this.host.getSolarStatus();
  }
  setFollowStorm(on: boolean): void {
    this.gpu.setFollowStorm(on);
    this.host.setFollowStorm(on);
  }
  getFollowStorm(): boolean {
    return this.host.getFollowStorm();
  }
  frameOffset(): { east: number; north: number } {
    return this.gpu.frameOffset();
  }

  frameVelocity(): { u: number; v: number } {
    return this.gpu.frameVelocity();
  }

  setVortices(list: TornadoState[]): void {
    const nested = !!this.host.getNestRect();
    this.gpu.setVortices(nested ? [] : list);
    this.host.setVortices(nested ? list : []);
  }

  async step(dt: number): Promise<void> {
    await this.gpu.step(dt);
    // The host only steps its nest, so its own clock would stand still.
    this.host.radiation.solarHour = this.gpu.radiation.solarHour;
    this.matchFrame();
    if (this.nestActive || this.host.getNestRect()) {
      await this.gpu.syncFields();
      this.host.ingestParentFields(this.gpu.fields);
      this.host.time = this.gpu.time;
      // The air inside has its share already, from the parent on the graphics card.
      this.host.followLargeScale(false);
      this.host.advanceNestOnly(dt);
      this.nestActive = !!this.host.getNestRect();
    }
  }

  /** The nest moves with the map its parent runs on. */
  private matchFrame(): void {
    const map = this.gpu.frameVelocity();
    const own = this.host.frameVelocity();
    this.host.moveFrame(map.u - own.u, map.v - own.v);
  }

  async syncDisplay(): Promise<void> {
    if (this.nestActive && this.host.getNestRect()) {
      // Nest is the display grid — pack from CPU child.
      return;
    }
    await this.gpu.syncDisplay();
  }

  async syncFields(): Promise<void> {
    await this.gpu.syncFields();
    this.host.ingestParentFields(this.gpu.fields);
  }

  async prepareCpuEdit(): Promise<void> {
    await this.gpu.prepareCpuEdit();
    this.host.ingestParentFields(this.gpu.fields);
  }

  async packGpuMap(id: MapProductId, out: Uint8Array): Promise<boolean> {
    if (this.host.getNestRect()) return false;
    return this.gpu.packGpuMap(id, out);
  }

  async packGpuGround(out: Uint8Array): Promise<boolean> {
    if (this.host.getNestRect()) return false;
    return this.gpu.packGpuGround(out);
  }

  surfaceDth(): number {
    if (this.host.getNestRect()) {
      const g = this.host.displayGrid;
      const f = this.host.displayFields;
      const n = g.nx * g.ny;
      let sum = 0;
      for (let i = 0; i < n; i++) sum += f.theta[i] - f.theta0[0];
      return n ? sum / n : 0;
    }
    return this.gpu.surfaceDth();
  }

  respawnBubble(opts?: Partial<InitOptions>): void {
    this.gpu.respawnBubble(opts);
    this.host.respawnBubble(opts);
  }

  stir(action: StirAction): boolean {
    const whole = this.gpu.stir(action);
    return this.host.stir(action) || whole;
  }

  packVolumeRGBA(out: Uint8Array): void {
    if (this.host.getNestRect()) {
      this.host.packVolumeRGBA(out);
      return;
    }
    this.gpu.packVolumeRGBA(out);
  }

  packMapProduct(id: MapProductId, out: Uint8Array): void {
    this.host.packMapProduct(id, out);
  }

  cloudRainStats(): { cloudMax: number; rainMax: number; cloudMass: number } {
    if (this.host.getNestRect()) return this.host.cloudRainStats();
    return this.gpu.cloudRainStats();
  }

  rollLightning(dt: number): LightningStrike[] {
    return this.host.rollLightning(dt);
  }

  setMapDomain(domain: "parent" | "nest"): void {
    this.host.setMapDomain?.(domain);
  }

  prepareView(): void {
    this.host.prepareView();
  }
  get displayFields(): SimFields {
    return this.host.displayFields;
  }
  get viewGrid(): Grid3D {
    return this.host.viewGrid;
  }
  get viewFields(): SimFields {
    return this.host.viewFields;
  }
  groundCoverOffset(): { east: number; north: number } {
    return this.host.frameOffset();
  }
  rollDisplayLightning(dt: number): LightningStrike[] {
    return this.host.rollDisplayLightning(dt);
  }
  sampleDisplayLightning() {
    return this.host.sampleDisplayLightning();
  }
  getNestRect() {
    return this.host.getNestRect();
  }
  getNestInfo() {
    return this.host.getNestInfo();
  }
  setNestFollow(on: boolean | null): void {
    this.host.setNestFollow(on);
  }
  getNestFollow(): boolean {
    return this.host.getNestFollow();
  }
}
