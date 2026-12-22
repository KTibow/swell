// What setting up prepared songs installs, and what the Settings row says about it. Pure JS, so tests run it under plain gjs.
import {NAME} from '../constants.js';

// The speech backend: what the setup status records for its models, how failure messages name its runtime, and what the consent
// setting records, so a change of runtime can ask again.
export const BACKEND = {asr: 'redux', consent: 'redux-onnx', runtime: 'ONNX Runtime'};

// Measured on x86 from a fresh install: about 390 MB downloaded, 1.1 GB left on disk: the Redux model files 690 MB, the tool 160 MB, Python 110 MB,
// separation 33 MB, uv 50 MB, yt-dlp 40 MB. The peak during setup is 1.3 GB: uv's cache and the Redux download before they're deleted.
export const DOWNLOAD_SIZE = '390 MB';
export const DISK_SIZE = '1.1 GB';
export const DISK_PEAK = '1.3 GB';
export const PYTHON = '3.12';

// Official standalone uv, pinned. The checksums are from the release's own .sha256 files, and are kept here so a changed
// download can't vouch for itself.
export const UV = {
    version: '0.12.18',
    builds: {
        x86_64: {target: 'x86_64-unknown-linux-gnu', sha256: '89eadd7c76fc063887959510d5ba0ab1264dfd5f1143b925ddb73021a40acf16'},
        aarch64: {target: 'aarch64-unknown-linux-gnu', sha256: 'afb6291f3f0a6b4521fc67b947822506c41dde5b60d2189dd8f3695b2ac8c9e7'},
    },
};
export const uvUrl = target => `https://github.com/astral-sh/uv/releases/download/${UV.version}/uv-${target}.tar.gz`;

// Everything lives under one directory, off PATH, so removing it removes all of it.
export const layout = root => ({
    root,
    uvDir: `${root}/uv/${UV.version}`,
    uv: `${root}/uv/${UV.version}/uv`,
    tools: `${root}/tools`,
    bin: `${root}/bin`,
    python: `${root}/python`,
    cache: `${root}/cache`,
});

export const uvEnv = l => ({
    UV_TOOL_DIR: l.tools,
    UV_TOOL_BIN_DIR: l.bin,
    UV_PYTHON_INSTALL_DIR: l.python,
    UV_PYTHON_PREFERENCE: 'only-managed',
    UV_CACHE_DIR: l.cache,
    NO_COLOR: '1',
});

export const installStep = (l, wheel) => ({
    phase: 'prep',
    argv: [l.uv, 'tool', 'install', '--force', '--python', PYTHON, wheel],
});
// Only our own code changed: that one package, in place. --offline means this can't download anything, whatever goes wrong.
export const updateStep = (l, wheel) => ({
    phase: 'update',
    argv: [l.uv, 'pip', 'install', '--offline', '--no-cache', '--no-deps', '--reinstall', '--python', `${l.tools}/${NAME}-prep/bin/python`, wheel],
});
// So turning the switch on leaves nothing to fetch, and a runtime that won't run here fails now, as one error.
export const modelsStep = l => ({phase: 'models', argv: [`${l.bin}/${NAME}-prep`, 'setup-models'], env: toolEnv(l)});
// uv's cache keeps a second copy of everything once setup is done. yt-dlp lives in it too, so it's fetched back after the cache goes.
export const ytdlpStep = l => ({phase: 'ytdlp', argv: [`${l.bin}/${NAME}-prep`, 'check-ytdlp'], env: toolEnv(l)});

// What the installed tool needs, beyond uvEnv: yt-dlp stays under the directory Remove deletes.
export function toolEnv(l) {
    return {[`${NAME.toUpperCase()}_UV`]: l.uv};
}

// What the worker needs in its environment: the shell's own PATH often lacks ~/.local/bin, and always lacks our bin.
export const workerPath = (l, home, path) => [l.bin, `${home}/.local/bin`, path].filter(Boolean).join(':');

// Everything Remove deletes, and nothing else: offline lyrics and the rest of the cache stay.
export const removablePaths = (data, cache) => [
    data('runtime'), data('tracks'), data('stages'), data('stems'), data('requests.json'), data('state.lock'), data('worker.lock'), data('search.lock'),
    data('prep-status.json'), data('prep-run.json'), data('artist-results.json'), data('failed.json'), data('plays.json'), data('played-songs.json'), cache('models'), cache('work'), cache('sample-index'), cache('prep.log'), cache('prep.log.1'), cache('uploads.json'), cache('rechecked.json'), cache('lrclibup-asks.json'),
];

