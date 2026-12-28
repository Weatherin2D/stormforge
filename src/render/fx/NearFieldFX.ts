/**
 * Near-field rain and hail: the individual drops, stones, splashes and ripples
 * you see (and hear) when you stand in the weather.
 *
 * One all-in-one system: every rain particle fades with a single smooth
 * "is it raining here" value, so there is no edge where streaks switch on, and
 * nothing at all falls in dry air. Hail only exists inside the hail core.
 *
 * Everything is stored relative to the camera (the box of particles follows
 * you and wraps), so float precision never degrades far from the domain centre.
 * Drawn after the cloud picture, in screen space, as thin motion-blurred
 * streaks, shaded hailstones and ripple rings.
 */
import * as THREE from "three";
import type { LocalWx } from "./localWeather";
import { PLANT_MASK_GLSL, type PlantMask } from "./plantMask";

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const ss = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const RND = Math.random;
const TAU = Math.PI * 2;

/** Particle capacity: rain drops, hail, resting stones, chips and splashes, ripples. */
/** Extra drops in light and moderate rain, so a drizzle still reads as rain (heavy rain is unchanged). */
const LIGHT_BOOST = 500;
/** Above this height (m) the particle floor follows the viewer instead of the ground. */
const ALOFT_AT = 10;
/** Height of the viewer over the particle floor while aloft, m (half the drop box). */
const ALOFT_REF = 13;
const NRM = 9600;
/** Snowflakes, and the half-width / height (m) of the box they drift in. */
const NSN = 9000;
const SNR = 11;
const SNH = 10;
/** Every third raindrop falls in this wider ring (m), so heavy rain has depth behind the near drops. */
const BOXF = 46;
const HM = 2600;
const LM = 4000;
const CM = 1000;
const RM = 600;
/** Floats per instance: aP(4) aV(4) aA(2) aS(2). */
const STR = 12;
/** Half-width (m) and height (m) of the box of rain around the camera. */
const BOXR = 17;
const BOXH = 26;
/** Half-width and top (m) of the hail box. */
const HB = 26;
const HH = 36;
/** Squares across the map of woodland round the viewer, and the heights (m) between which treetops catch what falls. */
const WOODS = 9;
const CROWN_LOW = 11;
const CROWN_TOP = 19;

interface Hail {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  D: number; vt: number;
  b: number; rest: number; sd: number; clr: number;
  a0: number; w: number; t: number;
}
interface Litter { x: number; z: number; D: number; sd: number; clr: number; a0: number; t: number; life: number }
interface Chip { x: number; y: number; z: number; vx: number; vy: number; vz: number; w: number; life: number; t: number; a: number }
interface Ripple { x: number; z: number; t: number; life: number; rad: number }

export interface FxFrame {
  /** Seconds since the last frame (0 holds everything still). */
  dt: number;
  /** Camera movement since the last frame, metres east / south. */
  moveX: number;
  moveZ: number;
  /** Camera height above the local ground, metres. */
  agl: number;
  /** Camera basis (world axes: x east, y up, z south). */
  right: THREE.Vector3;
  up: THREE.Vector3;
  fwd: THREE.Vector3;
  tanHalfFov: number;
  /** Render height in pixels and aspect (w / h). */
  viewH: number;
  aspect: number;
  /** Wind the rain is carried by, m/s toward +x (east) and +z (south). */
  windX: number;
  windZ: number;
  wx: LocalWx;
  /** Particle density multiplier (1 = the full look). */
  density: number;
  /** 0..1 how violent it is here: 0 for ordinary rain, 1 in the core of a severe storm or a blizzard. */
  force: number;
  /** Rain drops, splashes and ripples on / off. */
  rainOn: boolean;
  /** Snowflakes on / off, and the depth of snow lying here, m. */
  snowOn: boolean;
  snowLying: number;
  /** Hailstones on / off. */
  hailOn: boolean;
  /** Drop thickness multiplier. */
  rainSize: number;
  /** Streak (motion blur) length multiplier. */
  streak: number;
  /** 0..1 overall opacity (fades while flying fast). */
  opacity: number;
  /** 1 in a wood, 0 in the open, at metres east / south of the viewer. Null where no land is painted. */
  woodAt: ((dx: number, dz: number) => number) | null;
  /** Light on the particles, linear 0..1.7 per channel. */
  lum: [number, number, number];
  /** Called when a stone lands: size cm, impact speed, offset east/south from the camera (m). */
  onHail?: (Dcm: number, vin: number, dx: number, dz: number) => void;
}

const COMMON = /* glsl */ `
precision highp float;
uniform vec3 uC;uniform mat3 uB;uniform float uTN,uH,uAsp;
vec3 camv(vec3 w){vec3 v=w-uC;return vec3(dot(v,uB[0]),dot(v,uB[1]),dot(v,uB[2]));}
`;

