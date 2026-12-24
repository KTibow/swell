// Every song there is and what's to become of it, worked out from the files that already say so: requests.json for what was asked for, the catalogs and artist
// walks for what there is, sidecars for what's done, and failed.json for what's held back. The worker takes the first one due, and the Songs page draws the
// list. Keeping a copy of the answer is what used to go stale. See lib/songOrder.js for the order. It runs in its own process (helper/lyrics-tool.js), so none
// of this reading happens in the shell.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {cacheDir, dataDir, listNames, readJson, sha256, writeJson} from './io.js';
import {missedAgo} from './lyricsStore.js';
import {Outage, Prefetcher} from './prefetch.js';
import {hasStage, STAGES} from './stages.js';
import {adoptWordSync, alreadyPrepared, readSidecar, sourceHash} from './sidecar.js';
import {mergeArtists} from '../lib/artistList.js';
import {artistsMatch, cleanArtist, normalize, runsPastEnd, SongFolder, songTier, splitArtists} from '../lib/matching.js';
import {summarizeSidecar} from '../lib/songIndex.js';
import {artistSongs, backOfTheLine, builtRank, lineUp, placesIn, SongSet, worthAskingAgain, worthRebuilding, wouldAdd} from '../lib/songOrder.js';

export const SONGS_PER_ARTIST = 50;
const RECHECK_EVERY_MS = 7 * 24 * 3600 * 1000;
const RECHECKS_PER_RUN = 25;
const ASK_KEPT_MS = 24 * 3600 * 1000;
const ASKS_KEPT = 20;

const asksPath = () => cacheDir('lrclibup-asks.json');

async function liveAsks() {
    const asks = await readJson(asksPath()) ?? [];
    return asks.filter(a => Date.now() - a.at < ASK_KEPT_MS);
}

// Someone opened lrclibup for this song, so a publish may be on its way. tab is the Songs tab it was clicked on, where the listing goes.
export async function rememberAsk(tab, song) {
    const asks = (await liveAsks()).filter(a => a.artist !== song.artist || a.title !== song.title);
    await writeJson(asksPath(), [...asks, {tab, artist: song.artist, title: song.title, duration: song.duration, at: Date.now()}].slice(-ASKS_KEPT));
}

export const hasAsks = async () => (await liveAsks()).length > 0;

// One artist's whole list. The records come through songRecords so a walk means the same here as it did in the search: its last record of a song is its best.
async function songsOf(artist, uploads, limit, walker, c) {
    const [catalog, walk] = await Promise.all([readJson(cacheDir('albums', `${sha256(normalize(artist))}.json`), c), readJson(cacheDir('artists', `${sha256(normalize(artist))}.json`), c)]);
    const left = [];
    const records = await walker.songRecords(walk?.songs ?? [], new SongFolder(artist), c, s => left.push({
        ...s, artistName: s.artist, trackName: s.title, albumName: s.album, hasWordSync: s.word, syncedLyrics: s.synced, plainLyrics: s.plain, song: {names: []}, why: 'misfit',
    }));
    const best = [...new Map(records.map(r => [r.song, r])).values()];
    left.push(...best.filter(r => r.instrumental).map(r => ({...r, why: 'instrumental'})));
    const songs = artistSongs(artist, catalog?.releases, best.filter(r => !r.instrumental), uploadsOf(uploads, artist), limit, left);
    return {songs, pending: !!walk && !walk.done, videosAt: catalog?.videosPending ? catalog.at : null};
}

// What yt-dlp found for an artist the stores don't know: {at, songs}, or a bare list in a file from before searches were dated.
const uploadsOf = (uploads, artist) => {
    const held = uploads?.[artist];
    return Array.isArray(held) ? held : held?.songs ?? [];
};

// Only the counts: the rest of an entry is a summary, and the song's real record must not lose to it.
const timersOf = held => Object.fromEntries(Object.entries(held ?? {}).filter(([k]) => ['not_before', 'lyric_tries', 'network_tries', 'crashes', 'deferred'].includes(k)));

const asTrack = song => ({artist: song.artist, title: song.title, album: '', lengthSec: song.duration ?? 0});
export const recordFor = (store, song, c = null) => store.find(asTrack(song), c);

async function allSidecars(c, wanted = () => true) {
    const names = (await listNames(dataDir('tracks'), c)).filter(n => n.endsWith('.json') && wanted(n));
    const out = [];
    for (const file of names) {
        const s = summarizeSidecar(await readSidecar(dataDir('tracks', file), c, {analysis: false}), file);
        if (s)
            out.push(s);
    }
    return out;
}

const again = s => ({artist: s.artist, title: s.title, duration: s.duration, lrclib: s.lrclib, replaces: dataDir('tracks', s.file), ...(s.videos[0] ? {video: s.videos[0]} : {})});

