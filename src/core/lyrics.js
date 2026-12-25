// Finds lyrics for a track exactly once: single flight, cancelled on track change, strict about matches.
//
//   sidecar -> the lyrics store -> /api/get, /api/search, /api/search?q= -> /api/search by "artist title"
//
// lrclib sheds load with 503s at random, per request, sometimes for hours. So each artist + title goes round all its
// endpoints, which ask the same strict question, until one answers; it keeps going with backoff for as long as the
// track is current. A failed request is never cached and never counts as "nothing". Showing nothing beats showing another song's lyrics. Everything learned goes in the
// store, where the Songs page and the artist walk read it too.
import Gio from 'gi://Gio';
import {isCancelled, sleep} from './io.js';
import {adoptWordSync, loadSidecar, loadSidecarByLyrics, sourceHash} from './sidecar.js';
import {missedAgo} from './lyricsStore.js';
import {acceptExact, candidatesFor, isSong, pickWithArtist} from '../lib/matching.js';
import {parseLrc, parseLyricsfile, plainLetters} from '../lib/lyricsModel.js';

export const NO_LYRICS = Object.freeze({kind: 'none', lines: [], plain: null, source: null});
export const PENDING = Object.freeze({kind: 'pending', lines: [], plain: null, source: null});

// How often a song played asks lrclib whether its words have since been timed by hand, or that timing edited.
export const REVALIDATE_MS = 24 * 3600 * 1000;
// How long a miss stands before the song is asked about again.
export const MISS_KEPT_MS = 3 * 24 * 3600 * 1000;
// lrclib lists this many and has no second page, so a full one may have left the song out.
export const SEARCH_PAGE = 20;

const fromSidecar = s => ({
    model: {kind: 'synced', lines: s.lines, plain: null, source: 'sidecar', origin: s.origin ?? null, words: s.lines.some(l => l.words)},
    sidecar: s,
});

// Turns an lrclib record into the UI's model. Word sync wins, and falls back to line sync if the YAML is unusable.
export function modelFromRecord(rec, durationMs) {
    if (rec.instrumental)
        return {kind: 'instrumental', lines: [], plain: null, source: 'lrclib', id: rec.id};
    if (rec.hasWordSync && rec.lyricsfile) {
        const lf = parseLyricsfile(rec.lyricsfile, durationMs);
        if (lf?.instrumental)
            return {kind: 'instrumental', lines: [], plain: null, source: 'lrclib', id: rec.id};
        if (lf?.lines.length)
            return {kind: 'synced', lines: lf.lines, plain: null, source: 'lrclib', id: rec.id, words: lf.hasWords};
    }
    if (rec.syncedLyrics) {
        const lines = parseLrc(rec.syncedLyrics, durationMs);
        if (lines.length)
            return {kind: 'synced', lines, plain: null, source: 'lrclib', id: rec.id, words: false};
    }
    if (rec.plainLyrics)
        return {kind: 'plain', lines: [], plain: plainLetters(rec.plainLyrics), source: 'lrclib', id: rec.id};
    return NO_LYRICS;
}

export class LyricsService {
    // onProvenWrong(artist) fires when lrclib turns out to have a song it was said not to.
    constructor(client, store, onProvenWrong = () => {}) {
        this.client = client;
        this.store = store;
        this.onProvenWrong = onProvenWrong;
        this.flight = null;
    }

    destroy() {
        this.cancel();
    }

    cancel() {
        this.flight?.cancellable.cancel();
        this.flight = null;
        this.revalidating?.cancel();
        this.revalidating = null;
    }

