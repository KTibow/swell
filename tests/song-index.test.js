// gjs -m tests/song-index.test.js  — the song index: what goes under which tab and album, each song's state, its links, and what samples say.
// Worked out from files in a throwaway home, by the function the worker uses.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {buildSongIndex, clock, hitEvidence, keptHits, lrclibupUrl, sidecarLrc, sidecarOrigin, songChip, songDetail, songLinks, songStrip, sortedHits, summarizeSidecar, verdictWord} from '../src/lib/songIndex.js';
import {buildReport, verdict} from '../src/lib/samples/report.js';
import {sampleInfo} from '../src/lib/samples/search.js';
import {lengthsToOffsets, loadMeta} from '../src/lib/samples/meta.js';
import {codeBlock, decodeBlock} from '../src/lib/samples/codec.js';
import {normalize, songAliases} from '../src/lib/matching.js';

if (!GLib.getenv('SWELL_TEST_TMP')) {
    const dir = GLib.dir_make_tmp('swell-songs-XXXXXX');
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['XDG_CACHE_HOME', `${dir}/cache`], ['XDG_DATA_HOME', `${dir}/data`]])
        launcher.setenv(k, v, true);
    const child = launcher.spawnv(['gjs', '-m', GLib.filename_from_uri(import.meta.url)[0]]);
    child.wait(null);
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(child.get_if_exited() ? child.get_exit_status() : 1);
}
const {cacheDir, dataDir, sha256, writeJson} = await import('../src/core/io.js');
const {LyricsStore} = await import('../src/core/lyricsStore.js');
const {allSongs} = await import('../src/core/prepWork.js');
const {adoptSameAudio, linkSidecar, readSidecar, sourceHash} = await import('../src/core/sidecar.js');
const {stagePath} = await import('../src/core/stages.js');

