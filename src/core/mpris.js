// MPRIS: every player on the bus, and which one the pill follows. Async D-Bus only.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PREFIX = 'org.mpris.MediaPlayer2.';
const PATH = '/org/mpris/MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';
const ROOT = 'org.mpris.MediaPlayer2';
const PROPS = 'org.freedesktop.DBus.Properties';
// playerctld re-exports other players. Following it would double every one of them.
const IGNORED = /^org\.mpris\.MediaPlayer2\.playerctld/;
// Media forwarded from a phone or another computer. Identity is the remote app's name, so only the bus name tells.
const FORWARDED = /^org\.mpris\.MediaPlayer2\.(?:Valent|kdeconnect)(?:\.|$)/i;
// e.g. phone widgets that publish a date as the artist
const NOT_A_NAME = /^\d{4}-\d{2}-\d{2}$/;

const unpackArtist = a => (Array.isArray(a) ? a.join(', ') : a ? String(a) : '');

class Player {
    constructor(manager, name) {
        this.manager = manager;
        this.name = name;
        this.bus = Gio.DBus.session;
        this.status = 'Stopped';
        this.rate = 1;
        this.canSeek = false;
        this.canGoNext = false;
        this.canGoPrevious = false;
        this.canPlay = true;
        this.canPause = true;
        this.identity = '';
        this.forwarded = FORWARDED.test(name);
        this.everPlayed = false;
        this.metadata = {};
        this.lastActive = 0;
        this.ready = false;
        this.cancellable = new Gio.Cancellable();
        this.subs = [
            this.bus.signal_subscribe(name, PROPS, 'PropertiesChanged', PATH, null, Gio.DBusSignalFlags.NONE,
                (c, s, p, i, n, params) => this._onProps(params)),
            this.bus.signal_subscribe(name, PLAYER, 'Seeked', PATH, null, Gio.DBusSignalFlags.NONE,
                (c, s, p, i, n, params) => {
                    const [pos] = params.deepUnpack();
                    this.manager.notifySeeked(this, Number(pos), GLib.get_monotonic_time());
                }),
        ];
        this._loadAll();
    }

    destroy() {
        this.cancellable.cancel();
        this.subs.forEach(id => this.bus.signal_unsubscribe(id));
        this.subs = [];
        if (this.metaTimer) {
            GLib.source_remove(this.metaTimer);
            this.metaTimer = 0;
        }
    }

    _loadAll() {
        this.bus.call(this.name, PATH, PROPS, 'GetAll', new GLib.Variant('(s)', [PLAYER]), null,
            Gio.DBusCallFlags.NONE, 5000, this.cancellable, (c, res) => {
                try {
                    const [all] = c.call_finish(res).recursiveUnpack();
                    this._apply(all);
                    this.ready = true;
                    this._loadIdentity();
                } catch (e) {
                    // The player vanished, or never implemented the Player interface. Either way it isn't selectable.
                }
            });
    }

    _loadIdentity() {
        this.bus.call(this.name, PATH, PROPS, 'Get', new GLib.Variant('(ss)', [ROOT, 'Identity']), null,
            Gio.DBusCallFlags.NONE, 2000, this.cancellable, (c, res) => {
                try {
                    const [v] = c.call_finish(res).deepUnpack();
                    this.identity = String(v.deepUnpack());
                } catch (e) {
                    this.identity = '';
                }
                if (!this.cancellable.is_cancelled()) {
                    this.manager.notifySeen(this);
                    this.manager.reselect();
                }
            });
    }

    _onProps(params) {
        const [iface, changed, invalidated] = params.recursiveUnpack();
        if (iface !== PLAYER)
            return;
        this._apply(changed);
        if (invalidated.length)
            this._loadAll();
        this.manager.reselect();
    }

