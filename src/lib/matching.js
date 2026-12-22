// Who is this track really by, and is that lrclib record really it? Pure JS, no GI.

// Noise that says something about the upload, not the recording. "(Remix)", "(Live)", "(Acoustic)" stay,
// because they name a different recording with different timing.
const NOISE = /[([{【]\s*(?:official\s*(?:music\s*|lyrics?\s*|hd\s*|4k\s*)?(?:video|audio|visuali[sz]er|mv|clip|lyrics?)|music\s*video|lyrics?\s*video|lyric\s*visuali[sz]er|visuali[sz]er|lyrics?|with\s+lyrics|audio|video|hd|hq|4k|8k|uhd|mv|m\/v|explicit|clean|out\s+now|free\s+download|premiere|full\s+album)(?:\s+(?:hd|hq|4k|version))?\s*[)\]}】]/giu;
const FEAT = /[([{]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]}]*[)\]}]/giu;
const TRAILING_FEAT = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/iu;
const PIPE_NOISE = /\s*[|｜]\s*(?:official|lyrics?|video|audio|hd|4k|mv|prod\.?).*$/iu;
const REMASTER = /\s*[-–—]\s*(?:\d{4}\s*)?(?:digital(?:ly)?\s*)?remaster(?:ed)?(?:\s*\d{4})?(?:\s*version)?\s*$/iu;
const REMASTER_BR = /\s*[([]\s*(?:\d{4}\s*)?(?:digital(?:ly)?\s*)?remaster(?:ed)?(?:\s*\d{4})?(?:\s*version)?\s*[)\]]\s*$/iu;