    // onSidecar(sidecar|null) fires as soon as the disk says whether one exists, without waiting for the network.
    // onBusy() fires when lrclib failed a request and we're still trying.
    // onResult(model, sidecar) fires when the answer is known. A second call while the same lookup runs is a no-op.
    // What's on disk shows at once, then is revalidated: if lrclib has the words timed by hand, or has edited the timing they came with, that's saved
    // (for a prepared song, into the sidecar) and onResult fires a second time with it.
    fetch(track, onResult, onSidecar = null, onBusy = null) {
        const key = this.store.metadataKey(track);
        if (this.flight?.key === key)
            return;
        this.cancel();
        const cancellable = new Gio.Cancellable();
        const flight = {key, cancellable};
        this.flight = flight;
        this._onBusy = onBusy;
        this._run(track, cancellable, onSidecar).then(({model, sidecar, record}) => {
            if (this.flight === flight && !cancellable.is_cancelled()) {
                this.flight = null;
                onResult(model, sidecar);
                if (sidecar?.path && model.source === 'sidecar' && model.kind === 'synced')
                    this._startRevalidate(this.revalidate(track, sidecar, cancellable), cancellable, onResult);
                else if (record)
                    this._startRevalidate(this._refresh(track, record, sidecar, cancellable), cancellable, onResult);
            }
        }).catch(e => {
            if (!isCancelled(e))
                console.warn(`lyrics lookup: ${e.message}`);
        });
    }

    async _run(track, cancellable, onSidecar) {
        const durationMs = track.lengthSec * 1000;
        const sidecar = await loadSidecar(track, cancellable).catch(e => {
            if (isCancelled(e))
                throw e;
            return null;
        });
        onSidecar?.(sidecar);
        if (sidecar?.lines?.length) {
            // An artist walk may have found this song word-synced since it was prepared, or its listing edited. No network here: the sidecar is ready to show.
            const indexed = await this.store.findFor(sidecar, track, cancellable);
            if (indexed?.hasWordSync && await adoptWordSync(sidecar.path, indexed, cancellable)) {
                const fresh = await loadSidecar(track, cancellable);
                if (fresh?.lines?.length)
                    return fromSidecar(fresh);
            }
            return fromSidecar(sidecar);
        }

        if (sidecar?.instrumental)
            return {model: {kind: 'instrumental', lines: [], plain: null, source: 'sidecar'}, sidecar};

        const rec = await this.lookupRecord(track, cancellable);
        // No name found it, but these words might. onResult brings that sidecar along.
        if (rec && !sidecar) {
            const late = await loadSidecarByLyrics(track, rec, cancellable).catch(e => {
                if (isCancelled(e))
                    throw e;
                return null;
            });
            if (late?.lines?.length)
                return fromSidecar(late);
        }
        return {model: rec ? modelFromRecord(rec, durationMs) : NO_LYRICS, sidecar, record: rec};
    }

    _startRevalidate(asking, cancellable, onResult) {
        // Quietly: the lyrics are already showing, so lrclib being busy isn't news.
        this._onBusy = null;
        this.revalidating = cancellable;
        asking.then(next => {
            if (this.revalidating === cancellable && !cancellable.is_cancelled()) {
                this.revalidating = null;
                if (next)
                    onResult(next.model, next.sidecar);
            }
        }).catch(e => {
            if (!isCancelled(e))
                console.warn(`lyrics revalidate: ${e.message}`);
        });
    }

    // The sidecar with lrclib's hand-timed words in it, or null if lrclib has none it doesn't have (or was asked less than a day ago).
    async revalidate(track, sidecar, cancellable) {
        const {lookups} = candidatesFor(track);
        const from = /word sync/.test(sidecar.origin ?? '') ? sidecar.lrclib ?? {} : null;
        if (from && !(from.id && from.artist && from.title))
            return null;
        let rec = await this.store.findFor(sidecar, track, cancellable);
        if (from || !rec?.hasWordSync) {
            const asked = await Promise.all([...lookups, ...(from ? [from] : [])].map(want => this.store.asked(want, cancellable)));
            if ((from || rec) && asked.some(note => note && Date.now() - note.at < REVALIDATE_MS))
                return null;
            if (from)
                await this._askForEdit(from, cancellable);
            rec = from ? await this.store.findFor(sidecar, track, cancellable) : await this._lookup(track, cancellable);
        }
        if (!rec?.hasWordSync || !await adoptWordSync(sidecar.path, rec, cancellable))
            return null;
        const fresh = await loadSidecar(track, cancellable);
        return fresh?.lines?.length ? fromSidecar(fresh) : null;
    }

