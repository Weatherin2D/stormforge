/**
 * The clear sky's colours through the day: finite and never negative, blue overhead by day, warm toward a low sun,
 * dark at night, changing smoothly as the sun sinks, and laid out as the shader reads them.
 */
import { SKY_STOPS_ROUND, SKY_STOPS_UP, skyColours } from "../src/render/skyColours";
import { DAYLIGHT_GLSL } from "../src/render/shaft/shaftShader";

let bad = false;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "BAD "} ${what}`);
  if (!ok) bad = true;
};

const n = SKY_STOPS_UP * SKY_STOPS_ROUND * 3;
const at = (sunDeg: number) => skyColours(Math.sin((sunDeg * Math.PI) / 180), new Float32Array(n));
/** RGB of view-elevation stop `up` and azimuth stop `round`. */
const stop = (t: Float32Array, up: number, round: number) => Array.from(t.slice((up * SKY_STOPS_ROUND + round) * 3, (up * SKY_STOPS_ROUND + round) * 3 + 3));
const TOP = SKY_STOPS_UP - 1, AWAY = SKY_STOPS_ROUND - 1;
const light = (t: Float32Array) => t.reduce((a, b) => a + b, 0) / n;

let finite = true, biggest = 0, jump = 0;
let last: Float32Array | null = null;
// Fine steps while the sun is crossing the horizon, where the light there changes fastest.
for (let deg = 90; deg >= -20; deg -= deg <= 3 && deg > -4 ? 0.05 : 0.25) {
  const t = at(deg);
  for (const v of t) {
    finite &&= Number.isFinite(v) && v >= 0;
    biggest = Math.max(biggest, v);
  }
  if (last) jump = Math.max(jump, ...t.map((v, i) => Math.abs(v - last![i]!)));
  last = t;
}
check(finite && biggest < 1.2, `every colour finite, none negative, brightest ${biggest.toFixed(2)}`);
check(jump < 0.06, `no jumps as the sun moves: at most ${jump.toFixed(3)} from one step to the next`);

for (const deg of [70, 40, 15]) {
  const [r, g, b] = stop(at(deg), TOP, AWAY);
  check(b! > 2 * r! && b! > g!, `sun ${deg}: blue overhead (${[r, g, b].map((v) => v!.toFixed(3)).join(" ")})`);
}
for (const deg of [3, 0]) {
  const t = at(deg);
  const [r, , b] = stop(t, 1, 0);
  const [ar] = stop(t, 1, AWAY);
  check(r! > 3 * b! && r! > 2 * ar!, `sun ${deg}: warm low toward the sun, more than away from it`);
}
{
  const [r, , b] = stop(at(-4), TOP, AWAY);
  check(b! > 2 * r!, "dusk: the sky overhead still blue");
}
check(light(at(30)) > 4 * light(at(-6)) && light(at(-6)) > light(at(-12)), "darker as the sun goes down");
check(light(at(-20)) === 0, "full night adds nothing: only the shader's own faint glow is left");

// The shader holds the same table.
const size = +(DAYLIGHT_GLSL.match(/uniform vec3 uSkyC\[(\d+)\]/)?.[1] ?? 0);
check(size === SKY_STOPS_UP * SKY_STOPS_ROUND, `the shader's table holds ${size} colours`);

if (bad) console.log("FAIL: sky");
else console.log("OK");
process.exitCode = bad ? 1 : 0;