const SVS =
  COMMON +
  /* glsl */ `
in vec4 aP;in vec4 aV;in vec2 aA;in vec2 aS;
out vec2 vC;out float vA,vT,vLw,vPx,vZ;out vec3 vS;out vec2 vDn;
void main(){
  float side=position.x*2.-1.,tail=position.y;
  float sp=length(aV.xyz);vec3 dir=sp>1e-3?aV.xyz/sp:vec3(0.,-1.,0.);
  float Ln=(aA.y>.5&&aA.y<1.5)?sp*aV.w:max(sp*aV.w,aP.w);vec3 hd=aP.xyz,tl=hd-dir*Ln;
  vec3 ch=camv(hd),ct=camv(tl);vA=aA.x;vT=aA.y;vC=vec2(0.);vLw=1.;vPx=1.;vZ=1.;vS=vec3(aS,aP.w);
  if(ch.z<.08&&ct.z<.08){gl_Position=vec4(2.,2.,2.,1.);return;}
  if(ch.z<.08)ch=mix(ch,ct,(.08-ch.z)/(ct.z-ch.z));
  if(ct.z<.08)ct=mix(ct,ch,(.08-ct.z)/(ch.z-ct.z));
  float k=uH*.5/uTN;vec2 ph=ch.xy/ch.z*k,pt=ct.xy/ct.z*k;
  float zm=max(.5*(ch.z+ct.z),.1),wt=aP.w/zm*k,mn=vT<.5?1.3:(vT>2.5?1.7:2.3),wpx=max(vT<.5||vT>2.5&&aV.w>.004?min(wt,uH*.0045):wt,mn);vPx=wpx;vA*=mix(vT<.5?.4:.65,1.,clamp(wt/mn,0.,1.));
  vec2 d=ph-pt;float len=length(d);vec2 dn=len>1e-3?d/len:vec2(0.,-1.),nr=vec2(-dn.y,dn.x);
  vec2 pe=tail<.5?ph+dn*wpx*.5:pt-dn*wpx*.5;pe+=nr*side*wpx*.5;
  vZ=tail<.5?ch.z:ct.z;vLw=len/wpx;vDn=dn;vC=vec2(side*.5,tail<.5?-.5:vLw+.5);
  gl_Position=vec4(pe.x/(uAsp*uH*.5),pe.y/(uH*.5),0.,1.);
}`;

/** Draws what look() made, except where a plant stands in front of it. */
const BEHIND = /* glsl */ `void main(){look();vec2 p=plantHere();o.a*=1.-p.y*smoothstep(-.1,.2,vZ-p.x);if(o.a<.004)discard;}`;

const SFS = /* glsl */ `
precision highp float;
in vec2 vC;in float vA,vT,vLw,vPx,vZ;in vec3 vS;in vec2 vDn;uniform vec3 uLum;out vec4 o;
${PLANT_MASK_GLSL}
float h31(vec3 p){p=fract(p*.3183099+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float vn(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);
  return mix(mix(mix(h31(i),h31(i+vec3(1,0,0)),f.x),mix(h31(i+vec3(0,1,0)),h31(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(h31(i+vec3(0,0,1)),h31(i+vec3(1,0,1)),f.x),mix(h31(i+vec3(0,1,1)),h31(i+vec3(1,1,1)),f.x),f.y),f.z);}
void look(){
  float s=vC.y,sc=clamp(s,0.,vLw);vec2 q=vec2(vC.x,s-sc);float d=length(q);
  if(vT<.5){float m=smoothstep(.5,.26,d);if(m<.01)discard;float t=clamp(s/max(vLw,.001),0.,1.);o=vec4(uLum*1.45+.04,m*vA*mix(1.,.22,t));return;}
  if(vT>2.5){
    // Snowflake: a soft tuft when small, a ragged six-armed clump once it is big enough to see.
    float big=smoothstep(7.,20.,vPx),r=d*2.;float m=smoothstep(1.,.25,r);
    if(big>.01){vec2 e=vec2(vC.x,(s-.5*vLw)/(1.+vLw))*2.;float a=atan(e.y,e.x)+vS.y,rr=length(e);
      float arm=abs(mod(a,1.0472)-.5236);float w=rr*sin(arm);
      float star=smoothstep(.13,.03,abs(rr*sin(.5236-arm)))*step(rr,.95)+smoothstep(.09,.0,abs(w-.16*(1.-rr)))*step(.25,rr)*step(rr,.8)*.6;
      float tuft=smoothstep(.95,.2,rr+.55*(vn(vec3(e*3.2+vS.x*31.,vS.x*9.))-.4));
      m=mix(m,clamp(star*.75+tuft*.6,0.,1.),big);}
    if(m<.01)discard;o=vec4(uLum*1.9+.05,m*vA);return;}
  if(vT>1.5){float m=smoothstep(.5,.26,d);if(m<.01)discard;
    vec2 e=q*2.;float nz=sqrt(max(0.,1.-dot(e,e)));vec3 n=vec3(e,nz),Ld=normalize(vec3(-.35,.75,.55));
    float df=.42+.58*clamp(dot(n,Ld),0.,1.),sp=pow(clamp(dot(reflect(vec3(0.,0.,-1.),n),Ld),0.,1.),22.);
    vec3 col=vec3(.88,.94,1.)*uLum*df*1.25+vec3(1.)*sp*(uLum.r+uLum.g+uLum.b)*.55;
    o=vec4(col,m*vA*(.72+.28*(1.-nz)));return;}
  // hailstone: lumpy, irregular, either milky-opaque or glassy with growth rings and a cloudy core
  float sd=fract(vS.x),clr=floor(vS.x),lump=clamp(vS.z/.085,.3,1.);
  vec2 hp=vec2(vC.x,(s-.5*vLw)/(1.+vLw));
  float ca=cos(vS.y),sa=sin(vS.y);
  float rl=length(hp);vec2 u=rl>1e-3?hp/rl:vec2(1.,0.);vec2 ur=vec2(ca*u.x-sa*u.y,sa*u.x+ca*u.y);
  float R=.5*(1.03-.2*lump*vn(vec3(ur*1.7+sd*29.,sd*7.)));
  float aa=.75/max(vPx,1.)+.012;
  float m=1.-smoothstep(R-aa,R+aa,rl);if(m<.01)discard;
  vec2 ne=hp/R;float r2=dot(ne,ne);if(r2>1.){ne*=inversesqrt(r2);r2=1.;}
  float nz=sqrt(max(0.,1.-r2)),rad=sqrt(r2);
  vec2 nr=vec2(ca*ne.x-sa*ne.y,sa*ne.x+ca*ne.y);
  vec3 p3=vec3(nr,nz)*(2.1+1.6*lump)+sd*37.;
  float h0=vn(p3);vec2 g=vec2(vn(p3+vec3(.35,0.,0.))-h0,vn(p3+vec3(0.,.35,0.))-h0);
  float big=clamp((vPx-5.)/18.,0.,1.);
  vec3 n=normalize(vec3(ne,nz+.001));
  vec3 nn=normalize(n-vec3(g,0.)*(2.4*lump*(.2+.8*big)+.3));
  vec2 nrm=vec2(-vDn.y,vDn.x);vec3 Ld=normalize(vec3(dot(vec2(-.35,.75),nrm),dot(vec2(-.35,.75),-vDn),.55));
  float ndl=dot(nn,Ld),wrap=clamp((ndl+.35)/1.35,0.,1.),fres=pow(1.-nz,2.2);
  vec3 rf=reflect(vec3(0.,0.,-1.),nn);float rd=clamp(dot(rf,Ld),0.,1.);
  float sp1=pow(rd,55.),sp2=pow(rd,9.);
  vec3 milk=mix(vec3(.58,.65,.77),vec3(.97,.98,.995),wrap);
  float rings=.5+.5*sin(rad*(15.+14.*sd)+(h0-.5)*5.);
  float core=smoothstep(.78,.1,rad)*(.45+.55*vn(p3*.6+7.));
  vec3 glass=mix(vec3(.58,.69,.82),vec3(.93,.97,1.),.3+.4*rings*(1.-.4*rad)+.5*fres);
  glass+=vec3(.55,.68,.85)*pow(clamp(.5-.5*ndl,0.,1.),3.)*.35*(1.-core);
  vec3 body=clr>.5?mix(glass,milk*.95,core*.8):milk;
  float lm=(uLum.r+uLum.g+uLum.b)/3.;
  vec3 UL=uLum+.05;vec3 col=body*UL*2.3+vec3(.55,.62,.7)*UL*.2+vec3(1.)*(sp1*1.3+sp2*.1)*lm*1.3;
  float a=clr>.5?mix(.7,.98,clamp(core+fres*.8,0.,1.)):.97;
  float t=clamp(s/max(vLw,.001),0.,1.)*clamp(vLw*3.,0.,1.);
  o=vec4(col,m*vA*a*mix(1.,.45,t));
}
${BEHIND}`;

