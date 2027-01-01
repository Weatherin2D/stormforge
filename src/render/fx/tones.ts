/**
 * The colours of the picture as the rain, hail and snow in front of it see them.
 *
 * A raindrop has no colour of its own: it is a tiny lens and shows the sky and land around it, upside down.
 * Ice takes the colour of the light that falls on it. So the finished picture is shrunk to a few dozen
 * patches, plus one colour for all the sky in view and one for all the land, and everything that falls is lit
 * with those: grey-green under a hail core, gold against a low sun, blue-black under a shelf cloud.
 */
import * as THREE from "three";

const W = 32;
const H = 18;

export interface Tones {
  [name: string]: THREE.IUniform;
  /** The picture in 32 x 18 patches, bottom row first. */
  uTone: { value: THREE.Texture };
  /** Texel 0: the land in view, texel 1: the sky. Alpha: how much of the picture it is, 0 = none to be seen. */
  uAll: { value: THREE.Texture };
  /** Plain daylight or moonlight with lightning in it, as display colour. */
  uLum: { value: THREE.Vector3 };
  /** The light inside thick rain, hail or snow, how much of the view it has taken over close by, 0..1, and the share of hail in it. */
  uVeil: { value: THREE.Vector3 };
  uMurk: { value: number };
  uIce: { value: number };
  /** Sunlight that gets through to the viewer, and where it comes from. */
  uSunL: { value: THREE.Vector3 };
  uSunD: { value: THREE.Vector3 };
  /** What all light in the shade is tinted with at sunrise and sunset, and how far: 1 then, 0 by day and by night. */
  uDusk: { value: THREE.Vector4 };
}

/** For vertex and fragment shaders alike. Colours are as displayed, 0..1. */
export const TONES_GLSL = /* glsl */ `
uniform sampler2D uTone,uAll;uniform vec3 uLum,uVeil,uSunL,uSunD;uniform float uMurk,uIce;uniform vec4 uDusk;
float lumOf(vec3 c){return dot(c,vec3(.299,.587,.114));}
/** Only the hue of a colour. Next to black there is none to speak of. */
vec3 hueOf(vec3 c){float l=lumOf(c);return mix(vec3(1.),c/max(l,.02),smoothstep(.015,.09,l));}
/** Bright light evens out instead of burning out to flat white. */
vec3 soften(vec3 c){return c/(1.+.8*max(lumOf(c)-.68,0.));}
/**
 * The hue that light of colour c gives to rain. In thick rain it bounces about between the drops until the blue of sky
 * and cloud has evened out to grey. The gold of a low sun is stronger than that and stays where it is bright; dim, it
 * would be brown. At sunrise and sunset it evens out to rose, not grey. blue: how much of the blue is left.
 */
vec3 duskTint(){return mix(vec3(1.),uDusk.rgb,uDusk.a);}
vec3 rainHue(vec3 c,float blue){
  vec3 h=hueOf(c);
  return mix(duskTint(),h,mix(.1+.75*smoothstep(.36-.2*uDusk.a,.62-.2*uDusk.a,lumOf(c)),blue*(1.-.6*uDusk.a),smoothstep(-.12,.12,h.b-h.r)));
}
/** The light inside the rain, hail or snow, where the picture is coloured c. */
vec3 murkLight(vec3 c){
  // With ice in the rain it is a dull grey-green instead of blue.
  float l=lumOf(uVeil);vec3 own=mix(uVeil/max(l,1e-4),vec3(.955,1.025,.96),uIce*(1.-.5*uDusk.a))*duskTint();
  return l*mix(own,rainHue(c,.25),(.8-.5*uIce)*smoothstep(.015,.09,lumOf(c)));
}
/** The picture near q (0..1 across and up), without the rain in front of it. */
vec3 toneRaw(vec2 q){return textureLod(uTone,clamp(q,vec2(.02,.03),vec2(.98,.97)),0.).rgb;}
/** What a surroundings colour does as light: its own hue and strength, over the plain light of the hour. */
vec3 asLight(vec3 c){return rainHue(c,.35)*(lumOf(uLum)*.55+lumOf(c)*.62);}
vec3 skyRaw(){vec4 a=texelFetch(uAll,ivec2(0,1),0);return mix(uLum*.9,a.rgb,smoothstep(0.,.12,a.a));}
vec3 landRaw(){vec4 a=texelFetch(uAll,ivec2(0,0),0);return mix(uLum*.45,a.rgb,smoothstep(0.,.12,a.a));}
/** The same as something in the thick of it sees them: in a white-out there is only the white. */
vec3 skyTone(){vec3 c=skyRaw();return mix(c,soften(murkLight(c)),uMurk);}
vec3 landTone(){vec3 c=landRaw();return mix(c,soften(murkLight(c))*.8,uMurk*.8);}
vec3 toneAt(vec2 q){vec3 c=toneRaw(q);return mix(c,soften(murkLight(mix(skyRaw(),c,.5))),uMurk);}
/**
 * Sunlight scattered on toward the viewer by water seen in direction d: strongest against the sun, where it keeps the
 * sun's colour. The little that comes from elsewhere has bounced about and lost it, or evening rain would look brown.
 */
vec3 sunThrough(vec3 d){
  float c=max(dot(d,uSunD),0.),k=c*c*c;
  return mix(lumOf(uSunL)*duskTint(),uSunL,.1+.9*k)*(.1+.35*k+1.1*pow(c,24.));
}
`;