let bad = 0, good = 0;
const check = (name, ok, d = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${d ? `  (${d})` : ''}`);
    ok ? good++ : bad++;
};
const _ = s => s;
const listing = (id, artist, album, title, duration, more = {}) => ({id, artist, album, title, duration, instrumental: false, word: false, synced: true, plain: true, ...more});
const sidecar = (artist, title, duration, made, extra = {}) => ({file: `${title}.json`, doc: {version: 1, match: {artist, title, duration_s: duration, ...extra.match}, made_by: made, lyrics: extra.lyrics ?? {lyricsfile: 'version: "1.0"'}, samples: extra.samples}});

// The songs of a home with these files in it, and the page's data. preparing: whether the listed artists' songs are in line.
async function listOf(d) {
    GLib.spawn_command_line_sync(`find ${GLib.getenv('SWELL_TEST_TMP')} ! -type d -delete`);
    const store = new LyricsStore();
    const put = (name, v) => writeJson(dataDir(name), v ?? []);
    await put('requests.json', d.requests);
    await put('failed.json', d.failed);
    await put('plays.json', d.plays ?? {});
    await put('played-songs.json', d.played ?? {});
    for (const {file, doc, stages, unmatched} of d.sidecars ?? []) {
        const {lyrics, samples, made_by, ...core} = doc;
        await writeJson(dataDir('tracks', file), stages ? core : doc);
        for (const stage of stages ?? [])
            await writeJson(stagePath(stage, file), stage === 'words' && Object.keys(lyrics).length ? {state: 'done', lyrics, made_by} : {state: 'none', ...(stage === 'words' ? unmatched : {})});
        await linkSidecar(dataDir('tracks', file));
    }
    const own = (kind, artist) => cacheDir(kind, `${sha256(normalize(artist))}.json`);
    for (const [artist, releases] of Object.entries(d.catalogs ?? {}))
        await writeJson(own('albums', artist), {at: Date.now(), artist, releases});
    for (const w of d.walks ?? []) {
        const songs = [];
        for (const s of w.songs) {
            const words = s.words ?? `words of ${s.title} ${s.id}`;
            const rec = {id: s.id, artistName: s.artist, trackName: s.title, albumName: s.album, duration: s.duration, instrumental: !!s.instrumental, hasWordSync: !!s.word,
                plainLyrics: s.plain ? words : null, syncedLyrics: s.synced ? `[${s.starts ?? '00:01.00'}] ${words}` : null};
            songs.push({...s, blob: (await store.putRecord(rec)).blob});
        }
        await writeJson(own('artists', w.artist), {...w, songs});
    }
    for (const s of d.missed ?? [])
        await store.noteAsked(s, {none: true});
    for (const {video, artist, title, duration} of d.adopted ?? [])
        await adoptSameAudio(video, artist, title, duration);
    for (const {artist, title, file} of d.misfiled ?? [])
        await Promise.all(songAliases(artist, title).map(key => writeJson(dataDir('tracks', 'aliases', sha256(key).slice(0, 32), file), {duration: 170, listed: 170})));
    await writeJson(cacheDir('uploads.json'), d.uploads ?? {});
    const {songs, tabs, list} = await allSongs({artists: d.preparing ? d.listed : [], listed: d.listed, limit: d.limit, store});
    return {...d, songs, tabs, list, sidecars: await Promise.all((d.sidecars ?? []).map(async ({file, doc, unmatched}) => summarizeSidecar(unmatched ? await readSidecar(dataDir('tracks', file)) : doc, file)))};
}
const indexOf = async d => buildSongIndex(await listOf(d));

const data = {
    listed: ['Disphing', 'Empty One'],
    plays: {'Mira Ost': 3, 'Disphing, Tanger': 2},
    played: {a: {artist: 'Mira Ost', title: 'Harbour', album: 'Tidal', length: 201, video: 'hhhhhhhhhhh'}},
    sidecars: [
        sidecar('Disphing', 'href - inertia', 217, {origin: 'lrclib line sync + alignment', lyric_words: 300, matched: 280, sung_lines: 40, unsure: []}, {match: {lrclib: {id: 7, artist: 'Disphing', title: 'href - inertia', album: 'href'}, youtube: {ids: ['dQw4w9WgXcQ']}}, samples: {hits: [
            {name: 'weak.wav', verdict: 'WEAK', score: 1.2, url: 'u', segments: []}, {name: 'strong.wav', verdict: 'STRONG', score: 7, url: 'u2', segments: [[15, 44]], transpose: 4, stretch: 0.97, support: ['x']},
        ]}}),
        sidecar('Disphing', 'plain one', 150, {origin: 'lrclib plain lyrics + alignment', lyric_words: 100, matched: 20, heard: 400}),
        sidecar('Disphing', 'wordless', 100, {}, {lyrics: {}}),
        sidecar('Disphing', 'timed', 120, {origin: 'lrclib word sync'}),
        sidecar('Disphing', 'older', 130, {}),
        sidecar('Disphing', 'no words', 140, {}, {lyrics: {instrumental: true}}),
        sidecar('Solo Act', 'Only Prepared', 200, {origin: 'lrclib line sync + alignment', lyric_words: 10, matched: 10, sung_lines: 5, unsure: []}),
    ],
    walks: [{artist: 'Disphing', done: true, songs: [
        listing(7, 'Disphing', 'href', 'href - inertia', 217),
        listing(8, 'Disphing', 'href', 'href - integer', 203, {word: true}),
        listing(9, 'Disphing', 'href', 'href - index', 175, {synced: false}),
        listing(10, 'Disphing', 'href', 'href - queued', 190),
        listing(11, 'Disphing', 'href', 'href - broke', 180),
        listing(12, 'Disphing', null, 'href - nothing', 170, {synced: false, plain: false}),
        // The same song on a single and on the album: the album wins.
        listing(13, 'Disphing', 'one off', 'crossover', 200),
        listing(14, 'Disphing', 'href', 'crossover', 200),
        listing(15, 'Disphing', 'href', 'too short', 12),
    ]}, {artist: 'Forgotten', done: true, songs: [listing(99, 'Forgotten', 'x', 'y', 100)]}],
    requests: [{artist: 'Disphing', title: 'href - queued', duration: 190}, {artist: 'Disphing', title: 'plain one', duration: 150, job: 'samples', path: 'plain one.json'}],
    failed: [{artist: 'Disphing', title: 'href - broke', duration: 180, group: 'Disphing', reason: 'no matching audio'}, {artist: 'Disphing', title: 'wordless', duration: 100, job: 'samples', path: 'wordless.json', reason: 'blocked'}],
    status: {state: 'working', current: 'Disphing - href - queued', song: {artist: 'Disphing', title: 'href - queued', duration: 190}, stage: 'separating'},
};
const {artists} = await indexOf(data);
const tab = name => artists.find(a => a.name === name);
const song = (a, title) => tab(a).albums.flatMap(x => x.songs).find(s => (s.listing?.title ?? s.title) === title);

check('a tab per listed, played or prepared artist, by name', artists.map(a => a.name).join() === 'Disphing,Empty One,Mira Ost,Solo Act', artists.map(a => a.name).join());
check('a walk nobody lists any more has no tab', !tab('Forgotten'));
check('a listed artist with nothing still has a tab', tab('Empty One').count === 0);
check('every song is under an album, not downloaded ones too', tab('Disphing').albums.find(a => a.name === 'href').songs.length >= 6);
check('a song with no album goes last, under no name', tab('Disphing').albums.at(-1).name === null);
check('a song listed twice goes under its bigger album', tab('Disphing').albums.find(a => a.name === 'href').songs.some(s => s.title === 'crossover') && !tab('Disphing').albums.some(a => a.name === 'one off'));
check('under 30 s isn\'t a song', !song('Disphing', 'too short'));
check('a walk\'s listing finds its sidecar', song('Disphing', 'href - inertia').sidecar !== null);

// Albums from the stores, not from whatever an uploader typed.
const {deezerReleases, itunesReleases, mergeReleases, placeTracks, releaseKey} = await import('../src/lib/albumCatalog.js');
check('album: spellings of one release', new Set(['Future Present Past EP', 'Future Present Past', 'Future Present Past - EP', 'Future Present Past (Deluxe)', 'Future Present Past.'].map(releaseKey)).size === 1);
check('album: a version number is another release', releaseKey('href') !== releaseKey('href_v1.1'));
const dz = deezerReleases([{id: 1, title: 'There Must Be Something Here', record_type: 'album', release_date: '2024-05-01'}, {id: 2, title: 'Flares', record_type: 'single', release_date: '2023-01-01'}, {id: 3, title: 'Mix', record_type: 'compile', release_date: '2020-01-01'}], {
    1: [{track_position: 2, title: 'Surface', duration: 272}, {track_position: 1, title: 'Relay', duration: 384}, {track_position: 3, title: 'Flares', duration: 225}, {track_position: 4, title: 'Ditch', duration: 242}],
    2: [{track_position: 1, title: 'Flares', duration: 225}], 3: [{track_position: 1, title: 'Nope', duration: 100}],
});
check('album: compilations aren\'t releases of theirs', dz.length === 2);
const apple = itunesReleases([
    {wrapperType: 'artist'},
    {wrapperType: 'track', collectionId: 9, collectionName: 'What Do You Want!', trackCount: 4, releaseDate: '2022-01-01', trackNumber: 1, trackName: 'Curses', trackTimeMillis: 368000},
    {wrapperType: 'track', collectionId: 9, collectionName: 'What Do You Want!', trackCount: 4, releaseDate: '2022-01-01', trackNumber: 2, trackName: 'Dive', trackTimeMillis: 206000},
    {wrapperType: 'track', collectionId: 7, collectionName: 'Heliov - Single', trackCount: 1, releaseDate: '2020-01-01', trackNumber: 1, trackName: 'Heliov', trackTimeMillis: 294000},
    {wrapperType: 'track', collectionId: 8, collectionName: 'Their Comp', collectionArtistName: 'Various Artists', trackCount: 20, trackNumber: 1, trackName: 'Out', trackTimeMillis: 100000},
    {wrapperType: 'track', collectionId: 6, collectionName: 'Someone Else', trackCount: 12, trackNumber: 3, trackName: 'Guest Spot', trackTimeMillis: 100000},
], 'acloudyskye');
check('album: Apple\'s single is a single', apple.find(r => r.title === 'Heliov - Single').type === 'single');
check('album: someone else\'s album stays out', !apple.some(r => r.title === 'Their Comp' || r.title === 'Someone Else'));
const merged = mergeReleases([dz, apple]);
const place = placeTracks(merged, 'acloudyskye');
check('album: merged, with a single on an album going to the album', place.map(r => r.name).join() === 'There Must Be Something Here,What Do You Want!,Heliov', place.map(r => r.name).join());
const walkOf = songs => ({artist: 'acloudyskye', done: true, songs});
const l = (id, album, title, duration, more = {}) => ({id, artist: 'acloudyskye', album, title, duration, synced: true, plain: true, ...more});
const rows = [
    l(1, 'There Must Be Something Here.', 'Ditch', 242), l(2, 'Flares - Single', 'Flares', 225), l(3, '[Unknown Album]', 'Surface', 272), l(4, 'null', 'Relay', 384),
    l(5, 'What Do You Want!', 'Curses', 368), l(6, 'All Nighter, Vol. 3', 'Climb', 200), l(7, '[Unknown Album]', 'Mystery', 150),
    l(8, 'There Must Be Something Here', '4. ditch', 242), l(9, 'A Namesake Record', 'Bonus Cut', 100),
    ...[46, 85, 119, 137].map((d, n) => l(20 + n, 'Heliov', 'Heliov', d)), l(10, 'Blood Rushing', 'Heliov', 294),
];
const built = (await indexOf({listed: ['acloudyskye'], walks: [walkOf(rows)], catalogs: {acloudyskye: merged}})).artists[0];
const on = name => built.albums.find(a => a.name === name)?.songs.map(s => s.listing?.title ?? s.title);
check('album: every song on it, whatever lrclib says, in track order', on('There Must Be Something Here')?.join() === 'Relay,Surface,Flares,Ditch', String(on('There Must Be Something Here')));
check('album: one row per track', on('There Must Be Something Here').filter(t => /ditch/i.test(t)).length === 1);
check('album: a track lrclib lacks still shows, with nothing to do', built.albums.find(a => a.name === 'What Do You Want!').songs.find(s => s.title === 'Dive')?.state === 'none');
const others = built.albums.find(a => a.kind === 'other').songs;
check('album: not on a release goes in Other songs, last', built.albums.at(-1).kind === 'other' && others.some(s => s.title === 'Climb'));
check('album: its lrclib album shows beside it', others.find(s => s.title === 'Climb').albumNote === 'All Nighter, Vol. 3');
check('album: Unknown Album isn\'t an album', others.find(s => s.title === 'Mystery').albumNote === null);
check('album: singles sit together, under no name', built.albums.find(a => a.kind === 'singles')?.songs.some(s => s.title === 'Heliov') && built.albums.find(a => a.kind === 'singles').name === null);
check('album: lengths that only count up are dropped', built.albums.flatMap(a => a.songs).filter(s => s.title === 'Heliov').length === 1);
check('album: lrclibup gets the real album', songLinks(built.albums.find(a => a.name === 'There Must Be Something Here').songs.find(s => s.title === 'Surface'), x => x)[0].uri.includes('There'));
const midSearch = (await indexOf({listed: ['acloudyskye'], walks: [{...walkOf(rows), done: false}], catalogs: {acloudyskye: merged}})).artists[0].albums.find(a => a.name === 'What Do You Want!').songs.find(s => s.title === 'Dive');
check('album: mid-search, a missing track isn\'t called missing', songChip(midSearch, x => x).word === 'Search stopped' && /carries on/.test(songDetail(midSearch, x => x)));
const {addVideos, catalogTracks, ytmAlbumHit, ytmTracks} = await import('../src/lib/albumCatalog.js');
const ytRow = (title, sub, more = {}) => ({musicResponsiveListItemRenderer: {flexColumns: [title, sub].map(x => ({musicResponsiveListItemFlexColumnRenderer: {text: {runs: [{text: x}]}}})), ...more}});
const ytSearch = {contents: [ytRow('Other', 'Album • Someone • 2020', {navigationEndpoint: {browseEndpoint: {browseId: 'MPREwrong'}}}), ytRow('href', 'Album • Someone • 2020', {navigationEndpoint: {browseEndpoint: {browseId: 'MPREnamesake'}}}), ytRow('href', 'Album • Disphing • 2024', {navigationEndpoint: {browseEndpoint: {browseId: 'MPRE1'}}})]};
check('ytm: the album by this artist', ytmAlbumHit(ytSearch, 'href', 'Disphing') === 'MPRE1');
const ytAlbum = {contents: [ytRow('inlet', '', {playlistItemData: {videoId: 'aaaaaaaaaaa'}}), ytRow('no video', '')]};
check('ytm: tracks with a video', ytmTracks(ytAlbum).length === 1 && ytmTracks(ytAlbum)[0].video === 'aaaaaaaaaaa');
const withVideo = {title: 'href', type: 'album', year: 2024, tracks: [{n: 1, disc: 1, title: 'inlet', duration: 256}, {n: 2, disc: 1, title: 'Missing One', duration: 200}]};
addVideos(withVideo, ytmTracks(ytAlbum), 'Disphing');
check('ytm: goes on the track', withVideo.tracks[0].video === 'aaaaaaaaaaa' && !withVideo.tracks[1].video);
const findings = catalogTracks([withVideo], 'Disphing');
check('catalog: every track goes to prep, in order, with its album', findings.map(m => `${m.title}/${m.album}`).join() === 'inlet/href,Missing One/href');
check('catalog: its video goes along', findings[0].video === 'aaaaaaaaaaa' && !('video' in findings[1]));
const ytIndex = (await indexOf({listed: ['Disphing'], walks: [{artist: 'Disphing', done: true, songs: [{id: 1, artist: 'Disphing', album: 'href', title: 'inlet', duration: 256, synced: true}]}], catalogs: {disphing: [withVideo]}})).artists[0];
check('catalog: its video makes the link direct', songLinks(ytIndex.albums[0].songs[0], x => x).find(l => l.id === 'youtube').uri.endsWith('v=aaaaaaaaaaa'));
const noLrclib = (await indexOf({listed: ['acloudyskye'], catalogs: {acloudyskye: merged}})).artists[0];
check('catalog: lrclib knowing nothing doesn\'t empty the tab', noLrclib.albums.some(a => a.name === 'There Must Be Something Here') && noLrclib.count > 0);
check('catalog: nothing asked yet isn\'t "no lyrics"', songChip(noLrclib.albums[0].songs[0], x => x).word === 'Search stopped' && !songChip(noLrclib.albums[0].songs[0], x => x).act);
const playedOnly = async walks => songChip((await indexOf({listed: [], walks, played: {a: {artist: 'Tanger', title: 'head empty', length: 107}}})).artists[0].albums[0].songs[0], x => x).word;
check('played: nothing asked yet isn\'t "no lyrics" either', await playedOnly([]) === 'Artist not on your list');
const ordered = catalogTracks([{title: 'href_v1.1', type: 'ep', year: 2025, tracks: [{n: 1, disc: 1, title: 'inlet (Sub001 remix)', duration: 200}, {n: 2, disc: 1, title: 'inadequate - xyzzyx Remix', duration: 210}]}, {title: 'href', type: 'album', year: 2024, tracks: [{n: 1, disc: 1, title: 'inertia', duration: 217}, {n: 2, disc: 1, title: 'incentive', duration: 217}]}], 'Disphing');
check('catalog: a remix is another version, not an original', ordered.filter(m => /remix/i.test(m.title)).every(m => m.tier === 2) && ordered.filter(m => !/remix/i.test(m.title)).every(m => m.tier === 0));
check('catalog: albums before EPs, in track order', ordered.map(m => m.title).slice(0, 2).join() === 'inertia,incentive');
// The order songs get prepared in.
const {artistSongs, lineUp, placesIn, worthAskingAgain, worthRebuilding, wouldAdd} = await import('../src/lib/songOrder.js');
const orderRec = (id, title, more = {}) => ({id, artistName: 'E', trackName: title, duration: 200, tier: /remix/i.test(title) ? 2 : 0, syncedLyrics: 'x', song: {names: []}, ...more});
const releases = [{title: 'A', type: 'album', year: 2020, tracks: [{n: 2, disc: 1, title: 'two', duration: 200}, {n: 1, disc: 1, title: 'one', duration: 200}, {n: 3, disc: 1, title: 'three (Remix)', duration: 200}]}];
const eSongs = artistSongs('E', releases, [orderRec(1, 'only here'), orderRec(2, 'one', {plainLyrics: 'x'}), orderRec(3, 'a remix (remix)')], [{artist: 'E', title: 'uploaded', duration: 100}], 50);
check('order: track order, then what lrclib alone has, and a remix after every original', eSongs.map(s => s.title).join() === 'one,two,only here,uploaded,three (Remix),a remix (remix)', eSongs.map(s => s.title).join());
check('order: lrclib\'s listing goes on the track', eSongs[0].record?.id === 2);
check('order: another length is another song', artistSongs('E', releases, [orderRec(9, 'one', {duration: 250})], [], 50).some(s => s.record?.id === 9 && s.duration === 250));
const within = (records, limit) => artistSongs('E', releases, records, [], limit).map(s => s.why ?? 'in').join();
check('order: the limit counts the discography, and doesn\'t cut it', within([orderRec(1, 'x'), orderRec(2, 'y')], 4) === 'in,in,in,in,over' && within([orderRec(1, 'x')], 1) === 'in,in,in,over');
const listings = n => ({names: Array.from({length: n}, () => ({artist: 'E', title: 'x'}))});
const past = (title, n, more = {}) => orderRec(1, title, {song: listings(n), ...more});
const pastLimit = (...records) => artistSongs('E', releases, records, [], 3).filter(s => !s.on.E && !s.why && !s.unconfirmed).map(s => `${s.title} ${s.duration}`).join();
check('order: past the limit, an original three listings agree on', pastLimit(past('x', 3)) === 'x 200' && pastLimit(past('x', 2)) === '');
check('order: past the limit, only with timed lyrics', pastLimit(past('x', 9, {syncedLyrics: null, plainLyrics: 'x'})) === '');
check('order: past the limit, no other versions', pastLimit(past('x (Remix)', 9, {tier: 2})) === '' && pastLimit(past('x (feat. Y) - Z Remix', 9)) === '' && pastLimit(past('x – Live edit', 9)) === '' && pastLimit(past('Long Live the Mix', 9)) !== '');
check('order: past the limit, no released song at another length', pastLimit(past('one', 9, {duration: 250})) === '');
const atLengths = (...cuts) => cuts.map(([duration, n], i) => orderRec(i + 1, 'x', {duration, song: listings(n)}));
check('order: of several lengths, the one most listings have', pastLimit(...atLengths([222, 1], [229, 11], [235, 1])) === 'x 229' && pastLimit(...atLengths([250, 3], [229, 4])) === 'x 229');
check('order: two lengths nobody agrees on are both rows', artistSongs('E', releases, atLengths([222, 1], [250, 1]), [], 50).filter(s => s.title === 'x' && !s.unconfirmed).length === 2);
check('order: the limit keeps originals over better-synced remixes', artistSongs('E', [], [orderRec(1, 'r (Remix)', {hasWordSync: true, lyricsfile: 'y'}), orderRec(2, 'plain', {syncedLyrics: null, plainLyrics: 'x'})], [], 1)[0].title === 'plain');
const popular = artistSongs('E', [{...releases[0], tracks: releases[0].tracks.map(t => ({...t, rank: {one: 10, two: 90, 'three (Remix)': 500}[t.title]}))}], [orderRec(1, 'only here')], [], 50);
check('order: the popular one first, but no remix ahead of an original', popular.map(s => s.title).join() === 'two,one,only here,three (Remix)', popular.map(s => s.title).join());
const half = artistSongs('E', [{title: 'B', type: 'album', year: 2020, tracks: [['low', 1], ['unranked'], ['mid', 5], ['top', 9]].map(([title, rank], i) => ({n: i, disc: 1, title, duration: 200, rank}))}], [], [], 50).map(s => s.title).join();
check('order: a track Deezer doesn\'t have goes in the middle', half === 'top,unranked,mid,low', half);
const both = ['words', 'analysis', 'beats'], entry = (id, nth, more = {}) => ({id, who: 0, tier: 0, nth, parts: both, plays: 0, ...more});
const lined = (...entries) => lineUp(entries).map(e => e.id).join();
check('line: everyone\'s first, then everyone\'s second', lined(entry('a1', 1), entry('a2', 2), entry('b1', 1, {who: 1})) === 'a1,b1,a2');
check('line: in a tie, whoever is played most', lined(entry('a1', 1), entry('b1', 1, {who: 1, plays: 5})) === 'b1,a1');
check('line: how much is missing only settles a tie', lined(entry('background2', 2, {parts: ['analysis', 'beats'], plays: 9}), entry('beats2', 2, {parts: ['beats']}), entry('words2', 2, {parts: ['words']}), entry('all2', 2), entry('all3', 3)) === 'all2,words2,background2,beats2,all3');
check('line: a missing part of an original goes before a whole remix', lined(entry('remix', 1, {tier: 2}), entry('part', 40, {parts: ['analysis', 'beats']})) === 'part,remix');
const {places, find} = placesIn([[{artist: 'A', title: 'x', duration: 100, tier: 0, names: []}, {artist: 'A', title: 'y', duration: 100, tier: 0, names: [{artist: 'A', title: 'why'}]}, {artist: 'A', title: 'x (Remix)', duration: 100, tier: 2, names: []}]]);
check('line: a prepared song has its listing\'s place, by any of its names', find({artist: 'A', title: 'why', duration: 101}).nth === 2 && find({artist: 'A', title: 'x (Remix)', duration: 100}).nth === 1 && find({artist: 'A', title: 'z', duration: 100}) === null && places.size === 3);
check('line: only lyrics nobody timed by hand are worth timing', wouldAdd({syncedLyrics: 'x'}).includes('words') && !wouldAdd({hasWordSync: true}).includes('words') && !wouldAdd(undefined).includes('words') && wouldAdd(undefined, false).includes('words'));
const madeFrom = (origin, more = {}) => ({origin, lrclib: null, instrumental: false, ...more});
const word = {id: 5, hasWordSync: true, lyricsfile: 'y'}, line = {id: 6, syncedLyrics: 'x'}, plain = {id: 7, plainLyrics: 'x'};
check('rebuild: word over line over plain over none', worthRebuilding(madeFrom('lrclib line sync + alignment'), word) && worthRebuilding(madeFrom('lrclib plain lyrics + alignment'), line) && worthRebuilding(madeFrom(null), plain));
check('rebuild: not sideways or down', !worthRebuilding(madeFrom('lrclib line sync + alignment'), line) && !worthRebuilding(madeFrom('lrclib word sync'), word) && !worthRebuilding(madeFrom('lrclib word sync'), plain));
check('rebuild: not for the listing it was built from', !worthRebuilding(madeFrom('lrclib line sync + alignment', {lrclib: {id: 5}}), word));
check('rebuild: for that one again once it\'s edited, if it has as much', worthRebuilding(madeFrom('lrclib line sync + alignment', {lrclib: {id: 6}}), line, true) && !worthRebuilding(madeFrom('lrclib line sync + alignment', {lrclib: {id: 7}}), plain, true) && !worthRebuilding(madeFrom('lrclib word sync', {lrclib: {id: 5}}), word, true));
const missed = madeFrom('lrclib plain lyrics + forced alignment', {lrclib: {id: 7}, unmatched: {matched: 3, words: 90}});
check('rebuild: lyrics that couldn\'t be timed, only once there\'s another text', !worthRebuilding(missed, plain, false) && worthRebuilding(missed, plain, true) && worthRebuilding(missed, {...plain, id: 8}, true) && !worthRebuilding(missed, null, true));
check('rebuild: an instrumental stays one', !worthRebuilding(madeFrom('', {instrumental: true}), word) && !worthRebuilding(madeFrom(null), {...line, instrumental: true}));
check('asks again: nothing to show, or our own timing', worthAskingAgain(madeFrom(null)) && worthAskingAgain(madeFrom('lrclib line sync + alignment')));
check('asks again: not with word timing from lrclib, or for an instrumental', !worthAskingAgain(madeFrom('lrclib word sync')) && !worthAskingAgain(madeFrom('', {instrumental: true})));

// The box on the Songs page: artists by name, and songs by title or credit.
const {findSongs} = await import('../src/lib/songIndex.js');
const shelf = (name, ...albums) => ({name, count: albums.flat().length, albums: albums.map((songs, i) => ({name: `LP ${i}`, songs}))});
const one = (title, artist, listing = null) => ({title, artist, listing});
const shelves = [
    shelf('Disphing', [one('href - inertia', 'Disphing'), one('100%', 'Disphing, Tanger')], [one('Hollow Lantern', 'Disphing')]),
    shelf('Mira Ost', [one('Harbour', 'Mira Ost')], [one('Déjà Vu!', 'Mira Ost', {title: '花火 (Hanabi)', artist: 'Mira Ost feat. Sia Marrow'})]),
    shelf('Tanger', [one('BAD NUMBER!', 'Tanger'), one('!!!', 'Tanger')]),
];
const finds = text => findSongs(shelves, text).map(a => `${a.name}: ${a.albums.flatMap(g => g.songs.map(s => s.title)).join(', ')} (${a.count})`).join(' / ');
check('find: nothing typed is everything', findSongs(shelves, '') === shelves && findSongs(shelves, '  ') === shelves);
check('find: a song brings up its artist, with only that song and its album', finds('hollowlantern') === 'Disphing: Hollow Lantern (1)' && findSongs(shelves, 'lantern')[0].albums.map(g => g.name).join() === 'LP 1', finds('hollowlantern'));
check('find: an artist\'s name brings all their songs, and what they\'re credited on', finds('tang') === 'Disphing: 100% (1) / Tanger: BAD NUMBER!, !!! (2)' && findSongs(shelves, 'tang').map(a => !!a.named).join() === 'false,true', finds('tang'));
check('find: whatever the case, accents, spaces and punctuation', finds('deja vu') === 'Mira Ost: Déjà Vu! (1)' && finds('bad-number') === 'Tanger: BAD NUMBER! (1)' && finds('Mira Ost Harbour') === 'Mira Ost: Harbour (1)');
check('find: by what lrclib calls it too, which is what its card says', finds('花火') === 'Mira Ost: Déjà Vu! (1)' && finds('sia marrow') === 'Mira Ost: Déjà Vu! (1)');
check('find: a title that\'s all punctuation', finds('!!!') === 'Tanger: !!! (1)', finds('!!!'));
check('find: nothing by that name', finds('zzz') === '');
const crowd = Array.from({length: 15}, (x, a) => shelf(`Artist ${a}`, Array.from({length: 260}, (y, i) => one(`Song number ${i} (Extended Mix)`, `Artist ${a}`, {title: `Song number ${i}`, artist: `Artist ${a}`}))));
const began = Date.now();
const inCrowd = ['s', 'so', 'number 25'].map(t => findSongs(crowd, t).length).join();
check('find: 3900 songs, fast enough to type', inCrowd === '15,15,15' && (Date.now() - began) / 3 < 150, `${Math.round((Date.now() - began) / 3)} ms a search`);

// A store dropping a track: the prepared song keeps its row, and an unprepared one with no listing is gone.
const stores = tracks => [{title: 'Dropped', type: 'album', year: 2020, tracks}];
const threeTracks = ['made', 'also made', 'never made'].map((title, i) => ({n: i + 1, disc: 1, title, duration: 200}));
// tsubi club's burbank house: lrclib has it at lengths that were never released.
const claimed = artistSongs('E', releases, [orderRec(9, 'one', {duration: 250}), orderRec(10, 'not released', {duration: 250})], [], 50);
check('order: a released name at another length is unconfirmed', claimed.find(s => s.title === 'one' && s.duration === 250).unconfirmed === true);
check('order: a name of its own isn\'t', !claimed.find(s => s.title === 'not released').unconfirmed);
const cut = (duration, more = {}) => ({artist: 'T', title: 'song', duration, group: 'T', ...more});
const sameName = (await indexOf({
    listed: ['T'], preparing: true, requests: [cut(150)], walks: [{artist: 'T', done: true, songs: [listing(1, 'T', 'song', 'song', 200)]}],
    catalogs: {t: [{title: 'song', type: 'single', year: 2020, tracks: [{n: 1, disc: 1, title: 'song', duration: 100}]}]},
    status: {state: 'working', current: 'T - song', song: {artist: 'T', title: 'song', duration: 100}, stage: 'separating'},
})).artists[0].albums.flatMap(a => a.songs);
const atLength = d => sameName.find(s => s.duration === d);
check('only the length being worked on says so', atLength(100).state === 'preparing' && atLength(150).state === 'queued');
check('an unconfirmed length has no row of its own', !atLength(200));

const comingUp = async (data, title = 'two') => {
    const a = (await indexOf({listed: ['T'], preparing: true, catalogs: {t: [{title: 'an album', type: 'album', year: 2020, tracks: ['one', 'two'].map((x, i) => ({n: i + 1, disc: 1, title: x, duration: 100}))}]}, ...data})).artists[0];
    const s = a.albums.flatMap(x => x.songs).find(x => x.title === title);
    return {word: s && songChip(s, _).word, detail: s && songDetail(s, _), why: a.notComing, rows: a.count, s};
};
const walkT = (...songs) => [{artist: 'T', done: true, songs}];
const inLine = {walks: walkT(listing(1, 'T', 'an album', 'one', 100), listing(2, 'T', 'an album', 'two', 100))};
const says = async (name, about, word, detail) => {
    const got = await about;
    check(`coming up: ${name}`, got.word === word && (detail === undefined || got.detail === detail), JSON.stringify([got.word, got.detail]));
};
await says('how many are ahead, and what plays until then', comingUp(inLine), 'Coming up', '1 song ahead of it · Line synced on lrclib');
await says('the first one is next', comingUp(inLine, 'one'), 'Up next', 'Line synced on lrclib');
await says('on battery', comingUp({...inLine, run: {paused: true}}), 'Paused on battery');
await says('stopped over something that needs fixing', comingUp({...inLine, run: {worker: null}, status: {state: 'blocked'}}), 'Preparing stopped');
await says('waiting carries on by itself', comingUp({...inLine, run: {worker: 'worker'}, status: {state: 'paused'}}), 'Coming up', 'Waiting on YouTube or lrclib, then it carries on · 1 song ahead of it · Line synced on lrclib');
const notOn = await comingUp({...inLine, preparing: false});
check('not coming: says why, once for the artist', notOn.why === 'off' && notOn.word === 'Line synced on lrclib' && (await comingUp({...inLine, unread: true})).why === 'unread' && (await comingUp(inLine)).why === null);
// Your artists' songs always have every part, and one that's missing gets done, so the row says so: prepared or not, there's no third answer.
const twoIs = (made, stages, extra) => ({...inLine, sidecars: [{...sidecar('T', 'two', 100, made, extra), stages}]});
const aligned = {origin: 'lrclib line sync + alignment', lyric_words: 10, matched: 9, sung_lines: 5, unsure: [[10, 12]]}, id2 = {match: {lrclib: {id: 2, artist: 'T', title: 'two'}}};
const all = ['words', 'analysis', 'beats'];
await says('prepared before lrclib had lyrics', comingUp(twoIs({}, all, {lyrics: {}})), 'Coming up', '1 song ahead of it · Line synced on lrclib');
await says('the same in a file from before parts', comingUp(twoIs({}, null, {lyrics: {}})), 'Coming up', '1 song ahead of it · Line synced on lrclib');
await says('no beats', comingUp(twoIs(aligned, ['words', 'analysis'], id2)), 'Word synced here', 'Timing may be off where it\'s yellow · Coming up: beats · 1 song ahead of it');
await says('no beats, and the rest are done', comingUp({...twoIs(aligned, ['words', 'analysis'], id2), sidecars: [twoIs(aligned, ['words', 'analysis'], id2).sidecars[0], {...sidecar('T', 'one', 100, aligned, {match: {lrclib: {id: 1}}}), stages: all}]}), 'Word synced here', 'Timing may be off where it\'s yellow · Up next: beats');
await says('better lyrics', comingUp(twoIs({origin: 'lrclib plain lyrics + alignment'}, all)), 'Publish this timing', 'Coming up: better lyrics · 1 song ahead of it');
await says('no lyrics anywhere, and no beats', comingUp({...twoIs({}, ['words', 'analysis'], {lyrics: {}}), walks: walkT(inLine.walks[0].songs[0], listing(2, 'T', 'an album', 'two', 100, {synced: false, plain: false}))}), 'No lyrics found', 'Prepared, with no lyrics · Coming up: beats · 1 song ahead of it');
// tsubi club's THE THIRD EYE: words in romanized Japanese, next to a card that said it had no lyrics.
const plainTwo = listing(2, 'T', 'an album', 'two', 100, {synced: false}), tried = sourceHash({plainLyrics: 'words of two 2'});
const missedTwo = (unmatched, one = plainTwo) => ({...twoIs({}, all, {lyrics: {}, ...id2}), walks: walkT(inLine.walks[0].songs[0], one), sidecars: [{...sidecar('T', 'two', 100, {}, {lyrics: {}, ...id2}), stages: all, unmatched}]});
const few = {reason: 'too few words matched the singing', made_by: {origin: 'lrclib plain lyrics + forced alignment', source: tried, lyric_words: 90, matched: 3}};
await says('lyrics that couldn\'t be timed say so, and how few matched', comingUp(missedTwo(few)), 'Couldn\'t time the lyrics', 'Only 3 of the 90 words matched the singing, so they show without timing. Swell tries again when the lyrics change on lrclib');
await says('they\'re tried again when the text changes', comingUp(missedTwo(few, {...plainTwo, words: 'other words'})), 'Coming up', '1 song ahead of it · Plain lyrics on lrclib');
await says('and once when it isn\'t known which text was tried', comingUp(missedTwo({reason: 'no words timed'})), 'Coming up', '1 song ahead of it · Plain lyrics on lrclib');
await says('no promise to try again for an artist who isn\'t listed', comingUp({...missedTwo(few), listed: [], plays: {T: 3}, preparing: false}), 'Couldn\'t time the lyrics', 'Only 3 of the 90 words matched the singing, so they show without timing');
await says('prepared before lrclib had them, and nothing\'s coming', comingUp({...twoIs({}, all, {lyrics: {}}), listed: [], plays: {T: 3}, preparing: false}), 'Line synced on lrclib', 'Prepared before lrclib had these lyrics. Add the artist in Settings to time them');
const offBy = (extra, stages = all) => twoIs({...aligned, offset: -1.9}, stages, {match: {...id2.match, audio_s: 102, ...extra}});
await says('made from the wrong upload', comingUp(offBy({})), 'Word synced here', 'Timing may be off where it\'s yellow · Coming up: a closer upload · 1 song ahead of it');
await says('made from the closest upload there is', comingUp(offBy({youtube: {closest: true}})), 'Word synced here', 'Timing may be off where it\'s yellow');
await says('nothing closer to be had, for now', comingUp({...offBy({}), failed: [cut(100, {artist: 'T', title: 'two', no_audio: true, at: 1, recheck_at: 9e12})]}), 'Word synced here', 'Timing may be off where it\'s yellow');
await says('nothing missing', comingUp(twoIs(aligned, all, id2)), 'Word synced here', 'Timing may be off where it\'s yellow');
await says('a part being done', comingUp({...twoIs(aligned, ['words', 'analysis'], id2), status: {state: 'working', song: {artist: 'T', title: 'two', duration: 100}, stage: 'finding beats'}}), 'Word synced here', 'Timing may be off where it\'s yellow · Preparing its beats (finding beats)');
await says('a part that failed', comingUp({...twoIs(aligned, ['words', 'analysis'], id2), failed: [{artist: 'T', title: 'two', duration: 100, reason: 'broke'}]}), 'Word synced here', 'Timing may be off where it\'s yellow · Failed on its beats: broke');
const three = more => ({walks: walkT(...inLine.walks[0].songs, listing(3, 'T', 'elsewhere', 'three', 100, more))});
await says('past the limit', comingUp({...three(), limit: 2}, 'three'), 'Line synced on lrclib', 'Not coming: Deezer and Apple don\'t have it, and this artist has 50 songs without it');
await says('words that run past the end', comingUp(three({starts: '02:30.00'}), 'three'), 'Line synced on lrclib', 'Not coming: lrclib\'s words for it run past its end, so the length there is wrong');
await says('only ever played', comingUp({...inLine, played: {a: {artist: 'T', title: 'live thing', length: 90}}, missed: [{artist: 'T', title: 'live thing', duration: 90}]}, 'live thing'), 'No lyrics found',
    'Not coming by itself: Deezer, Apple and lrclib don\'t list it for this artist. Play it for 30 s with Prepare songs I play on');

const missing = (await indexOf({
    listed: ['T'], failed: [cut(100, {no_audio: true, at: 1, recheck_at: 2})],
    catalogs: {t: [{title: 'song', type: 'single', year: 2020, tracks: [{n: 1, disc: 1, title: 'song', duration: 100}]}]},
})).artists[0].albums.flatMap(a => a.songs)[0];
check('nothing on YouTube: its own state, not failed', missing.state === 'noaudio', missing.state);
check('nothing on YouTube: a quiet outlined chip', songChip(missing, _).word === 'Not on YouTube' && songChip(missing, _).color === 'none' && !songChip(missing, _).solid);
check('nothing on YouTube: says so, and that it looks again', /YouTube has nothing/.test(songDetail(missing, _)));
check('nothing on YouTube: a search link to check for yourself', songLinks(missing, _).some(x => x.label === 'Search YouTube'));
const near = (await indexOf({
    listed: ['T'], failed: [cut(100, {no_audio: true, at: 1, recheck_at: 2, closest: '"song" by T - Topic, 113 s'})],
    catalogs: {t: [{title: 'song', type: 'single', year: 2020, tracks: [{n: 1, disc: 1, title: 'song', duration: 100}]}]},
})).artists[0].albums.flatMap(a => a.songs)[0];
check('nothing on YouTube: the nearest miss, which answers "but it\'s right there"', songDetail(near, _).includes('Closest: "song" by T - Topic, 113 s'), songDetail(near, _));

const dropping = async rel => (await indexOf({listed: ['S'], sidecars: ['made', 'also made'].map(t => sidecar('S', t, 200, {origin: 'lrclib line sync + alignment', lyric_words: 10, matched: 10, sung_lines: 5, unsure: []})), catalogs: {s: rel}})).artists[0].albums.flatMap(a => a.songs).map(s => s.title).sort().join();
check('a store dropping a track: before', await dropping(stores(threeTracks)) === 'also made,made,never made');
check('a store dropping a track: the prepared one keeps its row, the other disappears', await dropping(stores(threeTracks.slice(1, 2))) === 'also made,made');

// One row for a song, whatever its listings call it. Each of these used to get a second one, "Left out by mistake".
const rowsOf = async d => (await indexOf(d)).artists.flatMap(t => t.albums.flatMap(x => x.songs));
const albumU = {u: [{title: 'U', type: 'album', year: 2026, tracks: [{n: 4, disc: 1, title: 'The Peace', duration: 170}, {n: 6, disc: 1, title: 'Lovefield', duration: 232}]}]};
const fileNames = await rowsOf({listed: ['U'], preparing: true, catalogs: albumU, walks: [{artist: 'U', done: true, songs: [
    listing(1, 'U', 'U', 'U - U - 06 Lovefield', 232), listing(2, 'U', 'U', 'Lovefield', 232, {words: 'said another way'}), listing(3, 'U', 'U', 'U - U - 04 The Peace', 169)]}]});
check('one row: a file\'s name, "artist - album - NN title"', fileNames.map(s => s.title).join() === 'The Peace,Lovefield' && fileNames.every(s => s.state === 'queued'), fileNames.map(s => `${s.title} ${s.state}`).join());
for (const off of [-8, 3, 8]) {
    const [first, ...rest] = await rowsOf({listed: ['U'], preparing: true, catalogs: albumU, walks: [{artist: 'U', done: true, songs: [listing(1, 'U', 'U', 'The Peace', 170)]}],
        sidecars: [sidecar('U', 'The Peace', 170, {origin: 'lrclib word sync'}, {match: {audio_s: 170 + off}})]});
    check(`one row: prepared from audio ${off} s off its listing`, first.state === 'word' && !!first.sidecar && rest.map(s => s.title).join() === 'Lovefield', [first, ...rest].map(s => `${s.title} ${s.duration} ${s.state}`).join());
}
const adopted = await rowsOf({listed: ['U'], preparing: true, catalogs: albumU, adopted: [{video: 'aaaaaaaaaaa', artist: 'U', title: 'The Peace', duration: 170}],
    sidecars: [sidecar('U', 'Another Name', 171, {origin: 'lrclib word sync'}, {match: {youtube: {ids: ['aaaaaaaaaaa']}}})]});
check('one row: prepared under another name', adopted.map(s => `${s.title} ${s.state}`).sort().join() === 'Another Name word,Lovefield queued', adopted.map(s => `${s.title} ${s.state}`).join());

// Two artists' songs, one of them filed under the other's file by mistake. Each is its own row, under its own artist, and the one that never got made is coming.
const mixup = await listOf({listed: ['U', 'Z'], preparing: true, catalogs: {...albumU, Z: [{title: 'Flare', type: 'ep', year: 2025, tracks: [{n: 1, disc: 1, title: 'Flare', duration: 136}]}]},
    misfiled: [{artist: 'U', title: 'The Peace', file: 'Flare.json'}], sidecars: [sidecar('Z', 'Flare', 136, {origin: 'lrclib word sync'}, {match: {youtube: {ids: ['kOotQKaXn0c']}}})]});
const mixed = Object.fromEntries(buildSongIndex(mixup).artists.map(a => [a.name, a.albums.flatMap(x => x.songs).map(s => `${s.title} ${s.duration} ${s.state}`).sort().join()]));
check('a misfiled song gets its own row back, and is coming', mixed.Z === 'Flare 136 word' && /The Peace 170 queued/.test(mixed.U) && !/Flare/.test(mixed.U), JSON.stringify(mixed));

// Songs listed under several names, at lengths a little apart, in whichever files know of them. Each is on the list once, and coming, prepared, or with a reason.
let seed = 1;
const roll = n => (seed = seed * 48271 % 2147483647) % n;
const NAMES = 'amber bramble cinder dapple ember fathom glimmer hollow ivory juniper kestrel lantern marrow nettle orchid pepper quarry russet saffron thistle umber velvet willow yarrow zephyr'.split(' ');
for (let home = 0; home < 12; home++) {
    const d = {listed: ['Artist'], preparing: true, limit: 14, catalogs: {Artist: [{title: 'Record', type: 'album', year: 2020, tracks: []}]}, walks: [{artist: 'Artist', done: true, songs: []}], uploads: {Artist: []}, requests: [], failed: [], sidecars: [], adopted: [], played: {}};
    const titles = NAMES.map((name, i) => `${name} ${NAMES[(i + 1 + home) % NAMES.length]}`), known = new Set();
    titles.forEach((title, i) => {
        const called = [title, title.toUpperCase(), `Artist - ${title}`, `Artist - Record - 0${1 + i % 9} ${title}`, `Record - ${title}`, `${title} (feat. Someone)`];
        const say = () => ({artist: roll(3) ? 'Artist' : 'Artist, Someone', title: called[roll(called.length)], duration: 200 + i * 7 + roll(2)});
        const words = `${title} `.repeat(12);
        const files = [
            () => d.catalogs.Artist[0].tracks.push({n: i + 1, disc: 1, title, duration: 200 + i * 7}),
            () => d.walks[0].songs.push(listing(i * 10 + d.walks[0].songs.length, say().artist, 'Record', say().title, say().duration, {words, ...[{}, {synced: false}, {instrumental: true, synced: false, plain: false}, {starts: '09:00.00'}][roll(4)]})),
            () => d.uploads.Artist.push(say()), () => d.requests.push(say()), () => d.failed.push({...say(), ...[{reason: 'broke'}, {no_audio: true, recheck_at: 9e9}][roll(2)]}),
            () => (d.played[title] = {...say(), length: say().duration}),
        ];
        for (let n = 1 + roll(4); n > 0; n--)
            files[roll(files.length)]();
        if (!roll(4)) {
            const s = say(), video = `video${String(i).padStart(6, '0')}`;
            d.sidecars.push(sidecar(s.artist, title, s.duration, {origin: 'lrclib word sync'}, {match: {audio_s: s.duration + roll(17) - 8, youtube: {ids: [video]}}}));
            d.adopted.push({...say(), video});
        }
        known.add(title);
    });
    const made = await listOf(d), {artists: tabsMade} = buildSongIndex(made);
    const of = s => titles.filter(t => normalize(s.title).includes(t));
    const count = t => made.songs.filter(s => of(s)[0] === t).length;
    const wrong = [...known].filter(t => count(t) !== 1);
    check(`home ${home}: every listing is on the list, and once`, !wrong.length && made.songs.length === known.size, wrong.map(t => `${t} x${count(t)}`).join());
    const bare = made.songs.filter(s => s.place === undefined && !s.file && !s.failed && !s.noAudio && !s.why);
    check(`home ${home}: each is in line, prepared, or has its reason`, !bare.length, JSON.stringify(bare));
    check(`home ${home}: the worker's line is those with a place`, made.list.length === made.songs.filter(s => s.place !== undefined).length);
    const drawn = tabsMade.find(t => t.name === 'Artist').albums.flatMap(x => x.songs.map(s => `${s.artist}/${normalize(of(s)[0])}`));
    check(`home ${home}: the page has those rows and no others`, drawn.length === made.songs.length && new Set(drawn).size === drawn.length, `${drawn.length} of ${made.songs.length}`);
}