export function normalize(s) {
    return String(s ?? '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[’‘`´]/g, "'")
        .replace(/\s*&\s*/g, ' and ')
        .replace(/['".,!?:;·•…~\-–—_/\\*#@()[\]{}<>|+=^%$]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function cleanTitle(title) {
    return String(title ?? '')
        .replace(NOISE, ' ')
        .replace(FEAT, ' ')
        .replace(TRAILING_FEAT, '')
        .replace(PIPE_NOISE, '')
        .replace(/\s+/g, ' ')
        .trim();
}

// "Artist - Topic", "ArtistVEVO", "Artist Official" -> "Artist"; flags the name as a channel, not a credit.
export function cleanArtist(artist) {
    let a = String(artist ?? '').trim();
    let channel = false;
    const strip = re => {
        const b = a.replace(re, '').trim();
        if (b && b !== a) {
            a = b;
            channel = true;
        }
    };
    strip(/\s*[-–—]\s*Topic$/iu);
    strip(/\s*VEVO$/u);
    strip(/\s+(?:Official(?:\s+(?:Channel|YouTube(?:\s+Channel)?))?|Music|Records|TV)$/iu);
    // A VEVO handle has no spaces: "TaylorSwift" -> "Taylor Swift".
    if (channel && !a.includes(' ') && /[a-z][A-Z]/.test(a))
        a = a.replace(/([a-z])([A-Z])/g, '$1 $2');
    return {artist: a, channel};
}

export function splitArtists(a) {
    return String(a ?? '')
        .split(/\s*(?:,|;|\/|&|\band\b|\bx\b|\bvs\.?\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|、|×)\s*/iu)
        .map(s => s.trim())
        .filter(Boolean);
}

export function artistsMatch(a, b) {
    const na = normalize(a), nb = normalize(b);
    if (!na || !nb)
        return false;
    if (na === nb)
        return true;
    const sa = credits(a), sb = credits(b);
    return sa.some(x => sb.includes(x));
}

export function titlesMatch(a, b) {
    const x = songTitle(a, ''), y = songTitle(b, '');
    return x.canon === y.canon && x.version === y.version;
}

const stripRemaster = t => t.replace(REMASTER, '').replace(REMASTER_BR, '').trim();

// Metadata -> lookups to try in order, each {artist, title}, plus whether the artist field is trustworthy.
// Handles "Artist - Title (Official Video)" under a channel name, and "Artist - Topic".
export function candidatesFor({artist, title, album = '', url = ''}) {
    const {artist: cleaned, channel} = cleanArtist(artist);
    const rawTitle = cleanTitle(title);
    const out = [];
    const push = (a, t) => {
        a = a.trim();
        t = t.trim();
        if (a && t && !out.some(c => normalize(c.artist) === normalize(a) && normalize(c.title) === normalize(t)))
            out.push({artist: a, title: t});
    };

    const m = stripRemaster(rawTitle) === rawTitle ? rawTitle.match(/^(.+?)\s+[-–—~|]\s+(.+)$/u) : null;
    const left = m?.[1], right = m?.[2];
    const web = /^https?:/i.test(url);
    const leftIsArtist = left && artistsMatch(left, cleaned);
    const rightIsArtist = right && artistsMatch(right, cleaned);

    if (leftIsArtist) {
        push(left, right);
    } else if (rightIsArtist) {
        push(right, left);
    } else if (m && (channel || web || !cleaned)) {
        push(left, right);          // the uploader isn't the artist: "Artist - Title" says who is
    }
    if (cleaned) {
        push(cleaned, rawTitle);
        const noRemaster = stripRemaster(rawTitle);
        if (noRemaster !== rawTitle)
            push(cleaned, noRemaster);
        const first = splitArtists(cleaned)[0];
        if (first && normalize(first) !== normalize(cleaned))
            push(first, rawTitle);
    }
    if (m && !leftIsArtist && !rightIsArtist && !channel && !web && cleaned)
        push(left, right);

    // Title-only lookups are for uploads whose "artist" is a channel name. A music library's artist tag is
    // trusted: a miss there means lrclib lacks the song, not that someone else's song is close enough.
    const titleOnly = !album || web || channel || !cleaned;
    return {
        lookups: out,
        titleOnly: titleOnly ? [...new Set([m && (channel || web) ? right : null, rawTitle].filter(Boolean))] : [],
    };
}

export const DURATION_TOLERANCE = 3;          // seconds, with an artist match
export const TITLE_ONLY_TOLERANCE = 2;        // seconds, with nothing but the title to go on

const quality = r => (r.instrumental ? 0 : r.hasWordSync ? 3 : r.syncedLyrics ? 2 : r.plainLyrics ? 1 : 0);

function firstLyricLine(r) {
    const s = r.syncedLyrics ?? r.plainLyrics ?? '';
    for (const l of s.split('\n')) {
        const t = normalize(l.replace(/\[[^\]]*\]/g, ''));
        if (t)
            return t;
    }
    return '';
}

// Pick the record for a track from artist-scoped /api/search results, or null. Durations must agree when known:
// a wrong version shows wrong lines at wrong times, which is worse than nothing.
export const pickWithArtist = (results, want, durationSec) => rankFits(results.filter(r => isSong(r, want)), durationSec)[0] ?? null;

export const isSong = (r, want) => titlesMatch(r.trackName, want.title) && artistsMatch(r.artistName, want.artist);

// Listings already known to be one song's, down to the ones at this length, best first.
export function rankFits(listings, durationSec) {
    // A browser may not have a length yet. lrclib also holds stubs of a few seconds, so those never qualify then.
    return rank(listings.filter(r => (durationSec > 0 ? Math.abs((r.duration ?? 0) - durationSec) <= DURATION_TOLERANCE : (r.duration ?? 0) >= 30)), durationSec);
}

function rank(list, durationSec) {
    return [...list].sort((a, b) => {
        const q = quality(b) - quality(a);
        if (q)
            return q;
        if (!(durationSec > 0))
            return (b.duration ?? 0) - (a.duration ?? 0);
        return Math.abs((a.duration ?? 0) - durationSec) - Math.abs((b.duration ?? 0) - durationSec);
    });
}

// Title-only: normalized title equality and a tight duration, and it has to be unambiguous. Two different
// songs sharing a title and a length means we can't know, so we show nothing.
export function pickTitleOnly(results, title, durationSec) {
    if (!(durationSec > 0))
        return null;
    const ok = results.filter(r =>
        normalize(cleanTitle(r.trackName)) === normalize(cleanTitle(title)) &&
        Math.abs((r.duration ?? 0) - durationSec) <= TITLE_ONLY_TOLERANCE);
    if (!ok.length)
        return null;
    const withWords = ok.filter(r => !r.instrumental && quality(r) > 0);
    const distinct = new Set(withWords.map(firstLyricLine));
    if (distinct.size > 1)
        return null;
    const instrumentalToo = ok.some(r => r.instrumental);
    if (instrumentalToo && withWords.length)
        return null;
    return rank(ok, durationSec)[0];
}

// /api/get answered for this signature. It fuzzes on the server, so check it before believing it.
export function acceptExact(r, want, durationSec) {
    if (!r)
        return false;
    if (!titlesMatch(r.trackName, want.title))
        return false;
    if (!artistsMatch(r.artistName, want.artist))
        return false;
    if (durationSec > 0 && Math.abs((r.duration ?? 0) - durationSec) > DURATION_TOLERANCE)
        return false;
    return true;
}

// The key a song's file was first stored under. It stays this way so nothing already on disk moves. Finding a song under another
// credit or spelling goes through songAliases.
export function trackIdentity(artist, title) {
    return `${normalize(cleanArtist(artist).artist)}\n${normalize(cleanTitle(title))}`;
}

// ----- the same song, listed several ways ---------------------------------------------------------------------------
// Two listings are one song when any credited artist overlaps and the canonical title
// matches. "Tanger", "Disphing; Tanger" and "Tanger,Disphing" all list one BAD NUMBER!. Length still has to fit, and
// remix, live and the like are other versions. Acoustic and unplugged count too: they're other recordings.
const CREDIT_SPLIT = /\s*(?:,|&|\bx\b|\bvs\.?(?=\s)|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\band\b|\/|;|\+|、|×)\s*/iu;
const VERSION = /(?:^|[^\p{L}\p{N}])(remix|remake|rmx|live|commentary|mix|edit|bootleg|flip|vip|instrumental|acapella|a cappella|acoustic|unplugged|mashup|slowed|sped up|nightcore|cover|karaoke|demo|version|paused|reprise|dj版|伴奏)(?![\p{L}\p{N}])/iu;
// With no brackets or " - " to mark it: "Song SLOWED", "Song -Instrumental-". Only words that say nothing else at the end of a title.
const BARE_VERSION = /[\s\-–—_~]+(slowed|sped up|nightcore|instrumental|acapella|karaoke)[\s\-–—_~]*$/iu;
const JUNK = /(?:^|[^\p{L}\p{N}])(official (music |lyric )?(video|audio)|lyrics?( video)?|audio|hq|hd|original mix|bonus track)(?![\p{L}\p{N}])/giu;
// Not a version, but not the same song either: "Song, Pt. 2", "Symphony (No. 5)".
const NUMBERED = /(?:^|[^\p{L}\p{N}])(part|pt|vol|volume|no|chapter|act|op)\.?\s*[\divx]+(?![\p{L}\p{N}])/iu;
const CREDIT_TAIL = /^\s*(feat|ft|featuring|with|prod)\b/iu;
// A " - " tail only goes if it's plainly not the name: "Highway Star - Remastered 2012", "Handles - From Doctor Who". Dropping them all
// would make Disphing's "href - inertia" and "href - incentive", both 217 s, one song.
const DROPPABLE_TAIL = /remaster|\b(mono|stereo|single|album|from|soundtrack|ost|theme|deluxe|edition|bonus|explicit|clean|prod|\d{4})\b/iu;
const squash = s => s.normalize('NFKC').replace(/[^\p{L}\p{N}\p{M}]+/gu, '');

// Kept, since a list of songs asks about each name several times and working it out was most of the time that took.
function kept(work) {
    const seen = new Map();
    return (...args) => {
        const id = args.join('\n');
        if (seen.size > 5000)
            seen.clear();
        if (!seen.has(id))
            seen.set(id, work(...args));
        return seen.get(id);
    };
}

// Every name this artist field credits, the whole of it first.
export const credits = kept(artist => {
    const whole = cleanArtist(artist).artist;
    return [...new Set([whole, ...whole.split(CREDIT_SPLIT)].map(normalize).filter(Boolean))];
});

const wordsInclude = (hay, needle) => ` ${hay} `.includes(` ${needle} `);

// {canon, version, tails}. canon is the title with what doesn't name the song removed: a leading "<artist> - ", bracketed or " - " tails, feat.
// credits, a SoundCloud "_<id>", "125 bpm". version is what's left of any tail naming another recording, and is part of the
// song's name. tails are what else it may be called.
export const songTitle = kept((title, artist) => {
    const names = credits(artist);
    const raw = String(title ?? '').normalize('NFKC');
    let t = raw.toLowerCase().replace(/’/g, "'").replace(PIPE_NOISE, '');
    let cut = t.indexOf(' - ');
    if (cut > 0 && names.some(n => wordsInclude(normalize(t.slice(0, cut)), n)))
        t = t.slice(cut + 3);
    for (const n of names) {
        if (normalize(t).startsWith(`${n} `) && t.toLowerCase().startsWith(`${n} `)) {
            t = t.slice(n.length + 1);
            break;
        }
    }
    t = t.replace(/_\d{5,}(?![\p{L}\p{N}])/u, '').replace(/\s+\d{2,3}\s*bpm\s*$/u, '');
    const tails = [...t.matchAll(/[(\[【「『]([^)\]】」』]*)[)\]】」』]?/gu)].map(m => m[1]);
    // "(I Can't Get No) Satisfaction": a title that starts with brackets is named by what follows them.
    const opening = t.match(/^\s*[(\[【「『][^)\]】」』]*[)\]】」』]\s*(.+)$/u);
    t = (opening ? opening[1] : t).replace(/\s*[(\[【「『].*$/u, '');
    const bare = t.match(BARE_VERSION);
    if (bare) {
        tails.push(bare[1]);
        t = t.slice(0, bare.index);
    }
    const stripFeat = x => x.replace(/\s*(?:^|\s)(feat|ft|featuring)\b.*$/iu, '');
    cut = t.indexOf(' - ');
    if (cut > 0) {
        const tail = t.slice(cut + 3);
        if (DROPPABLE_TAIL.test(tail) || CREDIT_TAIL.test(tail) || VERSION.test(tail.replace(JUNK, ' ')) || JUNK.test(tail) || names.includes(normalize(tail))) {
            JUNK.lastIndex = 0;
            tails.push(tail);
            t = t.slice(0, cut);
        }
        JUNK.lastIndex = 0;
    }
    t = t.includes(' - ') ? t.split(' - ').map(stripFeat).join(' - ') : stripFeat(t);
    const kept = tails.filter(x => !CREDIT_TAIL.test(x) && (VERSION.test(x.replace(JUNK, ' ')) || NUMBERED.test(x)));
    // Nothing left, as with a title that's all punctuation: the whole thing is its name. All symbols, like "( ╥﹏╥ )", keeps them but not
    // the spacing, which listings disagree on: lrclib has it as "(╥﹏╥)".
    const canon = squash(t) || squash(raw.toLowerCase()) || raw.toLowerCase().replace(/\s+/gu, '') || raw;
    // Uploaders' file names: "9. home", "href - inertia", "underscores - U - 06 Lovefield".
    const unnumbered = t.replace(/^\s*\d{1,3}\s*[.\-)]|(?<=(?:^|\s)-\s+)\d{1,3}(?=\s+\S)/gu, '');
    const lastOf = x => (x.includes(' - ') ? squash(x.slice(x.lastIndexOf(' - ') + 3)) : '');
    const others = [...[lastOf(t), lastOf(unnumbered)].filter(x => x.length >= 3), squash(unnumbered)];
    return {canon, version: kept.map(squash).sort().join('+'), tails: [...new Set(others)].filter(x => x && x !== canon)};
});

