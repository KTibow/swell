// gjs -m tests/answers.test.js: one answer per song to "does lrclib have this", given alike by the card, the Songs page and what to prepare next, and put
// right when it turns out wrong. Against a stand-in client, in throwaway XDG dirs.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

if (!GLib.getenv('SWELL_TEST_TMP')) {
    const dir = GLib.dir_make_tmp('swell-answers-XXXXXX');
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    GLib.spawn_command_line_sync(`glib-compile-schemas --targetdir=${dir} ${GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]))}/src/schemas`);
    // Settings of its own, which the helper reads too.
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['XDG_CACHE_HOME', `${dir}/cache`], ['XDG_DATA_HOME', `${dir}/data`], ['XDG_CONFIG_HOME', `${dir}/config`], ['HOME', `${dir}/home`],
        ['GSETTINGS_SCHEMA_DIR', dir], ['GSETTINGS_BACKEND', 'keyfile']])
        launcher.setenv(k, v, true);
    const child = launcher.spawnv(['gjs', '-m', GLib.filename_from_uri(import.meta.url)[0]]);
    child.wait(null);
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(child.get_if_exited() ? child.get_exit_status() : 1);
}

const {cacheDir, dataDir, readJson, sha256, writeJson} = await import('../src/core/io.js');
const {LyricsService} = await import('../src/core/lyrics.js');
const {LyricsStore} = await import('../src/core/lyricsStore.js');
const {Prefetcher} = await import('../src/core/prefetch.js');
const {allSongs, settingsFromDisk} = await import('../src/core/prepWork.js');
const {SongIndexData} = await import('../src/core/songIndexData.js');
const {buildSongIndex, songChip, songDetail} = await import('../src/lib/songIndex.js');
const {credits, normalize, songAliases, songTitle} = await import('../src/lib/matching.js');

let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    ok ? passed++ : failed++;
};
const DAY = 24 * 3600 * 1000;
const rec = (id, artistName, trackName, albumName, duration = 200, over = {}) => ({
    id, artistName, trackName, albumName, duration, instrumental: false, hasWordSync: false, plainLyrics: `words of ${trackName} ${id}`, syncedLyrics: `[00:01.00] words of ${trackName} ${id}`, ...over,
});
const words = s => normalize(s).split(' ').filter(Boolean);

// Answers as lrclib does: every word of q somewhere in the record, 20 at most, and no saying there were more.
class FakeLrclib {
    constructor(records) {
        this.records = records;
        this.calls = [];
    }

    async search(params) {
        this.calls.push(params);
        const has = (text, want) => words(want).every(w => words(text).includes(w));
        const found = this.records.filter(r => (params.q ? has(`${r.artistName} ${r.trackName} ${r.albumName}`, params.q)
            : has(r.trackName, params.track_name) && has(r.artistName, params.artist_name ?? '')));
        return {kind: 'ok', json: found.slice(0, 20)};
    }

    async get(params) {
        this.calls.push({get: true, ...params});
        const r = this.records.find(x => normalize(x.trackName) === normalize(params.track_name) && normalize(x.artistName) === normalize(params.artist_name) &&
            Math.abs(x.duration - params.duration) <= 2 && (!params.album_name || normalize(x.albumName) === normalize(params.album_name)));
        return r ? {kind: 'ok', json: r} : {kind: 'notfound'};
    }

    asked(title) {
        return this.calls.filter(c => c.track_name === title).length;
    }
}

const store = new LyricsStore();
const settings = settingsFromDisk('/nowhere');
settings.set_boolean('prepare-artists-on', false);
const listArtists = (...names) => {
    settings.set_strv('artists', names);
    Gio.Settings.sync();
};
const walk = (lrclib, ...names) => new Prefetcher(lrclib, store, {spacingMs: 0}).walk(names);
const catalog = (artist, releases) => writeJson(cacheDir('albums', `${sha256(normalize(artist))}.json`),
    {at: Date.now(), artist, releases: releases.map(([title, ...tracks]) => ({title, type: tracks.length > 1 ? 'album' : 'single', tracks: tracks.map(t => ({title: t, duration: 200}))}))});
