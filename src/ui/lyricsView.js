// The scrolling, click-to-seek list of lines in the card, and the lyric styles.
//
// Lines at rest are small and quiet. The active line grows into a bigger, heavier setting of the same text, on a spring,
// and its words come alive one at a time as they're sung, in whichever way the style says. That live line is the
// only thing with per-word actors; every other row is one Clutter.Text drawn once. Between line changes only the
// word being sung animates (for as long as it's held, in styles that stretch or sweep it), and the frame clock runs
// only while something is moving, so the cost is a handful of actors redrawn while a word is sung.
//
// Geometry is exact rather than measured after the fact: every row's height at rest and when active is computed from
// Pango up front (the fonts are set in markup, not CSS, so nothing depends on the theme being resolved yet), rows get
// those heights explicitly, and the scroll target for any line is known before the card has ever been laid out.
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import {holds, runsOf, wordEnd, wordIndexAt} from '../lib/lyricsModel.js';
import {wrapMarkup} from '../lib/wrap.js';
import {esc, fontDesc, fontSpan} from './fonts.js';
import {SPRINGS, settleMs, slowDown, spring, tween} from './motion.js';
import {EdgeFadeEffect} from './swellEffect.js';
import {WordFonts, atDeviceScale, paintWhite} from './wordFonts.js';

const SWAP = 0.1;     // how far into becoming active the rest text is gone and the live line starts to show
const LAG = 0.35;     // coming in, how far behind the first word the last one grows out of the rest text
const PAD_Y = 6;
const PX = 10;                 // text inset inside a row, so the hover highlight has room around it
const INK = 8;                 // room around a live word's box for ink outside it (overhangs, letters that rise)
const USER_SCROLL_HOLD = 5000; // ms after the last wheel event before the view follows the song again
// White at reduced opacity, so dim lines pick up the field behind them. The lowest still clears 3:1 on the card's lightest.
const OPACITY = {active: 255, near: 190, far: 120, past: 96};

const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
// For things a spring drives that can't go past 1 (opacity, an axis at its end): eases into 1 instead of meeting a
// clamp, where a spring's overshoot would stop dead mid-motion. Lands on 1 exactly when the spring does.
const sat = x => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - (1 - x) ** 2);
// A ceiling approached smoothly (an axis limit an overshoot could reach): x below hi - k, and never past hi.
const cap = (x, hi, k = 60) => (x <= hi - k ? x : hi - k * Math.exp((hi - k - x) / k));
const smooth = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
};
// Google Sans Flex widens about a third as much per unit of the width axis below 100 as above it, so a width eased in
// axis units crawls until 100 and then speeds up. vwdth maps a value eased from a to b to the axis value at the same
// point in how wide the word looks.
const VW = 0.4;
const toV = x => (x >= 100 ? x : 100 - (100 - x) * VW);
const fromV = v => (v >= 100 ? v : 100 - (100 - v) / VW);
const vwdth = (x, a, b) => (a === b ? x : fromV(lerp(toV(a), toV(b), (x - a) / (b - a))));
// A spring's impulse response, scaled so its peak is 1: a bump that rises, falls back past zero a little, and settles.
function impulse(t, w, zeta) {
    const a = zeta * w, wd = w * Math.sqrt(1 - zeta * zeta);
    const tp = Math.atan2(wd, a) / wd;
    return Math.exp(-a * t) * Math.sin(wd * t) / (Math.exp(-a * tp) * Math.sin(wd * tp));
}

// The styles. Each says how lines at rest are set, how each word of the active line is set once it's sung (`slot`,
// which is also what the line is laid out and measured in), and `look`: what a word of the active line looks like at a
// moment, from its state (see _wordState). A look is {font, alpha, tx, ty} for the whole word (sx, sy, rz exist, about
// the word's top left, but no style uses them: a scaled word is a stretched bitmap, so size and width go through the
// font), or with
// `letters(i, n, st)` returning {font, alpha, rise} per letter. Fonts are px sizes and Google Sans Flex axes: wght
// 1-1000, wdth 25-151, rond 0-100 (ROND); the optical size follows the px size. The release build has no GRAD axis;
// where a style wants grade (weight without the word getting wider), it trades width against weight. No style leans
// its words or sets them in capitals: neither suits every song.
export const STYLES = {
    // A poster. Left-aligned; the words still to come wait light and wide, and each one, as it's sung, swells into a
    // heavy, condensed, fully rounded setting: weight and width trade off, so it reads like grade going up rather than
    // the word getting bigger. The word being sung goes further while it lasts, a size up, at full weight and narrower
    // still (so it takes about the room it will settle into), and eases back once it's over: the voice moving through
    // the line. A new line's words rise into place one after another.
    poster: {
        align: Pango.Alignment.LEFT, gap: 4, lh: 0.96,
        rest: {size: 19, wght: 520, wdth: 100, rond: 60},
        slot: line => ({size: line.chorus ? 38 : 34, wght: 860, wdth: 80, rond: 100}),
        enter: {w: 12, zeta: 0.72, stagger: 0.04},
        hit: {w: 15, zeta: 0.58},
        release: 0.45,
        look(st) {
            const m = st.h, c = st.cur;
            return {
                font: {...st.slot, size: st.slot.size * (1 + 0.14 * c), wght: cap(lerp(320, st.slot.wght, m) + 140 * c, 1000),
                    wdth: lerp(104, st.slot.wdth, m) - 14 * c, rond: lerp(60, 100, sat(m))},
                alpha: lerp(0.45, 1, sat(m)) * st.eLin,
                ty: (1 - st.e) * 7 - 1.5 * st.bump,
            };
        },
    },
    // Karaoke by weight. Centred; as a word is sung a soft wave runs through its letters in time with it, each one
    // lifting a little and filling out from light, wide and squarer to heavy and round. Long notes get a long, slow wave.
    sweep: {
        align: Pango.Alignment.CENTER, gap: 4, lh: 0.98,
        rest: {size: 19, wght: 520, wdth: 100, rond: 80},
        slot: line => ({size: line.chorus ? 36 : 32, wght: 820, wdth: 96, rond: 100}),
        enter: {w: 12, zeta: 0.7, stagger: 0.05},
        hit: {w: 16, zeta: 0.55},
        during: true,
        letters(i, n, st) {
            const l = st.letter(i, n), c = sat(l.h);
            const font = {...st.slot, wght: cap(lerp(300, st.slot.wght, l.h), 1000), wdth: lerp(106, st.slot.wdth, c), rond: lerp(30, 100, c)};
            return {font, alpha: lerp(0.45, 1, c), rise: 2.5 * l.bump};
        },
        look(st) {
            return {font: st.slot, alpha: st.eLin, ty: (1 - st.e) * 6};
        },
    },
    // A lyric video. Left-aligned, one size for the whole line, and every word set by how it's sung: words held long
    // widen (the width axis, not a stretch) for as long as they're held, further the longer the hold; quick little words
    // are lighter. Words still to come wait light,
    // rounded and a little lit just before they're sung. A held word's weight comes in without overshooting, so it never
    // gives back width while the width axis is still growing: the word grows in one motion that slows to the hold's end.
    stretch: {
        align: Pango.Alignment.LEFT, gap: 4, lh: 0.96,
        rest: {size: 19, wght: 520, wdth: 100, rond: 80},
        slot: (line, k, emph, text) => {
            const small = emph < 0.25 && text.trim().length <= 3;
            return {size: line.chorus ? 35 : 32, wght: small ? 740 : 860, wdth: 90 + 46 * emph, rond: 100};
        },
        enter: {w: 12, zeta: 0.7, stagger: 0.04},
        hit: {w: 15, zeta: 0.55},
        lead: 0.12,
        during: true,
        look(st) {
            const held = st.emph > 0, lit = sat(st.h), x = clamp01(st.t / 0.25);
            // Held: weight comes in on a curve that starts and ends at rest without overshooting, and the width eases out
            // over the whole hold, eased in how wide the word looks rather than in the axis (see vwdth).
            const attack = held ? 1 - (1 - x) ** 3 * (1 + 3 * x) : st.h;
            const grow = held ? 1 - (1 - st.p) ** 2 : 1;
            return {
                font: {...st.slot, wght: cap(lerp(380, st.slot.wght, attack), 1000),
                    wdth: held ? vwdth(lerp(68, st.slot.wdth, grow), 68, st.slot.wdth) : st.slot.wdth, rond: lerp(80, 100, lit)},
                alpha: lerp(0.45, 1, Math.max(0.25 * smooth(-0.12, 0, st.t), lit)) * st.eLin,
                ty: (1 - st.e) * 7 - 1.5 * st.bump,
            };
        },
    },
};
export const DEFAULT_STYLE = 'stretch';

