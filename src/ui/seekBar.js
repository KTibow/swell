// The card's seek bar. GNOME's Slider underneath (dragging, clicking to jump, arrows, scroll, the accessible slider
// role), drawn differently: a fat rounded bar with the times inside it, the elapsed time dark on the filled part and
// the remaining time light on the rest. The whole bottom band of the card is the target, about five times the height
// of a stock slider, so it's easy to hit with a finger or a flick of the pointer. The bar swells on a spring when the
// pointer comes near and a little more while it's held; hovering shows where a click would land.
// It sits in the card's bottom corners concentrically: its ends follow the corners' curve, inset by the same amount
// all round, at every thickness. The allocation is as wide as the held bar; thinner bars are inset by half the
// difference, so they grow outward from their centre line toward the card's edges.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {tween} from './motion.js';

const BAR = 24, HOVER = 32, HELD = 36;   // bar thickness at rest, hovered, held (logical px)
export const SEEK_HELD = HELD;
const SPRING = {w: 24, zeta: 0.52};
const FONT = 'Google Sans Flex, Cantarell, sans-serif 12px @wght=640,wdth=96,ROND=60,opsz=12';
const lerp = (a, b, t) => a + (b - a) * t;

export const SeekBar = GObject.registerClass(
class SeekBar extends Slider {
    _init() {
        super._init(0);
        this.add_style_class_name('swell-seek');
        this.reduced = false;
        this.k = 0;          // 0 rest, 1 hovered, HELD's share while held; on a spring between
        this.hoverX = -1;    // pointer x while hovering, logical px from the left
        this.times = ['', ''];
        this.tl = null;
        this.held = false;
        this.glide = {base: 0, at: 0, rate: 0, tl: null};
        this.connect('notify::hover', () => this._retarget());
        // A signal, not the vfunc: Slider only has a vfunc_motion_event to chain up to before GNOME 49.
        this.connect('motion-event', (a, event) => {
            const [x] = event.get_coords();
            const [ax] = this.get_transformed_position();
            this.hoverX = x - ax;
            this.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('drag-begin', () => {
            this.held = true;
            this.glide.rate = 0;
            this._retarget();
        });
        this.connect('drag-end', () => {
            this.held = false;
            this._retarget();
        });
        this.connect('destroy', () => {
            this.glide.tl?.stop();
            this.tl?.stop();
        });
        this.connect('key-focus-in', () => this.queue_repaint());
        this.connect('key-focus-out', () => this.queue_repaint());
    }

    setTimes(elapsed, remaining) {
        if (elapsed === this.times[0] && remaining === this.times[1])
            return;
        this.times = [elapsed, remaining];
        this.queue_repaint();
    }

    // The value arrives at the clock's tick rate (30 Hz). While playing, the fill carries on between ticks at the song's
    // rate, every frame, so it glides instead of stepping. frac: where the song is now, 0..1; rate: fraction of the bar
    // per second, 0 when still.
    follow(frac, rate) {
        const g = this.glide;
        g.base = frac;
        g.at = GLib.get_monotonic_time();
        g.rate = rate;
        if (g.tl || rate <= 0 || this.reduced || !this.mapped)
            return;
        g.tl = new Clutter.Timeline({actor: this, duration: 1000, repeat_count: -1});
        g.tl.connect('new-frame', () => {
            if (g.rate > 0 && !this.reduced && this.mapped) {
                this.queue_repaint();
                return;
            }
            g.tl.stop();
            g.tl = null;
        });
        g.tl.start();
    }

    get _shownFrac() {
        const g = this.glide, frac = this._maxValue ? this._value / this._maxValue : 0;
        if (!g.tl || g.rate <= 0 || this.held)
            return frac;
        return Math.min(1, g.base + g.rate * Math.min(0.1, (GLib.get_monotonic_time() - g.at) / 1e6));
    }

    vfunc_leave_event(event) {
        this.hoverX = -1;
        this.queue_repaint();
        return super.vfunc_leave_event(event);
    }

    _retarget() {
        const to = this.held ? (HELD - BAR) / (HOVER - BAR) : this.hover ? 1 : 0;
        this.tl?.stop();
        this.tl = null;
        if (this.reduced || !this.mapped) {
            this.k = to;
            this.queue_repaint();
            return;
        }
        const from = this.k;
        this.tl = tween(this, SPRING, p => {
            this.k = lerp(from, to, p);
            this.queue_repaint();
        }, () => {
            this.tl = null;
        });
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const node = this.get_theme_node();
        const u = node.get_length('-swell-unit') || 1;   // 1 logical px in this surface's units
        const [width, height] = this.get_surface_size();
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        // Slider maps the pointer over [r, width - r]; the stylesheet's r is the hovered bar's inset, so a click lands
        // where the fill would end. The fill runs over the bar's own length: none of it at 0, all of it at 1.
        const th = Math.max(2, lerp(BAR, HOVER, this.k)) * u;
        const inset = Math.max(0, HELD * u - th) / 2;
        const x0 = Math.min(inset, width - inset - th), x1 = width - inset;
        const y = (height - th) / 2;
        const frac = this._shownFrac;
        const [a0, a1] = rtl ? [width - x1, width - x0] : [x0, x1];   // the bar, measured from the start edge
        const pos = a0 + (a1 - a0) * frac;
        const pill = () => {
            const rad = th / 2;
            cr.newPath();
            cr.arc(x0 + rad, y + rad, rad, Math.PI / 2, 3 * Math.PI / 2);
            cr.arc(x1 - rad, y + rad, rad, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
        };
        // Filled from the start edge to the value: in a right-to-left layout that's the right.
        const span = (a, b) => (rtl ? [width - b, width - a] : [a, b]);

        cr.save();
        pill();
        cr.clip();
        cr.setSourceRGBA(1, 1, 1, 0.17);
        cr.paint();
        // Where a click would land, while hovering and not holding.
        if (this.hoverX >= 0 && !this.held) {
            const hx = rtl ? width - this.hoverX : this.hoverX;
            const [a, b] = span(Math.min(pos, hx), Math.max(pos, hx));
            cr.setSourceRGBA(1, 1, 1, 0.12 * Math.min(1, this.k));
            cr.rectangle(a, 0, b - a, height);
            cr.fill();
        }
        const [fa, fb] = span(0, pos);
        cr.setSourceRGBA(1, 1, 1, 0.9);
        cr.rectangle(fa, 0, fb - fa, height);
        cr.fill();
        // The times, inside the bar: each one dark where it sits on the fill and light where it doesn't.
        const layout = PangoCairo.create_layout(cr);
        const desc = Pango.FontDescription.from_string(FONT);
        desc.set_absolute_size(lerp(12, 13, Math.min(1, this.k)) * u * Pango.SCALE);
        layout.set_font_description(desc);
        const pad = Math.max(th / 2, 10 * u);
        const text = (s, atEnd) => {
            if (!s)
                return;
            layout.set_markup(`<span font_features="tnum=1">${s}</span>`, -1);
            const [, log] = layout.get_pixel_extents();
            const startSide = !atEnd !== rtl;
            const tx = startSide ? x0 + pad - th / 4 : x1 - pad + th / 4 - log.width;
            const ty = y + (th - log.height) / 2;
            for (const onFill of [false, true]) {
                cr.save();
                cr.newPath();
                if (onFill)
                    cr.rectangle(fa, 0, fb - fa, height);
                else
                    cr.rectangle(0, 0, width, height);
                cr.clip();
                if (onFill)
                    cr.setSourceRGBA(0, 0, 0, 0.74);
                else
                    cr.setSourceRGBA(1, 1, 1, 0.9);
                cr.moveTo(tx, ty);
                PangoCairo.show_layout(cr, layout);
                cr.restore();
            }
        };
        text(this.times[0], false);
        text(this.times[1], true);
        cr.restore();

        if (this.has_key_focus()) {
            cr.setLineWidth(2 * u);
            cr.setSourceRGBA(1, 1, 1, 0.75);
            const rad = th / 2 + 3 * u;
            cr.newPath();
            cr.arc(x0 + th / 2, y + th / 2, rad, Math.PI / 2, 3 * Math.PI / 2);
            cr.arc(x1 - th / 2, y + th / 2, rad, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
            cr.stroke();
        }
        cr.$dispose();
    }

    vfunc_get_preferred_height(_forWidth) {
        const h = HELD + 8;
        return this.get_theme_node().adjust_preferred_height(h, h);
    }
});
