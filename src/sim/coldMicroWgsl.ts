import {
  BIGG_A,
  BIGG_B,
  CD,
  CRYSTAL_MASS,
  C_S,
  D_S,
  GAMMA_275,
  GAMMA_35,
  GAMMA_3D,
  GAMMA_45,
  GAMMA_4D,
  GAMMA_5D2,
  HAIL_CONVERSION_TIME,
  HAIL_RECYCLE_GRAUPEL,
  ICE_AUTOCONVERSION_RATE,
  ICE_AUTOCONVERSION_THRESHOLD,
  ICE_FALL_SPEED,
  KA,
  KOENIG_A1,
  KOENIG_A2,
  LF,
  LS,
  MAX_CRYSTAL_MASS,
  MAX_NUCLEATED,
  N0G,
  N0H,
  N0R,
  N0S,
  NU,
  NUCLEATION_START,
  PSI,
  RHO_G,
  RHO_H,
  RHO_I,
  RHO_S,
  RHO_W,
  SC,
  SNOW_TO_GRAUPEL_RATE,
  SNOW_TO_GRAUPEL_THRESHOLD,
  T_HOMOGENEOUS,
} from "./coldMicrophysics";
import { landWgsl } from "./terrain";
import { CP, LV, RV } from "./thermo";

const f = (x: number) => {
  const s = x.toPrecision(9);
  return s.includes("e") || s.includes(".") ? s : `${s}.0`;
};

/** Time over which crystals too large for cloud ice become snow (s). */
const SPILL_TIME = 120;
/** Typical crystal in an anvil, which sets how many there are (kg). */
const ANVIL_CRYSTAL = 4e-11;

/**
 * The three-ice scheme of coldMicrophysics.ts on the GPU, with the same
 * constants. It differs in one way: the crystal count is worked out from
 * temperature and ice amount instead of being carried with the air, so rime
 * splinters are left out.
 *
 * Bindings: colThermo, warm, cold, w, rainAccum, snowDepth, land.
 */
