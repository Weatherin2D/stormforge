/**
 * What heavy rain, hail and blowing snow do to the view: the air itself fills up.
 *
 * NearFieldFX draws single drops out to a few tens of metres and the cloud pass draws shafts
 * kilometres across. This fills the gap, from about ten metres to two kilometres: curtains of rain
 * sweeping past on the wind, spray blowing along the ground, and in the core of a strong storm or
 * in a blizzard a white-out that hides everything.
 *
 * One full-screen pass over the finished picture. Each pixel walks outward in a few steps, through curtains that
 * hang still in the drifting air (curtains.ts) and not around the viewer. How thick the rain is comes from the
 * simulated rain, hail, snow and wind, sampled around the viewer, so the wall of a core can be seen coming from
 * the side it is on.
 */
import * as THREE from "three";
import { CURTAIN_GLSL, sinkSpeed } from "./curtains";
import type { LocalWx } from "./localWeather";
import { PLANT_MASK_GLSL, type PlantMask } from "./plantMask";
import { TONES_GLSL, type Tones } from "./tones";

const ss = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Fall distance after which every streak pattern repeats, m. */
const FALL_WRAP = 8192;
/** The drawn slant is replaced once it is this far off (cos of 8 degrees), over this many seconds. */
const TURN_COS = 0.9903;
const TURN_S = 3;

/** How much the air hides per metre: 3.9 / this is the distance you can see. */
export function murk(
  w: LocalWx,
  windMs: number,
  agl: number,
  show: { rain: boolean; hail: boolean; snow: boolean },
): number {
  const gale = ss(9, 27, windMs);
  let e = 0;
  // Scaled on the simulation's rain channel, which is full (1) in the core of a strong storm: there
  // one sees some 450 m, and under 200 m when a gale drives the rain. Light rain hides next to nothing.
  // A violent storm holds several times that much water, and there is no ceiling to what it hides.
  if (show.rain) e += 0.0086 * Math.pow(w.rainAll, w.rainAll > 1 ? 1.65 : 2.1) * (1 + 1.6 * gale);
  if (show.hail) e += 0.009 * w.hs * w.prox * (1 + 1.3 * Math.max(0, w.hailAll - 0.35)) * (1 + 0.8 * gale);
  // Snow hides far more than rain, and wind lifts it again: a blizzard closes in to tens of metres.
  // High up the "snow" is the cloud's own ice, which the cloud pass already draws.
  if (show.snow) e += 0.017 * Math.pow(w.snowAll, 1.5) * (1 + 3.2 * gale) * (1 - 0.85 * ss(300, 1500, agl));
  return e;
}

const VS = /* glsl */ `
out vec2 vN;
void main(){vN=position.xy;gl_Position=vec4(position.xy,0.,1.);}`;