// A removed artist: a tab for what's prepared, and nothing of theirs marked as coming up, since nothing derives it.
const removed = (await indexOf({listed: [], sidecars: [sidecar('Gone', 'kept', 200, {origin: 'lrclib word sync'})], walks: [{artist: 'Gone', done: true, songs: [listing(40, 'Gone', 'x', 'never prepared', 200)]}]})).artists[0].albums.flatMap(a => a.songs);
check('a removed artist\'s prepared song stays, and nothing is queued', removed.find(s => s.title === 'kept')?.state === 'word' && !!removed.find(s => s.title === 'kept').sidecar && removed.every(s => s.state !== 'queued'));

const namesake = (await indexOf({listed: ['acloudyskye'], walks: [walkOf([l(1, 'x', 'Nothing Of Theirs', 100)])], catalogs: {acloudyskye: merged}})).artists[0];
check('album: a release sharing no song isn\'t theirs', namesake.albums.length === 1 && namesake.albums[0].kind === 'other');
const typed = (await indexOf({listed: ['acloudyskye'], walks: [walkOf([l(1, 'Angles', 'a', 100), l(2, 'Angles (Deluxe)', 'b', 110), l(3, 'angles.', 'c', 120), l(4, 'Lone', 'd', 130)])]})).artists[0];
check('album: without a store, spellings merge', typed.albums[0].name === 'Angles' && typed.albums[0].songs.length === 3);
check('album: without a store, a lone album goes to Other songs', typed.albums.at(-1).kind === 'other' && typed.albums.at(-1).songs[0].albumNote === 'Lone');