const RVS =
  COMMON +
  /* glsl */ `
uniform float uM;in vec4 aR;out vec2 vq;out float vA,vZ;
void main(){
  vec2 cn=position.xy*2.-1.;
  vec3 w=vec3(aR.x+cn.x*aR.w,.012,aR.y+cn.y*aR.w);vec3 c=camv(w);vq=cn;vZ=c.z;vA=uM>.5?aR.z:(1.-aR.z)*(1.-aR.z)*.7;
  if(c.z<.1){gl_Position=vec4(2.,2.,2.,1.);return;}
  gl_Position=vec4(c.x/(c.z*uTN*uAsp),c.y/(c.z*uTN),0.,1.);}`;

const RFS = /* glsl */ `
precision highp float;in vec2 vq;in float vA,vZ;uniform vec3 uLum;uniform float uM;out vec4 o;
${PLANT_MASK_GLSL}
void look(){float d=length(vq);if(uM>.5){float a=smoothstep(1.,.2,d)*vA;if(a<.01)discard;o=vec4(0.,0.,0.,a*.6);return;}float ring=exp(-pow((d-.78)/.13,2.));float a=ring*vA;if(a<.01)discard;o=vec4(uLum*1.1,a*.55);}
${BEHIND}`;

function quad(): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  // Corner (side, tail) in x / y, as gl_VertexID & 1 and gl_VertexID >> 1.
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), 3));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  g.instanceCount = 0;
  return g;
}

export class NearFieldFX {
  readonly scene = new THREE.Scene();
  readonly stats: Record<string, number> = {};
  /** Blocks the particles' random landing sounds etc. in tests. */
  hailList: Hail[] = [];

  private readonly shared = {
    uC: { value: new THREE.Vector3() },
    uB: { value: new THREE.Matrix3() },
    uTN: { value: 1 },
    uH: { value: 1 },
    uAsp: { value: 1 },
    uLum: { value: new THREE.Vector3(0.3, 0.3, 0.3) },
  };

  private readonly ibuf = new Float32Array((NRM + NSN + HM + LM + CM) * STR);
  private readonly rbuf = new Float32Array(RM * 4);
  private readonly sbuf = new Float32Array((HM + LM) * 4);
  private readonly stoneBuf: THREE.InstancedInterleavedBuffer;
  private readonly ripBuf: THREE.InstancedBufferAttribute;
  private readonly shadeBuf: THREE.InstancedBufferAttribute;
  private readonly stoneGeo = quad();
  private readonly ripGeo = quad();
  private readonly shadeGeo = quad();
  private readonly meshes: THREE.Mesh[] = [];
  private readonly materials: THREE.ShaderMaterial[] = [];

