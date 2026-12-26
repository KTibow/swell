// The artist search. It finds lyrics for the list in Settings, with or without prepared songs, in its own process (helper/lyrics-tool.js) so that
// none of this reading and waiting is the shell's. Every song it learns about goes in the lyrics store, which is what says whether lrclib has one.
//
// Which songs there are is the catalog's to say (albumCatalogs.js). lrclib has no artist listing: /api/search needs q or track_name, returns at most
// 20 and has no pagination. So it goes in two steps. First q=<artist>, then q=<artist> <album> for each album, from the catalog or typed by an
// uploader: 20 records a request, but never proof that a song is missing. Then the catalog's songs that still have no record, one search each, which is.
//
// One request every 1.5 s. The first step's progress is the artist's own file, and the second's is what the store says was asked, so it carries on after
// a restart, a lock, or in another process. walk.lock keeps it to one walker across the extension and the terminal.
import Gio from 'gi://Gio';
import {knownReleases} from './albumCatalogs.js';
import {cacheDir, dataDir, ensureDir, loadBytes, nameFraction, readJson, sha256, sleep, writeJson} from './io.js';
import {SEARCH_PAGE} from './lyrics.js';
import {blobOf, missedAgo} from './lyricsStore.js';
import {alreadyPrepared} from './sidecar.js';
import {catalogTracks, releaseKey} from '../lib/albumCatalog.js';
import {acceptExact, artistsMatch, isSong, lyricPrint, normalize, rankFits, runsPastEnd, searchFor, SongFolder, songTier} from '../lib/matching.js';
import {artistSongs, SONGS_PER_ARTIST, worthCounting} from '../lib/songOrder.js';

const SPACING_MS = 1500;
const FAIL_PAUSE_MS = 15_000;
const MAX_FAIL_PAUSE_MS = 15 * 60 * 1000;
const LOCK_PATIENCE_MS = 10_000;
const LOCK_POLL_MS = 3000;
const MAX_QUERIES_PER_ARTIST = 40;
// Searched for beside the artist's name like albums are. The stores leave out the songs only some edition of an album has, and a search for the album itself
// comes back full of the ones they do have.
const EDITIONS = ['anniversary', 'bonus', 'edition'];
const WALK_TTL_MS = 7 * 24 * 3600 * 1000;
// A song lrclib didn't have gets asked about again after about this long. Someone may have added it.
const MISS_TTL_MS = 30 * 24 * 3600 * 1000;

export const searchStatusPath = () => cacheDir('search-status.json');
const artistPath = name => cacheDir('artists', `${sha256(normalize(name))}.json`);
const lockPath = () => cacheDir('walk.lock');
const now = () => Math.floor(Date.now() / 1000);
// Each name's own share of a schedule, so what was asked about in one go doesn't come due in one go.
const about = (ms, name) => ms * (0.75 + nameFraction(normalize(name)) / 2);

// What was played by them, for the songs their catalog doesn't have.
const playedBy = async (artist, c) => Object.values(await readJson(dataDir('played-songs.json'), c) ?? {})
    .filter(p => artistsMatch(p.artist, artist)).map(p => ({artist: p.artist, title: p.title, duration: p.length ?? 0, album: ''}));

// lrclib stayed down for as long as the caller had patience for.
export class Outage extends Error {}

export class Prefetcher {
    constructor(client, store, {spacingMs = SPACING_MS, failPauseMs = FAIL_PAUSE_MS, log = () => {}} = {}) {
        Object.assign(this, {client, store, spacingMs, failPauseMs, log});
        this.startedAt = Date.now();
        this.progress = {};
    }

    async _status(value, c) {
        this.lastStatus = {...value, updated: now()};
        await writeJson(searchStatusPath(), this.lastStatus, c);
    }

