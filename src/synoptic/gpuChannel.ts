/**
 * Runs the steps of a ChannelModel on the graphics card. The air goes up when something has changed in
 * memory, and comes back with `fetch`, when someone needs it there.
 */
import { WebGPUDevice, withPatience } from "../sim/WebGPUDevice";
import { NZ, PHYS_EVERY, type ChannelModel, type ModelMaps } from "./ChannelModel";
import { channelWgsl, layout, MAP_KEYS, MAP_PASSES, PASSES, ringWgsl, STEP_FLOATS } from "./channelWgsl";

/** Steps whose numbers go up together. */
const ROUND = 12;
/** How long the card should be busy with one piece of work, ms: the picture gets its turn between two. */
const PIECE_MS = 6;
/** Columns of air in one tile of a pass, at most: one dispatch cannot be interrupted. */
const TILE = 100_000;
/** Pieces handed over at a time. */
const AHEAD = 2;
/** The air comes back in stretches of this many bytes. */
const FETCH = 16 * 1024 * 1024;
/** Uniform slices must begin at multiples of this, bytes. */
const SLICE = 256;
const PATIENCE = 20;

/** The card all grids of the model share. */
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

/** The card has no room for a grid of this size. */
export class TooLarge extends Error {}

/** Graphics memory that a grid takes, bytes. */
export function bytesFor(nx: number, ny: number, nested = false): number {
  return 4 * layout(nx, ny, nested).size;
}

/** Numbers of one field on their way back: from where on the card, and to where in memory. */
interface Stretch {
  from: number;
  size: number;
  to: Float32Array;
  at: number;
}

export class GpuChannel {
  private readonly at: ReturnType<typeof layout>;
  private readonly data: GPUBuffer;
  private readonly back: GPUBuffer;
  private readonly unif: GPUBuffer;
  private readonly tileUnif: GPUBuffer;
  /** Tiles of a pass, and how many layers or rows of groups go into one. */
  private readonly tiles: number;
  private readonly tileLayers: number;
  private readonly tileRows: number;
  private readonly passes: (typeof PASSES[number] & { pipe: GPUComputePipeline })[];
  private ring: { from: GpuChannel; ratio: number; pipe: GPUComputePipeline; unif: GPUBuffer; group: GPUBindGroup } | null = null;
  private readonly group: GPUBindGroup;
  private model: ChannelModel | null = null;
  private edits = -1;
  private stormEdits = -1;
  private groundEdits = -1;
  /** Steps since the air last came from memory; the first two have less to look back on. */
  private known = 0;
  private turn = 0;
  private meanMu = 1e5;
  /** The card is ahead of the air in memory. */
  private ahead = false;
  /** Passes in one piece of work. */
  private piece = 8;
  /** What a step takes, ms, as far as is known. */
  stepMs = 1;
  private lost = "";

