/**
 * Rain and snow around the viewer, moved by the graphics card.
 *
 * Every drop and flake is a few fixed numbers (where and when it set out, how fast it goes); the vertex shader
 * works out where that has got it by now. The processor only starts a small share of the drops anew each
 * frame, so there can be as many as the storm calls for: a drizzle takes hundreds, the core of a violent
 * storm a hundred thousand.
 */
import * as THREE from "three";
import { CURTAIN_GLSL } from "./curtains";
import { PLANT_MASK_GLSL } from "./plantMask";
import { TONES_GLSL } from "./tones";

const RND = Math.random;
const wrap = (v: number, n: number): number => ((v % n) + n) % n;

/** Half-width (m) of the box of near drops and of the wider one, which every third drop falls in, and their height. */
export const BOXR = 17;
export const BOXF = 46;
export const BOXH = 26;
/** Both boxes repeat after this many metres, so distances can wrap there. */
const RAIN_WRAP = 1564;
/** All drops set out anew within this many seconds, with the wind of that moment. */
const RENEW_S = 3.2;
/** The clock of the drops starts over after this many seconds. */
const CLOCK = 4096;
/** The same for snow: half-widths and heights of the near box and the wide one (every third flake). */
const SNR = 11;
const SNF = 32;
export const SNH = 10;
const SNOW_WRAP = 704;
/** Squares across the map of woodland round the viewer, and the heights (m) between which treetops catch what falls. */
export const WOODS = 9;
export const CROWN_LOW = 11;
export const CROWN_TOP = 19;

/** Camera, and the plane-to-screen step that everything near shares. */
export const CAMERA_GLSL = /* glsl */ `
precision highp float;
uniform vec3 uC;uniform mat3 uB;uniform float uTN,uH,uAsp,uExt;
vec3 camv(vec3 w){vec3 v=w-uC;return vec3(dot(v,uB[0]),dot(v,uB[1]),dot(v,uB[2]));}
// How much of something at w still shows through the rain, hail and snow in the air: k times as quickly hidden
// as the landscape, from near metres off, and no thicker than most (per metre) so what is close by stays.
float hazed(vec3 w,float k,float near,float most){return exp(-k*min(uExt,most)*max(length(w-uC)-near,0.));}
`;

/** A streak between two points, wpx pixels wide: sets gl_Position, vC (across -.5...5, along in widths), vLw, vZ. */
const STREAK_GLSL = /* glsl */ `
out vec2 vC;out float vA,vLw,vPx,vZ;
bool streak(vec3 hd,vec3 tl,float size,float mn,float mx,float thin){
  float side=position.x*2.-1.,tail=position.y;
  vec3 ch=camv(hd),ct=camv(tl);
  if(ch.z<.08&&ct.z<.08){gl_Position=vec4(2.,2.,2.,1.);return false;}
  if(ch.z<.08)ch=mix(ch,ct,(.08-ch.z)/(ct.z-ch.z));
  if(ct.z<.08)ct=mix(ct,ch,(.08-ct.z)/(ch.z-ct.z));
  float k=uH*.5/uTN;vec2 ph=ch.xy/ch.z*k,pt=ct.xy/ct.z*k;
  float wt=size/max(.5*(ch.z+ct.z),.1)*k,wpx=max(min(wt,mx),mn);
  // Thinner than a pixel: as wide as one, and fainter.
  vPx=wpx;vA=mix(thin,1.,clamp(wt/mn,0.,1.));
  vec2 d=ph-pt;float len=length(d);vec2 dn=len>1e-3?d/len:vec2(0.,-1.),nr=vec2(-dn.y,dn.x);
  vec2 pe=tail<.5?ph+dn*wpx*.5:pt-dn*wpx*.5;pe+=nr*side*wpx*.5;
  vZ=tail<.5?ch.z:ct.z;vLw=len/wpx;vC=vec2(side*.5,tail<.5?-.5:vLw+.5);
  gl_Position=vec4(pe.x/(uAsp*uH*.5),pe.y/(uH*.5),0.,1.);
  return true;
}
/** Where a point is in the picture, 0..1. */
vec2 inPicture(vec3 c){return c.xy/max(c.z,.1)/uTN/vec2(uAsp,1.)*.5+.5;}
`;

