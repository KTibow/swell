// Which songs are on which release, from Deezer and Apple. lrclib's album field is whatever an uploader typed, so it can't group songs. Neither
// store has everything (Deezer lacks acloudyskye's What Do You Want!, Apple lacks Disphing's href), so they're merged. Pure JS: core/albumCatalogs.js fetches.
import {normalize, songTier, songTitle} from './matching.js';

const RANK = {album: 3, ep: 2, single: 1};

const shownTitle = title => String(title ?? '').replace(/\s+-\s+(?:Single|EP)\s*$/i, '').trim();

// The same release however it's dressed: "Future Present Past EP", "href [Explicit]", "There Must Be Something Here.", "Angles (Deluxe)".
export function releaseKey(title) {
    const bare = shownTitle(title).replace(/\s*[([].*$/, '').replace(/\s+EP$/i, '') || shownTitle(title);
    return normalize(bare).replace(/\s+/g, '');
}

// What a song is called, for finding it on a release: its full name, and what's left without an uploader's prefix, each with its version.
export function trackKeys(title, artist) {
    const {canon, tails, version} = songTitle(title, artist);
    return [canon, ...tails].map(k => `${k}\n${version}`);
}

// What uploaders type when they don't know. normalize turns "[Unknown Album]" into "unknown album".
const NO_ALBUM = /^(?:null|none|n a|unknown|unknown album|untitled|album|single|singles|various|various artists|music|youtube|soundcloud)$/;
export const realAlbum = a => {
    const n = normalize(a);
    return n && !NO_ALBUM.test(n) ? n : '';
};

const year = date => parseInt(String(date ?? '').slice(0, 4), 10) || null;

export function deezerReleases(albums, tracksById) {
    return albums.filter(a => RANK[a.record_type] && tracksById[a.id]?.length).map(a => ({
        title: a.title, type: a.record_type, year: year(a.release_date),
        tracks: tracksById[a.id].map(t => ({n: t.track_position ?? 0, disc: t.disk_number ?? 1, title: t.title, duration: t.duration ?? 0, ...(t.rank ? {rank: t.rank} : {})})),
    }));
}

// Apple's lookup lists an artist's songs, including on other people's compilations, so an album under someone else's name is left out.
export function itunesReleases(results, artist) {
    const name = normalize(artist);
    const byAlbum = new Map();
    for (const t of results) {
        if (t.wrapperType !== 'track' || !t.collectionId)
            continue;
        if (t.collectionArtistName && !normalize(t.collectionArtistName).includes(name))
            continue;
        if (!byAlbum.has(t.collectionId))
            byAlbum.set(t.collectionId, {title: t.collectionName, count: t.trackCount ?? 0, year: year(t.releaseDate), tracks: []});
        byAlbum.get(t.collectionId).tracks.push({n: t.trackNumber ?? 0, disc: t.discNumber ?? 1, title: t.trackName, duration: Math.round((t.trackTimeMillis ?? 0) / 1000)});
    }
    // Apple only lists this artist's own tracks, so an album mostly missing is someone else's that they feature on.
    return [...byAlbum.values()].filter(r => r.tracks.length * 2 >= r.count).map(({count, ...r}) => {
        const type = /\s-\sSingle\s*$/i.test(r.title) ? 'single' : /\s-\sEP\s*$/i.test(r.title) ? 'ep' : count <= 3 ? 'single' : 'album';
        return {...r, type};
    });
}

// How popular each track is, by its name. Only Deezer says, so its numbers go on Apple's listing of the same release too.
const ranksOf = (tracks, artist) => {
    const ranks = new Map();
    for (const t of tracks) {
        for (const k of t.rank ? trackKeys(t.title, artist) : [])
            ranks.set(k, Math.max(t.rank, ranks.get(k) ?? 0));
    }
    return t => Math.max(0, ...trackKeys(t.title, artist).map(k => ranks.get(k) ?? 0));
};

// One entry per release: the fuller listing, its highest type, its earliest year.
export function mergeReleases(lists) {
    const out = new Map();
    for (const r of lists.flat()) {
        const key = releaseKey(r.title);
        const held = out.get(key);
        if (!held) {
            out.set(key, {...r, title: shownTitle(r.title)});
            continue;
        }
        const [fuller, other] = r.tracks.length > held.tracks.length ? [r, held] : [held, r];
        const rankOf = ranksOf(other.tracks, '');
        held.tracks = fuller.tracks.map(t => (t.rank || !rankOf(t) ? t : {...t, rank: rankOf(t)}));
        if (RANK[r.type] > RANK[held.type])
            held.type = r.type;
        held.year = Math.min(held.year ?? Infinity, r.year ?? Infinity);
        if (held.year === Infinity)
            held.year = null;
    }
    return [...out.values()];
}

// Each track on one release only: a single that's also on an album belongs to the album. Newest first, as a discography reads.
export function placeTracks(releases, artist) {
    const order = [...releases].sort((a, b) => RANK[b.type] - RANK[a.type] || b.tracks.length - a.tracks.length || (a.year ?? 9999) - (b.year ?? 9999));
    const seen = new Set();
    const placed = [];
    // The single of an album's song is often what people play, and it's the same song.
    const rankOf = ranksOf(releases.flatMap(r => r.tracks), artist);
    for (const r of order) {
        const tracks = [];
        for (const t of [...r.tracks].sort((a, b) => a.disc - b.disc || a.n - b.n)) {
            const keys = trackKeys(t.title, artist);
            if (keys.some(k => seen.has(k)))
                continue;
            keys.forEach(k => seen.add(k));
            tracks.push({...t, keys, rank: rankOf(t)});
        }
        if (tracks.length)
            placed.push({name: r.title, type: r.type, year: r.year, tracks});
    }
    return placed.sort((a, b) => RANK[b.type] - RANK[a.type] || (b.year ?? 0) - (a.year ?? 0) || a.name.localeCompare(b.name));
}

function collect(node, key, out = []) {
    if (Array.isArray(node)) {
        node.forEach(n => collect(n, key, out));
    } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
            if (k === key)
                out.push(v);
            collect(v, key, out);
        }
    }
    return out;
}