// The column of lines: a plain top-to-bottom stack, but at fractional positions. A box layout puts each child on a
// whole pixel, so while a line changes height the lines below it would move in uneven 0-2 px steps.
const RowsLayout = GObject.registerClass(
class RowsLayout extends Clutter.LayoutManager {
    vfunc_get_preferred_width(container, forHeight) {
        let min = 0, nat = 0;
        for (let c = container.get_first_child(); c; c = c.get_next_sibling()) {
            if (c.visible) {
                const [m, n] = c.get_preferred_width(forHeight);
                min = Math.max(min, m);
                nat = Math.max(nat, n);
            }
        }
        return [min, nat];
    }

    vfunc_get_preferred_height(container, forWidth) {
        let min = 0, nat = 0;
        for (let c = container.get_first_child(); c; c = c.get_next_sibling()) {
            if (c.visible) {
                const [m, n] = c.get_preferred_height(forWidth);
                min += m;
                nat += n;
            }
        }
        return [min, nat];
    }

    vfunc_allocate(container, box) {
        const w = box.get_width();
        let y = box.y1;
        for (let c = container.get_first_child(); c; c = c.get_next_sibling()) {
            if (c.visible) {
                const h = c.get_preferred_height(w)[1];
                c.allocate(new Clutter.ActorBox({x1: box.x1, y1: y, x2: box.x2, y2: y + h}));
                y += h;
            }
        }
    }
});

