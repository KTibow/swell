// Wires the player, the clock, lyrics, the background and the UI together. Nothing exists until enable().
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PositionClock} from './lib/positionClock.js';
import {PrepRunner} from './core/prepRunner.js';
import {blendFields, isField} from './lib/field.js';
import {readTracks} from './lib/tracks.js';
import {blendBands, defaultBands} from './lib/palette.js';
import {lineIndexAt, lineMarkup, linePace} from './lib/lyricsModel.js';
import {PlayerManager} from './core/mpris.js';
import {LrclibClient} from './core/lrclib.js';
import {LyricsStore} from './core/lyricsStore.js';
import {LyricsService, PENDING} from './core/lyrics.js';
import {loadSidecar} from './core/sidecar.js';
import {dropOldStages} from './core/stages.js';
import {AudioLink} from './core/audio.js';
import {ArtLoader} from './core/art.js';
import {AccentController} from './core/accent.js';
import {NAME} from './constants.js';
import {PowerSource} from './core/power.js';
import {prepPaused, saveVisuals} from './lib/power.js';
import {LOOKS} from './ui/looks.js';
import {PillUI} from './ui/pill.js';
import {loadFlex} from './ui/fonts.js';
import {pillLineFit, pillLineMarkup, pillTitleMarkup} from './ui/pillText.js';
import {cacheDir, isCancelled} from './core/io.js';

const PAUSED_POLL_MS = 2000;
// The tick, for the pill's text and clock. The background, the morph and the card's lyrics run per frame.
const TICK_MS = 33;
const SAVE_TICK_MS = 66;  // saving power, the tick is slower and the pill's background goes along with it
const GAP_SHOW_TITLE_MS = 2000;
const SETTLE_MS = 2500;   // keeps the tick going this long after a change, for whatever still has to ease into place

const BLEND_S = 0.8;      // from one song's background to another's, or from what's heard of a song to its own
const RECOLOUR_S = 1.1;
const ease = x => x * x * (3 - 2 * x);
const now = () => GLib.get_monotonic_time();