    // The same for a song that isn't prepared: what lrclib has now in place of the record held, or null if that's the same (or was asked less than a day
    // ago, as it was if the record only just came from there). One that's word-synced can only have been edited. Anything less may have been beaten.
    async _refresh(track, record, sidecar, cancellable) {
        const from = record.hasWordSync ? {id: record.id, artist: record.artistName, title: record.trackName, album: record.albumName} : null;
        const asked = await Promise.all([...candidatesFor(track).lookups, ...(from ? [from] : [])].map(want => this.store.asked(want, cancellable)));
        if (asked.some(note => note && Date.now() - note.at < REVALIDATE_MS))
            return null;
        if (from)
            await this._askForEdit(from, cancellable);
        else
            await this._lookup(track, cancellable);
        const now = await this.store.find(track, cancellable);
        return now && sourceHash(now) !== sourceHash(record) ? {model: modelFromRecord(now, track.lengthSec * 1000), sidecar} : null;
    }

    // Saves this very listing as lrclib has it now. One request, noted even if it failed, since it's only to catch an edit. It's a search because /api/get
    // can answer with the old text for a while, and has the album because a popular song has more listings than a search returns.
    async _askForEdit(from, cancellable) {
        const {id, artist, title, album} = from;
        const r = await this._try(() => this.client.search({artist_name: artist, track_name: title, album_name: album}, {cancellable, background: true}));
        await this.store.noteAsked(from, {record: {artistName: artist, trackName: title}}, cancellable);
        const rec = r?.kind === 'ok' && Array.isArray(r.json) ? r.json.find(x => x.id === id) : null;
        if (rec)
            await this.store.putRecord(rec, cancellable);
    }

    // The record for a track or null, from the shared store if it's known. swell-prep comes in here too.
    async lookupRecord(track, cancellable) {
        return await this.store.find(track, cancellable) ?? this._lookup(track, cancellable);
    }

    // What lrclib answered, for each of a track's lookups it settles. All it listed of the song is kept, or a miss would only be about the length asked
    // for. Losing a cache write costs an ask later, and not these lyrics.
    async _learned(wants, track, {hit = null, listed = [], full = false}, cancellable) {
        try {
            const own = listed.filter(r => wants.some(want => isSong(r, want)));
            for (const rec of new Set([...own, ...(hit ? [hit] : [])]))
                await this.store.putRecord(rec, cancellable);
            let overturned = false;
            for (const want of wants)
                overturned = await this.store.noteAsked({...want, duration: track.lengthSec}, {record: hit, none: !own.length && !full}, cancellable) || overturned;
            if (overturned)
                this.onProvenWrong(wants[0].artist);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            console.warn(`lyrics cache: ${e.message}`);
        }
        return hit;
    }

    // One round: returns a result, or 'cancelled' (throws), or null if it failed.
    async _try(send) {
        const r = await send();
        if (r.kind === 'cancelled')
            throw new Gio.IOErrorEnum({code: Gio.IOErrorEnum.CANCELLED, message: 'cancelled'});
        if (r.kind === 'fail') {
            this._lastRetryAfter = Math.max(this._lastRetryAfter ?? 0, r.retryAfterMs);
            this._onBusy?.();
            return null;
        }
        return r;
    }

    async _pause(attempt, cancellable) {
        const backoff = Math.min(30_000, 1500 * 1.7 ** attempt) * (0.7 + Math.random() * 0.6);
        await sleep(Math.max(backoff, this._lastRetryAfter ?? 0), cancellable);
        this._lastRetryAfter = 0;
    }