    // One request, however long it takes to get an answer. Throws an Outage if that's longer than patienceMs.
    async _request(send, c, patienceMs = null) {
        for (let fails = 0, downSince = 0; ;) {
            const wait = (this.nextAt ?? 0) - Date.now();
            if (wait > 0)
                await sleep(wait, c);
            const r = await send({background: true, cancellable: c});
            this.nextAt = Date.now() + this.spacingMs;
            if (r.kind === 'cancelled')
                throw new Gio.IOErrorEnum({code: Gio.IOErrorEnum.CANCELLED, message: 'cancelled'});
            if (r.kind !== 'fail')
                return r;
            // lrclib is shedding load, which can last hours. Back off further each time, and say how long.
            downSince ||= Date.now();
            let pause = Math.max(Math.min(MAX_FAIL_PAUSE_MS, this.failPauseMs * 1.7 ** fails), r.retryAfterMs) * (0.8 + Math.random() * 0.4);
            fails++;
            if (this.progress.state)
                await this._status({...this.progress, busy: true, until: now() + Math.ceil(pause / 1000)}, c);
            this.log(`lrclib is busy, trying again in ${Math.ceil(pause / 1000)} s`);
            if (patienceMs !== null) {
                const left = patienceMs - (Date.now() - downSince);
                if (left <= 0)
                    throw new Outage('lrclib keeps failing');
                pause = Math.min(pause, left);
            }
            await sleep(pause, c);
        }
    }

    // False if another walker still holds it after the patience ran out.
    async _lock(c, patienceMs) {
        await ensureDir(cacheDir(), c);
        const giveUpAt = patienceMs === null ? Infinity : Date.now() + Math.min(patienceMs, LOCK_PATIENCE_MS);
        for (;;) {
            try {
                await new Promise((resolve, reject) => {
                    Gio.File.new_for_path(lockPath()).create_async(Gio.FileCreateFlags.NONE, 0, c, (f, res) => {
                        try {
                            const out = f.create_finish(res);
                            out.write_all(new TextEncoder().encode(String(new Gio.Credentials().get_unix_pid())), null);
                            out.close(null);
                            resolve();
                        } catch (e) {
                            reject(e);
                        }
                    });
                });
                return true;
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    throw e;
            }
            const pid = parseInt(new TextDecoder().decode(await loadBytes(lockPath(), c).catch(() => new Uint8Array())));
            const alive = pid && pid !== new Gio.Credentials().get_unix_pid() &&
                await loadBytes(`/proc/${pid}/stat`, c).then(() => true, () => false);
            if (alive) {
                if (Date.now() >= giveUpAt)
                    return false;
                await sleep(Math.min(LOCK_POLL_MS, giveUpAt - Date.now()), c);
            } else {
                await this._unlock();
            }
        }
    }

    _unlock() {
        return new Promise(resolve => {
            Gio.File.new_for_path(lockPath()).delete_async(0, null, (f, res) => {
                try {
                    f.delete_finish(res);
                } catch (e) {
                    // someone else got there first
                }
                resolve();
            });
        });
    }

    // Returns {pending: [artists not finished]}. With patienceMs, lrclib being down for that long ends the call with what it has, and the rest is
    // there for the next one. Without it, it never gives up. onSongs gets each batch of an artist's saved songs, and onArtist says when the first step
    // is over for one, since the second only fills in lyrics for songs that are already known. last runs at the end of a finished one, still as the only
    // walker.
    async walk(rawNames, c = null, {patienceMs = null, onSongs = null, onArtist = null, last = null} = {}) {
        const names = [...new Set(rawNames.map(a => a.trim()).filter(Boolean))];
        const walks = new Map(), known = new Map();
        let down = false;
        if (!await this._lock(c, patienceMs)) {
            for (const artist of names) {
                const st = await readJson(artistPath(artist), c);
                walks.set(artist, st);
                if (st?.songs.length)
                    await onSongs?.(artist, st.songs);
                await onArtist?.(artist, !!st?.done);
            }
            return {pending: names.filter(a => !walks.get(a)?.done)};
        }
        const found = () => [...walks.values()].reduce((n, st) => n + (st?.songs.length ?? 0), 0);
        const step = async (artist, run) => {
            this.progress = {state: 'searching', artist, artist_index: names.indexOf(artist) + 1, artists: names.length, found: found()};
            try {
                if (!down)
                    await run();
            } catch (e) {
                if (!(e instanceof Outage))
                    throw e;
                down = true;
            }
        };
        try {
            for (const artist of names) {
                const st = await readJson(artistPath(artist), c) ?? {artist, queue: [artist], albums: [], asked: 0, songs: [], done: false};
                walks.set(artist, st);
                // What it already had goes out first.
                if (st.songs.length)
                    await onSongs?.(artist, st.songs);
                const tracks = catalogTracks(await knownReleases(artist, c), artist);
                known.set(artist, tracks);
                await step(artist, () => this._searchAlbums(st, tracks, c, patienceMs, onSongs));
                await onArtist?.(artist, !st.queue.length);
            }
            for (const artist of names)
                await step(artist, async () => this._askMissing(walks.get(artist), [...known.get(artist), ...await playedBy(artist, c)], c, patienceMs));
            // If lrclib went down, the status stays on "busy" with its wait: this isn't finished, and it isn't a result.
            if (!down) {
                const results = names.map(artist => ({artist, found: walks.get(artist).songs.length, known: known.get(artist).length}));
                await this._status({state: 'done', artists: names.length, found: found(), results}, c);
                this.progress = {};
                await last?.();
            }
        } finally {
            await this._unlock();
        }
        return {pending: names.filter(a => !walks.get(a).done)};
    }