/** The squares round the viewer: how wooded, and how much higher (m) the land is there than under the viewer. */
export const AROUND_GLSL = /* glsl */ `
uniform vec2 uAround[${WOODS * WOODS}];
vec2 aroundAt(vec2 p){
  vec2 g=clamp((p+${BOXF}.)*${((WOODS - 1) / (2 * BOXF)).toFixed(6)},0.,${WOODS - 1}.-.001);ivec2 i=ivec2(g);vec2 f=g-vec2(i);int o=i.y*${WOODS}+i.x;
  return mix(mix(uAround[o],uAround[o+1],f.x),mix(uAround[o+${WOODS}],uAround[o+${WOODS + 1}],f.x),f.y);
}
/** Height y in a box h metres high, whose floor lies on the land and whose top is level. */
float onLand(float y,float rise,float h){rise=clamp(rise,-2.*h,.7*h);return rise+y*(1.-rise/h);}
`;

const WOOD_GLSL = /* glsl */ `${AROUND_GLSL}
uniform float uWooded;
/** 1 for a drop that gets through the treetops, 0 for one they catch: r decides which. y: metres over the ground. */
float through(vec3 p,float r){
  if(uWooded<.5||p.y>${CROWN_TOP}.)return 1.;
  float w=aroundAt(p.xz).x;
  return 1.-smoothstep(r-.06,r+.06,.75*w*(1.-smoothstep(${CROWN_LOW}.,${CROWN_TOP}.,p.y))*1.06-.06);
}
`;

/**
 * Draws what look() made, except where a plant, a hill or a building stands in front of it. What lies on the
 * ground may seem a little way under it: far off, one pixel of ground is metres deep.
 */
export const BEHIND = /* glsl */ `uniform vec2 uView,uSee;
void main(){look();vec2 p=plantHere(),at=gl_FragCoord.xy/uView;o.a*=1.-p.y*smoothstep(-.1,.2,vZ-p.x);if(o.a<.004)discard;
  o.a*=unhidden(at,vZ*length(vec3((at*2.-1.)*uSee,1.)),.3+.06*vZ);if(o.a<.004)discard;}`;

