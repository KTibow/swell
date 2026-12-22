// The pill and the card are one object. A single rounded shape, drawn by the Swell shader, lives above the panel.
// Hovering grows the shape in place from its pill rectangle to its card rectangle (a container transform), the card's
// content scaled to the shape as it grows; closing, the card's content fades where it is and the pill's label slides in.
// See OPEN_MS below.
//
//   slot (in the panel)    reserves the pill's width, takes keyboard focus; draws nothing
//   chrome                 tracked by LayoutManager so fullscreen hides it; visibility is its alone
//   └ surface              hover target. Pill rect at rest, card rect while morphing or open
//     ├ bg                 the look
//     ├ pillContent        lyric or title; clips and scrolls long lines
//     ├ card               header (art, names, skip and more), LyricsView, seek bar, the more sheet. Laid out once at
//     │                    full size, then scaled, clipped and faded. Playback toggles with a click anywhere that isn't a
//     │                    control
//     └ fly                the active lyric line while the card opens, growing from the pill's text size in its row
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {EdgeFadeEffect, makeEffect} from './swellEffect.js';
import {LyricsView} from './lyricsView.js';
import {SEEK_HELD, SeekBar} from './seekBar.js';
import {PillLine} from './pillLine.js';
import {WordFonts} from './wordFonts.js';
import {slowDown, spring, tween} from './motion.js';

const CARD_W = 400, CARD_H = 500, CARD_R = 24, MARGIN = 8, SHADOW_M = 18;
const HEADER_H = 66, FOOTER_H = 60;   // card rows; the lyric area takes what its content needs, up to CARD_H
const INTENT_MS = 70, GRACE_MS = 200;
const CARD_ART = 44;
const PILL_PAD = 12;
const FLY_BLEED = 40;   // room around the flying line's box for ink that overhangs it
const LABEL_PILL_FONT = 13;
const PAUSED_LYRICS = 150;   // lyrics opacity while paused: still readable, clearly not moving

const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
};
// cubic-bezier(x1, y1, x2, y2) as a function of x, solved by bisection on the x polynomial.
function bezier(x1, y1, x2, y2) {
    const at = (t, a, b) => 3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
    return x => {
        if (x <= 0)
            return 0;
        if (x >= 1)
            return 1;
        let lo = 0, hi = 1;
        for (let i = 0; i < 16; i++) {
            const t = (lo + hi) / 2;
            if (at(t, x1, x2) < x)
                lo = t;
            else
                hi = t;
        }
        return at((lo + hi) / 2, y1, y2);
    };
}
// Material 3's emphasized easing (before Expressive), and its decelerate half for things arriving.
const emphasized = bezier(0.2, 0, 0, 1);
const emphasizedDecel = bezier(0.05, 0.7, 0.1, 1);
// How the pill becomes the card and back: everything on one curve, e, decelerating hard into where it's going, so
// nothing lags or runs ahead of the shape's edge. The shape is a rectangle between the pill's and the card's, its top
// corner on the pill's side staying put; the card's content is scaled to the shape's width from that corner, its seek
// bar riding the bottom edge. The close is staged as the pill arriving rather than the card un-opening, in fractions of
// its own time: the card's content fades out where it is (CLOSE_FADE) under the shape settling onto the pill, and the
// pill's label fades in (CLOSE_PILL), sliding in the way the shape travels from part of the way to its moving edges.
const OPEN_MS = 400, CLOSE_MS = 300;
const CLOSE_FADE = [0, 0.15], CLOSE_PILL = [0.1, 0.45];
const SLIDE = 0.5;
const fmtTime = s => {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};

// ClutterText can lay new text out with the previous markup's attributes: spans land on the wrong bytes, which dims
// the wrong words and can split a multibyte character into a tofu box. Setting it again with the text unchanged
// refreshes the attributes.
function setNewMarkup(clutterText, markup) {
    clutterText.set_markup(markup);
    clutterText.set_markup(markup);
}

const Slot = GObject.registerClass(
class Slot extends PanelMenu.Button {
    _init(name) {
        super._init(0.5, name, true);
        this.add_style_class_name('swell-slot');
        this.remove_style_class_name('panel-button');
    }
});

const CLICK_SLOP = 8;
const byKeyboard = () => {
    const t = Clutter.get_current_event()?.type();
    return t === Clutter.EventType.KEY_PRESS || t === Clutter.EventType.KEY_RELEASE;
};
const PAN_SAVING_S = 0.05;
const PAN_SMOOTH_S = 0.16;                // how quickly pill text catches up with where the line says it should be
const CENTRE_SMOOTH_S = 0.4;              // how quickly centred pill text follows its line's width

export class PillUI {
    // look: one of ui/looks.js. handlers: onPlayPause, onNext, onPrevious, onSeekUs(us), onVisibilityChanged(bool), gettext
    constructor(extension, look, h) {
        this.ext = extension;
        this.h = h;
        this._ = h.gettext;
        this.signals = [];
        this.pillW = 300;
        this.pillH = 24;
        this.p = 0;
        this.morphTarget = 0;
        this.timeline = null;
        this.warm = false;       // the card is laid out, unseen, for an open that may come (_warmUp)
        this.pinned = false;
        this.hoverTimer = 0;
        this.graceTimer = 0;
        this.escAction = 0;
        this.dragging = false;
        this.shown = false;
        this.track = null;
        this.lyrics = null;
        this.lengthUs = 0;
        this.positionUs = 0;
        this.activeIndex = -1;
        this.pillKey = null;
        this.pillMarkup = '';
        this.reduced = !St.Settings.get().enable_animations;

        this._buildActors(look);
        this._connectHover();
        this._connectClickToPause();
        this._syncGeometry();

        this._on(St.Settings.get(), 'notify::enable-animations', () => {
            this.reduced = !St.Settings.get().enable_animations;
            this.lyricsView.reduced = this.slider.reduced = this.reduced;
        });
        this.lyricsView.reduced = this.slider.reduced = this.reduced;
        this._on(Main.layoutManager, 'monitors-changed', () => this._syncGeometry());
        // The slot's own allocation doesn't change when the box holding it moves, say when an indicator appears,
        // so follow every ancestor up to the panel's box, which is what moves when the panel changes monitors.
        for (let a = this.slot; a; a = a.get_parent()) {
            this._on(a, 'notify::allocation', () => this._syncGeometry());
            if (a === Main.layoutManager.panelBox)
                break;
        }
        // On a monitor with another scale, the background's effect would go on using the texture it made for the old one,
        // drawn too big or too small: repainting only the effect doesn't make a new one, redrawing the actor does.
        this._on(this.bg, 'resource-scale-changed', () => {
            this.bg.queue_redraw();
            this._syncGeometry();
        });
        this._on(this.chrome, 'notify::visible', () => this.h.onVisibilityChanged?.(this.chrome.visible));
        this._on(global.display, 'accelerator-activated', (d, action) => {
            if (action === this.escAction && this.escAction)
                this.close();
        });
        // Ctrl+Alt+Tab -> Top Bar reaches the slot. Focus shows on the pill; Enter or Space opens the card.
        // The ring is for keyboard users only. Focus that lands here any other way (a menu handing it over as the pointer
        // crosses the panel, say) gets no ring, and the pointer arriving takes the ring away.
        this.slot.connect('key-focus-in', () => {
            if (byKeyboard())
                this.focusRing.show();
        });
        this.slot.connect('key-focus-out', () => this.focusRing.hide());
        this.slot.connect('key-press-event', (a, e) => this._onSlotKey(e));
    }

