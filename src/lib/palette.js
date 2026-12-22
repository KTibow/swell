// Album art -> the background's colours and the GNOME accent. Pure JS: fed GdkPixbuf pixels in the shell, plain arrays in tests.

const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
const LINEAR = Float64Array.from({length: 256}, (_, i) => (i <= 10 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
const toByte = x => {
    x = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, x)) * 255);
};

export function rgb2lab(R, G, B) {
    const r = LINEAR[R], g = LINEAR[G], b = LINEAR[B];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}

function lab2lin(L, a, b) {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
}

const D = Math.PI / 180;
const wrap = h => ((h % 360) + 360) % 360;
const hd = (a, b) => {
    const d = wrap(b - a);
    return d > 180 ? d - 360 : d;
};
const ss = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
};

const MIN_SCORE = 0.004; // below this the art counts as achromatic

// px: flat bytes; channels 3 or 4; stride bytes per row.
export function analyse(px, w, h, channels = 4, stride = w * channels) {
    const step = Math.max(1, Math.floor(Math.sqrt(w * h / 6000)));
    const P = [];
    for (let y = 0; y < h; y += step) {
        for (let x = 0; x < w; x += step) {
            const i = y * stride + x * channels;
            if (channels === 4 && px[i + 3] < 128)
                continue;
            const [L, a, b] = rgb2lab(px[i], px[i + 1], px[i + 2]);
            const C = Math.hypot(a, b);
            // how much this pixel counts as "colour": grey and near-black/near-white pixels count for nothing
            const wt = ss(0.03, 0.1, C) * ss(0.12, 0.28, L);
            P.push({L, a, b, C, h: wrap(Math.atan2(b, a) / D), w: wt});
        }
    }
    const N = P.length || 1;
    // greedy hue clustering: find the 40-degree window with the best score, take it, repeat
    const clusters = [];
    const used = new Uint8Array(N);
    for (let k = 0; k < 4; k++) {
        const bins = new Float64Array(72), binsC = new Float64Array(72);
        P.forEach((p, i) => {
            if (used[i] || !p.w)
                return;
            const bi = Math.floor(p.h / 5) % 72;
            bins[bi] += p.w;
            binsC[bi] += p.w * p.C;
        });
        let best = -1, bc = 0;
        for (let c = 0; c < 72; c++) {
            let s = 0, sc = 0;
            for (let j = -4; j <= 4; j++) {
                const q = (c + j + 72) % 72;
                s += bins[q];
                sc += binsC[q];
            }
            const prop = s / N, mc = s ? sc / s : 0, score = Math.sqrt(prop) * mc;
            if (score > best) {
                best = score;
                bc = c;
            }
        }
        if (best < MIN_SCORE * 0.5)
            break;
        const hc = bc * 5 + 2.5;
        let sw = 0, sa = 0, sb = 0, sL = 0;
        const Cs = [];
        P.forEach((p, i) => {
            if (used[i] || Math.abs(hd(hc, p.h)) > 30)
                return;
            used[i] = 1;
            if (!p.w)
                return;
            const ww = p.w * p.C;
            sw += ww;
            sa += ww * p.a;
            sb += ww * p.b;
            sL += ww * p.L;
            Cs.push(p.C);
        });
        if (!sw)
            continue;
        Cs.sort((x, y) => x - y);
        clusters.push({
            h: wrap(Math.atan2(sb / sw, sa / sw) / D), L: sL / sw, C: Cs[Math.floor(Cs.length * 0.8)],
            score: best, cover: Cs.length / N,
        });
    }
    // overall tint of the image (for achromatic art) and how dark it is
    let ta = 0, tb = 0, tL = 0;
    P.forEach(p => {
        ta += p.a;
        tb += p.b;
        tL += p.L;
    });
    return {clusters, tint: {a: ta / N, b: tb / N, L: tL / N}};
}

// What a person sees first: how much of the cover a hue covers, times how colourful it is there. The clusters are
// ranked by a score that favours chroma, so a small vivid accent can outrank a paler colour that fills the cover
// (dark red girders on a pale blue sea). When another cluster's presence is at least twice the top one's, that cluster
// leads: it sets the body and the heavy colour, and the vivid one stays in the swell as the bright colour.
const presence = c => c.cover * c.C;
function leading(clusters) {
    const top = clusters[0];
    if (!top)
        return null;
    let best = null;
    for (const c of clusters.slice(1)) {
        if (presence(c) >= 2 * presence(top) && c.cover >= 0.12 && Math.abs(hd(top.h, c.h)) >= 40 && (!best || presence(c) > presence(best)))
            best = c;
    }
    return best;
}

