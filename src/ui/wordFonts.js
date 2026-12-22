// Layouts for text drawn with cairo while its fonts move through their axes: the card's live words and the collapsed
// pill's line. Clutter keeps every font it has ever drawn glyphs of, with those glyphs, for good, and text moving
// through its axes is a new font every frame, so a few minutes of a song would pile up hundreds of megabytes
// (measured). Pango's font map keeps every font it has made too, so these layouts are set on a font map of their own,
// let go once it holds a few hundred fonts (about 30 KB each, measured); layouts already made keep theirs alive for as
// long as something draws them.
//
// Glyphs sit where they fall rather than on device pixels, so text's width changes as smoothly as its font does, and
// cairo draws them at fractions of a pixel. (Clutter.Text can't: it puts every glyph on a whole pixel when it draws.)
import Cairo from 'cairo';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import {addFlexTo} from './fonts.js';

const MAX_FONTS = 400;

export class WordFonts {
    // ref: returns a Pango context to copy the resolution from (Clutter's, set up like every label's).
    constructor(ref) {
        this.ref = ref;
        this.ctx = null;
        this.fonts = new Set();
    }

    layout(markup) {
        if (!this.ctx) {
            const ctx = this.ref(), map = PangoCairo.FontMap.new();
            map.set_resolution(ctx.get_font_map().get_resolution?.() ?? PangoCairo.context_get_resolution(ctx));
            addFlexTo(map);
            const wc = map.create_context();
            PangoCairo.context_set_resolution(wc, PangoCairo.context_get_resolution(ctx));
            wc.set_round_glyph_positions(false);
            this.ctx = wc;
            this.fonts = new Set();
        }
        for (const m of markup.matchAll(/font_desc="([^"]+)"/g))
            this.fonts.add(m[1]);
        const lay = Pango.Layout.new(this.ctx);
        lay.set_markup(markup, -1);
        return lay;
    }

    // At a point where nothing new is being drawn with the old fonts (a line change): lets the map go if it's big.
    trim() {
        if (this.fonts.size > MAX_FONTS)
            this.ctx = null;
    }

    // Starts a new map (a changed text scale).
    reset() {
        this.ctx = null;
    }
}

// Sets a layout at the screen's scale rs, as Clutter.Text does its own, so it's measured in device pixels: divide its
// sizes by rs.
export function atDeviceScale(layout, rs) {
    if (rs !== 1) {
        const attrs = layout.get_attributes() ?? new Pango.AttrList();
        attrs.insert(Pango.attr_scale_new(rs));
        layout.set_attributes(attrs);
        if (layout.get_width() > 0)
            layout.set_width(Math.round(layout.get_width() * rs));
    }
    return rs;
}

// Emoji and other colour glyphs, which a greyscale mask would turn into white silhouettes.
const COLOUR = /\p{Extended_Pictographic}/u;

// Paints white text into an St.DrawingArea's cairo context cr: paint(c) draws it on c, in the area's logical units.
// Through a greyscale mask: these fonts don't get Clutter's font settings (GJS can't hand cairo font options over), so
// where fontconfig asks for subpixel antialiasing (Ubuntu does) cairo would draw coloured fringes, which show once the
// drawing is composited, faded and scaled. A line with colour glyphs is drawn directly instead.
export function paintWhite(area, cr, text, paint) {
    cr.setSourceRGBA(1, 1, 1, 1);
    if (COLOUR.test(text)) {
        paint(cr);
        return;
    }
    const r = area.get_resource_scale(), rs = (Array.isArray(r) ? r[1] : r) || 1;
    const w = Math.ceil(area.width * rs), h = Math.ceil(area.height * rs);
    if (w < 1 || h < 1)
        return;
    const mask = new Cairo.ImageSurface(Cairo.Format.A8, w, h), mc = new Cairo.Context(mask);
    mc.scale(rs, rs);
    paint(mc);
    mc.$dispose();
    cr.save();
    cr.scale(1 / rs, 1 / rs);
    cr.maskSurface(mask, 0, 0);
    cr.restore();
    mask.finish();
}
