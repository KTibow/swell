// The numbers the background is drawn from, over a whole song: made by prep (prep/swell_prep/tracks.py says how they're stored), read here at
// any time in it. What they are is up to whoever made them and to the look that draws them; nothing here knows.

const LEAD = 1 / 60;   // what's drawn now shows a frame later

// stored: a sidecar's analysis.tracks. bytes: its data, unzipped. Null if the two don't fit each other.
export function openTracks({hz, frames, of}, bytes) {
    const names = Object.entries(of ?? {});
    const rows = names.reduce((sum, [, [count, numbers]]) => sum + count * numbers, 0), total = rows * frames;
    if (!(hz > 0 && frames > 0 && rows > 0) || bytes.length !== 2 * total)
        return null;
    // Every number is how much its change changed since the frame before, small ones of either sign being small numbers; low bytes come first.
    const values = new Int16Array(total);
    for (let row = 0, i = 0; row < rows; row++) {
        for (let f = 0, value = 0, change = 0; f < frames; f++, i++) {
            const v = bytes[i] | bytes[total + i] << 8;
            change += v >> 1 ^ -(v & 1);
            value += change;
            values[i] = value;
        }
    }
    let at = 0;
    const tracks = {};
    for (const [name, [count, numbers, step, past = 1]] of names) {
        tracks[name] = {at, rows: count * numbers, step, past};
        at += count * numbers;
    }
    return {hz, frames, values, tracks};
}

// {name: every number of it, in a flat array} at `seconds` into the song, for those of the names it has. One that's wanted with its past has all
// of its numbers now, then all of them a frame earlier, and so on.
export function readTracks({hz, frames, values, tracks}, seconds, names = Object.keys(tracks)) {
    const x = Math.min(frames - 1, Math.max(0, (seconds + LEAD) * hz)), now = Math.floor(x), part = x - now;
    const out = {};
    for (const name of names.filter(n => n in tracks)) {
        const {at, rows, step, past} = tracks[name];
        out[name] = Array.from({length: rows * past}, (_, k) => {
            const first = (at + k % rows) * frames, i = now - Math.floor(k / rows), v = values[first + Math.max(0, i)];
            return (v + (values[first + Math.min(frames - 1, Math.max(0, i + 1))] - v) * part) * step;
        });
    }
    return out;
}
