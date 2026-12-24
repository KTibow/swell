// Per-track sidecar: precomputed alignment and analysis, which give a song its word timing and its moving background.
// Format: docs/SIDECAR.md.
import GLib from 'gi://GLib';
import {dataDir, inflate, isCancelled, listNames, modified, readJson, sha256, writeJson} from './io.js';
import {lyricPrint, runsPastEnd, sameLyrics, songAliases, tailKeys, tailProbes, trackIdentity, videoId, videoKey} from '../lib/matching.js';
import {parseLrc, parseLyricsfile} from '../lib/lyricsModel.js';
import {openTracks} from '../lib/tracks.js';
import {STAGES, stagePath} from './stages.js';
import {buildSidecarLines, fitsTrack, SAME_CUT_TOLERANCE_S, SAME_UPLOAD_TOLERANCE_S, sidecarLength, validateSidecar} from '../lib/sidecarFormat.js';

// One song's file and its stages, as one document. A stage that was cleared is just missing. Beats are only prep's. analysis: the background, which is most
// of the size, and only playing needs it.
export async function readSidecar(path, cancellable = null, {analysis = true} = {}) {
    const core = await readJson(path, cancellable);
    if (!core)
        return null;
    const stages = STAGES.filter(s => s !== 'beats' && (analysis || s !== 'analysis'));
    const parts = await Promise.all(stages.map(s => readJson(stagePath(s, path), cancellable)));
    const inline = 'analysis' in core || 'lyrics' in core;
    const done = parts.filter(x => x && (x.state ?? 'done') === 'done');
    const doc = Object.assign({}, core, ...done);
    doc.made_by = Object.assign({}, core.made_by, ...done.map(x => x.made_by));
    // There were lyrics, and too few of their words matched the singing to time them. "no words timed" is from before it was noted how few.
    const words = parts[stages.indexOf('words')];
    if (words?.state === 'none' && (words.made_by || words.reason === 'no words timed'))
        Object.assign(doc, {unmatched: true, made_by: {...doc.made_by, ...words.made_by}});
    delete doc.state;
    // Prep used to write down what its speech model heard when lrclib had nothing. Too much of it was wrong to show, so those songs have no lyrics.
    if (/^transcribed/.test(doc.made_by.origin ?? '')) {
        delete doc.lyrics;
        delete doc.made_by.origin;
        delete doc.made_by.heard;
    }
    doc.inline = inline;
    return doc;
}

// Changes when anything the song index shows does. Analysis isn't shown.
export async function sidecarChanged(path) {
    const at = await Promise.all([path, stagePath('words', path), stagePath('samples', path)].map(p => modified(p)));
    return at.join('|');
}

export const sidecarKey = (artist, title) => sha256(trackIdentity(artist, title)).slice(0, 32);

export function sidecarPath(artist, title) {
    return dataDir('tracks', `${sidecarKey(artist, title)}.json`);
}

// A song is one file, with an entry per credit under tracks/aliases/, so any credit finds it. An entry only points: whether a song fits is for its own file to
// say, or a wrong entry would pass for a prepared song for good.
const aliasDir = key => dataDir('tracks', 'aliases', sha256(key).slice(0, 32));
const pointAt = (path, keys, cancellable) => Promise.all([...new Set(keys)].map(key => writeJson(`${aliasDir(key)}/${GLib.path_get_basename(path)}`, {}, cancellable)));

// Whether a song's file is of this listing. Looser than playing one: a listing's length isn't its audio's, and either length of the file will do, or a song
// whose audio ran long would never read as done.
function isListing(doc, lengthSec) {
    const lengths = [doc.match?.audio_s, doc.match?.duration_s].filter(Number.isFinite);
    return validateSidecar(doc) && (!(lengthSec > 0) || !lengths.length || lengths.some(x => Math.abs(x - lengthSec) <= SAME_UPLOAD_TOLERANCE_S));
}

const madeFrom = (doc, id) => !!doc.match?.youtube?.ids?.includes(id);

// Every folder a listing could find a song in, for counting what's prepared. Video IDs and lyrics aren't names, so they don't come into it.
export const aliasNames = (artist, title) => [...songAliases(artist, title), ...tailProbes(artist, title)].map(k => sha256(k).slice(0, 32));

const bandKey = band => `lyrics\n${band}`;

function sidecarText(doc, durationMs) {
    const l = doc.lyrics;
    if (typeof l?.lyricsfile === 'string')
        return parseLyricsfile(l.lyricsfile, durationMs)?.lines?.map(x => x.text).join('\n') ?? '';
    if (typeof l?.lrc === 'string')
        return l.lrc;
    return Array.isArray(l?.lines) ? l.lines.map(x => x.text).join('\n') : '';
}