export const ffmpegCommand = has => {
    if (has('dnf'))
        return 'sudo dnf install ffmpeg-free';
    if (has('pacman'))
        return 'sudo pacman -S ffmpeg';
    if (has('zypper'))
        return 'sudo zypper install ffmpeg';
    return 'sudo apt install ffmpeg';
};

export function classifyFailure(text) {
    if (/certificate|ssl:/i.test(text))
        return 'network';
    if (/no wheels with a matching platform tag|wheel for the current platform|only has wheels|unsupported platform/i.test(text))
        return 'platform';
    if (/no space left|disk quota/i.test(text))
        return 'disk';
    if (/failed to fetch|error sending request|dns error|connection|timed out|network/i.test(text))
        return 'network';
    return 'other';
}

// uv's resolver can write pages. Keep where it starts and where it ends.
export function errorSummary(lines, max = 1000) {
    const useful = lines.filter(l => l.trim() && !/^warning:/.test(l.trim()));
    const first = useful.findIndex(l => /^\s*(error:|×)/.test(l));
    const start = first < 0 ? Math.max(0, useful.length - 6) : first;
    const picked = useful.length - start > 7 ? [useful[start], '…', ...useful.slice(-5)] : useful.slice(start);
    const out = picked.map(l => l.trim()).join('\n');
    return out.length > max ? `${out.slice(0, max)}…` : out;
}

const SONGS_SHOWN = 3;
const STALE_RUN_S = 150;   // the extension republishes each minute while there are songs to prepare

const fill = (s, ...v) => v.reduce((t, x) => t.replace('%s', () => x), s);
const phaseText = (phase, _) => ({
    uv: _('Setting up: getting the installer'),
    prep: _('Setting up: downloading the runtime'),
    update: _('Setting up: updating, nothing to download'),
    models: _('Setting up: downloading and building the models, and checking they run'),
    ytdlp: _('Setting up: getting yt-dlp'),
}[phase] ?? _('Setting up'));

function failure(run, _) {
    const lead = {
        platform: fill(_('Prepared songs can\'t run on this computer: %s, which does the word timing, has no build for it. The rest of Swell is unaffected.'), BACKEND.runtime),
        disk: fill(_('Setup stopped: the disk is full. It needs about %s.'), DISK_PEAK),
        network: _('Setup stopped: a download failed. What finished is kept for the next try.'),
        checksum: _('Setup stopped: the downloaded installer failed its checksum, so it was thrown away and never run.'),
        nowheel: _('This copy of Swell was built without its song-preparing package. Build it with make zip.'),
    }[run.kind] ?? _('Setup failed.');
    return run.error ? `${lead}\n${run.error}` : lead;
}

function busyText(until, now, _) {
    const s = Math.max(0, (until ?? now) - now);
    if (s < 5)
        return _('lrclib is busy, trying again now');
    return s < 90 ? fill(_('lrclib is busy, trying again in %s s'), String(Math.round(s)))
        : fill(_('lrclib is busy, trying again in %s min'), String(Math.round(s / 60)));
}

function looking(st, _) {
    const found = st.found ? fill(_(': %s found so far'), String(st.found)) : '';
    return (st.artists > 1
        ? fill(_('Looking for songs by %s, artist %s of %s'), st.artist, String(st.artist_index), String(st.artists))
        : fill(_('Looking for songs by %s'), st.artist)) + found;
}

// The artist walk, with or without prepared songs. {text, active} or null when there's nothing to say.
export function searchView(search, now, _, paused = false) {
    if (paused && search?.state === 'searching')
        return {text: fill(_('Search paused on battery: %s found so far'), String(search.found ?? 0)), active: false};
    if (search?.state === 'done') {
        // Songs that are only in the catalog are still songs, lrclib or not.
        const none = (search.results ?? []).filter(r => !r.found && !r.known).map(r => r.artist);
        const lyrics = (search.results ?? []).filter(r => r.found).length;
        const noneText = none.length ? fill(_('No songs found for %s'), none.join(', ')) : '';
        if (!search.found)
            return noneText ? {text: noneText, active: false} : null;
        const saved = fill(_('Lyrics saved for %s songs by %s artists'), String(search.found), String(lyrics));
        return {text: noneText ? `${saved}. ${noneText}` : saved, active: false};
    }
    if (search?.state !== 'searching')
        return null;
    if (now > Math.max(search.updated ?? 0, search.until ?? 0) + 60)
        return {text: _('The search stopped partway. It carries on the next time Swell runs.'), active: false};
    return {text: search.busy ? `${looking(search, _)}. ${busyText(search.until, now, _)}` : looking(search, _), active: true};
}