    // Keeps what a search listed, if it's by this artist. One it knows is saved again if its lyrics were edited. Returns only the listings that are new.
    async _keep(st, listed, c) {
        const known = new Map(st.songs.map(s => [s.id, s])), fresh = [];
        for (const rec of listed) {
            const held = known.get(rec.id);
            if (held?.blob === blobOf(rec) || !artistsMatch(rec.artistName, st.artist))
                continue;
            const entry = await this.store.putRecord(rec, c);
            if (held) {
                Object.assign(held, entry);
            } else {
                known.set(rec.id, entry);
                fresh.push(entry);
            }
        }
        st.songs.push(...fresh);
        return fresh;
    }

    // The first step: many songs a request.
    async _searchAlbums(st, tracks, c, patienceMs, onSongs) {
        const {artist} = st, path = artistPath(artist);
        if (st.done && Date.now() - (st.walkedAt ?? 0) >= about(WALK_TTL_MS, artist))
            Object.assign(st, {queue: [artist], albums: [], asked: 0, done: false});
        const releases = Map.groupBy(tracks, t => t.album);
        const searchName = album => `${artist} ${album}`;
        // The catalog's own go first. One-song releases are quicker asked about by song.
        const several = [...releases].filter(([album, list]) => list.length > 1 && normalize(album)).map(([album]) => album);
        const fresh = [...EDITIONS, ...several].filter(album => !st.albums.includes(normalize(album)));
        if (fresh.length) {
            if (st.done)
                Object.assign(st, {asked: 0, done: false});
            st.albums.push(...fresh.map(normalize));
            st.queue.splice(st.queue[0] === artist ? 1 : 0, 0, ...fresh.map(searchName));
        }
        const bySearch = new Map([...releases].map(([album, list]) => [searchName(album), list]));
        const known = new Set([...releases.keys()].map(releaseKey));
        while (st.queue.length) {
            const search = st.queue[0], list = bySearch.get(search);
            const worthIt = !list || (await this.store.answers(list, c)).filter(a => !(a.fits && a.record.hasWordSync)).length > 1;
            if (st.asked >= MAX_QUERIES_PER_ARTIST || !worthIt) {
                st.queue.shift();
                continue;
            }
            await this._status(this.progress, c);
            this.log(`${artist}: ${st.songs.length} found, ${st.queue.length} searches to go`);
            const r = await this._request(o => this.client.search({q: search}, o), c, patienceMs);
            st.queue.shift();
            st.asked++;
            const listed = Array.isArray(r.json) ? r.json : [];
            for (const rec of listed) {
                const album = normalize(rec.albumName);
                if (artistsMatch(rec.artistName, artist) && album && album !== 'null' && !st.albums.includes(album) && !known.has(releaseKey(rec.albumName))) {
                    st.albums.push(album);
                    st.queue.push(searchName(rec.albumName));
                }
            }
            const fresh = await this._keep(st, listed, c);
            this.progress.found += fresh.length;
            if (!st.queue.length)
                st.walkedAt = Date.now();
            await writeJson(path, st, c);
            if (fresh.length)
                await onSongs?.(artist, fresh);
        }
        st.walkedAt ??= Date.now();
    }

