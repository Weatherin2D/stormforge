/**
 * Runs the steps of a ChannelModel on the graphics card. The model keeps its air in memory: it goes
 * up when something has changed there, and comes back after each round of steps.
 */
import { WebGPUDevice, withPatience } from "../sim/WebGPUDevice";
import { NZ, PHYS_EVERY, type ChannelModel } from "./ChannelModel";
import { channelWgsl, layout, PASSES, STEP_FLOATS } from "./channelWgsl";

/** Steps handed over at once. Between two such rounds the picture gets its turn on the card. */
const ROUND = 12;
/** Uniform slices must begin at multiples of this, bytes. */
const SLICE = 256;
const PATIENCE = 20;

/** The card both grids of the model share. */
export async function openCard(software = false): Promise<WebGPUDevice | null> {
  const d = await withPatience(WebGPUDevice.request(), PATIENCE, "Opening the graphics card").catch(() => null);
  if (!d) return null;
  // A processor that plays graphics card is slower than the processor by itself.
  const info = (d.adapter as GPUAdapter & { info?: { architecture?: string; description?: string } }).info;
  const pretend = /swiftshader|llvmpipe|software|basic render/i.test(`${info?.architecture} ${info?.description}`);
  if (pretend && !software) {
    d.device.destroy();
    return null;
  }
  return d;
}

export class GpuChannel {
  private readonly at: ReturnType<typeof layout>;
  private readonly data: GPUBuffer;
  private readonly back: GPUBuffer;
  private readonly unif: GPUBuffer;
  private readonly group: GPUBindGroup;
  private model: ChannelModel | null = null;
  private edits = -1;
  private stormEdits = -1;
  /** Steps since the air last came from memory; the first two have less to look back on. */
  private known = 0;
  private turn = 0;
  private lost = "";

  private constructor(private readonly d: WebGPUDevice, readonly nx: number, readonly ny: number, private readonly pipes: GPUComputePipeline[], layoutOf: GPUBindGroupLayout) {
    this.at = layout(nx, ny);
    const { device } = d;
    this.data = device.createBuffer({ size: 4 * this.at.size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.back = d.createReadbackBuffer(4 * this.at.airEnd);
    this.unif = device.createBuffer({ size: SLICE * ROUND, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.group = device.createBindGroup({
      layout: layoutOf,
      entries: [
        { binding: 0, resource: { buffer: this.data } },
        { binding: 1, resource: { buffer: this.unif, size: 4 * STEP_FLOATS } },
      ],
    });
    void device.lost.then((x) => (this.lost = x.message || "The graphics card was lost."));
  }

  static async create(d: WebGPUDevice, m: ChannelModel): Promise<GpuChannel> {
    const { device } = d;
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    const module = device.createShaderModule({ code: channelWgsl(m.nx, m.ny, m.parts().dy) });
    const binds = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true } },
      ],
    });
    const plan = device.createPipelineLayout({ bindGroupLayouts: [binds] });
    const pipes = await withPatience(
      Promise.all(PASSES.map((p) => device.createComputePipelineAsync({ layout: plan, compute: { module, entryPoint: p.name } }))),
      60, "Preparing the graphics card",
    );
    const made = new GpuChannel(d, m.nx, m.ny, pipes, binds);
    const errors = [await device.popErrorScope(), await device.popErrorScope()];
    for (const e of errors) if (e) throw new Error(e.message);
    return made;
  }

  dispose(): void {
    this.data.destroy();
    this.back.destroy();
    this.unif.destroy();
  }

  private put(at: number, a: Float32Array | Float64Array): void {
    const x = a instanceof Float32Array ? a : Float32Array.from(a);
    this.d.queue.writeBuffer(this.data, 4 * at, x.buffer as ArrayBuffer, x.byteOffset, x.byteLength);
  }

  private send(m: ChannelModel): void {
    const { at } = this;
    const p = m.parts();
    if (this.model !== m || this.edits !== m.edits) {
      for (const part of [p.air, p.ground, p.climate, p.rows]) {
        for (const [name, a] of Object.entries(part)) this.put(at[name as keyof typeof at], a as Float32Array);
      }
      this.known = 0;
    }
    if (this.model !== m || this.stormEdits !== m.stormEdits) {
      this.put(at.stormShare, p.storms.stormShare);
      this.put(at.stormRain, p.storms.stormRain);
    }
    this.model = m;
    this.edits = m.edits;
    this.stormEdits = m.stormEdits;
  }

  /** Take `count` steps. When it fails, the model is as it was before, in memory. */
  async run(m: ChannelModel, count: number): Promise<void> {
    if (this.lost) throw new Error(this.lost);
    this.send(m);
    const { device, queue } = this.d;
    const p = m.parts();
    const gx = Math.ceil(this.nx / 16);
    const gy = Math.ceil(this.ny / 8);
    for (let from = 0; from < count; from += ROUND) {
      const round = Math.min(ROUND, count - from);
      const steps = new Float32Array((SLICE / 4) * round);
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      for (let n = 0; n < round; n++) {
        this.known = Math.min(3, this.known + 1);
        this.turn = (this.turn + 2) % 3;
        const ab = this.known === 3 ? [23 / 12, -16 / 12, 5 / 12] : this.known === 2 ? [1.5, -0.5, 0] : [1, 0, 0];
        const time = m.time + (from + n + 1) * m.dt;
        steps.set([
          m.dt, p.meanMu, ab[0], ab[1], ab[2], this.turn, (this.turn + 1) % 3, (this.turn + 2) % 3,
          p.bounded ? 1 : 0, m.dt * PHYS_EVERY, p.tuning.moist / 100, p.tuning.friction / 100,
          p.tuning.convection / 100, time < p.stormsUntil ? 1 : 0,
        ], (n * SLICE) / 4);
        pass.setBindGroup(0, this.group, [n * SLICE]);
        const physics = (p.steps + from + n + 1) % PHYS_EVERY === 0;
        PASSES.forEach((x, i) => {
          if (x.physics && !physics) return;
          pass.setPipeline(this.pipes[i]);
          pass.dispatchWorkgroups(gx, gy, x.over === "cells" ? NZ : 1);
        });
      }
      pass.end();
      queue.writeBuffer(this.unif, 0, steps);
      if (from + round >= count) enc.copyBufferToBuffer(this.data, 0, this.back, 0, 4 * this.at.airEnd);
      queue.submit([enc.finish()]);
      if (from + round < count) await withPatience(queue.onSubmittedWorkDone(), PATIENCE, "The synoptic model");
    }
    await withPatience(this.back.mapAsync(GPUMapMode.READ), PATIENCE, "The synoptic model");
    const got = new Float32Array(this.back.getMappedRange());
    for (const [name, a] of Object.entries(p.air)) {
      const o = this.at[name as keyof typeof this.at];
      a.set(got.subarray(o, o + a.length));
    }
    this.back.unmap();
    m.stepped(count);
  }
}
