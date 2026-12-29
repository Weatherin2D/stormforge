/**
 * Charts drawn on the graphics card at screen resolution, so lines and steps stay
 * sharp at any zoom. All panes share one WebGL canvas. Without WebGL 2
 * `ChartImage.create` returns null and `fieldImage.ts` paints plainer maps.
 */
import type { Fill } from "./bands";
import { chartFragment } from "./chartShaders";
import { LUT_SIZE, NO_DATA } from "./palette";
import { link, type Program, type SatelliteFrame } from "./satellite";

/** Ground of the whole area on a square grid, row 0 in the north. */
export interface LandSheet {
  side: number;
  /** Height (m), water 0..1, plants 0..1 and a spare, per point. */
  data: Float32Array;
  /** Shading per metre of rise between neighbouring points. */
  relief: number;
}

export type ChartMode = "ground" | "smooth" | "cells" | "classes" | "directions";
const MODES: ChartMode[] = ["ground", "smooth", "cells", "classes", "directions"];

/** Colour of land where nothing is painted, also behind the legend. */
export const PLAIN_LAND = "#2b2f2f";
const PLAIN = [0.168, 0.184, 0.184] as const;

/** Heights and cover from the setup's painted grids, whose row 0 is the south. */
export function landSheet(
  terrain: ArrayLike<number> | null | undefined,
  water: ArrayLike<number> | null | undefined,
  veg: ArrayLike<number> | null | undefined,
): LandSheet | null {
  const given = terrain ?? water ?? veg;
  if (!given || !given.length) return null;
  const side = Math.round(Math.sqrt(given.length));
  if (side * side !== given.length) return null;
  const fit = (a: ArrayLike<number> | null | undefined) => (a && a.length === given.length ? a : null);
  const h = fit(terrain);
  const w = fit(water);
  const v = fit(veg);
  const data = new Float32Array(side * side * 4);
  const rises: number[] = [];
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const from = i + j * side;
      const o = (i + (side - 1 - j) * side) * 4;
      data[o] = h?.[from] ?? 0;
      data[o + 1] = w?.[from] ?? 0;
      data[o + 2] = v?.[from] ?? 0;
      if (h && i > 0) rises.push(Math.abs(h[from] - h[from - 1]));
    }
  }
  // Steep places set the shading, so hills show on small areas and on whole countries.
  rises.sort((a, b) => a - b);
  const steep = rises.length ? rises[Math.floor(rises.length * 0.97)] : 0;
  return { side, data, relief: steep > 0.5 ? 0.42 / Math.max(steep, 6) : 0 };
}

interface Stage {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  program: Program;
  land: WebGLTexture;
  /** The sheet that `land` holds. */
  sheet: LandSheet | null;
}

let stage: Stage | null | undefined;

function openStage(): Stage | null {
  if (stage !== undefined) return stage;
  stage = null;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
    if (!gl) return stage;
    stage = { canvas, gl, program: link(gl, chartFragment), land: texture(gl, gl.LINEAR), sheet: null };
    canvas.addEventListener("webglcontextlost", () => {
      // The next picture starts over on a new canvas.
      stage = undefined;
    });
  } catch (err) {
    console.warn("Charts fall back to plain colours here", err);
  }
  return stage;
}

function texture(gl: WebGL2RenderingContext, filter: number): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, side, filter);
  for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
  return t;
}

export class ChartImage {
  private readonly field: WebGLTexture;
  private readonly fill: WebGLTexture;
  private readonly edges: WebGLTexture;

  static create(): ChartImage | null {
    const s = openStage();
    return s ? new ChartImage(s) : null;
  }

  private constructor(private readonly s: Stage) {
    const { gl } = s;
    this.field = texture(gl, gl.LINEAR);
    this.fill = texture(gl, gl.NEAREST);
    this.edges = texture(gl, gl.NEAREST);
    // Something to read before the first map arrives.
    this.load(new Float32Array([NO_DATA]), 1, 1);
    this.setFill({ rgba: new Uint8Array(LUT_SIZE * 4), edges: new Float32Array(LUT_SIZE * 2), levels: [] });
  }

  /** The graphics card dropped the canvas; a new image has to be made. */
  get lost(): boolean {
    return this.s !== stage || this.s.gl.isContextLost();
  }

  /** Scale positions of a map, row 0 in the north. */
  load(field: Float32Array, nx: number, ny: number): void {
    const { gl } = this.s;
    const data = new Float32Array(nx * ny * 2);
    for (let c = 0; c < nx * ny; c++) {
      if (field[c] < 0) continue;
      data[c * 2] = field[c];
      data[c * 2 + 1] = 1;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.field);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, nx, ny, 0, gl.RG, gl.FLOAT, data);
  }

  setFill(fill: Fill): void {
    const { gl } = this.s;
    gl.bindTexture(gl.TEXTURE_2D, this.fill);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, fill.rgba);
    gl.bindTexture(gl.TEXTURE_2D, this.edges);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, LUT_SIZE, 1, 0, gl.RG, gl.FLOAT, fill.edges);
  }

  /** Draw part of the map; the picture is in the lower left of the returned canvas. */
  draw(
    mode: ChartMode,
    f: SatelliteFrame,
    land: LandSheet | null,
    part: { x: number; y: number; w: number; h: number },
    lines: number,
  ): HTMLCanvasElement {
    const { gl, canvas, program } = this.s;
    // Panes differ in size. Only growing the canvas avoids clearing it all the time.
    if (canvas.width < f.w) canvas.width = f.w;
    if (canvas.height < f.h) canvas.height = f.h;
    if (land !== this.s.sheet || !land) {
      this.s.sheet = land;
      gl.bindTexture(gl.TEXTURE_2D, this.s.land);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, land?.side ?? 1, land?.side ?? 1, 0, gl.RGBA, gl.FLOAT, land?.data ?? new Float32Array(4));
    }
    gl.useProgram(program.id);
    [this.field, this.fill, this.edges, this.s.land].forEach((t, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.uniform1i(program.at(["uField", "uFill", "uEdges", "uLand"][i]), i);
    });
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform4f(program.at("uMap"), f.mapX - f.x, f.mapY - f.y, f.mapW, f.mapH);
    gl.uniform1f(program.at("uHeight"), f.h);
    gl.uniform4f(program.at("uPart"), part.x, part.y, part.w, part.h);
    gl.uniform1i(program.at("uMode"), MODES.indexOf(mode));
    gl.uniform1i(program.at("uHasLand"), land ? 1 : 0);
    gl.uniform1f(program.at("uRelief"), land?.relief ?? 0);
    gl.uniform1f(program.at("uLines"), lines);
    gl.uniform3f(program.at("uPlain"), ...PLAIN);
    gl.viewport(0, 0, f.w, f.h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return canvas;
  }

  dispose(): void {
    for (const t of [this.field, this.fill, this.edges]) this.s.gl.deleteTexture(t);
  }
}
