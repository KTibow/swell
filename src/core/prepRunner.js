// Runs prepared songs by itself: sets up what they need once the user has agreed, then runs the search and the worker side by
// side. The worker starts on the search's first "found" line and stops when the switches go off. The work happens in its own low-priority process (swell-prep lowers its own priority
// to nice 19 and idle I/O), which the extension only ever starts because of a setting, and stops on disable.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {NAME} from '../constants.js';
import {appendLog, cacheDir, dataDir, helperOutput, prepSources, readJson, writeJson} from './io.js';
import {searchStatusPath} from './prefetch.js';
import {externalBinary, managedBinary, PrepSetup, runtimeRoot} from './prepSetup.js';
import {preparedArtists} from '../lib/artistList.js';
import {artistsMatch, videoId} from '../lib/matching.js';
import {BACKEND, layout, toolEnv, uvEnv, workerPath} from '../lib/prepPlan.js';

export const prepLogPath = () => cacheDir('prep.log');

const CHECK_SECONDS = 60;
// How often the search looks for what's come due. It only asks anything of what has: see FRESH_MS and WALK_TTL_MS, each about a week, and
// UPLOADS_FRESH_S in swell-prep for yt-dlp's search for an artist the stores don't know.
const REFRESH_SECONDS = 6 * 3600;
const CRASH_DELAYS_S = [5, 30, 120, 300, 600];
const CRASH_RESET_MS = 5 * 60 * 1000;
// After lrclib turns out to have a song it was said not to, the songs around it get asked about again. Soon, but someone playing through a whole
// album of them still only sets off one search.
const DOUBT_SECONDS = 60;
const DOUBT_GAP_SECONDS = 3600;
const STOPPED_QUEUE = 3;   // swell-prep worker's exit status for "this would fail every song": see failures.py

export class PrepRunner {
    // onPrepared() fires each time a song is done.
    constructor(settings, extPath, setupOptions = {}, onPrepared = () => {}) {
        this.settings = settings;
        this.extPath = extPath;
        this.onPrepared = onPrepared;
        // Three lanes: the worker, the search, and the search for lyrics alone. Any can be running without the others.
        this.proc = null;
        this.worker = null;
        this.searchProc = null;
        this.lyricsProc = null;
        this.doubtSeconds = setupOptions.doubtSeconds ?? DOUBT_SECONDS;
        this.doubtGapSeconds = setupOptions.doubtGapSeconds ?? DOUBT_GAP_SECONDS;
        this.checkSeconds = setupOptions.checkSeconds ?? CHECK_SECONDS;
        this.refreshSeconds = setupOptions.refreshSeconds ?? REFRESH_SECONDS;
        this.refreshedAt = Date.now() / 1000;
        this.crashDelaysS = setupOptions.crashDelaysS ?? CRASH_DELAYS_S;
        // The last exit of each command, so a crash stays on the row until the same command works.
        this.exits = {};
        this.logWrites = Promise.resolve();
        this.generation = 0;
        this.adds = Promise.resolve();
        this.writes = Promise.resolve();
        this.root = setupOptions.root ?? runtimeRoot();
        this.setup = new PrepSetup({
            wheelDir: GLib.build_filenamev([extPath, 'prep']),
            ...setupOptions,
            root: this.root,
            log: line => this._log(line),
            onChange: () => {
                this._publish();
                if (this.setup.status.state === 'ready')
                    this.reconcile();
            },
        });
    }

    // On enable: what was running when the session ended carries on, and whatever's next gets prepared.
    async start() {
        const saved = await readJson(dataDir('prep-run.json'));
        if (this.destroyed)
            return;
        if (saved?.state) {
            const {worker, search, lyrics, updated, exits, paused, queued, disabled, restartAt, refreshedAt, ...rest} = saved;
            this.setup.status = rest;
            this.exits = exits ?? {};
            this.refreshedAt = refreshedAt ?? this.refreshedAt;
        }
        this.loaded = true;
        await this.reconcile();
    }