  // Rain drops: typed arrays, positions relative to the camera.
  private readonly rx = new Float32Array(NRM);
  private readonly ry = new Float32Array(NRM);
  private readonly rz = new Float32Array(NRM);
  private readonly rk = new Float32Array(NRM);
  private readonly rv = new Float32Array(NRM);
  private readonly rw = new Float32Array(NRM);
  private readonly ra = new Float32Array(NRM);
  /** The wind each drop set out with: it keeps its slant to the ground, so a change of wind never swings them all at once. */
  private readonly rgx = new Float32Array(NRM);
  private readonly rgz = new Float32Array(NRM);
  private windX = 0;
  private windZ = 0;
  private nrAct = 0;
  private readonly hail: Hail[] = this.hailList;
  private readonly litter: Litter[] = [];
  private readonly chips: Chip[] = [];
  private readonly rips: Ripple[] = [];
  // Snowflakes: position, fall speed, size, sway phase.
  private readonly sx = new Float32Array(NSN);
  private readonly sy = new Float32Array(NSN);
  private readonly sz = new Float32Array(NSN);
  private readonly sv = new Float32Array(NSN);
  private readonly sw = new Float32Array(NSN);
  private readonly sp = new Float32Array(NSN);
  private nsAct = 0;
  /** Woodland round the viewer, and whether there is any. */
  private readonly woods = new Float32Array(WOODS * WOODS);
  private wooded = false;
  private snowT = 0;
  private hailAcc = 0;
  /** How far the rain sheets have swept east / south, m. */
  private sheetX = 0;
  private sheetZ = 0;