const RAIN_VS = /* glsl */ `${CAMERA_GLSL}${TONES_GLSL}${STREAK_GLSL}${WOOD_GLSL}${CURTAIN_GLSL}
in vec4 aO,aV;in vec2 aR;
uniform float uT,uN,uCur,uAl,uWide,uLen,uFloor,uSheet;uniform vec2 uAt;
out vec3 vCore,vRim;out float vSd;
float h21(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
void main(){
  float id=float(gl_InstanceID),age=mod(uT-aO.w+${CLOCK}.,${CLOCK}.);
  // Down through the box, and in again at the top somewhere else.
  float fell=aO.z*${BOXH}.-aV.y*age,turn=floor(fell/${BOXH}.),R=gl_InstanceID%3==0?${BOXF}.:${BOXR}.;
  vec2 hop=turn<-.5?vec2(h21(vec2(aR.y*913.,turn)),h21(vec2(turn+7.,aR.y*571.)))*2.*R:vec2(0.);
  vec2 at=mod(aO.xy+hop+aV.xz*age-uAt+R,2.*R)-R;
  vec3 p=vec3(at.x,fell-turn*${BOXH}.,at.y),v=vec3(aV.x,-aV.y,aV.z);
  // Fades out just before it is started anew and in again after, and toward the sides of the box.
  float q=mod(id-uCur,uN)/uN,e=max(abs(at.x),abs(at.y))/R;
  float a=smoothstep(0.,.03,q)*smoothstep(1.,.97,q)*(1.-smoothstep(.8,1.,e))*through(p+vec3(0.,uFloor,0.),fract(id*.618034));
  p.y=onLand(p.y,aroundAt(at).y,${BOXH}.);
  // Gusts drive the rain in sheets: in a curtain nearly every drop is there, between two of them only a few.
  float lot=fract(id*.7548777),thick=sheetAt(at+v.xz/aV.y*(fell-turn*${BOXH}.+uFloor),2.);
  a*=mix(1.,smoothstep(lot-.12,lot+.12,.1+.62*thick)*(.85+.25*min(thick,2.)),uSheet);
  // In a white-out all but the nearest melt into the white.
  a*=uAl*aR.x*hazed(p,1.,6.,.05)*(1.-.55*uMurk*smoothstep(3.,12.,length(p-uC)));
  if(a<.006||!streak(p,p-v*uLen,aV.w*uWide,1.2,uH*.012,.4)){gl_Position=vec4(2.,2.,2.,1.);vA=0.;return;}
  // Right before the eye a drop is out of focus: broad, soft and hardly there.
  vA=min(vA*a*mix(1.,.3,smoothstep(uH*.003,uH*.011,vPx)),1.);vSd=aR.y;
  // A drop is a lens that takes in nearly half the world, upside down: mostly sky, some of what lies behind it.
  vec3 c=camv(p-v*uLen*.5),d=normalize(p-v*uLen*.5-uC);vec2 uv=inPicture(c);
  vec3 sky=skyTone(),back=toneAt(uv),across=toneAt(vec2(1.-uv.x,1.1-uv.y));
  float vary=.7+.6*fract(aR.y*7.3);
  vec3 lens=.36*sky+.3*across+.34*back,sun=sunThrough(d);
  vCore=soften((asLight(lens)*1.3+back*.2+.05)*vary)+sun*(.4+1.6*pow(fract(aR.y*31.7),3.));
  // Its rim bends light in from the land and from far to the side, and is darker.
  vRim=mix(asLight(landTone()),lens,.45)*.9*vary+sun*.3;
}`;

const RAIN_FS = /* glsl */ `
precision highp float;
in vec2 vC;in float vA,vLw,vPx,vZ,vSd;in vec3 vCore,vRim;out vec4 o;
${PLANT_MASK_GLSL}
void look(){
  float s=vC.y,wide=smoothstep(4.,10.,vPx),d=length(vec2(vC.x,s-clamp(s,0.,vLw))),m=smoothstep(.5,mix(.26,.02,wide),d);if(m<.01)discard;
  float t=clamp(s/max(vLw,.001),0.,1.);
  // Close enough to see into it: a bright core between dark edges.
  float near=smoothstep(3.,8.,vPx);
  vec3 c=mix(vCore,mix(vCore*1.12,vRim,smoothstep(.1,.4,abs(vC.x+.06))),near);
  // A falling drop wobbles, which shows as beads along its trail. Its light swells just behind the head and dies away.
  float bead=1.+.3*near*(1.-wide)*sin(t*(14.+14.*vSd)+vSd*40.);
  o=vec4(c*mix(1.,bead,.6),m*vA*bead*smoothstep(-.02,.1,t)*mix(1.12,.1,t*sqrt(t)));
}
${BEHIND}`;

