// gjs -m tests/lyrics-store.test.js — one lyrics store and one artist walk, shared by the extension's code and swell-prep,
// against a stand-in lrclib (tests/fake_lrclib.py). Uses throwaway XDG dirs.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const tmp = GLib.getenv('SWELL_TEST_TMP');
if (!tmp) {
    const dir = GLib.dir_make_tmp('swell-store-XXXXXX');
    const script = GLib.filename_from_uri(import.meta.url)[0];
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['XDG_CACHE_HOME', `${dir}/cache`], ['XDG_DATA_HOME', `${dir}/data`], ['HOME', `${dir}/home`]])
        launcher.setenv(k, v, true);
    const child = launcher.spawnv(['gjs', '-m', script]);
    child.wait(null);
    const status = child.get_exit_status();
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(status === 0 ? 0 : 1);
}

const {LrclibClient} = await import('../src/core/lrclib.js');
const {LyricsService} = await import('../src/core/lyrics.js');
const {LyricsStore} = await import('../src/core/lyricsStore.js');
const {Prefetcher, searchStatusPath} = await import('../src/core/prefetch.js');
const {ArtistEditor, mergeArtists, parseArtists} = await import('../src/lib/artistList.js');
const {artistStats, prepView, searchView} = await import('../src/lib/prepPlan.js');
const {cacheDir, dataDir, sha256} = await import('../src/core/io.js');
const {allSongs, askAboutClicked, hasAsks, recheckSongs, rememberAsk} = await import('../src/core/prepWork.js');
const {credits, normalize, songTitle} = await import('../src/lib/matching.js');
const {AlbumCatalogs} = await import('../src/core/albumCatalogs.js');

let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    ok ? passed++ : failed++;
};
const _ = s => s;
const srcDir = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
const server = `${tmp}/server`;
GLib.mkdir_with_parents(server, 0o755);
const write = (p, t) => GLib.file_set_contents(p, t);
const read = p => {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(p)[1]);
    } catch (e) {
        return '';
    }
};
const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
const song = (id, artist, title, album, lyrics = true) => ({
    id, artistName: artist, trackName: title, albumName: album, duration: 200, instrumental: false, hasWordSync: false,
    plainLyrics: lyrics ? `plain ${title}` : null, syncedLyrics: lyrics ? `[00:01.00] ${title}\n[00:05.00] more of ${title}` : null,
});
const RECORDS = [
    song(1, 'Played Band', 'Heard Before', 'One'),
    song(2, 'Walked Band', 'First', 'Album A'), song(3, 'Walked Band', 'Second', 'Album A'), song(4, 'Walked Band', 'Third', 'Album B'),
    song(5, 'Busy Band', 'Busy One', 'Busy Album'), song(6, 'Busy Band', 'Busy Two', 'Busy Album'),
];
write(`${server}/records.json`, JSON.stringify(RECORDS));
write(`${server}/log`, '');
const fake = Gio.Subprocess.new(['python3', `${srcDir}/tests/fake_lrclib.py`, server], Gio.SubprocessFlags.NONE);
for (let i = 0; i < 100 && !read(`${server}/port`); i++)
    await wait(30);
const URL = `http://127.0.0.1:${read(`${server}/port`)}/api`;
const requests = () => read(`${server}/log`).split('\n').filter(Boolean).length;
const down = on => on ? write(`${server}/down`, '') : GLib.unlink(`${server}/down`);

// swell-prep's own Python, the real path through gjs and helper/lyrics-tool.js.
function python(code, env = {}, ) {
    return new Promise(resolve => {
        const l = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE});
        l.setenv('SWELL_LRCLIB_URL', URL, true);
        l.setenv('SWELL_EXT_DIR', `${srcDir}/src`, true);
        l.setenv('PYTHONPATH', `${srcDir}/prep`, true);
        for (const [k, v] of Object.entries(env))
            l.setenv(k, v, true);
        const p = l.spawnv(['python3', '-c', code]);
        p.communicate_utf8_async(null, null, (o, res) => {
            const [, out, err] = o.communicate_utf8_finish(res);
            resolve({ok: o.get_successful(), code: o.get_exit_status(), out, err});
        });
    });
}
const pyFind = (artist, title, duration = 200, env = {}) => python(`
import json
from swell_prep import lrclib
try:
    print(json.dumps(lrclib.find(${JSON.stringify(artist)}, ${JSON.stringify(title)}, ${duration})))
except lrclib.Outage:
    print("OUTAGE")
`, env);
const nextSongs = async (...artists) => JSON.parse((await cli(['next', '--all', ...artists.flatMap(a => ['--artist', a])])).out).songs;
const cli = (args, env) => python(`
import sys
sys.argv = ["swell-prep", *${JSON.stringify(args)}]
from swell_prep.cli import main
main()
`, env);