    get visibleToUser() {
        return this.shown && !this.locked && this.chrome.visible;
    }

    // Swell stays on through a screen lock so songs keep preparing, and nothing of it shows there.
    setLocked(locked) {
        if (this.locked === !!locked)
            return;
        this.locked = !!locked;
        if (locked)
            this.close();
        this.surface.visible = this.shown && !locked;
        this.slot.visible = this.shown && !locked;
    }

    _on(obj, sig, fn) {
        this.signals.push([obj, obj.connect(sig, fn)]);
    }

    _buildActors(look) {
        this.slot = new Slot(this._('Music pill'));
        this.slot.set_y_align?.(Clutter.ActorAlign.CENTER);
        Main.panel.addToStatusArea(this.ext.uuid, this.slot, 0, 'right');

        this.chrome = new St.Widget({layout_manager: new Clutter.FixedLayout(), width: 0, height: 0});
        Main.layoutManager.addChrome(this.chrome, {trackFullscreen: true});
        // Above the panel, below dialogs, the on-screen keyboard and the lock screen.
        Main.layoutManager.uiGroup.set_child_above_sibling(this.chrome, Main.layoutManager.panelBox);

        this.surface = new St.Widget({
            layout_manager: new Clutter.FixedLayout(), reactive: true, track_hover: true, visible: false,
            accessible_name: this._('Music pill'),
        });
        this.chrome.add_child(this.surface);

        this.bg = new St.Widget({style: 'background-color: black;'});
        this.setLook(look);
        this.surface.add_child(this.bg);

        this.pillContent = new St.Widget({layout_manager: new Clutter.FixedLayout(), clip_to_allocation: true});
        this.pillContent.set_pivot_point(0.5, 0.5);
        this.pillFade = new EdgeFadeEffect();
        this.pillContent.add_effect(this.pillFade);
        // Its own fonts: the pill's line goes through a font a frame while a word is sung, like the card's live words.
        this.pillFonts = new WordFonts(() => global.stage.get_pango_context());
        this.labelA = new PillLine(this.pillFonts);
        this.labelB = new PillLine(this.pillFonts);
        this.labelB.opacity = 0;
        this.pillContent.add_child(this.labelA);
        this.pillContent.add_child(this.labelB);
        this.surface.add_child(this.pillContent);

        this._buildCard();

        this.focusRing = new St.Widget({style_class: 'swell-focus-ring', visible: false});
        this.surface.add_child(this.focusRing);
        this.fly = new St.Label({style_class: 'swell-fly-lyric', visible: false, pivot_point: new Graphene.Point({x: 0, y: 0})});
        this.fly.clutter_text.line_wrap = true;
        this.fly.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this.surface.add_child(this.fly);
    }

    // The pill line's resource scale: a sung word's rise is in device pixels.
    get pillScale() {
        return this.labelA.scale;
    }

    _button(icon, onClick, cls = '') {
        const b = new St.Button({style_class: `swell-transport ${cls}`, can_focus: true, child: new St.Icon({icon_name: icon})});
        b.connect('clicked', onClick);
        return b;
    }