// Lyrics timed past the end of their own listing. Some players publish their position as the length, so lrclib holds one song at 19, 46
// and 193 s, all with the same lyrics. None of those lengths is a real recording, and searching for one finds nothing.
const LRC_TIME = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
export function runsPastEnd(rec) {
    let last = 0;
    for (const m of String(rec?.syncedLyrics ?? '').matchAll(LRC_TIME))
        last = Math.max(last, Number(m[1]) * 60 + Number(m[2]));
    return last > (rec?.duration ?? 0) + DURATION_TOLERANCE;
}

// How much a listing is this artist's own: 0 their original, 1 a feature, where they're a later credit, 2 another version.
export function songTier(listing, listed) {
    if (songTitle(listing.title, listing.artist ?? listed).version)
        return 2;
    const names = credits(listing.artist ?? listed);
    // After the whole name, the first of the parts. A single name has only the one.
    const first = names[1] ?? names[0];
    const own = credits(listed);
    return own.includes(first) || own.includes(names[0]) ? 0 : 1;
}

// What to search lrclib for to see every listing of a song: one credit and a bare title, since it wants every word it's given in the record.
export function searchFor({artist, title}) {
    const {lookups} = candidatesFor({artist, title});
    const own = lookups.filter(l => artistsMatch(l.artist, artist)).at(-1) ?? {artist, title};
    return {artist: own.artist, title: stripRemaster(own.title)};
}