const note = (artist, title) => {
    const {canon, version} = songTitle(title, artist);
    return cacheDir('idx', sha256(`${credits(artist)[0]}\n${canon}\n${version}`), 'asked.json');
};
const ageMiss = (artist, title, days) => age(note(artist, title), 'at', days);
const client = new LrclibClient(URL);
const store = new LyricsStore();
const service = new LyricsService(client, store);
const track = (artist, title) => ({artist, title, album: '', lengthSec: 200});

async function sharedBothWays() {
    const rec = await service.lookupRecord(track('Played Band', 'Heard Before'), null);
    check('extension: looks a song up from lrclib', rec?.id === 1);
    let before = requests();
    const fromPy = await pyFind('Played Band', 'Heard Before');
    check('prep: gets what the extension found', JSON.parse(fromPy.out)?.id === 1, fromPy.err);
    check('prep: without asking lrclib again', requests() === before);

    const walked = await cli(['artists', 'Walked Band', '--no-yt']);
    check('prep: terminal artist walk works with no extension running', walked.ok, walked.err.slice(-300));
    const next = await nextSongs('Walked Band');
    check('prep: the album walk\'s songs are what\'s next', next.length === 3, String(next.length));
    // Settings gets 1024 open files, where the shell and what it starts have far more.
    for (let i = 0; i < 90; i++)
        await store.putRecord({id: 9000 + i, trackName: `Many ${i}`, artistName: 'Big Band', albumName: 'Big', duration: 100 + i, plainLyrics: `words ${i}`});
    write(cacheDir('albums', `${sha256(normalize('Big Band'))}.json`), JSON.stringify({at: Date.now(), artist: 'Big Band', ranked: true, releases: [{title: 'Big', artist: 'Big Band', type: 'album', date: '2020-01-01', tracks: Array.from({length: 90}, (_x, i) => ({title: `Many ${i}`, artist: 'Big Band', duration: 100 + i, n: i + 1, disc: 1}))}]}));
    const many = await python(`
import resource, sys
resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
sys.argv = ["swell-prep", "next", "--all", "--artist", "Big Band"]
from swell_prep.cli import main
main()
`);
    const big = many.ok ? JSON.parse(many.out).songs : [];
    check('a library with more folders than a process may have open is read whole', big.length === 90 && big.every(x => x.listing), `${big.length} songs, ${big.filter(x => x.listing).length} listed ${many.err.slice(-300)}`);
    before = requests();
    const second = await service.lookupRecord(track('Walked Band', 'Third'), null);
    check('extension: an unprepared song from prep\'s walk is there at once', second?.id === 4 && second.syncedLyrics.includes('Third'));
    check('extension: without asking lrclib', requests() === before);
    const again = await cli(['artists', 'Walked Band', '--no-yt']);
    check('one walk: asking again doesn\'t search again', again.ok && requests() === before);
    const fetcher = new Prefetcher(client, store, {spacingMs: 1});
    await fetcher.walk(['Walked Band']);
    check('one walk: the extension\'s side finds it done too', requests() === before);
    const results = JSON.parse(read(dataDir('artist-results.json')));
    check('per-artist results stored for the row', results['Walked Band'].found === 3);
}

