// gjs -m tests/lyrics-service.test.js  — the fetch state machine against a scripted lrclib, including failures.
// Uses a throwaway XDG_CACHE_HOME so it never sees a real cache.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {LyricsService} from '../src/core/lyrics.js';
import {LyricsStore} from '../src/core/lyricsStore.js';

// GLib reads the XDG variables once at startup, so the throwaway cache needs a fresh process.
const tmp = GLib.getenv('SWELL_TEST_TMP');
if (!tmp) {
    const dir = GLib.dir_make_tmp('swell-test-XXXXXX');
    const script = GLib.filename_from_uri(import.meta.url)[0];
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['XDG_CACHE_HOME', dir], ['XDG_DATA_HOME', dir]])
        launcher.setenv(k, v, true);
    const child = launcher.spawnv(['gjs', '-m', script]);
    child.wait(null);
    const status = child.get_exit_status();
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(status === 0 ? 0 : 1);
}


class FakeClient {
    constructor(script) {
        this.script = script;
        this.calls = [];
    }

    async _answer(path, params) {
        const c = `${path} ${JSON.stringify(params)}`;
        this.calls.push(c);
        return this.script(path, params, this.calls.length);
    }

    get(p, opts) {
        return opts?.cancellable?.is_cancelled() ? Promise.resolve({kind: 'cancelled'}) : this._answer('/get', p);
    }

    search(p, opts) {
        return opts?.cancellable?.is_cancelled() ? Promise.resolve({kind: 'cancelled'}) : this._answer('/search', p);
    }
}