const walkPath = artist => cacheDir('artists', `${sha256(normalize(artist))}.json`);
const notePath = (artist, title) => {
    const {canon, version} = songTitle(title, artist);
    return cacheDir('idx', sha256(`${credits(artist)[0]}\n${canon}\n${version}`), 'asked.json');
};
const age = async (artist, title, ms) => {
    const path = notePath(artist, title);
    await writeJson(path, {...await readJson(path), at: Date.now() - ms});
};
const listen = (title, artist, lengthSec = 200) => ({artist, title, album: '', lengthSec});

// What the open page shows, through the same reader and the same helper process.
const page = new SongIndexData(settings);
async function row(artist, title) {
    const {artists} = buildSongIndex(await page.load());
    const songs = artists.find(a => a.name === artist)?.albums.flatMap(a => a.songs) ?? [];
    const song = songs.find(s => s.title === title);
    return song ? {chip: songChip(song, s => s).word, detail: songDetail(song, s => s), song} : null;
}
const chip = async (artist, title) => (await row(artist, title))?.chip;

// The bug this is all for. The artist's own name finds 20 remixes and nothing else, and lrclib files the song under an album the catalog doesn't have.
async function tanger() {
    listArtists('Tanger');
    await catalog('Tanger', [['Prefer not to say', 'head empty', 'never uploaded', 'dizzy']]);
    const remixes = Array.from({length: 20}, (x, i) => rec(100 + i, 'Tanger', `Loop (Remix ${i})`, 'Remixes'));
    const lrclib = new FakeLrclib([...remixes, rec(1, 'Tanger', 'head empty', 'head empty'), rec(2, 'Tanger', 'dizzy', 'Prefer not to say')]);
    check('before anything is asked: no search is on, and not "no lyrics"', await chip('Tanger', 'head empty') === 'Search stopped');
    const {artists: [tab]} = buildSongIndex(await page.load());
    check('and all of it is waiting for one', tab.waiting.length === 3 && !tab.busy, tab.waiting.join());
    const {pending} = await walk(lrclib, 'Tanger');
    check('the search finishes', pending.length === 0);
    check('a song no album search turned up is found by its own name', await chip('Tanger', 'head empty') === 'Line synced on lrclib', await chip('Tanger', 'head empty'));
    check('one the album search did wasn\'t asked about again', lrclib.asked('dizzy') === 0 && await chip('Tanger', 'dizzy') === 'Line synced on lrclib');
    check('"No lyrics found" is for the one that was asked about', await chip('Tanger', 'never uploaded') === 'No lyrics found' && lrclib.asked('never uploaded') === 1);
    const before = lrclib.calls.length;
    await walk(lrclib, 'Tanger');
    check('searching again asks nothing', lrclib.calls.length === before, String(lrclib.calls.length - before));

    const {list} = await allSongs({artists: ['Tanger'], store});
    const card = await new LyricsService(lrclib, store).lookupRecord(listen('head empty', 'Tanger'), null);
    check('the card has the same record, without asking', card.id === 1 && lrclib.calls.length === before);
    check('and it\'s up next', list.some(s => s.title === 'head empty'));
}