async function negatives() {
    let rec = await service.lookupRecord(track('Nobody', 'Nothing'), null);
    check('extension: a real miss', rec === null);
    let before = requests();
    let fromPy = await pyFind('Nobody', 'Nothing');
    check('prep: shares the miss, no request', fromPy.out.trim() === 'null' && requests() === before, fromPy.err);

    fromPy = await pyFind('Prep Miss', 'Gone');
    check('prep: its own miss', fromPy.out.trim() === 'null', fromPy.err);
    before = requests();
    rec = await service.lookupRecord(track('Prep Miss', 'Gone'), null);
    check('extension: shares prep\'s miss, no request', rec === null && requests() === before);

    // The existing rule: a miss lasts 3 days.
    ageMiss('Prep Miss', 'Gone', 2.9);
    await service.lookupRecord(track('Prep Miss', 'Gone'), null);
    check('a miss stands for almost 3 days', requests() === before);
    ageMiss('Prep Miss', 'Gone', 3.1);
    rec = await service.lookupRecord(track('Prep Miss', 'Gone'), null);
    check('an expired miss asks again', rec === null && requests() > before);

    // lrclib gains the song, a walk finds it: the remembered miss mustn't hide it.
    const late = song(9, 'Late Band', 'Late Song', 'Late Album');
    rec = await service.lookupRecord(track('Late Band', 'Late Song'), null);
    write(`${server}/records.json`, JSON.stringify([...RECORDS, late]));
    await new Prefetcher(client, store, {spacingMs: 1}).walk(['Late Band']);
    rec = await service.lookupRecord(track('Late Band', 'Late Song'), null);
    check('a walk overrides an earlier miss', rec?.id === 9);
}

async function concurrent() {
    const spawn = (first, n) => {
        const p = Gio.Subprocess.new(['gjs', '-m', `${srcDir}/tests/store-writer.js`, String(first), String(n)], Gio.SubprocessFlags.NONE);
        return new Promise(r => p.wait_async(null, (o, res) => {
            o.wait_finish(res);
            r(o.get_successful());
        }));
    };
    const oks = await Promise.all([...Array(6).keys()].map(i => spawn(1000 + i * 100, 10)));
    check('six processes writing at once all finish', oks.every(Boolean));
    const recs = await store._listings('Same Artist', 'Same Song', null);
    const ids = new Set(recs.map(r => r.id));
    check('no entry lost from the shared index', ids.size === 60, `${ids.size} of 60`);
    const blobs = await Promise.all(recs.map(r => store.readBlob(r.blob)));
    check('every record readable', recs.every((r, i) => blobs[i].plainLyrics === `words ${r.id}`));
    const leftovers = [];
    const enumerate = dir => {
        const d = GLib.Dir.open(dir, 0);
        for (let n = d.read_name(); n; n = d.read_name()) {
            if (GLib.file_test(`${dir}/${n}`, GLib.FileTest.IS_DIR))
                enumerate(`${dir}/${n}`);
            else if (!n.endsWith('.json'))
                leftovers.push(n);
        }
    };
    enumerate(cacheDir('blobs'));
    enumerate(cacheDir('idx'));
    check('no half-written files left', leftovers.length === 0, leftovers.join());
}

function settingsWith(values) {
    return {
        values,
        get_boolean: k => !!values[k], get_strv: k => values[k] ?? [], get_uint: k => values[k] ?? 0,
        set_boolean: (k, v) => values[k] = v, set_strv: (k, v) => values[k] = v, set_uint: (k, v) => values[k] = v,
    };
}

function artistParsing() {
    check('parsing trims and dedupes', parseArtists(' A , a,, B ').join() === 'A,B' && mergeArtists(['x'], ['X', 'y']).join() === 'x,y');
}