const VS = /* glsl */ `void main(){gl_Position=vec4(position.xy,0.,1.);}`;

const SHRINK = /* glsl */ `
precision highp float;uniform sampler2D uSrc;out vec4 o;
void main(){
  vec3 s=vec3(0.);
  for(int j=0;j<6;j++)for(int i=0;i<6;i++)s+=min(texture(uSrc,(gl_FragCoord.xy+(vec2(i,j)-2.5)/5.)/vec2(${W}.,${H}.)).rgb,1.3);
  o=vec4(max(s/36.,0.),1.);
}`;

/** Sums the patches above and below the horizon, which runs through the picture along uHz (a, b, c: a*x + b*y + c > 0 is sky). */
const SUM = /* glsl */ `
precision highp float;uniform sampler2D uSrc;uniform vec3 uHz;out vec4 o;
void main(){
  float sky=step(1.,gl_FragCoord.y);vec4 s=vec4(0.);
  for(int j=0;j<${H};j++)for(int i=0;i<${W / 2};i++){
    ivec2 p=ivec2(i*2+(j&1),j);vec2 q=(vec2(p)+.5)/vec2(${W}.,${H}.)*2.-1.;
    float up=smoothstep(-.03,.03,uHz.x*q.x+uHz.y*q.y+uHz.z),w=mix(1.-up,up,sky);
    s+=vec4(texelFetch(uSrc,p,0).rgb*w,w);
  }
  o=vec4(s.rgb/max(s.a,.01),s.a/${(H * W) / 2}.);
}`;

export class SceneTones {
  readonly uniforms: Tones;
  private readonly tone = SceneTones.target(W, H);
  private readonly all = SceneTones.target(1, 2);
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly shrink: THREE.ShaderMaterial;
  private readonly sum: THREE.ShaderMaterial;

  private static target(w: number, h: number): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
  }

  constructor() {
    const mat = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>) =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: VS, fragmentShader, uniforms, depthTest: false, depthWrite: false,
      });
    this.shrink = mat(SHRINK, { uSrc: { value: null } });
    this.sum = mat(SUM, { uSrc: { value: this.tone.texture }, uHz: { value: new THREE.Vector3(0, 1, 0) } });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.mesh = new THREE.Mesh(geo, this.shrink);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.uniforms = {
      uTone: { value: this.tone.texture },
      uAll: { value: this.all.texture },
      uLum: { value: new THREE.Vector3(0.3, 0.3, 0.3) },
      uVeil: { value: new THREE.Vector3(0.3, 0.3, 0.3) },
      uMurk: { value: 0 },
      uIce: { value: 0 },
      uSunL: { value: new THREE.Vector3() },
      uSunD: { value: new THREE.Vector3(0, 1, 0) },
      uDusk: { value: new THREE.Vector4(1, 1, 1, 0) },
    };
  }

  /** Starts building the shaders without waiting for them. */
  compile(renderer: THREE.WebGLRenderer): THREE.Material[] {
    return [this.shrink, this.sum].flatMap((m) => {
      this.mesh.material = m;
      return [...renderer.compile(this.scene, this.cam)];
    });
  }

  /** Reads the colours of a finished picture. right, up, fwd: the camera; tanX, tanY: half its view. */
  read(
    renderer: THREE.WebGLRenderer,
    picture: THREE.Texture,
    right: THREE.Vector3,
    up: THREE.Vector3,
    fwd: THREE.Vector3,
    tanX: number,
    tanY: number,
  ): void {
    const before = renderer.getRenderTarget();
    this.shrink.uniforms.uSrc.value = picture;
    this.mesh.material = this.shrink;
    renderer.setRenderTarget(this.tone);
    renderer.render(this.scene, this.cam);
    this.sum.uniforms.uHz.value.set(right.y * tanX, up.y * tanY, fwd.y);
    this.mesh.material = this.sum;
    renderer.setRenderTarget(this.all);
    renderer.render(this.scene, this.cam);
    renderer.setRenderTarget(before);
  }

  dispose(): void {
    this.tone.dispose();
    this.all.dispose();
    this.shrink.dispose();
    this.sum.dispose();
    this.mesh.geometry.dispose();
  }
}
