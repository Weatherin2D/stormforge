import type { SimFields } from "./InitFromSounding";

/**
 * The fields with winds measured over the ground. On a map that moves with a storm the
 * solver keeps winds relative to the map. Maps, soundings, and wind arrows must not
 * show those: they would change with every change of the map's own speed.
 */
export function overGround(f: SimFields, frame: { u: number; v: number }): SimFields {
  if (frame.u === 0 && frame.v === 0) return f;
  return {
    ...f,
    u: f.u.map((u) => u + frame.u),
    v: f.v.map((v) => v + frame.v),
    u0: f.u0.map((u) => u + frame.u),
    v0: f.v0.map((v) => v + frame.v),
  };
}