function editor() {
    let pending = null, delay = 0;
    const schedule = (fn, ms) => {
        pending = fn;
        delay = ms;
        return () => {
            pending = null;
        };
    };
    const s = settingsWith({artists: []});
    let preparing = true;
    const e = new ArtistEditor({settings: s, schedule, preparing: () => preparing});
    e.typed('Dis');
    e.typed('Disphing');
    check('typing: nothing saved until the pause', s.values.artists.length === 0 && delay > 0 && delay < 5000, `${delay} ms`);
    pending();
    check('no Enter needed: the pause saves it', s.values.artists.join() === 'Disphing');
    check('a changed list starts a search', s.values['prefetch-request'] === 1);
    check('and prepares, when that switch is on', s.values['prepare-request'] === 1);
    e.typed('Disphing');
    pending();
    check('an unchanged list asks nothing', s.values['prefetch-request'] === 1);
    preparing = false;
    e.typed('Disphing, Madeon');
    e.commit();
    check('Enter or closing saves right away, cancelling the timer', s.values.artists.length === 2 && pending === null);
    check('with preparing off, it still searches for lyrics', s.values['prefetch-request'] === 2 && s.values['prepare-request'] === 1);
    // A row being destroyed reads as empty, and closing the window used to wipe the list this way.
    const kept = s.get_strv('artists').join();
    e.typed('');
    e.commit();
    check('empty text doesn\'t clear the list', s.get_strv('artists').join() === kept && !!kept);
    e.apply('');
    check('pressing apply on empty does', s.get_strv('artists').length === 0);
    e.apply(kept);
}

async function searchWithPreparingOff() {
    const seen = [];
    const walkClient = {
        search: async (params, o) => {
            seen.push(JSON.parse(read(searchStatusPath())));
            return client.search(params, o);
        },
    };
    const names = ['Nobody Here', 'Walked Band'];
    const s = settingsWith({});
    check('preparing really is off here', !s.get_boolean('auto-prepare') && !s.get_boolean('prepare-artists-on'));
    GLib.unlink(cacheDir('artists', `${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, 'walked band', -1)}.json`));
    await new Prefetcher(walkClient, store, {spacingMs: 1}).walk(names);
    const mid = seen.find(v => v.artist === 'Walked Band' && v.found);
    check('search status has the artist and count', mid?.artist_index === 2 && mid.artists === 2);
    const st = {state: 'searching', artist: 'Madeon', artist_index: 2, artists: 5, found: 34, updated: 100};
    check('the words', searchView(st, 100, _).text === 'Looking for songs by Madeon, artist 2 of 5: 34 found so far', searchView(st, 100, _).text);
    const done = JSON.parse(read(searchStatusPath()));
    check('finished: says what it saved, and who had nothing', searchView(done, 100, _).text === 'Lyrics saved for 3 songs by 1 artists. No songs found for Nobody Here', searchView(done, 100, _).text);
    check('no songs at all says so', searchView({state: 'done', found: 0, artists: 1, results: [{artist: 'Disphing', found: 0}]}, 0, _).text === 'No songs found for Disphing');
    check('a search that died says so', searchView({...st, updated: 100}, 500, _).text.includes('stopped partway'));
}

async function recovers() {
    down(true);
    let tries = 0;
    const flaky = {
        search: async (params, o) => {
            if (++tries === 3)
                down(false);
            return client.search(params, o);
        },
    };
    const statuses = [];
    const walker = new Prefetcher(flaky, store, {spacingMs: 1, failPauseMs: 60, log: m => statuses.push(m)});
    const out = await walker.walk(['Busy Band']);
    check('503s then recovery: the walk finishes by itself', out.pending.length === 0 && JSON.parse(read(walkFile('Busy Band'))).songs.length === 2, `${tries} tries`);
    check('503s: progress said how long it would wait', statuses.some(m => /lrclib is busy, trying again in \d+ s/.test(m)));
    const key = JSON.parse(read(searchStatusPath()));
    check('503s: ends done', key.state === 'done');
}