// One per credit: a song is stored once, and found through any of these.
export function songAliases(artist, title) {
    const {canon, version} = songTitle(title, artist);
    return credits(artist).map(c => `${c}\n${canon}\n${version}`);
}

// "href - inadequate" is also listed as "inadequate". The part after the last " - " stands in for the name only against a full name, so
// "x - intro" and "y - intro" never meet. tailKeys go on a stored song, tailProbes are what a player's listing asks for.
export function tailKeys(artist, title) {
    const {tails, version} = songTitle(title, artist);
    return credits(artist).flatMap(c => tails.map(t => `tail\n${c}\n${t}\n${version}`));
}

export function tailProbes(artist, title) {
    const {canon, tails, version} = songTitle(title, artist);
    return credits(artist).flatMap(c => [...tails.map(t => `${c}\n${t}\n${version}`), `tail\n${c}\n${canon}\n${version}`]);
}

// The ID in a YouTube or YouTube Music address: the one thing that proves it's the same audio.
export function videoId(url) {
    const u = String(url ?? '');
    if (!/youtube\.com|youtu\.be/i.test(u))
        return null;
    return u.match(/[?&]v=([\w-]{11})(?![\w-])/)?.[1] ?? u.match(/youtu\.be\/([\w-]{11})(?![\w-])/)?.[1] ?? null;
}

