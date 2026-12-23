// How the background can look; Settings has the choice. A look is
//   shader   GLSL with its own uniforms and vec3 look(vec2 xy): a pixel of the shape, y upwards, to its colour. From swellEffect.js it has uRes (the
//            shape's size), uCard (0 the pill, 1 the card), uCell (a dither cell's size) and one[5], two[5]: the cover's two hues, dark to light
//   sizes    how many numbers one of each of its uniforms is
//   still    a moment of it that stands still: every number moving it, by uniform. A prepared song has these as tracks, in the same names
//   Live     what makes them from what's heard while a song that isn't prepared plays, see lib/live.js
import {STILL} from '../lib/field.js';
import {LiveField} from '../lib/live.js';
import {cells} from './cells.js';

// The height of a field of soft hills. It hangs on the shape's width, so it grows with it, and the pill shows a strip from its middle.
// Slopes are worked out rather than taken with dFdx, which not every GLES context has.
const HILLS = `
uniform vec3 bump[10], shape[10], base;
uniform vec4 wave, lead;
uniform float zoom, there, level[16], swing[16];
// Three numbers are a height and its slope. The higher of two, with the corner between them rounded over k.
vec3 smoothMax(vec3 a, vec3 b, vec3 k){
  vec3 top=a.x>b.x?a:b, under=a.x>b.x?b:a;
  float x=max(k.x-top.x+under.x,0.0)/k.x;
  return top+vec3(0.25*x*x*k.x,0.5*x*(under.yz-top.yz)+0.5*x*(1.0-0.5*x)*k.yz);
}
// x: the height, in bands. y: over 0.5 where the lead's colour is. slope: how both change from one pixel to the next, across and up.
vec2 field(vec2 xy, out vec4 slope){
  vec2 k=vec2(1.0,mix(0.6,1.0,uCard))*zoom/uRes.x, eye=vec2(0.54,0.565);
  vec2 p=eye+(xy-0.5*uRes)*k-vec2(0.04,-0.06)*zoom;
  float a=5.2*p.y+wave.x, b=9.0*p.x+3.0*p.y+wave.y, c=4.6*p.x+wave.z, d=8.0*p.y-4.0*p.x+wave.w;
  vec2 q=p+vec2(0.075*sin(a)+0.03*sin(b),0.075*sin(c)+0.03*sin(d));   // the slope and the hills are bent
  vec2 qx=vec2(1.0+0.27*cos(b),0.345*cos(c)-0.12*cos(d))*k.x, qy=vec2(0.39*cos(a)+0.09*cos(b),1.0+0.24*cos(d))*k.y;
  float u=4.0*q.x+3.0*q.y+wave.y, v=4.0*q.y-2.0*q.x+wave.z;
  float h=base.z+dot(base.xy,q-vec2(0.5,0.625))+0.45*sin(u)*sin(v);
  vec2 dh=base.xy+0.45*(cos(u)*sin(v)*vec2(4.0,3.0)+sin(u)*cos(v)*vec2(-2.0,4.0)), z=q;
  vec3 dz=vec3(1.0,0.0,1.0);   // of z across, of either along the other, up
  for(int i=0;i<10;i++){
    vec2 r=q-bump[i].xy, s=vec2(shape[i].x*r.x+shape[i].y*r.y,shape[i].y*r.x+shape[i].z*r.y);
    float hill=bump[i].z*exp(-dot(r,s));
    h+=hill; dh-=2.0*hill*s;
    float shove=0.28*bump[i].z*exp(-7.0*dot(r,r));   // what a rising hill does to the lead's around it
    z-=shove*r; dz-=shove*(vec3(1.0,0.0,1.0)-14.0*vec3(r.x*r.x,r.x*r.y,r.y*r.y));
  }
  // The lead's hill: m is how far this is from the line between its head and its tail, in its own width, which is less the longer it is. r is its
  // height, 0 at its edge. What's further out is what the lead was a moment ago.
  float tall=mix(0.3,1.0,uCard);
  vec2 head=vec2(lead.x,mix(0.6,lead.y,tall)), e=vec2(lead.z,mix(0.6,lead.w,tall))-head, o=z-head;
  o-=e*clamp(dot(o,e)/(dot(e,e)+1e-4),0.0,1.0);
  float wide=0.25/(1.0+0.9*length(e)), far=max(length(o),1e-5), m=far/wide;
  vec2 dm=vec2(dz.x*o.x+dz.y*o.y,dz.y*o.x+dz.z*o.y)/(far*wide);
  float ago=min(3.5*m*m/(0.6+m),14.9), before=min(1.0+2.0*m,14.9);
  int i=int(ago), j=int(before);
  float was=mix(level[i],level[i+1],ago-float(i)), swung=mix(swing[j],swing[j+1],before-float(j)), fall=1.1*exp(-0.12*m*m);
  float r=mix(-2.0,0.12+1.15*was,there)-m*m;
  vec2 dr=(there*1.15*(level[i+1]-level[i])*3.5*m*(m+1.2)/((0.6+m)*(0.6+m))-2.0*m)*dm;
  h+=fall*swung; dh+=fall*(2.0*(swing[j+1]-swing[j])-0.24*m*swung)*dm;
  // Around it the ground is kept between two slopes that meet at its edge, on the line at 3: it never hides the lead, and the second colour begins on a contour.
  float t=clamp(-r/0.6,0.0,1.0);
  vec3 bend=vec3(0.02+0.9*t*t*(3.0-2.0*t),-9.0*t*(1.0-t)*dr), most=vec3(2.96+2.4*max(-r-0.4,0.0),r<-0.4?-2.4*dr:vec2(0.0));
  vec3 g=r>0.0?vec3(3.0+RISE*r,RISE*dr):smoothMax(-smoothMax(-vec3(h,dh),-most,bend),vec3(3.0+1.25*r,1.25*dr),bend);
  slope=vec4(dot(g.yz,qx),dot(g.yz,qy),FILL*dot(dr,qx),FILL*dot(dr,qy));
  return vec2(clamp(g.x,0.02,4.98),clamp(0.5+FILL*r,0.0,1.0));
}
vec3 ink(vec2 h, vec4 slope);
vec3 look(vec2 xy){ vec4 slope; vec2 h=field(xy, slope); return ink(h, slope); }
`;
// rise: how many bands the lead's hill has per step of its height. fill: how fast the second colour comes in at its edge.
const hills = (ink, rise = 0.95, fill = 0.6) => ({
    shader: `#define RISE ${rise}\n#define FILL ${fill}\n${HILLS}${ink}`,
    sizes: {bump: 3, shape: 3, base: 3, wave: 4, zoom: 1, lead: 4, there: 1, level: 1, swing: 1}, still: STILL, Live: LiveField,
});