// The loop length comes from a uniform on purpose: the Windows shader compiler unrolls known ones.
const FS = /* glsl */ `
precision highp float;
in vec2 vN;out vec4 o;
uniform mat3 uB,uF,uF2;uniform float uMix;uniform vec2 uTan,uG;
uniform vec2 uSlope;
uniform float uAgl,uE,uEmax,uFall,uCurt,uMist,uSnow,uAlpha,uSeed;uniform int uN;
${TONES_GLSL}
${CURTAIN_GLSL}
${PLANT_MASK_GLSL}
/**
 * The light in the rain toward this pixel. Rain hands on what lies behind it, so a curtain is pale before a bright
 * gap and dark before the core, has the colour of the sky it hangs in, and glows against the sun.
 */
vec3 veilLight(vec2 p,vec3 rd){
  vec2 q=p*.5+.5;
  vec3 near=toneRaw(q)*.28;
  for(int k=0;k<uN-3;k++){float a=float(k)*1.0472+.3;near+=toneRaw(q+vec2(cos(a)*.15,sin(a)*.2))*.12;}
  vec3 sky=skyRaw();
  // Low down the ground takes light away, high up the cloud lets more in.
  float rel=clamp(lumOf(near)/max(lumOf(sky),.02),.4,2.);
  // In a white-out light comes from all sides, and the differences go.
  float open=1.-.72*smoothstep(.012,.07,uE);
  // Over dark ground the haze still has the light of the sky above it.
  near=mix(mix(sky,toneRaw(vec2(q.x,q.y+.3)),.5),near,smoothstep(-.3,.02,rd.y));
  vec3 c=murkLight(mix(sky,near,.3+.55*open))*mix(1.,rel,.25+.55*open)*(1.+.16*clamp(rd.y*3.,-1.,1.));
  return c+sunThrough(rd)*(.55+.45*open)*.8;
}
float h21(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
/** Fine streaks of single drops m metres away, too many and too small to draw one by one, 0..1. pc: see around(). */
float streaks(vec4 pc,float m,float cols,float len,float seed){
  float u=pc.x*cols,cx=floor(u),al=(m*pc.y/pc.z-uFall)/len+h21(vec2(cx,seed))*16.;
  float r=h21(vec2(cx+seed*37.,mod(floor(al),64.))),f=fract(al),g=abs(fract(u)-.5);
  // Bright at the drop and trailing off behind it, and no two alike.
  return smoothstep(.45,1.,r)*smoothstep(.5,.08,g)*smoothstep(0.,.12,f)*smoothstep(.35+.6*fract(r*17.),.1,f)*pc.w;
}
/**
 * Further off the drops run together: into soft veils (x) and, in those, strands (y), both -.5...5. They drift along
 * with the sheets and sink. size: metres the pattern covers. side: how far the view runs along x, so that they are
 * looked at from the front.
 */
vec2 strands(vec2 w,float h,float size,float side){
  vec2 q=(w+uDrift)/size;float y=(h+uSunk)/(2.*size);
  return mix(textureLod(uCurtain,vec2(q.x,y),0.).gb,textureLod(uCurtain,vec2(q.y+.5,y),0.).gb,side)-.5;
}
vec4 around(mat3 F,vec3 rd){
  // Every streak runs toward the same vanishing point, as in life. Near it they would shrink to dots.
  float ca=dot(rd,F[2]),si=sqrt(max(1.-ca*ca,1e-5));
  return vec4(atan(dot(rd,F[0]),dot(rd,F[1]))/6.2831853+.5,ca,si,smoothstep(.3,.85,si));
}
/** How far the view goes here before it meets land or a building, m. Edges are blended, as they are in the picture. */
float sceneHere(float flat_){
  if(uFarK.x<=0.)return flat_;
  vec4 w,d=farRound(vN*.5+.5,w);
  return min(1./dot(w,1./(d+20.))-20.,1e5);
}
void main(){
  vec3 rd=normalize(uB*vec3(vN*uTan,1.));
  // The ground round the viewer, a slope perhaps, and what really is in sight.
  float dip=dot(uSlope,rd.xz)-rd.y,tf=dip>1e-4?uAgl/dip:1e5,tg=sceneHere(tf);
  float bare=smoothstep(.45,.95,tg/tf);
  // Only the air in front of a plant hides it. Leaf edges are a mix of the plant and what is behind.
  vec2 pl=foliageHere();float pa=pl.y,pd=pl.x*length(vec3(vN*uTan,1.));
  if(pa>.5)tg=max(tg,pd);
  vec4 p1=around(uF,rd),p2=uMix>0.?around(uF2,rd):p1;
  vec3 lit=veilLight(vN,rd);
  // The side of a curtain toward the light is bright, the far side dark.
  vec2 sunny=uSunD.xz/max(length(uSunD.xz),.2);
  vec2 ar=abs(rd.xz);float side=smoothstep(.3,.7,ar.x/max(ar.x+ar.y,1e-4)),level=smoothstep(.1,.5,length(rd.xz));
  float T=1.,Tp=1.,a=0.,b=9.;vec3 C=vec3(0.),Cp=vec3(0.);
  for(int k=0;k<uN;k++){
    float e1=min(b,tg);if(e1<=a||T<.004)break;
    float m=mix(a,e1,.5),blur=(b-a)*.42;vec3 q=rd*m;
    float h=q.y+uAgl;vec2 w=footAt(q.xz,h);
    float cu=sheetAt(w,blur),toward=sheetAt(w+sunny*(3.+blur),blur);
    float e=clamp(uE+dot(uG,q.xz),0.,uEmax)*mix(1.,.06+.94*cu,uCurt),st;
    // Near by there are streaks, far off strands.
    if(k<3){
      float cols=k==0?1100.:k==1?1900.:2700.,len=k==0?1.:k==1?1.28:1.6;
      st=streaks(p1,m,cols,len,float(k));
      // The wind has turned: fade over to rain falling the new way.
      if(uMix>0.)st=mix(st,streaks(p2,m,cols,len,float(k)),uMix);
      st=(st-.08)*(.2+.8*min(cu,2.))*(k==0?.9:1.25-.2*float(k));
    }else{
      st=level*dot(strands(w,h,exp2(floor(log2(a)+1.5)),side),vec2(1.9,.32));
    }
    st*=1.-.7*uSnow;
    float s=1.-exp(-e*(e1-a)*max(1.+1.3*st,.1));
    // Thick sheets are paler than the gaps between them.
    vec3 L=soften(lit*max(.8+uCurt*(.2*(min(cu,2.2)-1.)+.12*clamp(cu-toward,-1.,1.))+.42*st+.12,.3));
    if(pa>0.&&pd>a){float sp=1.-exp(-e*(min(e1,pd)-a)*max(1.+1.3*st,.1));Cp=C+T*sp*L;Tp=T*(1.-sp);}
    C+=T*s*L;T*=1.-s;
    if(pa>.98&&pd<=b)break;
    a=b;b*=1.85;
  }
  // Spray torn off the ground by drops, stones and wind.
  if(uMist>.001&&tf<600.&&bare>0.){
    vec2 w=(rd.xz*tf+uDrift)/128.;
    float n=.5*textureLod(uCurtain,w,0.).g+.5*textureLod(uCurtain,w*4.+.3,0.).g;
    n=clamp((n-.5)*2.2+.5,0.,1.);
    // Far off the wisps run together.
    n=mix(.3+.7*smoothstep(.12,.92,n),.52,smoothstep(6.,38.,tf));
    // Land that climbs does not stay in this plane, so far along it the spray must not pile up into a stripe.
    float D=bare*uMist*n*min(1.1/max(dip,.01),mix(30.,5.,smoothstep(.04,.3,length(uSlope))))*smoothstep(1.,7.,tf),s=1.-exp(-D);
    // The spray is a metre deep: a plant hides the part of it that lies behind.
    float t1=max(uAgl-1.1,0.)/max(dip,1e-4),sp=1.-exp(-D*clamp((pd-t1)/max(tf-t1,.01),0.,1.));
    vec3 L=soften(lit*1.04);
    Cp+=Tp*sp*L;Tp*=1.-sp;
    C+=T*s*L;T*=1.-s;
  }
  C=mix(C,Cp,pa);T=mix(T,Tp,pa);
  float al=1.-T;if(al<.002)discard;
  // A little grain, so the smooth grey shows no bands.
  o=vec4(C/al+(h21(gl_FragCoord.xy+uSeed)-.5)/200.,al*uAlpha);
}`;