class Controller {
    constructor(ext) {
        this.ext = ext;
        this.settings = ext.getSettings();
        this.sigs = [];
        this.clock = new PositionClock();
        this.pollCancel = null;
        this.pollTimer = 0;
        this.tickTimer = 0;
        this.settleUntil = 0;
        this.player = null;
        this.trackKey = null;
        this.artUrl = '';
        this.model = PENDING;
        this.sidecar = null;
        this.sidecarKnown = false;
        this.fullTimer = 0;
        this.offsetUs = this.settings.get_int('lyric-offset-ms') * 1000;
        this.showLyrics = this.settings.get_boolean('show-lyrics-in-pill');
        this.look = this.settings.get_string('look');
        this.field = this.fieldFrom = LOOKS[this.look].still;     // what the background is drawn from right now, and what it was before
        this.source = {};             // where that comes from: see _syncField()
        this.sourceSince = this.fieldAt = 0;
        this.capturing = false;
        this.bands = this.bandsFrom = this.bandsTo = defaultBands();
        this.bandsSince = 0;
        this.morphing = false;

        this.client = new LrclibClient();
        this.store = new LyricsStore();
        this.lyrics = new LyricsService(this.client, this.store, artist => this.prep.provenWrong(artist));
        this.art = new ArtLoader();
        this.accent = new AccentController(this.settings);
        this.saving = false;
        this.prep = new PrepRunner(this.settings, ext.path, {}, () => this._onPrepared());
        // First, because it's also what moves the words worth keeping, and prep does whatever is missing.
        dropOldStages().catch(e => console.warn(`${NAME}: old stages: ${e.message}`)).then(() => this.prep.start())
            .catch(e => console.warn(`${NAME}: prepared songs: ${e.message}`));
        this.audio = new AudioLink(GLib.build_filenamev([ext.path, 'helper', 'analyzer.js']), {
            onHit: hit => this.source.live?.hit(hit),
            onSound: sound => this.source.live?.sound(sound),
            onStatus: (s, detail) => this._onAudioStatus(s, detail),
        });
        loadFlex(ext.dir);
        this.ui = new PillUI(ext, this.look, {
            gettext: _,
            onPlayPause: () => this.player?.playPause(),
            onNext: () => this.player?.next(),
            onPrevious: () => this.player?.previous(),
            onSeekUs: us => this._seek(us),
            onVisibilityChanged: () => this._syncField(),
            onMorphing: m => {
                this.morphing = m;
                if (m)
                    this._startTick();
            },
            onCardOpening: () => this._tick(true),
            onFieldFrame: () => this._fieldPerFrame() && this._stepField(),
        });
        this.ui.setWidth(this.settings.get_int('pill-width'));
        // SWELL_LYRIC_STYLE in the shell's environment picks another style, for comparing them in dev renders.
        const devStyle = GLib.getenv('SWELL_LYRIC_STYLE');
        if (devStyle)
            this.ui.setLyricStyle(devStyle);
        this.ui.setBands(this.bands);
        this.ui.setField(this.field);
        this._onSetting('pill-width', () => this.ui.setWidth(this.settings.get_int('pill-width')));
        this._onSetting('lyric-offset-ms', () => {
            this.offsetUs = this.settings.get_int('lyric-offset-ms') * 1000;
        });
        this._onSetting('show-lyrics-in-pill', () => {
            this.showLyrics = this.settings.get_boolean('show-lyrics-in-pill');
        });
        this._onSetting('visualizer', () => this._syncField());
        this._onSetting('look', () => this._setLook(this.settings.get_string('look')));
        this._onSetting('prefetch-request', () => this.prep.artistsChanged().catch(e => console.warn(`${NAME}: lyrics search: ${e.message}`)));
        this._onSetting('prepare-request', () => this.prep.prepareArtists().catch(e => console.warn(`${NAME}: prepared songs: ${e.message}`)));
        const syncLock = () => {
            this.ui.setLocked(Main.sessionMode.isLocked);
            this._syncField();
        };
        this.sigs.push([Main.sessionMode, Main.sessionMode.connect('updated', syncLock)]);
        this.ui.setLocked(Main.sessionMode.isLocked);
        this.power = new PowerSource(() => this._syncPower());
        this._onSetting('prepare-on-battery', () => this._syncPower());
        this._onSetting('save-power', () => this._syncPower());
        this._syncPower();
        this._onSetting('prepare-retry', () => this.prep.retryFailed());
        this._onSetting('find-samples', () => this.prep.findSamples().catch(e => console.warn(`${NAME}: samples: ${e.message}`)));
        this._onSetting('prepare-consent', () => this.prep.reconcile({retry: true}));
        for (const key of ['auto-prepare', 'prepare-artists-on'])
            this._onSetting(key, () => this.prep.reconcile());
        this.sigs.push([St.Settings.get(), St.Settings.get().connect('notify::enable-animations', () => this._syncField())]);
        this.resumeTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 30, () => {
            this.resumeTimer = 0;
            this.prep.resumeLyrics().catch(e => console.warn(`${NAME}: lyrics search: ${e.message}`));
            if (this.settings.get_boolean('prepare-artists-on'))
                this.prep.reconcile();
            return GLib.SOURCE_REMOVE;
        });

        Main.wm.addKeybinding('toggle-card', this.settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => {
            if (this.ui.morphTarget === 1)
                this.ui.close();
            else if (this.ui.shown)
                this.ui.openWithFocus();
        });

