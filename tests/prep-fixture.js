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
    for (const rec of JSON.parse(json))
        songs.push(await store.putRecord(rec));
    await writeJson(cacheDir('artists', file), {artist: name, queue: [], albums: [], asked: 1, songs, done: true, walkedAt: Date.now()});
}