export interface VeilFrame {
  dt: number;
  agl: number;
  /** How steeply the ground round the viewer climbs toward the east and south. */
  slopeX: number;
  slopeZ: number;
  right: THREE.Vector3;
  up: THREE.Vector3;
  fwd: THREE.Vector3;
  tanHalfFov: number;
  aspect: number;
  windX: number;
  windZ: number;
  /** Hiding per metre at the viewer, its change per metre east / south, and the most found nearby. */
  ext: number;
  gradX: number;
  gradZ: number;
  extMax: number;
  /** 0..1 how much of what falls is snow. */
  snow: number;
  /** Spray over the ground: 0..1, and more where it comes down harder than that. */
  mist: number;
  opacity: number;
}

export class RainVeil {
  private readonly scene = new THREE.Scene();
  private readonly geo = new THREE.PlaneGeometry(2, 2);
  private readonly mat: THREE.ShaderMaterial;
  private state: "idle" | "building" | "ready" = "idle";
  private fall = 0;
  /** The line the rain falls along as drawn, the one being faded to, and how far that fade is (0 = none). */
  private readonly ax = new THREE.Vector3(0, 0, 0);
  private readonly ax2 = new THREE.Vector3(0, -1, 0);
  private readonly want = new THREE.Vector3();
  private turn = 0;
  private readonly ex = new THREE.Vector3();
  private readonly ey = new THREE.Vector3();
  /** Opacity eased in after the shader is built, so it never pops on. */
  private shown = 0;

