// Sets org.gnome.desktop.interface accent-color from the album art, and always puts the user's own back.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {pickAccent} from '../lib/palette.js';

const SETTLE_MS = 1200;   // skipping through a playlist shouldn't re-theme the desktop every time

export class AccentController {
    constructor(settings) {
        this.settings = settings;
        this.iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.supported = this.iface.settings_schema.has_key('accent-color');
        this.timer = 0;
        this.ours = null;
        this.pending = null;
        if (!this.supported)
            return;
        // saved-accent survives a crash or a logout that skipped disable(). Found non-empty, it's still the user's own.
        const saved = settings.get_string('saved-accent');
        this.original = saved || this.iface.get_string('accent-color');
        this.changedId = this.iface.connect('changed::accent-color', () => this._onExternalChange());
        this.toggleId = settings.connect('changed::accent-from-art', () => this._onToggle());
    }

    get enabled() {
        return this.supported && this.settings.get_boolean('accent-from-art');
    }

    _onExternalChange() {
        const v = this.iface.get_string('accent-color');
        if (v === this.ours)
            return;
        // The user picked a colour while we were active. That's their new own colour; the next track still follows art.
        this.original = v;
        if (this.settings.get_string('saved-accent'))
            this.settings.set_string('saved-accent', v);
    }

    _onToggle() {
        if (!this.enabled) {
            this._cancelPending();
            this.restore();
        } else if (this.lastAnalysis) {
            this.apply(this.lastAnalysis);
        }
    }

    _cancelPending() {
        if (this.timer)
            GLib.source_remove(this.timer);
        this.timer = 0;
    }

    apply(analysis) {
        this.lastAnalysis = analysis;
        if (!this.enabled)
            return;
        this._cancelPending();
        this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this.timer = 0;
            this._write(pickAccent(analysis, this.ours));
            return GLib.SOURCE_REMOVE;
        });
    }

    _write(value) {
        if (!this.settings.get_string('saved-accent'))
            this.settings.set_string('saved-accent', this.original);
        this.ours = value;
        if (this.iface.get_string('accent-color') !== value)
            this.iface.set_string('accent-color', value);
    }

    restore() {
        if (!this.supported)
            return;
        const saved = this.settings.get_string('saved-accent');
        if (saved) {
            this.ours = saved;
            if (this.iface.get_string('accent-color') !== saved)
                this.iface.set_string('accent-color', saved);
            this.settings.set_string('saved-accent', '');
        }
        this.ours = null;
    }

    destroy() {
        this._cancelPending();
        if (!this.supported)
            return;
        this.iface.disconnect(this.changedId);
        this.settings.disconnect(this.toggleId);
        this.restore();
    }
}
