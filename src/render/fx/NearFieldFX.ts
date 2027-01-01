/**
 * Near-field rain and hail: the individual drops, stones, splashes and ripples
 * you see (and hear) when you stand in the weather.
 *
 * One all-in-one system: every rain particle fades with a single smooth
 * "is it raining here" value, so there is no edge where streaks switch on, and
 * nothing at all falls in dry air. Hail only exists inside the hail core.
 *
 * Rain and snow live on the graphics card (fallField.ts); hail, splashes and ripples are worked out here.
 * There is no fixed number of any of them: how many there are follows from how hard it rains, hails or snows
 * in the simulation, and the pools grow to fit.
 *
 * Everything is stored relative to the camera (the box of particles follows
 * you and wraps), so float precision never degrades far from the domain centre.
 * Drawn after the cloud picture, in screen space, as thin motion-blurred
 * streaks, shaded hailstones and ripple rings.
 */
import * as THREE from "three";
import type { LocalWx } from "./localWeather";
import { AROUND_GLSL, BEHIND, BOXF, BOXH, BOXR, CAMERA_GLSL, CROWN_LOW, CROWN_TOP, RainField, SNH, SnowField, WOODS, type FallStep } from "./fallField";
import { GpuTimer } from "../gpuTimer";
import { PLANT_MASK_GLSL, type PlantMask } from "./plantMask";
import { TONES_GLSL, type Tones } from "./tones";

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const ss = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const RND = Math.random;
const TAU = Math.PI * 2;

/** Extra drops in light and moderate rain, so a drizzle still reads as rain (heavy rain is unchanged). */
const LIGHT_BOOST = 500;
/** Above this height (m) the particle floor follows the viewer instead of the ground. */
const ALOFT_AT = 10;
/** Height of the viewer over the particle floor while aloft, m (half the drop box). */
const ALOFT_REF = 13;
/** Falling stones, resting stones, chips and splashes, and ripples that the first buffers have room for. */
const HM = 2600;
const LM = 4000;
const CM = 1000;
const RM = 600;
/** Floats per instance: aP(4) aV(4) aA(2) aS(2). */
const STR = 12;
/** Half-width and top (m) of the hail box. */
const HB = 26;
const HH = 36;
/** Time on the graphics card the particles may take, ms. Past it there are fewer, each a bit bolder. */
const CARD_MS = 12;
/** Time on the processor the falling and lying stones may take, ms. */
const STONE_MS = 7;
/**
 * So many frames count together. Of their times one of the quickest is taken: other programs only ever add time.
 * Not the very quickest, because now and then a card reports next to nothing.
 */
const WATCH_FRAMES = 48;
/** Beyond this distance (m) the shadow of a stone on the ground is too small to see. */
const SHADE_R = 15;

/**
 * How many times more there is of it than when its channel is full, from the amount on that scale. Rain and
 * snow follow the water in the air, hail its amount beyond a light fall. None of them has a ceiling.
 */
export const surplus = {
  rain: (all: number): number => (all > 1 ? Math.pow(all, 1.5) : 1),
  snow: (all: number): number => (all > 1 ? Math.pow(all, 1.5) : 1),
  hail: (all: number): number => 1 + 2.2 * Math.pow(Math.max(0, all - 0.35), 1.2),
};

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
  /** How much the rain, hail and snow in the air hide per metre here. */
  ext: number;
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
  /** How much higher the ground is there than under the viewer, m. Null where it is level. */
  riseAt: ((dx: number, dz: number) => number) | null;
  /** Width of the picture, pixels. */
  viewW: number;
  /** Called when a stone lands: size cm, impact speed, offset east/south from the camera (m). */
  onHail?: (Dcm: number, vin: number, dx: number, dz: number) => void;
}