const HASH = `
float hash(vec2 p){ vec3 q=fract(p.xyx*0.1031); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
`;

export const LOOKS = {
    // Flat bands with sharp edges.
    contours: hills(`
vec3 ink(vec2 h, vec4 slope){
  float w=max(length(slope.xy),1e-5)*0.7, f=0.7*(abs(slope.z)+abs(slope.w))+1e-5, y=smoothstep(0.5-f,0.5+f,h.y);
  vec3 c=mix(one[0],two[0],y);
  for(int i=1;i<5;i++) c=mix(c,mix(one[i],two[i],y),smoothstep(-w,w,h.x-float(i)));
  return c;
}
`),
    // The bands dithered into each other. Blue noise, the same number for a cell of the screen every frame: a random one less most of what's around it,
    // then spread evenly over 0 to 1.
    dithered: hills(`${HASH}
float noise(vec2 cell){
  float v=hash(cell)-0.0149;
  for(int i=-1;i<2;i++) for(int j=-1;j<2;j++) v-=0.97*hash(cell+vec2(float(i),float(j)))*(i==0?0.49:0.255)*(j==0?0.49:0.255);
  v=clamp(v,-0.5,0.5);
  float v2=v*v;
  return 0.5+v*(1.3176-v2*(0.1272+v2*4.5866));
}
vec3 ink(vec2 h, vec4 slope){
  float n=noise(floor(gl_FragCoord.xy/uCell)), y=step(n,h.y), x=h.x-0.5+n;
  vec3 c=mix(one[0],two[0],y);
  for(int i=1;i<5;i++) c=mix(c,mix(one[i],two[i],y),step(float(i),x));
  return c;
}
`, 0.75, 0.85),
    // The height as it is, mixed as light is, with a little noise against banding. A smooth curve runs past the five colours without stopping at any:
    // blending from each to the next would leave a flat step around every one.
    smooth: hills(`${HASH}
vec3 lin(vec3 c){ return pow(c,vec3(2.2)); }
vec3 ink(vec2 h, vec4 slope){
  float y=smoothstep(0.0,1.0,h.y), sum=0.0;
  vec3 c=vec3(0.0);
  for(int i=0;i<5;i++){
    float d=abs(h.x-0.5-float(i)), e=max(2.0-d,0.0), w=d<1.0?2.0/3.0-d*d+0.5*d*d*d:e*e*e/6.0;
    c+=w*mix(lin(one[i]),lin(two[i]),y); sum+=w;
  }
  return pow(c/sum,vec3(1.0/2.2))+(hash(floor(gl_FragCoord.xy))-0.5)/255.0;
}
`),
    cells,
};