        this._onSetting('ignored-players', () => this.players.reselect());
        this.players = new PlayerManager({
            isIgnored: p => {
                const list = this.settings.get_strv('ignored-players');
                return list.includes(p.ignoreKey) || list.some(e => !e.startsWith('id:') && p.name.startsWith(e));
            },
            onSeen: p => this._rememberPlayer(p),
            onSelect: p => this._onSelect(p),
            onTrack: p => this._onTrack(p),
            onStatus: p => this._onStatus(p),
            onSeeked: (p, pos, t) => this._onSeeked(p, pos, t),
            onRate: p => this._onRate(p),
            onCaps: p => this._onCaps(p),
        });
    }

    // Recently seen players, for the toggles in settings. The one on the pill goes first.
    _rememberPlayer(p, shown = false) {
        const label = `${p.ignoreKey}\t${p.identity || p.name}${p.forwarded ? '\tforwarded' : ''}`;
        const seen = this.settings.get_strv('seen-players');
        if (shown ? seen[0] === label : seen.includes(label))
            return;
        this.settings.set_strv('seen-players', [label, ...seen.filter(e => !e.startsWith(`${p.ignoreKey}\t`))].slice(0, 12));
    }

    _onSetting(key, fn) {
        this.sigs.push([this.settings, this.settings.connect(`changed::${key}`, fn)]);
    }

    destroy() {
        this._stopPolling();
        this._stopTick();
        this._clearPlayedTimer();
        this._clearArtRetry();
        this.trackKey = null;   // art still loading has nothing to land on
        if (this.resumeTimer)
            GLib.source_remove(this.resumeTimer);
        Main.wm.removeKeybinding('toggle-card');
        for (const [o, id] of this.sigs)
            o.disconnect(id);
        this.sigs = [];
        this.power.destroy();
        this.players.destroy();
        this.audio.destroy();
        this.lyrics.destroy();
        this.prep.destroy();
        this.client.destroy();
        this.art.destroy();
        this.accent.destroy();
        this.ui.destroy();
        this.settings = null;
    }

    _clearArtRetry() {
        if (this.artRetry)
            GLib.source_remove(this.artRetry);
        this.artRetry = 0;
    }

    _clearPlayedTimer() {
        if (this.playedTimer)
            GLib.source_remove(this.playedTimer);
        this.playedTimer = 0;
    }

    // ----- player -------------------------------------------------------------------------------------------------
    _onSelect(player) {
        this.player = player;
        this._stopPolling();
        this.trackKey = null;
        if (!player) {
            this.ui.setShown(false);
            this.lyrics.cancel();
            this._syncField();
            this._stopTick();
            this.accent.restore();
            return;
        }
        this._rememberPlayer(player, true);
        this.ui.setShown(true);
        this._onCaps(player);
        this.clock = new PositionClock();
        this.clock.playing = player.status === 'Playing';
        this.clock.rate = player.rate;
        this._onTrack(player);
        this._onStatus(player);
    }

    _onCaps(p) {
        this.ui.setCaps({canSeek: p.canSeek, canGoNext: p.canGoNext, canGoPrevious: p.canGoPrevious});
    }

    _onTrack(player) {
        const track = player.track;
        if (!track) {
            this.players.reselect();
            return;
        }
        const key = `${player.name}\n${this.store.metadataKey(track)}`;
        if (key === this.trackKey) {
            // Same song, art came later: browsers publish it once the image has downloaded, after the title and artist.
            // An empty link mid-song keeps the art already shown.
            if (track.artUrl && track.artUrl !== this.artUrl)
                this._loadArt(key, track.artUrl);
            return;
        }
        this._clearPlayedTimer();
        this._clearArtRetry();
        this.trackKey = key;
        this.track = track;
        this.ui.setTrack(track);
        this.ui.setArt(null);
        this.model = PENDING;
        this.sidecar = null;
        this.sidecarKnown = false;
        this.ui.setLyrics(PENDING);
        this.clock.reset(now(), {playing: player.status === 'Playing', rate: player.rate});
        this._restartPolling();
        this._syncField();
        this._tick(true);

        this.ui.setLyricsStatus('looking');
        this.lyrics.fetch(track, (model, sidecar) => {
            if (this.track !== track)
                return;
            this.model = model;
            this.sidecar = sidecar;
            this.ui.setLyrics(model);
            this._syncField();
            this._tick(true);
        }, sidecar => {
            // A prepared song never opens a capture stream, not even briefly at its start.
            if (this.track !== track)
                return;
            this.sidecar = sidecar;
            this.sidecarKnown = true;
            this._syncField();
            // Listened to for a while: count it if asked to, and prepare it for next time if asked to.
            this.playedTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 30, () => {
                this.playedTimer = 0;
                if (this.track === track && this.player?.status === 'Playing')
                    this.prep.onListened(track, !!this.sidecar);
                return GLib.SOURCE_REMOVE;
            });
        }, () => {
            if (this.track === track && this.model === PENDING)
                this.ui.setLyricsStatus('busy');
        });
        this._loadArt(key, track.artUrl);
    }

    // A player can name the art before its file is there, and a download can fail: try again a few times before settling
    // for none.
    _loadArt(key, url, retries = [1, 3, 10]) {
        this._clearArtRetry();
        this.artUrl = url;
        this.art.load(url).then(res => {
            // A newer load cancels this one, which then resolves to null: drop it rather than blank the art.
            if (this.trackKey !== key || this.artUrl !== url)
                return;
            this.ui.setArt(res?.uri ?? null);
            if (res) {
                this._setBands(res.bands);
                this.accent.apply(res.analysis);
            } else {
                this._setBands(defaultBands());
                if (url && retries.length) {
                    this._clearArtRetry();
                    this.artRetry = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, retries[0], () => {
                        this.artRetry = 0;
                        if (this.trackKey === key)
                            this._loadArt(key, url, retries.slice(1));
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
        }).catch(e => {
            if (!isCancelled(e))
                console.debug(`art: ${e.message}`);
        });
    }

    _onStatus(player) {
        const playing = player.status === 'Playing';
        this.ui.setPlaying(playing);
        if (player.status === 'Stopped') {
            this.players.reselect();
            return;
        }
        this.clock.setPlaying(playing, now());
        this._restartPolling();
        this._syncField();
    }

    _onSeeked(player, pos, t) {
        this.clock.onSeeked(pos, t);
        this._traceSync(player, pos, 'Seeked');
        this._restartPolling();
        this._tick(true);
    }

    _onRate(player) {
        this.clock.setRate(player.rate, now());
        this._restartPolling();
    }

    _seek(us) {
        if (!this.player)
            return;
        const len = this.track?.lengthSec * 1e6;
        if (len > 0)
            us = Math.min(us, len - 200_000);
        us = Math.max(0, us);
        this.player.setPosition(us);
        // Optimistic: lyrics jump now. If the player disagrees, its Seeked signal or the next poll corrects us.
        this.clock.onSeeked(us, now());
        this._restartPolling();
        this._tick(true);
    }

    // ----- position polling ---------------------------------------------------------------------------------------
    _stopPolling() {
        if (this.pollTimer)
            GLib.source_remove(this.pollTimer);
        this.pollTimer = 0;
        this.pollCancel?.cancel();
        this.pollCancel = null;
    }

    _restartPolling() {
        this._stopPolling();
        if (this.player) {
            this.pollCancel = new Gio.Cancellable();
            this._poll(this.player, this.pollCancel);
        }
    }

    // `touch ~/.cache/swell/debug-sync` turns on a trace in sync.log: what the player reported, and where Swell thinks the song is.
    _traceSync(player, reported, note = '') {
        const flag = cacheDir('debug-sync');
        if (!GLib.file_test(flag, GLib.FileTest.EXISTS))
            return;
        const line = JSON.stringify({at: new Date().toISOString(), player: player?.name, status: player?.status, reported: reported === null ? null : +(reported / 1e6).toFixed(3), swell: +(this.clock.position(now()) / 1e6).toFixed(3), jumps: this.clock.jumps ?? 0, note});
        try {
            const out = Gio.File.new_for_path(cacheDir('sync.log')).append_to(Gio.FileCreateFlags.NONE, null);
            out.write_all(new TextEncoder().encode(`${line}\n`), null);
            out.close(null);
        } catch (e) {
            console.warn(`Swell: sync trace: ${e.message}`);
        }
    }

    async _poll(player, cancellable) {
        let failures = 0;
        while (!cancellable.is_cancelled()) {
            try {
                const {position, t0, t1} = await player.getPosition(cancellable);
                failures = 0;
                if (cancellable.is_cancelled())
                    return;
                this.clock.onSample(position, t0, t1);
                this._traceSync(player, position);
            } catch (e) {
                if (isCancelled(e))
                    return;
                failures++;   // Position isn't implemented or the player's busy: back off, keep what we have
            }
            // Paused: a slow poll, since not every player says when it's sought while paused.
            const delay = !this.clock.playing ? PAUSED_POLL_MS
                : failures ? Math.min(5000, 500 * 2 ** failures) : this.clock.nextPollDelayMs(now());
            await new Promise(resolve => {
                this.pollTimer = GLib.timeout_add(GLib.PRIORITY_HIGH, Math.max(1, Math.round(delay)), () => {
                    this.pollTimer = 0;
                    resolve();
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    // ----- power --------------------------------------------------------------------------------------------------
    _syncPower() {
        const state = this.power.state;
        const paused = prepPaused(state, this.settings.get_boolean('prepare-on-battery'));
        this.prep.setPaused(paused).catch(e => console.warn(`${NAME}: prepared songs: ${e.message}`));
        this._syncField();
        const saving = saveVisuals(state, this.settings.get_boolean('save-power'));
        if (saving === this.saving)
            return;
        this.saving = saving;
        if (this.ui)
            this.ui.panSaving = saving;
        if (this.tickTimer) {
            this._stopTick();
            this._startTick();
        }
    }

    // ----- the background -----------------------------------------------------------------------------------------
    // A prepared song has its background as tracks, and what's drawn is a function of its position and nothing else. Any other song is listened to while it
    // plays, by the helper. Turned off, or asked for less motion, it stands still. While the disk hasn't said yet which one it is, the picture stays as it is.
    _syncField() {
        const {still, Live, fits = values => isField(values, still)} = LOOKS[this.look];
        const names = Object.keys(still), setting = this.settings.get_boolean('visualizer'), motion = St.Settings.get().enable_animations;
        const tracks = this.sidecar?.tracks ?? null, prepared = !!tracks && fits(readTracks(tracks, 0, names));
        const from = !setting || !motion ? 'off' : prepared ? tracks : this.sidecarKnown ? this.track : 'unknown';
        if (from !== this.source.from) {
            const held = this.field, live = from === this.track && from ? new Live(this.store.metadataKey(this.track)) : null;
            this.source = {
                from, live, moves: !!live || prepared,
                read: from === 'off' ? () => still : from === 'unknown' ? () => held : prepared ? t => readTracks(tracks, this.clock.position(t) / 1e6, names)
                    : (t, dt) => live.step(dt),
            };
            this.heard = null;
            this.fieldFrom = held;
            this.sourceSince = now();
        }
        this._syncCapture(!setting ? 'Off in settings' : !motion ? 'Off: animations are disabled' : this.power?.state.screenOff ? 'Paused while the screen is off'
            : prepared ? 'Not needed: this song is prepared' : !this.ui.visibleToUser ? 'Paused while the pill is hidden'
            : this.player?.status !== 'Playing' ? 'Idle: nothing is playing' : !this.sidecarKnown ? 'Starting' : null);
        this._settle();
    }

    _stepField() {
        const t = now(), dt = Math.min(0.1, (t - this.fieldAt) / 1e6), playing = this.player?.status === 'Playing';
        this.fieldAt = t;
        if (!this.ui.visibleToUser)
            return false;
        const {live, moves, read} = this.source;
        const x = St.Settings.get().enable_animations ? Math.min(1, (t - this.sourceSince) / (BLEND_S * 1e6)) : 1;
        const to = live && !playing && this.heard ? this.heard : read(t, dt);
        this.heard = live ? to : null;       // paused, what's heard stays as it was
        const field = x < 1 ? blendFields(this.fieldFrom, to, ease(x)) : to;
        if (field !== this.field)
            this._draw(field);
        return this._stepBands(t) || x < 1 || (moves && playing);
    }

    _draw(field) {
        this.field = field;
        this.ui.setField(LOOKS[this.look].uniforms?.(field) ?? field);
    }

    _setLook(look) {
        const {still} = LOOKS[look], same = isField(this.field, still);
        this.look = look;
        this.ui.setLook(look);
        this._draw(same ? this.field : still);       // there's no way from one look's numbers to another's
        if (!same) {
            this.source = {};
            this._syncField();
        }
    }

    // The song that's playing may be the one that was just prepared.
    _onPrepared() {
        const {track} = this;
        if (!track || !this.sidecarKnown || this.source.from === this.sidecar?.tracks)
            return;
        loadSidecar(track, null).then(sidecar => {
            if (sidecar && this.track === track && this.settings) {
                this.sidecar = sidecar;
                this._syncField();
            }
        }).catch(e => console.warn(`${NAME}: prepared songs: ${e.message}`));
    }

    // why: what there is to say about not listening. Null: listen.
    _syncCapture(why) {
        if (why)
            this._setAudioDiag(why);
        if (!why === this.capturing)
            return;
        this.capturing = !why;
        if (why) {
            this.audio.pause();
        } else {
            this._setAudioDiag('Starting');
            this.audio.run();
        }
    }

    // One place that says why the background is or isn't moving: prefs shows it, and trouble gets one journal line.
    _setAudioDiag(text, trouble = false) {
        if (text === this.audioDiag)
            return;
        this.audioDiag = text;
        this.settings.set_string('audio-status', text);
        if (trouble)
            console.warn(`${this.ext.metadata.name}: ${text}`);
    }

    _onAudioStatus(status, detail = '') {
        switch (status) {
        case 'failed':
            this.capturing = false;
            this._setAudioDiag(`Audio capture failed: ${detail}`, true);
            break;
        case 'silent':
            this._setAudioDiag('Capturing, but the output is silent. Is the player on the default output?', true);
            break;
        case 'no-data':
            this._setAudioDiag('Capture is running but no audio data is arriving', true);
            break;
        case 'capture-exited':
        case 'helper-exited':
            this._setAudioDiag(`Audio helper restarting (${status})`, true);
            break;
        case 'signal':
        case 'data':
        case 'capturing':
            this._setAudioDiag('Capturing the default output');
            break;
        }
    }

    // A hit's rise is two or three frames, so every frame counts. Saving power, only the open card gets that.
    _fieldPerFrame() {
        return !this.saving || this.ui.p > 0 || this.ui.morphTarget === 1;
    }

    _setBands(to) {
        this.bandsFrom = this.bands;
        this.bandsTo = to;
        this.bandsSince = now();
        this._settle();
    }

    _stepBands(t) {
        if (this.bands === this.bandsTo)
            return false;
        const x = (t - this.bandsSince) / (RECOLOUR_S * 1e6);
        this.bands = x < 1 ? blendBands(this.bandsFrom, this.bandsTo, ease(x)) : this.bandsTo;
        this.ui.setBands(this.bands);
        return x < 1;
    }

    // Something changed that may take a moment to ease in, also while the song is paused.
    _settle() {
        this.settleUntil = now() + SETTLE_MS * 1000;
        if (this.player)
            this._startTick();
    }

    // ----- the tick -----------------------------------------------------------------------------------------------
    _startTick() {
        if (this.tickTimer)
            return;
        this.tickTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.saving ? SAVE_TICK_MS : TICK_MS, () => {
            if (!this._tick(false)) {
                this.tickTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTick() {
        if (this.tickTimer)
            GLib.source_remove(this.tickTimer);
        this.tickTimer = 0;
    }

    // Returns whether the timer should keep running.
    _tick(once) {
        const t = now();
        const playing = this.player?.status === 'Playing';
        const pos = this.clock.position(t);
        const tMs = (pos + this.offsetUs) / 1000;

        const lines = this.model.kind === 'synced' ? this.model.lines : null;
        let i = -1, line = null, sung = false;
        if (lines?.length) {
            i = lineIndexAt(lines, tMs);
            line = i >= 0 ? lines[i] : null;
            sung = line ? tMs < line.end + (lines[i + 1] && lines[i + 1].t - line.end < GAP_SHOW_TITLE_MS ? lines[i + 1].t - line.end : 0) : false;
        }
        this._updateText(line, sung, tMs);
        this.ui.updateClock(pos, i, tMs, sung && !!line, t);

        if (this._fieldPerFrame() && !once)
            this.ui.runField();
        else
            this._stepField();
        if (playing)
            return true;
        return t < this.settleUntil || this.ui.morphTarget === 1 || this.morphing;
    }

    _updateText(line, sung, tMs) {
        const ui = this.ui;
        if (this.showLyrics && line && sung) {
            const key = `l${line.t}`, still = ui.reduced;
            const fit = line.words && !still ? ui.pillFit(`${this.trackKey}${key}`, (measure, space) => pillLineFit(line, measure, space, lineMarkup, ui.pillScale, true)) : {width: 0, room: 1};
            ui.setPillText(key, pillLineMarkup(line, line.words ? tMs : -1, lineMarkup, ui.pillScale, !still, fit.room));
            ui.setPillScroll(linePace(line, tMs), line.rtl, fit.width);
        } else if (this.track) {
            const t = this.track;
            ui.setPillText(`t${this.trackKey}`, pillTitleMarkup(t.title, t.artist));
            ui.setPillScroll(0, false);
        }
    }
}

export default class SwellExtension extends Extension {
    enable() {
        this._controller = new Controller(this);
    }

    disable() {
        this._controller?.destroy();
        this._controller = null;
    }
}