// How each listed artist stands: {artist, total, prepared, error} with total null when no search has answered yet.
export function artistStats(names, results, hasTrack) {
    return names.map(artist => {
        const r = results?.[artist];
        // Still looking isn't the same as nothing found.
        if (!r || r.error || (r.pending && !r.found))
            return {artist, total: null, prepared: 0};
        return {artist, total: r.found, prepared: (r.songs ?? []).filter(([a, t]) => hasTrack(a, t)).length};
    });
}

// Only what the disk shows. There is no "ready": songs are prepared or they aren't.
function counts({target, prepared, stats}, _) {
    const total = fill(prepared === 1 ? _('%s song prepared') : _('%s songs prepared'), String(prepared));
    if (target !== 'artists')
        return prepared ? total : _('Nothing prepared yet');
    if (!stats?.length)
        return _('Add an artist above');
    const none = stats.filter(s => s.total === 0).map(s => s.artist);
    const some = stats.filter(s => s.total);
    const noneText = none.length ? fill(_('No songs found for %s'), none.join(', ')) : '';
    if (!some.length)
        return noneText || (prepared ? total : _('Nothing prepared yet'));
    const sum = k => some.reduce((n, s) => n + s[k], 0);
    const text = some.length === 1
        ? fill(_('%s: %s of %s prepared'), some[0].artist, String(some[0].prepared), String(some[0].total))
        : fill(_('%s of %s songs prepared, for %s artists'), String(sum('prepared')), String(sum('total')), String(some.length));
    return noneText ? `${text}. ${noneText}` : text;
}

const COMMAND_NAMES = _ => ({artists: _('The search for songs'), worker: _('Preparing'), add: _('Adding a song')});

function crash(run, _) {
    const [command, exit] = Object.entries(run?.exits ?? {}).find(([, e]) => e?.code) ?? [];
    if (!command)
        return null;
    const name = COMMAND_NAMES(_)[command] ?? command;
    const detail = exit.line ? `${exit.line}` : fill(_('exit status %s'), String(exit.code));
    return {text: `${fill(_('%s failed: %s'), name, detail)}`, retry: true, copy: `${command}: ${detail} (exit ${exit.code}). Log: ~/.cache/swell/prep.log`, selectable: true};
}

// A song's failure is on the list with its reason: "1 couldn't be prepared: Disphing - incentive: no matching audio".
function failedList(songs, _) {
    const line = s => `${s.artist} - ${s.title}: ${s.reason}`;
    const shown = songs.slice(0, SONGS_SHOWN).map(line);
    if (songs.length > SONGS_SHOWN)
        shown.push(fill(_('and %s more'), String(songs.length - SONGS_SHOWN)));
    const head = fill(_('%s couldn\'t be prepared'), String(songs.length));
    return shown.length > 1 ? `${head}:\n${shown.join('\n')}` : `${head}: ${shown[0]}`;
}

const failedDetails = songs => songs.map(s => `${s.artist} - ${s.title}: ${s.reason}${s.detail ? `\n${s.detail}` : ''}`).join('\n\n');

// Network and setup trouble stops the work once, rather than failing each song. None of it counts as a song that failed.
function environment(status, _) {
    const reason = status.message ?? '';
    const lead = {
        setup: _('Preparing stopped: the models or the runtime won\'t load on this computer.'),
        ytdlp: _('Preparing stopped: yt-dlp isn\'t working.'),
        disk: _('Preparing stopped: the disk is full.'),
        repeated: fill(_('Preparing stopped: %s songs in a row failed the same way.'), String(status.count ?? 0)),
    }[status.kind] ?? _('Preparing stopped.');
    return {text: `${lead}\n${reason}`, retry: true, copy: status.detail || reason, selectable: true};
}

