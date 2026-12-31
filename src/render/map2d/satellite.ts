/**
 * Satellite maps as a satellite would photograph them: sunlight from where the sun
 * stands, shadows of the storm on the cloud and ground around it, land and sea below.
 *
 * All panes share one WebGL canvas. Where that is missing `SatelliteImage.create`
 * returns null and the maps fall back to their plain colours.
 */
import {
  BASE_STEP,
  DEPTH_FULL,
  LIFT_FULL,
  SCENE_PLANES,
  SCENE_TAIL,
} from "../../sim/satelliteScene";
import { lightFragment, quadVertex, shapeFragment } from "./satelliteShaders";

export type SatelliteLook = "colour" | "grey" | "infrared";

/** Part of a pane to draw, in canvas pixels, and where the map lies there. */
export interface SatelliteFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  mapX: number;
  mapY: number;
  mapW: number;
  mapH: number;
}

/** Longest side of the cloud textures. */
const DETAIL = 1024;
/** Cells the cloud heights are carried on past the edge of a cloud. */
const SPREAD = 6;

export interface Program {
  id: WebGLProgram;
  at(name: string): WebGLUniformLocation | null;
}

interface Stage {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  shape: Program;
  light: Program;
}

let stage: Stage | null | undefined;

function openStage(): Stage | null {
  if (stage !== undefined) return stage;
  stage = null;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false });
    if (!gl || !gl.getExtension("EXT_color_buffer_float")) return stage;
    stage = {
      canvas,
      gl,
      shape: link(gl, shapeFragment),
      light: link(gl, lightFragment),
    };
    canvas.addEventListener("webglcontextlost", () => {
      // The next picture starts over on a new canvas.
      stage = undefined;
    });
  } catch (err) {
    console.warn("Satellite pictures are not available here", err);
  }
  return stage;
}

export function link(gl: WebGL2RenderingContext, fragment: string): Program {
  const id = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, quadVertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    gl.attachShader(id, s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error(gl.getShaderInfoLog(s) ?? "shader");
    }
  }
  gl.linkProgram(id);
  if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(gl.getProgramInfoLog(id) ?? "program");
  }
  const seen = new Map<string, WebGLUniformLocation | null>();
  return {
    id,
    at(name) {
      let u = seen.get(name);
      if (u === undefined) seen.set(name, (u = gl.getUniformLocation(id, name)));
      return u;
    },
  };
}

export class SatelliteImage {
  private readonly cells: WebGLTexture[];
  private readonly fine: WebGLTexture[];
  private readonly target: WebGLFramebuffer;
  private readonly ramp: WebGLTexture;
  private nx = 0;
  private ny = 0;
  private w = 0;
  private h = 0;
  private kmX = 1;
  private kmY = 1;
  /** Lowest cloud base, km. */
  private floor = 0;
  private tail = new Float32Array(SCENE_TAIL);

  static create(): SatelliteImage | null {
    const s = openStage();
    return s ? new SatelliteImage(s) : null;
  }