// ----- the background's bands --------------------------------------------------------------------------------------------
// The field is drawn in five flat colours of one hue, dark to light, and the lead's hills in five of the cover's second hue, if it
// really has one. Hues are in radians here and only turned into degrees where a rule names a colour.
const BINS = 720;
const binHue = i => (i + 0.5) / BINS * 2 * Math.PI - Math.PI;
const percentile = (sorted, p) => {
    const x = (sorted.length - 1) * p / 100, i = Math.floor(x), j = Math.min(i + 1, sorted.length - 1);
    return sorted[i] + (sorted[j] - sorted[i]) * (x - i);
};
// The hue, looked for every `step`, that most weight is near.
function peak(weights, step) {
    let best = -Infinity, at = 0;
    for (let h = -Math.PI; h < Math.PI; h += step) {
        let sum = 0;
        for (let i = 0; i < BINS; i++) {
            if (weights[i])
                sum += weights[i] * Math.exp(18 * (Math.cos(binHue(i) - h) - 1));
        }
        if (sum > best) {
            best = sum;
            at = h;
        }
    }
    return at;
}

// The one or two hues that are really on the cover, each with its chroma: {hues: [[hue, chroma], ...]}. On a grey cover there are none, and
// `grey` is the faint tint it has instead.
export function coverHues(px, w, h, channels = 4, stride = w * channels) {
    const A = new Float32Array(w * h), B = new Float32Array(w * h), C = new Float32Array(w * h), L = new Float32Array(w * h);
    let n = 0, meanA = 0, meanB = 0, coloured = 0, most = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * stride + x * channels;
            if (channels === 4 && px[i + 3] < 128)
                continue;
            const [l, a, b] = rgb2lab(px[i], px[i + 1], px[i + 2]);
            L[n] = l;
            A[n] = a;
            B[n] = b;
            C[n] = Math.hypot(a, b);
            meanA += a;
            meanB += b;
            coloured += C[n] > 0.039 ? 1 : 0;
            most = Math.max(most, C[n]);
            n++;
        }
    }
    if (!n)
        return {hues: [], grey: [0, 0]};
    const near = (i, hue) => (A[i] * Math.cos(hue) + B[i] * Math.sin(hue)) / (C[i] || 1);   // cosine of the angle between them
    const bins = fn => {
        const out = new Float64Array(BINS);
        for (let i = 0; i < n; i++) {
            const v = fn(i);
            if (v > 0)
                out[Math.min(BINS - 1, Math.floor((Math.atan2(B[i], A[i]) + Math.PI) / (2 * Math.PI) * BINS))] += v;
        }
        return out;
    };
    // Among the pixels `fn` takes: how many, the chroma of most of them (percentile p), its mean and sum, and their hue.
    const among = (fn, p) => {
        const c = [];
        let a = 0, b = 0, sum = 0;
        for (let i = 0; i < n; i++) {
            if (!fn(i))
                continue;
            c.push(C[i]);
            a += A[i];
            b += B[i];
            sum += C[i];
        }
        c.sort((x, y) => x - y);
        return {share: c.length / n, chroma: c.length ? percentile(c, p) : 0, mean: c.length ? sum / c.length : 0, sum, hue: Math.atan2(b, a)};
    };
    const weight = i => Math.max(C[i] - 0.008, 0) ** 1.8;
    const cap = Math.max(among(() => true, 98).chroma, most * 0.74);
    if (coloured / n < 0.035 || cap < 0.045) {
        const cool = among(i => C[i] > 0.010 && L[i] > 0.3 && near(i, 62 * D) < 0.6, 75);   // a tint that is really there, and isn't brown
        return {hues: [], grey: cool.share > 0.04 ? [Math.min(1.35 * cool.chroma, 0.034), cool.hue]
            : [Math.min(0.012, among(() => true, 50).chroma), Math.atan2(meanB, meanA)]};
    }
    const rough = peak(bins(weight), 0.095);
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) {
        const u = weight(i) * Math.exp(13 * (near(i, rough) - 1)) / (C[i] || 1);
        a += u * A[i];
        b += u * B[i];
    }
    const main = Math.atan2(b, a), hues = [[main, among(i => C[i] > 0.034 && near(i, main) > 0.91, 84).chroma || cap]];
    const elsewhere = i => C[i] > 0.034 && near(i, main) < 0.35;
    const other = peak(bins(i => (elsewhere(i) ? C[i] : 0)), 0.07);
    const second = among(i => elsewhere(i) && near(i, other) > 0.91, 84);
    if (second.share > 0.015 && second.mean > 0.047 && second.sum > 0.006 * among(i => C[i] > 0.034, 50).sum)
        hues.push([second.hue, second.chroma]);
    return {hues};
}

const lin = (L, c, h) => lab2lin(L, c * Math.cos(h), c * Math.sin(h));
const luminance = rgb => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
const screen = rgb => rgb.map(x => Math.min(1, Math.max(0, x)));

// The most chroma a screen can show at this lightness and hue.
function room(L, h) {
    let lo = 0, hi = 0.4;
    for (let i = 0; i < 14; i++) {
        const c = (lo + hi) / 2;
        if (lin(L, c, h).every(x => x >= -1e-4 && x <= 1.0001))
            lo = c;
        else
            hi = c;
    }
    return lo;
}

