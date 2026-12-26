// The order songs get prepared in. Nothing keeps this order: it's worked out again from what's on disk before each song. Pure JS: core/prepWork.js reads the disk.
import {catalogTracks} from './albumCatalog.js';
import {namesVersion, songAliases, songTier, tailKeys, tailProbes} from './matching.js';
import {SAME_UPLOAD_TOLERANCE_S} from './sidecarFormat.js';

const near = (a, b) => !a || !b || Math.abs(a - b) <= SAME_UPLOAD_TOLERANCE_S;

export const lyricRank = rec => (rec?.hasWordSync && rec.lyricsfile ? 3 : rec?.syncedLyrics ? 2 : rec?.plainLyrics ? 1 : 0);

// Songs found by any credit and name at a length that fits, which is what makes two listings one song. The names are the ones a sidecar is filed under.
export class SongSet {
    constructor(songs = []) {
        this.byAlias = new Map();
        songs.forEach(s => this.add(s));
    }

    // Under another listing's name too, once that's known to be the same song.
    add(song, {artist, title} = song) {
        for (const key of [...songAliases(artist, title), ...tailKeys(artist, title)])
            this.byAlias.set(key, (this.byAlias.get(key) ?? new Set()).add(song));
    }

    // Every length of it.
    named({artist, title}) {
        return [...new Set([...songAliases(artist, title), ...tailProbes(artist, title)].flatMap(key => [...this.byAlias.get(key) ?? []]))];
    }

    get(song) {
        return this.named(song).find(s => near(s.duration, song.duration)) ?? null;
    }
}

// What an artist gets, counting every song a store lists: see artistSongs.
export const SONGS_PER_ARTIST = 50;
// A song no store has is real when this many of lrclib's listings give it the same length. A length or a credit someone made up is alone, or nearly.
const AGREEING = 3;
const agreedOn = song => song.names.length >= AGREEING;
// Whether it's worth finding that out: an original of theirs with timed lyrics. Not a title that says it's another version, wherever it says so.
export const worthCounting = song => song.tier === 0 && !song.unconfirmed && lyricRank(song.record) >= 2 && !namesVersion(song.title);

// All of one artist's songs, likeliest to be played first, prepared or not: what's been done keeps its place, so the limit and the places below don't shift as
// songs get done. Their own songs, then features, then other versions, and a remix never goes ahead of an original even if the original is only on lrclib. Within
// those, the discography by popularity (Deezer's, and a track it doesn't have counts as this artist's middling one; with none at all, albums in order), then what
// only lrclib or yt-dlp knows, best lyrics first. The limit is on the total, and only that second kind stops at it, except for the originals enough of lrclib's
// listings agree on: a bonus track isn't worth less for the stores listing fifty remixes.
// What isn't coming is last, with why: past the limit, and left, the listings that already say so. on says which release it goes under on the artist's tab, and
// names has every listing it was folded from.
export function artistSongs(artist, releases, records, uploads, limit, left = []) {
    const tracks = catalogTracks(releases ?? [], artist).map(({release, ...t}, n) => ({...t, group: artist, on: {[artist]: {...release, n}}, names: []}));
    const released = new SongSet(tracks), songs = new SongSet(tracks);
    const extras = [];
    const place = ({names = [], ...song}) => {
        let covers = songs.get(song);
        if (!covers) {
            // A released track's name at some other length: a real cut, or a number someone's client made up. Only YouTube can say.
            covers = {...song, group: artist, on: {[artist]: null}, names: [], ...(released.named(song).length ? {unconfirmed: true} : {})};
            extras.push(covers);
        } else {
            if (!song.why && lyricRank(song.record) > lyricRank(covers.record))
                covers.record = song.record;
            // An upload yt-dlp already found is one look when its turn comes, instead of a search for it.
            if (song.video && !covers.video)
                covers.video = song.video;
        }
        covers.names.push(...names);
        [song, ...names].forEach(n => songs.add(covers, n));
    };
    const listing = ({song, tier, why, ...record}) => ({artist: record.artistName, title: record.trackName, duration: record.duration ?? 0, tier, record, names: song.names, ...(why ? {why} : {})});
    records.map(listing).forEach(place);
    for (const u of uploads ?? [])
        place({artist: u.artist, title: u.title, duration: u.duration ?? 0, tier: songTier({title: u.title, artist: u.artist}, artist), ...(u.video ? {video: u.video} : {})});
    // Some client publishes a growing number as a song's length, so one song turns up at 46, 85, 119 s... (see lrclib issue 140). Three or more lengths
    // of one name is that, not three cuts, and so is any other length than one enough listings agree on. It's the one most have, or in a tie the first
    // listing's, from before it happened.
    for (const cuts of extras.map(e => songs.named(e)).filter(all => all.length > 2 || (all.length > 1 && all.some(agreedOn)))) {
        const first = cuts.reduce((a, b) => ((b.names.length - a.names.length || (a.record?.id ?? Infinity) - (b.record?.id ?? Infinity)) > 0 ? b : a));
        cuts.filter(e => e !== first && extras.includes(e)).forEach(e => {
            e.unconfirmed = true;
        });
    }
    // Sorted by more than the tier before it's cut, so the limit keeps originals over a pile of well-synced remixes.
    extras.sort((a, b) => a.tier - b.tier || lyricRank(b.record) - lyricRank(a.record));
    const ranks = tracks.map(t => t.rank).filter(Boolean).sort((a, b) => a - b), middling = ranks[ranks.length >> 1] ?? 0;
    const popularity = new Map(tracks.map(t => [t, t.rank || middling])), popularityOf = s => popularity.get(s) ?? -1;
    const over = extras.filter((e, i) => i >= limit - tracks.length && !(worthCounting(e) && agreedOn(e)));
    const line = [...tracks, ...extras.filter(e => !over.includes(e))].sort((a, b) => a.tier - b.tier || popularityOf(b) - popularityOf(a));
    over.forEach(e => {
        e.why = 'over';
    });
    const settled = extras.length;
    left.map(listing).forEach(place);
    return [...line, ...over, ...extras.slice(settled)];
}