// Which stages of a song by one of your artists need doing: the ones with no file, and words timed by hand that don't have their ends yet.
export function stagesDue(song, sampleIndex) {
    const due = [];
    for (const stage of STAGES) {
        if (stage === 'samples' && (!sampleIndex || song.instrumental))
            continue;
        if (stage === 'words' && song.instrumental)
            continue;
        // lrclib's word timing was done by hand, but only says when a word starts.
        if (!hasStage(stage, song.file) || (stage === 'words' && /word sync/.test(song.origin ?? '') && !song.ends))
            due.push(stage);
    }
    return due;
}

// Your artists' prepared songs with something to do. missing: those without a part, or with none that can be used, and parts says which. better: those that have
// everything, but lrclib now has better lyrics than theirs were made from.
async function unfinished(sidecars, store, c) {
    const missing = [], waiting = [];
    const sampleIndex = !!await readJson(dataDir('sample-index', 'manifest.json'), c);
    for (const s of sidecars) {
        const record = await recordFor(store, s, c);
        const better = !runsPastEnd(record) && worthRebuilding(s, record, !!record && (!!s.source || !!s.unmatched) && s.source !== sourceHash(record));
        // Made from the wrong upload: all of it again, from one that's found by the listing's length.
        if (s.wrongCut) {
            const {video, ...song} = again(s);
            missing.push({...song, duration: s.listed, recut: true, parts: wouldAdd(record), ...(better ? {record} : {})});
            continue;
        }
        // From before stages had their own folders: its stages are in its song file, so it's all of them or none. swell-split-stages.py moves them.
        if (s.inline) {
            if (better)
                waiting.push({...again(s), record});
            continue;
        }
        const due = stagesDue(s, sampleIndex);
        const redo = STAGES.filter(x => due.includes(x) || (better && x === 'words'));
        // It had no lyrics, and now it can.
        const parts = redo.filter(x => due.includes(x) || !builtRank(s));
        if (redo.length)
            (parts.length ? missing : waiting).push({...again(s), redo, parts, ...(better ? {record} : {})});
    }
    return {missing, better: waiting};
}

const preparedAs = async (song, c) => {
    const path = await alreadyPrepared(song.artist, song.title, song.duration ?? 0, c);
    return path && GLib.path_get_basename(path);
};

