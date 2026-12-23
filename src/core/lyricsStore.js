// On-disk lyrics cache, shared with swell-prep through helper/lyrics-tool.js. Async only, and every write is atomic. It holds the one answer there
// is to "does lrclib have this song": the card, the Songs page and what to prepare next all ask here, and whoever finds out more says so here.
//
//   blobs/<sha256 of the lyrics>.json     the lrclib record. Remasters and re-uploads share a blob.
//   idx/<sha256 of an alias>/<id>.json    one listing: {id, artist, title, album, duration, blob, word, synced, plain, instrumental}, one per credit of the record
//   idx/<sha256 of an alias>/asked.json   when lrclib was last asked for this very song, and what came of it: see noteAsked
//   artists/<sha256 of the name>.json     which searches an artist's walk has made and what they turned up: see prefetch.js
//
// Found is a listing that fits. "lrclib doesn't have it" is a note that says none, with no listing. Neither is a song nobody has asked about. A listing
// always beats the note, so saving one is all it takes to put a wrong answer right. Failed requests are never written here.
import {cacheDir, listNames, readJson, sha256, writeJson} from './io.js';
import {
    candidatesFor, cleanTitle, credits, DURATION_TOLERANCE, isSong, namings, normalize, rankFits, runsPastEnd, songAliases, songTitle, trackIdentity,
} from '../lib/matching.js';
import {parseLyricsfile} from '../lib/lyricsModel.js';

const ASKED = 'asked.json';
// lrclib can answer with a listing's old text for a while after an edit, so for this long one that was replaced doesn't come back.
const EDIT_STANDS_MS = 7 * 24 * 3600 * 1000;

// A miss goes under the whole credit only: lrclib not having "A & B" says nothing about "A".
const askedPath = ({artist, title}) => {
    const {canon, version} = songTitle(title, artist);
    return cacheDir('idx', sha256(`${credits(artist)[0] ?? ''}\n${canon}\n${version}`), ASKED);
};

// How long ago lrclib said it has nothing for this song at this length. Infinity if it never did.
export function missedAgo(note, durationSec) {
    const covers = note?.none || (note?.duration && Math.abs(note.duration - durationSec) <= DURATION_TOLERANCE);
    return covers ? Date.now() - note.at : Infinity;
}

// Which blob a record's lyrics go in.
export const blobOf = rec => sha256(`${rec.lyricsfile ?? ''}\n${rec.syncedLyrics ?? ''}\n${rec.plainLyrics ?? ''}\n${rec.instrumental ? 'i' : ''}`);

const hasWords = rec => !!rec.hasWordSync && !!parseLyricsfile(rec.lyricsfile ?? '')?.hasWords;
// An edit can break a good listing: its words lose their times, or run past the end.
const spoils = (rec, held) => !runsPastEnd(held) && (runsPastEnd(rec) || (hasWords(held) && !hasWords(rec)));

export class LyricsStore {
    // once: each folder is read once and remembered, for a process that prints one list and is gone. Credits and spellings share a lot of folders.
    constructor({once = false} = {}) {
        this.folders = once ? new Map() : null;
    }

    _blobPath(hash) {
        return cacheDir('blobs', `${hash}.json`);
    }

    // The metadata as the player gave it, bucketed: a player's durations jitter by under a second.
    metadataKey(track) {
        return [normalize(track.artist), normalize(cleanTitle(track.title)), Math.round(track.lengthSec / 2)].join('\n');
    }

    readBlob(hash, cancellable) {
        return readJson(this._blobPath(hash), cancellable);
    }

    // Deduplicates by lyric content, and indexes under the record's own artist and title. An edited listing replaces what was held of it, unless that was
    // better. Returns the entry that's there now.
    async putRecord(rec, cancellable = null) {
        const blob = blobOf(rec);
        const paths = [...new Set(namings(rec).flatMap(n => songAliases(n.artist, n.title)))].map(key => cacheDir('idx', sha256(key), `${rec.id}.json`));
        const held = paths.length ? await readJson(paths[0], cancellable) : null;
        let was = held?.was;
        if (held?.blob && held.blob !== blob) {
            if (was?.blobs.includes(blob) && Date.now() - was.at < EDIT_STANDS_MS)
                return held;
            const lyrics = await this.readBlob(held.blob, cancellable);
            if (lyrics && spoils(rec, {...lyrics, duration: held.duration}))
                return held;
            was = {at: Date.now(), blobs: [...new Set([...was?.blobs ?? [], held.blob])]};
        }
        await writeJson(this._blobPath(blob), {
            id: rec.id, trackName: rec.trackName, artistName: rec.artistName, albumName: rec.albumName,
            duration: rec.duration, instrumental: !!rec.instrumental, hasWordSync: !!rec.hasWordSync,
            plainLyrics: rec.plainLyrics ?? null, syncedLyrics: rec.syncedLyrics ?? null,
            lyricsfile: rec.hasWordSync ? rec.lyricsfile : null,
        }, cancellable);

        // One file per record and credit: another process saving another record for this song can't overwrite it, and any credit finds it.
        const entry = {
            id: rec.id, artist: rec.artistName, title: rec.trackName, album: rec.albumName, duration: rec.duration, blob,
            word: !!rec.hasWordSync, synced: !!rec.syncedLyrics, plain: !!rec.plainLyrics, instrumental: !!rec.instrumental,
            ...(was ? {was} : {}),
        };
        await Promise.all(paths.map(path => writeJson(path, entry, cancellable)));
        return entry;
    }

