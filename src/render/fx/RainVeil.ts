/**
 * What heavy rain, hail and blowing snow do to the view: the air itself fills up.
 *
 * NearFieldFX draws single drops out to a few tens of metres and the cloud pass draws shafts
 * kilometres across. This fills the gap, from about ten metres to two kilometres: curtains of rain
 * sweeping past on the wind, spray blowing along the ground, and in the core of a strong storm or
 * in a blizzard a white-out that hides everything.
 *
 * One full-screen pass over the finished picture. Each pixel walks outward through a few shells.
 * How thick each one is comes from the simulated rain, hail, snow and wind, sampled around the
 * viewer, so the wall of a core can be seen coming from the side it is on.
 */
import * as THREE from "three";
import type { LocalWx } from "./localWeather";

const ss = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The curtain noise repeats after this many metres, so its drift can wrap without a jump. */
const WRAP = 8192;
/** Fall distance after which every streak pattern repeats, m. */
const FALL_WRAP = 8192;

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
  if (show.rain) e += 0.0086 * Math.pow(w.rr, 2.1) * (1 + 1.6 * gale);
  if (show.hail) e += 0.009 * w.hs * w.prox * (1 + 0.8 * gale);
  // Snow hides far more than rain, and wind lifts it again: a blizzard closes in to tens of metres.
  // High up the "snow" is the cloud's own ice, which the cloud pass already draws.
  if (show.snow) e += 0.017 * Math.pow(w.snow, 1.5) * (1 + 3.2 * gale) * (1 - 0.85 * ss(300, 1500, agl));
  return e;
}

const VS = /* glsl */ `
out vec2 vN;
void main(){vN=position.xy;gl_Position=vec4(position.xy,0.,1.);}`;

// The loop length comes from a uniform on purpose: the Windows shader compiler unrolls known ones.
const FS = /* glsl */ `
precision highp float;
in vec2 vN;out vec4 o;
uniform mat3 uB,uF;uniform vec3 uLum;uniform vec2 uTan,uG,uOff;
uniform float uAgl,uE,uEmax,uFall,uCurt,uMist,uSnow,uAlpha,uSeed;uniform int uN;
float h21(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float vn(vec2 p){vec2 i=mod(floor(p),64.),f=fract(p);f=f*f*(3.-2.*f);vec2 j=mod(i+1.,64.);
  return mix(mix(h21(i),h21(vec2(j.x,i.y)),f.x),mix(h21(vec2(i.x,j.y)),h21(j),f.x),f.y);}
void main(){
  vec3 rd=normalize(uB*vec3(vN*uTan,1.));
  float tg=rd.y<-1e-4?uAgl/-rd.y:1e5;
  // Around the line the rain falls along: every streak runs toward the same vanishing point, as in life.
  vec3 ax=uF[2];float ca=dot(rd,ax),si=sqrt(max(1.-ca*ca,1e-5));
  float phi=atan(dot(rd,uF[0]),dot(rd,uF[1]))/6.2831853+.5;
  float clean=smoothstep(.12,.4,si);
  vec2 lean=ax.xz/min(ax.y,-.35);
  float T=1.,a=0.,b=13.,cols=420.,len=3.;vec3 C=vec3(0.);
  for(int k=0;k<uN;k++){
    float e1=min(b,tg);if(e1<=a||T<.004)break;
    float m=mix(a,e1,.55);vec3 q=rd*m;
    // Rain leans, so a curtain does too.
    vec2 w=q.xz-lean*q.y;
    float n=.62*vn((w+uOff)/(k<3?64.:128.))+.38*vn((w+uOff)/(k<3?16.:32.)+17.);
    float cu=smoothstep(.22,.8,n);
    float e=clamp(uE+dot(uG,q.xz),0.,uEmax)*mix(1.,.2+1.75*cu,uCurt);
    // Fine falling texture: many streaks deep, too far off to be single drops.
    float u=phi*cols,al=(m*ca/si-uFall)/len,cx=floor(u);
    al+=h21(vec2(cx,float(k)))*16.;
    float r=h21(vec2(cx+float(k)*37.,mod(floor(al),64.))),f=fract(al),g=fract(u)-.5;
    float st=r*smoothstep(.5,.12,abs(g))*smoothstep(0.,.25,f)*smoothstep(1.,.45,f);
    // The nearest shell is where the single drops are: only a hint of streaks there.
    st=(st-.2)*clean*(1.-.55*uSnow)*(k==0?.45:1.);
    float s=1.-exp(-e*(e1-a)*(1.+1.5*st));
    C+=T*s*uLum*(.86+.22*cu+.3*st);T*=1.-s;
    a=b;b*=2.35;cols=floor(cols*1.3);len*=(k<3?2.:1.);
  }
  // Spray torn off the ground by drops, stones and wind.
  if(uMist>.001&&tg<600.){
    vec2 w=rd.xz*tg+uOff;
    float n=vn(w/8.)*.6+vn(w/2.+9.)*.4;
    // Far off the wisps run together.
    n=mix(.12+.88*smoothstep(.2,.85,n),.5,smoothstep(8.,45.,tg));
    float s=1.-exp(-uMist*n*min(1.1/max(-rd.y,.01),30.)*smoothstep(1.,7.,tg));
    C+=T*s*uLum*1.04;T*=1.-s;
  }
  float al=1.-T;if(al<.002)discard;
  // A little grain, so the smooth grey shows no bands.
  o=vec4(C/al+(h21(gl_FragCoord.xy+uSeed)-.5)/200.,al*uAlpha);
}`;

