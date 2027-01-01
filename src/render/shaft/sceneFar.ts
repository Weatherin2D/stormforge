/** What stands in front: lets things drawn over the finished picture hide behind hills and buildings. */
import * as THREE from "three";

/** How far away the land, a hill or a building is in each pixel of the picture behind the clouds. */
export interface SceneFar {
  [name: string]: THREE.IUniform;
  /** Its alpha is that distance in storm units: 3e4 is sky, below 0 is moving water. */
  uFar: { value: THREE.Texture | null };
  /** x: metres in a storm unit (0: nothing known); y, z: this frame's shift of its rays, pixels. */
  uFarK: { value: THREE.Vector3 };
}

export function sceneFar(): SceneFar {
  return { uFar: { value: null }, uFarK: { value: new THREE.Vector3() } };
}

export const SCENE_FAR_GLSL = /* glsl */ `
uniform highp sampler2D uFar;uniform highp vec3 uFarK;
/** The four pixels round a place in the picture (0..1): how far each of them sees, m, and how they are weighted. */
vec4 farRound(vec2 at,out vec4 share){
  ivec2 m=textureSize(uFar,0)-1;vec2 q=at*vec2(m+1)-uFarK.yz-.5,f=fract(q);ivec2 i=ivec2(floor(q)),O=ivec2(0);
  share=vec4((1.-f.x)*(1.-f.y),f.x*(1.-f.y),(1.-f.x)*f.y,f.x*f.y);
  return abs(vec4(texelFetch(uFar,clamp(i,O,m),0).a,texelFetch(uFar,clamp(i+ivec2(1,0),O,m),0).a,
    texelFetch(uFar,clamp(i+ivec2(0,1),O,m),0).a,texelFetch(uFar,clamp(i+1,O,m),0).a))*uFarK.x;
}
/** Share of a point d metres away that nothing stands in front of; slack: how far behind, m, still counts as in front. */
float unhidden(vec2 at,float d,float slack){
  if(uFarK.x<=0.)return 1.;
  vec4 w,far=farRound(at,w);
  return dot(w,1.-smoothstep(vec4(slack),vec4(slack*2.),d-far));
}
`;