  private constructor(private readonly s: Stage) {
    const { gl } = s;
    const texture = (filter: number, small = filter) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, small);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.cells = [0, 1, 2, 3].map(() => texture(gl.LINEAR));
    this.fine = [0, 1].map(() => texture(gl.LINEAR, gl.LINEAR_MIPMAP_LINEAR));
    this.ramp = texture(gl.NEAREST);
    this.target = gl.createFramebuffer()!;
  }

  /** The graphics card dropped the canvas; a new image has to be made. */
  get lost(): boolean {
    return this.s !== stage || this.s.gl.isContextLost();
  }

  /** Take in a map from the simulation. `field`: its values as positions on the scale. */
  load(bytes: Uint8Array, field: Float32Array, nx: number, ny: number, extentX: number, extentY: number, lut: Uint8Array): void {
    const { gl, shape } = this.s;
    const n = nx * ny;
    this.nx = nx;
    this.ny = ny;
    this.kmX = extentX / 1000;
    this.kmY = extentY / 1000;
    this.tail = new Float32Array(bytes.slice(n * 4 * SCENE_PLANES, n * 4 * SCENE_PLANES + SCENE_TAIL * 4).buffer);

    const layers = [1, 2].map((plane) => readLayer(bytes, plane * n * 4, nx, ny));
    this.floor = Infinity;
    for (const l of layers) {
      for (let i = 0; i < l.length; i += 4) if (l[i + 3] > 0) this.floor = Math.min(this.floor, l[i + 1]);
    }
    this.floor = Number.isFinite(this.floor) ? Math.max(0, this.floor - 0.3) : 0;
    const surface = new Float32Array(n * 4);
    for (let i = 0, o = n * 12; i < surface.length; i++) surface[i] = bytes[o + i] / 255;
    const ground = new Float32Array(n * 4);
    for (let c = 0, o = n * 16; c < n; c++, o += 4) {
      ground[c * 4] = (bytes[o] * 256 + bytes[o + 1]) / 1000;
      ground[c * 4 + 1] = bytes[o + 2] / 255;
      ground[c * 4 + 2] = (bytes[o + 3] / 255) * LIFT_FULL;
      ground[c * 4 + 3] = field[c];
    }
    [...layers, surface, ground].forEach((data, i) => {
      gl.bindTexture(gl.TEXTURE_2D, this.cells[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, nx, ny, 0, gl.RGBA, gl.FLOAT, data);
    });
    gl.bindTexture(gl.TEXTURE_2D, this.ramp);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, lut.length / 3, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, lut);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    const longest = Math.max(extentX, extentY);
    const w = Math.max(1, Math.round((DETAIL * extentX) / longest));
    const h = Math.max(1, Math.round((DETAIL * extentY) / longest));
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    if (w !== this.w || h !== this.h) {
      this.w = w;
      this.h = h;
      this.fine.forEach((t, i) => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      });
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    }
    const t = this.tail;
    gl.useProgram(shape.id);
    this.common(shape);
    this.bind(shape, ["uHigh", "uLow", "", "uGround"], this.cells);
    gl.uniform2f(shape.at("uSize"), w, h);
    gl.uniform1f(shape.at("uPixel"), this.kmX / w);
    gl.uniform1f(shape.at("uTime"), t[9]);
    gl.uniform2f(shape.at("uHighAt"), t[10] - t[3], t[11] - t[4]);
    gl.uniform2f(shape.at("uLowAt"), t[10] - t[5], t[11] - t[6]);
    gl.uniform2f(shape.at("uStreak"), t[7], t[8]);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // Coarser copies for the long steps towards a low sun.
    for (const f of this.fine) {
      gl.bindTexture(gl.TEXTURE_2D, f);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
  }

  /** Draw part of the map; the picture is in the lower left of the returned canvas. */
  draw(look: SatelliteLook, f: SatelliteFrame): HTMLCanvasElement {
    const { gl, light, canvas } = this.s;
    // Panes differ in size. Only growing the canvas avoids clearing it all the time.
    if (canvas.width < f.w) canvas.width = f.w;
    if (canvas.height < f.h) canvas.height = f.h;
    const t = this.tail;
    gl.useProgram(light.id);
    this.common(light);
    this.bind(light, ["uTop", "uUnder", "uSurface", "uGround", "uRamp"], [...this.fine, this.cells[2], this.cells[3], this.ramp]);
    gl.uniform4f(light.at("uMap"), f.mapX - f.x, f.mapY - f.y, f.mapW, f.mapH);
    gl.uniform1f(light.at("uHeight"), f.h);
    gl.uniform1i(light.at("uMode"), look === "colour" ? 0 : look === "grey" ? 1 : 2);
    gl.uniform3f(light.at("uSunMid"), t[0], t[1], t[2]);
    gl.uniform3f(light.at("uLean"), t[16], t[17], t[18]);
    gl.uniform1f(light.at("uCeiling"), t[15] / 1000 + 0.6);
    gl.uniform1f(light.at("uFloor"), this.floor);
    gl.uniform2f(light.at("uGroundAt"), t[10], t[11]);
    gl.uniform1f(light.at("uFine"), this.kmX / this.w);
    gl.uniform1f(light.at("uWarm"), t[12]);
    gl.viewport(0, 0, f.w, f.h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return canvas;
  }

  dispose(): void {
    const { gl } = this.s;
    for (const t of [...this.cells, ...this.fine, this.ramp]) gl.deleteTexture(t);
    gl.deleteFramebuffer(this.target);
  }

  private common(p: Program): void {
    const { gl } = this.s;
    gl.uniform2f(p.at("uKm"), this.kmX, this.kmY);
    gl.uniform1i(p.at("uWrap"), this.tail[14] > 0.5 ? 1 : 0);
    gl.uniform1f(p.at("uCell"), Math.max(this.kmX / this.nx, this.kmY / this.ny));
  }

  private bind(p: Program, names: string[], textures: WebGLTexture[]): void {
    const { gl } = this.s;
    names.forEach((name, i) => {
      if (!name) return;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textures[i]);
      gl.uniform1i(p.at(name), i);
    });
    gl.activeTexture(gl.TEXTURE0);
  }
}

/** Top and base in km, 0, ln(1 + depth) per cell. Heights go on a little past the cloud. */
function readLayer(bytes: Uint8Array, from: number, nx: number, ny: number): Float32Array {
  const n = nx * ny;
  const out = new Float32Array(n * 4);
  const ring = new Uint8Array(n);
  let sumTop = 0;
  let sumBase = 0;
  let cloudy = 0;
  for (let c = 0; c < n; c++) {
    const o = from + c * 4;
    const top = (bytes[o] * 256 + bytes[o + 1]) / 1000;
    if (!top || !bytes[o + 3]) continue;
    out[c * 4] = top;
    out[c * 4 + 1] = Math.min(top, (bytes[o + 2] * BASE_STEP) / 1000);
    out[c * 4 + 3] = (bytes[o + 3] / 255) * DEPTH_FULL;
    ring[c] = 1;
    sumTop += top;
    sumBase += out[c * 4 + 1];
    cloudy++;
  }
  if (!cloudy) return out;
  for (let pass = 1; pass <= SPREAD; pass++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        if (ring[c]) continue;
        let top = 0;
        let base = 0;
        let count = 0;
        for (let y = Math.max(0, j - 1); y <= Math.min(ny - 1, j + 1); y++) {
          for (let x = Math.max(0, i - 1); x <= Math.min(nx - 1, i + 1); x++) {
            const b = x + y * nx;
            if (!ring[b] || ring[b] > pass) continue;
            top += out[b * 4];
            base += out[b * 4 + 1];
            count++;
          }
        }
        if (!count) continue;
        out[c * 4] = top / count;
        out[c * 4 + 1] = base / count;
        ring[c] = pass + 1;
      }
    }
  }
  for (let c = 0; c < n; c++) {
    if (ring[c]) continue;
    out[c * 4] = sumTop / cloudy;
    out[c * 4 + 1] = sumBase / cloudy;
  }
  return out;
}