async function staysDown() {
    GLib.mkdir_with_parents(`${tmp}/bin`, 0o755);
    write(`${tmp}/bin/yt-dlp`, `#!/bin/sh
echo '{"entries":[{"title":"Down Song","duration":200,"channel":"Down Band"}]}'
`);
    GLib.spawn_command_line_sync(`chmod +x ${tmp}/bin/yt-dlp`);
    down(true);
    const env = {SWELL_LRCLIB_PATIENCE: '1', PATH: `${tmp}/bin:/usr/bin:/bin`};
    const run = await cli(['artists', 'Down Band'], env);
    check('lrclib down: artists run isn\'t a crash', run.ok, run.err.slice(-400));
    const next = await nextSongs('Down Band');
    check('lrclib down: yt-dlp\'s songs are still next', next.length === 1 && next.some(i => i.title === 'Down Song' && !i.record));
    const results = JSON.parse(read(dataDir('artist-results.json')));
    check('lrclib down: recorded as unfinished, not "no songs"', results['Down Band'].pending === true);
    const search = JSON.parse(read(searchStatusPath()));
    const now = Math.floor(Date.now() / 1000);
    const view = searchView(search, now, _);
    check('lrclib down: the row says busy, with the wait', search.state === 'searching' && search.busy && /lrclib is busy, trying again/.test(view.text), view.text);
    check('with minutes as minutes', /in 3 min/.test(searchView({...search, until: now + 180, updated: now}, now, _).text));
    // The real worry: a status left behind reading as a finished search, or no songs found.
    const row = prepView({run: {state: 'ready'}, status: {state: 'idle', done: 0, queued: 0}, search, consented: true, ready: true, now, target: 'artists',
        stats: artistStats(['Down Band'], {'Down Band': {pending: true, found: 0}}, () => false)}, _);
    check('worker idle doesn\'t overwrite an unfinished search', /lrclib is busy/.test(row.text) && !/Ready|No songs/.test(row.text), row.text);
    const outage = await pyFind('Never Asked', 'Before', 200, {SWELL_LRCLIB_PATIENCE: '1'});
    check('lrclib down: a lookup reports an outage', outage.out.trim() === 'OUTAGE', outage.out + outage.err.slice(-300));
    const miss = note('Never Asked', 'Before');
    check('lrclib down: nothing remembered as a miss', !GLib.file_test(miss, GLib.FileTest.EXISTS));
    down(false);
    const afterwards = await pyFind('Walked Band', 'Second');
    check('and lyrics come through once it\'s back', JSON.parse(afterwards.out)?.id === 3);
    const retried = await service.lookupRecord(track('Never Asked', 'Before'), null);
    check('the song it couldn\'t answer gets a real answer later', retried === null && GLib.file_test(miss, GLib.FileTest.EXISTS));
}

// The real path: lrclib answers the first search for an artist and then goes down.
async function streamed() {
    write(`${server}/records.json`, JSON.stringify([...RECORDS, song(20, 'Stream Band', 'One', 'S1'), song(21, 'Stream Band', 'Two', 'S2')]));
    write(`${server}/down_after`, String(requests() + 1));
    const run = await cli(['artists', 'Stream Band', '--no-yt'], {SWELL_LRCLIB_PATIENCE: '1'});
    GLib.unlink(`${server}/down_after`);
    const next = await nextSongs('Stream Band');
    check('streaming: a search stopped partway keeps what it found', run.ok && next.length === 2 && next.every(i => i.listing), `${next.length} songs`);
    check('streaming: said so as it found them', run.out.includes('found '));
    check('streaming: marked unfinished', JSON.parse(read(dataDir('artist-results.json')))['Stream Band'].pending === true);
    const rest = await cli(['artists', 'Stream Band', '--no-yt']);
    check('streaming: a later run finishes it', rest.ok && !JSON.parse(read(dataDir('artist-results.json')))['Stream Band'].pending);
    check('streaming: without duplicates', (await nextSongs('Stream Band')).length === 2);
}

async function lockAcrossProcesses() {
    // Another live process holds the walk: wait a little, then come back with what's on disk rather than walking too.
    write(cacheDir('walk.lock'), String(fake.get_identifier()));
    const before = requests();
    const walker = new Prefetcher(client, store, {spacingMs: 1});
    const out = await walker.walk(['Walked Band', 'Fresh Band'], null, {patienceMs: 200});
    check('one walker at a time across processes', requests() === before && out.pending.join() === 'Fresh Band', out.pending.join());
    write(cacheDir('walk.lock'), '999999');
    const taken = await walker.walk(['Walked Band'], null, {patienceMs: 200});
    check('a dead walker\'s lock is taken over', taken.pending.length === 0);
    check('and released afterwards', !GLib.file_test(cacheDir('walk.lock'), GLib.FileTest.EXISTS));
}

