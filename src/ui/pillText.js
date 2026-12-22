// The collapsed pill's text in Google Sans Flex. This is where most of the lyrics get read, so the word being sung shows
// here too: words still to come wait light and squarer; the sung word fills out heavy and fully round, then eases back
// to the sung setting once it's over. It also rises half a pixel while it's sung, too little to see as a hop: it's
// felt more than seen, and only works because the pill draws its text at fractions of a pixel (pillLine.js, which
// also keeps the baseline where it was when part of the line rises). Rise is in device pixels, so the markup takes the
// label's resource scale, rs.
//
// The pill is one line, centred or panned through, so a word that got wider would push every word after it and move
// the whole line. Weight here trades against width instead (heavier and narrower, like a grade axis): each word keeps
// the width it has at rest. Only a word that's really held gets wider, less than in the card's stretch style, for as
// long as it's held; it keeps that width afterwards, so the line grows with the voice and never shrinks back.
import {holds, runsOf, wordEnd, wordIndexAt} from '../lib/lyricsModel.js';
import {esc, fontDesc, hasFlex} from './fonts.js';

export const PILL_SIZE = 13;
const REST = {wght: 480, rond: 40, alpha: 55};
const SUNG = {wght: 680, rond: 100, alpha: 100};
const PEAK = 820;
const RELEASE_MS = 320;
const LIFT = 0.5;          // logical px the sung word rises
const LIFT_MS = 260;       // how long it takes to rise

// Width axis that keeps Google Sans Flex's advance at what it is at REST's weight, by weight (measured on running
// text at the pill's optical size, within about half a percent).
const KEEP = [[400, 102.5], [440, 100.9], [480, 100], [520, 98.1], [560, 95.1], [600, 93.1], [640, 90.1], [680, 87.3],
    [720, 85.2], [760, 81.1], [800, 77.4], [840, 75], [880, 70.4]];
function keepWidth(wght) {
    if (wght <= KEEP[0][0])
        return KEEP[0][1];
    for (let i = 1; i < KEEP.length; i++) {
        const [w1, d1] = KEEP[i], [w0, d0] = KEEP[i - 1];
        if (wght <= w1)
            return d0 + (d1 - d0) * (wght - w0) / (w1 - w0);
    }
    return KEEP[KEEP.length - 1][1];
}

// Held words: how much wider the most held one gets, in units of how wide a word looks (the width axis above 100; below
// it a unit widens about 0.4 as much), and how held a word has to be before it widens at all.
const WIDEN = 34, HELD = 0.2;
const VW = 0.4;
const widen = (wdth, by) => {
    const v = (wdth >= 100 ? wdth : 100 - (100 - wdth) * VW) + by;
    return v >= 100 ? v : 100 - (100 - v) / VW;
};

const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOut = x => 1 - (1 - x) ** 3;
const easeInOut = x => x * x * (3 - 2 * x);
// Steps, so the markup (and the line's layout) only changes when it shows. Glyphs are placed to the subpixel
// (pillLine.js), so a step is a fraction of a pixel's change in any word's width.
const step = (x, n) => Math.round(x / n) * n;

// A lift in Pango units of device pixels, in quarter-pixel steps: cairo places glyphs to a quarter of a pixel, so
// anything finer would be a new layout and a repaint that look the same.
const liftUnits = (lift, rs) => Math.round(lift * rs * 4) * 256;

function span(text, wght, rond, alpha, rise = 0, wide = 0) {
    wght = step(wght, 10);
    const desc = fontDesc({size: PILL_SIZE, wght, wdth: wide ? widen(keepWidth(wght), wide) : keepWidth(wght), rond: step(rond, 5), opsz: PILL_SIZE}, true);
    return `<span font_desc="${desc}" alpha="${Math.max(1, step(alpha, 5))}%"${rise ? ` rise="${rise}"` : ''}>${esc(text)}</span>`;
}

// t < 0, or a line without word timing: the whole line in the sung setting.
// lift: false with reduced motion, which keeps the weight but not the lift or the widening.
// room: how much of the widening there's room for, 0..1 (see pillLineFit).
export function pillLineMarkup(line, t, lineMarkup, rs = 1, lift = true, room = 1) {
    if (!hasFlex())
        return lineMarkup(line, t);
    const words = t >= 0 ? line.words : null;
    const wi = words ? wordIndexAt(line, t) : -1;
    let out = '';
    for (const r of runsOf(line)) {
        let wght = SUNG.wght, rond = SUNG.rond, alpha = SUNG.alpha, rise = 0, wide = 0;
        if (words && r.word > wi) {
            ({wght, rond, alpha} = REST);
        } else if (words && r.word >= 0) {
            // The word being sung, or one just sung still easing back (the next can start before it has).
            const w = words[r.word];
            const end = wordEnd(line, r.word);
            const u = easeOut(clamp01((t - w.t) / Math.max(120, Math.min(350, end - w.t))));
            const back = clamp01((t - end) / RELEASE_MS);
            wght = lerp(lerp(REST.wght, PEAK, u), SUNG.wght, back);
            rond = lerp(REST.rond, SUNG.rond, u);
            alpha = lerp(REST.alpha, SUNG.alpha, u);
            rise = lift && back < 1 ? liftUnits(LIFT * easeInOut(clamp01((t - w.t) / LIFT_MS)) * (1 - easeInOut(back)), rs) : 0;
            const held = lift ? clamp01(((holds(line)[r.word] ?? 0) - HELD) / (1 - HELD)) : 0;
            wide = room * WIDEN * held * (1 - (1 - clamp01((t - w.t) / (end - w.t))) ** 2);
        }
        out += span(r.text, wght, rond, r.back ? alpha * 0.62 : alpha, rise, wide);
    }
    return out;
}

// How a line will end up: {width, room}. width is how wide it is once it's all sung, so it can be placed for that from
// the start; room holds the widening back when it would push a line that fits out of the pill. measure: markup -> px.
export function pillLineFit(line, measure, space, lineMarkup, rs, lift) {
    const at = room => measure(pillLineMarkup(line, Infinity, lineMarkup, rs, lift, room));
    const plain = at(0), full = at(1);
    if (full <= space || plain >= space || full - plain < 0.5)
        return {width: full, room: 1};
    const room = (space - plain) / (full - plain) * 0.97;
    return {width: Math.min(space, at(room)), room};
}

// Title and artist when there's no line to show.
export function pillTitleMarkup(title, artist) {
    if (!hasFlex())
        return artist ? `${esc(title)}<span alpha="62%" weight="normal">  ${esc(artist)}</span>` : esc(title);
    const t = span(title, 640, 60, 100);
    return artist ? `${t}${span(`  ${artist}`, 440, 60, 62)}` : t;
}
