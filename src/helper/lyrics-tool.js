#!/usr/bin/gjs -m
// How swell-prep talks to lrclib: through the extension's own client, store and artist walk, in its own process, so it works
// from a terminal with the extension off and there's one implementation of all of it.
//
//   lyrics-tool.js find ARTIST TITLE DURATION    prints {"record": {...} or null}. Exit 3: lrclib wouldn't answer in time
//   lyrics-tool.js walk NAME...                  fills the catalogs and walks, and prints JSON lines as it goes: {type: 'catalog'|'songs', artist, songs: [[artist, title]]},
//                                                {type: 'artist', artist, done}, and last {type: 'end', pending: [names], status}. Progress goes to stderr.
//                                                With --patient first, it waits for lrclib however long that takes
//   lyrics-tool.js next [--artist NAME]... [--limit N] [--only-samples] [--all]
//                                                prints what to prepare next: {next, count, due, settled}, and with --all, tabs and songs: every song there is,
//                                                as the Songs page draws them. See core/prepWork.js
//   lyrics-tool.js ask-clicked                   asks lrclib about the songs clicked on lrclibup
//
// Neither find nor walk waits forever on lrclib being down, or says it answered when it didn't. find exits 3, and walk returns what it has.
//
// It exits when stdin closes, so it can't outlive whoever started it.
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import {ARGS} from './args.js';
import {NAME} from '../constants.js';
import {catalogTracks} from '../lib/albumCatalog.js';
import {preparedArtists} from '../lib/artistList.js';
import {SongFolder} from '../lib/matching.js';
import {AlbumCatalogs} from '../core/albumCatalogs.js';
import {dataDir, isCancelled, readJson, readOutright} from '../core/io.js';
import {allSongs, askAboutClicked, nextFrom, recheckSongs, recordFor, settingsFromDisk} from '../core/prepWork.js';
import {LrclibClient} from '../core/lrclib.js';
import {LyricsService} from '../core/lyrics.js';
import {LyricsStore} from '../core/lyricsStore.js';
import {Prefetcher} from '../core/prefetch.js';

const envPatience = parseFloat(GLib.getenv(`${NAME.toUpperCase()}_LRCLIB_PATIENCE`) ?? '');
const PATIENCE_S = envPatience > 0 ? envPatience : 90;
const [command, ...args] = ARGS;
const client = new LrclibClient(GLib.getenv(`${NAME.toUpperCase()}_LRCLIB_URL`));
const store = new LyricsStore({once: command === 'next'});
const c = new Gio.Cancellable();

new GioUnix.InputStream({fd: 0, close_fd: false}).read_bytes_async(1, GLib.PRIORITY_LOW, null, (s, res) => {
    try {
        s.read_bytes_finish(res);
    } catch (e) {
        // the same as closing
    }
    c.cancel();
});

let status = 0;
try {
    if (command === 'find') {
        const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PATIENCE_S * 1000, () => {
            status = 3;
            c.cancel();
            return GLib.SOURCE_REMOVE;
        });
        const [artist, title, duration] = args;
        const record = await new LyricsService(client, store).lookupRecord({artist, title, album: '', lengthSec: parseFloat(duration) || 0, artistKnown: true}, c);
        GLib.source_remove(timer);
        print(JSON.stringify({record}));
    } else if (command === 'walk') {
        const patient = args[0] === '--patient', names = args.slice(patient ? 1 : 0);
        const walker = new Prefetcher(client, store, {log: m => printerr(m)});
        const folders = {};
        const catalogs = new AlbumCatalogs(() => {});
        const emit = m => print(JSON.stringify(m));
        // The discography first: that's what there is to prepare. lrclib is one place to get lyrics, and it can be down, so it comes after.
        for (const artist of names) {
            const releases = await catalogs.releases(artist);
            if (!releases?.length)
                continue;
            emit({type: 'catalog', artist, songs: catalogTracks(releases, artist).map(t => [t.artist, t.title])});
        }
        const {pending} = await walker.walk(names, c, {
            patienceMs: patient ? null : PATIENCE_S * 1000,
            onSongs: async (artist, list) => {
                folders[artist] ??= new SongFolder(artist);
                const records = await walker.songRecords(list, folders[artist], c);
                const songs = records.filter(r => !r.instrumental).map(r => [r.artistName, r.trackName]);
                if (songs.length)
                    emit({type: 'songs', artist, songs});
            },
            onArtist: (artist, done) => emit({type: 'artist', artist, done}),
            last: () => recheckSongs(names, walker, c),
        });
        emit({type: 'end', pending, status: walker.lastStatus ?? null});
    } else if (command === 'next') {
        readOutright();
        const option = name => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
        const named = option('--artist');
        const here = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
        const settings = named.length ? null : settingsFromDisk(here);
        const artists = named.length ? named : settings ? preparedArtists(settings, await readJson(dataDir('plays.json'), c)) : [];
        const limit = parseInt(option('--limit')[0]) || undefined;
        const listed = args.includes('--all') ? named.length ? named : settings?.get_strv('artists') ?? [] : null;
        const {songs, list, settled, tabs} = await allSongs({artists, limit, onlySamples: args.includes('--only-samples'), store, listed}, c);
        const up = nextFrom(list);
        // The very record the card would show.
        if (up.next && !up.next.job && up.next.redo?.includes('words') !== false)
            up.next.record = await recordFor(store, up.next, c) ?? up.next.record;
        const {names: _n, on: _o, ...next} = up.next ?? {};
        print(JSON.stringify({...up, next: up.next && next, settled, tabs, songs}));
    } else if (command === 'ask-clicked') {
        await askAboutClicked(new Prefetcher(client, store), c);
    } else {
        printerr('usage: lyrics-tool.js find ARTIST TITLE DURATION | walk [--patient] NAME... | next [--artist NAME]... [--limit N] [--only-samples] [--all] | ask-clicked');
        status = 2;
    }
} catch (e) {
    if (!isCancelled(e)) {
        printerr(e.message);
        status = 1;
    } else if (!status) {
        status = 1;
    }
}
client.destroy();
imports.system.exit(status);