export const videoKey = id => `id\n${id}`;

// ----- the same lyrics ------------------------------------------------------------------------------------------------
// The smallest hashes of a text's 6-word runs estimate how much two texts share, however they're spelled. Bands are single minimums under
// other seeds: two texts sharing half their runs meet in at least one about 88% of the time. A match still has to pass sameLyrics.
const SKETCH = 32, BANDS = [0x9e3779b9, 0x85ebca6b, 0xc2b2ae35], MIN_RUNS = 20;
export const LYRICS_AGREE = 0.5;
const LYRICS_DURATION = 1;

function hash32(s, seed) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < s.length; i++)
        h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    return (h ^ h >>> 16) >>> 0;
}

// {sketch, bands}, or null for text too short to say anything: a chant repeats, and two chants would look alike.
export function lyricPrint(text) {
    const words = normalize(String(text ?? '').replace(/\[[^\]\n]*\]/g, ' ').replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, ' $& ')).split(' ').filter(Boolean);
    const runs = new Set();
    for (let i = 0; i + 6 <= words.length; i++)
        runs.add(words.slice(i, i + 6).join(' '));
    if (runs.size < MIN_RUNS)
        return null;
    const list = [...runs];
    return {
        sketch: list.map(r => hash32(r, 0)).sort((a, b) => a - b).filter((h, i, all) => h !== all[i - 1]).slice(0, SKETCH),
        bands: BANDS.map(seed => list.reduce((low, r) => Math.min(low, hash32(r, seed)), 0xffffffff)),
    };
}