// {songs, list, settled, tabs}. songs is every song there is, each once: {artist, title, duration, on, albums}, with file if it's prepared, failed or noAudio
// (its entry in failed.json), why if it isn't coming, and place if it is. A prepared one with parts to do has a place too, after the rest, and they're in redo,
// unless that's all of them. on says which tabs a song is under, and what release it's on there. An unconfirmed one is
// a length only lrclib claims. list is those in line, in order, with the jobs that aren't songs. settled is what was asked for that turns out to be prepared,
// for whoever holds the lock on requests.json to drop.
// listed: the artists with a tab on the page. The worker has no use for the songs only the page shows, so without that it gets list and settled.
export async function allSongs({artists, limit = SONGS_PER_ARTIST, onlySamples = false, store, listed = null}, c = null) {
    const [requests, entries, uploads, plays] = await Promise.all([dataDir('requests.json'), dataDir('failed.json'), cacheDir('uploads.json'), dataDir('plays.json')].map(f => readJson(f, c)));
    const held = new SongSet((entries ?? []).filter(e => !e.job));
    const jobs = (entries ?? []).filter(e => e.job);
    const songs = [], known = new SongSet(), byFile = new Map(), list = [], stuck = [];
    const now = Date.now() / 1000;
    // Nothing on YouTube: it waits until its recheck. A length only lrclib claims has none, and stays out unless someone plays it at that length, or it turns
    // out to be a release's. Knowing of a video it wasn't tried with settles that sooner.
    const resting = (entry, song) => !!entry?.no_audio && (!song.video || song.video === entry.video) && (entry.recheck_at ? now < entry.recheck_at : !song.request && !!song.unconfirmed);
    // The one place that says whether this is a song already here: by its name and length, or by the file it's prepared as.
    const add = async ({on = {}, names = [], ...song}, coming = false) => {
        let it = song.file ? null : known.get(song);
        const file = it?.file ?? song.file ?? await preparedAs(song, c);
        it ??= byFile.get(file);
        if (!it) {
            const entry = held.get(song);
            it = {...song, ...timersOf(entry), on: {}, names: [], ...(file ? {file} : entry?.reason ? {failed: entry} : entry?.no_audio ? {noAudio: entry} : {})};
            songs.push(it);
            if (file)
                byFile.set(file, it);
            else if (coming && !it.why && !it.failed && !resting(entry, song))
                list.push(it);
        }
        for (const field of ['record', 'album', 'video'])
            it[field] ??= song[field];
        for (const [tab, release] of Object.entries(on))
            it.on[tab] ??= release;
        it.names.push(...names);
        [song, ...names].forEach(n => known.add(it, n));
        return it;
    };
    const settled = [];
    for (const r of requests ?? []) {
        if (r.job) {
            const entry = jobs.find(e => e.job === r.job && e.path === r.path);
            if (!entry?.reason)
                list.push({...r, ...timersOf(entry), request: true});
        } else if (!onlySamples && (await add({...r, request: true}, true)).file) {
            settled.push(r);
        }
    }
    const walker = new Prefetcher(null, store), searches = new Map();
    const lookUp = async (artist, most) => {
        const {songs: found, ...search} = await songsOf(artist, uploads, most, walker, c);
        searches.set(artist, search);
        return found;
    };
    if (!onlySamples) {
        const names = [...artists, ...(await liveAsks()).map(a => a.tab)];
        const mine = names.length ? (await allSidecars(c)).filter(s => names.some(n => artistsMatch(s.artist, n))) : [];
        const {missing, better} = await unfinished(mine, store, c);
        const redo = ({parts, lrclib, recut, ...s}) => {
            const entry = held.get(s);
            // Nothing on YouTube at the right length. What it has will have to do until that's looked for again.
            if (!recut || !resting(entry, s))
                (entry?.reason ? stuck : list).push({...s, ...timersOf(entry), ...(entry?.reason ? {failed: entry} : {})});
        };
        const lists = [];
        for (const artist of artists)
            lists.push(await lookUp(artist, limit));
        const {places, find} = placesIn(lists);
        const about = who => ({who, plays: Object.entries(plays ?? {}).reduce((n, [a, count]) => n + (artistsMatch(a, artists[who]) ? count : 0), 0)});
        const artistOf = artists.map((_, who) => about(who));
        const line = [];
        for (const [song, place] of places) {
            if (!song.why)
                line.push({...artistOf[place.who], ...place, parts: wouldAdd(song.record, !searches.get(artists[place.who]).pending), song});
        }
        for (const s of missing) {
            // A listing of its own that no list has goes after those that are on one.
            const who = Math.max(0, artists.findIndex(a => artistsMatch(s.artist, a))), tier = songTier(s, artists[who] ?? s.artist);
            const place = find(s) ?? (s.lrclib && find({...s.lrclib, duration: s.duration})) ?? {who, tier, nth: 1 + (lists[who] ?? []).filter(x => x.tier === tier).length};
            line.push({...artistOf[place.who], ...place, parts: s.parts, redo: s});
        }
        for (const x of lineUp(line))
            await (x.redo ? redo(x.redo) : add(x.song, true));
        // What's past one artist's limit may be in line for another.
        for (const song of listed ? lists.flat().filter(s => s.why) : [])
            await add(song, true);
        better.forEach(redo);
    }
    const line = backOfTheLine(list);
    if (!listed)
        return {list: line, settled};

    const played = await readJson(dataDir('played-songs.json'), c);
    for (const s of await allSidecars(c, file => !byFile.has(file)))
        await add({artist: s.artist, title: s.title, duration: s.duration, file: s.file, names: s.lrclib ? [s.lrclib] : []});
    for (const e of (entries ?? []).filter(x => !x.job && (x.reason || x.recheck_at)))
        await add({artist: e.artist, title: e.title, duration: e.duration ?? 0});
    for (const p of Object.values(played ?? {}))
        await add({artist: p.artist, title: p.title, duration: p.length ?? 0, video: p.video, names: [p], why: 'played'});

    // Anything that isn't on a listed artist's tab goes under one it fits, or the first name it credits.
    const tabs = mergeArtists(listed, artists);
    const fits = artist => tabs.filter(t => artistsMatch(artist, t));
    for (const artist of [...Object.keys(plays ?? {}), ...songs.filter(s => !Object.keys(s.on).length).map(s => s.artist)]) {
        const first = fits(artist).length ? null : splitArtists(cleanArtist(artist).artist)[0];
        if (first)
            tabs.push(first);
    }
    for (const tab of tabs.filter(t => !artists.includes(t))) {
        const theirs = await lookUp(tab, Infinity);
        // A catalog sharing no song with what's known here is a namesake's, but knowing nothing means there's nothing to doubt it with.
        const heardOf = theirs.some(s => !s.on[tab]) || songs.some(s => artistsMatch(s.artist, tab));
        const shared = theirs.some(s => s.unconfirmed || (s.on[tab] && (s.names.length || known.named(s).length)));
        for (const song of theirs.filter(s => !s.on[tab] || !heardOf || shared))
            await add(song);
    }
    for (const it of songs)
        fits(it.artist).forEach(tab => (it.on[tab] ??= null));

    line.forEach((x, place) => {
        const it = x.job || x.replaces ? byFile.get(GLib.path_get_basename(x.path ?? x.replaces)) : x;
        if (it)
            Object.assign(it, x.job ? {sampleQueued: x} : {place, redo: x.redo});
    });
    for (const x of stuck)
        Object.assign(byFile.get(GLib.path_get_basename(x.replaces)) ?? {}, {failed: x.failed, redo: x.redo});
    for (const e of jobs.filter(j => j.reason))
        Object.assign(byFile.get(GLib.path_get_basename(e.path)) ?? {}, {sampleFailed: e});
    // Nowhere at this length, and prepared at another since.
    const moved = it => {
        const made = it.noAudio && it.place === undefined && known.named(it).find(x => x.file);
        for (const [tab, release] of Object.entries(made ? it.on : {}))
            made.on[tab] ??= release;
        return !!made;
    };
    const shown = songs.filter(it => !moved(it));
    // lrclib's word on each: it has a record, or it said it has none, or nobody's asked. An album's songs are looked at together.
    const answers = await store.answers(shown.map(s => ({artist: s.artist, title: s.title, duration: s.duration ?? 0, album: s.album ? `${s.group}\n${s.album}` : ''})), c);
    answers.forEach(({record, asked, doubted}, i) => {
        const it = shown[i], r = record ?? it.record;
        it.listing = r ? {id: r.id, artist: r.artistName, title: r.trackName, album: r.albumName, duration: r.duration, instrumental: r.instrumental, word: r.hasWordSync, synced: !!r.syncedLyrics, plain: !!r.plainLyrics} : null;
        // A full page of other songs isn't proof, but it's the answer until the next time it's asked about.
        it.unasked = !r && (doubted || missedAgo(asked, it.duration ?? 0) === Infinity);
    });
    return {songs: shown.map(({names, record: _r, ...s}) => ({...s, albums: [s.album, ...names.map(n => n.album)].filter(Boolean)})), list: line, settled, tabs: tabs.map(name => ({name, ...searches.get(name)}))};
}