// Someone plays a song that was said to have no lyrics, and by now it has.
async function provenWrong() {
    listArtists('Band');
    await catalog('Band', [['Album', 'Wrong', 'Beside', 'Also Beside'], ['Elsewhere', 'Far', 'Off']]);
    const lrclib = new FakeLrclib([]);
    await walk(lrclib, 'Band');
    check('asked and not there: says so', (await Promise.all(['Wrong', 'Beside', 'Far'].map(t => chip('Band', t)))).every(c => c === 'No lyrics found'));
    const told = [];
    const card = new LyricsService(lrclib, store, artist => told.push(artist));
    let before = lrclib.calls.length;
    check('the card takes that answer too', await card.lookupRecord(listen('Wrong', 'Band'), null) === null && lrclib.calls.length === before);

    lrclib.records.push(rec(10, 'Band', 'Wrong', 'Album'), rec(11, 'Band', 'Beside', 'Album'));
    // The neighbours were asked an hour ago, along with it.
    await age('Band', 'Beside', 3600_000);
    await age('Band', 'Also Beside', 3600_000);
    await age('Band', 'Wrong', 4 * DAY);
    check('the card finds it', (await card.lookupRecord(listen('Wrong', 'Band'), null))?.id === 10);
    check('an open page shows it', await chip('Band', 'Wrong') === 'Line synced on lrclib', await chip('Band', 'Wrong'));
    check('someone\'s told, so its album gets asked about again', told.join() === 'Band');
    check('the rest of the album is in doubt, however lately it was asked about', await chip('Band', 'Beside') === 'Search stopped' && await chip('Band', 'Also Beside') === 'Search stopped');
    check('another album isn\'t', await chip('Band', 'Far') === 'No lyrics found');

    before = lrclib.calls.length;
    await walk(lrclib, 'Band');
    check('asking again takes one request a song in doubt', lrclib.calls.length - before === 2, String(lrclib.calls.length - before));
    check('and settles both', await chip('Band', 'Beside') === 'Line synced on lrclib' && await chip('Band', 'Also Beside') === 'No lyrics found');
    before = lrclib.calls.length;
    await walk(lrclib, 'Band');
    check('it doesn\'t go round again', lrclib.calls.length === before, String(lrclib.calls.length - before));
    await card.lookupRecord(listen('Wrong', 'Band'), null);
    check('playing it again says nothing new', told.length === 1);
}

// The album search finds a song that was a miss: the same contradiction, found by the walk itself.
async function walkFindsIt() {
    listArtists('Late');
    await catalog('Late', [['LP', 'One', 'Two', 'Three']]);
    const lrclib = new FakeLrclib([]);
    await walk(lrclib, 'Late');
    lrclib.records.push(rec(20, 'Late', 'One', 'LP'));
    const st = await readJson(walkPath('Late'));
    await writeJson(walkPath('Late'), {...st, walkedAt: Date.now() - 9 * DAY});
    for (const t of ['One', 'Two', 'Three'])
        await age('Late', t, 9 * DAY);
    const before = lrclib.calls.length;
    await walk(lrclib, 'Late');
    check('found by a later walk: its album is asked about again, each song once', lrclib.asked('One') === 1 && lrclib.asked('Two') === 2 && lrclib.asked('Three') === 2, JSON.stringify(lrclib.calls.slice(before)));
    check('and the answers hold', await chip('Late', 'One') === 'Line synced on lrclib' && await chip('Late', 'Two') === 'No lyrics found');
    const settled = lrclib.calls.length;
    await walk(lrclib, 'Late');
    check('for good', lrclib.calls.length === settled);
}

// 20 answers and none of them it: there could be more, and lrclib can't be made to list them.
async function crowdedOut() {
    listArtists('Crowd');
    await catalog('Crowd', [['Hit', 'Hit'], ['Known', 'Known']]);
    const lrclib = new FakeLrclib(Array.from({length: 25}, (x, i) => rec(200 + i, 'Crowd', `Hit (Remix ${i})`, 'Hits')));
    lrclib.records.unshift(rec(199, 'Crowd', 'Known', 'Known'));
    await walk(lrclib, 'Crowd');
    check('a full page without it: asked, and nothing found', await chip('Crowd', 'Hit') === 'No lyrics found', await chip('Crowd', 'Hit'));
    check('nothing is left waiting after a search', !buildSongIndex(await page.load()).artists.some(a => a.waiting.length));
    check('it was asked for by length too', lrclib.calls.some(c => c.get && c.track_name === 'Hit'));
    const before = lrclib.calls.length;
    await walk(lrclib, 'Crowd');
    check('and isn\'t asked about on every search', lrclib.calls.length === before);
    lrclib.records.push(rec(230, 'Crowd', 'Hit', 'Hits'));
    await age('Crowd', 'Hit', 60 * DAY);
    await walk(lrclib, 'Crowd');
    check('later, the length finds it past the crowd', await chip('Crowd', 'Hit') === 'Line synced on lrclib');
}

