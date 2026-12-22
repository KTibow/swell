// gjs -m tests/palette.test.js  — accent picking on synthetic covers, compared with averaging the pixels, and the background's bands.
import {analyse, bands, coverHues, pickAccent, rgb2lab} from '../src/lib/palette.js';

let failed = 0, passed = 0;
const eq = (name, got, want) => {
    const ok = Array.isArray(want) ? want.includes(got) : got === want;
    if (ok) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name}: got ${got}, want ${want}`);
    }
};

// Paints a 64x64 RGBA cover from [[r,g,b], share] stripes.
function cover(parts) {
    const px = new Uint8Array(64 * 64 * 4);
    let y = 0;
    for (const [c, share] of parts) {
        const rows = Math.round(share * 64);
        for (let r = 0; r < rows && y < 64; r++, y++) {
            for (let x = 0; x < 64; x++) {
                const i = (y * 64 + x) * 4;
                px[i] = c[0];
                px[i + 1] = c[1];
                px[i + 2] = c[2];
                px[i + 3] = 255;
            }
        }
    }
    return px;
}
const A = parts => analyse(cover(parts), 64, 64);
const averagedAccent = parts => {
    // Averages the pixels and takes the nearest hue, for the comparison table in docs/DETAILS.md
    let r = 0, g = 0, b = 0, n = 0;
    for (const [c, s] of parts) {
        r += c[0] * s;
        g += c[1] * s;
        b += c[2] * s;
        n += s;
    }
    r /= n * 255;
    g /= n * 255;
    b /= n * 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
    let h = 0, sat = 0;
    if (max !== min) {
        const d = max - min;
        sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        h *= 60;
    }
    if (sat * 100 < 15 || l * 100 < 15 || l * 100 > 90)
        return 'slate';
    const presets = {red: 0, orange: 30, yellow: 50, green: 120, teal: 170, blue: 210, purple: 280, pink: 330};
    let best = 'red', bd = 1e9;
    for (const [k, v] of Object.entries(presets)) {
        const d = Math.min(Math.abs(h - v), 360 - Math.abs(h - v));
        if (d < bd) {
            bd = d;
            best = k;
        }
    }
    return best;
};

const CASES = [
    ['solid red', [[[220, 40, 50], 1]], 'red'],
    ['solid blue', [[[40, 110, 230], 1]], 'blue'],
    ['navy', [[[24, 44, 110], 1]], 'blue'],
    ['teal', [[[20, 140, 150], 1]], 'teal'],
    ['forest', [[[30, 110, 60], 1]], 'green'],
    ['gold', [[[210, 160, 30], 1]], ['yellow', 'orange']],
    ['brown', [[[120, 70, 30], 1]], 'orange'],
    ['magenta', [[[200, 60, 150], 1]], 'pink'],
    ['violet', [[[120, 60, 190], 1]], 'purple'],
    ['pure black', [[[5, 5, 5], 1]], 'slate'],
    ['pure white', [[[250, 250, 250], 1]], 'slate'],
    ['mid grey', [[[128, 128, 128], 1]], 'slate'],
    ['warm grey paper', [[[210, 205, 195], 1]], 'slate'],
    ['b&w photo', [[[20, 20, 20], 0.5], [[230, 230, 230], 0.5]], 'slate'],
    // the point of clustering:
    ['black with a red logo', [[[10, 10, 10], 0.85], [[220, 30, 40], 0.15]], 'red'],
    ['white with a blue band', [[[245, 245, 245], 0.8], [[30, 90, 220], 0.2]], 'blue'],
    ['half red half blue', [[[220, 40, 50], 0.5], [[40, 110, 230], 0.5]], ['red', 'blue']],
    ['mostly dull grey, vivid green accent', [[[120, 120, 120], 0.8], [[40, 200, 80], 0.2]], 'green'],
    ['tiny speck of colour on grey', [[[120, 120, 120], 0.985], [[220, 40, 50], 0.015]], 'slate'],
];
print('cover                                  ours     averaged');
for (const [name, parts, want] of CASES) {
    const got = pickAccent(A(parts));
    print(`${name.padEnd(38)} ${got.padEnd(8)} ${averagedAccent(parts)}`);
    eq(name, got, want);
}

// stickiness: an in-between hue keeps the current accent rather than flipping
const between = A([[[60, 95, 220], 1]]);
eq('sticky keeps blue', pickAccent(between, 'blue'), 'blue');

// "Curses" by acloudyskye: a pale grey-blue sea that fills the cover, crossed by thin dark-red girders. The sea leads.
eq('pale sea, red girders: accent not red', pickAccent(A([[[149, 164, 170], 0.6], [[128, 158, 166], 0.34], [[140, 70, 74], 0.06]])) !== 'red', true);

// ----- the background's bands
const B = parts => bands(coverHues(cover(parts), 64, 64));
const light = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const linear = x => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const hueOf = c => {
    const [, a, b] = rgb2lab(...c.map(x => Math.round(x * 255)));
    return (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
};
const apart = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const near = (c, rgb, tol) => apart(hueOf(c), hueOf(rgb.map(x => x / 255))) < tol;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const [name, parts] of CASES) {
    const b = B(parts);
    for (const five of [b.one, b.two]) {
        const l = five.map(light);
        eq(`${name}: five bands, dark to light`, five.length === 5 && l.every((x, i) => !i || x > l[i - 1]), true);
        eq(`${name}: white text on the lightest keeps 3 to 1`, 1.05 / (l[4] + 0.05) >= 2.99, true);
    }
}
{
    const blue = [30, 90, 220], red = [220, 40, 50], gold = [210, 160, 30], navy = [24, 44, 110];
    const one = B([[blue, 1]]);
    eq('one hue: shades of it', same(one.one, one.two) && one.one.slice(1).every(c => near(c, blue, 20)), true);
    const two = B([[blue, 0.7], [red, 0.3]]);
    eq('two hues: both are there', near(two.one[3], blue, 20) && near(two.two[3], red, 20), true);
    const swap = B([[gold, 0.7], [navy, 0.3]]);
    eq('gold and navy: the navy takes the dark parts', near(swap.one[3], navy, 20) && near(swap.two[3], gold, 25), true);
    const grey = B([[[20, 20, 20], 0.5], [[230, 230, 230], 0.5]]);
    eq('a grey cover stays grey', grey.one.every(c => Math.max(...c) - Math.min(...c) < 0.03), true);
}
print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