export function lyricSimilarity(a, b) {
    const other = new Set(b), both = new Set(a);
    const union = [...new Set([...a, ...b])].sort((x, y) => x - y).slice(0, SKETCH);
    return union.length ? union.filter(h => both.has(h) && other.has(h)).length / union.length : 0;
}

const closeCredits = (a, b) => credits(a).some(x => credits(b).some(y => nearTitles(squash(x), squash(y))));

// The same recording, going by its words: the same version, within a second, and a shared credit or a close name.
export function sameLyrics(a, b) {
    if (!a.sketch || !b.sketch || lyricSimilarity(a.sketch, b.sketch) < LYRICS_AGREE)
        return false;
    if (songTitle(a.title, a.artist).version !== songTitle(b.title, b.artist).version)
        return false;
    const gap = a.duration > 0 && b.duration > 0 ? Math.abs(a.duration - b.duration) : 0;
    if (gap > LYRICS_DURATION)
        return false;
    const names = new Set(credits(a.artist));
    return credits(b.artist).some(c => names.has(c)) || closeCredits(a.artist, b.artist);
}

// Roughly difflib's ratio, for spelling variants: "Langauage", "Sheperdess". For one artist's own songs and for telling credits apart. Never compares titles across artists at lookup.
export function nearTitles(a, b) {
    if (a === b)
        return true;
    // "SoIcyBoyz" and "SoIcyBoyz 3" are two songs, however alike they look.
    if (a.replace(/\D/g, '') !== b.replace(/\D/g, ''))
        return false;
    const longest = Math.max(a.length, b.length);
    if (Math.abs(a.length - b.length) > longest * 0.15 || longest < 6)
        return false;
    let row = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++)
            next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        row = next;
    }
    return 1 - row[b.length] / longest > 0.85;
}

const FOLD_DURATION = 3;
const songRank = s => [s.word ? 1 : 0, s.synced ? 1 : 0, s.album && !JUNK.test(s.title) ? 1 : 0, s.plain ? 1 : 0, -(s.title?.length ?? 0)];
const betterRank = (a, b) => {
    JUNK.lastIndex = 0;
    const x = songRank(a), y = songRank(b);
    JUNK.lastIndex = 0;
    for (let i = 0; i < x.length; i++) {
        if (x[i] !== y[i])
            return x[i] > y[i];
    }
    return false;
};

// One artist's listings, folded as they arrive. add() says which song a listing belongs to, and whether it's now that song's best.
export class SongFolder {
    constructor(artist) {
        this.artist = artist;
        this.songs = [];
    }

    // print: the listing's lyricPrint, when it's known. Close spellings only join when the words don't say otherwise.
    add(listing, print = null) {
        const {canon, version} = songTitle(listing.title, listing.artist ?? this.artist);
        const d = listing.duration ?? 0;
        const sketch = print?.sketch ?? null;
        const joins = s => {
            if (s.canon === canon)
                return true;
            if (s.sketch && sketch)
                return lyricSimilarity(s.sketch, sketch) >= LYRICS_AGREE;
            return nearTitles(s.canon, canon);
        };
        const names = credits(listing.artist ?? this.artist ?? '');
        const hit = this.songs.find(s => s.version === version && Math.abs(s.duration - d) <= FOLD_DURATION && joins(s));
        if (!hit) {
            const song = {canon, version, duration: d, best: listing, sketch, credits: new Set(names), names: [listing]};
            this.songs.push(song);
            return {song, isNew: true, better: true};
        }
        hit.sketch ??= sketch;
        names.forEach(n => hit.credits.add(n));
        hit.names.push(listing);
        const better = betterRank(listing, hit.best);
        if (better)
            hit.best = listing;
        return {song: hit, isNew: false, better};
    }
}