const SVS = /* glsl */ `${CAMERA_GLSL}
in vec4 aP;in vec4 aV;in vec2 aA;in vec2 aS;
out vec2 vC;out float vA,vT,vLw,vPx,vZ;out vec3 vS;out vec2 vDn;
void main(){
  float side=position.x*2.-1.,tail=position.y;
  float sp=length(aV.xyz);vec3 dir=sp>1e-3?aV.xyz/sp:vec3(0.,-1.,0.);
  float Ln=aA.y<1.5?sp*aV.w:max(sp*aV.w,aP.w);vec3 hd=aP.xyz,tl=hd-dir*Ln;
  // Small things are lost in a white-out long before the landscape is.
  vec3 ch=camv(hd),ct=camv(tl);vA=aA.x*hazed(hd,3.,3.,.1);vT=aA.y;vC=vec2(0.);vLw=1.;vPx=1.;vZ=1.;vS=vec3(aS,aP.w);
  if(ch.z<.08&&ct.z<.08){gl_Position=vec4(2.,2.,2.,1.);return;}
  if(ch.z<.08)ch=mix(ch,ct,(.08-ch.z)/(ct.z-ch.z));
  if(ct.z<.08)ct=mix(ct,ch,(.08-ct.z)/(ch.z-ct.z));
  float k=uH*.5/uTN;vec2 ph=ch.xy/ch.z*k,pt=ct.xy/ct.z*k;
  float zm=max(.5*(ch.z+ct.z),.1),wt=aP.w/zm*k,mn=2.3,wpx=max(wt,mn);vPx=wpx;vA*=mix(.65,1.,clamp(wt/mn,0.,1.));
  vec2 d=ph-pt;float len=length(d);vec2 dn=len>1e-3?d/len:vec2(0.,-1.),nr=vec2(-dn.y,dn.x);
  vec2 pe=tail<.5?ph+dn*wpx*.5:pt-dn*wpx*.5;pe+=nr*side*wpx*.5;
  vZ=tail<.5?ch.z:ct.z;vLw=len/wpx;vDn=dn;vC=vec2(side*.5,tail<.5?-.5:vLw+.5);
  gl_Position=vec4(pe.x/(uAsp*uH*.5),pe.y/(uH*.5),0.,1.);
}`;

const SFS = /* glsl */ `
precision highp float;
in vec2 vC;in float vA,vT,vLw,vPx,vZ;in vec3 vS;in vec2 vDn;out vec4 o;
${TONES_GLSL}
${PLANT_MASK_GLSL}
float h31(vec3 p){p=fract(p*.3183099+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float vn(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);
  return mix(mix(mix(h31(i),h31(i+vec3(1,0,0)),f.x),mix(h31(i+vec3(0,1,0)),h31(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(h31(i+vec3(0,0,1)),h31(i+vec3(1,0,1)),f.x),mix(h31(i+vec3(0,1,1)),h31(i+vec3(1,1,1)),f.x),f.y),f.z);}
void look(){
  float s=vC.y,sc=clamp(s,0.,vLw);vec2 q=vec2(vC.x,s-sc);float d=length(q);
  if(vT>1.5){float m=smoothstep(.5,.26,d);if(m<.01)discard;
    vec2 e=q*2.;float nz=sqrt(max(0.,1.-dot(e,e)));vec3 n=vec3(e,nz),Ld=normalize(vec3(-.35,.75,.55));
    float df=.42+.58*clamp(dot(n,Ld),0.,1.),sp=pow(clamp(dot(reflect(vec3(0.,0.,-1.),n),Ld),0.,1.),22.);
    vec3 col=mix(asLight(landTone()),asLight(skyTone()),df)*1.3+asLight(skyTone())*sp*1.7+uSunL*(.12+sp);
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
  vec3 milk=mix(vec3(.62,.67,.76),vec3(.98,.985,.995),wrap);
  float rings=.5+.5*sin(rad*(15.+14.*sd)+(h0-.5)*5.);
  float core=smoothstep(.78,.1,rad)*(.45+.55*vn(p3*.6+7.));
  vec3 glass=mix(vec3(.58,.69,.82),vec3(.93,.97,1.),.3+.4*rings*(1.-.4*rad)+.5*fres);
  glass+=vec3(.55,.68,.85)*pow(clamp(.5-.5*ndl,0.,1.),3.)*.35*(1.-core);
  vec3 body=clr>.5?mix(glass,milk*.95,core*.8):milk;
  // Lit by the sky from above, the land from below, and the sun where it gets through. Ice lets some light run on inside.
  vec3 sky=asLight(skyTone())+.03,land=asLight(landTone())*.8+.02;
  // Ice is white: most of the hue of the light evens out in it.
  sky=mix(vec3(lumOf(sky)),sky,.55);land=mix(vec3(lumOf(land)),land,.55);float up=.5+.5*(nn.x*vDn.x-nn.y*vDn.y);
  vec3 UL=mix(land,sky,smoothstep(.05,.8,wrap*.75+up*.25));
  vec3 col=soften(body*UL*2.7)*1.12+vec3(.55,.66,.74)*sky*.24+sky*(sp1*1.5+sp2*.12)*1.2+uSunL*(body*wrap*.55+sp1*1.2+sp2*.2);
  float a=clr>.5?mix(.7,.98,clamp(core+fres*.8,0.,1.)):.97;
  float t=clamp(s/max(vLw,.001),0.,1.)*clamp(vLw*3.,0.,1.);
  o=vec4(col,m*vA*a*mix(1.,.45,t));
}
${BEHIND}`;

