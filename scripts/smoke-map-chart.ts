/**
 * The chart style of the 2D maps: colours give their value back, bands sit on
 * round values and stay empty where there is nothing, and pressure levels are
 * read between the layers of the model.
 */
import { bandLevels, legendTicks, makeFill } from "../src/render/map2d/bands";
import { LUT_SIZE, Palette } from "../src/render/map2d/palette";
import { MAP_PRODUCTS, type MapProductId } from "../src/sim/mapProducts";
import { betweenLevels, mixLevels } from "../src/sim/pressureLevels";
import { windLevelOf } from "../src/sim/surfaceWinds";

let failed = 0;
function check(name: string, ok: boolean, more = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${more ? `: ${more}` : ""}`);
}

const ids = Object.keys(MAP_PRODUCTS) as MapProductId[];

// Every colour of every scale leads back to its own place.
const lost: string[] = [];
for (const id of ids) {
  const p = new Palette(MAP_PRODUCTS[id]);
  if (p.discrete || id === "vis" || id === "ir") continue;
  const from = Math.ceil(p.solidFrom * (LUT_SIZE - 1));
  const rgba = new Uint8Array((LUT_SIZE - from) * 4);
  for (let i = from; i < LUT_SIZE; i++) rgba.set([...p.lut.subarray(i * 3, i * 3 + 3), 255], (i - from) * 4);
  const back = new Float32Array(LUT_SIZE - from);
  p.decode(rgba, back);
  let worst = 0;
  back.forEach((t, i) => (worst = Math.max(worst, Math.abs(t - (i + from) / (LUT_SIZE - 1)))));
  if (worst > 0.02) lost.push(`${id} ${(worst * 100).toFixed(1)} %`);
}
check("colours give their value back within 2 % of the scale", !lost.length, lost.join(", "));

const wrong: string[] = [];
for (const id of ids) {
  if (id === "vis" || id === "ir") continue;
  const p = new Palette(MAP_PRODUCTS[id]);
  const { scale } = MAP_PRODUCTS[id];
  const levels = scale ? bandLevels(p, scale.min, scale.max) : [];
  if (levels.some((v, i) => i > 0 && v <= levels[i - 1])) wrong.push(`${id} levels do not rise`);
  if (scale && !p.discrete && (levels.length < 5 || levels.length > 40)) wrong.push(`${id} has ${levels.length} levels`);
  const { rgba } = makeFill(p, levels);
  if (p.solidFrom > 0 && !p.discrete && rgba[3] !== 0) wrong.push(`${id} paints nothing`);
  if (p.signed && rgba[Math.floor(LUT_SIZE / 2) * 4 + 3] !== 0) wrong.push(`${id} paints its zero`);
  if (!p.circular && rgba[LUT_SIZE * 4 - 1] !== 255) wrong.push(`${id} is thin at its top`);
  // Labels must have room, and the ends of the scale stay.
  const ticks = legendTicks(p, 240, (text) => text.length * 7);
  for (let i = 1; i < ticks.length; i++) {
    const a = ticks[i - 1];
    const b = ticks[i];
    const gap = b.at * 240 - b.text.length * 7 * b.shift - (a.at * 240 + a.text.length * 7 * (1 - a.shift));
    if (gap < 0) wrong.push(`${id} labels "${a.text}" and "${b.text}" collide`);
  }
}
check("bands and legends", !wrong.length, wrong.join("; "));

// Layers at 900, 800 and 700 hPa that hold ln p: a level gives its own ln p back.
const p0 = Float32Array.from([90000, 80000, 70000]);
const at = betweenLevels({ p0 } as never, 85000);
const lnp = at && mixLevels(at, (k) => Math.log(p0[k]));
check("850 hPa lies between 900 and 800", !!lnp && Math.abs(Math.exp(lnp) - 85000) < 5, lnp ? String(Math.exp(lnp)) : "none");

check("500 hPa maps carry 500 hPa winds", JSON.stringify(windLevelOf("t500")) !== JSON.stringify(windLevelOf("tsfc")));

if (failed) process.exitCode = 1;
