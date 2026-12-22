// The collapsed pill's line of text, drawn with cairo. Clutter.Text puts every glyph on a whole pixel when it draws, so
// a word easing through its weights moved itself and every word after it a pixel at a time, and text gliding to its
// centre or panning stepped. Here the layout's glyphs sit where they fall (wordFonts.js) and everything that moves
// moves inside the drawing: where the line starts (centring, panning) and a word's rise. The surface itself stays on
// whole device pixels, the size of the pill's text area.
//
// It's redrawn only when the markup or the line's position changes, so held still it costs nothing; while a word is
// sung or the line pans, about what relaying out a Clutter.Text cost before.
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import {atDeviceScale, paintWhite} from './wordFonts.js';

const SIZE = 13;   // px, as .swell-pill-label had it, for text without a font of its own (no Google Sans Flex)
const WEIGHT = 600;

export const PillLine = GObject.registerClass(
class PillLine extends St.DrawingArea {
    _init(fonts) {
        super._init({style_class: 'swell-pill-label'});
        this.fonts = fonts;
        this.lay = null;
        this.x0 = 0;
        this.textW = 0;
        this.base = 0;
        this.connect('repaint', () => this._draw());
        this.connect('notify::height', () => {
            this._placeBase();
            this.queue_repaint();
        });
        // Laid out for one monitor's scale: a line standing still would stay blurry on a sharper one.
        this.connect('resource-scale-changed', () => {
            if (this.markup && this.scale !== this.rs)
                this.setMarkup(this.markup, true);
        });
    }

    get scale() {
        const r = this.get_resource_scale();
        return (Array.isArray(r) ? r[1] : r) || 1;
    }

    _layout(markup, rs) {
        const lay = this.fonts.layout(markup);
        const desc = St.ThemeContext.get_for_stage(global.stage).get_font().copy();
        desc.set_absolute_size(SIZE * Pango.SCALE);
        desc.set_weight(WEIGHT);
        lay.set_font_description(desc);
        atDeviceScale(lay, rs);
        return lay;
    }

    measure(markup) {
        const rs = this.scale;
        return this._layout(markup, rs).get_extents()[1].width / Pango.SCALE / rs;
    }

    // fresh: different text, which sets where the baseline sits from its own height (without any word's rise; a
    // rise makes the line taller, so the baseline is kept from the line at rest, not centred again).
    setMarkup(markup, fresh) {
        const rs = this.scale;
        this.markup = markup;
        this.lay = this._layout(markup, rs);
        const ext = this.lay.get_extents()[1];
        this.textW = ext.width / Pango.SCALE / rs;
        if (fresh || rs !== this.rs) {
            this.rs = rs;
            const rest = markup.includes(' rise="') ? this._layout(markup.replace(/ rise="-?\d+"/g, ''), rs) : this.lay;
            this.restH = rest.get_extents()[1].height / Pango.SCALE;
            this.restBase = rest.get_baseline() / Pango.SCALE;
            this._placeBase();
        }
        this.queue_repaint();
    }

    // The baseline on a whole device pixel, where the line at rest centred in the area (to a whole logical pixel, as
    // the label it replaces was) has it.
    _placeBase() {
        if (this.restH === undefined)
            return;
        const top = Math.round((this.height - this.restH / this.rs) / 2);
        this.base = Math.round(top * this.rs + this.restBase) / this.rs;
    }

    // Where the line starts, in logical px, to the fraction.
    // To a quarter of a device pixel, the finest step cairo places glyphs at: finer moves would repaint the same.
    setX(x) {
        const rs = this.scale;
        x = Math.round(x * rs * 4) / (rs * 4);
        if (x === this.x0)
            return;
        this.x0 = x;
        this.queue_repaint();
    }

    _draw() {
        const cr = this.get_context();
        if (this.lay) {
            const rs = this.rs || 1, lay = this.lay;
            paintWhite(this, cr, lay.get_text(), c => {
                c.translate(this.x0, this.base - lay.get_baseline() / Pango.SCALE / rs);
                c.scale(1 / rs, 1 / rs);
                PangoCairo.show_layout(c, lay);
            });
        }
        cr.$dispose();
    }
});
