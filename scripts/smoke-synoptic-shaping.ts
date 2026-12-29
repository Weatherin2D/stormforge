/**
 * Weather made by hand: every piece has to do what its sliders say, alike in both hemispheres,
 * stay in the air afterwards, and never break the model.
 */
import { ChannelModel } from "../src/synoptic/ChannelModel";
import { neutral, newPiece, PATTERNS, patternPieces, PIECES, readEvents, TUNING, type Piece, type PieceKind } from "../src/synoptic/shaping";

let bad = 0;
function check(ok: boolean, msg: string): void {
  console.log(`${ok ? "  ok" : "FAIL"}  ${msg}`);
  if (!ok) bad++;
}

for (const south of [false, true]) {
  const sign = south ? -1 : 1;
  const m = new ChannelModel({ nx: 144, ny: 40, south, month: south ? 11 : 5, seed: 3, calm: true });
  m.runTo(6 * 3600);
  const base = m.snapshot();
  const look = (lon = 0, lat = 40) => {
    const a = m.maps();
    const at = (f: Float32Array) => f[Math.floor((lon + 180) / m.dLon) + m.nx * Math.floor((sign * lat - m.lat0) / m.dLat)];
    return { p: at(a.mslp), t: at(a.t850), z: at(a.z500), u: at(a.u250), v10: at(a.v10), u10: at(a.u10), cape: at(a.cape) };
  };
  const calm = look();
  const put = (kind: PieceKind, v: Record<string, number> = {}, dir = 90): Piece => {
    m.restore(base);
    const piece = newPiece(kind, 0, sign * 40, dir);
    Object.assign(piece.v, v);
    m.shape({ tuning: neutral(), pieces: [piece] }, false);
    return piece;
  };
  const near = (name: string, got: number, want: number, off: number) =>
    check(Math.abs(got - want) <= off, `${south ? "south" : "north"}, ${name}: ${got.toFixed(1)}, asked for ${want}`);

  put("low", { strength: 20 });
  near("low, hPa", look().p - calm.p, -20, 3);
  const east = look(8);
  check(sign * (east.v10 - look(-8).v10) > 4, "the wind goes around the low the right way");
  m.runTo(m.time + 6 * 3600);
  near("low six hours later, hPa", Math.min(...m.maps().mslp) - calm.p, -20, 7);
  put("high", { strength: 15 });
  near("high, hPa", look().p - calm.p, 15, 3);
  put("trough", { strength: 150 });
  near("upper trough, m", look().z - calm.z, -150, 60);
  put("ridge", { strength: 150 });
  near("upper ridge, m", look().z - calm.z, 150, 60);
  put("jet", { speed: 30 });
  near("jet, m/s", look().u - calm.u, 30, 9);
  put("lowjet", { speed: 15 });
  check(look().u10 - calm.u10 > 6 && Math.abs(look().u - calm.u) < 8, "the low-level jet blows near the ground and not above");
  put("warm", { heat: 8 });
  near("warm air, K", look().t - calm.t, 8, 2);
  put("front", { contrast: 12 });
  const step = look(0, 36).t - look(0, 44).t;
  m.restore(base);
  near("front, K more across it", step - (look(0, 36).t - look(0, 44).t), 12, 5);

  // A piece that builds up slowly gets there without a jump.
  m.restore(base);
  const slow = newPiece("high", 0, sign * 40);
  Object.assign(slow.v, { strength: 16, grow: 6, keep: 12 });
  m.shape({ tuning: neutral(), pieces: [slow] }, true);
  near("nothing at once, hPa", look().p - calm.p, 0, 0.5);
  m.runTo(m.time + 10 * 3600);
  check(m.working().length === 1, "it is still worked on");
  near("built up later, hPa", Math.max(...m.maps().mslp) - calm.p, 16, 6);
  m.runTo(m.time + 9 * 3600);
  check(m.working().length === 0, "and let go in the end");

  if (south) continue;
  // The same changes give the same weather, also through a save.
  const twice = () => {
    m.restore(base);
    const events = readEvents(JSON.parse(JSON.stringify([{ hour: 0, tuning: { ...neutral(), temp: 4, contrast: 130 }, pieces: [slow, newPieceFixed] }])));
    m.shape(events[0], false);
    m.runTo(m.time + 6 * 3600);
    return m.maps().mslp;
  };
  const newPieceFixed = newPiece("cyclone", 40, 20);
  const one = twice();
  check(twice().every((x, i) => x === one[i]), "a replay gives the same weather");
  check(readEvents([{ hour: 1, tuning: { temp: 1e9 }, pieces: [{ kind: "nonsense" }, { kind: "low", v: { strength: 900 } }] }])[0].pieces[0].v.strength === 50, "saves cannot ask for more than the sliders");

  // Sliders for the whole map.
  const tune = (key: string, x: number) => {
    m.restore(base);
    m.shape({ tuning: { ...neutral(), [key]: x }, pieces: [] }, false);
    return look();
  };
  near("air temperature, K", tune("temp", 10).t - calm.t, 10, 1);
  check(tune("contrast", 160).u > calm.u + 5, "more contrast, stronger jet");
  check(tune("upper", -8).cape > calm.cape, "cold air aloft, more storm energy");

  // All sliders at their ends.
  const coarse = new ChannelModel({ nx: 108, ny: 28, south: false, month: 6, seed: 3 });
  coarse.runTo(2 * 86400);
  const start = coarse.snapshot();
  const hard = (name: string, tuning: Record<string, number>, pieces: Piece[]) => {
    coarse.restore(start);
    coarse.shape({ tuning, pieces }, false);
    coarse.runTo(coarse.time + 6 * 3600);
    if (!coarse.healthy()) check(false, `${name} breaks the model`);
  };
  const before = bad;
  for (const info of PIECES) {
    const p = newPiece(info.kind, 0, 45, 60);
    for (const r of info.sliders) p.v[r.key] = r.key === "grow" ? 0 : r.max;
    hard(`${info.label} at its strongest`, neutral(), [p]);
  }
  for (const end of ["min", "max"] as const) hard(`all sliders at ${end}`, Object.fromEntries(TUNING.map((t) => [t.key, t[end]])), []);
  for (const p of PATTERNS) hard(p.label, neutral(), patternPieces(p.id, 0, 36));
  check(bad === before, "nothing on the panel breaks the model");
}

if (bad) {
  console.error(`FAIL: ${bad} checks`);
  process.exitCode = 1;
} else console.log("OK");
