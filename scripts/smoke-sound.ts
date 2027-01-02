/**
 * The made sounds and how they are mixed: every sound is whole and loops without a click, the right
 * ones play for the weather, and gusts can never turn anything off.
 */
import { BEDS, HITS, makeBed, makeHits } from "../src/audio/beds";
import { mixFor, type AudioWeather } from "../src/audio/mix";

let failed = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) {
    failed++;
    console.log("FAIL", what);
  }
};

const RATE = 16000;
for (const [i, name] of BEDS.entries()) {
  const s = makeBed(name, RATE, 101 + i);
  for (const d of s) {
    let e = 0;
    let step = 0;
    let bad = false;
    for (let k = 0; k < d.length; k++) {
      if (!Number.isFinite(d[k])) bad = true;
      e += d[k] * d[k];
      if (k) step = Math.max(step, Math.abs(d[k] - d[k - 1]));
    }
    const rms = Math.sqrt(e / d.length);
    check(!bad, `${name}: not a number`);
    check(rms > 0.03 && rms < 0.2, `${name}: loudness ${rms.toFixed(3)}`);
    // The join from the end back to the start is no bigger a jump than others inside the loop.
    check(Math.abs(d[0] - d[d.length - 1]) <= step * 1.05 + 1e-6, `${name}: click where it loops`);
  }
}
for (const name of HITS) {
  for (const d of makeHits(name, RATE, 7)) {
    check(d.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.0001), `${name}: too loud or not a number`);
    check(Math.abs(d[d.length - 1]) < 0.02, `${name}: cut off at the end`);
  }
}

const calm: AudioWeather = {
  rate: 0, hs: 0, hailCm: 0, hr: 0, hailMax: 3, wind: 2, pan: 0, air: 1, far: 0, farPan: 0, force: 0, snow: 0,
  torDist: Infinity, torWind: 0, torGround: false, torPan: 0, sun: 0.5, morning: true, temp: 18,
  wood: 0.4, green: 0.6, town: 0, water: 0, waterPan: 0, waves: 0, vol: 0.75, walk: false,
};
const at = (more: Partial<AudioWeather>, wet = 0) => mixFor({ ...calm, ...more }, wet);
const on = (m: ReturnType<typeof at>, name: (typeof BEDS)[number]) => (m.beds[name] ?? 0) > 0.02;

const morning = at({});
check(morning.birds > 0.3 && !on(morning, "crickets"), "birds by day");
const night = at({ sun: -0.5 });
check(night.birds === 0 && on(night, "crickets"), "crickets by night");
check(!on(at({ sun: -0.5, temp: 3 }), "crickets"), "no crickets in the cold");
const storm = at({ rate: 100, wind: 28, force: 1, hs: 0.6, hailCm: 4 });
check(storm.birds === 0 && !on(storm, "crickets") && on(storm, "downpour") && on(storm, "howl") && on(storm, "bigStones"), "a severe storm");
check(on(at({ rate: 10, town: 0.8 }), "roofs"), "rain on roofs in town");
check(on(at({ water: 0.8 }), "surf"), "surf by the water");
const farTor = at({ torDist: 4000, torWind: 60, torGround: true });
const nearTor = at({ torDist: 200, torWind: 60, torGround: true, town: 0.5 });
check(on(farTor, "tornado") && !on(farTor, "debris") && farTor.tornadoHz < 900, "a far tornado is a dull rumble");
check(on(nearTor, "debris") && on(nearTor, "siren") && nearTor.tornadoHz > 3000, "a near tornado breaks things");
check(!on(morning, "siren") && !on(morning, "tornado"), "no siren on a calm day");
for (let w = 0; w <= 60; w += 5) {
  const m = at({ wind: w });
  check(m.gust + m.buffet < 0.6, `gusts cut too deep at ${w} m/s`);
  check(Object.values(m.beds).every((v) => Number.isFinite(v) && v >= 0), `bad level at ${w} m/s`);
}

if (failed) process.exitCode = 1;
else console.log(`sound ok: ${BEDS.length} lasting sounds, ${HITS.length} single ones`);