    // The card, top to bottom: art and names with the few controls a click-anywhere card still needs (skip back, skip,
    // and "more") at the top right; the lyrics; one thin seek row. Play and pause is the whole card.
    _buildCard() {
        const _ = this._;
        this.card = new St.BoxLayout({style_class: 'swell-card', orientation: Clutter.Orientation.VERTICAL, visible: false, reactive: false});
        const header = new St.BoxLayout({style: 'padding: 12px 10px 10px 12px; spacing: 12px;', height: HEADER_H});
        this.art = new St.Widget({style_class: 'swell-art', width: CARD_ART, height: CARD_ART, visible: false, y_align: Clutter.ActorAlign.CENTER});
        header.add_child(this.art);
        const names = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        this.titleLabel = new St.Label({style_class: 'swell-title'});
        this.titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.artistLabel = new St.Label({style_class: 'swell-artist'});
        this.artistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        names.add_child(this.titleLabel);
        names.add_child(this.artistLabel);
        header.add_child(names);
        const controls = new St.BoxLayout({style_class: 'swell-controls', y_align: Clutter.ActorAlign.CENTER});
        this.prevBtn = this._button('media-skip-backward-symbolic', () => this.h.onPrevious(), 'swell-mini');
        this.nextBtn = this._button('media-skip-forward-symbolic', () => this.h.onNext(), 'swell-mini');
        this.moreBtn = this._button('view-more-symbolic', () => this.toggleSheet(), 'swell-mini');
        this.prevBtn.accessible_name = _('Previous track');
        this.nextBtn.accessible_name = _('Next track');
        this.moreBtn.accessible_name = _('More');
        for (const b of [this.prevBtn, this.nextBtn, this.moreBtn])
            controls.add_child(b);
        header.add_child(controls);
        this.card.add_child(header);

        // The lyrics, with the more sheet able to cover them.
        const middle = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        this.middle = middle;
        this.lyricsView = new LyricsView(ms => this.h.onSeekUs(ms * 1000));
        const lyricsBox = new St.Bin({child: this.lyricsView, y_expand: true, x_expand: true, style: 'padding: 0 6px;'});
        middle.add_child(lyricsBox);
        this._buildSheet();
        // At the top of the lyric area: BinLayout would centre it.
        // While the sheet is open its holder catches clicks on the hidden lyrics below it: they close the sheet, not seek.
        const sheetHolder = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
        sheetHolder.add_child(this.sheet);
        const shut = () => {
            if (this.sheetWanted)
                this.toggleSheet(false);
            return Clutter.EVENT_STOP;
        };
        // Only the release is taken. From GNOME 49, St.Button is a gesture, and stopping the press (or a touch's begin or
        // update) in any parent cancels it: the button lights up and never clicks.
        sheetHolder.connect('button-release-event', shut);
        sheetHolder.connect('touch-event', (a, e) => (e.type() === Clutter.EventType.TOUCH_END ? shut() : Clutter.EVENT_PROPAGATE));
        this.sheetHolder = sheetHolder;
        middle.add_child(sheetHolder);
        this.card.add_child(middle);

        // The seek bar takes the whole bottom band, edge to edge less the card's corners: all of it is the target.
        // The held bar's ends sit concentric with the card's corners: inset by the corner radius less half its height.
        const side = CARD_R - SEEK_HELD / 2;
        const foot = new St.BoxLayout({style: `padding: ${FOOTER_H - 2 * CARD_R}px ${side}px 0 ${side}px;`, height: FOOTER_H});
        this.foot = foot;
        this.slider = new SeekBar();
        this.slider.x_expand = this.slider.y_expand = true;
        this.slider.y_align = Clutter.ActorAlign.FILL;
        this.slider.accessible_name = _('Position');
        this.sliderChanged = this.slider.connect('notify::value', () => this._onSliderValue());
        this.slider.connect('drag-begin', () => {
            this.dragging = true;
        });
        this.slider.connect('drag-end', () => {
            this.dragging = false;
            this._commitSeek();
            if (!this.pointerInside && !this.pinned)
                this._scheduleClose();
        });
        foot.add_child(this.slider);
        this.card.add_child(foot);

        this.surface.add_child(this.card);
        global.focus_manager.add_group(this.card);
        this.card.connect('key-press-event', (a, e) => this._onCardKey(e));

        // What a click on the card did, shown for a moment in the middle of it.
        this.tapIcon = new St.Icon({style_class: 'swell-tap', icon_name: 'media-playback-pause-symbolic', visible: false,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5})});
        this.surface.add_child(this.tapIcon);
    }

    // Behind the "more" button: where the lyrics came from, and the way to Settings.
    // A sheet over the lyrics rather than a menu, so it lives inside the card and closes with it.
    _buildSheet() {
        const _ = this._;
        this.sheet = new St.BoxLayout({style_class: 'swell-sheet', orientation: Clutter.Orientation.VERTICAL, reactive: true,
            visible: false, x_expand: true, pivot_point: new Graphene.Point({x: 0.9, y: 0})});
        // Clicks on the sheet are the sheet's: they don't fall through to play and pause. Presses pass, as above.
        this.sheet.connect('button-release-event', () => Clutter.EVENT_STOP);
        this.sheet.connect('touch-event', (a, e) => (e.type() === Clutter.EventType.TOUCH_END));
        this.sheetSource = new St.Label({style_class: 'swell-sheet-text'});
        this.sheetSource.clutter_text.line_wrap = true;
        this.sheet.add_child(this.sheetSource);
        const box = new St.BoxLayout({style: 'spacing: 12px;', x_expand: true, x_align: Clutter.ActorAlign.START});
        box.add_child(new St.Icon({icon_name: 'preferences-system-symbolic', style_class: 'swell-sheet-icon', y_align: Clutter.ActorAlign.CENTER}));
        box.add_child(new St.Label({text: _('Swell settings'), y_align: Clutter.ActorAlign.CENTER}));
        this.settingsItem = new St.Button({style_class: 'swell-sheet-item', child: box, can_focus: true, x_expand: true});
        this.settingsItem.connect('clicked', () => {
            this.close();
            try {
                this.ext.openPreferences();
            } catch (e) {
                console.warn(`Swell: ${e.message}`);
            }
        });
        this.sheet.add_child(this.settingsItem);
    }

    get sheetOpen() {
        return this.sheet.visible && this.sheetWanted;
    }

    toggleSheet(open = !this.sheetWanted) {
        const _ = this._;
        this.sheetWanted = open;
        this.sheetTl?.stop();
        this.sheetTl = null;
        this.moreBtn.checked = open;
        this.sheetHolder.reactive = open;
        if (open) {
            this.sheetSource.text = this.sourceText || _('No lyrics for this song yet.');
            this.sheet.show();
        }
        const from = this.sheetK ?? 0, to = open ? 1 : 0;
        const apply = k => {
            this.sheetK = k;
            this.sheet.opacity = Math.round(255 * clamp01(k * 1.4));
            const sc = lerp(0.92, 1, k);
            this.sheet.set_scale(sc, sc);
            this.sheet.translation_y = lerp(-10, 0, k);
            this.lyricsView.opacity = Math.round(lerp(this.playing === false ? PAUSED_LYRICS : 255, 0, clamp01(k)));
        };
        const done = () => {
            this.sheetTl = null;
            if (!this.sheetWanted)
                this.sheet.hide();
        };
        if (this.reduced || !this.sheet.mapped && !open) {
            apply(to);
            done();
            return;
        }
        this.sheetTl = tween(this.sheet, open ? {w: 22, zeta: 0.62} : 140, k => apply(lerp(from, to, k)), done);
        if (open && this.morphTarget === 1 && byKeyboard())
            this.settingsItem.grab_key_focus();
    }

    // ----- geometry ------------------------------------------------------------------------------------------------
    // Allocation signals fire mid-layout, where moving other actors is not allowed. Do it just before the next redraw.
    _syncGeometry() {
        if (this.geometryLater)
            return;
        const laters = global.compositor.get_laters();
        this.geometryLater = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.geometryLater = 0;
            this._syncGeometryNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncGeometryNow() {
        const panelH = Main.panel.height || 32;
        this.pillH = Math.max(20, Math.min(32, panelH - 6));
        const [curW] = this.slot.get_size();
        if (curW !== this.pillW)
            this.slot.set_size(this.pillW, panelH);
        // Not laid out yet, or hidden: notify::allocation brings us back here.
        if (!this.slot.has_allocation() || !this.slot.is_mapped())
            return;
        const [sx, sy] = this.slot.get_transformed_position();
        const [sw, sh] = this.slot.get_transformed_size();
        if (![sx, sy, sw, sh].every(Number.isFinite))
            return;
        const pillX = Math.round(sx + Math.max(0, sw - this.pillW));
        const pillY = Math.round(sy + Math.max(0, (sh - this.pillH) / 2));
        this.pillRect = {x: pillX, y: pillY, w: this.pillW, h: this.pillH};

        const mon = this._monitor();
        const cw = Math.min(CARD_W, mon.width - 2 * MARGIN);
        const area = Main.layoutManager.getWorkAreaForMonitor(mon.index);
        const maxH = Math.min(CARD_H, area.height - 2 * MARGIN + (area.y - mon.y));
        const ch = this._wantedHeight(cw, maxH);
        let cx = pillX + this.pillW - cw;
        cx = Math.max(mon.x + MARGIN, Math.min(cx, mon.x + mon.width - MARGIN - cw));
        // Below the panel if it's at the top, above if some extension moved it to the bottom.
        const fromBottom = pillY + this.pillH / 2 > mon.y + mon.height / 2;
        this.anchoredBottom = fromBottom;
        const cy = fromBottom ? Math.max(mon.y + MARGIN, pillY + this.pillH - ch) : pillY;
        this.maxCardH = maxH;
        if (this.cardRect?.w !== cw || this.cardRect?.h !== ch)
            this._layoutCard(cw, ch);
        this.cardRect = {x: cx, y: cy, w: cw, h: ch};
        this._applyFrame();
    }

    _monitor() {
        const i = Main.layoutManager.findIndexForActor(this.slot);
        return Main.layoutManager.monitors[i >= 0 ? i : Main.layoutManager.primaryIndex];
    }

    // As tall as the lyrics need, and never less than square: with few words or none, the visuals are what there is to see.
    _wantedHeight(cw, maxH) {
        return Math.min(maxH, Math.max(cw, HEADER_H + this.lyricsView.contentHeight + FOOTER_H));
    }

    _layoutCard(cw, ch) {
        this.card.set_size(cw, ch);
        this.lyricsView.setGeometry(cw - 12, Math.max(0, ch - HEADER_H - FOOTER_H));
    }

    // Lyrics or a status message arrived: fit the card to them. Eased if the card is open.
    _refitCard() {
        if (!this.cardRect)
            return;
        // Stopped first: with lyrics from the cache right behind the status, one still shrinking hasn't moved yet and looks finished.
        this.fitTimeline?.stop();
        this.fitTimeline = null;
        const target = this._wantedHeight(this.cardRect.w, this.maxCardH ?? CARD_H);
        if (target === this.cardRect.h)
            return;
        const apply = h => {
            this.cardRect.h = h;
            if (this.anchoredBottom)
                this.cardRect.y = this.pillRect.y + this.pillRect.h - h;
            this._layoutCard(this.cardRect.w, h);
            this._applyFrame();
        };
        if (this.p < 1 || this.reduced) {
            apply(target);
            return;
        }
        const from = this.cardRect.h;
        const tl = new Clutter.Timeline({actor: this.surface, duration: 200});
        tl.connect('new-frame', () => apply(Math.round(lerp(from, target, emphasized(tl.get_progress())))));
        tl.connect('completed', () => {
            apply(target);
            this.fitTimeline = null;
        });
        this.fitTimeline = tl;
        tl.start();
    }

    // Applies whichever frame (pill or card) the surface should have for this morph value.
    _applyFrame() {
        if (!this.pillRect || !this.cardRect)
            return;
        const {pillRect: P, cardRect: C} = this;
        const asCard = this.p > 0;
        const frame = asCard ? C : P;
        this.surface.set_position(frame.x, frame.y);
        this.surface.set_size(frame.w, frame.h);
        const ox = P.x - frame.x, oy = P.y - frame.y;
        this.pillIn = {x: ox, y: oy, w: P.w, h: P.h};
        this.pillContent.set_position(ox + PILL_PAD, oy);
        this.pillContent.set_size(Math.max(1, P.w - 2 * PILL_PAD), P.h);
        this._stopPan();
        this._setPillFade(0, 0);
        for (const l of [this.labelA, this.labelB])
            l.set_size(Math.max(1, P.w - 2 * PILL_PAD), P.h);
        this.focusRing.set_position(ox, oy);
        this.focusRing.set_size(P.w, P.h);
        const M = asCard ? SHADOW_M : 0;
        this.bg.set_position(-M, -M);
        this.bg.set_size(frame.w + 2 * M, frame.h + 2 * M);
        this.actorM = M;
        this._applyMorph();
    }

    _applyMorph() {
        const {pillIn: P, cardRect: C, actorM: M} = this;
        if (!P)
            return;
        const e = this.p;
        const x = lerp(P.x, 0, e), y = lerp(P.y, 0, e);
        const w = lerp(P.w, C.w, e), h = lerp(P.h, C.h, e);
        // The card's content, laid out at full size, scaled by s and put at (tx, ty): the shape's top corner on the
        // pill's side, which is where the pill sits on the card.
        const s = Math.min(1, w / C.w);
        const tx = x + w - s * C.w, ty = y;
        // The corner keeps pace with the content's scale, so the seek bar's ends stay concentric with it as it grows.
        const rad = Math.min(h / 2, Math.max(CARD_R * s, lerp(P.h / 2, CARD_R, e)));
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const ef = this.effect, [aw, ah] = this.bg.get_size();
        // The dither's cells are whole pixels of the screen, a size up on the card.
        const cell = Math.max(1, Math.round(lerp(1, 1.5, e) * this.bg.get_resource_scale()));
        ef.set({uRect: [x + M, y + M, w, h], uShape: [e, rad, smooth(0.05, 0.6, e), 1 / scale], uActor: [aw, ah, cell]});
        ef.queue_repaint();

        // text
        const closing = this.closing, ct = this.ct ?? 0;   // ct: how far through the close is in time
        const labelIn = closing ? smooth(CLOSE_PILL[0], CLOSE_PILL[1], ct) : 1 - smooth(0, 0.2, e);
        this.pillContent.opacity = Math.round(255 * labelIn);
        this.pillContent.visible = closing ? labelIn > 0 : e < 0.22;
        // Closing, the label rides SLIDE of the way from its slot to the shape's bottom edge, and across to whichever
        // side edge is moving (the one away from the fixed corner). Those close on the pill on the shape's own curve, so
        // the label comes in the way the shape travels and lands with it; and as the slot and the edges bound the shape,
        // it stays inside it.
        const dl = x - P.x, dr = x + w - P.x - P.w;
        this.pillContent.translation_x = closing ? SLIDE * (Math.abs(dl) > Math.abs(dr) ? dl : dr) : 0;
        this.pillContent.translation_y = closing ? SLIDE * (y + h - P.y - P.h) : 0;
        this.content = {s, tx, ty};
        if (e <= 0) {
            this.card.visible = !!this.warm;
        } else if (closing) {
            // Fading out where it is, under the shape settling onto the pill.
            this.card.visible = true;
            this.card.opacity = Math.round(255 * this.closeFade * (1 - smooth(CLOSE_FADE[0], CLOSE_FADE[1], ct)));
            this._placeContent(1, 0, 0, C.h);
            this.content = {s: 1, tx: 0, ty: 0};
            this.card.set_clip(x, y, w, h);
        } else {
            this.card.visible = true;
            this.card.opacity = Math.round(255 * smooth(0.08, 0.45, e));
            const vh = h / s;   // the shape's height in the card's own units
            this._placeContent(s, tx, ty, vh);
            this.card.set_clip((x - tx) / s, 0, w / s, vh);
            // The foot of the lyrics' room, where the seek bar rides the shape's bottom edge.
            this.content.floor = y + h - s * FOOTER_H;
        }

        this._applyFly(e);
    }

    // Scales and moves the card's content into the shape: the seek bar on its bottom edge, the lyrics between the
    // header and the seek bar, clipped to the room they have.
    _placeContent(s, tx, ty, vh) {
        const C = this.cardRect, full = vh >= C.h - 0.01;
        if (this.card.scale_x !== s)
            this.card.set_scale(s, s);
        this.card.translation_x = tx;
        this.card.translation_y = ty;
        this.foot.translation_y = Math.min(0, vh - C.h);
        if (full) {
            this.middle.remove_clip();
        } else {
            this.middle.set_clip(0, 0, C.w, Math.max(0, vh - FOOTER_H - HEADER_H));
        }
    }

    _applyFly(e) {
        const f = this.flight;
        // Landed: the row takes over the same frame the stand-in goes.
        if (f && e >= 1 && this.morphTarget === 1) {
            this._endFlight();
            return;
        }
        if (!f || e <= 0 || e >= 1) {
            if (this.fly.visible)
                this.fly.hide();
            return;
        }
        if (!this.fly.visible)
            this.fly.show();
        // The line sits in its row, wherever the content has it now, from the first frame, and grows there from the
        // pill's text size a little ahead of the content. Flying it in from the pill drew it over the lines above its
        // row for the first few frames: the open's curve has it most of the way already by the first frame, not all.
        const c = this.content ?? {s: 1, tx: 0, ty: 0};
        const fy = c.ty + c.s * f.to.y;
        const s = lerp(f.fromScale, c.s, 1 - (1 - e) ** 2.5);
        this.fly.set_position(c.tx + c.s * f.to.x, fy);
        this.fly.set_scale(s, s);
        // Clipped where the rows are, so a line that wraps doesn't hang out of the shape over the seek bar while the
        // card is still short.
        if (c.floor !== undefined)
            this.fly.set_clip(-FLY_BLEED, -FLY_BLEED, this.fly.width + 2 * FLY_BLEED, Math.max(0, (c.floor - fy) / s + FLY_BLEED));
        else if (this.fly.has_clip)
            this.fly.remove_clip();
        this.fly.opacity = Math.round(255 * smooth(0, 0.16, e));
    }

    // The active line, as both elements see it, so one label can stand in for both during the morph.
    _prepareFlight() {
        // A flight still in the air (a close that interrupts an open) gives its row back first: the new one may be for
        // another line, or not start at all, and nothing else would show that row's text again.
        this._endFlight();
        const i = this.activeIndex;
        const line = i >= 0 ? this.lyrics?.lines[i] : null;
        // RTL lines hug opposite edges in the pill and the card, so they crossfade instead of flying.
        if (!line || !this.showingLyric || line.rtl)
            return;
        const target = this.lyricsView.activeRect(i);
        if (!target)
            return;
        const [lx, ly] = this.lyricsBoxOrigin();
        const view = this.lyricsView;
        this.fly.set_width(target.w);
        // St.Label takes its alignment from CSS whenever its style is (re)computed, so it's set there, not on the text.
        this.fly.style = `text-align: ${view.flyAlign === Pango.Alignment.CENTER ? 'center' : 'left'};`;
        setNewMarkup(this.fly.clutter_text, view.flightMarkup(line, this.lastT));
        this.flight = {to: {x: lx + target.x, y: ly + target.y}, fromScale: LABEL_PILL_FONT / view.activeSize, line: i};
        this.lyricsView.setRowHidden(i, true);
    }

    lyricsBoxOrigin() {
        // Fixed by the card's layout: header height + the bin's padding.
        return [6, HEADER_H];
    }

    _endFlight() {
        if (this.flight)
            this.lyricsView.setRowHidden(this.flight.line, false);
        this.flight = null;
        this.fly.hide();
    }

    // ----- hover state machine -------------------------------------------------------------------------------------
    // The slot is full panel height and the shape isn't, so slamming the pointer into the top edge lands on the slot.
    _connectHover() {
        this.slot.track_hover = true;
        this.slot.reactive = true;
        this._on(this.surface, 'notify::hover', () => this._onHover());
        this._on(this.slot, 'notify::hover', () => this._onHover());
    }

    // A click anywhere that isn't a control, a lyric line or the seek bar toggles playback. Those handle their own clicks, so
    // only what's left reaches here. The pill and the card are one shape, so this covers both. A press that drags away doesn't count.
    _connectClickToPause() {
        for (const actor of [this.surface, this.slot]) {
            this._on(actor, 'button-press-event', (a, e) => {
                this.pressAt = e.get_button() === Clutter.BUTTON_PRIMARY ? e.get_coords() : null;
                return Clutter.EVENT_PROPAGATE;
            });
            this._on(actor, 'button-release-event', (a, e) => {
                const from = this.pressAt;
                this.pressAt = null;
                if (!from || e.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                const [x, y] = e.get_coords();
                if (Math.hypot(x - from[0], y - from[1]) > CLICK_SLOP)
                    return Clutter.EVENT_PROPAGATE;
                this._userToggled();
                return Clutter.EVENT_STOP;
            });
            // The first tap opens the card, and tapping empty space in it then toggles playback. A finger held down does count as
            // hover, which can open the card before the finger lifts, so what a tap means is settled when it lands.
            this._on(actor, 'touch-event', (a, e) => {
                const type = e.type();
                if (type === Clutter.EventType.TOUCH_BEGIN) {
                    this.touchAt = e.get_coords();
                    this.touchOpens = this.morphTarget === 0;
                    return Clutter.EVENT_PROPAGATE;   // stopping it would cancel the buttons inside (GNOME 49 on)
                }
                if (type !== Clutter.EventType.TOUCH_END || !this.touchAt)
                    return Clutter.EVENT_PROPAGATE;
                const from = this.touchAt, [x, y] = e.get_coords();
                this.touchAt = null;
                if (Math.hypot(x - from[0], y - from[1]) > CLICK_SLOP)
                    return Clutter.EVENT_PROPAGATE;
                if (this.touchOpens) {
                    this.open(true);
                    this._startOutsideWatch();
                } else {
                    this._userToggled();
                }
                return Clutter.EVENT_STOP;
            });
        }
    }

    get pointerInside() {
        return this.surface.hover || this.slot.hover;
    }

    _clearTimer(name) {
        if (this[name]) {
            GLib.source_remove(this[name]);
            this[name] = 0;
        }
    }

    _onHover() {
        if (!this.shown)
            return;
        if (this.pointerInside)
            this.focusRing.hide();
        if (this.pointerInside) {
            this._clearTimer('graceTimer');
            if (this.morphTarget === 1 || this.hoverTimer)
                return;
            const due = GLib.get_monotonic_time() + INTENT_MS * 1000;
            this._warmUp();
            this.hoverTimer = GLib.timeout_add(GLib.PRIORITY_HIGH, INTENT_MS, () => {
                this.hoverTimer = 0;
                if (this.pointerInside)
                    this.open(false, due);
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._clearTimer('hoverTimer');
            this._coolDown();
            if (!this.pinned && !this.dragging)
                this._scheduleClose();
        }
    }

    // Opening for the first time on a line loads its fonts and lays the card out, which takes longer than a frame. That
    // happens as soon as the pointer lands, during the wait that tells a hover from a pass, with the card there but
    // transparent and clipped to nothing, so neither the eye nor the pointer finds it.
    _warmUp() {
        if (this.p !== 0 || this.warm)
            return;
        this.warm = true;
        this._prepareCard();
        this.card.opacity = 0;
        this.card.set_clip(0, 0, 0, 0);
        this.card.visible = true;
    }

    _coolDown() {
        if (!this.warm)
            return;
        this.warm = false;
        if (this.p === 0) {
            this._endFlight();
            this.card.visible = false;
        }
    }

    // The card's text as it is right now: the line being sung, and the stand-in that flies to its row.
    _prepareCard() {
        this.h.onCardOpening?.();
        this.lyricsView.snapTo(this.activeIndex);
        this._prepareFlight();
    }

    _scheduleClose() {
        if (this.graceTimer || this.morphTarget === 0)
            return;
        this.graceTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GRACE_MS, () => {
            this.graceTimer = 0;
            if (!this.pointerInside && !this.pinned && !this.dragging)
                this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _grabEscape() {
        if (this.escAction)
            return;
        const action = global.display.grab_accelerator('Escape', Meta.KeyBindingFlags.NONE);
        if (!action)
            return;      // something else holds Escape right now; the pointer still closes the card
        this.escAction = action;
        Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.ALL);
    }

    _releaseEscape() {
        if (!this.escAction)
            return;
        Main.wm.allowKeybinding(Meta.external_binding_name_for_action(this.escAction), Shell.ActionMode.NONE);
        global.display.ungrab_accelerator(this.escAction);
        this.escAction = 0;
    }

    // asked: when it should have started moving, which on a busy machine is a while before this gets to run.
    open(pinned, asked = GLib.get_monotonic_time()) {
        if (!this.shown)
            return;
        this.pinned = this.pinned || pinned;
        this._clearTimer('graceTimer');
        this._grabEscape();
        if (this.morphTarget === 1)
            return;
        const wasClosed = this.p === 0;
        this.morphTarget = 1;
        if (wasClosed) {
            this.p = 1e-4;
            this.warm = false;
            this._prepareCard();
            this._applyFrame();
        }
        this._animateTo(1, asked);
    }

    close() {
        this._clearTimer('hoverTimer');
        this._clearTimer('graceTimer');
        this.pinned = false;
        this._releaseEscape();
        this._stopOutsideWatch();
        this._coolDown();
        if (global.stage.key_focus && this.surface.contains(global.stage.key_focus)) {
            if (this.focusReturn)
                this.focusReturn.grab_key_focus();
            else
                global.stage.set_key_focus(null);
        }
        this.focusReturn = null;
        if (this.sheetWanted)
            this.toggleSheet(false);
        if (this.morphTarget === 0)
            return;
        this.morphTarget = 0;
        // The close fades the card's content in place, so the line stays in its row to fade with the rest.
        this._endFlight();
        this._animateTo(0);
    }

    _onSlotKey(event) {
        const k = event.get_key_symbol();
        if (k === Clutter.KEY_Return || k === Clutter.KEY_KP_Enter || k === Clutter.KEY_space || k === Clutter.KEY_Down) {
            this.openWithFocus(this.slot);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Keyboard: the user asked to come here, so focus moves in. It goes back where it was on Esc.
    openWithFocus(returnTo = null) {
        this.focusReturn = returnTo;
        this.open(true);
        this._startOutsideWatch();
        // The seek bar: arrows seek, and Space, which it doesn't use, reaches the card and plays or pauses.
        (this.slider.visible ? this.slider : this.moreBtn).grab_key_focus();
    }

    // Pinned (keyboard or touch): closes on a click elsewhere, since there's no pointer leaving.
    _startOutsideWatch() {
        if (this.outsideId)
            return;
        this.outsideId = global.stage.connect('captured-event', (s, e) => {
            const type = e.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            const source = global.stage.get_event_actor(e);
            if (!source || !this.surface.contains(source))
                this.close();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _stopOutsideWatch() {
        if (this.outsideId)
            global.stage.disconnect(this.outsideId);
        this.outsideId = 0;
    }

    _onCardKey(event) {
        const k = event.get_key_symbol();
        if (k === Clutter.KEY_Escape) {
            if (this.sheetWanted) {
                this.toggleSheet(false);
                this.moreBtn.grab_key_focus();
            } else {
                this.close();
            }
            return Clutter.EVENT_STOP;
        }
        if (k === Clutter.KEY_space || k === Clutter.KEY_k) {
            this._userToggled();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Playback toggled from the card: the change it asked for shows when the player confirms it.
    _userToggled() {
        this.tapAt = GLib.get_monotonic_time();
        this.h.onPlayPause();
    }

    _showTap(playing) {
        const C = this.cardRect, icon = this.tapIcon;
        if (!C || this.p < 1 || this.reduced)
            return;
        icon.icon_name = playing ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        const [, w] = icon.get_preferred_width(-1), [, h] = icon.get_preferred_height(-1);
        icon.set_position(Math.round((C.w - w) / 2), Math.round(HEADER_H + (C.h - HEADER_H - FOOTER_H - h) / 2));
        icon.show();
        this.tapTl?.stop();
        this.tapTl = tween(icon, 620, t => {
            const k = spring(t * 0.62, 20, 0.5);
            const sc = lerp(0.6, 1, k) + 0.25 * t;
            icon.set_scale(sc, sc);
            icon.opacity = Math.round(255 * clamp01(t < 0.15 ? t / 0.15 : 1 - (t - 0.4) / 0.6));
        }, () => {
            icon.hide();
            this.tapTl = null;
        });
    }

    // The clock runs from `asked`, so on a busy machine the animation skips ahead and still ends on time.
    _animateTo(target, asked = GLib.get_monotonic_time()) {
        this._stopMorph();
        if (this.reduced) {
            this.closing = false;
            this.p = target;
            this._morphFinished();
            return;
        }
        const start = this.p;
        // Part of the way there (a close that interrupts an open) takes less time, though not proportionally less.
        const dur = Math.max(60, Math.round((target > start ? OPEN_MS : CLOSE_MS) * Math.abs(target - start) ** 0.5));
        const slow = slowDown();
        let late = null;   // the timeline counts from its own first frame, which comes this long after `asked`
        const tl = new Clutter.Timeline({actor: this.surface, duration: Math.round(dur * slow)});
        // A close starting from part-way open (it interrupts an open) fades from what's showing, not from full.
        this.closing = target < start;
        this.ct = 0;
        this.closeFade = this.closing ? this.card.opacity / 255 : 1;
        tl.connect('new-frame', () => {
            late ??= (GLib.get_monotonic_time() - asked) / 1000;
            const el = (tl.get_elapsed_time() + late) / slow;
            this.ct = Math.min(1, el / dur);
            this.p = lerp(start, target, emphasizedDecel(this.ct));
            this._applyMorph();
        });
        tl.connect('completed', () => {
            if (this.timeline === tl) {
                this.timeline = null;
                this.closing = false;
                this.p = target;
                this._morphFinished();
            }
        });
        this.timeline = tl;
        tl.start();
        this.h.onMorphing?.(true);
    }

    _stopMorph() {
        this.timeline?.stop();
        this.timeline = null;
    }

    _morphFinished() {
        this._endFlight();
        this._applyFrame();
        if (this.p === 1) {
            // Layout has now really happened at the card's size.
            const laters = global.compositor.get_laters();
            this.settleLater = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                this.settleLater = 0;
                this.lyricsView.syncToAllocation();
                return GLib.SOURCE_REMOVE;
            });
        }
        this.h.onMorphing?.(this.p > 0);
    }

    // ----- content -------------------------------------------------------------------------------------------------
    setShown(shown) {
        if (shown === this.shown)
            return;
        this.shown = shown;
        this.surface.visible = shown && !this.locked;
        this.slot.visible = shown && !this.locked;
        if (!shown) {
            this._stopMorph();
            this.warm = false;
            this.p = 0;
            this.morphTarget = 0;
            this._endFlight();
            this.pinned = false;
            this._clearTimer('hoverTimer');
            this._clearTimer('graceTimer');
            this._releaseEscape();
            this._stopOutsideWatch();
            this._applyFrame();
        } else {
            this._syncGeometry();
        }
    }

    setWidth(w) {
        this.pillW = w;
        this._syncGeometry();
    }

    setTrack(track) {
        this.track = track;
        this.titleLabel.text = track?.title ?? '';
        this.artistLabel.text = track?.artist ?? '';
        this.lengthUs = (track?.lengthSec ?? 0) * 1e6;
        this.pillKey = null;
        this.slider.visible = this.lengthUs > 0;
        this.slot.accessible_name = track ? `${track.title} — ${track.artist}` : '';
    }

    setArt(uri) {
        // Inline style, not a texture: St loads and caches it asynchronously, and it gets the rounded corners for free.
        this.art.style = uri ? `background-image: url("${uri}");` : '';
        this.art.visible = !!uri;
    }

    setCaps({canSeek, canGoNext, canGoPrevious}) {
        this.canSeek = canSeek;
        this.slider.reactive = canSeek;
        this.prevBtn.reactive = canGoPrevious;
        this.nextBtn.reactive = canGoNext;
        this.prevBtn.opacity = canGoPrevious ? 255 : 90;
        this.nextBtn.opacity = canGoNext ? 255 : 90;
    }

    // Paused, the lyrics dim. A click on the card that caused the change shows its symbol for a moment.
    setPlaying(playing) {
        if (playing === this.playing)
            return;
        const first = this.playing === undefined;
        this.playing = playing;
        if (!first && this.tapAt && GLib.get_monotonic_time() - this.tapAt < 1.5e6)
            this._showTap(playing);
        this.tapAt = 0;
        if (this.sheetWanted)
            return;
        const o = playing ? 255 : PAUSED_LYRICS;
        this.lyricsView.remove_transition('opacity');
        if (this.reduced || first || !this.lyricsView.mapped)
            this.lyricsView.opacity = o;
        else
            this.lyricsView.ease({opacity: o, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    setLyricStyle(name) {
        this.lyricsView.setStyle(name);
        this.pillKey = null;
        this._refitCard();
    }

    setLyrics(model) {
        this.lyrics = model;
        const _ = this._;
        this.activeIndex = -1;
        this.pillKey = null;
        // Where the lyrics came from lives in the more sheet, in words: it's worth knowing when they look wrong,
        // not worth a line on the card all the time.
        if (model.kind === 'synced') {
            this.lyricsView.setLines(model.lines);
            const sync = model.words ? _('Synced word by word') : _('Synced line by line');
            // A prepared song's words may since have been replaced by ones timed by hand on lrclib.
            const ours = model.source === 'sidecar' && !/word sync/.test(model.origin ?? '');
            this.sourceText = ours
                ? `${sync}, ${_('timed on this computer from the song itself.')}` : `${sync}, ${_('from lrclib.net.')}`;
        } else if (model.kind === 'plain') {
            this.lyricsView.setPlain(model.plain);
            this.sourceText = _('Lyrics without timing, from lrclib.net.');
        } else if (model.kind === 'instrumental') {
            this.lyricsView.setPlaceholder(_('Instrumental'));
            this.sourceText = _('lrclib.net lists this song as instrumental.');
        } else if (model.kind === 'pending') {
            this.setLyricsStatus('looking');
        } else {
            this.lyricsView.setPlaceholder(_('No lyrics found for this song'));
            this.sourceText = _('lrclib.net has no lyrics for this song.');
        }
        this._refitCard();
    }

    // While a lookup runs.
    setLyricsStatus(state) {
        const _ = this._;
        this.lyricsView.setPlaceholder(state === 'busy' ? _('lrclib is busy, still trying') : _('Looking for lyrics'));
        this.sourceText = '';
        this._refitCard();
    }

    currentPillLabel() {
        return this.labelFront === 'B' ? this.labelB : this.labelA;
    }

    // Crossfade to new pill text. markup: Pango markup. key says when it's actually different text.
    setPillText(key, markup) {
        if (key === this.pillKey) {
            if (markup !== this.pillMarkup) {
                this.pillMarkup = markup;
                this.currentPillLabel().setMarkup(markup, false);
            }
            return;
        }
        this.pillKey = key;
        this.pillMarkup = markup;
        const out = this.currentPillLabel();
        this.labelFront = this.labelFront === 'B' ? 'A' : 'B';
        const inn = this.currentPillLabel();
        this.pillFonts.trim();
        inn.setMarkup(markup, true);
        try {
            inn.accessible_name = Pango.parse_markup(markup, -1, '\0')[2];
        } catch {
            inn.accessible_name = '';
        }
        inn.translation_x = 0;
        inn.remove_all_transitions();
        out.remove_all_transitions();
        if (this.reduced || !this.pillContent.mapped) {
            inn.opacity = 255;
            inn.translation_y = 0;
            out.opacity = 0;
            return;
        }
        inn.opacity = 0;
        inn.translation_y = 3;
        inn.ease({opacity: 255, translation_y: 0, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        out.ease({opacity: 0, translation_y: -3, duration: 130, mode: Clutter.AnimationMode.EASE_IN_QUAD});
    }

    // Each side fades only while text is hidden past it, and eases in over the first few pixels of that.
    _setPillFade(hiddenLeft, hiddenRight) {
        const w = Math.min(0.08, 14 / Math.max(1, this.pillContent.width));
        const l = w * clamp01(hiddenLeft / 14), r = w * clamp01(hiddenRight / 14);
        if (Math.abs(l - (this.pillFadeL ?? -1)) < 0.0005 && Math.abs(r - (this.pillFadeR ?? -1)) < 0.0005)
            return;
        this.pillFadeL = l;
        this.pillFadeR = r;
        this.pillFade.setFade(l, r, 0, 0);
    }

    // How the line will end up (pillText.js), worked out once for each line.
    pillFit(key, fit) {
        const space = this.pillContent.width, l = this.currentPillLabel(), id = `${key}|${space}|${l.scale}`;
        if (this.fitId !== id) {
            this.fitId = id;
            this.fit = space > 0 ? fit(m => l.measure(m), space) : {width: 0, room: 1};
        }
        return this.fit;
    }

    _placePill(l, x, room, nat) {
        l.setX(x);
        this._setPillFade(-x, nat + x - room);
    }

    // Text that fits is centered. Too-long text starts at the edge and keeps the sung part in view. progress: 0..1.
    // width: how wide the line will be once it's sung, if it's known to grow.
    setPillScroll(progress, rtl = false, width = 0) {
        const l = this.currentPillLabel();
        const nat = l.textW;
        const room = this.pillContent.width;
        const over = nat - room;
        // Sung words trade weight for width, which holds a line's width to within a pixel or so, not exactly. Text that
        // fits follows its centre slowly, to the subpixel, so that drift neither jumps nor shimmies; a new line starts
        // centred.
        const now = GLib.get_monotonic_time();
        if (width) {
            // Centred for how it ends up: what's been sung stays put and only what's still to come makes way.
            this.heldKey = this.pillKey;
            this.centreX = rtl ? (room + width) / 2 - nat : (room - width) / 2;
        } else if (this.heldKey !== this.pillKey || this.reduced) {
            this.heldKey = this.pillKey;
            this.centreX = (room - nat) / 2;
        } else {
            const dt = Math.min(0.5, (now - this.centreAt) / 1e6);
            const to = (room - nat) / 2;
            this.centreX = Math.abs(to - this.centreX) < 0.01 ? to : this.centreX + (to - this.centreX) * (1 - Math.exp(-dt / CENTRE_SMOOTH_S));
        }
        this.centreAt = now;
        if (over <= 0 || this.reduced || !this.pillContent.mapped) {
            this._stopPan();
            const u = smooth(0.12, 0.92, progress);
            this._placePill(l, over <= 0 ? this.centreX : rtl ? -over * (1 - u) : -over * u, room, nat);
            return;
        }
        // The clock moves in ticks and corrections, far too coarse for text this slow. It only sets where the text is heading.
        // Every display frame then glides toward that, at whole-pixel-free positions, so slow text doesn't step.
        const u = smooth(0.12, 0.92, progress);
        this.panTarget = rtl ? -over * (1 - u) : -over * u;
        this.panRoom = room;
        this.panNat = nat;
        if (this.panLabel !== l) {           // a new line starts where it belongs
            this.panLabel = l;
            this.panX = this.panTarget;
            this._placePill(l, this.panX, room, nat);
        }
        this._startPan();
    }

    _startPan() {
        if (this.panTimeline)
            return;
        this.panLast = GLib.get_monotonic_time();
        const tl = new Clutter.Timeline({actor: this.pillContent, duration: 1000, repeat_count: -1});
        tl.connect('new-frame', () => {
            const now = GLib.get_monotonic_time(), dt = Math.min(0.1, (now - this.panLast) / 1e6);
            if (this.panSaving && dt < PAN_SAVING_S)    // saving power: the field is slower, so this can be too
                return;
            this.panLast = now;
            const left = this.panTarget - this.panX;
            this.panX = Math.abs(left) < 0.02 ? this.panTarget : this.panX + left * (1 - Math.exp(-dt / PAN_SMOOTH_S));
            this._placePill(this.panLabel, this.panX, this.panRoom, this.panNat);
        });
        this.panTimeline = tl;
        tl.start();
    }

    _stopPan() {
        this.panTimeline?.stop();
        this.panTimeline = null;
        this.panLabel = null;
    }

    updateClock(positionUs, lineIndex, tMs, playingLine, atUs) {
        this.positionUs = positionUs;
        this.lastT = tMs;
        this.showingLyric = playingLine;
        if (lineIndex !== this.activeIndex) {
            this.activeIndex = lineIndex;
        }
        if (this.p > 0 || this.morphTarget === 1 || this.warm) {
            this.lyricsView.update(lineIndex, tMs, atUs, lineIndex >= 0 && !playingLine);
            if (!this.dragging && !this.sliderBusy)
                this._syncSeekBar();
        }
    }

    _syncSeekBar() {
        const len = this.lengthUs;
        if (len <= 0)
            return;
        const v = clamp01(this.positionUs / len);
        this.updatingSlider = true;
        if (Math.abs(this.slider.value - v) > 0.0005)
            this.slider.value = v;
        this.updatingSlider = false;
        this.slider.follow(v, this.playing && !this.dragging ? 1e6 / len : 0);
        this._syncTimes();
    }

    // While the bar is held, the times show where it would land.
    _syncTimes() {
        const len = this.lengthUs;
        const us = this.dragging && this.pendingSeek !== undefined ? this.pendingSeek * len : this.positionUs;
        const sec = us / 1e6;
        this.slider.setTimes(fmtTime(sec), `-${fmtTime(len / 1e6 - sec)}`);
    }

    _onSliderValue() {
        if (this.updatingSlider)
            return;
        this.pendingSeek = this.slider.value;
        this._syncTimes();
        if (!this.dragging) {
            // keyboard or wheel on the slider
            this.sliderBusy = true;
            this._clearTimer('seekDebounce');
            this.seekDebounce = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                this.seekDebounce = 0;
                this._commitSeek();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _commitSeek() {
        this.sliderBusy = false;
        if (this.pendingSeek === undefined || this.lengthUs <= 0)
            return;
        this.h.onSeekUs(this.pendingSeek * this.lengthUs);
        this.pendingSeek = undefined;
    }

    // ----- the background ---------------------------------------------------------------------------------------------
    // One of ui/looks.js. It gets everything the last one was given.
    setLook(look) {
        const last = this.effect;
        this.effect = makeEffect(look);
        if (last) {
            this.effect.set(last.values);
            this.bg.remove_effect(last);
        }
        this.bg.add_effect(this.effect);
    }

    // values: a moment of the field, by the look's own names.
    setField(values) {
        this.effect.set(values);
        this.effect.queue_repaint();
    }

    // Asks for the field every frame from here on, until onFieldFrame says there's no more of it to come.
    runField() {
        if (this.fieldTl)
            return;
        const tl = new Clutter.Timeline({actor: this.surface, duration: 1000, repeat_count: -1});
        tl.connect('new-frame', () => {
            if (this.h.onFieldFrame())
                return;
            tl.stop();
            this.fieldTl = null;
        });
        this.fieldTl = tl;
        tl.start();
    }

    // {one, two}: five colours each, see bands() in lib/palette.js.
    setBands({one, two}) {
        this.effect.set({one: one.flat(), two: two.flat()});
        this.effect.queue_repaint();
    }

    destroy() {
        if (this.geometryLater)
            global.compositor.get_laters().remove(this.geometryLater);
        this.geometryLater = 0;
        if (this.settleLater)
            global.compositor.get_laters().remove(this.settleLater);
        this.settleLater = 0;
        this._stopMorph();
        this.fieldTl?.stop();
        this.fieldTl = null;
        this._stopPan();
        this.fitTimeline?.stop();
        this.fitTimeline = null;
        this.sheetTl?.stop();
        this.tapTl?.stop();
        this._clearTimer('hoverTimer');
        this._clearTimer('graceTimer');
        this._clearTimer('seekDebounce');
        this._releaseEscape();
        this._stopOutsideWatch();
        for (const [o, id] of this.signals)
            o.disconnect(id);
        this.signals = [];
        global.focus_manager.remove_group(this.card);
        Main.layoutManager.removeChrome(this.chrome);
        this.chrome.destroy();
        this.slot.destroy();
    }
}