    // The second step: every song in the catalog that has no record, unless lrclib has already said it doesn't have it. One that's prepared has what it
    // needs, and recheckSongs looks for better.
    async _askMissing(st, tracks, c, patienceMs) {
        const path = artistPath(st.artist);
        const done = async value => {
            if (!!st.done !== value || !value)
                await writeJson(path, Object.assign(st, {done: value}), c);
        };
        for (const list of Map.groupBy(tracks, t => t.album).values()) {
            // One turning up puts the rest of its album in doubt, so the album is looked at again after each ask.
            for (const tried = new Set(); ;) {
                const answers = await this.store.answers(list, c);
                for (const {song, record, asked} of answers) {
                    if (record && asked?.none)
                        await this.store.noteAsked(song, {record, since: this.startedAt}, c);
                }
                let next = null;
                for (const {song, fits, asked, doubted} of answers) {
                    const settled = fits || (!doubted && missedAgo(asked, song.duration) < about(MISS_TTL_MS, song.title));
                    if (!next && !settled && !tried.has(song) && !await alreadyPrepared(song.artist, song.title, song.duration, c))
                        next = song;
                }
                if (!next)
                    break;
                tried.add(next);
                // Not done until this is over, so that a restart carries on with it.
                await done(false);
                await this._status(this.progress, c);
                this.log(`${st.artist}: asking about ${next.title}`);
                const fresh = await this._keep(st, (await this.ask(next, c, patienceMs)).listed, c);
                this.progress.found += fresh.length;
            }
        }
        for (const song of await this._leftOut(st, c)) {
            if (Date.now() - ((await this.store.asked(song, c))?.at ?? 0) < about(MISS_TTL_MS, song.title) || await alreadyPrepared(song.artist, song.title, song.duration, c))
                continue;
            await done(false);
            await this._status(this.progress, c);
            this.log(`${st.artist}: asking who else lists ${song.title}`);
            const fresh = await this._keep(st, (await this.ask(song, c, patienceMs)).listed, c);
            this.progress.found += fresh.length;
        }
        await done(true);
    }

    // The originals only lrclib has that the limit leaves out as things stand. The searches above turn up a listing or two of each, and only asking about one
    // shows how many there are, which is what gets it past the limit (artistSongs).
    async _leftOut(st, c) {
        const records = await this.songRecords(st.songs, new SongFolder(st.artist), c);
        const best = [...new Map(records.map(r => [r.song, r])).values()].filter(r => !r.instrumental);
        return artistSongs(st.artist, await knownReleases(st.artist, c), best, [], SONGS_PER_ARTIST).filter(s => s.why === 'over' && worthCounting(s));
    }

    // Asks lrclib about one song, and notes the answer. Goes past any miss it had. Returns {hit, listed}.
    async ask(song, c = null, patienceMs = null) {
        const {artist, title} = searchFor(song);
        const r = await this._request(o => this.client.search({artist_name: artist, track_name: title}, o), c, patienceMs);
        const listed = Array.isArray(r.json) ? r.json : [];
        const own = listed.filter(x => isSong(x, song));
        const full = listed.length >= SEARCH_PAGE;
        // The first whose lyrics fit inside its own length, as the store picks.
        const fits = rankFits(own, song.duration ?? 0);
        let hit = fits.find(x => !runsPastEnd(x)) ?? fits[0] ?? null;
        // Crowded out by remixes, most likely. This can find it by length, though not finding it proves nothing.
        if (!hit && full && song.duration) {
            const exact = await this._request(o => this.client.get({artist_name: artist, track_name: title, duration: Math.round(song.duration)}, o), c, patienceMs);
            if (exact.kind === 'ok' && acceptExact(exact.json, song, song.duration))
                own.push(hit = exact.json);
        }
        for (const rec of own)
            await this.store.putRecord(rec, c);
        await this.store.noteAsked(song, {record: hit, none: !own.length && !full, since: this.startedAt}, c);
        return {hit, listed: [...new Set([...listed, ...own])]};
    }

    // The saved records of one artist's listings, in order. A record that isn't the best of its song so far doesn't go out, and folder
    // remembers across calls, so each song's last record here is its best. song says which it is, and tier how much it's this artist's.
    // onMisfit gets each listing whose words run past its own end, since its length can't be right.
    async songRecords(songs, folder, c = null, onMisfit = () => {}) {
        const out = [];
        for (const s of songs) {
            if ((s.duration ?? 0) < 30)
                continue;
            const rec = await this.store.readBlob(s.blob, c);
            // Its words may have been saved by another listing, with another length.
            if (rec && runsPastEnd({...rec, duration: s.duration})) {
                onMisfit(s);
                continue;
            }
            const {song, better} = folder.add(s, lyricPrint(rec?.plainLyrics || rec?.syncedLyrics));
            if (better)
                // Listings with the same words share a blob, so its name and id may be another listing's.
                out.push({...rec, id: s.id, artistName: s.artist, trackName: s.title, albumName: s.album, duration: s.duration, song, tier: songTier(s, folder.artist)});
        }
        return out;
    }
}