// lrclib has the song, at another length than the catalog's.
async function otherLength() {
    listArtists('Edits');
    await catalog('Edits', [['Single', 'Long One']]);
    const lrclib = new FakeLrclib([rec(300, 'Edits', 'Long One', 'Single', 320), rec(301, 'Edits', 'Long One', 'Single', 260, {plainLyrics: 'words of Long One 300', syncedLyrics: '[00:01.00] words of Long One 300'})]);
    await walk(lrclib, 'Edits');
    check('at another length: lrclib does have it', await chip('Edits', 'Long One') !== 'No lyrics found', await chip('Edits', 'Long One'));
    const service = new LyricsService(lrclib, store), before = lrclib.calls.length;
    check('but it isn\'t shown over this length', await service.lookupRecord(listen('Long One', 'Edits'), null) === null && lrclib.calls.length === before);
    const at = async s => (await service.lookupRecord(listen('Long One', 'Edits', s), null))?.id;
    check('the same words at two lengths: each finds its own', await at(320) === 300 && await at(260) === 301, `${await at(320)} ${await at(260)}`);
}

// Files as the version before this left them.
async function oldFiles() {
    listArtists('Older');
    await catalog('Older', [['Old LP', 'Saved', 'Missed', 'Prepared', 'Rough']]);
    const saved = rec(400, 'Older', 'Saved', 'Old LP');
    const {blob} = await store.putRecord(saved);
    for (const key of songAliases('Older', 'Saved'))
        await writeJson(cacheDir('idx', sha256(key), '400.json'), {id: 400, duration: 200, blob, word: false, synced: true, plain: true, instrumental: false});
    const resolved = title => cacheDir('resolved-2', `${sha256([normalize('Older'), normalize(title), 100].join('\n'))}.json`);
    await writeJson(resolved('Missed'), {none: true, until: Date.now() + 2 * DAY});
    await writeJson(cacheDir('rechecked.json'), {'prepared.json': Date.now()});
    await writeJson(walkPath('Older'), {artist: 'Older', queue: [], albums: ['old lp'], asked: 2, done: true, walkedAt: Date.now() - DAY, songs: [
        {id: 400, blob, artist: 'Older', album: 'Old LP', title: 'Saved', duration: 200, instrumental: false, word: false, synced: true, plain: true},
        {id: 401, blob, artist: 'Older', album: 'Loose', title: 'Uncatalogued', duration: 180, instrumental: false, word: false, synced: true, plain: true},
    ]});
    const {linkSidecar} = await import('../src/core/sidecar.js');
    const sidecar = async (file, title, origin) => {
        await writeJson(dataDir('tracks', file), {version: 1, match: {artist: 'Older', title, duration_s: 200, audio_s: 200}, lyrics: {lrc: '[00:01.00] hi'}, made_by: {origin}});
        await linkSidecar(dataDir('tracks', file));
    };
    await sidecar('prepared.json', 'Prepared', 'lrclib line sync + forced alignment');
    await sidecar('rough.json', 'Rough', 'transcribed: no lyrics on lrclib');

    check('old files: an index entry with no names still answers', (await store.find(listen('Saved', 'Older')))?.id === 400 && await chip('Older', 'Saved') === 'Line synced on lrclib');
    check('old files: "not found" isn\'t kept as a fact', await chip('Older', 'Missed') === 'Search stopped', await chip('Older', 'Missed'));
    check('old files: a finished walk\'s songs are all there', await chip('Older', 'Uncatalogued') === 'Line synced on lrclib');
    check('old files: a prepared song stays prepared', await chip('Older', 'Prepared') === 'Word synced here');
    const {list} = await allSongs({artists: ['Older'], store});
    check('old files: and isn\'t prepared again', list.map(s => s.title).sort().join() === 'Missed,Saved,Uncatalogued', list.map(s => s.title).join());

    const lrclib = new FakeLrclib([saved, rec(402, 'Older', 'Missed', 'Other LP')]);
    const card = new LyricsService(lrclib, store);
    check('old files: the card asks past an old miss', (await card.lookupRecord(listen('Missed', 'Older'), null))?.id === 402);
    check('and the page has it', await chip('Older', 'Missed') === 'Line synced on lrclib');
    const calls = lrclib.calls.length;
    await walk(lrclib, 'Older');
    check('old files: a finished walk asks nothing more than it needs, which is what editions there are', lrclib.calls.slice(calls).map(c => c.q).join() === 'Older anniversary,Older bonus,Older edition', JSON.stringify(lrclib.calls.slice(calls)));

    const before = await row('Older', 'Rough');
    check('an old transcript, with nothing on lrclib: it has no lyrics', before.chip === 'No lyrics found' && before.detail === 'Prepared, with no lyrics', `${before.chip}, ${before.detail}`);
    check('and none are shown', await new LyricsService(lrclib, store)._run(listen('Rough', 'Older'), null).then(r => !r.model.lines.length && r.sidecar?.path.endsWith('rough.json')));
    lrclib.records.push(rec(403, 'Older', 'Rough', 'Old LP'));
    await new Prefetcher(lrclib, store, {spacingMs: 0}).ask({artist: 'Older', title: 'Rough', duration: 200});
    const rough = await row('Older', 'Rough');
    check('once lrclib has it, that\'s what it says', rough.chip === 'Line synced on lrclib', `${rough.chip}, ${rough.detail}`);
    check('and what it shows', (await new LyricsService(lrclib, store)._run(listen('Rough', 'Older'), null)).model.source !== 'sidecar');
    listArtists('Half');
    const half = new FakeLrclib([rec(410, 'Half', 'Second', 'LP Two')]);
    await writeJson(walkPath('Half'), {artist: 'Half', queue: ['Half LP Two'], albums: ['lp two'], asked: 1, done: false, songs: []});
    await walk(half, 'Half');
    check('old files: a walk stopped partway carries on', half.calls.at(-1).q === 'Half LP Two' && await chip('Half', 'Second') === 'Line synced on lrclib', JSON.stringify(half.calls));
}