  private constructor(private readonly d: WebGPUDevice, readonly nx: number, readonly ny: number, readonly dLon: number, readonly nested: boolean, pipes: GPUComputePipeline[], private readonly mapPipes: GPUComputePipeline[], layoutOf: GPUBindGroupLayout, tile: number) {
    this.at = layout(nx, ny, nested);
    this.passes = PASSES.map((p, i) => ({ ...p, pipe: pipes[i] })).filter((p) => nested || !p.nested);
    const gy = Math.ceil(ny / 8);
    const most = Math.min(NZ, Math.ceil((nx * ny) / tile));
    this.tileLayers = Math.ceil(NZ / most);
    this.tiles = Math.ceil(NZ / this.tileLayers);
    this.tileRows = Math.ceil(gy / this.tiles);
    const { device } = d;
    this.data = device.createBuffer({ size: 4 * this.at.size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.back = d.createReadbackBuffer(Math.min(FETCH, 4 * this.at.airEnd));
    this.unif = device.createBuffer({ size: SLICE * ROUND, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.tileUnif = device.createBuffer({ size: SLICE * 2 * this.tiles, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    // Passes over cells are cut into layers, those over columns into rows.
    const table = new Int32Array((SLICE / 4) * 2 * this.tiles);
    for (let t = 0; t < this.tiles; t++) {
      table.set([0, this.tileLayers * t], (SLICE / 4) * t);
      table.set([8 * this.tileRows * t, 0], (SLICE / 4) * (this.tiles + t));
    }
    d.queue.writeBuffer(this.tileUnif, 0, table);
    this.group = device.createBindGroup({
      layout: layoutOf,
      entries: [
        { binding: 0, resource: { buffer: this.data } },
        { binding: 1, resource: { buffer: this.unif, size: 4 * STEP_FLOATS } },
        { binding: 2, resource: { buffer: this.tileUnif, size: 16 } },
      ],
    });
    void device.lost.then((x) => (this.lost = x.message || "The graphics card was lost."));
  }

  static async create(d: WebGPUDevice, m: ChannelModel, tile = TILE): Promise<GpuChannel> {
    const { device } = d;
    const nested = !!m.nest;
    const bytes = bytesFor(m.nx, m.ny, nested);
    if (bytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)) throw new TooLarge();
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    const module = device.createShaderModule({ code: channelWgsl(m.nx, m.ny, m.parts().dy, m.dLon, nested) });
    const binds = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true } },
      ],
    });
    const plan = device.createPipelineLayout({ bindGroupLayouts: [binds] });
    const pipes = await withPatience(
      Promise.all([...PASSES.map((p) => p.name), ...MAP_PASSES].map((entryPoint) => device.createComputePipelineAsync({ layout: plan, compute: { module, entryPoint } }))),
      60, "Preparing the graphics card",
    );
    const made = new GpuChannel(d, m.nx, m.ny, m.dLon, nested, pipes.slice(0, PASSES.length), pipes.slice(PASSES.length), binds, tile);
    const errors = [await device.popErrorScope(), await device.popErrorScope()];
    if (errors[0]) {
      made.dispose();
      throw new TooLarge();
    }
    if (errors[1]) throw new Error(errors[1].message);
    return made;
  }

  dispose(): void {
    this.data.destroy();
    this.back.destroy();
    this.unif.destroy();
    this.tileUnif.destroy();
    this.ring?.unif.destroy();
  }

  /** Whether this is the place for a model. */
  fits(m: ChannelModel): boolean {
    return this.nx === m.nx && this.ny === m.ny && this.nested === !!m.nest && Math.abs(this.dLon - m.dLon) < 1e-9;
  }

  private put(at: number, a: Float32Array | Float64Array): void {
    const x = a instanceof Float32Array ? a : Float32Array.from(a);
    this.d.queue.writeBuffer(this.data, 4 * at, x.buffer as ArrayBuffer, x.byteOffset, x.byteLength);
  }

  private send(m: ChannelModel): void {
    const { at } = this;
    const p = m.parts();
    const other = this.model !== m;
    const put = (part: object) => {
      for (const [name, a] of Object.entries(part)) this.put(at[name as keyof typeof at], a as Float32Array);
    };
    if (other || this.edits !== m.edits) {
      put(p.air);
      put(p.rows);
      this.known = 0;
      this.ahead = false;
      // Always from the same moment, so that the same weather comes out again.
      this.meanMu = m.meanMass();
    }
    if (other || this.groundEdits !== m.groundEdits) for (const part of [p.ground, p.climate, p.days]) put(part);
    if (other || this.stormEdits !== m.stormEdits) put(p.storms);
    this.model = m;
    this.edits = m.edits;
    this.groundEdits = m.groundEdits;
    this.stormEdits = m.stormEdits;
  }