const SNOW_VS = /* glsl */ `${CAMERA_GLSL}${TONES_GLSL}${STREAK_GLSL}${WOOD_GLSL}
in vec4 aO;in vec3 aV;
uniform float uT,uAl,uLen,uFloor,uLift,uEddy;uniform vec2 uAt,uWind;
out vec3 vCore,vRim;out float vPh,vSd;
void main(){
  bool wide=gl_InstanceID%3==0;float R=wide?${SNF}.:${SNR}.,H=wide?${2 * SNH}.:${SNH}.,ph=aV.y,id=float(gl_InstanceID);
  // Flakes ride the wind completely, and eddies near the ground toss them about.
  vec2 toss=uEddy*vec2(-cos(uT*1.3+ph+aO.y*.35)/1.3-.17*cos(uT*2.9+ph*3.),sin(uT*1.1+ph*2.+aO.x*.35)/1.1+.16*sin(uT*3.1+ph));
  vec2 at=mod(aO.xy+uAt+toss+R,2.*R)-R;
  float y=mod(aO.z*H-aV.x*uT-uEddy*.5*cos(uT*.9+ph+aO.x*.4),H);
  vec3 p=vec3(at.x,y+uLift,at.y),v=vec3(uWind.x,-aV.x,uWind.y);
  float far=length(at)/R,over=p.y+uFloor,top=smoothstep(1.,.86,y/H)*smoothstep(0.,.03,y/H+uLift);
  float a=uAl*max(1.-smoothstep(.72,1.,far),0.)*top*through(vec3(p.x,over,p.z),fract(id*.618034));
  p.y=onLand(p.y,aroundAt(at).y,H+uLift);a*=hazed(p,1.,6.,.05);
  float len=max(length(v)*uLen,aO.w);
  if(a<.006||!streak(p,p-normalize(v)*len,aO.w,1.7,uLen>.004?uH*.0045:1e4,.65)){gl_Position=vec4(2.,2.,2.,1.);vA=0.;return;}
  vA*=a;vSd=aV.z;vPh=ph+uT*(.4+mod(id,5.)*.2);
  // White, so it has the colour of the light on it: the sky's from above, the land's from below.
  vec3 d=normalize(p-uC),sun=uSunL*.55+sunThrough(d)*.5;float vary=.86+.28*fract(aV.z*5.7);
  vec3 sky=asLight(mix(skyTone(),toneAt(vec2(inPicture(camv(p)).x,.85)),.3));
  vCore=min(soften((sky*1.9+.04)*vary)*1.12+sun,1.05);
  vRim=soften((sky*1.2+asLight(landTone())*.3+.03)*vary)+sun*.4;
}`;

const SNOW_FS = /* glsl */ `
precision highp float;
in vec2 vC;in float vA,vLw,vPx,vZ,vPh,vSd;in vec3 vCore,vRim;out vec4 o;
${PLANT_MASK_GLSL}
float h21(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x),f.y);}
void look(){
  // A soft tuft when small, a ragged six-armed clump once it is big enough to see.
  float s=vC.y,r=length(vec2(vC.x,s-clamp(s,0.,vLw)))*2.,big=smoothstep(7.,20.,vPx),m=smoothstep(1.,.25,r),lit=1.-.55*r;
  if(big>.01){vec2 e=vec2(vC.x,(s-.5*vLw)/(1.+vLw))*2.;float a=atan(e.y,e.x)+vPh,rr=length(e);
    float arm=abs(mod(a,1.0472)-.5236),w=rr*sin(arm);
    float star=smoothstep(.13,.03,abs(rr*sin(.5236-arm)))*step(rr,.95)+smoothstep(.09,.0,abs(w-.16*(1.-rr)))*step(.25,rr)*step(rr,.8)*.6;
    float tuft=smoothstep(.95,.2,rr+.55*(vn(e*3.2+vSd*31.)-.4));
    m=mix(m,clamp(star*.75+tuft*.6,0.,1.),big);lit=mix(lit,.45+.55*star,big);}
  if(m<.01)discard;o=vec4(mix(vRim,vCore,clamp(lit,0.,1.)),m*vA);
}
${BEHIND}`;

/** The corners of a streak, as instances of which there can be more later. */
function corners(): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), 3));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  g.instanceCount = 0;
  return g;
}

/** A pool of instances that grows when more are wanted and keeps the ones it has. */
class Pool {
  data = new Float32Array(0);
  room = 0;
  buf: THREE.InstancedInterleavedBuffer | null = null;

  constructor(
    readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>,
    private readonly stride: number,
    private readonly parts: [name: string, size: number][],
  ) {}