const recordText = rec => rec.plainLyrics || rec.syncedLyrics || (rec.lyricsfile ? parseLyricsfile(rec.lyricsfile, 0)?.lines?.map(x => x.text).join('\n') : '') || '';

// Writes everything that finds a sidecar that's already in place: its credits, the other name it went by on lrclib, the last part of a
// " - " title, its video IDs and its words. Needs no network.
export async function linkSidecar(path, cancellable = null) {
    const doc = await readSidecar(path, cancellable, {analysis: false});
    const m = doc?.match;
    if (!m?.artist || !m.title)
        return false;
    const names = [m, ...(m.lrclib?.artist && m.lrclib.title ? [m.lrclib] : [])];
    const keys = names.flatMap(n => [...songAliases(n.artist, n.title), ...tailKeys(n.artist, n.title)]);
    keys.push(...(m.youtube?.ids ?? []).map(videoKey));
    await pointAt(path, keys, cancellable);
    const print = lyricPrint(sidecarText(doc, (sidecarLength(doc) ?? 0) * 1000));
    if (print) {
        const e = {duration: sidecarLength(doc) ?? null, artist: m.artist, title: m.title, sketch: print.sketch};
        await Promise.all(print.bands.map(b => writeJson(`${aliasDir(bandKey(b))}/${GLib.path_get_basename(path)}`, e, cancellable)));
    }
    return true;
}

// An alias outlives a sidecar someone deleted, and then it finds nothing.
async function probe(key, accepts, cancellable) {
    for (const name of await listNames(aliasDir(key), cancellable)) {
        const path = dataDir('tracks', name), doc = await readJson(path, cancellable);
        if (doc && accepts(doc))
            return path;
    }
    return null;
}

// In order of what each proves: the exact name, the same audio, the name under any credit, then part of the name.
async function locate(artist, title, lengthSec, url, cancellable) {
    const direct = sidecarPath(artist, title);
    const doc = await readJson(direct, cancellable);
    const id = videoId(url);
    if (doc && fitsTrack(doc, lengthSec))
        return {path: direct, how: 'name'};
    const steps = [['id', id ? [videoKey(id)] : []], ['alias', songAliases(artist, title)], ['tail', tailProbes(artist, title)]];
    for (const [how, keys] of steps) {
        for (const key of keys) {
            const accepts = how === 'id' ? x => madeFrom(x, id) && validateSidecar(x, lengthSec, SAME_UPLOAD_TOLERANCE_S) : x => fitsTrack(x, lengthSec);
            const path = await probe(key, accepts, cancellable);
            if (path)
                return {path, how};
        }
    }
    return null;
}

// The file of a song that's prepared already, if preparing this listing would be a repeat.
export async function alreadyPrepared(artist, title, lengthSec, cancellable = null) {
    for (const key of [...songAliases(artist, title), ...tailProbes(artist, title)]) {
        const path = await probe(key, doc => isListing(doc, lengthSec), cancellable);
        if (path)
            return path;
    }
    const direct = sidecarPath(artist, title);
    const doc = await readJson(direct, cancellable);
    return doc && isListing(doc, lengthSec) ? direct : null;
}

// A listing whose audio is the very video a song was made from is that song, whatever it's called. Files the listing under it and returns its path, or null.
// The length has to fit as it does in alreadyPrepared, or the listing would be adopted every time round and never read as done.
export async function adoptSameAudio(id, artist, title, lengthSec, cancellable = null) {
    const path = await probe(videoKey(id), doc => madeFrom(doc, id) && isListing(doc, lengthSec), cancellable);
    if (path)
        await pointAt(path, songAliases(artist, title), cancellable);
    return path;
}

// What a player called a song that only its words or part of its name found, for next time. A failure here costs nothing but the shortcut. The video isn't
// noted: at a track change a player can show one song's link with another's name.
async function remember(track, path, how, cancellable) {
    if (how === 'tail' || how === 'lyrics')
        await pointAt(path, songAliases(track.artist, track.title), cancellable).catch(e => console.warn(`sidecar alias: ${e.message}`));
}

export async function loadSidecar(track, cancellable) {
    const found = await locate(track.artist, track.title, track.lengthSec, track.url, cancellable);
    return found ? openSidecar(track, found, cancellable) : null;
}