const states = {'href - inertia': 'line', 'plain one': 'plain', wordless: 'none', timed: 'word', older: 'prepared', 'no words': 'instrumental', 'href - integer': 'word', 'href - index': 'none', 'href - nothing': 'none', 'href - queued': 'preparing', 'href - broke': 'failed'};
for (const [t, want] of Object.entries(states))
    check(`${t} is ${want}`, song('Disphing', t)?.state === want, song('Disphing', t)?.state);
check('an origin nothing recognizes doesn\'t get guessed', sidecarOrigin({origin: 'something new'}) === 'prepared');

check('detail: nothing when nothing\'s off', songDetail(song('Disphing', 'href - inertia'), _) === '');
check('detail: why it failed', songDetail(song('Disphing', 'href - broke'), _) === 'no matching audio');
check('detail: says nothing the next step already does', songDetail(song('Disphing', 'href - nothing'), _) === '');
check('detail: prepared, and lrclib has nothing', songDetail(song('Disphing', 'wordless'), _) === 'Prepared, with no lyrics' && songChip(song('Disphing', 'wordless'), _).solid);
check('detail: an older sidecar just says less', songDetail(song('Disphing', 'older'), _) === 'No record of where these lyrics came from');
check('a sample search doesn\'t mark the song failed', song('Disphing', 'wordless').state === 'none' && song('Disphing', 'wordless').sampleFailed?.reason === 'blocked');
check('a queued sample search doesn\'t mark it queued', song('Disphing', 'plain one').state === 'plain' && !!song('Disphing', 'plain one').sampleQueued);