export interface VeilFrame {
  dt: number;
  moveX: number;
  moveZ: number;
  agl: number;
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
  /** 0..1 spray over the ground. */
  mist: number;
  opacity: number;
  lum: [number, number, number];
}

export class RainVeil {
  private readonly scene = new THREE.Scene();
  private readonly geo = new THREE.PlaneGeometry(2, 2);
  private readonly mat: THREE.ShaderMaterial;
  private state: "idle" | "building" | "ready" = "idle";
  private offX = 0;
  private offZ = 0;
  private fall = 0;
  private readonly ax = new THREE.Vector3(0, -1, 0);
  private readonly ex = new THREE.Vector3();
  private readonly ey = new THREE.Vector3();
  /** Opacity eased in after the shader is built, so it never pops on. */
  private shown = 0;

  constructor() {
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        uB: { value: new THREE.Matrix3() },
        uF: { value: new THREE.Matrix3() },
        uLum: { value: new THREE.Vector3() },
        uTan: { value: new THREE.Vector2(1, 1) },
        uG: { value: new THREE.Vector2() },
        uOff: { value: new THREE.Vector2() },
        uAgl: { value: 2 },
        uE: { value: 0 },
        uEmax: { value: 0 },
        uFall: { value: 0 },
        uCurt: { value: 0 },
        uMist: { value: 0 },
        uSnow: { value: 0 },
        uAlpha: { value: 1 },
        uSeed: { value: 0 },
        uN: { value: 6 },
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
    // Keeps drifting while unseen, so the pattern has no jump when it comes back.
    const wrap = (v: number, n: number) => ((v % n) + n) % n;
    if (Math.hypot(f.moveX, f.moveZ) < 5000) {
      this.offX = wrap(this.offX + f.moveX - f.windX * f.dt, WRAP);
      this.offZ = wrap(this.offZ + f.moveZ - f.windZ * f.dt, WRAP);
    }
    const drop = 9 - 7.4 * f.snow;
    this.fall = wrap(this.fall + Math.hypot(wsp, drop) * f.dt, FALL_WRAP);
    if (f.opacity < 0.01 || f.extMax < 4e-5) {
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
    const { ax, ex, ey } = this;
    ax.set(f.windX, -drop, f.windZ).normalize();
    // Any two directions square to the fall line; +z is never parallel to something falling.
    ex.set(0, 0, 1).cross(ax).normalize();
    ey.copy(ax).cross(ex);
    (u.uF.value as THREE.Matrix3).set(ex.x, ey.x, ax.x, ex.y, ey.y, ax.y, ex.z, ey.z, ax.z);
    (u.uLum.value as THREE.Vector3).set(f.lum[0], f.lum[1], f.lum[2]);
    (u.uTan.value as THREE.Vector2).set(f.tanHalfFov * f.aspect, f.tanHalfFov);
    (u.uG.value as THREE.Vector2).set(f.gradX, f.gradZ);
    (u.uOff.value as THREE.Vector2).set(this.offX, this.offZ);
    u.uAgl.value = Math.max(0.3, f.agl);
    u.uE.value = f.ext;
    u.uEmax.value = f.extMax;
    u.uFall.value = this.fall;
    // Gusts gather the rain into sheets; in still air it falls evenly.
    // In a white-out there is no gap left between the sheets.
    u.uCurt.value = (0.45 + 0.5 * ss(3, 16, wsp)) * (1 - 0.62 * ss(0.008, 0.035, f.ext));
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

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