  /** Makes room for n. Returns true when the graphics card has to be given everything again. */
  reserve(n: number): boolean {
    if (n <= this.room) return false;
    this.room = Math.ceil(Math.max(n * 1.25, this.room * 2, 4096) / 4096) * 4096;
    const old = this.data;
    this.data = new Float32Array(this.room * this.stride);
    this.data.set(old);
    this.buf = new THREE.InstancedInterleavedBuffer(this.data, this.stride, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    const g = corners();
    let at = 0;
    for (const [name, size] of this.parts) {
      g.setAttribute(name, new THREE.InterleavedBufferAttribute(this.buf, size, at));
      at += size;
    }
    this.mesh.geometry.dispose();
    this.mesh.geometry = g;
    return true;
  }

  /** Sends instances from..from+n. */
  send(from: number, n: number): void {
    if (!this.buf || n <= 0) return;
    this.buf.addUpdateRange(from * this.stride, n * this.stride);
    this.buf.needsUpdate = true;
  }
}

function layer(
  scene: THREE.Scene,
  vertexShader: string,
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
): THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  const m = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader,
    fragmentShader,
    uniforms,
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
  const mesh = new THREE.Mesh(corners(), m);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  mesh.visible = false;
  scene.add(mesh);
  return mesh;
}

/** Wind and viewer for one frame, metres and seconds, x east and z south. */
export interface FallStep {
  dt: number;
  windX: number;
  windZ: number;
  moveX: number;
  moveZ: number;
}

export class RainField {
  private readonly pool: Pool;
  private readonly u: Record<string, THREE.IUniform>;
  private n = 0;
  /** Drops made so far, and the next one to start anew. */
  private made = 0;
  private cur = 0;
  private clock = 0;
  private atX = 0;
  private atZ = 0;

  constructor(scene: THREE.Scene, shared: Record<string, THREE.IUniform>) {
    this.u = {
      ...shared,
      uT: { value: 0 },
      uN: { value: 1 },
      uCur: { value: 0 },
      uAl: { value: 0 },
      uWide: { value: 1 },
      uLen: { value: 0.085 },
      uSheet: { value: 0 },
      uAt: { value: new THREE.Vector2() },
    };
    this.pool = new Pool(layer(scene, RAIN_VS, RAIN_FS, this.u), 10, [["aO", 4], ["aV", 4], ["aR", 2]]);
  }

  get count(): number {
    return this.n;
  }

  /** Forget all drops. */
  clear(): void {
    this.made = 0;
    this.n = 0;
  }

  private start(i: number, s: FallStep, fall: number): void {
    const d = this.pool.data;
    const o = i * 10;
    const R = i % 3 === 0 ? BOXF : BOXR;
    const k = 0.82 + 0.36 * RND();
    d[o] = wrap(this.atX + (RND() * 2 - 1) * R, RAIN_WRAP);
    d[o + 1] = wrap(this.atZ + (RND() * 2 - 1) * R, RAIN_WRAP);
    d[o + 2] = RND();
    d[o + 3] = this.clock;
    // A drop keeps the slant it sets out with, so a change of wind never swings them all at once.
    const stray = () => (RND() - 0.5) * 0.1 * fall;
    d[o + 4] = s.windX * k + stray();
    // Most drops are small. The few big ones fall faster and are driven less.
    const big = Math.pow(RND(), 2.4);
    d[o + 5] = fall * (0.76 + 0.2 * RND() + 0.4 * big);
    d[o + 6] = s.windZ * k + stray();
    d[o + 7] = 0.0026 + 0.0068 * big;
    d[o + 8] = 0.45 + 0.55 * RND();
    d[o + 9] = RND();
  }

