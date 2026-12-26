// The song index in Settings: one tab per artist, a header per album, and each song's state and links. Pure JS: core/songIndexData.js
// reads the disk, and songIndexPage.js draws this. Every state here says what's on disk, and nothing is scored.
import {realAlbum, releaseKey} from './albumCatalog.js';
import {normalize} from './matching.js';
import {parseLrc, parseLyricsfile} from './lyricsModel.js';
import {buildSidecarLines, fitsTrack, sidecarLength} from './sidecarFormat.js';

const SAMPLE_WEAK_KEPT = 5, SAMPLE_KEPT = 30;
const ALBUM_MIN_SONGS = 3;
// A song that's in line, whatever was made for it before.
const UNFINISHED = ['preparing', 'queued', 'failed'];
// How long a search that was just asked for gets to start before it counts as not having.
export const ASKED_GRACE_MS = 15_000;

// Where each line of prep's own word timing is sung, in seconds: its first word's start and its last one's end. Read off the text as prep.py writes it, since
// parsing it takes 10 ms a song, and this is for every song there is.
const sungLines = lyricsfile => String(lyricsfile ?? '').split('\n  - text: ').slice(1).filter(l => /^.*[\p{L}\p{N}]/u.test(l)).map(l =>
    [...l.matchAll(/^ {8}(?:start|end)_ms: (\d+)$/gm)].map(m => m[1] / 1000)).filter(at => at.length).map(at => [at[0], at.at(-1)]);

// What goes in a sidecar from the matcher's report. All the strong and possible ones, and enough weak ones to show that's all there was.
export function keptHits(report) {
    const round = x => Math.round(x * 100) / 100;
    const sure = report.filter(r => r.verdict !== 'WEAK').slice(0, SAMPLE_KEPT);
    return [...sure, ...report.filter(r => r.verdict === 'WEAK').slice(0, SAMPLE_WEAK_KEPT)].map(r => ({
        name: r.name, pack: r.pack, provider: r.provider, url: r.url, pack_url: r.packUrl, bpm: r.bpm, key: r.key,
        score: r.score, verdict: r.verdict, transpose: r.transpose, stretch: round(r.stretch), song_bpm: r.songBpm,
        segments: r.segments.map(g => [round(g.q0), round(g.q1)]),
        variants: r.variants.length, support: r.support,
    }));
}

const VERDICT_ORDER = {STRONG: 0, POSSIBLE: 1, WEAK: 2};
export const sortedHits = samples => [...samples?.hits ?? []].sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || b.score - a.score);
export const verdictWord = (verdict, _) => ({STRONG: _('Strong match'), POSSIBLE: _('Possible match'), WEAK: _('Weak match')})[verdict];