  constructor(mask: PlantMask, tones: Tones, curtains: Record<string, THREE.IUniform>) {
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        ...mask,
        ...tones,
        ...curtains,
        uB: { value: new THREE.Matrix3() },
        uF: { value: new THREE.Matrix3() },
        uF2: { value: new THREE.Matrix3() },
        uMix: { value: 0 },
        uTan: { value: new THREE.Vector2(1, 1) },
        uG: { value: new THREE.Vector2() },
        uAgl: { value: 2 },
        uSlope: { value: new THREE.Vector2() },
        uE: { value: 0 },
        uEmax: { value: 0 },
        uFall: { value: 0 },
        uCurt: { value: 0 },
        uMist: { value: 0 },
        uSnow: { value: 0 },
        uAlpha: { value: 1 },
        uSeed: { value: 0 },
        uN: { value: 9 },
      },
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
    const mesh = new THREE.Mesh(this.geo, this.mat);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
  }

  render(renderer: THREE.WebGLRenderer, cam: THREE.Camera, f: VeilFrame): void {
    const wsp = Math.hypot(f.windX, f.windZ);
    const wrap = (v: number, n: number) => ((v % n) + n) % n;
    const drop = sinkSpeed(f.snow);
    this.fall = wrap(this.fall + Math.hypot(wsp, drop) * f.dt, FALL_WRAP);
    // The streaks close by lie around the fall line, so turning that line would swing them all across the view.
    // It is held still instead, and once the wind has changed enough the rain fades over to the new slant.
    const { ax, ax2, want } = this;
    want.set(f.windX, -drop, f.windZ).normalize();
    const hidden = f.opacity < 0.01 || f.extMax < 4e-5;
    if (hidden || ax.lengthSq() < 0.5) {
      ax.copy(want);
      this.turn = 0;
    } else if (this.turn > 0) {
      this.turn += f.dt / TURN_S;
      if (this.turn >= 1) {
        ax.copy(ax2);
        this.turn = 0;
      }
    } else if (f.dt > 0 && ax.dot(want) < TURN_COS) {
      ax2.copy(want);
      this.turn = 1e-4;
    }
    if (hidden) {
      this.shown = 0;
      return;
    }
    // Built in the background the first time there is something to show, so the picture never stops for it.
    if (this.state === "idle") {
      this.state = "building";
      void renderer.compileAsync(this.scene, cam).then(() => {
        this.state = "ready";
      });
    }
    if (this.state !== "ready") return;
    this.shown = Math.min(1, this.shown + Math.max(f.dt, 0.016) * 1.5);

    const u = this.mat.uniforms;
    (u.uB.value as THREE.Matrix3).set(
      f.right.x, f.up.x, f.fwd.x,
      f.right.y, f.up.y, f.fwd.y,
      f.right.z, f.up.z, f.fwd.z,
    );
    this.frame(ax, u.uF.value as THREE.Matrix3);
    if (this.turn > 0) this.frame(ax2, u.uF2.value as THREE.Matrix3);
    u.uMix.value = ss(0, 1, this.turn);
    (u.uTan.value as THREE.Vector2).set(f.tanHalfFov * f.aspect, f.tanHalfFov);
    (u.uG.value as THREE.Vector2).set(f.gradX, f.gradZ);
    u.uAgl.value = Math.max(0.3, f.agl);
    (u.uSlope.value as THREE.Vector2).set(f.slopeX, f.slopeZ);
    u.uE.value = f.ext;
    u.uEmax.value = f.extMax;
    u.uFall.value = this.fall;
    // Gusts gather the rain into sheets; in still air it falls evenly.
    // In a white-out there is no gap left between the sheets.
    u.uCurt.value = (0.55 + 0.45 * ss(3, 14, wsp)) * (1 - 0.5 * ss(0.012, 0.05, f.ext));
    u.uMist.value = f.agl < 60 ? f.mist : 0;
    u.uSnow.value = f.snow;
    u.uAlpha.value = Math.min(1, f.opacity) * this.shown;
    u.uSeed.value = Math.floor(Math.random() * 64);

    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    renderer.render(this.scene, cam);
    renderer.autoClear = prevAuto;
  }

  /** Two directions square to a fall line, and the line itself. +z is never parallel to something falling. */
  private frame(a: THREE.Vector3, out: THREE.Matrix3): void {
    const { ex, ey } = this;
    ex.set(0, 0, 1).cross(a).normalize();
    ey.copy(a).cross(ex);
    out.set(ex.x, ey.x, a.x, ex.y, ey.y, a.y, ex.z, ey.z, a.z);
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