  /**
   * want: how many drops; fall: their speed, m/s; alpha, wide, len: opacity, width multiplier and exposure (s);
   * sheet: 0..1 how much gusts gather the rain into bands.
   */
  step(want: number, s: FallStep, fall: number, alpha: number, wide: number, len: number, sheet: number): void {
    this.clock = (this.clock + s.dt) % CLOCK;
    this.atX = wrap(this.atX + s.moveX, RAIN_WRAP);
    this.atZ = wrap(this.atZ + s.moveZ, RAIN_WRAP);
    this.n = want;
    const { pool, u } = this;
    pool.mesh.visible = want > 0;
    if (want <= 0) return;
    const all = pool.reserve(want);
    if (this.made < want) {
      for (let i = this.made; i < want; i++) this.start(i, s, fall);
      if (!all) pool.send(this.made, want - this.made);
      this.made = want;
    }
    this.cur %= want;
    if (s.dt > 0) {
      const again = Math.min(want, Math.ceil((want * s.dt) / RENEW_S));
      const first = Math.min(again, want - this.cur);
      for (let k = 0; k < again; k++) this.start((this.cur + k) % want, s, fall);
      if (!all) {
        pool.send(this.cur, first);
        pool.send(0, again - first);
      }
      this.cur = (this.cur + again) % want;
    }
    pool.mesh.geometry.instanceCount = want;
    u.uT.value = this.clock;
    u.uN.value = want;
    u.uCur.value = this.cur;
    u.uAl.value = alpha;
    u.uWide.value = wide;
    u.uLen.value = len;
    u.uSheet.value = sheet;
    (u.uAt.value as THREE.Vector2).set(this.atX, this.atZ);
  }

  dispose(): void {
    this.pool.mesh.geometry.dispose();
    this.pool.mesh.material.dispose();
  }
}

export class SnowField {
  private readonly pool: Pool;
  private readonly u: Record<string, THREE.IUniform>;
  private n = 0;
  private made = 0;
  private clock = 0;
  private atX = 0;
  private atZ = 0;

  constructor(scene: THREE.Scene, shared: Record<string, THREE.IUniform>) {
    this.u = {
      ...shared,
      uT: { value: 0 },
      uAl: { value: 0 },
      uLen: { value: 0.003 },
      uLift: { value: 0 },
      uEddy: { value: 0.35 },
      uAt: { value: new THREE.Vector2() },
      uWind: { value: new THREE.Vector2() },
    };
    this.pool = new Pool(layer(scene, SNOW_VS, SNOW_FS, this.u), 7, [["aO", 4], ["aV", 3]]);
  }

  get count(): number {
    return this.n;
  }

  /** want: how many flakes; alpha: opacity; len: exposure (s); lift: height of the box over the particle floor, m. */
  step(want: number, s: FallStep, alpha: number, len: number, lift: number): void {
    this.clock = (this.clock + s.dt) % CLOCK;
    this.atX = wrap(this.atX + s.windX * s.dt - s.moveX, SNOW_WRAP);
    this.atZ = wrap(this.atZ + s.windZ * s.dt - s.moveZ, SNOW_WRAP);
    this.n = want;
    const { pool, u } = this;
    pool.mesh.visible = want > 0;
    if (want <= 0) return;
    const all = pool.reserve(want);
    if (this.made < want) {
      const d = pool.data;
      const from = this.made;
      this.made = Math.min(pool.room, Math.ceil(want * 1.1));
      for (let i = from; i < this.made; i++) {
        const o = i * 7;
        const R = i % 3 === 0 ? SNF : SNR;
        // Bigger clumps fall a little faster; most flakes are small.
        const big = Math.pow(RND(), 2.2);
        d[o] = RND() * 2 * R;
        d[o + 1] = RND() * 2 * R;
        d[o + 2] = RND();
        d[o + 3] = 0.008 + 0.016 * big;
        d[o + 4] = 0.7 + 0.35 * RND() + 0.55 * big;
        d[o + 5] = RND() * Math.PI * 2;
        d[o + 6] = RND();
      }
      if (!all) pool.send(from, this.made - from);
    }
    pool.mesh.geometry.instanceCount = want;
    u.uT.value = this.clock;
    u.uAl.value = alpha;
    u.uLen.value = len;
    u.uLift.value = lift;
    u.uEddy.value = 0.35 + 0.1 * Math.hypot(s.windX, s.windZ);
    (u.uAt.value as THREE.Vector2).set(this.atX, this.atZ);
    (u.uWind.value as THREE.Vector2).set(s.windX, s.windZ);
  }

  dispose(): void {
    this.pool.mesh.geometry.dispose();
    this.pool.mesh.material.dispose();
  }
}