function working(run, status, search, view, now, _) {
    const n = view.failedSongs?.length ?? 0;
    // Songs YouTube had nothing of leave the total, so it shrinks: this says where they went. They're on the Songs page as Not on YouTube.
    const missing = status?.no_audio ? fill(_(', %s not on YouTube'), String(status.no_audio)) : '';
    const failed = (n ? fill(_(', %s couldn\'t be prepared'), String(n)) : '') + missing;
    // A status file describes a worker that may be gone. It only counts while that worker is alive.
    const live = view.workerAlive ?? run?.worker === 'worker';
    const queued = view.queued ?? status?.queued ?? 0;
    if (live && status?.state === 'working') {
        const preparing = fill(_('Preparing %s of %s songs'), String((status.done ?? 0) + 1), String((status.done ?? 0) + queued));
        const song = status.current ? `\n${status.stage ? fill(_('%s: %s'), status.current, status.stage) : status.current}` : '';
        return preparing + (search?.active || run.search ? _(', still looking for more') : '') + failed + song;
    }
    if (search?.active)
        return search.text;
    if (run?.search)
        return _('Looking for songs');
    if (live && status?.state === 'waiting') {
        const s = Math.max(0, (status.until ?? now) - now);
        return fill(_('Waiting for lrclib: next try in %s'), s < 90 ? fill(_('%s s'), String(Math.round(s))) : fill(_('%s min'), String(Math.round(s / 60))));
    }
    if (live && status?.state === 'paused' && status.kind === 'network')
        return fill(_('Can\'t reach the network: trying again in %s min'), String(Math.max(1, Math.round((status.until - now) / 60))));
    if (live && status?.state === 'paused' && status.kind === 'youtube' && status.until)
        return fill(_('YouTube asked us to slow down: trying again in %s min'), String(Math.max(1, Math.round((status.until - now) / 60))));
    if (live && status?.state === 'paused')
        return status.message ?? _('Paused');
    // A size cap is the one state that outlives the worker: nothing changes until the cap does.
    if (status?.state === 'stopped')
        return status.message ?? _('Stopped');
    if (live)
        return queued > 0 || status?.state === 'looking' ? fill(_('Starting: %s songs to prepare'), String(queued)) : counts(view, _);
    if (queued > 0) {
        if (run?.disabled || now - (run?.updated ?? 0) > STALE_RUN_S)
            return fill(_('Paused while Swell is off: %s songs to prepare'), String(queued));
        if (run?.restartAt)
            return fill(_('The worker stopped unexpectedly: trying again in %s s'), String(Math.max(0, run.restartAt - now)));
        return fill(_('Starting: %s songs to prepare'), String(queued));
    }
    return counts(view, _);
}

// Everything the row shows. {text, busy, cancel, retry, copy: what the copy button copies}.
export function prepView({run, status, search, consented, ready, external, now, target = 'auto', prepared = 0, stats = null, failedSongs = [], workerAlive, queued}, _) {
    if (!consented && !external)
        return {text: _('This needs a new download: switch it off and on to see what it is.')};
    if (run?.paused) {
        const n = run.queued ?? 0;
        return {text: n ? fill(_('Paused on battery: %s songs to prepare'), String(n)) : _('Paused on battery')};
    }
    const state = external ? 'idle' : run?.state;
    if (state === 'failed')
        return {text: failure(run, _), retry: true, cancel: false, copy: run.error ?? null, selectable: true};
    if (state === 'blocked')
        return {text: _('Needs ffmpeg, which takes your password to install: run this, and setup carries on by itself.'), cancel: true, copy: run.command};
    if (state === 'working') {
        if (run.interrupted || now - (run.updated ?? 0) > 20)
            return {text: _('Setup stopped partway because Swell was off or the session ended. It carries on the next time Swell runs.'), cancel: true};
        const mb = Math.round((run.bytes ?? 0) / 1e6);
        const size = mb && run.phase !== 'update' ? fill(_(', %s MB so far of about %s'), String(mb), DISK_SIZE) : '';
        return {text: `${phaseText(run.phase, _)}${size}`, busy: true, cancel: true};
    }
    if (!ready)
        return {text: _('Waiting for Swell to start setup. It only runs while the extension is on.'), cancel: true};
    const walk = searchView(search, now, _);
    const alive = workerAlive ?? run?.worker === 'worker';
    const active = alive || !!run?.search || !!walk?.active;
    if (!active && !run?.restartAt) {
        if (status?.state === 'blocked')
            return environment(status, _);
        const crashed = crash(run, _);
        if (crashed)
            return crashed;
    }
    const text = working(run, status, walk, {target, prepared, stats, failedSongs, workerAlive: alive, queued}, now, _);
    if (failedSongs.length && !active)
        return {text: `${text}\n${failedList(failedSongs, _)}`, retry: true, copy: failedDetails(failedSongs), selectable: true};
    return {text, busy: active, copy: failedSongs.length ? failedDetails(failedSongs) : null};
}
