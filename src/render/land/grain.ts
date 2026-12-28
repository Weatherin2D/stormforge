/**
 * One repeating sheet of noise that the ground shader and the plants both read, so trees stand
 * exactly where the ground is drawn as woodland.
 */
import * as THREE from "three";
import { latticeHash } from "../../sim/landShapes";

const N = 256;
/** Cells across the sheet for the coarsest layer of each channel. */
const CELLS = [4, 4, 8, 32];
const LAYERS = [5, 5, 5, 3];

let sheet: Uint8Array<ArrayBuffer> | null = null;

function build(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(N * N * 4));
  const v = new Float32Array(N * N);
  const order = new Uint32Array(N * N);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    let amp = 1;
    for (let o = 0; o < LAYERS[c]; o++) {
      const f = CELLS[c] << o;
      if (f > N / 2) break;
      const lattice = new Float32Array(f * f);
      for (let q = 0; q < f * f; q++) lattice[q] = latticeHash(q % f, Math.floor(q / f), 500 + c * 17 + o);
      for (let y = 0; y < N; y++) {
        const fy = (y / N) * f;
        const j = Math.floor(fy);
        const ty = fy - j;
        const b = ty * ty * (3 - 2 * ty);
        const j1 = (j + 1) % f;
        for (let x = 0; x < N; x++) {
          const fx = (x / N) * f;
          const i = Math.floor(fx);
          const tx = fx - i;
          const a = tx * tx * (3 - 2 * tx);
          const i1 = (i + 1) % f;
          v[x + N * y] +=
            amp *
            ((lattice[i + f * j] * (1 - a) + lattice[i1 + f * j] * a) * (1 - b) +
              (lattice[i + f * j1] * (1 - a) + lattice[i1 + f * j1] * a) * b);
        }
      }
      amp *= 0.55;
    }
    // Even out the values: a share s of the sheet lies below s, so covers come out as painted.
    for (let q = 0; q < order.length; q++) order[q] = q;
    order.sort((p, q) => v[p] - v[q]);
    for (let r = 0; r < order.length; r++) out[order[r] * 4 + c] = Math.floor((r / order.length) * 256);
  }
  return out;
}

function data(): Uint8Array<ArrayBuffer> {
  return (sheet ??= build());
}

/** Noise at u, v (1 = one repeat), channel 0 to 3, the same as the graphics card reads it. */
export function grainAt(u: number, v: number, c: number): number {
  const d = data();
  const x = (u - Math.floor(u)) * N - 0.5;
  const y = (v - Math.floor(v)) * N - 0.5;
  const i = Math.floor(x);
  const j = Math.floor(y);
  const a = x - i;
  const b = y - j;
  const at = (p: number, q: number) => d[(((p + N) % N) + N * ((q + N) % N)) * 4 + c];
  return ((at(i, j) * (1 - a) + at(i + 1, j) * a) * (1 - b) + (at(i, j + 1) * (1 - a) + at(i + 1, j + 1) * a) * b) / 255;
}

export function grainTexture(): THREE.DataTexture {
  const t = new THREE.DataTexture(data(), N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}
