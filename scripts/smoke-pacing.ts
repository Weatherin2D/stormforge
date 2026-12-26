/**
 * The live view must move in constant small steps. Runs the pacing rule against
 * fast and slow machines and checks that no picture jumps, that steps keep one
 * length, and that a machine that can hold the selected speed does.
 */
import { SIM_SPEEDS } from "../src/sim/SaveFile";
import { pictureInterval, pictureOwed, stepLength } from "../src/sim/pacing";

let bad = 0;
const check = (name: string, ok: boolean, value: string) => {
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${name}: ${value}`);
};

const interval = pictureInterval(64000, 64000);
check("a 30 m/s storm crosses 64 km in many pictures", 64000 / 30 / interval >= 199, `${(64000 / 30 / interval).toFixed(0)} pictures`);
check("small and huge maps stay in range", pictureInterval(1000, 1000) === 2 && pictureInterval(1e7, 1e7) === 60, "2 to 60 s");

/** Wall seconds one step costs: a fixed part and a part per storm second. */
for (const [machine, fixed, perSec] of [["fast", 0.004, 0.0005], ["slow", 0.05, 0.02]] as const) {
  for (const rate of SIM_SPEEDS) {
    const step = stepLength(rate, interval);
    let wall = 0;
    let debt = 0;
    let time = 0;
    let since = 0;
    let shown = 0;
    let jump = 0;
    let freeAt = 0;
    let lastView = -1;
    while (wall < 20) {
      wall += 1 / 60;
      debt = Math.min(0.35, debt + 1 / 60);
      if (wall < freeAt) continue;
      if (pictureOwed(since, step, interval) || (since > 0 && wall - lastView > 0.15)) {
        jump = Math.max(jump, time - shown);
        shown = time;
        since = 0;
        lastView = wall;
        freeAt = wall + 0.02;
      } else if (debt * rate >= step * 0.999) {
        debt = Math.max(0, debt - step / rate);
        time += step;
        since += step;
        freeAt = wall + fixed + perSec * step;
      }
    }
    const got = time / 20;
    const holds = machine === "slow" || rate > 100 || got > rate * 0.9;
    check(`${machine} machine at ${rate}x`, jump <= interval * 1.001 && jump > 0 && got <= rate * 1.05 && holds, `step ${step.toFixed(2)} s, largest jump ${jump.toFixed(1)} s, runs at ${got.toFixed(0)}x`);
  }
}
if (bad) {
  console.log("FAIL: pacing");
  process.exit(1);
}
console.log("OK");
