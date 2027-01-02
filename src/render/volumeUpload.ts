import * as THREE from "three";

/**
 * Fills 3D textures a few slices at a time. The usual way sends a whole texture to the graphics card in one go,
 * and for the clouds of a large grid that holds up the picture for several frames.
 */
export class VolumeUpload {
  private readonly gl: WebGL2RenderingContext;
  private way: WebGLBuffer | null = null;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
  }

  /** A texture with four values per texel and room on the graphics card, but nothing in it yet (all zero). */
  create(nx: number, ny: number, nz: number, type: THREE.TextureDataType, mips: boolean): THREE.Data3DTexture {
    const tex = new THREE.Data3DTexture(null, nx, ny, nz);
    tex.format = THREE.RGBAFormat;
    tex.type = type;
    tex.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
    tex.unpackAlignment = 1;
    tex.generateMipmaps = mips;
    tex.flipY = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.source.dataReady = false;
    tex.needsUpdate = true;
    this.renderer.initTexture(tex);
    return tex;
  }

  /**
   * Slices z0 up to z1 of `data`, which holds the whole texture. They go by way of a buffer, from which the graphics
   * card fetches them by itself. Sent straight into the texture, each piece makes Windows set aside room for all of it:
   * gigabytes for one picture of a 512 x 512 grid.
   */
  slices(tex: THREE.Data3DTexture, data: Uint8Array | Uint16Array, z0: number, z1: number): void {
    const { gl } = this;
    const { width, height } = tex.image;
    const one = width * height * 4;
    this.bind(tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, (this.way ??= gl.createBuffer()));
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data.subarray(z0 * one, z1 * one), gl.STREAM_DRAW);
    gl.texSubImage3D(
      gl.TEXTURE_3D, 0, 0, 0, z0, width, height, z1 - z0, gl.RGBA,
      data instanceof Uint16Array ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, 0,
    );
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    this.renderer.state.unbindTexture();
  }

  /** Smaller copies for looks from afar, once all slices are in. */
  mips(tex: THREE.Data3DTexture): void {
    this.bind(tex);
    this.gl.generateMipmap(this.gl.TEXTURE_3D);
    this.renderer.state.unbindTexture();
  }

  private bind(tex: THREE.Data3DTexture): void {
    const held = (this.renderer.properties.get(tex) as { __webglTexture?: WebGLTexture }).__webglTexture;
    if (held) this.renderer.state.bindTexture(this.gl.TEXTURE_3D, held);
  }
}