// A bonus track no store lists, by an artist with over fifty songs that they do. Searching for the album finds 20 listings of the
// others, the tour's remake of it is shorter than its own words, and its real length is one of five.
async function bonusTrack() {
    listArtists('Bonus');
    const own = Array.from({length: 55}, (x, i) => `Released ${i}`);
    await catalog('Bonus', [['LP', ...own]]);
    const late = '[00:01.00] a\n[03:43.00] b';
    const real = (id, title, album, duration) => rec(id, 'Bonus', title, album, duration, {syncedLyrics: `${late} ${id}`});
    const only = [real(803, 'Extra', 'LP (Anniversary Edition)', 222), real(806, 'Extra (feat. Guest)', 'LP Anniversary Edition', 229), rec(807, 'Bonus', 'Made Up', 'LP Anniversary Edition'), real(804, 'Extra', 'Tour: Audio Remake', 210)];
    const others = [real(805, 'Extra', 'x', 229), real(808, 'Extra', 'y', 229.3), real(809, 'Extra', 'z', 227), real(810, 'Extra', 'w', 235)];
    const lrclib = new FakeLrclib([...own.map((t, i) => rec(700 + i, 'Bonus', t, 'LP')), ...only, ...others]);
    // Not crowded out here, but by name only once the walk knows there's something by it.
    const search = lrclib.search.bind(lrclib);
    lrclib.search = async params => {
        const found = await search(params);
        return params.q ? {...found, json: found.json.filter(r => !others.some(o => o.id === r.id))} : found;
    };
    await walk(lrclib, 'Bonus');
    const {songs} = await allSongs({artists: ['Bonus'], listed: ['Bonus'], store});
    const named = title => songs.filter(s => s.title.startsWith(title) && !s.why && !s.unconfirmed).map(s => Math.round(s.duration)).join();
    check('bonus track: comes past the limit, once, at the length most agree on', named('Extra') === '229', JSON.stringify(songs.filter(s => /Extra/.test(s.title)).map(s => [s.title, s.duration, s.why, s.unconfirmed])));
    check('bonus track: one listing isn\'t enough', named('Made Up') === '' && (await row('Bonus', 'Made Up')).song.why === null && songs.find(s => s.title === 'Made Up').why === 'over');
    check('bonus track: each asked about once', lrclib.asked('Extra') === 1 && lrclib.asked('Made Up') === 1);
    const before = lrclib.calls.length;
    await walk(lrclib, 'Bonus');
    check('bonus track: and not again', lrclib.calls.length === before, JSON.stringify(lrclib.calls.slice(before)));
}

