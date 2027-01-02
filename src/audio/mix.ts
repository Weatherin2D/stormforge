/**
 * How loud every sound should be for the weather and the place round the listener. No Web Audio here,
 * so tests can check it. Levels are gains on beds that are all made equally loud.
 */
import type { Bed } from "./beds";
import { clamp, smooth } from "./dsp";

export interface AudioWeather {
  /** Rain rate at the listener, mm/h. */
  rate: number;
  /** Share of hail 0..1 (0 = none). */
  hs: number;
  hailCm: number;
  /** Faint hail roar of a nearby hail core, 0..1. */
  hr: number;
  hailMax: number;
  /** Wind speed, m/s, gusts included. */
  wind: number;
  /** Stereo pan of the wind, -1 (left) .. 1 (right). */
  pan: number;
  /** 1 on the ground, falls to 0 with height. */
  air: number;
  /** Roar of rain falling nearby but not here, 0..1, and the side it is on, -1 .. 1. */
  far: number;
  farPan: number;
  /** How violent it is here, 0 = ordinary rain, 1 = the core of a severe storm or a blizzard. */
  force: number;
  /** Falling snow here, 0..1. */
  snow: number;
  /** The strongest tornado: how far (m, Infinity for none), its wind (m/s), whether it touches the ground, and its side. */
  torDist: number;
  torWind: number;
  torGround: boolean;
  torPan: number;
  /** Height of the sun, -1 .. 1 (above 0 by day), and whether it is morning. */
  sun: number;
  morning: boolean;
  /** Air temperature here, deg C. */
  temp: number;
  /** What is round the listener, all 0..1: woodland, green ground, buildings, water close by. */
  wood: number;
  green: number;
  town: number;
  water: number;
  waterPan: number;
  /** Size of the waves, m. */
  waves: number;
  /** Master volume 0..1. */
  vol: number;
  walk: boolean;
}

export interface Mix {
  beds: Partial<Record<Bed, number>>;
  /** Cut-off of the filters that distance closes, Hz. */
  shaftHz: number;
  tornadoHz: number;
  hailHz: number;
  /** How deep gusts and buffeting move the wind, 0..1. */
  gust: number;
  buffet: number;
  /** How often birds call, 0 = never. */
  birds: number;
}

/** A tornado is heard this far, m. */
export const tornadoReach = (wind: number): number => 2500 + 55 * wind;