const walkFile = name => cacheDir('artists', `${sha256(normalize(name))}.json`);
const age = (path, field, days) => write(path, JSON.stringify({...JSON.parse(read(path)), [field]: Date.now() - days * 24 * 3600 * 1000}));

// A walk comes due again, keeps what it knows, and finds what's new.
async function refresh() {
    await walkOnce();
    write(`${server}/records.json`, JSON.stringify([...RECORDS, song(30, 'Fresh Band', 'Old', 'FB'), song(31, 'Fresh Band', 'New', 'FB')]));
    const before = requests();
    await new Prefetcher(client, store, {spacingMs: 1}).walk(['Fresh Band']);
    check('refresh: a walk that isn\'t due asks nothing', requests() === before);
    age(walkFile('Fresh Band'), 'walkedAt', 9);
    const walker = new Prefetcher(client, store, {spacingMs: 1});
    const midway = JSON.parse(read(walkFile('Fresh Band'))).songs.length;
    await walker.walk(['Fresh Band']);
    const titles = JSON.parse(read(walkFile('Fresh Band'))).songs.map(x => x.title).sort().join();
    check('refresh: a walk a week old finds a new song, and keeps the old ones', midway === 1 && requests() > before && titles === 'New,Old', titles);
    age(walkFile('Fresh Band'), 'walkedAt', 5);
    const held = requests();
    await walker.walk(['Fresh Band']);
    check('refresh: not due at five days, whatever the artist', requests() === held);

    // 20 other records match the artist's name first, so only the catalog knows the album.
    const crowd = Array.from({length: 20}, (x, i) => song(100 + i, 'Hidden Band', `Remix ${i}`, 'Hidden Band'));
    write(`${server}/records.json`, JSON.stringify([...crowd, song(130, 'Hidden Band', 'Deep Cut', 'Quiet Album')]));
    const hiddenTitles = () => JSON.parse(read(walkFile('Hidden Band'))).songs.map(x => x.title);
    await walker.walk(['Hidden Band']);
    check('catalog albums: the artist search alone misses one', !hiddenTitles().includes('Deep Cut'));
    write(cacheDir('albums', `${sha256(normalize('Hidden Band'))}.json`), JSON.stringify({at: Date.now(), artist: 'Hidden Band', releases: [
        {title: 'Quiet Album', type: 'album', tracks: [{title: 'Deep Cut', duration: 200}, {title: 'Deeper Cut', duration: 200}]},
        {title: 'Remix 3', type: 'single', tracks: [{title: 'Remix 3', duration: 200}]},
    ]}));
    const first = requests();
    await walker.walk(['Hidden Band']);
    check('catalog albums: one that turns up later is asked for, without waiting a week', hiddenTitles().includes('Deep Cut') && hiddenTitles().length === 21, hiddenTitles().slice(20).join());
    check('catalog albums: one search for the album, one ask for the song it didn\'t have, none for one that\'s known', requests() === first + 2, String(requests() - first));
    await walker.walk(['Hidden Band']);
    check('catalog albums: once', requests() === first + 2);

    // The catalog, on the same rhythm, with the stores stood in for.
    const catalogPath = cacheDir('albums', `${sha256(normalize('Weekly'))}.json`);
    write(catalogPath, JSON.stringify({at: Date.now(), artist: 'Weekly', ranked: true, releases: []}));
    let asked = 0;
    const catalogs = new AlbumCatalogs(() => {});
    catalogs._deezer = async () => {
        asked++;
        return [];
    };
    catalogs._itunes = async () => [];
    await catalogs.releases('Weekly');
    check('catalog: fresh means no ask', asked === 0);
    age(catalogPath, 'at', 5);
    await catalogs.releases('Weekly');
    check('catalog: nor at five days', asked === 0);
    age(catalogPath, 'at', 9);
    await catalogs.releases('Weekly');
    check('catalog: a week or so on, it asks', asked === 1);
    write(catalogPath, JSON.stringify({at: Date.now(), artist: 'Weekly', releases: []}));
    await catalogs.releases('Weekly');
    check('catalog: one from before it kept how popular a track is gets asked for again', asked === 2);
    catalogs.destroy();
    const {nameFraction} = await import('../src/core/io.js');
    check('catalog: artists come due on different days', new Set(['a', 'b', 'c', 'd'].map(nameFraction)).size === 4 && ['a', 'b', 'c', 'd'].every(n => nameFraction(n) >= 0 && nameFraction(n) < 1));
}