    destroy() {
        this.destroyed = true;
        if (this.watchTimer)
            GLib.source_remove(this.watchTimer);
        this.watchTimer = 0;
        if (this.doubtTimer)
            GLib.source_remove(this.doubtTimer);
        this.doubtTimer = 0;
        this._stopLyrics();
        this.setup.destroy();
        // The worker has no place to keep: it works out what's next again at the next enable.
        this._stopWork();
        this._publish();
    }

    // On battery. Everything stops, and reconcile picks it up again from the disk.
    setPaused(paused) {
        if (paused === !!this.paused)
            return Promise.resolve();
        this.paused = paused;
        this._publish();
        if (paused)
            this._stopLyrics();
        else
            this.resumeLyrics().catch(() => {});
        return this.reconcile();
    }

    _wanted() {
        return this.settings.get_boolean('auto-prepare') || this.settings.get_boolean('prepare-artists-on');
    }

    // Settles everything on what the switches say now. Safe to call at any time.
    async reconcile({retry = false} = {}) {
        if (this.destroyed || !this.loaded)
            return;
        if (!this._wanted()) {
            this.setup.cancel();
            // A worker run only for sample searches was asked for by a button, not these switches, and it stops by itself.
            if (this.worker !== 'samples' || this.paused)
                this._stopWork();
            await this.findSamples();
            await this._kickSamples();
            return;
        }
        if (this.paused) {
            this.setup.cancel();
            this._stopWork();
            this.queued = await this._count();
            this._publish();
            return;
        }
        const external = externalBinary();
        if (!external && this.settings.get_string('prepare-consent') !== BACKEND.consent)
            return;
        if (external || await this.setup.isReady()) {
            if (this.destroyed)
                return;
            await this._checkArtistsOnce();
            if (this.destroyed)
                return;
            if (this.pendingArtists) {
                this.pendingArtists = false;
                await this.prepareArtists();
            }
            // Whether or not a search just started: what's known already doesn't wait for it.
            await this.findSamples();
            await this._kick('there are songs to prepare');
            this._watch();
        } else if (retry || this.setup.status.state !== 'failed') {
            this.setup.start();
        }
    }

    // Once per enable: the switch is on and a listed artist has no answer, because the last search failed, was killed, or
    // never ran. Ask again, rather than sitting there looking finished.
    async _checkArtistsOnce() {
        if (this.artistsChecked || !this.settings.get_boolean('prepare-artists-on'))
            return;
        this.artistsChecked = true;
        const results = await readJson(dataDir('artist-results.json')) ?? {};
        if (this.settings.get_strv('artists').some(a => !('found' in (results[a] ?? {})) || results[a].pending))
            this.pendingArtists = true;
    }

    // Try again on the row repeats whatever command failed, and forgets the failed songs, so they count as to prepare again.
    async retryFailed() {
        if (this.exits.artists?.code)
            this.pendingArtists = true;
        if (this.exits.worker?.code)
            this.exits.worker = null;
        this.crashes = 0;
        this._publish();
        if ((await readJson(dataDir('failed.json')))?.some(i => i.reason) && !this.paused)
            await this._run(['retry-failed']);
        return this.reconcile({retry: true});
    }

    get binary() {
        return managedBinary(this.root) ?? externalBinary();
    }

    _publish() {
        const value = {...this.setup.status, worker: this.worker, search: !!this.searchProc, lyrics: !!this.lyricsProc, exits: this.exits, paused: !!this.paused, queued: this.queued ?? 0, disabled: !!this.destroyed, restartAt: this.restartAt ?? null, refreshedAt: this.refreshedAt, updated: Math.floor(Date.now() / 1000)};
        this.writes = this.writes.then(() => writeJson(dataDir('prep-run.json'), value)).catch(() => {});
    }

