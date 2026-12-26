// Prepared songs, found under any credit, whatever key they were stored under.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

if (!GLib.getenv('SWELL_TEST_TMP')) {
    const dir = GLib.dir_make_tmp('swell-alias-XXXXXX');
    const l = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['XDG_DATA_HOME', dir], ['XDG_CACHE_HOME', dir]])
        l.setenv(k, v, true);
    const child = l.spawnv(['gjs', '-m', GLib.filename_from_uri(import.meta.url)[0]]);
    child.wait(null);
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(child.get_exit_status());
}
const tmp = GLib.getenv('SWELL_TEST_TMP');
const {NAME} = await import('../src/constants.js');
const {cacheDir, sha256, writeJson} = await import('../src/core/io.js');
const {songAliases, videoKey} = await import('../src/lib/matching.js');
const {linkSidecar, loadSidecar, sidecarPath} = await import('../src/core/sidecar.js');
const {LyricsStore} = await import('../src/core/lyricsStore.js');
const {LyricsService} = await import('../src/core/lyrics.js');
let bad = 0, good = 0;
const check = (name, ok, d = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${d ? `  (${d})` : ''}`);
    ok ? good++ : bad++;
};
const dir = `${tmp}/${NAME}/tracks`;
GLib.mkdir_with_parents(dir, 0o755);
const doc = (artist, title, d) => JSON.stringify({version: 1, match: {artist, title, duration_s: d}, lyrics: {lrc: '[00:01.00] hello'}});
// Which file a track finds, through what plays it. Loading also remembers
// a tail match's spelling, so a later ask for that spelling comes in by alias.
const put = (path, json) => GLib.file_set_contents(path, json);
const found = async (artist, title, lengthSec, url = '') => (await loadSidecar({artist, title, lengthSec, url}, null))?.path ?? null;

// A file named for the whole credit, with the player asking for less.
const owned = sidecarPath('Tanger, Disphing', 'BAD NUMBER! (feat. Disphing)');
put(owned, doc('Tanger, Disphing', 'BAD NUMBER! (feat. Disphing)', 180));
put(`${dir}/first-artist-key.json`, doc('Madeon; Porter Robinson', 'Shelter', 220));
GLib.file_set_contents(`${dir}/notes.json`, '{not json');
check('before indexing, only the exact listing finds it', await found('Tanger', 'BAD NUMBER!', 180) === null);
await linkSidecar(owned);
await linkSidecar(`${dir}/first-artist-key.json`);
check('a player\'s Tanger finds it', await found('Tanger', 'BAD NUMBER!', 180) === owned);
check('a player\'s Disphing finds it', await found('Disphing', 'BAD NUMBER!', 180) === owned);
check('Tanger,Disphing finds it', await found('Tanger,Disphing', 'BAD NUMBER!', 180) === owned);
check('files aren\'t moved', GLib.file_test(owned, GLib.FileTest.EXISTS));
check('whatever the file is called', await found('Porter Robinson', 'Shelter', 221) === `${dir}/first-artist-key.json`);
check('a length that doesn\'t fit isn\'t it', await found('Tanger', 'BAD NUMBER!', 240) === null);
check('another artist isn\'t it', await found('Tangerine Dream', 'BAD NUMBER!', 180) === null);
check('a remix isn\'t it', await found('Tanger', 'BAD NUMBER! (Remix)', 180) === null);
const loaded = await loadSidecar({artist: 'Tanger', title: 'BAD NUMBER!', lengthSec: 180}, null);
check('it loads with its lyrics', loaded?.lines?.length === 1);
check('a broken file is left alone', GLib.file_test(`${dir}/notes.json`, GLib.FileTest.EXISTS));

// Two cuts of one song, each with its own file.
const a = `${dir}/cut-a.json`, b = `${dir}/cut-b.json`;
put(a, doc('X', 'Same', 100));
put(b, doc('X', 'Same', 200));
await linkSidecar(a);
await linkSidecar(b);
check('two lengths, two files', await found('X', 'Same', 100) === a && await found('X', 'Same', 200) === b);

// Lyrics saved under one credit serve the other, and an older cache gets indexed.
const store = new LyricsStore();
const rec = {id: 1, trackName: 'BAD NUMBER! (feat. Disphing)', artistName: 'Tanger, Disphing', albumName: 'A', duration: 180, plainLyrics: 'words', syncedLyrics: '[00:01.00] words'};
await store.putRecord(rec);
const service = new LyricsService({get: () => check('no network', false), search: () => check('no network', false)}, store);
check('lyrics: found under Tanger', (await service.lookupRecord({artist: 'Tanger', title: 'BAD NUMBER!', album: '', lengthSec: 180}, null))?.id === 1);
check('lyrics: found under Disphing', (await service.lookupRecord({artist: 'Disphing', title: 'BAD NUMBER!', album: '', lengthSec: 181}, null))?.id === 1);

// Another artist's song of that name isn't it, however close the length. This was SVRGE's SEASONS getting The Veer Union's lyrics.
const stranger = {id: 3, trackName: 'Seasons', artistName: 'The Veer Union', albumName: 'Against the Grain', duration: 242, plainLyrics: 'not theirs', syncedLyrics: null};
const lrclibHas = (...json) => new LyricsService({get: async () => ({kind: 'notfound'}), search: async p => ({kind: 'ok', json: p.artist_name ? [] : json})}, new LyricsStore());
check('a stranger\'s song of the same name and length isn\'t it', await lrclibHas(stranger).lookupRecord({artist: 'SVRGE', title: 'SEASONS', album: '', lengthSec: 240}, null) === null);
// Swell used to take those for a player's songs, and kept them marked.
const guessed = {id: 3, artist: 'The Veer Union', title: 'Seasons', duration: 242, blob: (await new LyricsStore().putRecord(stranger)).blob, plain: true, guess: true};
for (const key of songAliases('SVRGE', 'Guessed'))
    await writeJson(cacheDir('idx', sha256(key), '3.json'), guessed);
const [held] = await new LyricsStore().answers([{artist: 'SVRGE', title: 'Guessed', duration: 240}]);
check('one kept from when it was isn\'t either', held.record === null);
// An upload under a channel's name, with the artist in the title.
const upload = {id: 4, trackName: 'LIZOT - On The Move (feat. PRISKA)', artistName: 'Diversity', albumName: 'Diversity Videos', duration: 139, plainLyrics: 'on the move', syncedLyrics: null};
const lizot = {artist: 'LIZOT', title: 'On The Move', album: '', lengthSec: 139};
check('an upload with the artist in its title is found', (await lrclibHas(upload).lookupRecord(lizot, null))?.id === 4);
check('and the next time it\'s saved', (await new LyricsStore().find(lizot))?.id === 4);

// The real failure: a player's name for a song prepared under its lrclib listing.
const words = Array.from({length: 60}, (_, i) => `word${i}`);
const lrc = (list, tag = '') => list.reduce((acc, w, i) => (i % 6 ? `${acc} ${w}` : `${acc}\n[00:${String(10 + i % 40).padStart(2, '0')}.00] ${w}`), '') + tag;
const doc2 = (artist, title, d, text = lrc(words), match = {}) => JSON.stringify({version: 1, match: {artist, title, duration_s: d, ...match}, lyrics: {lrc: text}});
const ina = `${dir}/inadequate.json`;
put(ina, doc2('Disphing', 'href - inadequate', 214, lrc(words), {youtube: {ids: ['osrtPPzzjyI']}}));
await linkSidecar(ina);
check('inadequate finds href - inadequate', await found('Disphing - Topic', 'inadequate', 214) === ina);
const inl = `${dir}/inlet.json`;
put(inl, doc('Disphing', 'href - inlet', 214));
await linkSidecar(inl);
check('disphing - inlet finds href - inlet', await found('Disphing', 'disphing - inlet', 214) === inl);
check('its remix doesn\'t', await found('Disphing', 'inadequate (Remix)', 214) === null);
check('another href song doesn\'t', await found('Disphing', 'href - incentive', 214) === null);
check('another artist doesn\'t', await found('Tanger', 'inadequate', 214) === null);
const shortName = `${dir}/short-name.json`;
put(shortName, doc2('Z', 'intro', 100));
await linkSidecar(shortName);
check('the long name finds a short one', await found('Z', 'album - intro', 100) === shortName);
const partA = `${dir}/part-a.json`;
put(partA, doc2('Q', 'one - intro', 100));
await linkSidecar(partA);
check('x - intro never finds y - intro', await found('Q', 'two - intro', 100) === null);

const url = id => `https://music.youtube.com/watch?v=${id}&list=RDAMVM`;
check('the video ID finds it under any name', await found('Some Channel', 'Totally Different', 214, url('osrtPPzzjyI')) === ina);
check('the video ID still has to fit the length', await found('Some Channel', 'Totally Different', 100, url('osrtPPzzjyI')) === null);
check('another video doesn\'t', await found('Some Channel', 'Totally Different', 214, url('aaaaaaaaaaa')) === null);

// Words: only asked with an lrclib record in hand.
const record = (over = {}) => ({id: 9, trackName: 'x', artistName: 'x', plainLyrics: lrc(words), ...over});
const heard = {artist: 'Disphing', title: 'a wholly new name', lengthSec: 215, url: url('bbbbbbbbbbb'), album: ''};
check('names alone miss it', await loadSidecar(heard, null) === null);
const {loadSidecarByLyrics} = await import('../src/core/sidecar.js');
check('its words find it', (await loadSidecarByLyrics(heard, record(), null))?.lines?.length > 0);
check('and that spelling works next time', await found('Disphing', 'a wholly new name', 215) === ina);
check('but not that video, which it wasn\'t made from', await found('Nobody', 'nothing', 215, url('bbbbbbbbbbb')) === null);
check('a cover, by someone else, isn\'t it', await loadSidecarByLyrics({...heard, artist: 'Nobody At All', title: 'cover name'}, record(), null) === null);
check('a remix with the same words isn\'t it', await loadSidecarByLyrics({...heard, title: 'another (Remix)'}, record(), null) === null);
check('other words aren\'t it', await loadSidecarByLyrics({...heard, title: 'third name'}, record({plainLyrics: lrc(words.map(w => `${w}x`))}), null) === null);
check('too few words say nothing', await loadSidecarByLyrics({...heard, title: 'fourth name'}, record({plainLyrics: 'la la la la la la la la'}), null) === null);
check('a close artist name, close in length', (await loadSidecarByLyrics({...heard, artist: 'Disphingg', title: 'fifth name', lengthSec: 215}, record(), null))?.lines?.length > 0);
check('a close artist name, further off', await loadSidecarByLyrics({...heard, artist: 'Disphingg', title: 'sixth name', lengthSec: 216}, record(), null) === null);
check('a shared credit, further off', await loadSidecarByLyrics({...heard, title: 'seventh name', lengthSec: 216}, record(), null) === null);
check('names: 2 s off is another cut', await found('Disphing', 'href - inadequate', 216) === null);
check('names: 1 s off is this one', await found('Disphing', 'href - inadequate', 215) === ina);
check('a video ID may be 3 s off', await found('Disphing', 'unknown name', 217, url('osrtPPzzjyI')) === ina);
const {adoptSameAudio, alreadyPrepared} = await import('../src/core/sidecar.js');
check('preparing: a listing 3 s off is a repeat', await alreadyPrepared('Disphing', 'href - inadequate', 217) === ina);
const measured = `${dir}/measured.json`;
put(measured, doc2('M', 'listed', 200, lrc(words), {audio_s: 203}));
await linkSidecar(measured);
check('the audio\'s own length decides', await found('M', 'listed', 203) === measured && await found('M', 'listed', 200) === null);

// Start Small, made from a visualizer that runs two seconds past the song. Its words land where lrclib has them, so only the end differs.
const outro = async (title, made_by, audio_s = 202) => {
    const path = `${dir}/${title}.json`;
    put(path, JSON.stringify({...JSON.parse(doc2('M', title, 200, lrc(words.map(w => `${w}${title}`)), {audio_s})), made_by}));
    await linkSidecar(path);
    return await found('M', title, 200) === path;
};
check('a longer upload plays if its words start on time', await outro('sameStart', {offset: 0.03}));
check('but not if they\'re shifted', !await outro('shifted', {offset: -1.9}));
check('nor if nobody could tell', !await outro('unmeasured', {offset: 0}) && !await outro('unsaid', {}));
check('nor if it\'s far too long', !await outro('muchLonger', {offset: 0.03}, 209));

// The real failure: Flare played while the player still showed The Peace's link, so The Peace was taken for Flare and never got made.
const flare = `${dir}/flare.json`, peace = 'CxHxOxMxowQ';
put(flare, doc2('ZEXSING', 'Flare', 136, lrc(words.map(w => `${w}f`)), {audio_s: 136, youtube: {ids: ['kOotQKaXn0c']}}));
await linkSidecar(flare);
check('flare plays, with another song\'s link', await found('ZEXSING', 'Flare', 136, url(peace)) === flare);
check('that link doesn\'t become flare\'s', await adoptSameAudio(peace, 'underscores', 'The Peace', 136) === null);
const pointer = (key, file) => {
    const folder = `${dir}/aliases/${sha256(key).slice(0, 32)}`;
    GLib.mkdir_with_parents(folder, 0o755);
    GLib.file_set_contents(`${folder}/${file}`, JSON.stringify({duration: 170, listed: 170}));
};
pointer(videoKey(peace), 'flare.json');
songAliases('underscores', 'The Peace').forEach(key => pointer(key, 'flare.json'));
check('a mixup already on disk doesn\'t read as prepared', await alreadyPrepared('underscores', 'The Peace', 170) === null);
check('nor get adopted again', await adoptSameAudio(peace, 'underscores', 'The Peace', 170) === null);
check('nor play', await found('underscores', 'The Peace', 170, url(peace)) === null && await found('underscores', 'The Peace', 136, url(peace)) === flare);
check('the video it was made from is still that song', await adoptSameAudio('kOotQKaXn0c', 'Some Uploader', 'flare full song', 137) === flare && await alreadyPrepared('Some Uploader', 'flare full song', 137) === flare);
check('unless the length says otherwise', await adoptSameAudio('kOotQKaXn0c', 'Some Uploader', 'an hour of flare', 3600) === null);

const {SongFolder, songTitle, videoId, lyricPrint} = await import('../src/lib/matching.js');
const folded = (list, prints = []) => {
    const f = new SongFolder('A');
    list.forEach((title, i) => f.add({artist: 'A', title, duration: 200}, prints[i] ?? null));
    return f.songs.length;
};
const {Prefetcher} = await import('../src/core/prefetch.js');
const {blob: walkBlob} = await store.putRecord({...rec, id: 40, trackName: 'Walked', artistName: 'A', plainLyrics: 'walked', syncedLyrics: null});
const walkedSongs = await new Prefetcher(null, store).songRecords([{id: 40, artist: 'A', title: 'Stub', duration: 5, blob: walkBlob}, {id: 41, artist: 'A', title: 'Real', duration: 200, blob: walkBlob}], new SongFolder('A'));
check('walk: a stub of a few seconds isn\'t a song', walkedSongs.map(r => r.trackName).join() === 'Real');
const {blob: lateBlob} = await store.putRecord({...rec, id: 42, trackName: 'Cut Short', artistName: 'A', duration: 100, plainLyrics: 'late', syncedLyrics: '[02:30.00] late'});
const cutShort = [], sharing = await new Prefetcher(null, store).songRecords([{id: 42, artist: 'A', title: 'Cut Short', duration: 100, blob: lateBlob}, {id: 43, artist: 'A', title: 'Whole', duration: 160, blob: lateBlob}], new SongFolder('A'), null, s => cutShort.push(s.title));
check('walk: words shared with a shorter listing are judged by each one\'s own length', sharing.map(r => r.trackName).join() === 'Whole' && cutShort.join() === 'Cut Short');
const printA = lyricPrint(lrc(words)), printB = lyricPrint(lrc(words.map(w => `${w}x`)));
check('folder: a typo is one song', folded(['Sheperdess', 'Shepherdess']) === 1);
check('folder: a number is another song', folded(['SoIcyBoyz', 'SoIcyBoyz 3']) === 2);
check('folder: different words overrule a close title', folded(['Destinada a bailar', 'Destinada a brillar'], [printA, printB]) === 2);
check('folder: the same words join any title', folded(['First name', 'Quite another'], [printA, printA]) === 1);
check('folder: the same name always joins', folded(['Same', 'Same'], [printA, printB]) === 1);
for (const t of ['Song SLOWED', 'Song -Instrumental-', 'Song (DJ版)'])
    check(`version: ${t}`, songTitle(t, 'A').version !== '');
check('version: a song called Instrumental is still named', songTitle('Instrumental', 'A').canon === 'instrumental');
const {runsPastEnd} = await import('../src/lib/matching.js');
check('listing: lyrics past its end', runsPastEnd({duration: 193, syncedLyrics: '[00:10.00] a\n[03:35.17] b'}));
check('listing: lyrics inside it', !runsPastEnd({duration: 217, syncedLyrics: '[00:10.00] a\n[03:35.17] b'}));
check('listing: plain lyrics can\'t tell', !runsPastEnd({duration: 19, plainLyrics: 'a'}));
check('video ID: a watch address', videoId('https://www.youtube.com/watch?list=x&v=osrtPPzzjyI') === 'osrtPPzzjyI');
check('video ID: a short address', videoId('https://youtu.be/osrtPPzzjyI?t=3') === 'osrtPPzzjyI');
check('video ID: not YouTube', videoId('https://example.com/watch?v=osrtPPzzjyI') === null);
print(`${good} passed, ${bad} failed`);
imports.system.exit(bad ? 1 : 0);