let failed = 0, passed = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name}\n  got  ${g}\n  want ${w}`);
    }
};
const fetch = (svc, track, timeoutMs = 4000) => new Promise(resolve => {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
        resolve({timedOut: true});
        return GLib.SOURCE_REMOVE;
    });
    svc.fetch(track, m => {
        GLib.source_remove(id);
        resolve(m);
    });
});
const track = (title, artist, lengthSec, extra = {}) => ({title, artist, album: '', lengthSec, artUrl: '', url: '', ...extra});
const rec = (trackName, artistName, duration, extra = {}) => ({id: Math.floor(Math.random() * 1e9), trackName, artistName, albumName: '', duration, instrumental: false, hasWordSync: false, plainLyrics: 'x', syncedLyrics: '[00:01.00]sung words', lyricsfile: '', ...extra});

const loop = new GLib.MainLoop(null, false);
(async () => {
    // 1. Exact hit
    {
        const client = new FakeClient(() => ({kind: 'ok', json: rec('Exact', 'Band', 200)}));
        const svc = new LyricsService(client, new LyricsStore());
        const m = await fetch(svc, track('Exact', 'Band', 200));
        eq('exact: synced', m.kind, 'synced');
        eq('exact without word timing: asks once more for a word-synced copy', client.calls.length, 2);
        // 2. Repeat play: from disk, no network
        const client2 = new FakeClient(() => {
            throw new Error('network used on a repeat play');
        });
        const m2 = await fetch(new LyricsService(client2, new LyricsStore()), track('Exact', 'Band', 200));
        eq('repeat play: cached', [m2.kind, client2.calls.length], ['synced', 0]);
    }
    // 3. #192: a failed request isn't an answer, and isn't cached as a miss
    {
        let phase = 'failing';
        const client = new FakeClient(path => {
            if (phase === 'failing')
                return {kind: 'fail', retryAfterMs: 50};
            if (path === '/get')
                return {kind: 'ok', json: rec('Shake Shake', 'Geoxor', 136, {instrumental: true, syncedLyrics: null, plainLyrics: null})};
            return {kind: 'ok', json: []};
        });
        const svc = new LyricsService(client, new LyricsStore());
        const p = fetch(svc, track('Shake Shake', 'Geoxor', 136, {url: 'https://youtube.com/x'}), 9000);
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            r();
            return GLib.SOURCE_REMOVE;
        }));
        eq('failure: nothing resolved yet', svc.flight !== null, true);
        phase = 'ok';
        const m = await p;
        eq('failure then recovery: instrumental respected', m.kind, 'instrumental');
    }
    // 4. 429/503 at every step keeps retrying rather than showing another song
    {
        const client = new FakeClient(() => ({kind: 'fail', retryAfterMs: 10}));
        const svc = new LyricsService(client, new LyricsStore());
        const r = await fetch(svc, track('Always Failing', 'Nobody', 100, {url: 'https://youtube.com/x'}), 700);
        eq('all failing: never answers', r.timedOut, true);
        svc.cancel();
    }
    // 5. Another artist's song of the same name and length is nothing, and the search for a channel's upload names the artist
    {
        const client = new FakeClient((path, params) => (path === '/get' ? {kind: 'notfound'} : {kind: 'ok', json: params.artist_name ? [] : [rec('Repeat', 'Augxst', 138)]}));
        const svc = new LyricsService(client, new LyricsStore());
        const m = await fetch(svc, track('repeat', 'kiyosumi', 138, {url: 'https://youtube.com/x'}));
        eq('#192 a stranger\'s song shows nothing', m.kind, 'none');
        eq('#192 every search says who it\'s by', client.calls.every(c => c.includes('kiyosumi')), true);
        // Negative cache: no network second time
        const client2 = new FakeClient(() => {
            throw new Error('negative cache ignored');
        });
        const m2 = await fetch(new LyricsService(client2, new LyricsStore()), track('repeat', 'kiyosumi', 138, {url: 'https://youtube.com/x'}));
        eq('negative cache: instant', [m2.kind, client2.calls.length], ['none', 0]);
    }
    // 6. A library file that lrclib doesn't have
    {
        const client = new FakeClient(path => (path === '/get' ? {kind: 'notfound'} : {kind: 'ok', json: []}));
        const svc = new LyricsService(client, new LyricsStore());
        const m = await fetch(svc, track('Obscure', 'Real Artist', 200, {album: 'Album', url: 'file:///x.flac'}));
        eq('library miss: none', m.kind, 'none');
    }
    // 7. Single flight and cancellation
    {
        let release;
        const gate = new Promise(r => {
            release = r;
        });
        const client = new FakeClient(async (path, params) => {
            await gate;
            return {kind: 'ok', json: rec(params.track_name, 'Band', 200)};
        });
        const svc = new LyricsService(client, new LyricsStore());
        let results = 0;
        svc.fetch(track('One', 'Band', 200), () => results++);
        svc.fetch(track('One', 'Band', 200), () => results++);    // same track: no second flight
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            r();
            return GLib.SOURCE_REMOVE;
        }));
        eq('single flight', client.calls.length, 1);
        let other = null;
        const p2 = new Promise(r => svc.fetch(track('Two', 'Band', 200), m => {
            other = m;
            r();
        }));
        release();
        await p2;
        eq('track change: old result dropped', results, 0);
        eq('track change: new result delivered', other.kind, 'synced');
    }
    // 8. Word sync via lyricsfile wins over line sync; broken YAML falls back
    {
        const lyricsfile = 'version: "1.0"\nmetadata:\n  title: W\n  artist: B\nlines:\n  - text: hello\n    start_ms: 1000\n    words:\n      - text: "hello"\n        start_ms: 1000\n';
        const client = new FakeClient(() => ({kind: 'ok', json: rec('W', 'B', 100, {hasWordSync: true, lyricsfile})}));
        const m = await fetch(new LyricsService(client, new LyricsStore()), track('W', 'B', 100));
        eq('word sync used', [m.kind, m.words, m.lines[0].words?.length], ['synced', true, 1]);
        const client2 = new FakeClient(() => ({kind: 'ok', json: rec('W2', 'B', 100, {hasWordSync: true, lyricsfile: ': bad {'})}));
        const m2 = await fetch(new LyricsService(client2, new LyricsStore()), track('W2', 'B', 100));
        eq('broken yaml falls back to line sync', [m2.kind, m2.words], ['synced', false]);
    }
    // 9. /get and artist search overloaded, q= answers: found, with versions at 217, 218, 193 and 1 s told apart
    {
        const versions = [rec('incentive', 'Disphing', 1), rec('incentive', 'Disphing', 193), rec('incentive', 'Disphing', 218), rec('incentive', 'Disphing', 217)];
        let busy = 0;
        const client = new FakeClient((path, params) => (params.q ? {kind: 'ok', json: versions} : {kind: 'fail', retryAfterMs: 0}));
        const svc = new LyricsService(client, new LyricsStore());
        const m = await new Promise(r => svc.fetch(track('incentive', 'Disphing', 217, {album: 'wrong playlist'}), r, null, () => busy++));
        eq('503s: found through q=', m.kind, 'synced');
        eq('503s: told the UI it was busy', busy > 0, true);
        eq('503s: picked 217 s, not the stub', (await new LyricsStore().find(track('incentive', 'Disphing', 217)))?.duration, 217);
        // No length from the browser yet: not the 1 s stub
        const client2 = new FakeClient(path => (path === '/get' ? {kind: 'notfound'} : {kind: 'ok', json: versions}));
        await fetch(new LyricsService(client2, new LyricsStore()), track('incentive', 'Disphing', 0));
        eq('no duration: a real version, not the stub', (await new LyricsStore().find(track('incentive', 'Disphing', 0)))?.duration >= 30, true);
    }
    // 10. Everything overloaded for a while, nothing cached, then it recovers on its own
    {
        let open = false;
        const client = new FakeClient(path => (!open ? {kind: 'fail', retryAfterMs: 0} : path === '/get' ? {kind: 'ok', json: rec('Later', 'Band', 200)} : {kind: 'notfound'}));
        const svc = new LyricsService(client, new LyricsStore());
        const p = fetch(svc, track('Later', 'Band', 200), 9000);
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
            r();
            return GLib.SOURCE_REMOVE;
        }));
        eq('overloaded: nothing cached', [await new LyricsStore().find(track('Later', 'Band', 200)), await new LyricsStore().asked(track('Later', 'Band', 200))], [null, null]);
        open = true;
        eq('overloaded: recovers by itself', (await p).kind, 'synced');
    }
    // 11. /api/get answers with a line-synced copy of a song that lrclib also holds word-synced, on another album
    {
        const line = rec('Truth', 'Cloud', 265, {id: 1, albumName: 'Single', syncedLyrics: '[00:01.00]hi'});
        const word = rec('Truth', 'Cloud', 265, {id: 2, albumName: 'Album', syncedLyrics: '[00:01.00]hi', hasWordSync: true});
        const client = new FakeClient(path => path === '/get' ? {kind: 'ok', json: line} : {kind: 'ok', json: [line, word]});
        const found = await new LyricsService(client, new LyricsStore()).lookupRecord(track('Truth', 'Cloud', 265), null);
        eq('another album: the word-synced copy wins', found.id, 2);
        const exact = new FakeClient(() => ({kind: 'ok', json: word}));
        await new LyricsService(exact, new LyricsStore())._lookup(track('Truth', 'Cloud', 265), null);
        eq('exact with word timing: one request', exact.calls.length, 1);
        const down = new FakeClient(path => path === '/get' ? {kind: 'ok', json: line} : {kind: 'fail', retryAfterMs: 0});
        const kept = await new LyricsService(down, new LyricsStore())._lookup(track('Truth', 'Cloud', 265), null);
        eq('another album: search down keeps the record in hand', kept.id, 1);
        eq('another album: search down does not wait', down.calls.filter(c => c.startsWith('/search')).length, 2);
    }
    // 12. A prepared song takes lrclib's word timing when it turns up, and keeps what came from the audio
    {
        const {adoptWordSync, readSidecar, sourceHash} = await import('../src/core/sidecar.js');
        const {stagePath} = await import('../src/core/stages.js');
        const {cacheDir, dataDir, listNames, prepSources, readJson, sha256, writeJson} = await import('../src/core/io.js');
        const path = dataDir('tracks', 'adopt.json');
        await writeJson(path, {version: 1, match: {artist: 'Cloud', title: 'Truth', audio_s: 265}, made_by: {separator: 'x'}});
        await writeJson(stagePath('words', path), {lyrics: {lyricsfile: 'old'}, made_by: {origin: 'lrclib line sync + forced alignment', lyric_words: 280, matched: 110}});
        const analysis = {analysis: {tracks: {hz: 60, data: 'AAAA'}}};
        await writeJson(stagePath('analysis', path), analysis);
        await writeJson(stagePath('samples', path), {samples: {hits: []}});
        const lyricsfile = 'version: "1.0"\nmetadata:\n  title: Truth\n  artist: Cloud\nlines:\n  - text: hello there\n    start_ms: 1000\n    end_ms: 2000\n    words:\n      - text: "hello "\n        start_ms: 1000\n      - text: there\n        start_ms: 1500\n';
        const word = {id: 7, duration: 265, hasWordSync: true, lyricsfile};
        eq('adopt: other cut refused', await adoptWordSync(path, {...word, duration: 200}), null);
        eq('adopt: unreadable refused', await adoptWordSync(path, {...word, lyricsfile: 'nope'}), null);
        eq('adopt: taken', !!await adoptWordSync(path, word), true);
        const after = await readSidecar(path);
        eq('adopt: lyrics are lrclib\'s', after.lyrics.lyricsfile, lyricsfile);
        eq('adopt: says so, without the old counts', after.made_by, {separator: 'x', origin: 'lrclib word sync', source: sourceHash(word)});
        eq('adopt: keeps what came from the audio', [after.analysis, after.samples], [analysis.analysis, {hits: []}]);
        eq('adopt: prep makes the same source', sourceHash({syncedLyrics: 'x', plainLyrics: 'y'}), '2d711642b726b044');
        eq('adopt: once', await adoptWordSync(path, word), null);
        // Its listing edited since: only that one's newer text is taken, whatever prep did to the older one.
        {
            const edited = {...word, lyricsfile: lyricsfile.replace('1500', '1600')}, words = stagePath('words', path);
            const prepped = text => text.replace('        start_ms: 1000\n', '        start_ms: 1100\n        end_ms: 1400\n');
            const set = (text, more) => writeJson(words, {state: 'done', lyrics: {lyricsfile: text}, made_by: {origin: 'lrclib word sync', ends: 'voice', ...more}});
            await set(prepped(lyricsfile), {source: sourceHash(word)});
            eq('edited: not when it wasn\'t, though prep moved a word', await adoptWordSync(path, word), null);
            eq('edited: another listing refused', await adoptWordSync(path, {...edited, id: 8}), null);
            eq('edited: past the end refused', await adoptWordSync(path, {...edited, lyricsfile: lyricsfile.replace('start_ms: 1000', 'start_ms: 999000'), syncedLyrics: '[16:39.00] hello there'}), null);
            eq('edited: without word timing refused', await adoptWordSync(path, {...edited, hasWordSync: false}), null);
            eq('edited: taken, for prep to give it ends', (await adoptWordSync(path, edited))?.made_by, {origin: 'lrclib word sync', source: sourceHash(edited)});
            await set(lyricsfile.replace('        start_ms: 1000\n', '        start_ms: 1000\n        end_ms: 1400\n'));
            eq('edited: no source, and only the ends differ', await adoptWordSync(path, word), null);
            eq('edited: no source, and a start differs', !!await adoptWordSync(path, edited), true);
            // Played: the store's newer text shows at once, and nothing is asked.
            const store = new LyricsStore(), full = {...rec('Truth', 'Cloud', 265, {id: 7, albumName: 'Album'}), ...word};
            await adoptWordSync(path, full);
            await store.putRecord({...full, lyricsfile: edited.lyricsfile});
            const offline = new FakeClient(() => ({kind: 'fail', retryAfterMs: 0}));
            await new LyricsService(offline, store)._run(track('Truth', 'Cloud', 265), null, null);
            eq('edited: a play takes it from the store', [(await readSidecar(path)).lyrics.lyricsfile, offline.calls.length], [edited.lyricsfile, 0]);
        }
        // Played with lrclib's word timing: it shows at once, and that listing is looked at for an edit, once a day.
        {
            const {REVALIDATE_MS} = await import('../src/core/lyrics.js');
            const {songAliases} = await import('../src/lib/matching.js');
            const p3 = dataDir('tracks', 'edit.json'), t = track('Mended', 'Cloud', 265), store = new LyricsStore();
            const at = ms => ({...rec('Mended', 'Cloud', 265, {id: 70, albumName: 'Album'}), hasWordSync: true, lyricsfile: lyricsfile.replace('1500', String(ms))});
            const idx = name => cacheDir('idx', sha256(songAliases('Cloud', 'Mended')[0]), name);
            await writeJson(p3, {version: 1, match: {artist: 'Cloud', title: 'Mended', audio_s: 265}, made_by: {separator: 'x'}});
            await writeJson(stagePath('words', p3), {lyrics: {lyricsfile: 'old'}, made_by: {origin: 'lrclib line sync + forced alignment'}});
            await store.putRecord(at(1500));
            await adoptWordSync(p3, at(1500));
            // A play: how often lyrics were shown, where the second word starts in the last of them, and what was asked.
            const play = async (answer, days = 2) => {
                if (days)
                    await writeJson(idx('asked.json'), {at: Date.now() - days * REVALIDATE_MS});
                const client = new FakeClient(() => answer), svc = new LyricsService(client, store), shown = [];
                let busy = 0;
                svc.fetch(t, m => shown.push(m.lines[0].words[1].t), null, () => busy++);
                for (let i = 0; i < 200 && (!shown.length || svc.revalidating); i++) {
                    await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
                        r();
                        return GLib.SOURCE_REMOVE;
                    }));
                }
                return [shown, client.calls.length, busy, client.calls[0]];
            };
            const starts = async () => Number(/(\d+)\n$/.exec((await readSidecar(p3)).lyrics.lyricsfile)[1]);
            const ok = (...json) => ({kind: 'ok', json});
            const same = await play(ok(at(1500)));
            eq('played: the same text changes nothing, for one search', [same, await starts()],
                [[[1500], 1, 0, '/search {"artist_name":"Cloud","track_name":"Mended","album_name":"Album"}'], 1500]);
            eq('played: another listing changes nothing', [(await play(ok({...at(1600), id: 71}))).slice(0, 3), await starts()], [[[1500], 1, 0], 1500]);
            eq('played: and that was today\'s ask', (await play(ok(at(1600)), 0)).slice(0, 3), [[1500], 0, 0]);
            eq('played: without word timing refused', [(await play(ok({...at(1600), hasWordSync: false, lyricsfile: null}))).slice(0, 3), await starts()], [[[1500], 1, 0], 1500]);
            eq('played: lrclib busy is quiet, and not asked again today',
                [(await play({kind: 'fail', retryAfterMs: 0})).slice(0, 3), (await play(ok(at(1600)), 0)).slice(0, 3)], [[[1500], 1, 0], [[1500], 0, 0]]);
            eq('played: an edit is taken, and shown', [(await play(ok({...at(1700), id: 71}, at(1600)))).slice(0, 3), await starts()], [[[1500, 1600], 1, 0], 1600]);
            eq('played: once a day', (await play(ok(at(1700)), 0)).slice(0, 3), [[1600], 0, 0]);
            eq('played: an old copy doesn\'t bring the old text back', [(await play(ok(at(1500)))).slice(0, 3), await starts()], [[[1600], 1, 0], 1600]);
            eq('played: a newer edit is taken', (await play(ok(at(1700)))).slice(0, 2), [[1600, 1700], 1]);
            eq('played: nor any old text', (await play(ok(at(1500)))).slice(0, 2), [[1700], 1]);
            const entry = await readJson(idx('70.json'));
            await writeJson(idx('70.json'), {...entry, was: {...entry.was, at: Date.now() - 8 * REVALIDATE_MS}});
            eq('played: a week on, it was put back on purpose', (await play(ok(at(1500)))).slice(0, 2), [[1700, 1500], 1]);
        }
        // The same without preparing it: what's saved shows at once, and lrclib is asked once a day whether there's better.
        {
            const {REVALIDATE_MS} = await import('../src/core/lyrics.js');
            const t = track('Saved', 'Cloud', 265), store = new LyricsStore(), own = cacheDir('idx', sha256('cloud\nsaved\n'), 'asked.json');
            const line = rec('Saved (ft. Rain)', 'Cloud', 265, {id: 80, albumName: 'Album'});
            const at = ms => ({...rec('Saved', 'Cloud', 265, {id: 81, albumName: 'Album'}), hasWordSync: true, lyricsfile: lyricsfile.replace('1500', String(ms))});
            await store.putRecord(line);
            const play = async (answer, days = 2) => {
                if (days)
                    await writeJson(own, {at: Date.now() - days * REVALIDATE_MS});
                const client = new FakeClient(path => path === '/get' ? {kind: 'ok', json: answer[0] ?? null} : {kind: 'ok', json: answer});
                const svc = new LyricsService(client, store), shown = [];
                svc.fetch(t, m => shown.push(m.words ? m.lines[0].words[1].t : 'line'));
                for (let i = 0; i < 200 && (!shown.length || svc.revalidating); i++) {
                    await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
                        r();
                        return GLib.SOURCE_REMOVE;
                    }));
                }
                return [shown, client.calls.length > 0];
            };
            eq('saved: asked today, so nothing is', await play([at(1500)], 0.5), [['line'], false]);
            eq('saved: nothing better changes nothing', await play([line]), [['line'], true]);
            eq('saved: and that was today\'s ask', await play([at(1500)], 0), [['line'], false]);
            eq('saved: another listing got word timing', await play([line, at(1500)]), [['line', 1500], true]);
            eq('saved: which is what shows from then on', await play([at(1600)], 0), [[1500], false]);
            eq('saved: an edit of it is taken', await play([at(1600)]), [[1500, 1600], true]);
        }
        // Stale-while-revalidate: a played prepared song asks lrclib at most once a day, quietly, and takes hand timing.
        {
            const {LyricsService: Svc} = await import('../src/core/lyrics.js');
            const p2 = dataDir('tracks', 'swr.json');
            await writeJson(p2, {version: 1, match: {artist: 'Cloud', title: 'Swr', audio_s: 265}, made_by: {separator: 'x'}});
            await writeJson(stagePath('words', p2), {lyrics: {lyricsfile: 'old'}, made_by: {origin: 'lrclib line sync + forced alignment'}});
            const t = track('Swr', 'Cloud', 265);
            const store = new LyricsStore();
            await store.putRecord(rec('Swr', 'Cloud', 265));
            await store.noteAsked(t, {record: rec('Swr', 'Cloud', 265)});
            const quiet = new FakeClient(() => ({kind: 'ok', json: {...word, trackName: 'Swr', artistName: 'Cloud', albumName: ''}}));
            await new Svc(quiet, store).revalidate(t, {path: p2}, null);
            eq('swr: checked today, no request', quiet.calls.length, 0);
            await writeJson(cacheDir('idx', sha256('cloud\nswr\n'), 'asked.json'), {at: Date.now() - 2 * 24 * 3600 * 1000});
            const asked = new FakeClient(() => ({kind: 'ok', json: {...word, trackName: 'Swr', artistName: 'Cloud', albumName: ''}}));
            await new Svc(asked, store).revalidate(t, {path: p2}, null);
            eq('swr: stale, asks lrclib', asked.calls.length > 0, true);
            eq('swr: hand timing goes into the sidecar', (await readSidecar(p2)).made_by.origin, 'lrclib word sync');
            const again = new FakeClient(() => ({kind: 'ok', json: word}));
            await new Svc(again, store).revalidate(t, {path: p2}, null);
            eq('swr: word-synced record in hand, no request', again.calls.length, 0);
            await store.noteAsked(track('Gone', 'Cloud', 265), {none: true});
            const miss = new FakeClient(() => ({kind: 'ok', json: word}));
            eq('swr: a remembered miss stands', [await new Svc(miss, store).revalidate(track('Gone', 'Cloud', 265), {path: p2}, null), miss.calls.length], [null, 0]);
        }
        eq('stages: index read skips analysis', (await readSidecar(path, null, {analysis: false})).analysis, undefined);
        const {clearStage, dropOldStages, folderSize, hasStage, usagePaths} = await import('../src/core/stages.js');
        const {stagesDue} = await import('../src/core/prepWork.js');
        const paths = usagePaths(), song = {file: 'adopt.json', origin: 'lrclib line sync + forced alignment'};
        const results = stage => writeJson(stagePath(stage, path), {state: 'done', ...(stage === 'words' ? {lyrics: {lyricsfile}, made_by: {origin: song.origin}}  : stage === 'analysis' ? analysis : stage === 'beats' ? {rhythm: {beats: [500], downbeats: [], hits: []}} : {samples: {hits: []}}), note: 'x'.repeat(300)});
        await Promise.all(['words', 'analysis', 'samples'].map(results));
        eq('prepared before there were beats: only those are due', stagesDue(song, true), ['beats']);
        await results('beats');
        eq('due: nothing when all are done', stagesDue(song, true), []);

        const woken = JSON.stringify(await prepSources());
        // File times move in steps of a few ms.
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            r();
            return GLib.SOURCE_REMOVE;
        }));
        await clearStage('analysis');
        eq('clear: it takes no space any more', [folderSize(paths.analysis), hasStage('analysis', path)], [0, false]);
        const left = await readSidecar(path);
        eq('clear: the rest of the song stays', [left.analysis, left.lyrics.lyricsfile], [undefined, lyricsfile]);
        eq('clear: due again', stagesDue(song, true), ['analysis']);
        eq('clear: whoever waits for work notices', JSON.stringify(await prepSources()) === woken, false);
        await results('analysis');
        eq('done again: nothing is due', stagesDue(song, true), []);

        // Words nobody here worked out stay.
        const words = (name, made, lyrics) => writeJson(stagePath('words', name), {state: 'done', lyrics, made_by: {origin: made}});
        await words('hand.json', 'lrclib word sync', {lyricsfile});
        await words('instrumental.json', undefined, {instrumental: true});
        await writeJson(stagePath('words', 'none.json'), {state: 'none', reason: 'no lyrics to time'});
        await clearStage('words');
        eq('clear words: ours go', ['adopt.json', 'none.json', 'hand.json', 'instrumental.json'].map(f => hasStage('words', f)), [false, false, true, true]);
        await results('words');

        eq('no sample index, no samples asked for', stagesDue({...song, file: 'new.json'}, false), ['words', 'analysis', 'beats']);
        const hand = {...song, file: 'hand.json', origin: 'lrclib word sync'};
        eq('timing by hand needs its words\' ends', stagesDue(hand, false), ['words', 'analysis', 'beats']);
        eq('and once it has them, nothing', stagesDue({...hand, ends: true}, false), ['analysis', 'beats']);
        eq('an instrumental has nothing to time', stagesDue({...song, file: 'new.json', instrumental: true}, true), ['analysis', 'beats']);

        // Results in the shape an earlier version made
        await writeJson(dataDir('stages', 'analysis', 'adopt.json'), {state: 'done', analysis: {}});
        await writeJson(dataDir('stages', 'analysis.redo.json'), {at: 1});
        const oldWords = (file, words) => writeJson(dataDir('stages', 'words', file), {state: 'done', ...words});
        await oldWords('ours.json', {lyrics: {lyricsfile: 'old'}, made_by: {origin: 'lrclib line sync + forced alignment'}});
        await oldWords('theirs.json', {lyrics: {lyricsfile: 'by hand'}, made_by: {origin: 'lrclib word sync'}});
        await oldWords('no-words.json', {lyrics: {instrumental: true}});
        await dropOldStages();
        eq('old shapes go by themselves, and nothing else', (await listNames(dataDir('stages'))).sort(), ['analysis-3', 'beats', 'samples', 'words-4']);
        eq('old shapes: the song keeps what it has', stagesDue(song, true), []);
        eq('old words: ours are due again, timing by hand and instrumentals move', ['ours.json', 'theirs.json', 'no-words.json'].map(f => hasStage('words', f)), [false, true, true]);
        eq('old words: moved whole', (await readJson(stagePath('words', 'theirs.json'))).lyrics, {lyricsfile: 'by hand'});
    }
    print(`${passed} passed, ${failed} failed`);
    loop.quit();
})().catch(e => {
    print(`ERROR ${e}\n${e.stack}`);
    failed++;
    loop.quit();
});
loop.run();
if (failed)
    imports.system.exit(1);
imports.system.exit(0);
