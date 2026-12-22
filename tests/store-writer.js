// gjs -m tests/store-writer.js FIRST COUNT: one of several processes saving records for the same song, for lyrics-store.test.js.
import {LyricsStore} from '../src/core/lyricsStore.js';

const store = new LyricsStore();
const first = parseInt(ARGV[0]), count = parseInt(ARGV[1]);
for (let id = first; id < first + count; id++) {
    await store.putRecord({id, trackName: 'Same Song', artistName: 'Same Artist', albumName: 'A', duration: 200,
        plainLyrics: `words ${id}`, syncedLyrics: `[00:01.00] words ${id}`});
    await store.noteAsked({artist: 'Same Artist', title: `Other ${first}`, duration: 200}, {none: true});
}