// What preparing would add to a song that isn't yet: a background always, and word timing if there are lyrics nobody has timed by hand. asked: whether lrclib has
// been. Until then it's taken to have them.
export const wouldAdd = (record, asked = true) => [...(record ? !record.instrumental && !record.hasWordSync : !asked) ? ['words'] : [], 'analysis', 'beats'];

// Where every song stands in its artist's list, counted within its tier. Not among those left: worked out afresh each time, the artist who just had a turn would
// otherwise be first again, and finish before anyone else started.
export function placesIn(lists) {
    const songs = new SongSet(), places = new Map();
    lists.forEach((list, who) => {
        const counts = [0, 0, 0];
        for (const song of list) {
            places.set(song, {who, tier: song.tier, nth: ++counts[song.tier]});
            [song, ...song.names].forEach(n => songs.add(song, n));
        }
    });
    return {places, find: song => places.get(songs.get(song)) ?? null};
}

// One line for everything, whether it's a whole song or some of its parts. entries: {who, tier, nth, parts, plays}. Every artist's own songs, then features, then
// other versions. Within those, everyone's most popular song, then everyone's second. How much is missing only settles a tie, since the time it takes goes with
// it: a background alone is 44% of the work of a whole song. More to gain first, and words over anything else, then whoever is played most.
export function lineUp(entries) {
    const gain = e => e.parts.length + (e.parts.includes('words') ? 10 : 0);
    return [...entries].sort((a, b) => a.tier - b.tier || a.nth - b.nth || gain(b) - gain(a) || b.plays - a.plays || a.who - b.who);
}

// Songs held back by a network or lrclib problem go behind the others, longest wait first, so one bad download can't hold up the rest.
export const backOfTheLine = songs => [...songs.filter(s => !s.deferred), ...songs.filter(s => s.deferred).sort((a, b) => a.deferred - b.deferred)];

// What a prepared song's lyrics were built from, on the same scale as lyricRank. An instrumental is never rebuilt for lyrics, so it's out of reach.
export function builtRank(sidecar) {
    if (sidecar.instrumental)
        return Infinity;
    return /word sync/.test(sidecar.origin ?? '') ? 3 : /line sync/.test(sidecar.origin ?? '') ? 2 : /plain/.test(sidecar.origin ?? '') ? 1 : 0;
}

// Whether this listing is worth preparing a song again for. Having been built from this very listing settles it, whatever came of it, until
// someone edits it. Word timing done by hand doesn't take preparing: adoptWordSync puts it in.
// Lyrics that couldn't be timed are tried again whenever there's any other text, from whichever listing.
export const worthRebuilding = (sidecar, rec, edited = false) => !!rec && !rec.instrumental && (sidecar.unmatched ? edited && !rec.hasWordSync && lyricRank(rec) > 0 : rec.id === sidecar.lrclib?.id
    ? edited && !rec.hasWordSync && lyricRank(rec) >= builtRank(sidecar) : lyricRank(rec) > builtRank(sidecar));

// A prepared song lrclib may have something better for by now: anything short of word timing done by hand.
export function worthAskingAgain(s) {
    if (s.instrumental)
        return false;
    return !/word sync/.test(s.origin ?? '');
}