export const LyricsView = GObject.registerClass(
class LyricsView extends St.Widget {
    _init(onSeek) {
        super._init({
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true,
            reactive: true,
            x_expand: true,
            y_expand: true,
        });
        this.onSeek = onSeek;
        this.column = new St.Widget({layout_manager: new RowsLayout(), x_expand: true, style: `padding: ${PAD_Y}px 0;`});
        this.add_child(this.column);
        this.placeholder = new St.Label({style_class: 'swell-placeholder', visible: false});
        this.placeholder.clutter_text.line_wrap = true;
        this.placeholder.clutter_text.line_alignment = Pango.Alignment.CENTER;
        this.add_child(this.placeholder);
        this.fade = new EdgeFadeEffect();
        this.add_effect(this.fade);
        // Measures text off stage. Its Pango context is the one every row draws with.
        this.meter = new Clutter.Text();
        this.styleName = DEFAULT_STYLE;
        this.look = STYLES[DEFAULT_STYLE];
        this.rows = [];
        this.hiddenRow = -1;
        this.lines = [];
        this.restH = [];
        this.actH = [];
        this.prefix = [];
        this.active = -1;
        this.over = false;      // the active line has probably been sung (update)
        this.lastT = -1;
        this.viewW = 0;
        this.viewH = 0;
        this.scrollY = 0;
        this.userScrollUntil = 0;
        this.reduced = false;
        this.lastTAt = 0;
        this.clockMoving = false;
        this.skew = 0;          // ms the frames were ahead of the last tick, eased out (_songAt)
        this.connect('scroll-event', (a, e) => this._onScroll(e));
        // Rows are measured at the screen's scale; another scale (moving to another monitor) wraps them differently.
        this.connect('resource-scale-changed', () => {
            if (this.lines.length && !this.plain && (this.get_resource_scale() || 1) !== this.layoutScale) {
                const i = this.active;
                this.setLines(this.lines);
                this.snapTo(i);
            }
        });
        this.connect('destroy', () => {
            this.scrollTl?.stop();
            this.meter.destroy();
            for (const r of this.rows)
                this._stopRow(r);
        });
    }

    setStyle(name) {
        const style = STYLES[name] ? name : DEFAULT_STYLE;
        if (style === this.styleName)
            return;
        this.styleName = style;
        this.look = STYLES[style];
        if (!this.plain && this.lines.length) {
            const i = this.active;
            this.setLines(this.lines);
            this.snapTo(i);
        }
    }

    // The text column's width. Rest lines wrap at it too: they'd keep the active line's breaks if they wrapped at its
    // scaled-down width, but at twice the height, and the point of a small rest size is more song in view.
    get _textW() {
        return Math.max(1, this.viewW - 2 * PX);
    }

    get _ratio() {
        return this.look.rest.size / this.activeSize;
    }

    // Fixed geometry: set once for a card size, so opening never re-wraps text.
    setGeometry(w, h) {
        const widthChanged = w !== this.viewW, heightChanged = h !== this.viewH;
        this.viewW = w;
        this.viewH = h;
        this.set_size(w, h);
        this.column.set_width(w);
        this.placeholder.set_width(w - 32);
        this.placeholder.set_position(16, Math.max(0, Math.round((h - this.placeholder.get_preferred_height(w - 32)[1]) / 2)));
        if (widthChanged && this.lines.length && !this.plain) {
            const i = this.active;
            this.setLines(this.lines);
            this.snapTo(i);
        } else if (widthChanged && this.plain) {
            this._measurePlain();
        }
        this._updateFade();
        if (heightChanged && this.active >= -1)
            this._setScroll(this._targetFor(this.active), false);
    }

    // Fading edges only where there's more to scroll to, so a line at rest at either end is never dimmed by it.
    _updateFade() {
        const m = Math.min(0.1, 16 / Math.max(1, this.viewH));
        const top = this.scrollY < -1, bottom = this.scrollY > this._scrollMin + 1;
        if (top === this.fadeTop && bottom === this.fadeBottom)
            return;
        this.fadeTop = top;
        this.fadeBottom = bottom;
        this.fade.setFade(0, 0, top ? m : 0, bottom ? m : 0);
    }

    clear() {
        for (const r of this.rows) {
            this._stopRow(r);
            r.destroy();
        }
        this.rows = [];
        this.hiddenRow = -1;
        this.lines = [];
        this.restH = [];
        this.actH = [];
        this.prefix = [];
        this.linesH = 0;
        this.active = -1;
        this.plain = false;
        this.scrollTl?.stop();
        this.scrollTl = null;
        this.scrollY = 0;
        this.column.translation_y = 0;
        this.placeholder.hide();
    }

    setPlaceholder(text) {
        this.clear();
        this.placeholder.text = text;
        this.placeholder.show();
        this.placeholder.y = Math.max(0, Math.round((this.viewH - this.placeholder.get_preferred_height(Math.max(1, this.viewW - 32))[1]) / 2));
    }

    setPlain(text) {
        this.clear();
        const lab = new St.Label({style_class: 'swell-plain', x_expand: true});
        lab.clutter_text.line_wrap = true;
        lab.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        lab.text = text;
        const pad = new St.Bin({child: lab, x_expand: true, style: 'padding: 4px 10px 8px 10px;'});
        this.plain = true;
        this.column.add_child(pad);
        this.rows = [pad];
        this._measurePlain();
    }

    _measurePlain() {
        if (!this.viewW || !this.rows.length)
            return;
        this.restH = [this.rows[0].get_preferred_height(this.viewW)[1]];
        this.actH = this.restH.slice();
        this.prefix = [0];
        this.linesH = this.restH[0];
        this._updateFade();
    }

    // ----- markup ----------------------------------------------------------------------------------------------------
    _emph(line) {
        return holds(line);
    }

    _wordEnd(line, k) {
        return wordEnd(line, k);
    }

    // The sung setting of word k of a line: what it's laid out in, and what it settles into.
    _slot(line, k, text = '') {
        const e = this._emph(line)[k] ?? 0;
        return this.look.slot(line, k, e, text);
    }

    get _lh() {
        return ` line_height="${this.look.lh ?? 0.92}"`;
    }

    _runsMarkup(runs) {
        return wrapMarkup(runs.map(r => (r.back ? {text: r.text, open: '<span alpha="62%">', close: '</span>'} : {text: r.text, open: '', close: ''})));
    }

    _restMarkup(line) {
        return `${fontSpan(this.look.rest, ' line_height="0.94"')}${this._runsMarkup(runsOf(line))}</span>`;
    }

    // The whole active line in one piece, each word in its sung setting: what the line is measured and laid out in, what
    // lines without per-word actors show (words sung so far solid), and the flight from the pill.
    flyMarkup(line, t = -1) {
        const wi = t >= 0 && line.words ? wordIndexAt(line, t) : Infinity;
        const runs = runsOf(line);
        const pieces = runs.map(r => {
            const a = (r.word <= wi ? 100 : 45) * (r.back ? 0.62 : 1);
            const text = line.words?.[r.word]?.text ?? r.text;
            return {text: r.text, open: `<span font_desc="${fontDesc(this._slot(line, r.word, text))}" alpha="${Math.max(1, Math.round(a))}%">`, close: '</span>'};
        });
        return `<span foreground="#ffffff"${this._lh}>${wrapMarkup(pieces)}</span>`;
    }

    // The active line as the live words would draw it, settled, at song time t: words sung so far in their sung setting,
    // the rest as they wait. The flight from the pill shows this, so nothing changes when the live words take over.
    flightMarkup(line, t) {
        if (!line.words)
            return this.flyMarkup(line, t);
        const pieces = [];
        for (const r of runsOf(line)) {
            const k = r.word, word = line.words[k], text = word?.text ?? r.text;
            const on = !word || t >= word.t, h = on ? 1 : 0;
            const st = {k, slot: this._slot(line, k, text), emph: this._emph(line)[k] ?? 0, e: 1, eLin: 1, h, bump: 0,
                p: h, singing: false, t: on ? 9 : -9, cur: word && on && t < this._wordEnd(line, k) ? 1 : 0, letter: () => ({h, bump: 0})};
            const back = r.back ? 0.62 : 1;
            const span = (font, alpha, s) => pieces.push({text: s, open: `<span font_desc="${fontDesc(font)}" alpha="${Math.max(1, Math.round(100 * clamp01(alpha ?? 1) * back))}%">`, close: '</span>'});
            if (this.look.letters) {
                const chars = [...r.text];
                chars.forEach((ch, i) => {
                    const l = this.look.letters(i, chars.length, st);
                    span(l.font, l.alpha, ch);
                });
            } else {
                const look = this.look.look(st);
                span(look.font, look.alpha, r.text);
            }
        }
        return `<span foreground="#ffffff"${this._lh}>${wrapMarkup(pieces)}</span>`;
    }

    get flyAlign() {
        return this.look.align;
    }

    get activeSize() {
        return this.look.slot({}, 0, 0, 'word').size;
    }

    _layout(markup, width) {
        const l = this.meter.create_pango_layout('');
        l.set_wrap(Pango.WrapMode.WORD_CHAR);
        l.set_width(Math.round(width * Pango.SCALE));
        l.set_alignment(this.look.align);
        l.set_markup(markup, -1);
        return l;
    }

    // How tall a line's text is, from the same layout its words are placed by and drawn in: at the screen's scale,
    // where glyph advances round to device pixels. Laid out at 1x instead, a line can fit one more word or one fewer
    // per line, and its row was sized for a different number of lines than it showed.
    _textHeight(markup, width) {
        const l = this._layout(markup, width), rs = this._deviceScale(l);
        return Math.ceil(l.get_extents()[1].height / Pango.SCALE - 0.01) / rs;
    }

    _text(markup, width) {
        const t = new Clutter.Text({line_wrap: true, line_wrap_mode: Pango.WrapMode.WORD_CHAR, line_alignment: this.look.align});
        t.ellipsize = Pango.EllipsizeMode.NONE;
        t.set_markup(markup);
        if (width)
            t.set_width(width);
        return t;
    }

    // ----- rows ------------------------------------------------------------------------------------------------------
    setLines(lines) {
        this.clear();
        this._words?.reset(); // picks up a changed text scale with the rows
        this.plain = false;
        this.lines = lines;
        this.layoutScale = this.get_resource_scale?.() || 1;
        const gap = this.look.gap, tw = this._textW, rw = tw;
        const center = this.look.align === Pango.Alignment.CENTER;
        let y = 0;
        lines.forEach((line, k) => {
            const restMarkup = this._restMarkup(line);
            const restTextH = this._textHeight(restMarkup, rw);
            const actTextH = this._textHeight(this.flyMarkup(line), tw);
            const r = {line, k, restTextH, actTextH, v: 0, live: null};
            this.restH.push(restTextH + 2 * gap);
            this.actH.push(actTextH + 2 * gap);
            this.prefix.push(y);
            y += restTextH + 2 * gap;

            // Filling the row, not centred in it: St.Bin centres a child that doesn't expand, at a whole-pixel offset,
            // so while the row's height glides its text would hop up and down by a pixel.
            r.inner = new Clutter.Actor({x_expand: true, y_expand: true});
            r.rest = this._text(restMarkup, rw);
            r.rest.set_position(center ? PX + Math.round((tw - rw) / 2) : PX, gap);
            r.rest.pivot_point = new Graphene.Point({x: center ? 0.5 : 0, y: 0});
            r.inner.add_child(r.rest);
            // Right-to-left lines hug the right edge. Pango mirrors the alignment of an RTL paragraph, so the text
            // is flush right inside the label already; the label itself has to move.
            if (line.rtl && !center) {
                r.rest.x = PX + tw - rw;
                r.rest.pivot_point = new Graphene.Point({x: 1, y: 0});
            }
            const row = new St.Button({style_class: 'swell-line', child: r.inner, can_focus: true, x_expand: true, x_align: Clutter.ActorAlign.FILL});
            row.set_height(this.restH[k]);
            row.connect('clicked', () => {
                this.userScrollUntil = 0;     // clicking a line is the way back to following
                this.onSeek(line.t);
            });
            row.opacity = OPACITY.far;
            row._r = r;
            this.column.add_child(row);
            this.rows.push(row);
        });
        this.linesH = y;
        this._updateFade();
    }

    _stopRow(row) {
        const r = row._r;
        if (!r)
            return;
        r.tl?.stop();
        r.tl = null;
        r.live?.tl?.stop();
        if (r.live)
            r.live.tl = null;
    }

    // How far a row is into being the active one, 0 (rest) .. 1 (active); may overshoot on a spring.
    // The rest text and the live line are the same text at the same size, but wrapped at different widths, so they never
    // show at once: near rest size one fades out and then the other fades in (a fade-through, not a crossfade, which
    // would draw the line twice, offset). The row is as tall as whichever is showing.
    _applyRow(row, v) {
        const r = row._r, s = this._ratio, gap = this.look.gap;
        r.v = v;
        if (r.live?.morph && !r.live.single && !this.reduced) {
            // The words themselves turn into the rest text and back, at their real size (see _leaveFrame, _liveFrame).
            r.rest.visible = false;
            r.rest.set_scale(1, 1);
            r.live.actor.set_scale(1, 1);
            r.live.actor.opacity = 255;
            r.live.actor.visible = true;
            if (!r.on)
                this._leaveFrame(row, v);
            else if (this.rows[this.active] === row && !r.live.tl)
                this._kickLive();
            row.set_height(Math.max(1, lerp(r.restTextH, r.actTextH, Math.max(0, v)) + 2 * gap));
            return;
        }
        // Coming in, the live words make their own entrance from nothing, so the rest text can fade under them instead
        // of leaving a gap. Going back, when the two settings break in different places (or motion is off), a quick
        // fade-through.
        const entering = r.on && r.live?.enterT > -1e9;
        const out = r.live ? smooth(0, entering ? 3 * SWAP : SWAP, v) : 0;
        const inn = r.live ? (entering ? smooth(0, SWAP, v) : smooth(SWAP, 2.4 * SWAP, v)) : 0;
        // The row's height follows the spring itself, not the fade (which is over in a fraction of it), so the rows below
        // glide with it; front-loaded, as the live line is taller than the rest text it grows out of early on. Not
        // rounded: whole pixels would move the rows below in uneven steps. Neither text is drawn taller than the row is
        // at the moment: when the two settings wrap to different numbers of lines, the one with more would otherwise
        // run into the next line while the row is still between heights.
        const e = 1 - (1 - v) ** 3, inner = lerp(r.restTextH, r.actTextH, r.live ? e : 0);
        const fit = (h, x) => (v < 1 ? Math.min(x, inner / h) : x);
        const rs = fit(r.restTextH, lerp(1, 1 / s, v)), ls = r.live ? fit(r.actTextH, lerp(s, 1, v)) : 1;
        r.rest.set_scale(rs, rs);
        r.rest.opacity = Math.round(255 * (1 - out));
        r.rest.visible = out < 1;
        if (r.live) {
            r.live.actor.set_scale(ls, ls);
            r.live.actor.opacity = Math.round(255 * inn);
            r.live.actor.visible = inn > 0;
        }
        row.set_height(Math.max(1, inner + 2 * gap));
    }

    // Sets a layout at the screen's scale, as Clutter.Text does its own; returns the scale, to divide its sizes by.
    _deviceScale(layout) {
        return atDeviceScale(layout, this.get_resource_scale?.() || 1);
    }

    // Where each run's text sits in a layout of the line (the markup's text is the runs joined; offsets are bytes), the
    // layout's baselines, and whether any word is broken across lines.
    _measureRuns(layout, runs) {
        const rs = this._deviceScale(layout), px = v => v / Pango.SCALE / rs;
        const enc = new TextEncoder();
        let pos = 0, broken = false;
        const placed = [];
        for (const run of runs) {
            const lead = run.text.length - run.text.trimStart().length, shown = run.text.trim();
            if (shown) {
                const start = pos + enc.encode(run.text.slice(0, lead)).length;
                const lastChar = [...shown].pop();
                const last = start + enc.encode(shown).length - enc.encode(lastChar).length;
                const a = layout.index_to_pos(start), b = layout.index_to_pos(last);
                if (a.y !== b.y)
                    broken = true;
                const [ln] = layout.index_to_line_x(start, false);
                placed.push({run, shown, ln, x: px(a.x), y: px(a.y), w: px(b.x + b.width - a.x), h: px(a.height)});
            }
            pos += enc.encode(run.text).length;
        }
        const baselines = [];
        const it = layout.get_iter();
        do
            baselines.push(px(it.get_baseline()));
        while (it.next_line());
        return {placed, broken, baselines};
    }

    // The active line's own actors: one per word (per run of a word, for backing vocals in brackets), positioned where a
    // single layout of the whole line would put them, so they read as one line and each can move on its own.
    _buildLive(row, animate) {
        const r = row._r, line = r.line, tw = this._textW, center = this.look.align === Pango.Alignment.CENTER;
        const actor = new Clutter.Actor({width: tw, height: r.actTextH});
        actor.set_position(PX, this.look.gap);
        actor.pivot_point = new Graphene.Point({x: center ? 0.5 : line.rtl ? 1 : 0, y: 0});
        // enterT: the song time the line's entrance counts from. A line that's already under way when it's shown
        // (opening the card, a seek) doesn't make an entrance.
        const live = {tw, refit: false, actor, words: [], single: null, lastMarkup: '', enterT: animate ? this._songNow() : -1e9, tl: null};
        this._words?.trim();
        const runs = runsOf(line);
        const {placed, broken, baselines} = this._measureRuns(this._layout(this.flyMarkup(line), tw), runs);
        // No word timing, right-to-left, or a word broken across lines: the line animates as one piece.
        if (!line.words || line.rtl || broken || !placed.length) {
            live.single = this._text(this.flyMarkup(line, this.lastT), tw);
            actor.add_child(live.single);
            row._r.inner.add_child(actor);
            r.live = live;
            return live;
        }
        // Each visual line keeps the measured layout's breaks and spaces, but its words are packed at their drawn widths
        // and sit on its baseline: a word growing as it's sung eases its neighbours along instead of leaving gaps.
        // The same line at rest, measured too: when the rest text breaks in the same places, the words can turn into it
        // as the line leaves (`morph`), so the hand-over to the rest text is invisible.
        const rest = this._measureRuns(this._layout(this._restMarkup(line), tw), runs);
        live.morph = !rest.broken && rest.placed.length === placed.length && placed.every((p, i) => p.ln === rest.placed[i].ln);
        if (live.morph)
            live.enterT = -1e9;     // growing out of the rest text is its entrance
        live.rows = [];
        placed.forEach((p, i) => {
            const rp = rest.placed[i] ?? p;
            const t = this._wordActor();
            actor.add_child(t);
            const k = p.run.word;
            let w = live.words[k];
            if (!w) {
                const text = line.words[k].text;
                w = live.words[k] = {k, parts: [], slot: this._slot(line, k, text), emph: this._emph(line)[k] ?? 0, end: this._wordEnd(line, k)};
            }
            const part = {lay: null, sp: 0, t, x: p.x, y: p.y, w: p.w, text: p.shown, letters: [...p.shown], back: p.run.back, markup: '', nw: 0, aw: 0, nh: 0, base: 0, rs: 1,
                w0: 0, h0: 0, base0: 0, S: 0, sx: 1, dS: 0, dsx: 1, fx: 1, fy: 1, lsx: 1, lsy: 1, basis: null};
            t._part = part;
            w.parts.push(part);
            part.rx = rp.x;
            part.rw = rp.w;
            let vrow = live.rows[live.rows.length - 1];
            if (!vrow || vrow.ln !== p.ln) {
                live.rows.push(vrow = {k: 1, ln: p.ln, baseline: baselines[p.ln] ?? 0, rbaseline: rest.baselines[rp.ln] ?? 0, parts: [], gaps: [], rgaps: []});
            } else {
                const prev = vrow.parts[vrow.parts.length - 1];
                vrow.gaps.push(p.x - (prev.x + prev.w));
                vrow.rgaps.push(rp.x - (prev.rx + prev.rw));
            }
            vrow.parts.push(part);
            part.vrow = vrow;
        });
        for (const vrow of live.rows) {
            const first = vrow.parts[0], last = vrow.parts[vrow.parts.length - 1];
            vrow.x0 = first.x;
            vrow.mid = (first.x + last.x + last.w) / 2;
            vrow.rx0 = first.rx;
            vrow.rmid = (first.rx + last.rx + last.rw) / 2;
        }
        live.list = live.words.filter(Boolean);
        row._r.inner.add_child(actor);
        r.live = live;
        this._liveFrame();
        return live;
    }

    // Song time now, between the clock's ticks (it ticks at 15-30 Hz; springs want every frame). Follows the slow-down
    // factor, so slowed animations and a slowed clock agree.
    _songNow() {
        return this._songAt(GLib.get_monotonic_time());
    }

    _songAt(us) {
        if (!this.clockMoving)
            return this.lastT;
        const dt = Math.min(Math.max(0, (us - this.lastTAt) / 1000 / slowDown()), 150);
        return this.lastT + dt + this.skew * Math.exp(-dt / 80);
    }

    // Where word k of the active line is in its life, at song time T. Everything follows from the song's time, so a
    // seek or a pause lands every word in the right state with nothing to catch up on.
    //   e, eLin: the line's entrance for this word (spring, overshoots; and an eased 0..1 for fading in)
    //   h, bump: the word being hit when its time comes (spring 0 -> 1 with overshoot; impulse that peaks at 1)
    //   p: how far through its sung duration, 0..1; singing: within it; cur: being sung now, easing out after (`release`)
    //   letter(i, n): the same h and bump for letter i of n, which follow one another through the word's duration
    _wordState(line, live, w, T, settled) {
        const s = this.look, word = line.words[w.k];
        const tE = settled ? 9 : (T - live.enterT) / 1000 - w.k * s.enter.stagger;
        const tH = (T - word.t) / 1000, dur = (w.end - word.t) / 1000;
        const on = tH >= 0;
        const hs = settled ? 9 : tH;
        const st = {
            k: w.k, slot: w.slot, emph: w.emph,
            e: tE <= 0 ? 0 : spring(tE, s.enter.w, s.enter.zeta), eLin: sat(tE / 0.3),
            h: on ? spring(hs, s.hit.w, s.hit.zeta) : 0,
            bump: on && !settled ? impulse(tH, s.hit.w, s.hit.zeta) : 0,
            p: settled ? (on ? 1 : 0) : clamp01(tH / dur), singing: on && tH < dur, t: settled ? (on ? 9 : -9) : tH,
        };
        const enterMs = settleMs(s.enter) / 1000, hitMs = settleMs(s.hit) / 1000;
        // The wave through the letters takes most of the word, but no more than a beat or so per letter.
        const span = Math.min(dur * 0.8, 0.12 * Math.max(1, (w.parts[0]?.letters.length ?? 1) - 1));
        // cur: the word being sung right now, 0..1: comes in with the hit, and eases out over `release` once it's over.
        const over = s.release ? clamp01((tH - dur) / s.release) : 1;
        st.cur = settled || !on ? 0 : sat(st.h) * (1 - over * over * (3 - 2 * over));
        st.busy = !settled && (tE < enterMs || (tH > -(s.lead ?? 0.05) && tH < hitMs + (s.letters ? span : 0)) || (s.during && st.singing) ||
            (s.release > 0 && on && tH < dur + s.release));
        st.letter = (i, n) => {
            const t = hs - (n > 1 ? span * i / (n - 1) : 0);
            if (t > 0 && t < hitMs && !settled)
                st.busy = true;
            return {h: t > 0 ? spring(t, s.hit.w, s.hit.zeta) : 0, bump: t > 0 && !settled ? impulse(t, s.hit.w, s.hit.zeta) : 0};
        };
        return st;
    }

    // Draws the active line's words for now. Returns whether anything is still moving.
    _liveFrame() {
        const row = this.rows[this.active], r = row?._r, live = r?.live;
        if (!live || !r.on)     // gone, or on its way to rest: _leaveFrame draws it
            return false;
        const line = r.line, T = this._songNow();
        if (live.single) {
            const m = this.flyMarkup(line, T);
            if (m !== live.lastMarkup) {
                live.lastMarkup = m;
                live.single.set_markup(m);
            }
            return false;
        }
        const settled = this.reduced || !this.mapped;
        // Coming in, the line grows out of its rest text (`morph`): q is how far it still is from its own setting, by
        // the row's spring (below 0 on the overshoot), each word a little behind the one before.
        const into = live.morph && !settled ? 1 - r.v : 0, n = live.list.length;
        let busy = into > 1e-3 || into < -1e-3;
        this._moved = false;
        busy ||= live.refit;
        live.refit = false;
        for (const [j, w] of live.list.entries()) {
            const st = this._wordState(line, live, w, T, settled);
            // Word j starts once the row is LAG * j / (n - 1) of the way, eases in, and arrives with the row, so every
            // word is exactly in its own setting when the row lands (and follows the row's overshoot past it).
            let q = 0;
            if (into) {
                const d = LAG * j / Math.max(1, n - 1), x = (r.v - d) / (1 - d);
                q = Math.max(-0.2, 1 - (x <= 0 ? 0 : x < 1 ? x * x * (2 - x) : x));
            }
            // A word at rest, waiting or sung, is drawn once and then left alone: only moving words cost a frame.
            if (!st.busy && !busy) {
                const key = `${st.h > 0}|${settled}`;
                if (w.drawn === key)
                    continue;
                w.drawn = key;
            } else {
                w.drawn = null;
            }
            const look = this.look.look(st);
            for (const part of w.parts)
                this._drawPart(part, look, st, q);
            busy ||= st.busy;
        }
        if (this._moved)
            this._placeParts(live, clamp01(into));
        return busy;
    }

    // q: how far the line has turned into its rest setting, as it leaves (0 while it's the active line).
    _placeParts(live, q = 0) {
        const center = this.look.align === Pango.Alignment.CENTER;
        for (const vrow of live.rows) {
            // Each gap is a space between the two words' drawn sizes (none where the text has none, as between a word
            // and an aside that runs into it), turning into the rest text's own as the line leaves.
            const gap = i => lerp(vrow.gaps[i] < 1 ? vrow.gaps[i] : (vrow.parts[i].sp + vrow.parts[i + 1].sp) / 2, vrow.rgaps[i], q);
            let total = 0;
            vrow.parts.forEach((part, i) => {
                total += part.nw + (i ? gap(i - 1) : 0);
            });
            // Words growing past the width the line was laid out at: the row's type comes down a little until it fits,
            // and goes back up as it has room again. In the same frame (the words and the gaps between them all scale
            // with k), so the line never shows over its width and then snaps back; the next frame draws at the new k.
            if (!q && total > 0) {
                const k = Math.max(0.7, Math.min(1, vrow.k * live.tw / total));
                if (Math.abs(k - vrow.k) > 1e-4) {
                    const f = k / vrow.k;
                    vrow.k = k;
                    total = 0;
                    vrow.parts.forEach((part, i) => {
                        this._scalePart(part, part.S * f, part.sx);
                        part.sp *= f;
                        total += part.nw + (i ? gap(i - 1) : 0);
                    });
                    live.refit = true;
                }
            }
            let x = center ? lerp(vrow.mid, vrow.rmid, q) - total / 2 : lerp(vrow.x0, vrow.rx0, q);
            x = Math.max(Math.min(x, live.tw - total), Math.min(0, (live.tw - total) / 2));
            const baseline = lerp(vrow.baseline, vrow.rbaseline, q);
            vrow.parts.forEach((part, i) => {
                if (i)
                    x += gap(i - 1);
                // Turning into the rest text, each word ends exactly where that has it (word widths can differ from
                // its by a fraction of a pixel, which would add up along the line). Only at the very end: the flow is
                // already closing up as the words shrink, and pulling toward the rest positions on top of that (by q)
                // ran the words into each other halfway, "Youcoveryoureyes".
                part.t.set_position((q ? lerp(x, part.rx, smooth(0.75, 1, q)) : x) - INK, baseline - part.base - INK);
                x += part.nw;
            });
        }
    }

    // A line leaving, drawn on its way to the rest setting: each word's font goes from its sung setting to the rest one
    // (size included, as real type, not a scaled picture) and the words close up to where the rest text has them. At
    // q = 1 it is the rest text, letter for letter, and the swap to it shows nothing. Coming in is the same, backwards.
    _leaveFrame(row, v) {
        const r = row._r, live = r.live, line = r.line, q = clamp01(1 - v);
        this._moved = false;
        for (const w of live.list) {
            const st = this._wordState(line, live, w, this.lastT, true);
            w.drawn = null;     // if the line comes back, it's redrawn as it should be
            const look = this.look.look(st);
            for (const part of w.parts)
                this._drawPart(part, look, st, q);
        }
        if (this._moved)
            this._placeParts(live, q);
    }

    // A font q of the way to the rest setting (q < 0 overshoots away from it).
    _towardRest(font, q) {
        if (!q)
            return font;
        const rest = this.look.rest, f = {...font};
        for (const k of Object.keys(rest))
            f[k] = lerp(font[k] ?? rest[k], rest[k], q);
        f.wght = Math.min(1000, f.wght);
        return f;
    }

    // A word of the live line. Drawn with cairo rather than as a Clutter.Text: Clutter keeps every font it has ever drawn
    // glyphs of, with those glyphs, for good, and a word moving through its axes is a new font every frame, so a few
    // minutes of a song would pile up hundreds of megabytes (measured). Pango's font map keeps every font it has made
    // too, so the live words are set on a font map of their own (_wordLayout), dropped every so often.
    _wordActor() {
        const t = new St.DrawingArea();
        t.connect('repaint', area => {
            const lay = area._part?.lay, cr = area.get_context();
            if (lay) {
                // The area's surface is at the screen's scale already; the layout is too (_deviceScale), so draw in
                // device pixels, which is what it was measured in.
                const p = area._part;
                paintWhite(area, cr, lay.get_text(), c => {
                    c.translate(INK, INK);
                    c.scale(p.dS * p.dsx / p.rs, p.dS / p.rs);
                    PangoCairo.show_layout(c, lay);
                });
            }
            cr.$dispose();
        });
        return t;
    }

    // A layout for a live word, on a font map of the words' own (wordFonts.js), let go at a line change (_buildLive)
    // once it holds a few hundred fonts.
    _wordLayout(markup) {
        this._words ??= new WordFonts(() => this.meter.get_pango_context());
        return this._words.layout(markup);
    }

    // How much wider type gets a step up in weight (20) and in width (4), as a share of its width, around a setting:
    // measured on a sample of text once for each stretch of those two axes (two font loads) and kept for good, as it
    // barely changes within one, nor much from word to word, nor with size or roundness.
    _slope(lo) {
        const key = `${Math.floor(lo.wght / 50)}|${Math.floor(lo.wdth / 10)}`;
        this._slopes ??= new Map();
        let s = this._slopes.get(key);
        if (!s) {
            const at = f => {
                const lay = this._wordLayout(`${fontSpan({...lo, ...f, size: 40, rond: 0})}Hamburgefonstiv</span>`);
                return lay.get_extents()[1].width;
            };
            const g = Math.floor(lo.wght / 50) * 50 + 15, d = Math.floor(lo.wdth / 10) * 10 + 3, w = at({wght: g, wdth: d});
            s = [at({wght: g + 20, wdth: d}) / w - 1, at({wght: g, wdth: d + 4}) / w - 1];
            this._slopes.set(key, s);
        }
        return s;
    }

    // A whole word's width at font f (before the row's fit), drawn in the font `b.lo` (b: the word's basis, see
    // _drawPart): the drawn width, scaled for what's between the font's steps, times b.corr, a correction that fades
    // out over the next step.
    _basisWidth(b, f) {
        b.slope ??= this._slope(b.lo);
        const fg = (f.wght - b.lo.wght) / 20, fw = (f.wdth - b.lo.wdth) / 4, [dg, dw] = b.slope;
        const p = clamp01(Math.max(Math.abs(fg - b.fg), Math.abs(fw - b.fw), Math.abs(f.size - b.size), Math.abs((f.rond ?? 0) - b.rond) / 20));
        return b.w0 * f.size / b.lo.size * (1 + dg * fg + dw * fw) * lerp(b.corr, 1, p);
    }

    _drawPart(part, look, st, q = 0) {
        const t = part.t, back = part.back ? 0.62 : 1;
        let markup;
        // About how wide a space is in the drawn setting (Google Sans Flex's is 0.21 em at normal width, narrowing with
        // it), so the gaps between words open and close with the words. Not widening past normal: a held word stretched
        // wide would otherwise push the next word half a word away.
        const space = f => f.size * 0.21 * (0.5 + 0.5 * Math.min(f.wdth, 100) / 100);
        let sp = 0, size = 0, sx = 1;
        const k = lerp(part.vrow?.k ?? 1, 1, clamp01(q));
        // Fonts come in steps (whole px, weight by 20, width by 2 or 4): each new mix of axes is a new font to load
        // (about 1 ms), and a spring's long tail would otherwise make one every frame. What's between the steps is
        // made up by drawing to scale, so nothing moves in stairs: the size exactly (and the row's fit, k), and for a
        // whole word, its width, from how much wider the steps make type (_slope; a few percent at most).
        const snap = (f, wd, r = Math.round) => ({...f, size: Math.round(f.size), wght: r(f.wght / 20) * 20, wdth: r(f.wdth / wd) * wd, rond: Math.round((f.rond ?? 0) / 20) * 20});
        let lo = null, f = null;
        if (this.look.letters) {
            const n = part.letters.length;
            markup = `<span foreground="#ffffff">${part.letters.map((ch, i) => {
                const l = this.look.letters(i, n, st);
                const lf = this._towardRest(l.font, q);
                size = lf.size;
                sp += space(lf) * k / n;
                const rise = Math.round(l.rise * (1 - clamp01(q)) * 16) / 16;
                const alpha = lerp(clamp01(l.alpha), 1, clamp01(q));
                return `<span font_desc="${fontDesc(snap(lf, 2))}" alpha="${Math.max(1, Math.round(100 * alpha * back))}%"${rise ? ` rise="${Math.round(rise * Pango.SCALE)}"` : ''}>${esc(ch)}</span>`;
            }).join('')}</span>`;
        } else {
            f = this._towardRest(look.font, q);
            lo = snap(f, 4, x => Math.floor(x + 1e-6));
            size = f.size;
            sp = space(f) * k;
            markup = `${fontSpan(lo)}${esc(part.text)}</span>`;
        }
        part.sp = sp;
        if (markup !== part.markup) {
            part.markup = markup;
            // Measured on a layout of our own, set at the screen's scale the way Clutter.Text sets its own (glyph
            // advances round to device pixels, so a layout measured at 1x is off by a pixel or two, differently at each
            // size, and words would jitter against each other as their size changes).
            const lay = this._wordLayout(markup);
            const rs = this._deviceScale(lay), ext = lay.get_extents()[1];
            part.w0 = ext.width / Pango.SCALE / rs;
            part.h0 = ext.height / Pango.SCALE / rs;
            part.base0 = lay.get_baseline() / Pango.SCALE / rs;
            part.rs = rs;
            part.lay = lay;
            part.S = 0;
            part.dS = 0;
            // A new font for a whole word: the width the old one would have it at now, which the slopes only guess
            // at, isn't quite the width the new one has; the difference is taken up over the next step (corr), not
            // in one frame.
            if (lo && part.w0 > 0 && lo.size > 0) {
                const b = {w0: part.w0, lo, fg: (f.wght - lo.wght) / 20, fw: (f.wdth - lo.wdth) / 4, size: f.size, rond: f.rond ?? 0, corr: 1, slope: null};
                if (part.basis)
                    b.corr = Math.max(0.9, Math.min(1.1, this._basisWidth(part.basis, f) / this._basisWidth(b, f)));
                part.basis = b;
            } else {
                part.basis = null;
            }
        }
        if (part.basis)
            sx = this._basisWidth(part.basis, f) / (part.w0 * f.size / lo.size);
        this._scalePart(part, k * (size > 0 ? size / Math.round(size) : 1), sx);
        t.opacity = Math.round(255 * clamp01(this.look.letters ? lerp(look.alpha ?? 1, 1, clamp01(q)) : lerp(look.alpha ?? 1, 1, clamp01(q)) * back));
        part.lsx = look.sx ?? 1;
        part.lsy = look.sy ?? 1;
        t.set_scale(part.fx * part.lsx, part.fy * part.lsy);
        t.translation_x = look.tx ?? 0;
        t.translation_y = (look.ty ?? 0) * (1 - clamp01(q));
        t.rotation_angle_z = look.rz ?? 0;
    }

    // Sets the scale a word's layout is shown at: S overall, sx more across. It's drawn at that scale (as type, not a
    // stretched picture), but a redraw is a layout render, and the scale changes every frame while anything on the line
    // moves (a spring's tail, the row's fit); so in between redraws the drawing itself is scaled, by a percent at most.
    // Not redrawn exact once the line is still: that would show as a last little change after everything stopped.
    _scalePart(part, S, sx) {
        if (Math.abs(S - part.S) <= 1e-4 && Math.abs(sx - part.sx) <= 1e-4)
            return;
        const t = part.t;
        part.S = S;
        part.sx = sx;
        part.nw = part.w0 * S * sx;
        part.base = part.base0 * S;
        let fx = part.dS ? S * sx / (part.dS * part.dsx) : 0, fy = part.dS ? S / part.dS : 0;
        if (Math.abs(fx - 1) > 0.01 || Math.abs(fy - 1) > 0.01) {
            part.dS = S;
            part.dsx = sx;
            fx = fy = 1;
            const aw = Math.ceil(part.nw) + 2 * INK, nh = Math.ceil(part.h0 * S) + 2 * INK;
            if (aw !== part.aw || nh !== part.nh) {
                part.aw = aw;
                part.nh = nh;
                t.set_size(aw, nh);
                t.pivot_point = new Graphene.Point({x: INK / aw, y: INK / nh});
            }
            t.queue_repaint();
        }
        part.fx = fx;
        part.fy = fy;
        t.set_scale(fx * part.lsx, fy * part.lsy);
        this._moved = true;
    }

    // Keeps the active line drawing every frame for as long as something in it moves, and no longer.
    _kickLive() {
        const live = this.rows[this.active]?._r?.live;
        if (!live || live.single) {
            this._liveFrame();
            return;
        }
        if (live.tl)
            return;
        if (!this._liveFrame() || this.reduced || !this.mapped)
            return;
        const tl = new Clutter.Timeline({actor: this, duration: 1000, repeat_count: -1});
        tl.connect('new-frame', () => {
            if (this.rows[this.active]?._r?.live === live && this._liveFrame())
                return;
            tl.stop();
            if (live.tl === tl)
                live.tl = null;
        });
        live.tl = tl;
        tl.start();
    }

    // Moves a row to active (1) or rest (0), on a spring unless motion is off.
    _setRowActive(row, on, animate) {
        const r = row._r;
        if (!r)
            return;
        r.tl?.stop();
        r.tl = null;
        r.on = on;
        if (on && !r.live)
            this._buildLive(row, animate && !this.reduced && this.mapped);
        const from = r.v, to = on ? 1 : 0;
        const finish = () => {
            r.tl = null;
            if (!on && r.live) {
                r.live.tl?.stop();
                r.live.actor.destroy();
                r.live = null;
                this._applyRow(row, 0);
            }
        };
        if (!animate || this.reduced || !this.mapped) {
            this._applyRow(row, to);
            finish();
            return;
        }
        r.tl = tween(this, on ? SPRINGS.line : SPRINGS.settle, k => this._applyRow(row, lerp(from, to, k)), finish);
    }

    // ----- scrolling -------------------------------------------------------------------------------------------------
    // Top of row k, when line i is the active one.
    _offsetFor(k, i) {
        return PAD_Y + this.prefix[k] + (i >= 0 && k > i ? this.actH[i] - this.restH[i] : 0);
    }

    _linesHFor(i) {
        return this.linesH + (i >= 0 && i < this.actH.length ? this.actH[i] - this.restH[i] : 0);
    }

    // Lowest scroll offset: the last line sits fully above the controls. Zero if everything fits.
    get _scrollMin() {
        return this._scrollMinFor(this.active);
    }

    _scrollMinFor(i) {
        return Math.min(0, this.viewH - (this._linesHFor(i) + 2 * PAD_Y));
    }

    // The list starts at the top. The active line stays where it is until it reaches the centre, then the list follows
    // and keeps it there, until the last line has come fully into view.
    _targetFor(i) {
        if (!this.prefix.length || this.plain)
            return 0;
        const k = Math.max(0, i);
        const h = i >= 0 ? this.actH[k] : this.restH[k];
        return Math.round(Math.max(this._scrollMinFor(i), Math.min(0, this.viewH / 2 - (this._offsetFor(k, i) + h / 2))));
    }

    _setScroll(y, animate) {
        this.scrollY = y;
        this._updateFade();
        this.scrollTl?.stop();
        this.scrollTl = null;
        this.column.remove_transition('translation-y');
        if (!animate || this.reduced || !this.mapped) {
            this.column.translation_y = y;
            return;
        }
        const from = this.column.translation_y;
        this.scrollTl = tween(this, SPRINGS.scroll, k => {
            this.column.translation_y = lerp(from, y, k);
        }, () => {
            this.scrollTl = null;
        });
    }

    _onScroll(event) {
        const dir = event.get_scroll_direction();
        let d = 0;
        if (dir === Clutter.ScrollDirection.UP)
            d = 48;
        else if (dir === Clutter.ScrollDirection.DOWN)
            d = -48;
        else if (dir === Clutter.ScrollDirection.SMOOTH)
            d = -event.get_scroll_delta()[1] * 32;
        if (!d)
            return Clutter.EVENT_PROPAGATE;
        if (!this.prefix.length)
            return Clutter.EVENT_PROPAGATE;
        this.scrollTl?.stop();
        this.scrollTl = null;
        this.scrollY = Math.min(0, Math.max(this._scrollMin, this.scrollY + d));
        this.column.translation_y = this.scrollY;
        this._updateFade();
        this.userScrollUntil = Date.now() + USER_SCROLL_HOLD;
        return Clutter.EVENT_STOP;
    }

    _opacityFor(k, cur) {
        const d = k - cur;
        return cur < 0 ? OPACITY.near : d === 0 ? OPACITY.active : Math.abs(d) === 1 ? OPACITY.near : d < 0 ? OPACITY.past : OPACITY.far;
    }

    // Every row, not only those near the change: before the first line they're all bright, and a seek passes over many.
    _restyle(cur) {
        this.rows.forEach((row, k) => {
            const o = this._opacityFor(k, cur);
            if (row._r.shade === o)
                return;
            row._r.shade = o;
            row.remove_transition('opacity');
            if (this.reduced || !this.mapped)
                row.opacity = o;
            else
                row.ease({opacity: o, duration: 260, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        });
    }

    // Called every tick, with the song time and when (monotonic us) it was read. Cheap unless the line changed or a
    // word started.
    // over: the line has probably been sung and the next is a while off. It goes back to rest where it is, and stays bright
    // to mark the place.
    update(i, tMs, atUs = GLib.get_monotonic_time(), over = false) {
        // Whether the song is moving, so frames between ticks can run ahead of the last tick, and pauses hold still.
        const moving = tMs > this.lastT && tMs - this.lastT < 1000;
        // The position clock firms up its estimate as the player answers, so a tick can land a few ms off the line the
        // frames were following: a small difference is eased out (over a tenth of a second or so), not stepped.
        const was = moving && this.clockMoving ? this._songAt(atUs) : tMs;
        this.skew = Math.abs(was - tMs) < 120 ? was - tMs : 0;
        this.clockMoving = moving;
        this.lastT = tMs;
        this.lastTAt = atUs;
        if (this.plain || !this.rows.length)
            return;
        const wasOver = this.over;
        this.over = over;
        if (i !== this.active) {
            const prev = this.active;
            if (this.rows[prev]?._r?.on)
                this._setRowActive(this.rows[prev], false, true);
            this.active = i;
            if (i >= 0 && !over)
                this._setRowActive(this.rows[i], true, true);
            this._restyle(i);
            if (Date.now() >= this.userScrollUntil)
                this._setScroll(this._targetFor(i), true);
            else
                this._updateFade();
        } else {
            if (over !== wasOver && i >= 0)
                this._setRowActive(this.rows[i], !over, true);
            if (this.userScrollUntil && Date.now() >= this.userScrollUntil) {
                this.userScrollUntil = 0;
                this._setScroll(this._targetFor(i), true);
            }
        }
        if (i >= 0)
            this._kickLive();
    }

    // Jump without animation, for opening.
    snapTo(i) {
        if (this.plain) {
            this.active = i;
            return;
        }
        for (let k = 0; k < this.rows.length; k++) {
            const row = this.rows[k];
            if (k !== i && row._r.v !== 0)
                this._setRowActive(row, false, false);
            row.remove_transition('opacity');
            row.opacity = row._r.shade = this._opacityFor(k, i);
        }
        this.active = i;
        if (i >= 0 && this.rows[i]) {
            const row = this.rows[i];
            this._setRowActive(row, !this.over, false);
            this._kickLive();
        }
        this.userScrollUntil = 0;
        this._setScroll(this._targetFor(i), false);
    }

    // Rows get exact heights, so the allocation only needs checking against the scroll position.
    syncToAllocation() {
        if (this.plain || !this.rows.length || !this.mapped || Date.now() < this.userScrollUntil || this.scrollTl)
            return;
        const target = this._targetFor(this.active);
        if (Math.abs(this.column.translation_y - target) > 0.5)
            this._setScroll(target, true);
    }

    get contentHeight() {
        if (!this.rows.length)
            return 0;
        // Room for whichever line is the biggest when active, so the card doesn't change size as the song goes.
        const grow = this.plain ? 0 : Math.max(0, ...this.actH.map((h, k) => h - this.restH[k]));
        return this.linesH + grow + 2 * PAD_Y;
    }

    // Where an active row's text lands, relative to this view. For the shared-element transition.
    activeRect(i) {
        if (i < 0 || !this.prefix.length || this.plain)
            return null;
        return {x: PX, y: this._targetFor(i) + this._offsetFor(i, i) + this.look.gap, w: this._textW, h: this.rows[i]._r.actTextH};
    }

    // One row at most is ever hidden, the one the shared element stands in for: hiding another shows the last one again.
    setRowHidden(i, hidden) {
        const set = (k, o) => {
            const r = this.rows[k]?._r;
            if (r)
                r.inner.opacity = o;
        };
        if (hidden && this.hiddenRow >= 0 && this.hiddenRow !== i)
            set(this.hiddenRow, 255);
        set(i, hidden ? 0 : 255);
        if (hidden)
            this.hiddenRow = i;
        else if (this.hiddenRow === i)
            this.hiddenRow = -1;
    }
});