// What the worker wants to know: the first song that's due, and if none is, when one will be.
export function nextFrom(list, now = Date.now() / 1000) {
    const next = list.find(s => (s.not_before ?? 0) <= now) ?? null;
    return {next, count: list.length, due: next || !list.length ? null : Math.min(...list.map(s => s.not_before ?? 0))};
}

// Asks about songs that may be prepared already. Word timing done by hand goes into their files. lrclib being down is for another time.
async function askAgain(walker, songs, c) {
    try {
        for (const song of songs) {
            const {hit} = await walker.ask(song, c, 0);
            if (song.file && hit?.hasWordSync && !runsPastEnd(hit))
                await adoptWordSync(dataDir('tracks', song.file), hit, c);
        }
    } catch (e) {
        if (!(e instanceof Outage))
            throw e;
    }
}

// The songs clicked on lrclibup, asked about directly, so a publish shows up well before the next search.
export const askAboutClicked = async (walker, c = null) => askAgain(walker, await liveAsks(), c);

// Prepared songs with nothing good to show for themselves, each about once a week and only a few at a time, since a walk is already asking lrclib plenty.
export async function recheckSongs(artists, walker, c = null) {
    const due = [];
    for (const s of await allSidecars(c)) {
        if (s.instrumental || !artists.some(n => artistsMatch(s.artist, n)))
            continue;
        // What's already in the store needs no asking, and that's where the walk just put any edits it saw.
        const held = await walker.store.findFor(s, asTrack(s), c);
        if (held?.hasWordSync && await adoptWordSync(dataDir('tracks', s.file), held, c))
            continue;
        if (!worthAskingAgain(s))
            continue;
        const at = (await walker.store.asked(s, c))?.at ?? 0;
        if (Date.now() - at > RECHECK_EVERY_MS)
            due.push({...s, at});
    }
    due.sort((a, b) => a.at - b.at);
    await askAgain(walker, due.slice(0, RECHECKS_PER_RUN), c);
}

// Which artists the settings say, read fresh each time, so a name just added or removed counts straight away. Null if the schema isn't where it can be found.
export function settingsFromDisk(extDir) {
    const dir = GLib.build_filenamev([extDir, 'schemas']);
    let source = Gio.SettingsSchemaSource.get_default();
    if (GLib.file_test(`${dir}/gschemas.compiled`, GLib.FileTest.EXISTS))
        source = Gio.SettingsSchemaSource.new_from_directory(dir, source, false);
    const schema = source?.lookup('org.gnome.shell.extensions.swell', true);
    return schema ? new Gio.Settings({settings_schema: schema}) : null;
}
