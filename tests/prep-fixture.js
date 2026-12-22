// gjs -m tests/prep-fixture.js catalog NAME RELEASES_JSON | walk NAME RECORDS_JSON: what a search would have left on disk, for prep_state_test.py. Paths and hashes are the extension's own.
import {cacheDir, sha256, writeJson} from '../src/core/io.js';
import {LyricsStore} from '../src/core/lyricsStore.js';
import {normalize} from '../src/lib/matching.js';

const [what, name, json] = ARGV;
const file = `${sha256(normalize(name))}.json`;
if (what === 'catalog') {
    await writeJson(cacheDir('albums', file), {at: Date.now(), artist: name, ranked: true, partial: false, videosPending: false, releases: JSON.parse(json)});
} else {
    const store = new LyricsStore();
    const songs = [];
    for (const rec of JSON.parse(json)) {
        songs.push({id: rec.id, blob: await store.putRecord(rec), artist: rec.artistName, album: rec.albumName, title: rec.trackName, duration: rec.duration,
            instrumental: !!rec.instrumental, word: !!rec.hasWordSync, synced: !!rec.syncedLyrics, plain: !!rec.plainLyrics});
    }
    await writeJson(cacheDir('artists', file), {artist: name, queue: [], albums: [], asked: 1, songs, done: true, walkedAt: Date.now()});
}