  constructor(mask: PlantMask) {
    this.stoneBuf = new THREE.InstancedInterleavedBuffer(this.ibuf, STR, 1);
    this.stoneBuf.setUsage(THREE.DynamicDrawUsage);
    this.stoneGeo.setAttribute("aP", new THREE.InterleavedBufferAttribute(this.stoneBuf, 4, 0));
    this.stoneGeo.setAttribute("aV", new THREE.InterleavedBufferAttribute(this.stoneBuf, 4, 4));
    this.stoneGeo.setAttribute("aA", new THREE.InterleavedBufferAttribute(this.stoneBuf, 2, 8));
    this.stoneGeo.setAttribute("aS", new THREE.InterleavedBufferAttribute(this.stoneBuf, 2, 10));
    this.ripBuf = new THREE.InstancedBufferAttribute(this.rbuf, 4, false, 1);
    this.ripBuf.setUsage(THREE.DynamicDrawUsage);
    this.ripGeo.setAttribute("aR", this.ripBuf);
    this.shadeBuf = new THREE.InstancedBufferAttribute(this.sbuf, 4, false, 1);
    this.shadeBuf.setUsage(THREE.DynamicDrawUsage);
    this.shadeGeo.setAttribute("aR", this.shadeBuf);

    const mk = (
      geo: THREE.BufferGeometry,
      vs: string,
      fs: string,
      order: number,
      extra: Record<string, THREE.IUniform> = {},
    ) => {
      const m = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: vs,
        fragmentShader: fs,
        uniforms: { ...this.shared, ...mask, ...extra },
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.SrcAlphaFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        blendEquationAlpha: THREE.AddEquation,
        blendSrcAlpha: THREE.ZeroFactor,
        blendDstAlpha: THREE.OneFactor,
      });
      const mesh = new THREE.Mesh(geo, m);
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      mesh.visible = false;
      this.scene.add(mesh);
      this.meshes.push(mesh);
      this.materials.push(m);
      return mesh;
    };
    mk(this.shadeGeo, RVS, RFS, 0, { uM: { value: 1 } });
    mk(this.ripGeo, RVS, RFS, 1, { uM: { value: 0 } });
    mk(this.stoneGeo, SVS, SFS, 2);
  }

  private lookForWoods(at: FxFrame["woodAt"]): void {
    this.wooded = false;
    if (!at) return;
    for (let o = 0; o < this.woods.length; o++) {
      const v = at(((o % WOODS) / (WOODS - 1) - 0.5) * 2 * BOXF, (Math.floor(o / WOODS) / (WOODS - 1) - 0.5) * 2 * BOXF);
      this.woods[o] = v;
      if (v > 0.01) this.wooded = true;
    }
  }

  /** Share of what falls that the treetops catch, at x, z and y metres over the ground. */
  private caught(x: number, y: number, z: number): number {
    if (!this.wooded || y > CROWN_TOP) return 0;
    const s = (WOODS - 1) / (2 * BOXF);
    const a = clamp((x + BOXF) * s, 0, WOODS - 1.001);
    const b = clamp((z + BOXF) * s, 0, WOODS - 1.001);
    const i = Math.floor(a);
    const j = Math.floor(b);
    const u = a - i;
    const v = b - j;
    const o = j * WOODS + i;
    const w = this.woods;
    const wood = (w[o] * (1 - u) + w[o + 1] * u) * (1 - v) + (w[o + WOODS] * (1 - u) + w[o + WOODS + 1] * u) * v;
    return 0.75 * wood * (1 - ss(CROWN_LOW, CROWN_TOP, y));
  }

  /** 1 for a drop that gets through the treetops, 0 for one they catch. Drop i always decides the same way. */
  private through(i: number, x: number, y: number, z: number): number {
    if (!this.wooded) return 1;
    const r = (i * 0.618034) % 1;
    return 1 - ss(r - 0.06, r + 0.06, this.caught(x, y, z) * 1.06 - 0.06);
  }

  // ------------------------------------------------------------ particle spawn
  private newDrop(i: number, anyH: boolean): void {
    this.rgx[i] = this.windX;
    this.rgz[i] = this.windZ;
    const R = i % 3 === 0 ? BOXF : BOXR;
    this.rx[i] = (RND() * 2 - 1) * R;
    this.rz[i] = (RND() * 2 - 1) * R;
    this.ry[i] = anyH ? BOXH * RND() : BOXH * (0.88 + 0.12 * RND());
    this.rk[i] = 0.82 + 0.36 * RND();
    this.rv[i] = 0.82 + 0.36 * RND();
    this.rw[i] = 0.0032 + 0.0042 * RND();
    this.ra[i] = 0.45 + 0.55 * RND();
  }

  private newFlake(i: number, anyH: boolean): void {
    this.sx[i] = (RND() * 2 - 1) * SNR;
    this.sz[i] = (RND() * 2 - 1) * SNR;
    this.sy[i] = anyH ? SNH * RND() : SNH * (0.94 + 0.06 * RND());
    // Bigger clumps fall a little faster; most flakes are small.
    const big = Math.pow(RND(), 2.2);
    this.sw[i] = 0.008 + 0.016 * big;
    this.sv[i] = 0.7 + 0.35 * RND() + 0.55 * big;
    this.sp[i] = RND() * TAU;
  }

  private static hailSize(cm: number): number {
    return Math.max(0.004, (cm / 100) * (0.38 + 0.72 * Math.pow(RND(), 1.5)));
  }

  private spawnHail(cm: number, wx: number, wz: number): void {
    const D = NearFieldFX.hailSize(cm);
    const vt = 14 * Math.sqrt(D * 100);
    this.hail.push({
      x: (RND() * 2 - 1) * HB,
      y: HH * (0.85 + 0.15 * RND()),
      z: (RND() * 2 - 1) * HB,
      vx: wx,
      vy: -vt,
      vz: wz,
      D,
      vt,
      b: 0,
      rest: 0,
      sd: RND(),
      clr: RND() < Math.min(0.7, 0.1 + 6 * D) ? 1 : 0,
      a0: RND() * TAU,
      w: (RND() * 2 - 1) * 14,
      t: 0,
    });
  }

  private chip(x: number, y: number, z: number, vx: number, vy: number, vz: number, w: number, life: number, a: number): void {
    if (this.chips.length >= CM) this.chips.shift();
    this.chips.push({ x, y, z, vx, vy, vz, w, life, t: 0, a });
  }

  /** True while the viewer is well above the ground: the particles fall past them and just fade out below, with no splashes or bounces. */
  private aloft = false;

  private hailStep(h: Hail, dt: number, wx: number, wz: number, f: FxFrame): void {
    const c = 9.81 / (h.vt * h.vt);
    const steps = Math.max(1, Math.ceil(dt / 0.012));
    const d = dt / steps;
    for (let s = 0; s < steps; s++) {
      if (h.rest > 0) {
        h.vx *= Math.exp(-d * 6);
        h.vz *= Math.exp(-d * 6);
        h.x += h.vx * d;
        h.z += h.vz * d;
        continue;
      }
      const rxr = h.vx - wx;
      const rzr = h.vz - wz;
      const sp = Math.sqrt(rxr * rxr + h.vy * h.vy + rzr * rzr);
      h.vx += -c * sp * rxr * d;
      h.vz += -c * sp * rzr * d;
      h.vy += (-9.81 - c * sp * h.vy) * d;
      h.x += h.vx * d;
      h.y += h.vy * d;
      h.z += h.vz * d;
      const r = h.D * 0.5;
      if (h.y < r && h.vy < 0 && this.aloft) {
        // Flying through a hail shaft: the stones fall away below, nothing to bounce on.
        h.rest = 2;
        h.y = r;
        continue;
      }
      if (h.y < r && h.vy < 0) {
        // Ground contact: random restitution and a sideways kick.
        const vin = -h.vy;
        const e = (0.1 + 0.3 * Math.pow(RND(), 1.3)) * (1 - 0.035 * h.D * 100);
        h.vy = vin * e;
        const kick = vin * (0.04 + 0.32 * RND());
        const an = RND() * TAU;
        h.vx = h.vx * 0.55 + Math.cos(an) * kick;
        h.vz = h.vz * 0.55 + Math.sin(an) * kick;
        h.y = r;
        h.b++;
        h.a0 += h.w * h.t;
        h.t = 0;
        h.w = (RND() * 2 - 1) * (8 + vin * 0.9);
        this.stats.bounces = (this.stats.bounces || 0) + 1;
        f.onHail?.(h.D * 100, vin, h.x, h.z);
        if (h.D > 0.016 && vin > 7) {
          const n = 2 + Math.floor(RND() * 3 + h.D * 60);
          for (let q = 0; q < n; q++) {
            const a = RND() * TAU;
            const sp2 = 1 + RND() * 2.8;
            this.chip(h.x, r, h.z, Math.cos(a) * sp2, 1.5 + RND() * 3.2, Math.sin(a) * sp2, 0.003 + 0.005 * RND(), 0.3 + 0.3 * RND(), 0.8);
          }
        }
        if (h.vy < 0.9 || h.b >= 4) {
          h.vy = 0;
          h.rest = 1;
          h.y = r;
        }
      }
    }
  }

  // ------------------------------------------------------------------- frame
  /** Forget everything (teleport, new domain). */
  clear(): void {
    this.nrAct = 0;
    this.hail.length = 0;
    this.litter.length = 0;
    this.chips.length = 0;
    this.rips.length = 0;
    this.hailAcc = 0;
  }

  /** Slide every particle with the camera so the box stays centred on it. */
  private shift(dx: number, dz: number): void {
    if (dx === 0 && dz === 0) return;
    for (let i = 0; i < this.nrAct; i++) {
      this.rx[i] -= dx;
      this.rz[i] -= dz;
    }
    for (const h of this.hail) { h.x -= dx; h.z -= dz; }
    for (const q of this.litter) { q.x -= dx; q.z -= dz; }
    for (const q of this.chips) { q.x -= dx; q.z -= dz; }
    for (const q of this.rips) { q.x -= dx; q.z -= dz; }
  }

  /** Updates the particles and draws them. Call after the cloud picture is on the canvas. */
  render(renderer: THREE.WebGLRenderer, cam: THREE.Camera, f: FxFrame): void {
    const dt = f.dt;
    const jump = Math.hypot(f.moveX, f.moveZ);
    if (jump > 150) this.clear();
    else this.shift(f.moveX, f.moveZ);
    const lw = f.wx;
    const cy = f.agl;
    const on = f.density > 0.001 && f.opacity > 0.01;
    for (const m of this.meshes) m.visible = false;
    if (!on) return;
    // Near the ground the particles land on it. Higher up (flying through a shaft) the same box
    // travels with the viewer, so drops and stones streak past at any height.
    const cyP = Math.min(cy, ALOFT_REF);
    this.aloft = cy > ALOFT_AT;
    if (this.aloft) {
      this.litter.length = 0;
      this.chips.length = 0;
      this.rips.length = 0;
    }

    const wx = f.windX;
    const wz = f.windZ;
    this.windX = wx;
    this.windZ = wz;
    const prox = lw.prox;
    // One smooth 0..1 "is it raining here" for ALL rain particles (drops, splashes, ripples).
    const rprox = ss(0.006, 0.05, lw.rr);
    const P_fx = f.density;
    const op = f.opacity;
    const force = clamp(f.force, 0, 1);

    this.lookForWoods(f.woodAt);
    // Height of the particle floor over the ground, m.
    const floor = cy - cyP;

    // ---------- rain ----------
    const lv = clamp(lw.vis, 0, 1);
    const want =
      !f.rainOn || lw.vis < 0.01 || rprox < 0.01
        ? 0
        : Math.floor(Math.min(NRM, (50 + 5000 * Math.pow(lv, 1.3) + LIGHT_BOOST * ss(0.02, 0.12, lv) * (1 - ss(0.3, 0.6, lv))) * 1.38 * (1 + 0.38 * force) * P_fx * rprox));
    if (want > this.nrAct) for (let i = this.nrAct; i < want; i++) this.newDrop(i, true);
    this.nrAct = want;
    // A downburst drives the drops down as well as along.
    const vtBase = 4.6 + 3.6 * Math.sqrt(lv) + 2.5 * force;
    const { rx, ry, rz, rk, rv, rgx, rgz } = this;
    for (let i = 0; i < this.nrAct; i++) {
      rx[i] += rgx[i] * rk[i] * dt;
      rz[i] += rgz[i] * rk[i] * dt;
      ry[i] -= vtBase * rv[i] * dt;
      const dx = rx[i];
      const dz = rz[i];
      if (ry[i] < 0) {
        // Landing: a ripple and a few spray droplets close to the viewer.
        if (!this.aloft && f.snowLying < 0.01 && dx * dx + dz * dz < 110 && dt > 0 && this.through(i, dx, 0, dz) > 0.5) {
          if (RND() < 0.65) {
            if (this.rips.length >= RM) this.rips.shift();
            this.rips.push({ x: rx[i], z: rz[i], t: 0, life: 0.4 + 0.25 * RND(), rad: 0.1 + 0.16 * RND() * (0.5 + lv) });
          }
          if (RND() < 0.35 * (0.4 + lv)) {
            const n = 2 + Math.floor(RND() * 2);
            for (let q = 0; q < n; q++) {
              const a = RND() * TAU;
              const s2 = 0.5 + RND() * 1.3;
              // Spray flies off downwind.
              const bl = 0.3 * force;
              this.chip(rx[i], 0.01, rz[i], Math.cos(a) * s2 + wx * bl, (1.2 + RND() * 1.8) * (1 + 0.35 * force), Math.sin(a) * s2 + wz * bl, 0.0028, 0.2 + 0.15 * RND(), 0.45);
            }
          }
        }
        this.newDrop(i, false);
        continue;
      }
      const R = i % 3 === 0 ? BOXF : BOXR;
      if (dx > R) rx[i] -= 2 * R;
      else if (dx < -R) rx[i] += 2 * R;
      if (dz > R) rz[i] -= 2 * R;
      else if (dz < -R) rz[i] += 2 * R;
    }

    // ---------- snow ----------
    const sn = clamp(lw.snow, 0, 1);
    const wantS = !f.snowOn || sn < 0.012 ? 0 : Math.floor(Math.min(NSN, (150 + 7600 * Math.pow(sn, 1.05)) * P_fx * ss(0.01, 0.08, sn)));
    for (let i = this.nsAct; i < wantS; i++) this.newFlake(i, true);
    this.nsAct = wantS;
    this.snowT = (this.snowT + dt) % 1e4;
    const { sx, sy, sz } = this;
    const sT = this.snowT;
    // Flakes ride the wind completely, and eddies near the ground toss them about.
    const eddy = 0.35 + 0.10 * Math.hypot(wx, wz);
    for (let i = 0; i < wantS; i++) {
      const ph = this.sp[i];
      const ex = Math.sin(sT * 1.3 + ph + sz[i] * 0.35) + 0.5 * Math.sin(sT * 2.9 + ph * 3);
      const ez = Math.cos(sT * 1.1 + ph * 2 + sx[i] * 0.35) + 0.5 * Math.cos(sT * 3.1 + ph);
      sx[i] += (wx + eddy * ex) * dt - f.moveX;
      sz[i] += (wz + eddy * ez) * dt - f.moveZ;
      sy[i] += (-this.sv[i] + eddy * 0.45 * Math.sin(sT * 0.9 + sx[i] * 0.4 + ph)) * dt;
      if (sy[i] < 0) this.newFlake(i, false);
      else if (sy[i] > SNH) sy[i] = SNH;
      if (Math.abs(sx[i]) > SNR) sx[i] = ((((sx[i] + SNR) % (2 * SNR)) + 2 * SNR) % (2 * SNR)) - SNR;
      if (Math.abs(sz[i]) > SNR) sz[i] = ((((sz[i] + SNR) % (2 * SNR)) + 2 * SNR) % (2 * SNR)) - SNR;
    }

    // ---------- hail ----------
    const hailOn = f.hailOn && lw.hail > 0.1 && prox > 0.08;
    if (hailOn && dt > 0) {
      this.hailAcc += ((lw.hs * (100 + 900 * P_fx * (1 + force))) / (HH / 14 / Math.sqrt(Math.max(lw.hail, 0.5)))) * dt;
      while (this.hailAcc >= 1 && this.hail.length < HM) {
        this.hailAcc--;
        this.spawnHail(lw.hail, wx, wz);
      }
      if (this.hail.length >= HM) this.hailAcc = 0;
    }
    if ((!f.hailOn || lw.hs < 0.02 || prox < 0.03) && this.hail.length) this.hail.length = 0;
    if (!f.hailOn || prox < 0.03) this.litter.length = 0;
    for (let i = this.hail.length - 1; i >= 0; i--) {
      const h = this.hail[i];
      h.t += dt;
      this.hailStep(h, dt, wx, wz, f);
      if (h.x > HB) h.x -= 2 * HB;
      else if (h.x < -HB) h.x += 2 * HB;
      if (h.z > HB) h.z -= 2 * HB;
      else if (h.z < -HB) h.z += 2 * HB;
      if (h.rest > 0) {
        this.hail.splice(i, 1);
        if (h.rest === 1 && RND() < 0.9) {
          if (this.litter.length >= LM) this.litter.shift();
          this.litter.push({ x: h.x, z: h.z, D: h.D, sd: h.sd, clr: h.clr, a0: h.a0 + h.w * h.t, t: 0, life: 60 + 120 * RND() });
        }
      }
    }
    // Nearly full: the oldest stones fade out, so none has to vanish at once.
    for (let i = this.litter.length - Math.floor(LM * 0.6); i-- > 0; ) {
      const q = this.litter[i];
      q.life = Math.min(q.life, q.t + 3);
    }
    for (let i = this.litter.length - 1; i >= 0; i--) {
      const q = this.litter[i];
      q.t += dt;
      if (q.t > q.life) {
        this.litter.splice(i, 1);
        continue;
      }
      // Walking on, the stones left behind lie ahead again: the ground stays evenly covered.
      if (Math.abs(q.x) > HB) q.x -= 2 * HB * Math.round(q.x / (2 * HB));
      if (Math.abs(q.z) > HB) q.z -= 2 * HB * Math.round(q.z / (2 * HB));
    }
    for (let i = this.chips.length - 1; i >= 0; i--) {
      const q = this.chips[i];
      q.t += dt;
      if (q.t > q.life) {
        this.chips.splice(i, 1);
        continue;
      }
      q.vy -= 9.81 * dt;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      q.z += q.vz * dt;
      if (q.y < 0) {
        q.y = 0;
        q.vy *= -0.3;
        q.vx *= 0.6;
        q.vz *= 0.6;
      }
    }
    for (let i = this.rips.length - 1; i >= 0; i--) {
      this.rips[i].t += dt;
      if (this.rips[i].t > this.rips[i].life) this.rips.splice(i, 1);
    }

    // ---------- pack for the GPU ----------
    const { ibuf, rbuf, sbuf } = this;
    let n = 0;
    const put = (x: number, y: number, z: number, vx: number, vy: number, vz: number, w: number, ex: number, al: number, ty: number, sd?: number, sp?: number) => {
      const o = n * STR;
      ibuf[o] = x; ibuf[o + 1] = y; ibuf[o + 2] = z; ibuf[o + 3] = w;
      ibuf[o + 4] = vx; ibuf[o + 5] = vy; ibuf[o + 6] = vz; ibuf[o + 7] = ex;
      ibuf[o + 8] = al; ibuf[o + 9] = ty; ibuf[o + 10] = sd || 0; ibuf[o + 11] = sp || 0;
      n++;
    };
    const fadeA = op;
    const fadeH = fadeA * ss(0.02, 0.25, prox);
    const aR = (0.26 + 0.4 * lv + 0.14 * force) * fadeA * rprox;
    // Gusts drive the rain in sheets: bands of dense and thin rain sweep past with the wind.
    const wsp = Math.hypot(wx, wz);
    const sheet = ss(3, 14, wsp) * ss(0.12, 0.45, lv);
    this.sheetX = (this.sheetX + wx * dt - f.moveX) % 1e5;
    this.sheetZ = (this.sheetZ + wz * dt - f.moveZ) % 1e5;
    for (let i = 0; i < this.nrAct; i++) {
      const open = this.through(i, rx[i], ry[i] + floor, rz[i]);
      if (open < 0.01) continue;
      const vy = -vtBase * rv[i];
      const al = rx[i] - this.sheetX;
      const ac = rz[i] - this.sheetZ;
      const wv = 0.6 * Math.sin(al * 0.33 + 0.9 * Math.sin(ac * 0.27)) * Math.sin(ac * 0.21 + 1) + 0.4 * Math.sin(al * 0.13 + ac * 0.15 + 2);
      const band = 1 + sheet * 0.62 * wv;
      put(rx[i], ry[i], rz[i], rgx[i] * rk[i], vy, rgz[i] * rk[i], this.rw[i] * (0.8 + 0.7 * lv + 0.15 * force) * f.rainSize, 0.085 * f.streak, aR * this.ra[i] * band * open, 0);
    }
    const wsx = wx;
    const wsz = wz;
    // Flakes stay flakes in a breeze and smear into lines in a gale.
    const gale = ss(7, 24, wsp);
    const smear = 0.0028 + 0.0065 * gale;
    // While aloft the viewer sits in the middle of the box; on the ground the flakes land on it.
    const lift = cy > 5 ? cyP - Math.min(cyP, SNH * 0.5) : 0;
    for (let i = 0; i < this.nsAct; i++) {
      const edge = 1 - ss(SNR * 0.7, SNR, Math.hypot(sx[i], sz[i]));
      put(sx[i], sy[i] + lift, sz[i], wsx, -this.sv[i], wsz, this.sw[i], smear * f.streak, (0.92 - 0.5 * gale) * fadeA * Math.max(0.12, edge) * this.through(i, sx[i], sy[i] + lift + floor, sz[i]), 3, (i * 0.618) % 1, this.sp[i] + sT * (0.4 + (i % 5) * 0.2));
    }
    const hf = clamp(lw.hs * 5, 0, 1);
    // Stones thin out toward the edge of their box instead of stopping at a line.
    const rim = (x: number, z: number) => 1 - ss(HB * 0.72, HB * 0.98, Math.max(Math.abs(x), Math.abs(z)));
    let ns = 0;
    const shade = (x: number, z: number, r: number, a: number) => {
      sbuf[ns++] = x; sbuf[ns++] = z; sbuf[ns++] = a; sbuf[ns++] = r;
    };
    for (const h of this.hail) {
      put(h.x, h.y + h.D * 0.35, h.z, h.vx, h.vy, h.vz, h.D * 1.7, 0.0032, hf * fadeH * rim(h.x, h.z), 1, h.sd + h.clr, h.a0 + h.w * h.t);
      if (!this.aloft && h.y < 1.4) shade(h.x, h.z, h.D * 1.05, Math.pow(1 - h.y / 1.4, 2) * 0.5);
    }
    for (const q of this.litter) {
      const k = 1 - (0.35 * q.t) / q.life;
      const fd = Math.min(1, (q.life - q.t) / 3) * rim(q.x, q.z);
      const D = q.D * k;
      put(q.x, D * 0.85, q.z, 0, 0, 0, D * 1.7, 0, fd * fadeH, 1, q.sd + q.clr, q.a0);
      shade(q.x, q.z, D * 1.1, 0.7 * fd);
    }
    // Hail chips follow the hail; rain splash follows the rain.
    for (const q of this.chips) {
      put(q.x, q.y, q.z, q.vx, q.vy, q.vz, q.w, 0.01, q.a * (1 - q.t / q.life) * (q.a > 0.6 ? fadeH : fadeA * rprox), 2);
    }

    const sh = this.shared;
    sh.uC.value.set(0, cyP, 0);
    sh.uB.value.set(f.right.x, f.up.x, f.fwd.x, f.right.y, f.up.y, f.fwd.y, f.right.z, f.up.z, f.fwd.z);
    sh.uTN.value = f.tanHalfFov;
    sh.uH.value = f.viewH;
    sh.uAsp.value = f.aspect;
    sh.uLum.value.set(f.lum[0], f.lum[1], f.lum[2]);

    let m = 0;
    for (const r of this.rips) {
      rbuf[m++] = r.x;
      rbuf[m++] = r.z;
      rbuf[m++] = r.t / r.life;
      rbuf[m++] = r.rad * (0.35 + (0.65 * r.t) / r.life);
    }
    const [shadeMesh, ripMesh, stoneMesh] = this.meshes;
    this.shadeGeo.instanceCount = ns / 4;
    this.shadeBuf.clearUpdateRanges();
    if (ns) this.shadeBuf.addUpdateRange(0, ns);
    this.shadeBuf.needsUpdate = ns > 0;
    shadeMesh.visible = ns > 0;
    this.ripGeo.instanceCount = m / 4;
    this.ripBuf.clearUpdateRanges();
    if (m) this.ripBuf.addUpdateRange(0, m);
    this.ripBuf.needsUpdate = m > 0;
    ripMesh.visible = m > 0;
    this.stoneGeo.instanceCount = n;
    this.stoneBuf.clearUpdateRanges();
    if (n) this.stoneBuf.addUpdateRange(0, n * STR);
    this.stoneBuf.needsUpdate = n > 0;
    stoneMesh.visible = n > 0;

    this.stats.drops = this.nrAct;
    this.stats.flakes = this.nsAct;
    this.stats.hail = this.hail.length;
    this.stats.litter = this.litter.length;
    this.stats.chips = this.chips.length;
    this.stats.ripples = this.rips.length;
    this.stats.instances = n;

    if (!(ns || m || n)) return;
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    renderer.render(this.scene, cam);
    renderer.autoClear = prevAuto;
  }

  dispose(): void {
    for (const g of [this.stoneGeo, this.ripGeo, this.shadeGeo]) g.dispose();
    for (const m of this.materials) m.dispose();
  }
}