async function walkOnce() {
    write(`${server}/records.json`, JSON.stringify([...RECORDS, song(30, 'Fresh Band', 'Old', 'FB')]));
    await new Prefetcher(client, store, {spacingMs: 1}).walk(['Fresh Band']);
}

// A listing edited on lrclib under the ID it had: the search that lists it has the new lyrics.
async function edits() {
    const lyricsfile = (at, title = 'Tuned') => `version: '1.0'\nlines:\n- text: ${title}\n  start_ms: 1000\n  end_ms: 5000\n  words:\n  - text: ${title}\n    start_ms: ${at}\n`;
    const tuned = (at, more = {}) => ({...song(50, 'Edit Band', 'Tuned', 'E'), hasWordSync: true, lyricsfile: lyricsfile(at), ...more});
    const other = song(51, 'Edit Band', 'Other', 'E');
    const publish = (...recs) => write(`${server}/records.json`, JSON.stringify([...RECORDS, ...recs]));
    const walk = async () => {
        if (GLib.file_test(walkFile('Edit Band'), GLib.FileTest.EXISTS))
            age(walkFile('Edit Band'), 'walkedAt', 9);
        const before = requests();
        const walker = new Prefetcher(client, store, {spacingMs: 1});
        await walker.walk(['Edit Band']);
        await recheckSongs(['Edit Band'], walker);
        return requests() - before;
    };
    const held = async () => (await store.find(track('Edit Band', 'Tuned')))?.lyricsfile;
    const words = dataDir('stages', 'words-3', 'tuned.json'), starts = () => Number(/start_ms: (\d+)\n *$/.exec(JSON.parse(read(words)).lyrics.lyricsfile)?.[1]);
    publish(tuned(1000), other);
    await walk();
    GLib.mkdir_with_parents(dataDir('stages', 'words-3'), 0o755);
    GLib.mkdir_with_parents(dataDir('tracks'), 0o755);
    write(dataDir('tracks', 'tuned.json'), JSON.stringify({version: 1, match: {artist: 'Edit Band', title: 'Tuned', duration_s: 200, audio_s: 200, lrclib: {id: 50, artist: 'Edit Band', title: 'Tuned'}}, made_by: {}}));
    write(words, JSON.stringify({state: 'done', lyrics: {lyricsfile: lyricsfile(1000)}, made_by: {origin: 'lrclib word sync'}}));
    const usual = await walk();
    check('edited: nothing changed, nothing happens', starts() === 1000 && !JSON.parse(read(words)).made_by.source);
    publish(tuned(1200), other);
    const cost = await walk();
    const walked = JSON.parse(read(walkFile('Edit Band'))).songs;
    check('edited: the next search saves it, with no request more', await held() === lyricsfile(1200) && cost === usual, `${cost} of ${usual}`);
    check('edited: the walk has it once', walked.length === 2 && (await store.readBlob(walked.find(s => s.id === 50).blob)).lyricsfile === lyricsfile(1200));
    check('edited: the prepared song has it too', starts() === 1200);
    publish(tuned(1300, {hasWordSync: false, lyricsfile: null}), other);
    await walk();
    check('edited: word timing isn\'t lost', await held() === lyricsfile(1200) && starts() === 1200);
    publish(tuned(1300, {syncedLyrics: '[09:00.00] Tuned'}), other);
    await walk();
    check('edited: nor lyrics that fit for ones past the end', await held() === lyricsfile(1200) && starts() === 1200);
    publish(other, {...tuned(1400), id: 52});
    await walk();
    check('edited: another listing changes nothing in the prepared song', starts() === 1200);
}

