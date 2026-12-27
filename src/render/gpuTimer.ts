/** What EXT_disjoint_timer_query_webgl2 offers, as far as it is used here. */
interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

/**
 * Times one pass on the graphics card, now and then. Answers arrive some frames later, so nothing
 * ever waits for them. Where the browser has no such clock it stays silent.
 */
export class GpuTimer {
  private readonly ext: TimerExt | null;
  private query: WebGLQuery | null = null;
  private open = false;
  private wait = 0;

  /** every: frames between two measurements. */
  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly every: number,
  ) {
    this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2") as TimerExt | null;
  }

  begin(): void {
    if (!this.ext || this.query || --this.wait > 0) return;
    this.query = this.gl.createQuery();
    if (!this.query) return;
    this.wait = this.every;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.query);
    this.open = true;
  }

  /** Ends the measurement and returns the last one that has come in, ms, once. */
  end(): number | null {
    const { gl, ext, query } = this;
    if (!ext || !query) return null;
    if (this.open) {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      this.open = false;
      return null;
    }
    if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) return null;
    const ms = (gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6;
    const broken = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    this.drop();
    return broken || !(ms > 0) ? null : ms;
  }

  /** Forget the running measurement: what it timed has changed. */
  drop(): void {
    if (this.query && !this.open) {
      this.gl.deleteQuery(this.query);
      this.query = null;
    }
  }
}