    _apply(p) {
        if (p.PlaybackStatus !== undefined && p.PlaybackStatus !== this.status) {
            this.status = p.PlaybackStatus;
            if (this.status === 'Playing') {
                this.lastActive = GLib.get_monotonic_time();
                this.everPlayed = true;
            }
            this.manager.notifyStatus(this);
        }
        if (p.Rate !== undefined && Number(p.Rate) > 0 && Number(p.Rate) !== this.rate) {
            this.rate = Number(p.Rate);
            this.manager.notifyRate(this);
        }
        for (const [prop, key] of [['CanSeek', 'canSeek'], ['CanGoNext', 'canGoNext'], ['CanGoPrevious', 'canGoPrevious'],
            ['CanPlay', 'canPlay'], ['CanPause', 'canPause']]) {
            if (p[prop] !== undefined && p[prop] !== this[key]) {
                this[key] = p[prop];
                this.manager.notifyCaps(this);
            }
        }
        if (p.Metadata !== undefined) {
            this.metadata = p.Metadata;
            // Browsers publish metadata a field at a time. Wait for it to settle.
            if (this.metaTimer)
                GLib.source_remove(this.metaTimer);
            this.metaTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                this.metaTimer = 0;
                this.manager.notifyTrack(this);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    get track() {
        const m = this.metadata;
        const title = String(m['xesam:title'] ?? '').trim();
        if (!title)
            return null;
        const artist = unpackArtist(m['xesam:artist']).trim();
        const album = String(m['xesam:album'] ?? '').trim();
        const lengthUs = Number(m['mpris:length'] ?? 0);
        return {
            title, artist, album,
            lengthSec: lengthUs > 0 ? lengthUs / 1e6 : 0,
            artUrl: String(m['mpris:artUrl'] ?? ''),
            url: String(m['xesam:url'] ?? ''),
            trackId: String(m['mpris:trackid'] ?? ''),
            player: this.name,
        };
    }

    // The name a person would recognize, and what hiding and the settings list go by.
    get ignoreKey() {
        return this.identity ? `id:${this.identity}` : this.name;
    }

    get selectable() {
        if (!this.ready || this.track === null || this.status === 'Stopped' || this.manager.isIgnored(this))
            return false;
        if (this.status === 'Playing')
            return true;
        // Paused: only a player that has actually played since login, with something that looks like music.
        return this.everPlayed && !NOT_A_NAME.test(this.track.artist);
    }

    // -> {position, t0, t1}. Sent and received timestamps let the clock account for the round trip.
    getPosition(cancellable) {
        return new Promise((resolve, reject) => {
            const t0 = GLib.get_monotonic_time();
            this.bus.call(this.name, PATH, PROPS, 'Get', new GLib.Variant('(ss)', [PLAYER, 'Position']), null,
                Gio.DBusCallFlags.NONE, 1500, cancellable, (c, res) => {
                    const t1 = GLib.get_monotonic_time();
                    try {
                        const [v] = c.call_finish(res).deepUnpack();
                        resolve({position: Number(v.deepUnpack()), t0, t1});
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _call(method, params = null) {
        this.bus.call(this.name, PATH, PLAYER, method, params, null, Gio.DBusCallFlags.NONE, 3000, this.cancellable,
            (c, res) => {
                try {
                    c.call_finish(res);
                } catch (e) {
                    // Players routinely refuse, say Next at the end of a playlist. Nothing to tell the user.
                }
            });
    }

    playPause() {
        this._call('PlayPause');
    }

    next() {
        this._call('Next');
    }

    previous() {
        this._call('Previous');
    }

    setPosition(us) {
        const id = this.metadata['mpris:trackid'];
        if (id)
            this._call('SetPosition', new GLib.Variant('(ox)', [String(id), Math.round(us)]));
    }
}

export class PlayerManager {
    // isIgnored(player), onSeen(player), handlers: onSelect(player|null), onTrack(player), onStatus(player), onSeeked(player,pos,t), onRate(player), onCaps(player)
    constructor(handlers) {
        this.h = handlers;
        this.players = new Map();
        this.current = null;
        this.bus = Gio.DBus.session;
        this.cancellable = new Gio.Cancellable();
        this.sub = this.bus.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE, (c, s, p, i, n, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(PREFIX) || IGNORED.test(name))
                    return;
                if (oldOwner)
                    this._remove(name);
                if (newOwner)
                    this._add(name);
            });
        this.bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames', null, null,
            Gio.DBusCallFlags.NONE, 5000, this.cancellable, (c, res) => {
                try {
                    const [names] = c.call_finish(res).deepUnpack();
                    names.filter(x => x.startsWith(PREFIX) && !IGNORED.test(x)).forEach(x => this._add(x));
                } catch (e) {
                    // The session bus is gone: the shell has bigger problems.
                }
            });
    }

    destroy() {
        this.cancellable.cancel();
        this.bus.signal_unsubscribe(this.sub);
        for (const p of this.players.values())
            p.destroy();
        this.players.clear();
        this.current = null;
    }

    _add(name) {
        if (!this.players.has(name))
            this.players.set(name, new Player(this, name));
    }

    _remove(name) {
        const p = this.players.get(name);
        if (!p)
            return;
        p.destroy();
        this.players.delete(name);
        if (this.current === p) {
            this.current = null;
            this.reselect();
            if (!this.current)
                this.h.onSelect(null);
        } else {
            this.reselect();
        }
    }

    isIgnored(p) {
        return this.h.isIgnored?.(p) ?? false;
    }

    notifySeen(p) {
        this.h.onSeen?.(p);
    }

    // A local player beats any forwarded one. Among local ones, the one that most recently started playing wins, then
    // the current one if it's only paused, then whichever played last. Forwarded players follow the same order, and only
    // get the pill when nothing local can have it. Nothing that qualifies means no pill.
    reselect() {
        const pick = list => {
            const playing = list.filter(p => p.status === 'Playing').sort((a, b) => b.lastActive - a.lastActive);
            if (playing.length)
                return playing[0];
            if (list.includes(this.current))
                return this.current;
            return [...list].sort((a, b) => b.lastActive - a.lastActive)[0] ?? null;
        };
        const cands = [...this.players.values()].filter(p => p.selectable);
        const next = pick(cands.filter(p => !p.forwarded)) ?? pick(cands.filter(p => p.forwarded));
        if (next !== this.current) {
            this.current = next;
            this.h.onSelect(next);
        }
    }

    get seen() {
        return [...this.players.values()];
    }

    notifySeeked(p, pos, t) {
        if (p === this.current)
            this.h.onSeeked(p, pos, t);
    }

    notifyStatus(p) {
        if (p === this.current)
            this.h.onStatus(p);
    }

    notifyRate(p) {
        if (p === this.current)
            this.h.onRate(p);
    }

    notifyCaps(p) {
        if (p === this.current)
            this.h.onCaps(p);
    }

    notifyTrack(p) {
        this.reselect();
        if (p === this.current)
            this.h.onTrack(p);
    }
}