export const clock = sec => {
    const s = Math.max(0, Math.round(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Where it's heard and what was done to it, in the words a producer would use. The score is the matcher's own, unrounded into nothing else.
export function hitEvidence(hit, _) {
    const parts = [(hit.segments ?? []).map(([a, b]) => `${clock(a)}–${clock(b)}`).join(', ')];
    const st = Math.round((hit.transpose ?? 0) * 2) / 2;
    if (st)
        parts.push((st > 0 ? _('%s semitones up') : _('%s semitones down')).replace('%s', String(Math.abs(st))));
    const pct = Math.round(((hit.stretch ?? 1) - 1) * 100);
    if (pct)
        parts.push((pct > 0 ? _('%s%% longer') : _('%s%% shorter')).replace('%s%%', `${Math.abs(pct)}%`));
    if (hit.support?.length)
        parts.push(_('another take from this pack fits too'));
    parts.push(_('score %s').replace('%s', Number(hit.score).toFixed(1)));
    return parts.filter(Boolean).join(' · ');
}

// What a sidecar has to say here. Sidecars carry their whole visual, so only this much is kept in memory. Older ones just have less.
export function summarizeSidecar(doc, file) {
    const m = doc?.match;
    if (!m?.artist || !m.title)
        return null;
    const l = doc.lyrics ?? {};
    return {
        file, artist: m.artist, title: m.title, duration: sidecarLength(doc) ?? 0,
        album: m.lrclib?.album ?? m.youtube?.album ?? null,
        lrclib: m.lrclib?.id ? {id: m.lrclib.id, artist: m.lrclib.artist, title: m.lrclib.title} : null,
        videos: m.youtube?.ids ?? [],
        origin: doc.made_by?.origin ?? null, source: doc.made_by?.source ?? null, ends: !!doc.made_by?.ends, sungLines: doc.made_by?.sung_lines ?? 0, unsure: doc.made_by?.unsure ?? null,
        sung: doc.made_by?.unsure?.length ? sungLines(l.lyricsfile) : [],
        instrumental: l.instrumental === true,
        // Prep had lyrics, and too few of the words matched the singing to time any. An older file doesn't say how few.
        unmatched: doc.unmatched ? {matched: doc.made_by?.matched ?? null, words: doc.made_by?.lyric_words ?? null} : null,
        hasLyrics: typeof l.lyricsfile === 'string' || typeof l.lrc === 'string' || Array.isArray(l.lines),
        samples: doc.samples ?? null,
        inline: !!doc.inline,
        // Made from audio that can't be played along with the listing it's for. Once the closest upload has been looked for, that's as good as it gets.
        wrongCut: !m.youtube?.closest && !fitsTrack(doc, m.duration_s), listed: m.duration_s ?? 0,
    };
}

export function sidecarOrigin(s) {
    if (s.instrumental)
        return 'instrumental';
    const o = String(s.origin ?? '');
    if (/word sync/.test(o))
        return 'word';
    if (/line sync/.test(o))
        return 'line';
    if (/plain/.test(o))
        return 'plain';
    return 'prepared';
}

// The sidecar's lyrics as LRC, for the synced box on lrclibup. Line timing only, since that's what lrclib stores in it.
export function sidecarLrc(doc) {
    const ms = (sidecarLength(doc) ?? 0) * 1000, l = doc?.lyrics ?? {};
    const lines = typeof l.lyricsfile === 'string' ? parseLyricsfile(l.lyricsfile, ms)?.lines
        : typeof l.lrc === 'string' ? parseLrc(l.lrc, ms)
        : Array.isArray(l.lines) ? buildSidecarLines(l.lines, ms) : null;
    if (!lines?.length)
        return '';
    const stamp = t => {
        const cs = Math.round(t / 10);
        return `${String(Math.floor(cs / 6000)).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
    };
    return `${lines.map(x => `[${stamp(x.t)}] ${x.text}`).join('\n')}\n`;
}

// {artists: [{name, listed, busy, waiting, count, albums: [{name, songs}]}]}, sorted by name. Each song has {state, ...}. busy: a search has more to do for
// this one. waiting: the songs lrclib hasn't been asked about.
// data: {listed, searched, tabs, songs, sidecars, status, run, search, preparing, unread}. songs is core/prepWork.js's list, and every one of them is a row here,
// but for the lengths only lrclib claims that nothing's come of. See core/songIndexData.js.
export function buildSongIndex(data) {
    const line = lineState(data.run, data.status), searching = searchOn(data);
    const sidecars = new Map((data.sidecars ?? []).map(s => [s.file, s]));
    const running = data.status?.state === 'working' ? data.status.song : null;
    const rows = data.songs.filter(s => !s.unconfirmed || s.file || s.failed || s.noAudio?.recheck_at).map(song => {
        const sidecar = sidecars.get(song.file) ?? null;
        const {artist, title, duration} = sidecar ?? song;
        // Length too: other listings of the name can be queued beside the one being worked on.
        const working = running && song.place !== undefined && song.artist === running.artist && song.title === running.title && (song.duration ?? 0) === (running.duration ?? 0);
        const row = {...song, artist, title, duration, sidecar, line, albums: [sidecar?.album, ...song.albums ?? []].filter(realAlbum), working: working ? data.status.stage ?? '' : null};
        return {...row, unasked: song.unasked && !sidecar, state: songState(row)};
    });
    // Whose songs get asked about: the list in Settings, and with preparing on, the most played too.
    const listed = new Set((data.listed ?? []).map(normalize)), asking = new Set([...listed, ...(data.searched ?? []).map(normalize)]);
    const artists = data.tabs.map(({name, pending, videosAt}) => {
        const searched = asking.has(normalize(name));
        const search = !searched ? 'off' : searching ? 'on' : data.run?.paused ? 'battery' : 'stopped';
        const all = rows.filter(s => name in s.on).map(s => ({...s, search, why: searched && data.preparing ? s.why : null}));
        // What only a search can settle, and one that's due whenever there are any.
        const waiting = searched ? all.filter(s => s.state === 'none' && s.unasked).map(s => `${s.artist}\n${s.title}\n${s.duration}`) : [];
        // Why none of an artist's unprepared songs are in line, when it's the same reason for all of them.
        const stuck = all.some(s => !s.sidecar && ['none', 'word'].includes(s.state));
        const notComing = data.unread ? 'unread' : !stuck ? null : !searched ? 'unlisted' : data.preparing === false ? 'off' : null;
        return {name, videosAt, listed: listed.has(normalize(name)), busy: searching && searched && (pending || waiting.length > 0), waiting, count: all.length, albums: groupSongs(all, name), notComing};
    });
    artists.sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base'}));
    return {artists};
}

// No case, accents, spaces or punctuation, so "bad number" finds "BAD NUMBER!" and "hollow heart" finds "Hollowheart".
const bare = s => normalize(s).normalize('NFD').replace(/[\p{M}\s]+/gu, '');

// The artists that what's typed in the search box is about: with all their songs if it's in the name, or else with only the songs it's in the title or credit of.
// count is how many that is, and named says which it was. With nothing typed it's everyone.
export function findSongs(artists, text) {
    const typed = String(text ?? '').trim().toLowerCase(), wanted = bare(typed);
    if (!typed)
        return artists;
    // A search for "!!!" has nothing left of it, so that's looked for as it is.
    const has = s => (wanted ? bare(s).includes(wanted) : s.toLowerCase().includes(typed));
    const isIt = ({title, artist, listing}) => has(`${artist} ${title}`) || (!!listing && has(`${listing.artist} ${listing.title}`));
    return artists.flatMap(a => {
        if (has(a.name))
            return [{...a, named: true}];
        const albums = a.albums.map(g => ({...g, songs: g.songs.filter(isIt)})).filter(g => g.songs.length);
        return albums.length ? [{...a, albums, count: albums.reduce((n, g) => n + g.songs.length, 0)}] : [];
    });
}

function songState(song) {
    const s = song.sidecar;
    if (s && !s.unmatched && (s.hasLyrics || s.instrumental || s.origin))
        return sidecarOrigin(s);
    // Prepared when lrclib had nothing, or with its word timing cleared from Settings, a song has no lyrics of its own. If those aren't due, it's whatever lrclib has.
    if (s && song.redo && !song.redo.includes('words'))
        return song.listing?.word ? 'word' : s.unmatched ? 'unmatched' : 'none';
    if (song.working !== null)
        return 'preparing';
    if (song.place !== undefined)
        return 'queued';
    if (song.failed)
        return 'failed';
    if (song.noAudio)
        return 'noaudio';
    if (song.listing?.instrumental)
        return 'instrumental';
    if (song.listing?.word)
        return 'word';
    return s?.unmatched ? 'unmatched' : 'none';
}

// Whether the line of songs to prepare is moving: 'moving', 'waiting' (on YouTube, lrclib or the network, and it carries on by itself), 'battery', 'off' (Swell
// isn't running), or 'stopped', which takes someone doing something, and Settings says what. A worker that's about to start counts as moving.
export function lineState(run, status) {
    if (run?.paused)
        return 'battery';
    if (run?.disabled)
        return 'off';
    if (run?.worker === 'worker')
        return ['paused', 'waiting'].includes(status?.state) ? 'waiting' : 'moving';
    const broken = ['failed', 'blocked'].includes(run?.state) || ['blocked', 'stopped'].includes(status?.state);
    return broken || (run?.exits?.worker?.code && !run.restartAt) ? 'stopped' : 'moving';
}

// Whether the search is at it right now. Quiet for a minute means it stopped partway, and it picks up the next time Swell runs.
export function searchRunning(search, now = Date.now() / 1000) {
    return search?.state === 'searching' && now <= Math.max(search.updated ?? 0, search.until ?? 0) + 60;
}

// Whether anything is asking lrclib: what the search last said, or that its process is up and hasn't got that far, or that this page has just asked for it.
const searchOn = ({search, run, asked}, now = Date.now()) => !run?.paused &&
    (searchRunning(search, now / 1000) || (!!(run?.search || run?.lyrics) && !run.disabled) || now - (asked ?? 0) < ASKED_GRACE_MS);

const byName = (a, b) => a.localeCompare(b, undefined, {sensitivity: 'base', numeric: true});

// A song's lrclib album, to show beside it when it isn't on any release we know of.
const typedAlbum = s => s.albums[0] ?? null;
const noteOther = songs => {
    for (const s of songs) {
        const a = typedAlbum(s);
        s.albumNote = a && releaseKey(a) !== releaseKey(s.title) ? a : null;
    }
    return songs;
};

// With no store listing to go on: lrclib's album names, merged by spelling, and a header only where several songs agree.
function groupByLrclib(songs) {
    const size = new Map(), names = new Map();
    for (const s of songs) {
        for (const a of new Set(s.albums)) {
            const k = releaseKey(a);
            size.set(k, (size.get(k) ?? 0) + 1);
            if (!names.has(k))
                names.set(k, new Map());
            names.get(k).set(a, (names.get(k).get(a) ?? 0) + 1);
        }
    }
    const albums = new Map(), other = [];
    for (const s of songs) {
        const best = [...new Set(s.albums.map(releaseKey))].sort((a, b) => size.get(b) - size.get(a))[0];
        if (!best || size.get(best) < ALBUM_MIN_SONGS) {
            other.push(s);
            continue;
        }
        if (!albums.has(best))
            albums.set(best, {name: [...names.get(best)].sort((a, b) => b[1] - a[1])[0][0], kind: 'album', songs: []});
        albums.get(best).songs.push(s);
    }
    const groups = [...albums.values()].sort((a, b) => b.songs.length - a.songs.length || byName(a.name, b.name));
    groups.forEach(g => g.songs.sort((x, y) => byName(x.title, y.title)));
    if (other.length)
        groups.push({name: null, kind: 'other', songs: noteOther(other.sort((x, y) => byName(x.title, y.title)))});
    return groups;
}

// Every song on the release it's really on, in track order, with the singles together.
function groupSongs(songs, tab) {
    const placed = songs.filter(s => s.on[tab]).sort((a, b) => a.on[tab].n - b.on[tab].n);
    if (!placed.length)
        return groupByLrclib(songs);
    const groups = new Map(), singles = [], other = [];
    for (const s of placed) {
        const {name, kind, year} = s.on[tab];
        if (kind !== 'single' && !groups.has(name))
            groups.set(name, {name, kind, year, songs: []});
        (kind === 'single' ? singles : groups.get(name).songs).push(s);
    }
    const known = new Map([...groups.values()].map(g => [releaseKey(g.name), g]));
    for (const s of songs.filter(x => !x.on[tab])) {
        // A bonus track, say, that the store's listing doesn't have.
        const home = s.albums.map(a => known.get(releaseKey(a))).find(Boolean);
        (home?.songs ?? other).push(s);
    }
    return [...groups.values(), ...(singles.length ? [{name: null, kind: 'singles', songs: singles}] : []),
        ...(other.length ? [{name: null, kind: 'other', songs: noteOther(other.sort((x, y) => byName(x.title, y.title)))}] : [])];
}

// lrclibup decodes each parameter again after the browser already has, so a % in a title would stop the page. Encoding twice survives both.
const twice = s => encodeURIComponent(encodeURIComponent(s));
const query = s => encodeURIComponent(s);

export function lrclibupUrl({title, artist, album, duration, videoId}) {
    const parts = [['title', title], ['artist', artist], ['album', album], ['duration', duration ? String(Math.round(duration)) : ''], ['videoId', videoId]];
    return `https://lrclibup.boidu.dev/?${parts.filter(([, v]) => v).map(([k, v]) => `${k}=${twice(v)}`).join('&')}`;
}

// What the song goes by on lrclib if it's known, since that's where these go.
export function lrclibName(song) {
    const r = song.sidecar?.lrclib;
    const best = song.listing;
    return {artist: r?.artist ?? best?.artist ?? song.artist, title: r?.title ?? best?.title ?? song.title};
}

// [{id, label, uri}], in the order someone fixing a song's lyrics goes through them.
export function songLinks(song, _) {
    const {artist, title} = lrclibName(song);
    const video = song.sidecar?.videos?.[0] ?? song.video ?? null;
    const id = song.sidecar?.lrclib?.id ?? song.listing?.id ?? null;
    const words = `${artist} ${title}`;
    const album = typedAlbum(song) ?? '';
    return [
        {id: 'lrclibup', label: _('Publish on lrclibup'), uri: lrclibupUrl({title, artist, album, duration: song.duration, videoId: video})},
        ...(id ? [{id: 'lrclib', label: _('lrclib record'), uri: `https://lrclib.net/api/get/${id}`}] : []),
        video ? {id: 'youtube', label: _('YouTube'), uri: `https://www.youtube.com/watch?v=${query(video)}`}
            : {id: 'youtube', label: _('Search YouTube'), uri: `https://www.youtube.com/results?search_query=${query(words)}`},
        video ? {id: 'music', label: _('YouTube Music'), uri: `https://music.youtube.com/watch?v=${query(video)}`}
            : {id: 'music', label: _('Search YouTube Music'), uri: `https://music.youtube.com/search?q=${query(words)}`},
        ...(video ? [{id: 'youtube-search', label: _('Search YouTube'), uri: `https://www.youtube.com/results?search_query=${query(words)}`}] : []),
        {id: 'genius', label: _('Genius'), uri: `https://genius.com/search?q=${query(words)}`},
    ];
}

// Prep marks the lines it could hardly hear, as unsure: [start, end] each, in seconds of the song. A file from before that has none, and nothing is
// claimed about it. When it's most of them, the song sings something else.
const wrongWords = s => !!s.unsure && s.unsure.length * 2 > s.sungLines;

// Lines less than this many seconds apart are one stretch.
const ONE_STRETCH_S = 2;
function stretches(lines) {
    const out = [];
    for (const [from, to] of lines) {
        if (out.length && from - out.at(-1)[1] < ONE_STRETCH_S)
            out.at(-1)[1] = Math.max(out.at(-1)[1], to);
        else
            out.push([from, to]);
    }
    return out;
}

// What the strip on a song's card shows, when there's a line prep wasn't sure of: where it's sung, and which of that may be off.
export function songStrip(song) {
    const s = song.sidecar;
    return s?.unsure?.length && !UNFINISHED.includes(song.state) ? {sung: stretches(s.sung), unsure: stretches(s.unsure), wrong: wrongWords(s)} : null;
}

// A song's state, in two parts that never mix, so a chip can be read at a glance:
//
//   hue    what lyrics exist: word (green, word sync on lrclib), line (blue, line sync on lrclib), plain (pink, words with no timing),
//          transcribed (amber, nothing on lrclib, or lyrics in doubt), none (gray, nothing to say or nothing on YouTube), queued (violet, in progress),
//          failed (red, preparing failed, or it had lyrics and couldn't time them)
//   fill   solid once it's prepared here, outlined before. Instrumentals need nothing, so they're always solid.
//
//   checking lrclib -> what lrclib has -> coming up -> preparing -> prepared
//                                                             \-> couldn't time the lyrics -> (they change on lrclib) -> coming up
//                                                             \-> failed -> (Try again) -> coming up
//                                                             \-> no audio on YouTube -> (a month later, a week if it was played) -> coming up
//
// act means lrclibup can add what's missing, so it leads. It takes plain and line-synced lyrics, not Lyricsfile, and lrclib won't replace an existing
// record, so it can't add word sync or fix a line-synced record. busy means something's working on it right now.
export function songChip(song, _) {
    const s = song.sidecar, l = song.listing;
    const chip = (word, color, {act = false, solid = !!s, busy = song.working !== null} = {}) => ({word, color, act, solid, busy});
    switch (song.state) {
    case 'word':
        return s ? chip(_('✅ Word synced'), 'word') : chip(_('Word synced on lrclib'), 'word');
    case 'line':
        if (wrongWords(s))
            return chip(_('Check lyrics'), 'transcribed');
        return chip(s.unsure?.length === 0 ? _('✅ Word synced here') : _('Word synced here'), 'line');
    case 'plain':
        return wrongWords(s) ? chip(_('Check lyrics'), 'transcribed') : chip(_('Publish this timing'), 'plain', {act: true});
    case 'prepared':
        return chip(_('Check this'), 'transcribed');
    case 'instrumental':
        return chip(_('✅ Instrumental'), 'instrumental', {solid: true});
    case 'queued':
        return chip(turnWord(song, _), song.line === 'stopped' ? 'failed' : 'queued', {solid: !!s || !['battery', 'off', 'stopped'].includes(song.line)});
    case 'preparing':
        return chip(_('Preparing'), 'queued', {solid: true, busy: true});
    case 'failed':
        return chip(_('Failed'), 'failed', {solid: true});
    case 'noaudio':
        return chip(_('Not on YouTube'), 'none');
    case 'unmatched':
        return chip(_('Couldn\'t time the lyrics'), 'failed', {act: true});
    }
    if (song.unasked && !l) {
        return song.search === 'on' ? chip(_('Checking lrclib'), 'queued', {busy: true})
            : chip(song.search === 'off' ? _('Artist not on your list') : _('Search stopped'), 'none');
    }
    if (l?.synced)
        return chip(_('Line synced on lrclib'), 'line');
    return l?.plain ? chip(_('Plain lyrics on lrclib'), 'plain', {act: true}) : chip(_('No lyrics found'), 'transcribed', {act: true});
}

// How a song in line is doing.
const turnWord = (song, _) => ({battery: _('Paused on battery'), off: _('Paused, Swell is off'), stopped: _('Preparing stopped')}[song.line] ?? (song.place ? _('Coming up') : _('Up next')));

const fill = (t, ...v) => v.reduce((out, x) => out.replace('%s', () => String(x)), t);

const aheadOf = (song, _) => (song.place === 1 ? _('1 song ahead of it') : song.place ? fill(_('%s songs ahead of it'), song.place) : '');

// The parts a prepared song still has to do, which its chip has no room for.
function partsDetail(song, _) {
    if (!song.redo && song.place === undefined && !song.failed)
        return '';
    const names = {words: song.sidecar.hasLyrics ? _('better lyrics') : _('lyrics'), analysis: _('visual'), beats: _('beats'), samples: _('samples')};
    const parts = song.sidecar.wrongCut && !song.redo ? _('a closer upload') : (song.redo ?? ['words']).map(x => names[x]).join(', ');
    if (song.working !== null)
        return fill(_('Preparing its %s'), parts) + (song.working ? ` (${song.working})` : '');
    if (song.failed)
        return fill(_('Failed on its %s: %s'), parts, song.failed.reason ?? _('No reason recorded'));
    return [`${turnWord(song, _)}: ${parts}`, aheadOf(song, _)].filter(Boolean).join(' · ');
}

function unmatchedDetail(song, _) {
    const {matched, words} = song.sidecar.unmatched;
    return [
        words ? fill(_('Only %s of the %s words matched the singing, so they show without timing'), matched, words) : _('Too few words matched the singing, so they show without timing'),
        song.search === 'off' ? '' : _('Swell tries again when the lyrics change on lrclib'),
    ].filter(Boolean).join('. ');
}

// It was prepared when lrclib had nothing. Swell goes back for lyrics that came since, but only for an artist it prepares songs by.
const noLyricsDetail = (song, _) => (!song.listing?.plain && !song.listing?.synced ? _('Prepared, with no lyrics')
    : song.search === 'off' ? _('Prepared before lrclib had these lyrics. Add the artist in Settings to time them') : _('Prepared before lrclib had these lyrics'));

// One line of what's known about it: what may be wrong with its timing, what's still to come, or the reason it failed. Not a verdict.
export function songDetail(song, _) {
    const s = song.sidecar;
    if (s && !UNFINISHED.includes(song.state)) {
        const made = wrongWords(s) ? _('Probably the wrong lyrics')
            : s.unsure?.length ? _('Timing may be off where it\'s yellow')
            : song.state === 'unmatched' ? unmatchedDetail(song, _)
            : !s.hasLyrics && !s.instrumental ? noLyricsDetail(song, _) : song.state === 'prepared' ? _('No record of where these lyrics came from') : '';
        return [made, partsDetail(song, _)].filter(Boolean).join(' · ');
    }
    if (song.state === 'preparing')
        return song.working || '';
    if (song.state === 'queued') {
        const l = song.listing;
        return [
            song.line === 'stopped' ? _('Settings says why, under Lyrics and songs') : song.line === 'waiting' ? _('Waiting on YouTube or lrclib, then it carries on') : '',
            aheadOf(song, _),
            l?.word ? _('Word synced on lrclib') : l?.synced ? _('Line synced on lrclib') : l?.plain ? _('Plain lyrics on lrclib') : '',
        ].filter(Boolean).join(' · ');
    }
    if (song.state === 'failed')
        return song.failed.reason ?? _('No reason recorded');
    // The nearest miss, when there was one, is usually the answer to "but it's right there": the same song at another length is another cut.
    if (song.state === 'noaudio' && song.noAudio?.closest)
        return fill(_('YouTube has nothing by this name and length. Closest: %s. Swell looks again later'), song.noAudio.closest);
    if (song.state === 'noaudio')
        return _('YouTube has nothing by this name and length. Swell looks again later');
    if (song.state === 'none' && song.unasked && !song.listing) {
        return {
            off: _('Swell doesn\'t look for this artist\'s lyrics or prepare their songs. Add them in Settings, or play the song'),
            battery: _('Paused on battery, before it got to this song'),
            stopped: _('It hadn\'t got to this song. It carries on the next time Swell runs'),
        }[song.search] ?? '';
    }
    return {
        over: _('Not coming: Deezer and Apple don\'t have it, and this artist has 50 songs without it'),
        misfit: _('Not coming: lrclib\'s words for it run past its end, so the length there is wrong'),
        played: _('Not coming by itself: Deezer, Apple and lrclib don\'t list it for this artist. Play it for 30 s with Prepare songs I play on'),
    }[song.why] ?? '';
}
