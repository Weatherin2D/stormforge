/**
 * The air history of the 3D clouds: when each set of distances starts afresh,
 * and that the picture never shows one that has just done so. Also that the
 * built-in soundings make storms that turn the right way in each hemisphere.
 */
import { TRACE_MAX_DT, TRACE_PERIOD, traceShare, traceShareBetween, traceSteps } from "../src/sim/airTraceWgsl";
import { loadPreset } from "../src/skewt/creator/creatorPresets";

let failed = 0;
function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failed++;
}

{
  let t = 0;
  let total = 0;
  const a: number[] = [];
  const b: number[] = [];
  let longest = 0;
  for (const dt of Array.from({ length: 200 }, (_, n) => 3 + (n % 7) * 5)) {
    for (const s of traceSteps(t, dt)) {
      total += s.dt;
      longest = Math.max(longest, s.dt);
      if (s.resetA) a.push(total);
      if (s.resetB) b.push(total);
    }
    t += dt;
  }
  check(Math.abs(total - t) < 1e-6 && longest <= TRACE_MAX_DT, "all storm time is traced, in short steps");
  check(a.length === Math.floor(t / TRACE_PERIOD) && Math.abs(a.length - b.length) <= 1, `each set starts afresh once a period (${a.length} and ${b.length})`);
  const shown = Math.max(...a.map((x) => traceShare(x)), ...b.map((x) => 1 - traceShare(x)));
  check(shown < 1e-6, "a set that starts afresh is not in the picture");
}

{
  let worst = 0;
  for (let t = 0; t < 3 * TRACE_PERIOD; t += 1) worst = Math.max(worst, Math.abs(traceShare(t) + traceShare(t + TRACE_PERIOD / 2) - 1));
  check(worst < 1e-9, "the two sets always add up to one picture");
  check(traceShareBetween(TRACE_PERIOD - 100, TRACE_PERIOD + 100, 0.5) === 0, "nothing is blended across a fresh start of the first set");
  check(traceShareBetween(TRACE_PERIOD / 2 - 100, TRACE_PERIOD / 2 + 100, 0.5) === 1, "or of the second");
}

{
  // The wind of a storm that turns anticlockwise veers with height: its hodograph curves to the right.
  const curve = (hemi: "N" | "S") => {
    const p = loadPreset("1", hemi).filter((l) => l.p > 600);
    let turn = 0;
    const uv = p.map((l) => {
      const d = (l.d * Math.PI) / 180;
      return [-l.s * Math.sin(d), -l.s * Math.cos(d)];
    });
    for (let n = 2; n < uv.length; n++) {
      const ax = uv[n - 1][0] - uv[n - 2][0];
      const ay = uv[n - 1][1] - uv[n - 2][1];
      const bx = uv[n][0] - uv[n - 1][0];
      const by = uv[n][1] - uv[n - 1][1];
      turn += ax * by - ay * bx;
    }
    return turn;
  };
  check(curve("N") < 0 && curve("S") > 0, "the plains supercell is mirrored in the south");
}

console.log(failed ? `${failed} failed` : "OK");
process.exit(failed ? 1 : 0);
