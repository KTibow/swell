// The look with straight edges: twelve flat cells, some of which claps and loud beats cut up. What the numbers are is in lib/cells.js.
import {cellUniforms, STILL_CELLS} from '../lib/cells.js';
import {CellsLive} from '../lib/cellsLive.js';

// A point belongs to the cell whose place is nearest, after its size is taken off the squared distance. So every edge is straight, and stays
// parallel to itself when a size changes. The window hangs on the shape's width, and the pill shows a strip from its middle.
const shader = `
uniform vec2 cell_at[12], cell_tone[12];
uniform float cell_size[12], cell_cut[5], zoom;
uniform vec3 cell_slit[20];
vec3 look(vec2 xy){
  vec2 k=vec2(1.0,mix(0.6,1.0,uCard))*zoom/uRes.x, p=vec2(0.54,0.565)+(xy-0.5*uRes)*k-vec2(0.04,-0.06)*zoom;
  float w=mix(0.8,1.0,uCard)*uRes.x/zoom, m=1e9, e=1e9;     // pixels in one unit
  int a=0, b=0;
  vec2 at=vec2(0.0), A=vec2(0.0), B=vec2(0.0);
  for(int i=0;i<12;i++){
    vec2 q=p-cell_at[i];
    float f=dot(q,q)-cell_size[i];
    if(f<m){ m=f; a=i; at=cell_at[i]; A=cell_tone[i]; }
  }
  // the nearest edge, and what's beyond it
  for(int i=0;i<12;i++) if(i!=a){
    vec2 q=p-cell_at[i];
    float d=0.5*(dot(q,q)-cell_size[i]-m)/max(distance(cell_at[i],at),1e-4);
    if(d<e){ e=d; b=i; B=cell_tone[i]; }
  }
  // Cuts come in from a cell's edges. A piece is darker than a light cell and lighter than a dark one, and the last is the bright one.
  for(int i=0;i<5;i++) if((i==a || i==b) && cell_cut[i]>0.004){
    vec2 c=i==a?A:B;
    float up=1.0-2.0*smoothstep(1.4,2.2,c.x), rest=c.x;
    for(int j=0;j<4;j++){
      vec3 s=cell_slit[i*4+j];
      float d=(dot(p,s.xy)-s.z+cell_cut[i])/length(s.xy);
      c.x=mix(c.x, j==0?rest+0.7*up:j==1?rest+1.4*up:j==2?rest-0.5*up:1.6+2.4*cell_cut[i], clamp(0.5+d*w,0.0,1.0));
    }
    if(i==a) A=c; else B=c;
  }
  vec2 t=mix(A,B,clamp(0.5-e*w,0.0,0.5));
  vec3 c=mix(one[0],two[0],t.y);
  for(int i=1;i<5;i++) c=mix(c,mix(one[i],two[i],t.y),clamp(t.x-float(i-1),0.0,1.0));
  return c;
}
`;

export const cells = {
    shader, sizes: {cell_at: 2, cell_tone: 2, cell_size: 1, cell_cut: 1, cell_slit: 3, zoom: 1}, still: STILL_CELLS, Live: CellsLive, uniforms: cellUniforms,
};