    // /api/get answers with one record of a song, whichever it likes, and lrclib can hold several: the same words on each album, and only one with
    // word timing. So anything less than word timing gets one look at the rest. If lrclib won't answer, the record in hand is still good.
    async _bestOf(record, wants, track, opts) {
        const [want] = wants;
        if (record.hasWordSync)
            return this._learned(wants, track, {hit: record}, opts.cancellable);
        const r = await this._try(() => this.client.search({artist_name: want.artist, track_name: want.title}, opts)) ??
            await this._try(() => this.client.search({q: `${want.artist} ${want.title}`}, opts));
        const listed = r?.kind === 'ok' && Array.isArray(r.json) ? r.json : [];
        return this._learned(wants, track, {hit: pickWithArtist([record, ...listed], want, track.lengthSec) ?? record, listed}, opts.cancellable);
    }

    async _lookup(track, cancellable) {
        const {lookups} = candidatesFor(track);
        const dur = track.lengthSec;
        const opts = {cancellable};

        const durationParam = dur >= 1 && dur <= 3600 ? Math.round(dur) : null;
        const missed = async song => missedAgo(await this.store.asked(song, cancellable), dur) < MISS_KEPT_MS;
        // What's still unanswered for each lookup. "exact" is /api/get; "listed" is either form of search, and
        // "uploads" the one for a channel's name as the artist and the real one in the title.
        const open = [];
        for (const want of lookups) {
            if (!await missed(want))
                open.push({want, exact: true, exactNoAlbum: !!track.album, listed: true, uploads: true});
        }
        // One lookup finding it settles the others that came up empty: they weren't wrong about the song, only about what it's called.
        const tried = o => open.filter(x => x !== o && x.listing).map(x => x.want);
        for (let attempt = 0; open.some(o => o.exact || o.exactNoAlbum || o.listed || o.uploads); attempt++) {
            if (attempt > 0)
                await this._pause(attempt - 1, cancellable);
            for (const o of open) {
                const {want} = o;
                if (o.exact) {
                    const r = await this._try(() => this.client.get({
                        artist_name: want.artist, track_name: want.title, album_name: track.album, duration: durationParam,
                    }, opts));
                    if (r) {
                        o.exact = false;
                        if (r.kind === 'ok' && acceptExact(r.json, want, dur))
                            return this._bestOf(r.json, [want, ...tried(o)], track, opts);
                    }
                }
                // Browser albums are often wrong or a playlist's name, and that mustn't lose the match.
                if (!o.exact && o.exactNoAlbum) {
                    const r = await this._try(() => this.client.get({
                        artist_name: want.artist, track_name: want.title, duration: durationParam,
                    }, opts));
                    if (r) {
                        o.exactNoAlbum = false;
                        if (r.kind === 'ok' && acceptExact(r.json, want, dur))
                            return this._bestOf(r.json, [want, ...tried(o)], track, opts);
                    }
                }
                if (o.listed) {
                    let r = await this._try(() => this.client.search({artist_name: want.artist, track_name: want.title}, opts));
                    r ??= await this._try(() => this.client.search({q: `${want.artist} ${want.title}`}, opts));
                    if (r) {
                        o.listed = false;
                        const listed = r.kind === 'ok' && Array.isArray(r.json) ? r.json : [];
                        const hit = pickWithArtist(listed, want, dur);
                        if (hit)
                            return this._learned([want, ...tried(o)], track, {hit, listed}, cancellable);
                        o.listing = {listed, full: listed.length >= SEARCH_PAGE};
                    }
                }
                if (!o.listed && o.uploads) {
                    const r = await this._try(() => this.client.search({track_name: `${want.artist} ${want.title}`}, opts));
                    if (r) {
                        o.uploads = false;
                        const listed = r.kind === 'ok' && Array.isArray(r.json) ? r.json : [];
                        const hit = pickWithArtist(listed, want, dur);
                        if (hit)
                            return this._learned([want, ...tried(o)], track, {hit, listed}, cancellable);
                        o.listing.listed.push(...listed);
                    }
                }
            }
        }
        for (const {want, listing} of open)
            await this._learned([want], track, listing, cancellable);
        return null;
    }
}