export const coldMicroWgsl = (params: string) => /* wgsl */ `
${params}
@group(1) @binding(0) var<storage, read> colThermo: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> warm: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> cold: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read> w: array<f32>;
@group(1) @binding(4) var<storage, read_write> rainAccum: array<f32>;
@group(1) @binding(5) var<storage, read_write> snowDepth: array<f32>;
${landWgsl(6)}
const PI = 3.14159265;
const T0 = 273.15;
const TH = ${f(T_HOMOGENEOUS)};
const LV = ${f(LV)};
const LF = ${f(LF)};
const LS = ${f(LS)};
const CP = ${f(CP)};
const RV = ${f(RV)};
const CW = 4187.0;
const CICE = 2106.0;
const KA = ${f(KA)};
const PSI = ${f(PSI)};
const SMALL = 1e-9;
const KOENIG = array<vec2<f32>, 31>(
  ${KOENIG_A1.map((a, i) => `vec2<f32>(${f(a * 1e7)}, ${f(KOENIG_A2[i])})`).join(",\n  ")}
);

fn qsatLiq(T: f32, p: f32) -> f32 {
  let tc = T - T0;
  let e = 611.2 * exp(17.67 * tc / (tc + 243.5));
  return 0.622 * e / max(1.0, p - e);
}
fn qsatIce(T: f32, p: f32) -> f32 {
  let tc = T - T0;
  if (tc >= 0.0) { return qsatLiq(T, p); }
  let e = 611.21 * exp(22.587 * tc / (tc + 273.86));
  return max(1e-7, 0.622 * e / max(1000.0, p - e));
}
fn cooper(tc: f32) -> f32 {
  if (tc >= ${f(NUCLEATION_START)}) { return 0.0; }
  return min(${f(MAX_NUCLEATED)}, 5.0 * exp(-0.304 * tc)) * par.iceNuc;
}
/** Growth of one crystal at water saturation, kg/s. */
fn koenig(tc: f32, m: f32) -> f32 {
  let x = clamp(-tc, 1.0, 31.0) - 1.0;
  let k = min(29, i32(x));
  let a = KOENIG[k];
  let b = KOENIG[k + 1];
  let gm = m * 1000.0;
  return 1e-10 * mix(a.x * pow(gm, a.y), b.x * pow(gm, b.y), x - f32(k));
}
fn slope(q: f32, rho: f32, n0: f32, rhoX: f32) -> f32 {
  return sqrt(sqrt(PI * rhoX * n0 / (rho * q)));
}
fn fallA(rho: f32, rhoX: f32) -> f32 {
  return sqrt(4.0 * 9.81 * rhoX / (3.0 * ${f(CD)} * rho));
}
/** Sweep-out rate and ventilation of graupel or hail. */
fn rimer(q: f32, rho: f32, n0: f32, rhoX: f32) -> vec2<f32> {
  let l = slope(q, rho, n0, rhoX);
  let a = fallA(rho, rhoX);
  return vec2<f32>(
    PI * n0 * a * ${f(GAMMA_35)} / (4.0 * pow(l, 3.5)),
    n0 * (0.78 / (l * l) + ${f(0.31 * SC ** (1 / 3) * GAMMA_275)} * sqrt(a / ${f(NU)}) / pow(l, 2.75)),
  );
}
/** Water a rimer can freeze per second before its surface stays wet. */
fn freezable(vent: f32, tc: f32, qv: f32, p: f32, rho: f32) -> f32 {
  let heat = -KA * tc + LV * PSI * rho * (qsatLiq(T0, p) - qv);
  return max(0.0, 2.0 * PI * vent * heat / (rho * (LF + CW * tc)));
}
/** Sublimation of a rimer in one step. */
fn sublime(q: f32, qv: f32, T: f32, p: f32, rho: f32, vent: f32, dt: f32) -> f32 {
  let qsi = qsatIce(T, p);
  if (qv >= qsi) { return 0.0; }
  let a = LS * LS / (KA * RV * T * T);
  let b = 1.0 / (rho * qsi * PSI);
  return min(q, min(
    2.0 * PI * (1.0 - qv / qsi) * vent / (rho * (a + b)) * dt,
    (qsi - qv) / (1.0 + LS * LS * qsi / (CP * RV * T * T)),
  ));
}

/** Fall speeds of ice, snow, graupel, hail (m/s). */
fn speeds(q: vec4<f32>, rho: f32, rhoG: f32) -> vec4<f32> {
  var s = vec4<f32>(${f(ICE_FALL_SPEED)}, 0.0, 0.0, 0.0);
  if (q.y > SMALL) {
    s.y = ${f((C_S * GAMMA_4D) / 6)} * pow(slope(q.y, rho, ${f(N0S)}, ${f(RHO_S)}), ${f(-D_S)}) * sqrt(rhoG / rho);
  }
  if (q.z > SMALL) {
    s.z = fallA(rho, ${f(RHO_G)}) * ${f(GAMMA_45 / 6)} / sqrt(slope(q.z, rho, ${f(N0G)}, ${f(RHO_G)}));
  }
  if (q.w > SMALL) {
    let r = max(rho, 0.25);
    s.w = fallA(r, ${f(RHO_H)}) * ${f(GAMMA_45 / 6)} / sqrt(slope(q.w, r, ${f(N0H)}, ${f(RHO_H)}));
  }
  return s;
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = i32(id.x);
  let j = i32(id.y);
  let nx = i32(par.nx);
  let ny = i32(par.ny);
  let nz = i32(par.nz);
  if (i >= nx || j >= ny) { return; }
  let nxy = nx * ny;
  let ij = i + nx * j;
  let ground = floorAt(ij);
  let dt = par.dt;
  let rhoG = colThermo[0].z;
  var anyIce = false;

  for (var k: i32 = ground; k < nz; k = k + 1) {
    let idc = ij + nxy * k;
    let ww = warm[idc];
    let cc = cold[idc];
    var th = ww.x;
    var qv = max(0.0, ww.y);
    var qc = max(0.0, ww.z);
    var qr = max(0.0, ww.w);
    var qi = max(0.0, cc.x);
    var qs = max(0.0, cc.y);
    var qg = max(0.0, cc.z);
    var qh = max(0.0, cc.w);
    if (qc + qr + qi + qs + qg + qh < 1e-10) { continue; }
    let p = colThermo[k].x;
    let ex = colThermo[k].y;
    let rho = max(0.05, colThermo[k].z);
    let hf = LF / (CP * ex);
    let hs = LS / (CP * ex);

    // Rain colder than -38 C freezes at once.
    if (th * ex < TH && qr > 0.0) { qg = qg + qr; th = th + hf * qr; qr = 0.0; }

    // Cloud ice: new crystals, growth at the droplets' expense, sublimation.
    var T = th * ex;
    var tc = T - T0;
    if (tc < 0.0 && T >= TH) {
      let qsi = qsatIce(T, p);
      let limit = (qv - qsi) / (1.0 + LS * LS * qsi / (CP * RV * T * T));
      let nCooper = cooper(tc) / rho;
      var d = 0.0;
      if (limit > 0.0) {
        d = min(limit, max(0.0, nCooper * ${f(CRYSTAL_MASS)} - qi)) * min(1.0, dt / 20.0);
      }
      let q = qi + d;
      if (q > 1e-12) {
        let n = clamp(max(nCooper, q / ${f(ANVIL_CRYSTAL)}), q / ${f(MAX_CRYSTAL_MASS)}, q / ${f(CRYSTAL_MASS)});
        if (limit > 0.0) {
          let grow = min(nCooper, n) * koenig(tc, q / n) * ((qv - qsi) / max(1e-8, qsatLiq(T, p) - qsi)) * dt;
          d = d + clamp(grow, 0.0, max(0.0, limit - d));
        } else {
          let size = pow(6.0 * q / (PI * ${f(RHO_I)} * n), 1.0 / 3.0);
          let a = LS * LS / (KA * RV * T * T);
          let b = 1.0 / (rho * qsi * PSI);
          d = d - min(q, min(-limit, n * 2.0 * PI * size * (1.0 - qv / qsi) / (a + b) * dt));
        }
      }
      qi = max(0.0, qi + d);
      qv = max(0.0, qv - d);
      th = th + hs * d;
      let spill = max(0.0, qi - nCooper * ${f(MAX_CRYSTAL_MASS)}) * (1.0 - exp(-dt / ${f(SPILL_TIME)}));
      qi = qi - spill;
      qs = qs + spill;
    }

    // Snow.
    T = th * ex;
    tc = T - T0;
    if (tc < 0.0 && qi > 0.0) {
      let m = min(qi, ${f(ICE_AUTOCONVERSION_RATE)} * par.iceAuto * exp(0.025 * tc) *
        max(0.0, qi - ${f(ICE_AUTOCONVERSION_THRESHOLD)} * par.iceGate) * dt);
      qi = qi - m;
      qs = qs + m;
    }
    if (qs > SMALL) {
      let l = slope(qs, rho, ${f(N0S)}, ${f(RHO_S)});
      let fall = sqrt(rhoG / rho);
      let sweep = ${f((Math.PI * N0S * C_S * GAMMA_3D) / 4)} * pow(l, ${f(-3 - D_S)}) * fall;
      let vent = ${f(N0S)} * (0.78 / (l * l) +
        ${f((0.31 * SC ** (1 / 3) * GAMMA_5D2 * Math.sqrt(C_S)) / Math.sqrt(NU))} * sqrt(fall) * pow(l, ${f(-(D_S + 5) / 2)}));
      if (tc < 0.0) {
        let saci = min(qi, sweep * exp(0.025 * tc) * qi * dt);
        qi = qi - saci;
        let sacw = min(qc, sweep * qc * dt * par.riming);
        qc = qc - sacw;
        qs = qs + saci + sacw;
        th = th + hf * sacw;
        let qsi = qsatIce(T, p);
        let a = LS * LS / (KA * RV * T * T);
        let b = 1.0 / (rho * qsi * PSI);
        let rate = 2.0 * PI * (qv / qsi - 1.0) * vent / (rho * (a + b)) * dt;
        let room = (qv - qsi) / (1.0 + LS * LS * qsi / (CP * RV * T * T));
        let dep = select(-min(qs, min(-rate, -room)), min(rate, room), rate > 0.0);
        qs = max(0.0, qs + dep);
        qv = max(0.0, qv - dep);
        th = th + hs * dep;
      } else {
        let sacw = min(qc, sweep * qc * dt);
        qc = qc - sacw;
        qr = qr + sacw;
        let rate = 2.0 * PI * KA * tc * vent / (rho * LF) + CW * tc / LF * sweep * qc;
        let m = min(qs, min(rate * dt, CP * tc / LF));
        qs = qs - m;
        qr = qr + m;
        th = th - hf * m;
      }
    }

    // Graupel: rain freezing (Bigg), rimed snow, collection, melting.
    T = th * ex;
    tc = T - T0;
    if (tc < 0.0) {
      if (qr > SMALL) {
        let l = slope(qr, rho, ${f(N0R)}, ${f(RHO_W)});
        // Split so f32 does not overflow.
        let big = ${f(20 * Math.PI * Math.PI * BIGG_B * N0R * RHO_W * 1e-21)} / rho * pow(1000.0 / l, 7.0);
        let m = min(qr, big * (exp(${f(-BIGG_A)} * tc) - 1.0) * dt);
        qr = qr - m;
        qg = qg + m;
        th = th + hf * m;
      }
      let m = min(qs, ${f(SNOW_TO_GRAUPEL_RATE)} * par.snowAuto * exp(0.09 * tc) *
        max(0.0, qs - ${f(SNOW_TO_GRAUPEL_THRESHOLD)} * par.snowGate) * dt);
      qs = qs - m;
      qg = qg + m;
    }
    if (qg > SMALL) {
      let r = rimer(qg, rho, ${f(N0G)}, ${f(RHO_G)});
      if (tc < 0.0) {
        let gw = min(qc, r.x * qc * dt);
        let gr = min(qr, r.x * qr * dt);
        let gi = min(qi, r.x * 0.1 * qi * dt);
        let gs = min(qs, r.x * exp(0.09 * tc) * qs * dt);
        qc = qc - gw;
        qr = qr - gr;
        qi = qi - gi;
        qs = qs - gs;
        qg = qg + gw + gr + gi + gs;
        th = th + hf * (gw + gr);
        let s = sublime(qg, qv, T, p, rho, r.y, dt);
        qg = qg - s;
        qv = qv + s;
        th = th - hs * s;
      } else {
        let gw = min(qc, r.x * qc * dt);
        qc = qc - gw;
        qr = qr + gw;
        let rate = 2.0 * PI * KA * tc * r.y / (rho * LF) + CW * tc / LF * r.x * (qc + qr);
        let m = min(qg, min(rate * dt, CP * tc / LF));
        qg = qg - m;
        qr = qr + m;
        th = th - hf * m;
      }
    }

    // Hail: graupel in wet growth, or cycled through a strong updraft.
    T = th * ex;
    tc = T - T0;
    if (par.hail > 0.0 && tc < 0.0 && qg > SMALL) {
      let r = rimer(qg, rho, ${f(N0G)}, ${f(RHO_G)});
      let ice = 1.0 - CICE * tc / (LF + CW * tc);
      let wet = r.x * (qc + qr + 0.1 * qi + exp(0.09 * tc) * qs) >
        freezable(r.y, tc, qv, p, rho) + r.x * (qi + qs) * ice;
      let up = 0.5 * (w[idc] + w[idc + nxy]);
      let cycled = tc < -2.0 && tc > -35.0 && up > 8.0 && qg > ${f(HAIL_RECYCLE_GRAUPEL)} && qc + qr > 2e-4;
      if (wet || cycled) {
        let m = qg * (1.0 - exp(-dt * par.hail * select(0.35, 1.0, wet) / ${f(HAIL_CONVERSION_TIME)}));
        qg = qg - m;
        qh = qh + m;
      }
    }
    if (qh > SMALL) {
      let r = rimer(qh, rho, ${f(N0H)}, ${f(RHO_H)});
      if (tc < 0.0) {
        let s = r.x * dt * par.hail;
        let hw = min(qc, s * qc);
        let hr = min(qr, s * qr);
        var hi = min(qi, 0.1 * s * qi);
        var hs2 = min(qs, exp(0.09 * tc) * s * qs);
        let wet = (freezable(r.y, tc, qv, p, rho) +
          r.x * (qi + qs) * (1.0 - CICE * tc / (LF + CW * tc))) * dt;
        var frozen = hw + hr;
        if (frozen + hi + hs2 > wet) {
          hi = min(qi, s * qi);
          hs2 = min(qs, s * qs);
          frozen = min(hw + hr, max(0.0, wet - hi - hs2));
        }
        qc = qc - hw;
        qr = qr + hw - frozen;
        qi = qi - hi;
        qs = qs - hs2;
        qh = qh + frozen + hi + hs2;
        th = th + hf * frozen;
        let sub = sublime(qh, qv, T, p, rho, r.y, dt);
        qh = qh - sub;
        qv = qv + sub;
        th = th - hs * sub;
      } else {
        let hw = min(qc, r.x * qc * dt);
        qc = qc - hw;
        qr = qr + hw;
        let rate = (2.0 * PI * KA * tc * r.y / (rho * LF) + CW * tc / LF * r.x * (qc + qr)) * par.melting;
        let m = min(qh, min(rate * dt, CP * tc / LF));
        qh = qh - m;
        qr = qr + m;
        th = th - hf * m;
      }
    }

    // Cloud ice melts above 0 C. Below -38 C droplets freeze at once.
    T = th * ex;
    if (T > T0 && qi > 0.0) {
      let m = min(qi, (T - T0) * CP / LF);
      qi = qi - m;
      qc = qc + m;
      th = th - hf * m;
    } else if (T < TH) {
      qi = qi + qc;
      th = th + hf * qc;
      qc = 0.0;
      T = th * ex;
      let qsi = qsatIce(T, p);
      if (qi > 0.0 && qv < qsi) {
        let d = min(qi, (qsi - qv) / (1.0 + LS * LS * qsi / (CP * RV * T * T)));
        qi = qi - d;
        qv = qv + d;
        th = th - hs * d;
      }
    }
    warm[idc] = vec4<f32>(th, max(0.0, qv), max(0.0, qc), max(0.0, qr));
    cold[idc] = max(vec4<f32>(0.0), vec4<f32>(qi, qs, qg, qh));
    anyIce = anyIce || qi + qs + qg + qh > 0.0;
  }
  if (!anyIce) { return; }

  var landed = vec4<f32>(0.0);
  if (par.even < 0.5) {
    // Layer by layer from the top, as fallThrough() on the CPU.
    var above = vec4<f32>(0.0);
    for (var k: i32 = nz - 1; k >= ground; k = k - 1) {
      let idc = ij + nxy * k;
      let q = cold[idc];
      if (q.x + q.y + q.z + q.w + landed.x + landed.y + landed.z + landed.w <= 0.0) { continue; }
      let rho = max(0.05, colThermo[k].z);
      let all = q * rho * par.lev[k].x + landed;
      let left = all / (1.0 + speeds(max(q, above / rho), rho, rhoG) * dt * par.lev[k].y);
      above = left * par.lev[k].y;
      cold[idc] = above / rho;
      landed = max(vec4<f32>(0.0), all - left);
    }
  }
  // Fall, from the bottom up, so nothing falls twice in one step.
  for (var k: i32 = ground; k < nz && par.even > 0.5; k = k + 1) {
    let idc = ij + nxy * k;
    let q = cold[idc];
    if (q.x + q.y + q.z + q.w <= 0.0) { continue; }
    let rho = max(0.05, colThermo[k].z);
    cold[idc] = vec4<f32>(0.0);
    let dest = f32(k) - min(vec4<f32>(48.0), speeds(q, rho, rhoG) * dt / max(par.dz, 1.0));
    for (var s: i32 = 0; s < 4; s = s + 1) {
      if (q[s] <= 0.0) { continue; }
      let k0 = i32(floor(dest[s]));
      let upper = dest[s] - f32(k0);
      if (k0 >= ground) {
        cold[ij + nxy * k0][s] += q[s] * (1.0 - upper) * rho / colThermo[k0].z;
      } else {
        landed[s] += q[s] * (1.0 - upper) * rho * par.dz;
      }
      if (k0 >= ground - 1) {
        if (upper > 0.0) { cold[ij + nxy * (k0 + 1)][s] += q[s] * upper * rho / colThermo[k0 + 1].z; }
      } else {
        landed[s] += q[s] * upper * rho * par.dz;
      }
    }
  }
  // Snow lies where the air at the ground is freezing. The rest lands as water.
  if (warm[ij + nxy * ground].x * colThermo[ground].y <= T0) {
    snowDepth[ij] += landed.y / ${f(RHO_S)};
    landed.y = 0.0;
  }
  rainAccum[ij] += landed.x + landed.y + landed.z + landed.w;
}
`;