  /** Read the air along the edges of a window from the model around it, as it is now. */
  async takeRing(m: ChannelModel, from: GpuChannel, slot: 0 | 1): Promise<void> {
    const nest = m.nest!;
    from.send(nest.in);
    this.send(m);
    const { device, queue } = this.d;
    if (this.ring?.from !== from || this.ring.ratio !== nest.ratio) {
      this.ring?.unif.destroy();
      const module = device.createShaderModule({ code: ringWgsl(this.nx, this.ny, from.nx, from.ny, from.nested, nest.ratio) });
      const pipe = await withPatience(device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "takeRing" } }), 60, "Preparing the graphics card");
      const unif = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [this.data, from.data, unif].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      this.ring = { from, ratio: nest.ratio, pipe, unif, group };
    }
    queue.writeBuffer(this.ring.unif, 0, new Int32Array([nest.i0, nest.j0, slot, 0]));
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.ring.pipe);
    pass.setBindGroup(0, this.ring.group);
    pass.dispatchWorkgroups(Math.ceil(this.nx / 16), Math.ceil(this.ny / 8), NZ);
    pass.end();
    queue.submit([enc.finish()]);
    m.ringTime[slot] = nest.in.time;
  }

  /** Take `count` steps. The air stays on the card until `fetch`. */
  async run(m: ChannelModel, count: number): Promise<void> {
    if (this.lost) throw new Error(this.lost);
    this.send(m);
    const { device, queue } = this.d;
    const p = m.parts();
    const gx = Math.ceil(this.nx / 16);
    const gy = Math.ceil(this.ny / 8);
    const sent: { done: Promise<unknown>; passes: number }[] = [];
    let last = performance.now();
    let enc = device.createCommandEncoder();
    let pass = enc.beginComputePass();
    let passes = 0;
    const handOver = async () => {
      pass.end();
      queue.submit([enc.finish()]);
      sent.push({ done: queue.onSubmittedWorkDone(), passes });
      enc = device.createCommandEncoder();
      pass = enc.beginComputePass();
      passes = 0;
      while (sent.length >= AHEAD) await finish();
    };
    const finish = async () => {
      const first = sent.shift()!;
      await withPatience(first.done, PATIENCE, "The synoptic model");
      const now = performance.now();
      const each = (now - last) / first.passes;
      last = now;
      this.stepMs += 0.2 * (each * this.passes.length * this.tiles - this.stepMs);
      const want = Math.min(PIECE_MS / Math.max(each, 1e-3), 2 * this.piece);
      this.piece = Math.min(ROUND * this.passes.length * this.tiles, Math.max(1, this.piece + 0.3 * (want - this.piece)));
    };
    for (let from = 0; from < count; from += ROUND) {
      const round = Math.min(ROUND, count - from);
      const steps = new Float32Array((SLICE / 4) * round);
      const turns: number[] = [];
      for (let n = 0; n < round; n++) {
        this.known = Math.min(3, this.known + 1);
        this.turn = (this.turn + 2) % 3;
        turns.push(this.turn);
        const ab = this.known === 3 ? [23 / 12, -16 / 12, 5 / 12] : this.known === 2 ? [1.5, -0.5, 0] : [1, 0, 0];
        const time = m.time + (from + n + 1) * m.dt;
        steps.set([
          m.dt, this.meanMu, ab[0], ab[1], ab[2], this.turn, (this.turn + 1) % 3, (this.turn + 2) % 3,
          p.bounded ? 1 : 0, m.dt * PHYS_EVERY, p.tuning.moist / 100, p.tuning.friction / 100,
          p.tuning.convection / 100, time < p.stormsUntil ? 1 : 0, m.sunTurn(time), m.nest ? m.ringPart(time) : 0,
        ], (n * SLICE) / 4);
      }
      // What was recorded for the round before has to go first: these numbers take the place of its own.
      if (passes) await handOver();
      queue.writeBuffer(this.unif, 0, steps);
      for (let n = 0; n < round; n++) {
        const physics = (p.steps + from + n + 1) % PHYS_EVERY === 0;
        for (const x of this.passes) {
          if (x.physics && !physics) continue;
          for (let t = 0; t < this.tiles; t++) {
            pass.setBindGroup(0, this.group, [n * SLICE, (x.over === "cells" ? t : this.tiles + t) * SLICE]);
            pass.setPipeline(x.pipe);
            if (x.over === "cells") pass.dispatchWorkgroups(gx, gy, Math.min(this.tileLayers, NZ - t * this.tileLayers));
            else if (t * this.tileRows < gy) pass.dispatchWorkgroups(gx, Math.min(this.tileRows, gy - t * this.tileRows));
            if (++passes >= this.piece) await handOver();
          }
        }
      }
    }
    if (passes) await handOver();
    else pass.end();
    while (sent.length) await finish();
    this.ahead = true;
    m.stepped(count);
  }

  /** Bring the air back to memory, all of it or only these rows. */
  async fetch(rows?: [number, number]): Promise<void> {
    const m = this.model;
    if (!this.ahead || !m || m.edits !== this.edits) return;
    const { nx, ny } = this;
    const all: Stretch[] = [];
    for (const [name, a] of Object.entries(m.parts().air)) {
      const o = this.at[name as keyof typeof this.at];
      if (!rows) {
        all.push({ from: o, size: a.length, to: a, at: 0 });
        continue;
      }
      const high = name === "v" ? ny + 1 : ny;
      const size = nx * (Math.min(high - 1, rows[1] + 1) - rows[0] + 1);
      for (let at = nx * rows[0]; at < a.length; at += nx * high) all.push({ from: o + at, size, to: a, at });
    }
    await this.collect(all);
    if (!rows) this.ahead = false;
  }

  /** Fields for the map, from one of every so many cells each way, without bringing the air back. */
  async maps(m: ChannelModel, every: number): Promise<ModelMaps> {
    this.send(m);
    const { device, queue } = this.d;
    const mx = Math.floor(this.nx / every);
    const my = Math.floor(this.ny / every);
    const steps = new Float32Array(STEP_FLOATS);
    steps[STEP_FLOATS - 1] = every;
    queue.writeBuffer(this.unif, 0, steps);
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setBindGroup(0, this.group, [0, 0]);
    this.mapPipes.forEach((pipe, i) => {
      pass.setPipeline(pipe);
      pass.dispatchWorkgroups(Math.ceil((i ? mx : this.nx) / 16), Math.ceil((i ? my : this.ny) / 8));
    });
    pass.end();
    queue.submit([enc.finish()]);
    const maps = {} as ModelMaps;
    await this.collect(MAP_KEYS.map((key, i) => ({ from: this.at.cloud1 + i * mx * my, size: mx * my, to: (maps[key] = new Float32Array(mx * my)), at: 0 })));
    return maps;
  }

  /** Copy stretches of the buffer on the card into memory. */
  private async collect(all: Stretch[]): Promise<void> {
    if (this.lost) throw new Error(this.lost);
    const { device, queue } = this.d;
    const room = this.back.size / 4;
    while (all.length) {
      const enc = device.createCommandEncoder();
      const got: { size: number; to: Float32Array; at: number; here: number }[] = [];
      let here = 0;
      while (all.length && here < room) {
        const x = all[0];
        const size = Math.min(x.size, room - here);
        enc.copyBufferToBuffer(this.data, 4 * x.from, this.back, 4 * here, 4 * size);
        got.push({ size, to: x.to, at: x.at, here });
        here += size;
        if (size === x.size) all.shift();
        else all[0] = { from: x.from + size, size: x.size - size, to: x.to, at: x.at + size };
      }
      queue.submit([enc.finish()]);
      await withPatience(this.back.mapAsync(GPUMapMode.READ, 0, 4 * here), PATIENCE, "The synoptic model");
      const data = new Float32Array(this.back.getMappedRange(0, 4 * here));
      for (const g of got) g.to.set(data.subarray(g.here, g.here + g.size), g.at);
      this.back.unmap();
    }
  }
}