// A prepared song with nothing to show gets asked about again, past a remembered miss, and only about once a week.
async function recheck() {
    const write2 = (file, artist, title, origin) => write(dataDir('tracks', file), JSON.stringify({version: 1, match: {artist, title, duration_s: 200, audio_s: 200}, made_by: {origin}}));
    GLib.mkdir_with_parents(dataDir('tracks'), 0o755);
    write2('said.json', 'Late Band', 'Said', 'transcribed: no lyrics on lrclib');
    write2('fine.json', 'Late Band', 'Fine', 'lrclib word sync');
    write2('other.json', 'Elsewhere', 'Theirs', 'transcribed: no lyrics on lrclib');
    write(`${server}/records.json`, JSON.stringify(RECORDS));
    check('recheck: a miss is remembered', (await service.lookupRecord(track('Late Band', 'Said'), null)) === null);
    write(`${server}/records.json`, JSON.stringify([...RECORDS, song(40, 'Late Band', 'Said', 'L'), song(41, 'Elsewhere', 'Theirs', 'E')]));
    const run = () => recheckSongs(['Late Band'], new Prefetcher(client, store, {spacingMs: 1, failPauseMs: 1}));
    let before = requests();
    await run();
    check('recheck: not a song asked about this week', requests() === before);
    ageMiss('Late Band', 'Said', 8);
    await run();
    check('recheck: only what\'s worth asking about, for listed artists, one request', requests() === before + 1, String(requests() - before));
    check('recheck: goes past the remembered miss', (await service.lookupRecord(track('Late Band', 'Said'), null))?.id === 40);
    before = requests();
    await run();
    check('recheck: not again this week', requests() === before);
    ageMiss('Late Band', 'Said', 8);
    await run();
    check('recheck: again the week after', requests() === before + 1);
    ageMiss('Late Band', 'Said', 8);
    const at = JSON.parse(read(note('Late Band', 'Said'))).at;
    down(true);
    await run();
    check('recheck: lrclib down, nothing remembered as asked', JSON.parse(read(note('Late Band', 'Said'))).at === at);
    down(false);
}

// lrclibup clicked: asked about directly, and a small list that goes away by itself.
async function clicked() {
    const ask = () => askAboutClicked(new Prefetcher(client, store, {spacingMs: 1}));
    write(`${server}/records.json`, JSON.stringify(RECORDS));
    await rememberAsk('Click Band', {artist: 'Click Band', title: 'Published', duration: 200});
    check('clicked: remembered', await hasAsks());
    write(dataDir('played-songs.json'), JSON.stringify({x: {artist: 'Click Band', title: 'Published', length: 200}}));
    const answer = async () => (await allSongs({artists: [], listed: [], store})).songs.find(a => a.title === 'Published');
    await ask();
    check('clicked: nothing yet, and the page can say so', (await answer()).listing === null && !(await answer()).unasked);
    write(`${server}/records.json`, JSON.stringify([...RECORDS, song(50, 'Click Band', 'Published', 'CB')]));
    await ask();
    check('clicked: the publish shows on its row', (await answer()).listing?.id === 50 && (await answer()).listing.synced);
    check('clicked: past a remembered miss', (await service.lookupRecord(track('Click Band', 'Published'), null))?.id === 50);
    for (let i = 0; i < 30; i++)
        await rememberAsk('Click Band', {artist: 'Click Band', title: `T${i}`, duration: 200});
    check('clicked: the list stays small', JSON.parse(read(cacheDir('lrclibup-asks.json'))).length === 20);
    write(cacheDir('lrclibup-asks.json'), JSON.stringify([{tab: 'Click Band', artist: 'Click Band', title: 'x', duration: 200, at: Date.now() - 25 * 3600 * 1000}]));
    check('clicked: and it expires', !await hasAsks());
    const reqs = requests();
    await ask();
    check('clicked: nothing is asked about after that', requests() === reqs);
}

try {
    await sharedBothWays();
    await negatives();
    await concurrent();
    artistParsing();
    editor();
    await searchWithPreparingOff();
    await recovers();
    await staysDown();
    await streamed();
    await lockAcrossProcesses();
    await refresh();
    await edits();
    await recheck();
    await clicked();
} catch (e) {
    check(`threw: ${e.message}`, false, e.stack);
}
fake.force_exit();
client.destroy();
print(`${passed} passed, ${failed} failed`);
imports.system.exit(failed ? 1 : 0);
