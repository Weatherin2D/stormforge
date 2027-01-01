/** Where trees and grass, and hills and buildings, stand in the picture, so that what falls can pass behind them. */
import * as THREE from "three";
import { SCENE_FAR_GLSL, type SceneFar } from "../shaft/sceneFar";

export interface PlantMask extends SceneFar {
  /** Colour of the plants (its alpha is the share of the pixel they fill) and their depth. */
  uPl: { value: THREE.Texture | null };
  uPd: { value: THREE.Texture | null };
  /** x, y: nearest and farthest depth, m; z: 1 when plants were drawn in this frame. */
  uPz: { value: THREE.Vector3 };
}

export function plantMask(far: SceneFar): PlantMask {
  return { ...far, uPl: { value: null }, uPd: { value: null }, uPz: { value: new THREE.Vector3(0.1, 1000, 0) } };
}

export const PLANT_MASK_GLSL = /* glsl */ `${SCENE_FAR_GLSL}
uniform highp sampler2D uPl,uPd;uniform vec3 uPz;
/** Plants in this pixel: how far ahead (m, along the view axis) and the share they fill. */
vec2 plantHere(){
  if(uPz.z<.5)return vec2(1e5,0.);
  ivec2 p=ivec2(gl_FragCoord.xy);
  float a=texelFetch(uPl,p,0).a;if(a<.02)return vec2(1e5,0.);
  // The depth of a half-filled pixel can be that of the gap, so its neighbours are asked too.
  ivec2 m=textureSize(uPd,0)-1;
  float d=texelFetch(uPd,p,0).r;
  if(a<.98)d=min(d,min(min(texelFetch(uPd,min(p+ivec2(1,0),m),0).r,texelFetch(uPd,max(p-ivec2(1,0),ivec2(0)),0).r),
    min(texelFetch(uPd,min(p+ivec2(0,1),m),0).r,texelFetch(uPd,max(p-ivec2(0,1),ivec2(0)),0).r)));
  return vec2(uPz.x*uPz.y/(uPz.y-d*(uPz.y-uPz.x)),min(a,1.));
}
/** The same for haze: a pinhole between leaves counts as leaves, or it would sparkle with the haze far behind. */
vec2 foliageHere(){
  vec2 h=plantHere();
  if(uPz.z<.5||h.y>.9)return h;
  ivec2 p=ivec2(gl_FragCoord.xy),m=textureSize(uPd,0)-1;
  float c=0.,z=0.;
  for(int k=0;k<8;k++){
    float t=float(k)*.7853982+.4,r=(k&1)==0?2.5:6.;
    ivec2 q=clamp(p+ivec2(round(vec2(cos(t),sin(t))*r)),ivec2(0),m);
    float a=texelFetch(uPl,q,0).a,d=texelFetch(uPd,q,0).r;
    if(a>.5&&d<1.){c+=1.;z+=uPz.x*uPz.y/(uPz.y-d*(uPz.y-uPz.x));}
  }
  float f=smoothstep(.45,.9,c/8.);
  if(f<=h.y)return h;
  return vec2(h.y>.3?h.x:z/c,f);
}
`;