// One material: chroma falls with lightness, is never more than the cover's own, and stays clear of the edge of what a screen can show.
// Dulled orange is brown and dulled gold is khaki, so those may go closer to the edge.
function paint(L, chroma, deg, top = 0.5) {
    const h = deg * D, r = room(L, h), l = Math.min(L, top), d = wrap(deg);
    const most = Math.max((d > 25 && d < 135 ? 0.88 : 0.75) * r, Math.min(0.93 * r, 0.155 * l));
    return screen(lin(L, Math.min(chroma * l / 0.5, most), h));
}
const tint = (L, chroma, h) => screen(lin(L, chroma * (Math.min(L, 0.5) / 0.5) ** 0.6, h));

const STEPS = [0.165, 0.27, 0.375, 0.48], LIGHT = 0.76;
const MOST_LIGHT = 0.295;   // luminance of the lightest band: white text on it keeps a contrast of 3 to 1, (1 + .05) / (.295 + .05)
const lightest = make => {
    let L = LIGHT;
    while (luminance(make(L)) > MOST_LIGHT)
        L -= 0.005;
    return make(L);
};

// {one, two}: the main hue's five colours and the second's, sRGB from 0 to 1. The same five when there's no second hue.
export function bands({hues, grey}) {
    const out = five => five.map(rgb => rgb.map(x => toByte(x) / 255));
    if (!hues.length) {
        const make = L => tint(L, ...grey), five = out([...STEPS.map(make), lightest(make)]);
        return {one: five, two: five};
    }
    let one = [wrap(hues[0][0] / D), hues[0][1]], two = hues[1] ? [wrap(hues[1][0] / D), hues[1][1]] : one;
    // Gold and orange don't darken well: the other hue takes the large dark parts.
    const gold = d => d > 40 && d < 112;
    if (gold(one[0]) && !gold(two[0]) && hues[1])
        [one, two] = [two, one];
    // A dark orange is turned a little to red, so that it isn't brown.
    const five = ([d, c]) => out([...STEPS.map((L, k) => paint(L, c, d + (d > 25 && d < 80 ? -12 * (1 - k / 4) : 0))), lightest(L => paint(L, c, d, 0.62))]);
    return {one: five(one), two: five(two)};
}

export const blendBands = (a, b, t) => ({one: a.one.map((rgb, i) => mix(rgb, b.one[i], t)), two: a.two.map((rgb, i) => mix(rgb, b.two[i], t))});
export const defaultBands = () => bands({hues: [], grey: [0.02, 255 * D]});

// ----- GNOME accent ----------------------------------------------------------------------------------------------
// libadwaita's accent colours, so "nearest" means nearest to what the user will actually see.
const ACCENTS = {
    blue: [0x35, 0x84, 0xe4], teal: [0x21, 0x90, 0xa4], green: [0x3a, 0x94, 0x4a], yellow: [0xc8, 0x88, 0x00],
    orange: [0xed, 0x5b, 0x00], red: [0xe6, 0x2d, 0x42], pink: [0xd5, 0x61, 0x99], purple: [0x91, 0x41, 0xac],
};
const ACCENT_LCH = Object.fromEntries(Object.entries(ACCENTS).map(([k, [r, g, b]]) => {
    const [L, a, B] = rgb2lab(r, g, b);
    return [k, {L, C: Math.hypot(a, B), h: wrap(Math.atan2(B, a) / D)}];
}));

// A hue's distance to an accent: mostly angle; lightness only to split neighbours like yellow vs orange.
function accentDistance(c, name) {
    const A = ACCENT_LCH[name];
    return Math.abs(hd(c.h, A.h)) / 30 + 0.8 * Math.abs(Math.min(c.L, 0.85) - A.L) * ss(0.02, 0.12, c.C);
}

// Averaging all pixels and rounding the HSL hue lands on muddy mid-hues on art with two strong colours, and on a
// dark cover with a small bright logo it gives slate. Here the dominant *cluster* picks, by chroma and coverage,
// measured in OKLCH where equal angles look equally far apart.
export function pickAccent({clusters}, previous = null) {
    const top = clusters[0];
    const colour = clusters.reduce((s, c) => s + c.cover, 0);
    if (!top || top.score < 0.012 || colour < 0.035 || top.C < 0.035)
        return 'slate';
    // the art has real colour; its hue is the one that leads, as for the card
    const lead = leading(clusters) ?? top;
    if (lead.C < 0.035)
        return 'slate';
    const ranked = Object.keys(ACCENTS).map(n => [n, accentDistance(lead, n)]).sort((a, b) => a[1] - b[1]);
    const [best, d0] = ranked[0];
    // Stickiness: if the current accent is about as good, keep it. Fewer theme rebuilds, less flicker.
    if (previous && previous !== best) {
        const prev = ranked.find(r => r[0] === previous);
        if (prev && prev[1] < d0 + 0.08)
            return previous;
    }
    return best;
}
