// The background: one of the looks in looks.js, inside a rounded rectangle that can morph. What moves it is a song's own tracks (lib/tracks.js) or
// what's heard of it (lib/live.js); this only draws one moment of them. A Cogl snippet.
//
//  - texture coordinates + uRect instead of gl_FragCoord, because the actor can be bigger than the shape mid-morph
//  - analytic rounded-rect alpha, a hairline rim and a soft shadow for the card
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import {LOOKS} from './looks.js';

const DECLARATIONS = `
uniform vec4 uRect, uShape, uMap;
uniform vec3 uActor, one[5], two[5];
#define uRes uRect.zw
#define uCard uShape.x
#define uRadius uShape.y
#define uShadow uShape.z
#define uAA uShape.w
#define uCell uActor.z
float rrect(vec2 p, vec2 halfSize, float r){ vec2 q=abs(p)-halfSize+r; return length(max(q,0.0))+min(max(q.x,q.y),0.0)-r; }
`;

const CODE = `
  vec2 pxy=(cogl_tex_coord_in[0].xy*uMap.zw+uMap.xy)*uActor.xy-uRect.xy;
  float sd=rrect(pxy-uRes*0.5, uRes*0.5, uRadius);
  vec3 col=look(vec2(pxy.x, uRes.y-pxy.y));   // y points up
  // a hairline rim so the shape holds up on any wallpaper
  col=mix(col, min(col+vec3(0.09),vec3(1.0)), smoothstep(-1.5,-0.5,sd));
  float alpha=clamp(0.5-sd/uAA,0.0,1.0);
  // soft shadow outside the shape, premultiplied black under it
  float sh=uShadow*0.2*exp(-max(sd,0.0)/6.0)*(1.0-alpha)*step(0.0,sd+1.0);
  cogl_color_out=(vec4(col*alpha,alpha)+vec4(0.0,0.0,0.0,sh))*cogl_color_in.a;
`;

// Where the actor sits in the offscreen texture an effect draws from. Clutter pads that texture past the actor's paint
// box (by 3 px in all, 1-2 on each side, see _clutter_actor_box_enlarge_for_effects), so texture coordinates 0..1 span
// more than the actor. Returns [x, y, w, h] in units of the actor's size: actor coordinate = tex * [w, h] + [x, y],
// 0..1 across the actor. Reading 0..1 as the actor drew the pill 3 px too big and moved it when its frame changed.
function texMap(effect) {
    const a = effect.get_actor();
    const [aw, ah] = a?.get_size() ?? [0, 0];
    if (!(aw > 0 && ah > 0))
        return [0, 0, 1, 1];
    const [ok, b] = a.get_paint_box();
    const [sx, sy] = a.get_transformed_position();
    if (!ok || !Number.isFinite(sx))
        return [0, 0, 1, 1];
    const w = Math.round(b.x2 - b.x1), h = Math.round(b.y2 - b.y1);
    const x2 = Math.ceil(b.x2 + 0.75), y2 = Math.ceil(b.y2 + 0.75);
    const x1 = x2 - w - 3, y1 = y2 - h - 3;
    // Only when the actor isn't scaled: then stage units are the actor's own.
    if (Math.abs(b.x2 - b.x1 - aw) > 0.5 || Math.abs(b.y2 - b.y1 - ah) > 0.5)
        return [0, 0, 1, 1];
    return [(x1 - sx) / aw, (y1 - sy) / ah, (w + 3) / aw, (h + 3) / ah];
}

// How many numbers one of each uniform is; the rest of a longer array are the array's others.
const SIZES = {uRect: 4, uShape: 4, uMap: 4, uActor: 3, one: 3, two: 3};

// A class for each look: the shell keeps one shader per class. This one is never made itself, or they'd all inherit its shader.
const SwellEffect = GObject.registerClass(
class SwellEffect extends Shell.GLSLEffect {
    _init(params) {
        super._init(params);
        this._sizes = {...SIZES, ...LOOKS[this.look].sizes};
        this._loc = Object.fromEntries(Object.keys(this._sizes).map(name => [name, this.get_uniform_location(name)]));
        this.values = {};
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, DECLARATIONS + LOOKS[this.look].shader, CODE, false);
    }

    vfunc_paint_target(node, ctx) {
        this.set({uMap: texMap(this)});
        super.vfunc_paint_target(node, ctx);
    }

    // {uniform: its numbers, flat}. The ones this look doesn't have are left out.
    set(values) {
        for (const [name, numbers] of Object.entries(values)) {
            if (name in this._sizes)
                this.set_uniform_float(this._loc[name], this._sizes[name], numbers);
        }
        Object.assign(this.values, values);
    }
});

const effects = Object.fromEntries(Object.keys(LOOKS).map(look => [look, GObject.registerClass({GTypeName: `SwellLook_${look}`}, class extends SwellEffect {
    get look() {
        return look;
    }
})]));

export const makeEffect = look => new effects[look]();

// Fades an actor's edges to nothing, for lyric lists and the pill's text.
const FADE_DECL = `uniform vec4 uFade; // xStart, xEnd, yStart, yEnd, in 0..1 of the actor; 0 means off
uniform vec4 uMap;   // texMap()`;
const FADE_CODE = `
  vec2 c=cogl_tex_coord_in[0].xy*uMap.zw+uMap.xy;
  float f=1.0;
  if(uFade.x>0.0) f*=smoothstep(0.0,uFade.x,c.x);
  if(uFade.y>0.0) f*=smoothstep(0.0,uFade.y,1.0-c.x);
  if(uFade.z>0.0) f*=smoothstep(0.0,uFade.z,c.y);
  if(uFade.w>0.0) f*=smoothstep(0.0,uFade.w,1.0-c.y);
  cogl_color_out*=f;
`;

export const EdgeFadeEffect = GObject.registerClass(
class EdgeFadeEffect extends Shell.GLSLEffect {
    _init(params) {
        super._init(params);
        this._fadeLoc = this.get_uniform_location('uFade');
        this._mapLoc = this.get_uniform_location('uMap');
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, FADE_DECL, FADE_CODE, false);
    }

    vfunc_paint_target(node, ctx) {
        this.set_uniform_float(this._mapLoc, 4, texMap(this));
        super.vfunc_paint_target(node, ctx);
    }

    setFade(a, b, c, d) {
        this.set_uniform_float(this._fadeLoc, 4, [a, b, c, d]);
    }
});