    _stopWork() {
        this.generation++;
        this.searchAgain = null;
        if (this.restartTimer)
            GLib.source_remove(this.restartTimer);
        this.restartTimer = 0;
        this.restartAt = null;
        const running = this.proc || this.searchProc;
        this.proc?.send_signal(15);
        this.searchProc?.send_signal(15);
        this.proc = null;
        this.worker = null;
        this.searchProc = null;
        if (running && !this.destroyed)
            this._publish();
    }

    // Starts one command. Resolves when it ends, with whether it worked and whether it's still the current generation.
    _run(args, {onStart = () => {}, onLine = () => {}, onExit = () => {}} = {}) {
        return new Promise(resolve => {
            const bin = this.binary;
            if (!bin || this.destroyed) {
                resolve(null);
                return;
            }
            try {
                const l = layout(this.root);
                const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE});
                launcher.setenv('PYTHONUNBUFFERED', '1', true);
                launcher.setenv(`${NAME.toUpperCase()}_EXT_DIR`, this.extPath, true);
                // The models, and the yt-dlp the tool runs through the same uv, stay under the directory Remove deletes.
                launcher.setenv('PATH', workerPath(l, GLib.get_home_dir(), GLib.getenv('PATH')), true);
                if (bin === managedBinary(this.root)) {
                    for (const [k, v] of Object.entries({...uvEnv(l), ...toolEnv(l)}))
                        launcher.setenv(k, v, true);
                }
                const p = launcher.spawnv([bin, ...args]);
                onStart(p);
                this._publish();
                const generation = this.generation;
                const lines = this._readOutput(p, args[0], onLine);
                p.wait_async(null, async (o, res) => {
                    try {
                        o.wait_finish(res);
                    } catch (e) {
                        // get_successful below says enough
                    }
                    const last = await lines;
                    const current = generation === this.generation && !this.destroyed;
                    // Stopping it ourselves isn't a failure.
                    if (current) {
                        this.exits[args[0]] = o.get_successful() ? {code: 0, at: Math.floor(Date.now() / 1000)}
                            : {code: o.get_if_exited() ? o.get_exit_status() : -o.get_term_sig(), line: last, at: Math.floor(Date.now() / 1000)};
                    }
                    onExit(p);
                    // After destroy the last word has been said, and a new instance may be writing this file by now.
                    if (!this.destroyed)
                        this._publish();
                    resolve({ok: o.get_successful(), current});
                });
            } catch (e) {
                console.warn(`${NAME}: can't start ${NAME}-prep: ${e.message}`);
                resolve(null);
            }
        });
    }

    // Appends the command's output to prep.log, and resolves with its last line when it ends.
    async _readOutput(p, command, onLine) {
        const stream = new Gio.DataInputStream({base_stream: p.get_stdout_pipe(), newline_type: Gio.DataStreamNewlineType.ANY});
        let last = '';
        this._log(`--- ${command} ${new Date().toISOString()}`);
        for (;;) {
            const line = await new Promise(resolve => stream.read_line_async(GLib.PRIORITY_LOW, null, (s, res) => {
                try {
                    resolve(s.read_line_finish_utf8(res)[0]);
                } catch (e) {
                    resolve(null);
                }
            }));
            if (line === null)
                return last;
            if (line.trim())
                last = line.trim();
            // The two lanes share the log, so each line says whose it is.
            this._log(`[${command}] ${line}`);
            onLine(line);
        }
    }

    _log(line) {
        this.logWrites = this.logWrites.then(() => appendLog(prepLogPath(), `${line}\n`)).catch(() => {});
    }

    // The worker lane. One at a time here, and worker.lock makes sure of it across processes too. It only exits with nothing
    // left and no search running, or on a size cap. A song can still land just as it leaves, so look once more.
    async _worker(why = 'there are songs to prepare', extra = []) {
        if (this.proc || this.paused || this.destroyed || !this.binary)
            return;
        const args = ['worker', '--separator', this.settings.get_string('prepare-quality'),
            '--max-disk-gb', String(this.settings.get_double('prepare-max-gb')), ...extra];
        if (this.settings.get_boolean('prepare-keep-stems'))
            args.push('--keep-stems');
        this._log(`[runner] starting the worker: ${why}`);
        const started = Date.now();
        const r = await this._run(args, {
            onStart: p => {
                this.proc = p;
                this.worker = extra.length ? 'samples' : 'worker';
            },
            onLine: line => {
                if (line.startsWith('  ok in '))
                    this.onPrepared();
            },
            onExit: p => {
                if (this.proc === p) {
                    this.proc = null;
                    this.worker = null;
                }
            },
        });
        if (!r)
            return;
        if (!r.current) {
            this._log('[runner] the worker was stopped on purpose');
            return;
        }
        const code = this.exits.worker?.code ?? 0;
        this._log(`[runner] the worker exited: ${code === 0 ? 'status 0' : code < 0 ? `killed by signal ${-code}` : `status ${code}`}`);
        if (r.ok) {
            this.crashes = 0;
            // It only says idle having really looked. Anything else, such as another worker holding worker.lock, waits for the self-check.
            const status = await readJson(dataDir('prep-status.json'));
            if (status?.state === 'idle')
                await this._kick('a song landed as the last worker left');
        } else if (code !== STOPPED_QUEUE) {
            await this._crashed(Date.now() - started);
        }
    }

    // How many songs there are to prepare, by the worker's own code. It's a process, and a look at a lot of small files, so it isn't done in the shell.
    async _count() {
        try {
            return JSON.parse(await helperOutput(this.extPath, 'lyrics-tool.js', ['next'])).count;
        } catch (e) {
            return this.queued ?? 0;
        }
    }

    // A worker that died mid-song, killed or crashed. It tries again, waiting longer each time, and a song that keeps doing this gets set aside.
    async _crashed(ranMs) {
        this.crashes = ranMs > CRASH_RESET_MS ? 1 : (this.crashes ?? 0) + 1;
        await this._run(['crashed']);
        if (this.destroyed || this.paused)
            return;
        if (this.crashes > this.crashDelaysS.length) {
            this._log(`[runner] not restarting the worker: it died ${this.crashes} times in a row`);
            this._publish();
            return;
        }
        const delay = this.crashDelaysS[this.crashes - 1];
        this._log(`[runner] restarting the worker in ${delay} s`);
        this.restartAt = Math.ceil(Date.now() / 1000 + delay);
        this._publish();
        this.restartTimer = GLib.timeout_add(GLib.PRIORITY_LOW, delay * 1000, () => {
            this.restartTimer = 0;
            this.restartAt = null;
            this._kick(`it died ${this.crashes} times in a row`);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Starts a worker if there are songs to prepare and nothing says not to. Every path that could leave them sitting ends up here.
    async _kick(why) {
        if (this.proc || this.paused || this.destroyed || this.restartTimer || !this._wanted())
            return;
        if (!(externalBinary() || await this.setup.isReady()))
            return;
        // These stay stopped, and the row says why, until Try again: a stop over setup or the disk, or too many crashes.
        if (this.exits.worker?.code === STOPPED_QUEUE || (this.crashes ?? 0) > this.crashDelaysS.length)
            return;
        const status = await readJson(dataDir('prep-status.json'));
        if (status?.state === 'stopped' && status.cap === this.settings.get_double('prepare-max-gb'))
            return;
        const sources = JSON.stringify([await prepSources(), this.settings.get_strv('artists'), this.settings.get_boolean('prepare-artists-on'), this.settings.get_boolean('count-plays')]);
        // Nothing to do last time, and none of what that was worked out from has changed.
        if (sources === this.nothingSince)
            return;
        // Counting takes a moment, and two asking at once would start two workers. A look that's skipped here is caught by the self-check.
        if (this.counting)
            return;
        this.counting = true;
        this.queued = await this._count().finally(() => {
            this.counting = false;
        });
        this._publish();
        if (this.destroyed || this.paused || this.proc)
            return;
        if (!this.queued) {
            this.nothingSince = sources;
            return;
        }
        this.nothingSince = null;
        // Not awaited: it resolves when the worker ends, and whoever called this has other things to do.
        this._worker(why).catch(e => console.warn(`${NAME}: worker: ${e.message}`));
    }

    // Once a minute, a few stats. The events above should have it covered, and this is what catches the rest, like a sidecar someone deleted.
    _watch() {
        if (this.watchTimer || this.destroyed)
            return;
        this.watchTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this.checkSeconds, () => {
            this.watchTimer = 0;
            this._check();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _check() {
        if (this.destroyed || !this._wanted())
            return;
        await this._kick('the self-check found songs to prepare and no worker');
        // Discographies and lrclib change without anyone logging out.
        if (this.settings.get_boolean('prepare-artists-on') && !this.paused && !this.searchProc && Date.now() / 1000 - this.refreshedAt > this.refreshSeconds) {
            this.refreshedAt = Date.now() / 1000;
            this._log('[runner] a look for what has come due');
            this.prepareArtists().catch(e => console.warn(`${NAME}: prepared songs: ${e.message}`));
        }
        this._watch();
    }

    // The search lane. Asked again while it runs, it runs once more afterwards.
    async _search(args) {
        if (this.searchProc) {
            this.searchAgain = args;
            return;
        }
        const r = await this._run(args, {
            onStart: p => {
                this.searchProc = p;
            },
            onLine: line => {
                if (/^found [1-9]/.test(line))
                    this._kick('the search found songs').catch(e => console.warn(`${NAME}: worker: ${e.message}`));
            },
            onExit: p => {
                if (this.searchProc === p)
                    this.searchProc = null;
            },
        });
        if (!r?.current)
            return;
        if (this.searchAgain) {
            const again = this.searchAgain;
            this.searchAgain = null;
            this._search(again);
            return;
        }
        await this._kick('the search finished with songs to prepare');
        // lrclib went down partway. This one doesn't give up.
        await this.resumeLyrics();
    }

    async _artistsUnfinished() {
        const results = await readJson(dataDir('artist-results.json')) ?? {};
        return Object.values(results).some(r => r.pending);
    }

    // The list in Settings changed. With preparing on, that search does this too, as it streams its songs.
    async artistsChanged() {
        if (!(this.settings.get_boolean('prepare-artists-on') && !this.paused && this.binary && (externalBinary() || this.setup.status.state === 'ready')))
            await this.searchLyrics();
    }

    // The lyrics lane: the same search, with nothing prepared, and it waits for lrclib however long that takes. It's not in _stopWork, since it's nothing
    // to do with the switches. Asked again while it runs, it runs once more afterwards for what changed.
    async searchLyrics() {
        this.lyricsWanted = true;
        while (this.lyricsWanted && !this.lyricsProc && !this.paused && !this.destroyed) {
            this.lyricsWanted = false;
            const names = this.settings.get_strv('artists');
            if (!names.length)
                return;
            let own = null;
            await helperOutput(this.extPath, 'lyrics-tool.js', ['walk', '--patient', ...names], p => {
                this.lyricsProc = own = p;
                this._publish();
            });
            // Stopped, or already replaced after one.
            if (this.lyricsProc !== own)
                return;
            this.lyricsProc = null;
            this._publish();
        }
        // This settles what the row says about those artists, with no second yt-dlp search.
        if (!this.destroyed && !this.paused && !this.lyricsProc && this.settings.get_boolean('prepare-artists-on') && await this._artistsUnfinished())
            await this.prepareArtists({yt: false});
    }

    _stopLyrics() {
        this.lyricsProc?.send_signal(15);
        this.lyricsProc = null;
    }

    // Carries on with a search that was stopped partway, by a restart, the battery or lrclib. Starts nothing new.
    async resumeLyrics() {
        if (!this.lyricsProc && (this.lyricsWanted || (await readJson(searchStatusPath()))?.state === 'searching'))
            await this.searchLyrics();
    }

    // lrclib has a song by this artist that it was said not to.
    provenWrong(artist) {
        if (this.doubtTimer || this.destroyed || !this.settings.get_strv('artists').some(a => artistsMatch(artist, a)))
            return;
        const wait = Math.max(this.doubtSeconds, (this.doubtedAt ?? 0) + this.doubtGapSeconds - Date.now() / 1000);
        this.doubtTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, Math.ceil(wait), () => {
            this.doubtTimer = 0;
            this.doubtedAt = Date.now() / 1000;
            this.searchLyrics().catch(e => console.warn(`${NAME}: lyrics search: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    async prepareArtists({yt = true} = {}) {
        if (this.paused) {
            this.pendingArtists = true;
            return;
        }
        if (!this.binary || !(externalBinary() || await this.setup.isReady())) {
            // Setup is still running, or hasn't started: this runs as soon as it's done.
            this.pendingArtists = true;
            return;
        }
        const unique = preparedArtists(this.settings, await readJson(dataDir('plays.json')));
        if (!unique.length)
            return;
        this._search(['artists', ...(yt ? [] : ['--no-yt']), ...unique]);
    }

    // A sample search someone asked for in Settings. It doesn't need the switches on, and it does nothing but that: everything else
    // waits for them. Paused, it stays asked for, and setPaused carries it on through reconcile.
    async findSamples() {
        const paths = this.settings.get_strv('find-samples');
        if (!paths.length || !this.binary || this.destroyed || !(externalBinary() || await this.setup.isReady()))
            return;
        this.settings.set_strv('find-samples', []);
        for (const path of paths)
            await this._run(['samples', path]);
        await this._kickSamples();
    }

    async _kickSamples() {
        if (this.paused || this.destroyed || this.proc || !this.binary)
            return;
        if (this._wanted())
            return this._kick('a sample search was asked for');
        if ((await readJson(dataDir('requests.json')))?.some(i => i.job === 'samples'))
            this._worker('a sample search was asked for', ['--only-samples']).catch(e => console.warn(`${NAME}: worker: ${e.message}`));
    }

    // Called when a track has been playing for a while.
    async onListened(track, hasSidecar) {
        if (this.settings.get_boolean('count-plays') && track.artist) {
            const counts = await readJson(dataDir('plays.json')) ?? {};
            counts[track.artist] = (counts[track.artist] ?? 0) + 1;
            await writeJson(dataDir('plays.json'), counts).catch(() => {});
            // Which songs, for the song index: what the player calls one, and nothing about when.
            const songs = await readJson(dataDir('played-songs.json')) ?? {};
            const id = videoId(track.url);
            songs[`${track.artist}\n${track.title}`] = {artist: track.artist, title: track.title, album: track.album || null, length: track.lengthSec, video: id};
            await writeJson(dataDir('played-songs.json'), songs).catch(() => {});
        }
        if (!hasSidecar && this.settings.get_boolean('auto-prepare') && track.artist) {
            const generation = this.generation;
            // Played from YouTube: that very upload is the audio that plays next time, and looking at it is one request instead of a search.
            const video = videoId(track.url);
            const args = ['add', track.artist, track.title, '--duration', String(track.lengthSec)];
            const add = () => (generation === this.generation ? this._run([...args, ...(video ? ['--video', video] : [])]) : null);
            // A swell-prep installed from a terminal before --video existed refuses it, and the song still has to be asked for.
            this.adds = this.adds.then(add).then(r => (r && !r.ok && r.current && video && generation === this.generation ? this._run(args) : r))
                .then(() => this._worker('you played a song that needs preparing'));
        }
    }
}