const chip = t => songChip(song('Disphing', t), _);
const wants = {'href - integer': ['Word synced on lrclib', false], 'href - inertia': ['✅ Word synced here', false], 'plain one': ['Publish this timing', true], wordless: ['No lyrics found', true],
    older: ['Check this', false], 'no words': ['✅ Instrumental', false], 'href - queued': ['Preparing', false], 'href - broke': ['Failed', false],
    'href - index': ['Plain lyrics on lrclib', true], 'href - nothing': ['No lyrics found', true], crossover: ['Line synced on lrclib', false]};
for (const [t, [word, act]] of Object.entries(wants))
    check(`${t}: "${word}"`, chip(t).word === word && chip(t).act === act, chip(t).word);
check('state: prepared is solid, not prepared is outlined', chip('href - inertia').solid && !chip('href - integer').solid && !chip('crossover').solid);
check('state: hue says what lrclib has, either way', chip('crossover').color === 'line' && chip('href - inertia').color === 'line' && chip('href - integer').color === 'word');
check('state: only preparing spins', chip('href - queued').busy && !chip('href - inertia').busy);
check('state: lrclibup only leads where it can add something', !chip('crossover').act && !chip('href - integer').act && !chip('older').act && chip('href - index').act);
// A song lrclib hasn't been asked about, by what's going on with the search.
const unasked = async data => {
    const a = (await indexOf({listed: ['acloudyskye'], catalogs: {acloudyskye: merged}, ...data})).artists[0], song = a.albums[0].songs[0];
    return {...songChip(song, _), detail: songDetail(song, _), tab: a.busy, waiting: a.waiting.length};
};
const nowS = Date.now() / 1000, searchingAt = updated => ({search: {state: 'searching', artist: 'Someone Else', updated}});
const spins = u => u.word === 'Checking lrclib' && u.busy && u.tab && u.waiting > 0;
check('unasked: spins while a search is on, whoever it\'s at and whether or not this artist was finished before', spins(await unasked(searchingAt(nowS))) && spins(await unasked({...searchingAt(nowS), walks: [{artist: 'acloudyskye', done: true, songs: []}]})));
check('unasked: and while one is starting', spins(await unasked({run: {lyrics: true}})) && spins(await unasked({run: {search: true}})) && spins(await unasked({asked: Date.now()})));
const idle = u => u.word === 'Search stopped' && !u.busy && !u.tab && !!u.detail;
check('unasked: says so when nothing is searching', [await unasked({}), await unasked(searchingAt(nowS - 600)), await unasked({asked: Date.now() - 60_000}), await unasked({run: {search: true, disabled: true}})].every(idle));
check('unasked: or when it\'s the battery', idle(await unasked({...searchingAt(nowS), run: {paused: true}})) && /battery/.test((await unasked({run: {paused: true}})).detail));
const unsearched = await unasked({listed: [], played: {a: {artist: 'acloudyskye', title: 'Dive', length: 200}}, ...searchingAt(nowS)});
check('unasked: an artist nobody searches for', unsearched.word === 'Artist not on your list' && !unsearched.busy && !unsearched.waiting && !!unsearched.detail, JSON.stringify(unsearched));
check('unasked: the most played are searched for too', spins(await unasked({listed: [], searched: ['acloudyskye'], played: {a: {artist: 'acloudyskye', title: 'Dive', length: 200}}, ...searchingAt(nowS)})));
// What it says about its own timing, by which of a song's ten lines prep was unsure of. They're 3 s each, one every 5 s.
const linesAt = (...starts) => starts.map(t => [t, t + 3]);
const tens = [10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const lyricsfileOf = lines => `version: "1.0"\nlines:\n${lines.map(([a, b], i) => `  - text: "${i ? 'la' : '♪'} "\n    start_ms: ${a * 1000}\n    words:\n      - text: "${i ? 'la' : '♪'}"\n        start_ms: ${a * 1000}\n        end_ms: ${b * 1000}\n`).join('')}`;
const timed = (unsure, state = 'line', made = {}, sung = linesAt(...tens)) => {
    const s = {state, sidecar: summarizeSidecar({match: {artist: 'a', title: 't', duration_s: 100}, made_by: {origin: 'lrclib line sync', sung_lines: 10, unsure, ...made}, lyrics: {lyricsfile: lyricsfileOf([[1, 2], ...sung])}}, 'f')};
    return {chip: [songChip(s, _).word, songChip(s, _).color, songDetail(s, _)], strip: songStrip(s)};
};
const same = (name, got, want) => check(`timing: ${name}`, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
const mayBeOff = 'Timing may be off where it\'s yellow', unsaid = {chip: ['Word synced here', 'line', ''], strip: null};
same('every line heard', timed([]), {chip: ['✅ Word synced here', 'line', ''], strip: null});
same('some not: where', timed(linesAt(10, 50)), {chip: ['Word synced here', 'line', mayBeOff], strip: {sung: linesAt(...tens), unsure: linesAt(10, 50), wrong: false}});
same('neighbours are one stretch', timed([[10, 13], [14, 17], [17, 20], [30, 33]], 'line', {}, [[10, 13], [14.5, 17], [19, 20]]).strip, {sung: [[10, 17], [19, 20]], unsure: [[10, 20], [30, 33]], wrong: false});
same('and one line inside another', timed([[10, 20], [12, 14], [21, 23]]).strip.unsure, [[10, 23]]);
same('half of them is still that', timed(linesAt(...tens.slice(5))).chip, ['Word synced here', 'line', mayBeOff]);
same('over half: they may be another song\'s', timed(linesAt(...tens.slice(4))), {chip: ['Check lyrics', 'transcribed', 'Probably the wrong lyrics'], strip: {sung: linesAt(...tens), unsure: linesAt(...tens.slice(4)), wrong: true}});
same('a file from before that: no claim', timed(undefined, 'line', {lyric_words: 100, matched: 20}), unsaid);
same('lrclib\'s own word timing isn\'t judged', timed(undefined, 'word'), {chip: ['✅ Word synced', 'word', ''], strip: null});
same('from plain lyrics: still worth publishing', timed(linesAt(10), 'plain').chip, ['Publish this timing', 'plain', mayBeOff]);
same('unless they\'re the wrong ones', timed(linesAt(...tens.slice(4)), 'plain').chip, ['Check lyrics', 'transcribed', 'Probably the wrong lyrics']);
same('nothing while it\'s being done again', timed(linesAt(10), 'preparing').strip, null);
const links = Object.fromEntries(songLinks(song('Disphing', 'href - inertia'), _).map(l => [l.id, l]));
check('its lrclib record', links.lrclib.uri === 'https://lrclib.net/api/get/7' && links.lrclib.label === 'lrclib record');
check('the upload it came from', links.youtube.uri === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' && links.music.uri === 'https://music.youtube.com/watch?v=dQw4w9WgXcQ');
check('lrclibup gets the video', links.lrclibup.uri.includes('videoId=dQw4w9WgXcQ') && links.lrclibup.uri.includes('duration=217') && links.lrclibup.uri.includes('album=href'));
const bare = Object.fromEntries(songLinks(song('Disphing', 'wordless'), _).map(l => [l.id, l]));
check('no record: no lrclib button', !bare.lrclib);
check('no video: a search', bare.youtube.label === 'Search YouTube' && bare.music.uri.startsWith('https://music.youtube.com/search?q='));
const played = Object.fromEntries(songLinks(song('Mira Ost', 'Harbour'), _).map(l => [l.id, l]));
check('a played song keeps the video it played from', played.youtube.uri.endsWith('v=hhhhhhhhhhh'));

// What lrclibup's page does with its parameters, copied from it.
const pageReads = (uri, key) => {
    const v = new URLSearchParams(uri.split('?')[1]).get(key);
    return decodeURIComponent(v);
};
if (typeof URLSearchParams === 'undefined')
    globalThis.URLSearchParams = class {
        constructor(q) {
            this.q = q;
        }

        get(k) {
            const hit = this.q.split('&').map(p => p.split('=')).find(p => p[0] === k);
            return hit ? decodeURIComponent(hit[1].replace(/\+/g, ' ')) : null;
        }
    };
const hard = lrclibupUrl({title: '100% & "more" + ñ / ?', artist: 'A&B', album: '', duration: 201.6, videoId: 'x-y_z'});
check('a % survives lrclibup reading its own parameters', pageReads(hard, 'title') === '100% & "more" + ñ / ?', pageReads(hard, 'title'));
check('the artist too', pageReads(hard, 'artist') === 'A&B');
check('no empty parameters', !hard.includes('album='));
check('a whole number of seconds', pageReads(hard, 'duration') === '202');

const hits = sortedHits(song('Disphing', 'href - inertia').sidecar.samples);
check('strong before weak', hits[0].verdict === 'STRONG' && hits[1].verdict === 'WEAK');
check('a weak match reads as weak', verdictWord('WEAK', _) === 'Weak match');
const ev = hitEvidence(hits[0], _);
check('evidence says where and how', ['0:15–0:44', '4 semitones up', '3% shorter', 'another take', 'score 7.0'].every(x => ev.includes(x)), ev);
check('clock', clock(217.4) === '3:37');
check('a song never searched has none, rather than none found', sortedHits(null).length === 0 && song('Disphing', 'plain one').sidecar.samples === null);

check('verdict lines', verdict(4) === 'STRONG' && verdict(3.99) === 'POSSIBLE' && verdict(2) === 'POSSIBLE' && verdict(1.99) === 'WEAK');
const row = (name, score) => ({fid: name, score, stretch: 1, transpose: 0, segments: [{q0: 0, q1: 10, r0: 0, r1: 10, ev: 1, n: 3}]});
const report = buildReport([row('a', 5), row('b', 2.5), row('c', 1), row('d', 0.5), row('e', 0.4), row('f', 0.3), row('g', 0.2), row('h', 0.1)], f => ({name: `${f}_unique_${f}.wav`, packId: f, pack: 'P', provider: 'V', url: `https://splice.com/sounds/sample/${f}`, packUrl: `https://splice.com/sounds/packs/v/${f}/samples`}));
const kept = keptHits(report);
check('keeps every sure match and only a few weak ones', kept.filter(h => h.verdict !== 'WEAK').length === 2 && kept.filter(h => h.verdict === 'WEAK').length === 5);
check('what\'s kept has what the links need', kept[0].url.endsWith('/a') && kept[0].pack_url.endsWith('/a/samples') && kept[0].segments[0][1] === 10);

// The index's own layout: sample URLs come from it, and a pack's address is the one Splice actually serves.
const packs = {catalog: 3, packs: [{name: 'THE CLOUT KIT 3', slug: 'the-clout-kit-3', base: 'origin-sound', provider: 'Origin Sound', folders: [{path: 'a', files: [['one.wav', 140, 'c#m'], ['two.wav', 0, '']]}]}]};
const samples = loadMeta(packs, new Uint8Array(64).fill(0xab));
const info = sampleInfo({samples}, 1);
check('sample link', info.url === `https://splice.com/sounds/sample/${'ab'.repeat(32)}`);
check('pack link', info.packUrl === 'https://splice.com/sounds/packs/origin-sound/the-clout-kit-3/samples', info.packUrl);
const lengths = lengthsToOffsets(new Uint8Array([3, 200, 1]), 2);
check('varint lengths', lengths[1] === 3 && lengths[2] === 203);
// The extension only reads an index, so the encoder lives here, with its only user in this tree.
const RATE_F = 4, RATE_S = 7, TOP = 2 ** 24;
class Encoder {
  constructor(cap) { this.low = 0; this.range = 0xFFFFFFFF; this.cache = 0; this.pend = 1; this.buf = new Uint8Array(cap); this.n = 0; }
  bit(m, c, b) {
    const f = m.f[c], s = m.s[c], p = (f + s) >>> 1;
    let bound = Math.floor(this.range / 65536) * Math.min(65535 - 32, Math.max(32, p));
    if (b === 0) { this.range = bound; m.f[c] = f + ((65535 - f) >> RATE_F); m.s[c] = s + ((65535 - s) >> RATE_S); }
    else { this.low += bound; this.range -= bound; m.f[c] = f - (f >> RATE_F); m.s[c] = s - (s >> RATE_S); }
    while (this.range < TOP) { this.range = this.range * 256; this.shift(); }
  }
  shift() {
    if (this.low < 0xFF000000 || this.low >= 2 ** 32) {
      const carry = this.low >= 2 ** 32 ? 1 : 0;
      let c = this.cache;
      do { this.put((c + carry) & 255); c = 255; } while (--this.pend);
      this.cache = Math.floor(this.low / 2 ** 24) & 255;
    }
    this.pend++;
    this.low = (this.low % 2 ** 24) * 256;
  }
  put(x) { if (this.n === this.buf.length) { const b = new Uint8Array(this.n * 2); b.set(this.buf); this.buf = b; } this.buf[this.n++] = x; }
  finish() { for (let i = 0; i < 5; i++) this.shift(); return this.buf.subarray(0, this.n); }
}

function encodeBlock(codes, offsets, bases, f0, f1) {
  const e = new Encoder(1 << 20);
  codeBlock((m, c, b) => { e.bit(m, c, b); return b; }, codes, offsets, f0, f1, bases, true);
  return e.finish().slice();
}

const codes = new Uint8Array([0, 5, 5, 6, 0, 0, 9, 9, 9, 8]), off = new Uint32Array([0, 4, 10]), bases = new Uint8Array([60, 62]);
const out = new Uint8Array(codes.length);
decodeBlock(encodeBlock(codes, off, bases, 0, 2), out, off, bases, 0, 2);
check('contours decode to what went in', out.every((v, i) => v === codes[i]));

const lf = 'version: "1.0"\nmetadata:\n  title: x\n  artist: x\nlines:\n  - text: "hello there"\n    start_ms: 61500\n    end_ms: 63000\n    words:\n      - text: "hello "\n        start_ms: 61500\n';
check('LRC for lrclibup, lines only', sidecarLrc({match: {duration_s: 200}, lyrics: {lyricsfile: lf}}) === '[01:01.50] hello there\n', sidecarLrc({match: {duration_s: 200}, lyrics: {lyricsfile: lf}}));
check('no timed lines: no LRC', sidecarLrc({match: {}, lyrics: {instrumental: true}}) === '');
check('a sidecar with no name is skipped', summarizeSidecar({version: 1, match: {}}, 'x.json') === null);
print(bad ? `${bad} FAILED, ${good} passed` : `song index tests passed: ${good}`);
imports.system.exit(bad ? 1 : 0);