// "Not on YouTube" was about one video, or none. A play from another one says otherwise.
async function audioTurnsUp() {
    const song = {artist: 'Quiet', title: 'Nowhere', duration: 200};
    const held = over => writeJson(dataDir('failed.json'), [{...song, no_audio: true, recheck_at: Date.now() / 1000 + 1e6, ...over}]);
    const listed = async extra => {
        await writeJson(dataDir('requests.json'), [{...song, ...extra}]);
        return (await allSongs({artists: [], store})).list.length;
    };
    await held({});
    check('no audio: rests until its recheck', await listed({}) === 0);
    check('no audio: a video it was played from settles that', await listed({video: 'aaaaaaaaaaa'}) === 1);
    await held({video: 'aaaaaaaaaaa'});
    check('no audio: not the one that was tried', await listed({video: 'aaaaaaaaaaa'}) === 0);
    check('no audio: another one, again', await listed({video: 'bbbbbbbbbbb'}) === 1);
    // Set aside over a length only lrclib claimed, which never gets looked at again, until a release turns out to have it at that length.
    await writeJson(dataDir('requests.json'), []);
    await writeJson(dataDir('failed.json'), [{...song, no_audio: true}]);
    const derived = async () => (await allSongs({artists: ['Quiet'], store})).list.some(x => x.title === 'Nowhere');
    await catalog('Quiet', [['LP', 'Nowhere']]);
    check('set aside: a release\'s own track gets tried', await derived());
}

// The same song on several releases, all as good as each other. Which one it is can't come down to how a folder happens to be read.
async function tiesAgree() {
    for (const id of [9003, 9001, 9002])
        await store.putRecord(rec(id, 'Even', 'Steven', `Edition ${id}`));
    await writeJson(dataDir('played-songs.json'), {x: {artist: 'Even', title: 'Steven', length: 200}});
    const track = {artist: 'Even', title: 'Steven', album: '', lengthSec: 200};
    const row = (await page.load()).songs.find(a => a.artist === 'Even');
    check('ties: the card and the page name the same record', (await store.find(track)).id === 9001 && row?.listing?.id === 9001, `${row?.listing?.id}`);
}

try {
    await tanger();
    await provenWrong();
    await walkFindsIt();
    await crowdedOut();
    await otherLength();
    await oldFiles();
    await bonusTrack();
    await audioTurnsUp();
    await tiesAgree();
} catch (e) {
    check(`threw: ${e.message}`, false, e.stack);
}
print(`${passed} passed, ${failed} failed`);
imports.system.exit(failed ? 1 : 0);