    async _folder(dir, cancellable) {
        const entries = [];
        for (const name of (await listNames(cacheDir('idx', dir), cancellable)).filter(n => n.endsWith('.json') && n !== ASKED))
            entries.push([name, await readJson(cacheDir('idx', dir, name), cancellable)]);
        this.folders?.set(dir, entries);
        return entries;
    }

    // Everything saved (played before, or walked) under any credit of this artist + title, whatever its length, without the lyrics.
    async _listings(artist, title, cancellable) {
        const out = new Map();
        // The older way of filing comes last: a listing that's under both was saved again since.
        for (const dir of new Set([...songAliases(artist, title), trackIdentity(artist, title)].map(sha256))) {
            for (const [name, e] of this.folders?.get(dir) ?? await this._folder(dir, cancellable)) {
                // An entry from before they had names is filed under the right ones, so it's this song.
                // Guesses by title alone, from when there were those, don't count.
                if (e?.blob && !e.guess && !out.has(name))
                    out.set(name, {
                        id: e.id, artistName: e.artist ?? artist, trackName: e.title ?? title, albumName: e.album ?? null, duration: e.duration, blob: e.blob,
                        hasWordSync: e.word, syncedLyrics: e.synced, plainLyrics: e.plain, instrumental: e.instrumental,
                    });
            }
        }
        // Two that fit equally well come out in the same order for everyone who asks, which the order they're in on disk doesn't promise.
        return [...out.values()].sort((a, b) => a.id - b.id);
    }

    // The first of these whose lyrics fit inside its own length, or failing that the first. Listings with the same words share a blob, so the name, id
    // and length in it may be another listing's, and the entry's own go over them.
    async _firstWhole(listings, cancellable) {
        let first = null;
        for (const {blob, hasWordSync, syncedLyrics, plainLyrics, instrumental, ...names} of listings) {
            const held = await this.readBlob(blob, cancellable);
            if (!held)
                continue;
            const rec = {...held, ...names, albumName: names.albumName ?? held.albumName};
            if (!runsPastEnd(rec))
                return rec;
            first ??= rec;
        }
        return first;
    }

    // The best record held for a track, or null. This is the answer everything gives.
    async find(track, cancellable = null) {
        for (const want of candidatesFor(track).lookups) {
            const own = (await this._listings(want.artist, want.title, cancellable)).filter(l => isSong(l, want));
            const rec = await this._firstWhole(rankFits(own, track.lengthSec), cancellable);
            if (rec)
                return rec;
        }
        return null;
    }

    // What a prepared song's words should come from: the best there is, or once they're someone's timing by hand, that same listing as it is now.
    async findFor({origin, lrclib}, track, cancellable = null) {
        if (!/word sync/.test(origin ?? ''))
            return this.find(track, cancellable);
        const listings = lrclib ? await this._listings(lrclib.artist ?? track.artist, lrclib.title ?? track.title, cancellable) : [];
        return this._firstWhole(listings.filter(l => l.id === lrclib.id), cancellable);
    }

    // The same as find for songs that aren't playing, and how it's known: each {song, record, fits, asked, doubted}. A record that doesn't fit is lrclib's
    // nearest at some other length: it has the song, but not one the card would show at this length. Once lrclib turns out to have a song it was said
    // not to, whatever went wrong probably went wrong for the rest of that album too, so any miss from before then is in doubt.
    async answers(songs, cancellable = null) {
        const out = [], wrongAt = new Map();
        for (const song of songs) {
            const asked = await this.asked(song, cancellable);
            let record = await this.find({artist: song.artist, title: song.title, album: '', lengthSec: song.duration ?? 0}, cancellable);
            const fits = !!record;
            if (!record) {
                const others = (await this._listings(song.artist, song.title, cancellable)).filter(l => (l.duration ?? 0) >= 30)
                    .sort((a, b) => Math.abs(a.duration - song.duration) - Math.abs(b.duration - song.duration));
                record = await this._firstWhole(others.slice(0, 1), cancellable);
            }
            const wrong = asked?.none && record ? Date.now() : asked?.wrong ?? 0;
            wrongAt.set(song.album, Math.max(wrong, wrongAt.get(song.album) ?? 0));
            out.push({song, record, fits, asked});
        }
        return out.map(a => ({...a, doubted: !a.fits && !!a.asked && !!a.song.album && a.asked.at < wrongAt.get(a.song.album)}));
    }

    asked(song, cancellable = null) {
        return readJson(askedPath(song), cancellable);
    }

    // lrclib answered about this very song, so this is how it stands: {at}, with none if lrclib has no such song at any length, or duration if it may
    // have others but nothing at this one. With a record it's neither, and if that overturns a miss, wrong says when. since: asks from this moment on
    // are as good as this one, so they aren't in doubt with the others. Returns whether it overturned one.
    async noteAsked(song, {record = null, none = false, since = Date.now()} = {}, cancellable = null) {
        const at = Date.now(), own = askedPath(song), held = await readJson(own, cancellable);
        const wrong = held?.wrong ? {wrong: held.wrong} : {};
        if (!record) {
            await writeJson(own, {at, ...(none ? {none: true} : {duration: song.duration || null}), ...wrong}, cancellable);
            return false;
        }
        // The miss may be under another credit: asked for as "Tanger", and found by "Tanger, Disphing".
        const paths = [own, ...[...songAliases(song.artist, song.title), ...songAliases(record.artistName, record.trackName)].map(k => cacheDir('idx', sha256(k), ASKED))];
        let overturned = false;
        for (const path of new Set(paths)) {
            const note = await readJson(path, cancellable);
            if (note?.none)
                await writeJson(path, {at, wrong: since}, cancellable);
            else if (path === own)
                await writeJson(path, {at, ...wrong}, cancellable);
            overturned ||= !!note?.none;
        }
        return overturned;
    }
}