const RVS = /* glsl */ `${CAMERA_GLSL}${AROUND_GLSL}
uniform float uM;in vec4 aR;out vec2 vq;out float vA,vZ;
void main(){
  vec2 cn=position.xy*2.-1.;
  vec3 w=vec3(aR.x+cn.x*aR.w,.012,aR.y+cn.y*aR.w);w.y+=aroundAt(w.xz).y;vec3 c=camv(w);vq=cn;vZ=c.z;vA=(uM>.5?aR.z:(1.-aR.z)*(1.-aR.z)*.7)*hazed(w,3.,3.,.1);
  if(c.z<.1){gl_Position=vec4(2.,2.,2.,1.);return;}
  gl_Position=vec4(c.x/(c.z*uTN*uAsp),c.y/(c.z*uTN),0.,1.);}`;

const RFS = /* glsl */ `
precision highp float;in vec2 vq;in float vA,vZ;uniform float uM;out vec4 o;
${TONES_GLSL}
${PLANT_MASK_GLSL}
void look(){float d=length(vq);if(uM>.5){float a=smoothstep(1.,.2,d)*vA;if(a<.01)discard;o=vec4(0.,0.,0.,a*.6);return;}float ring=exp(-pow((d-.78)/.13,2.));float a=ring*vA;if(a<.01)discard;o=vec4(asLight(skyTone())*1.35+uSunL*.2,a*.55);}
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
    uExt: { value: 0 },
    /** Size of the picture, pixels, and how far it opens to the sides and up (tangents). */
    uView: { value: new THREE.Vector2(1, 1) },
    uSee: { value: new THREE.Vector2(1, 1) },
  };

  private ibuf = new Float32Array(0);
  private rbuf = new Float32Array(0);
  private sbuf = new Float32Array(0);
  private stoneBuf!: THREE.InstancedInterleavedBuffer;
  private ripBuf!: THREE.InstancedBufferAttribute;
  private shadeBuf!: THREE.InstancedBufferAttribute;
  private stoneGeo = quad();
  private ripGeo = quad();
  private shadeGeo = quad();
  private readonly rain: RainField;
  private readonly snow: SnowField;
  private readonly woodland = { uAround: { value: [] as number[] }, uWooded: { value: 0 }, uFloor: { value: 0 } };
  /** Share of the particles the graphics card has time for, and of the stones the processor has. */
  private share = 1;
  private stoneShare = 1;
  private timer: GpuTimer | null = null;
  private readonly looks: number[] = [];
  private readonly work: number[] = [];
  private readonly meshes: THREE.Mesh[] = [];
  private readonly materials: THREE.ShaderMaterial[] = [];

  private readonly hail: Hail[] = this.hailList;
  private readonly litter: Litter[] = [];
  private readonly chips: Chip[] = [];
  private readonly rips: Ripple[] = [];
  /** Woodland round the viewer, and whether there is any. */
  private readonly woods = new Float32Array(WOODS * WOODS);
  /** How much higher the land is there than under the viewer, m. */
  private readonly rises = new Float32Array(WOODS * WOODS);
  private wooded = false;
  private hailAcc = 0;
  /** Landing drops still to be given a ripple and a splash. */
  private landAcc = 0;

  constructor(mask: PlantMask, tones: Tones, curtains: Record<string, THREE.IUniform>) {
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
        uniforms: { ...this.shared, ...mask, ...tones, ...extra },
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
    mk(this.shadeGeo, RVS, RFS, 0, { uM: { value: 1 }, uAround: this.woodland.uAround });
    mk(this.ripGeo, RVS, RFS, 1, { uM: { value: 0 }, uAround: this.woodland.uAround });
    mk(this.stoneGeo, SVS, SFS, 3);
    this.reserve(HM + LM + CM, HM + LM, RM);
    const falling = { ...this.shared, ...mask, ...tones, ...this.woodland };
    this.woodland.uAround.value = new Array<number>(WOODS * WOODS * 2).fill(0);
    this.rain = new RainField(this.scene, { ...falling, ...curtains });
    this.snow = new SnowField(this.scene, falling);
  }

  /** Makes room for so many stones and splashes, shadows and ripples. Buffers only ever grow. */
  private reserve(stones: number, shades: number, ripples: number): void {
    const [shadeMesh, ripMesh, stoneMesh] = this.meshes;
    const more = (want: number, have: number) => Math.ceil(Math.max(want * 1.25, have * 2));
    if (stones * STR > this.ibuf.length) {
      this.ibuf = new Float32Array(this.ibuf.length ? more(stones, this.ibuf.length / STR) * STR : stones * STR);
      this.stoneBuf = new THREE.InstancedInterleavedBuffer(this.ibuf, STR, 1);
      this.stoneBuf.setUsage(THREE.DynamicDrawUsage);
      this.stoneGeo.dispose();
      this.stoneGeo = quad();
      this.stoneGeo.setAttribute("aP", new THREE.InterleavedBufferAttribute(this.stoneBuf, 4, 0));
      this.stoneGeo.setAttribute("aV", new THREE.InterleavedBufferAttribute(this.stoneBuf, 4, 4));
      this.stoneGeo.setAttribute("aA", new THREE.InterleavedBufferAttribute(this.stoneBuf, 2, 8));
      this.stoneGeo.setAttribute("aS", new THREE.InterleavedBufferAttribute(this.stoneBuf, 2, 10));
      stoneMesh.geometry = this.stoneGeo;
    }
    const flat = (n: number, have: number, mesh: THREE.Mesh, geo: THREE.InstancedBufferGeometry) => {
      const data = new Float32Array(have ? more(n, have) * 4 : n * 4);
      const buf = new THREE.InstancedBufferAttribute(data, 4, false, 1);
      buf.setUsage(THREE.DynamicDrawUsage);
      geo.dispose();
      const g = quad();
      g.setAttribute("aR", buf);
      mesh.geometry = g;
      return { data, buf, g };
    };
    if (ripples * 4 > this.rbuf.length) {
      const r = flat(ripples, this.rbuf.length / 4, ripMesh, this.ripGeo);
      this.rbuf = r.data;
      this.ripBuf = r.buf;
      this.ripGeo = r.g;
    }
    if (shades * 4 > this.sbuf.length) {
      const r = flat(shades, this.sbuf.length / 4, shadeMesh, this.shadeGeo);
      this.sbuf = r.data;
      this.shadeBuf = r.buf;
      this.shadeGeo = r.g;
    }
  }

  /** Woods and slopes round the viewer. `slopes`: 1 on the ground, 0 aloft, where the floor is not the land. */
  private lookAround(wood: FxFrame["woodAt"], rise: FxFrame["riseAt"], slopes: number): void {
    this.wooded = false;
    const around = this.woodland.uAround.value;
    for (let o = 0; o < this.woods.length; o++) {
      const dx = ((o % WOODS) / (WOODS - 1) - 0.5) * 2 * BOXF;
      const dz = (Math.floor(o / WOODS) / (WOODS - 1) - 0.5) * 2 * BOXF;
      const v = wood ? wood(dx, dz) : 0;
      if (v > 0.01) this.wooded = true;
      around[o * 2] = this.woods[o] = v;
      around[o * 2 + 1] = this.rises[o] = rise && slopes > 0 ? rise(dx, dz) * slopes : 0;
    }
    this.woodland.uWooded.value = this.wooded ? 1 : 0;
  }

  /** Share of what falls that the treetops catch, at x, z and y metres over the ground. */
  private caught(x: number, y: number, z: number): number {
    if (!this.wooded || y > CROWN_TOP) return 0;
    return 0.75 * this.around(this.woods, x, z) * (1 - ss(CROWN_LOW, CROWN_TOP, y));
  }

  private around(w: Float32Array, x: number, z: number): number {
    const s = (WOODS - 1) / (2 * BOXF);
    const a = clamp((x + BOXF) * s, 0, WOODS - 1.001);
    const b = clamp((z + BOXF) * s, 0, WOODS - 1.001);
    const i = Math.floor(a);
    const j = Math.floor(b);
    const u = a - i;
    const v = b - j;
    const o = j * WOODS + i;
    return (w[o] * (1 - u) + w[o + 1] * u) * (1 - v) + (w[o + WOODS] * (1 - u) + w[o + WOODS + 1] * u) * v;
  }

  // ------------------------------------------------------------ particle spawn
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
    this.chips.push({ x, y, z, vx, vy, vz, w, life, t: 0, a });
  }

  /** True while the viewer is well above the ground: the particles fall past them and just fade out below, with no splashes or bounces. */
  private aloft = false;

  private hailStep(h: Hail, dt: number, wx: number, wz: number, f: FxFrame): void {
    const c = 9.81 / (h.vt * h.vt);
    // Small steps near the ground, where it bounces; higher up it just falls.
    const steps = h.b === 0 && h.y > 0.5 - 1.3 * h.vy * dt ? 1 : Math.max(1, Math.ceil(dt / 0.012));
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
        // Chips of ice a few millimetres across: further off than this they cannot be seen.
        if (h.D > 0.016 && vin > 7 && h.x * h.x + h.z * h.z < 170) {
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
    this.rain.clear();
    this.hail.length = 0;
    this.litter.length = 0;
    this.chips.length = 0;
    this.rips.length = 0;
    this.hailAcc = 0;
  }

  /** Slide every particle with the camera so the box stays centred on it. */
  private shift(dx: number, dz: number): void {
    if (dx === 0 && dz === 0) return;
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
    this.scene.visible = on;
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

    const started = performance.now();
    const wx = f.windX;
    const wz = f.windZ;
    const fall: FallStep = { dt, windX: wx, windZ: wz, moveX: f.moveX, moveZ: f.moveZ };
    const prox = lw.prox;
    // One smooth 0..1 "is it raining here" for ALL rain particles (drops, splashes, ripples).
    const rprox = ss(0.006, 0.05, lw.rr);
    const P_fx = f.density;
    const op = f.opacity;
    const force = clamp(f.force, 0, 1);

    this.lookAround(f.woodAt, f.riseAt, 1 - ss(ALOFT_AT, ALOFT_REF, cy));
    // Height of the particle floor over the ground, m.
    const floor = cy - cyP;

    // ---------- rain ----------
    const lv = clamp(lw.vis, 0, 1);
    // How many times the rain of a full channel comes down here: the core of a violent storm holds many times that.
    const more = surplus.rain(lw.rainAll);
    const wsp = Math.hypot(wx, wz);
    const drops =
      !f.rainOn || lw.vis < 0.01 || rprox < 0.01
        ? 0
        : (50 + 5000 * Math.pow(lv, 1.3) + LIGHT_BOOST * ss(0.02, 0.12, lv) * (1 - ss(0.3, 0.6, lv))) * 1.38 * (1 + 0.38 * force) * P_fx * rprox * more;
    // A card that cannot keep up gets fewer drops, which are then wider and brighter for it.
    const bold = Math.pow(1 / this.share, 0.35);
    // A downburst drives the drops down as well as along, and big drops fall faster.
    const vt = 4.6 + 3.6 * Math.sqrt(lv) + 2.5 * force + 0.8 * Math.log2(more);
    this.woodland.uFloor.value = floor;
    this.rain.step(
      Math.floor(drops * this.share),
      fall,
      vt,
      Math.min(1.25, (0.26 + 0.4 * lv + 0.14 * force) * (1 + 0.12 * Math.log2(more)) * bold) * op * rprox,
      (0.8 + 0.7 * lv + 0.15 * force) * (1 + 0.06 * Math.log2(more)) * f.rainSize * bold,
      0.085 * f.streak,
      ss(3, 14, wsp) * ss(0.12, 0.45, lv),
    );
    if (!this.aloft && f.snowLying < 0.01 && dt > 0 && drops > 0) {
      // Landing: a ripple and a few spray droplets close to the viewer, as many as drops come down there.
      const REACH = 10.5;
      this.landAcc += Math.min(4000, (drops * 0.667 * (vt / BOXH) * dt * Math.PI * REACH * REACH) / (4 * BOXR * BOXR));
      for (; this.landAcc >= 1; this.landAcc--) {
        const an = RND() * TAU;
        const r = REACH * Math.sqrt(RND());
        const x = r * Math.cos(an);
        const z = r * Math.sin(an);
        if (this.wooded && RND() < this.caught(x, 0, z)) continue;
        if (RND() < 0.65) this.rips.push({ x, z, t: 0, life: 0.4 + 0.25 * RND(), rad: 0.1 + 0.16 * RND() * (0.5 + lv) });
        if (RND() < 0.35 * (0.4 + lv)) {
          const n = 2 + Math.floor(RND() * 2);
          for (let q = 0; q < n; q++) {
            const a = RND() * TAU;
            const s2 = 0.5 + RND() * 1.3;
            // Spray flies off downwind.
            const bl = 0.3 * force;
            this.chip(x, 0.01, z, Math.cos(a) * s2 + wx * bl, (1.2 + RND() * 1.8) * (1 + 0.35 * force), Math.sin(a) * s2 + wz * bl, 0.0028, 0.2 + 0.15 * RND(), 0.45);
          }
        }
      }
    } else this.landAcc = 0;

    // ---------- snow ----------
    const sn = clamp(lw.snow, 0, 1);
    const flakes = !f.snowOn || sn < 0.012 ? 0 : (180 + 9000 * Math.pow(sn, 1.05)) * P_fx * ss(0.01, 0.08, sn) * surplus.snow(lw.snowAll);
    // Flakes stay flakes in a breeze and smear into lines in a gale.
    const gale = ss(7, 24, wsp);
    this.snow.step(
      Math.floor(flakes * this.share),
      fall,
      Math.min(1, (0.92 - 0.5 * gale) * bold) * op,
      (0.0028 + 0.0065 * gale) * f.streak,
      // While aloft the viewer sits in the middle of the box; on the ground the flakes land on it.
      cy > 5 ? cyP - Math.min(cyP, SNH * 0.5) : 0,
    );

    // ---------- hail ----------
    const hailOn = f.hailOn && lw.hail > 0.1 && prox > 0.08;
    const stones = surplus.hail(lw.hailAll) * this.share * this.stoneShare;
    if (hailOn && dt > 0) {
      this.hailAcc += ((lw.hs * stones * (100 + 900 * P_fx * (1 + force))) / (HH / 14 / Math.sqrt(Math.max(lw.hail, 0.5)))) * dt;
      for (; this.hailAcc >= 1; this.hailAcc--) this.spawnHail(lw.hail, wx, wz);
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
        // The order of the falling ones does not matter, so the last takes the place of the one that landed.
        this.hail[i] = this.hail[this.hail.length - 1];
        this.hail.pop();
        if (h.rest === 1 && RND() < 0.9) {
          this.litter.push({ x: h.x, z: h.z, D: h.D, sd: h.sd, clr: h.clr, a0: h.a0 + h.w * h.t, t: 0, life: 60 + 120 * RND() });
        }
      }
    }
    // The more fall, the more lie about (and the whiter the ground under them is). Past that number the oldest
    // fade out, so none has to vanish at once.
    const going = 3 / Math.sqrt(Math.max(1, stones));
    for (let i = this.litter.length - Math.floor(LM * 0.6 * Math.pow(Math.max(1, stones), 0.7)); i-- > 0; ) {
      const q = this.litter[i];
      q.life = Math.min(q.life, q.t + going);
    }
    let kept = 0;
    for (const q of this.litter) {
      q.t += dt;
      if (q.t > q.life) continue;
      // Walking on, the stones left behind lie ahead again: the ground stays evenly covered.
      if (Math.abs(q.x) > HB) q.x -= 2 * HB * Math.round(q.x / (2 * HB));
      if (Math.abs(q.z) > HB) q.z -= 2 * HB * Math.round(q.z / (2 * HB));
      this.litter[kept++] = q;
    }
    this.litter.length = kept;
    kept = 0;
    for (const q of this.chips) {
      q.t += dt;
      if (q.t > q.life) continue;
      this.chips[kept++] = q;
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
    this.chips.length = kept;
    kept = 0;
    for (const q of this.rips) {
      q.t += dt;
      if (q.t <= q.life) this.rips[kept++] = q;
    }
    this.rips.length = kept;

    // ---------- pack for the GPU ----------
    this.reserve(this.hail.length + this.litter.length + this.chips.length, this.hail.length + this.litter.length, this.rips.length);
    const { ibuf, rbuf, sbuf } = this;
    let n = 0;
    const put = (x: number, y: number, z: number, vx: number, vy: number, vz: number, w: number, ex: number, al: number, ty: number, sd?: number, sp?: number) => {
      const o = n * STR;
      const rise = this.around(this.rises, x, z);
      ibuf[o] = x; ibuf[o + 1] = rise + y * (1 - rise / Math.max(HH, 2 * rise)); ibuf[o + 2] = z; ibuf[o + 3] = w;
      ibuf[o + 4] = vx; ibuf[o + 5] = vy; ibuf[o + 6] = vz; ibuf[o + 7] = ex;
      ibuf[o + 8] = al; ibuf[o + 9] = ty; ibuf[o + 10] = sd || 0; ibuf[o + 11] = sp || 0;
      n++;
    };
    const fadeA = op;
    const fadeH = fadeA * ss(0.02, 0.25, prox);
    const hf = clamp(lw.hs * 5, 0, 1);
    // Stones thin out toward the edge of their box instead of stopping at a line.
    const rim = (x: number, z: number) => 1 - ss(HB * 0.72, HB * 0.98, Math.max(Math.abs(x), Math.abs(z)));
    let ns = 0;
    const shade = (x: number, z: number, r: number, a: number) => {
      sbuf[ns++] = x; sbuf[ns++] = z; sbuf[ns++] = a; sbuf[ns++] = r;
    };
    for (const h of this.hail) {
      put(h.x, h.y + h.D * 0.35, h.z, h.vx, h.vy, h.vz, h.D * 1.7, 0.0032, hf * fadeH * rim(h.x, h.z), 1, h.sd + h.clr, h.a0 + h.w * h.t);
      if (!this.aloft && h.y < 1.4 && h.x * h.x + h.z * h.z < SHADE_R * SHADE_R) shade(h.x, h.z, h.D * 1.05, Math.pow(1 - h.y / 1.4, 2) * 0.5);
    }
    for (const q of this.litter) {
      const k = 1 - (0.35 * q.t) / q.life;
      const fd = Math.min(1, (q.life - q.t) / going) * rim(q.x, q.z);
      const D = q.D * k;
      put(q.x, D * 0.85, q.z, 0, 0, 0, D * 1.7, 0, fd * fadeH, 1, q.sd + q.clr, q.a0);
      const away = q.x * q.x + q.z * q.z;
      if (away < SHADE_R * SHADE_R) shade(q.x, q.z, D * 1.1, 0.7 * fd * (1 - ss(0.5, 1, away / (SHADE_R * SHADE_R))));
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
    sh.uExt.value = f.ext;
    sh.uView.value.set(f.viewW, f.viewH);
    sh.uSee.value.set(f.tanHalfFov * f.aspect, f.tanHalfFov);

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

    this.stats.drops = this.rain.count;
    this.stats.flakes = this.snow.count;
    this.stats.hail = this.hail.length;
    this.stats.litter = this.litter.length;
    this.stats.chips = this.chips.length;
    this.stats.ripples = this.rips.length;
    this.stats.instances = n + this.rain.count + this.snow.count;
    this.stats.share = this.share;
    this.stats.stoneShare = this.stoneShare;

    const worked = performance.now() - started;
    if (!(ns || m || this.stats.instances)) return;
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    this.timer ??= new GpuTimer(renderer.getContext() as WebGL2RenderingContext, 6);
    this.timer.begin();
    renderer.render(this.scene, cam);
    const ms = this.timer.end();
    if (ms !== null) this.looks.push(ms);
    this.work.push(worked);
    if (this.work.length >= WATCH_FRAMES) {
      // The storm sets how many there are. Only a computer that keeps stuttering over them gets fewer.
      const quick = (a: number[], part: number): number => a.sort((p, q) => p - q)[Math.floor(a.length * part)] ?? 0;
      const fit = (share: number, over: number, many: boolean): number =>
        over > 1 && many ? Math.max(0.1, share * Math.max(0.5, 1 / over)) : over < 0.7 ? Math.min(1, share * 1.3) : share;
      this.stats.ms = quick(this.looks, 0.15);
      this.stats.cpuMs = quick(this.work, 0.25);
      this.share = fit(this.share, this.stats.ms / CARD_MS, this.stats.instances > 5000);
      this.stoneShare = fit(this.stoneShare, this.stats.cpuMs / STONE_MS, n > 5000);
      this.looks.length = this.work.length = 0;
    }
    renderer.autoClear = prevAuto;
  }

  dispose(): void {
    for (const g of [this.stoneGeo, this.ripGeo, this.shadeGeo]) g.dispose();
    for (const m of this.materials) m.dispose();
    this.rain.dispose();
    this.snow.dispose();
  }
}