// Listed too differently for any name to find it, but it's these words: the lrclib record for this track says so. Only asked after a
// miss, since it needs that record in hand.
export async function loadSidecarByLyrics(track, record, cancellable) {
    const print = lyricPrint(recordText(record));
    if (!print)
        return null;
    const me = {artist: track.artist, title: track.title, duration: track.lengthSec, sketch: print.sketch};
    for (const band of print.bands) {
        const dir = aliasDir(bandKey(band));
        for (const name of await listNames(dir, cancellable)) {
            const e = await readJson(`${dir}/${name}`, cancellable);
            if (e && sameLyrics(me, e))
                return openSidecar(track, {path: dataDir('tracks', name), how: 'lyrics'}, cancellable);
        }
    }
    return null;
}

// Which text a song's words were timed from, kept as made_by.source, since a listing can be edited and keep its ID. Prep makes the same: source_hash in prep.py.
export const sourceHash = rec => sha256((rec.hasWordSync && rec.lyricsfile) || rec.syncedLyrics || rec.plainLyrics || '').slice(0, 16);

// A file from before that was kept is compared by its words, without the ends prep adds. If prep moved a line, that reads as an edit, and is done once more.
const withoutEnds = text => String(text ?? '').replace(/\n *end_ms: *\d+/g, '');
const isFrom = (doc, rec) => (doc.made_by.source ? doc.made_by.source === sourceHash(rec) : withoutEnds(doc.lyrics?.lyricsfile) === withoutEnds(rec.lyricsfile));

// A song prepared with our own word timing gets lrclib's when lrclib has it: someone timed those words by hand, which is why prep prefers them too.
// One that has lrclib's gets it again once that same listing was edited. Only the lyrics change. The background and samples came from the audio and stay.
// Returns the new document, or null if this record isn't an improvement.
export async function adoptWordSync(path, record, cancellable = null) {
    const doc = await readSidecar(path, cancellable, {analysis: false});
    if (!doc || !record?.hasWordSync || !record.lyricsfile || record.instrumental || runsPastEnd(record) || doc.lyrics?.instrumental === true)
        return null;
    if (/word sync/.test(doc.made_by?.origin ?? '') && (record.id !== doc.match?.lrclib?.id || isFrom(doc, record)))
        return null;
    const length = sidecarLength(doc);
    if (length && Math.abs((record.duration ?? 0) - length) > SAME_CUT_TOLERANCE_S)
        return null;
    if (!parseLyricsfile(record.lyricsfile, (length ?? record.duration ?? 0) * 1000)?.hasWords)
        return null;
    const core = await readJson(path, cancellable);
    const lrclib = {id: record.id, artist: record.artistName, title: record.trackName, album: record.albumName};
    await writeJson(path, {...core, match: {...core.match, lrclib}}, cancellable);
    const next = {state: 'done', lyrics: {lyricsfile: record.lyricsfile}, made_by: {origin: 'lrclib word sync', source: sourceHash(record)}};
    await writeJson(stagePath('words', path), next, cancellable);
    await linkSidecar(path, cancellable);
    return next;
}

async function openSidecar(track, {path, how}, cancellable) {
    const doc = await readSidecar(path, cancellable);
    if (!doc || !(how === 'id' ? validateSidecar(doc, track.lengthSec, SAME_UPLOAD_TOLERANCE_S) : fitsTrack(doc, track.lengthSec)))
        return null;
    await remember(track, path, how, cancellable);
    const out = {path, origin: doc.made_by?.origin ?? null, lrclib: doc.match?.lrclib ?? null, lines: null, instrumental: doc.lyrics?.instrumental === true, tracks: null};
    if (doc.lyrics) {
        if (typeof doc.lyrics.lyricsfile === 'string') {
            out.lines = parseLyricsfile(doc.lyrics.lyricsfile, track.lengthSec * 1000)?.lines ?? null;
        } else if (typeof doc.lyrics.lrc === 'string') {
            out.lines = parseLrc(doc.lyrics.lrc, track.lengthSec * 1000);
        } else if (Array.isArray(doc.lyrics.lines)) {
            out.lines = buildSidecarLines(doc.lyrics.lines, track.lengthSec * 1000);
        }
    }
    // Songs prepared before there was a field have an older analysis, and are listened to like any other until they're prepared again.
    const stored = doc.analysis?.tracks;
    if (typeof stored?.data === 'string') {
        const bytes = await inflate(GLib.base64_decode(stored.data), cancellable).catch(e => {
            if (isCancelled(e))
                throw e;
            return [];
        });
        out.tracks = openTracks(stored, bytes);
    }
    return out;
}