const column = (row, i) => (row.flexColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? []).map(r => r.text).join('');

// YouTube Music's answers, by the renderer they all use. Anything it can't read just means no video ID, and a search button instead.
export function ytmAlbumHit(json, title, artist) {
    for (const row of collect(json, 'musicResponsiveListItemRenderer')) {
        const id = row.navigationEndpoint?.browseEndpoint?.browseId;
        if (id && releaseKey(column(row, 0)) === releaseKey(title) && normalize(column(row, 1)).includes(normalize(artist)))
            return id;
    }
    return null;
}

export function ytmTracks(json) {
    return collect(json, 'musicResponsiveListItemRenderer')
        .map(row => ({title: column(row, 0), video: row.playlistItemData?.videoId ?? null}))
        .filter(t => t.title && t.video);
}

// Writes each track's video ID onto a release.
export function addVideos(release, tracks, artist) {
    const byKey = new Map(tracks.flatMap(t => trackKeys(t.title, artist).map(k => [k, t.video])));
    for (const t of release.tracks)
        t.video ??= trackKeys(t.title, artist).map(k => byKey.get(k)).find(Boolean) ?? null;
}

// A listed artist's discography, as songs for prep, in order: this is what they get prepared from, and lrclib only adds lyrics and whatever the stores don't have.
export function catalogTracks(releases, artist) {
    return placeTracks(releases, artist).flatMap(r => r.tracks.map(t => ({
        artist, title: t.title, duration: t.duration, album: r.name, release: {name: r.name, kind: r.type, year: r.year}, tier: songTier({title: t.title, artist}, artist), rank: t.rank,
        ...(t.video ? {video: t.video} : {}),
    })));
}