/** `wet` is how wet things still are from earlier rain, 0..1. */
export function mixFor(s: AudioWeather, wet: number): Mix {
  const beds: Partial<Record<Bed, number>> = {};
  const air = clamp(s.air, 0, 1);

  // Rain: three strengths that give way to each other, and what it falls on.
  const lv = clamp(Math.log10(1 + s.rate) / 2.3, 0, 1);
  const amp = lv > 0.002 ? 1.4 * Math.pow(lv, 0.75) : 0;
  const force = clamp(s.force, 0, 1);
  const town = clamp(s.town, 0, 1);
  const wood = clamp(s.wood, 0, 1);
  const open = 1 - 0.35 * town - 0.3 * wood;
  beds.drizzle = amp * (1 - smooth(0.12, 0.42, lv));
  beds.steady = amp * smooth(0.06, 0.32, lv) * (1 - smooth(0.52, 0.85, lv)) * open;
  beds.downpour = amp * smooth(0.42, 0.85, lv) * open;
  beds.core = 1.3 * force * smooth(0.25, 0.65, lv) * air;
  beds.leaves = amp * wood * 0.9;
  beds.roofs = amp * town * 0.95;
  beds.puddles = 0.45 * smooth(0.1, 0.5, lv) * (1 - 0.6 * force) * wet * air;
  const far = clamp(s.far, 0, 1);
  beds.shaft = 0.8 * far * far;
  beds.drips = 0.4 * wet * (1 - smooth(0, 0.14, lv)) * (0.45 + 0.55 * Math.max(wood, town)) * air;

  // Wind: never quite silent out of doors.
  const w = clamp(s.wind / 32, 0, 1);
  const howl = smooth(0.36, 0.95, w);
  beds.air = 0.08 + 0.85 * Math.pow(w, 1.3);
  beds.gale = 1.15 * w * w;
  beds.howl = howl * (0.8 + 0.6 * town);
  beds.trees = (wood * 0.95 + s.green * 0.1) * smooth(0.04, 0.55, w) * air;
  beds.grass = 0.3 * (1 - 0.6 * wood) * (1 - town) * s.green * smooth(0.08, 0.5, w) * air * (1 - 0.7 * lv);
  const snow = clamp(s.snow, 0, 1);
  beds.snow = 0.8 * Math.sqrt(snow) * smooth(0.12, 0.7, w);

  // Hail.
  const hs = s.hs > 0.01 ? clamp(s.hs, 0, 1) : 0;
  const cm = hs > 0 ? s.hailCm : s.hailMax || 3;
  const size = clamp(cm / 5, 0, 1);
  beds.stones = hs * (0.55 + 0.65 * clamp(1 - size * 1.4, 0, 1)) * (0.5 + 0.5 * air);
  beds.bigStones = hs * 1.15 * smooth(0.12, 0.7, size) * air;
  beds.panels = hs * 0.85 * town * air;
  beds.hailRoar = hs * (0.25 + 0.4 * force) + s.hr * 0.18;

  // Tornado: a low rumble far off that opens into a roar, then breaking things.
  const strength = clamp(s.torWind / 70, 0, 1);
  const near = s.torDist < Infinity ? clamp(1 - s.torDist / tornadoReach(s.torWind), 0, 1) : 0;
  const tor = (s.torGround ? 1 : 0.3) * near * (0.55 + 0.45 * strength) * (0.4 + 0.6 * air);
  beds.tornado = 2.6 * Math.pow(tor, 1.35);
  beds.torrent = 1.7 * tor * smooth(0.35, 0.9, near);
  const close = s.torGround ? 1 - smooth(120, 900, s.torDist) : 0;
  beds.debris = 1.5 * close * strength * air;

  // Living and everyday sounds, which fall silent when a storm comes.
  const calm = 1 - smooth(4.5, 12, s.wind);
  const dry = 1 - smooth(0.02, 0.16, lv);
  const hush = calm * dry * (1 - smooth(0.25, 0.8, far)) * (1 - smooth(0, 0.15, tor)) * air * (1 - smooth(0, 0.2, snow));
  const day = smooth(-0.06, 0.12, s.sun);
  const night = 1 - day;
  const dawn = s.morning ? smooth(-0.1, 0, s.sun) * (1 - smooth(0.12, 0.45, s.sun)) : 0;
  const birds = hush * clamp(day + dawn, 0, 1) * smooth(2, 12, s.temp) * (0.3 + 0.7 * Math.max(wood, 0.7 * s.green)) * (1 - 0.5 * town) * (1 + 2 * dawn);
  beds.crickets = 0.42 * hush * night * smooth(9, 18, s.temp) * (0.25 + 0.75 * s.green) * (1 - 0.6 * town);
  beds.cicadas = 0.3 * hush * day * smooth(24, 32, s.temp) * (0.25 + 0.75 * wood) * (1 - 0.6 * town);
  beds.frogs = 0.4 * calm * night * air * smooth(8, 16, s.temp) * clamp(s.water + 0.6 * wet, 0, 1) * (1 - smooth(0.2, 0.5, lv)) * (1 - town);
  beds.surf = s.water * (0.35 + 0.65 * smooth(0.1, 2.5, s.waves)) * air;
  beds.city = town * (0.22 + 0.3 * day) * (1 - 0.7 * smooth(0.1, 0.6, lv)) * (0.4 + 0.6 * air);
  beds.siren = town > 0.05 && s.torDist < 6000 ? 0.75 * (1 - 0.5 * smooth(1500, 6000, s.torDist)) : 0;

  return {
    beds,
    shaftHz: 500 + 3200 * far * far,
    tornadoHz: 220 + 6000 * near * near * near,
    hailHz: clamp(5200 / (1 + 0.4 * cm), 1100, 5200),
    gust: 0.14 + 0.24 * w,
    buffet: 0.2 * smooth(0.3, 0.85, w),
    birds,
  };
}
