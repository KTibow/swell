// gjs -m tests/tracks.test.js  — the background's numbers: read back as prep stored them, at any time in the song.
import {blendFields, isField, STILL} from '../src/lib/field.js';
import {openTracks, readTracks} from '../src/lib/tracks.js';

let failed = 0, passed = 0;
const check = (name, ok, got = '') => {
    if (ok) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name} ${got}`);
    }
};
const near = (a, b, by = 1e-6) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= by);

// What prep/swell_prep/tracks.py writes, before zlib and base64. rows: whole numbers of steps.
function stored(of, rows) {
    const total = rows.length * rows[0].length, bytes = new Uint8Array(2 * total);
    let i = 0;
    for (const row of rows) {
        row.forEach((v, f) => {
            const at = k => (k < 0 ? 0 : row[k]), change = v - 2 * at(f - 1) + at(f - 2), whole = change < 0 ? -2 * change - 1 : 2 * change;
            bytes[i] = whole & 255;
            bytes[total + i++] = whole >> 8;
        });
    }
    return openTracks({hz: 60, frames: rows[0].length, of}, bytes);
}

// Two things of two numbers each, and one of one. A frame is on screen one after it's drawn, so frame f is read at (f - 1) / 60.
const ROWS = [[0, 100, 2047, -2047, 5], [7, 7, 7, 7, 7], [-1, -2, -300, -301, 0], [2047, 0, 0, 0, -2047], [10, 20, 30, 40, 50]];
const tracks = stored({pair: [2, 2, 0.5], one: [1, 1, 2]}, ROWS), at = f => (f - 1) / 60;
for (let f = 0; f < 5; f++) {
    const got = readTracks(tracks, at(f));
    check(`frame ${f} comes back`, near(got.pair, ROWS.slice(0, 4).map(r => r[f] * 0.5)) && near(got.one, [ROWS[4][f] * 2]), JSON.stringify(got));
}
check('between two frames it is in between', near(readTracks(tracks, at(1.25)).pair, [(100 + 1947 * 0.25) * 0.5, 3.5, (-2 - 298 * 0.25) * 0.5, 0], 1e-4));
check('before the start it is the start', near(readTracks(tracks, -5).pair, readTracks(tracks, at(0)).pair));
check('past the end it is the end', near(readTracks(tracks, 500).pair, readTracks(tracks, at(4)).pair));
readTracks(tracks, at(3));
check('the same place is the same picture, wherever it came from', near(readTracks(tracks, at(1)).pair, ROWS.slice(0, 4).map(r => r[1] * 0.5)));

const trail = stored({pair: [2, 1, 0.5, 3]}, ROWS.slice(0, 2));
check('with its past: now, then a frame ago, then two', near(readTracks(trail, at(3.5)).pair, [(-2047 + 5) / 4, 3.5, 0, 3.5, (100 + 2047) / 4, 3.5], 1e-3), JSON.stringify(readTracks(trail, at(3.5)).pair));
check('before the start there is only the start', near(readTracks(trail, at(0)).pair, [0, 3.5, 0, 3.5, 0, 3.5]) && near(readTracks(trail, at(4)).pair.slice(0, 1), [2.5]));

check('only the ones asked for, if it has them', Object.keys(readTracks(tracks, 0, ['one', 'none'])).join() === 'one');

check('data that was cut short is no tracks', openTracks({hz: 60, frames: 5, of: {pair: [2, 2, 1]}}, new Uint8Array(39)) === null);
check('nothing is no tracks', openTracks({}, []) === null);

check('the still field is a field', isField(STILL, STILL));
check('other tracks are not', !isField(readTracks(tracks, 0), STILL));
const other = Object.fromEntries(Object.entries(STILL).map(([k, v]) => [k, v.map(x => x + 1)]));
check('half way to another field', near(blendFields(STILL, other, 0.5).shape, STILL.shape.map(x => x + 0.5)) && isField(blendFields(STILL, other, 0.5), STILL));
const lead = (there, x) => ({...STILL, there: [there], lead: [x, x, x, x]});
check('a lead that begins or ends does it in place', near(blendFields(lead(0, 0.5), lead(1, 0.9), 0.3).lead, lead(1, 0.9).lead) && near(blendFields(lead(1, 0.9), lead(0, 0.5), 0.3).lead, lead(1, 0.9).lead));
check('one lead becomes another on the way', near(blendFields(lead(1, 0.5), lead(1, 0.9), 0.5).lead, lead(1, 0.7).lead));

print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
