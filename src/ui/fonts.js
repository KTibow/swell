// The lyric font. Google Sans Flex ships with the extension (SIL Open Font License, fonts/OFL.txt) and is added to the
// shell's own font map, so it works without being installed. Its variable axes (weight, width, roundness, slant, optical
// size) are set per span in Pango markup: "@wght=700,wdth=90". St's CSS can't reach them.
//
// Pango can add a font file to a font map but not take one out, so it stays until the shell restarts. If it can't be
// loaded (an older Pango, a missing file), the lyrics use the interface font and only the weight changes.
import Gio from 'gi://Gio';

export const FLEX = 'Google Sans Flex';
const FILE = 'fonts/GoogleSansFlex[ROND,opsz,slnt,wdth,wght].ttf';

let flex = null, flexPath = null;

export function loadFlex(extDir) {
    if (flex !== null)
        return flex;
    flex = false;
    try {
        const map = global.stage.get_pango_context().get_font_map();
        const has = () => map.list_families().some(f => f.get_name() === FLEX);
        if (!has() && typeof map.add_font_file === 'function') {
            const path = extDir.get_child(FILE).get_path();
            if (Gio.File.new_for_path(path).query_exists(null)) {
                map.add_font_file(path);
                flexPath = path;
            }
        }
        flex = has();
    } catch (e) {
        console.warn(`Swell: lyric font: ${e.message}`);
    }
    return flex;
}

export const hasFlex = () => flex === true;

// A font map of our own (wordFonts.js) sees the font file added to the shell's on some Pango versions (1.56), not on
// others (1.57, GNOME 50), so it's added there too when missing.
export function addFlexTo(map) {
    try {
        if (flexPath && !map.list_families().some(f => f.get_name() === FLEX))
            map.add_font_file(flexPath);
    } catch (e) {
        console.warn(`Swell: lyric font: ${e.message}`);
    }
}

// Pango's stretch names by the width they stand for (percent of normal), for the nearest to a width axis value.
const STRETCH = [[50, 'Ultra-Condensed'], [62.5, 'Extra-Condensed'], [75, 'Condensed'], [87.5, 'Semi-Condensed'],
    [100, ''], [112.5, 'Semi-Expanded'], [125, 'Expanded'], [150, 'Extra-Expanded']];
const stretchName = wdth => STRETCH.reduce((a, b) => (Math.abs(b[0] - wdth) < Math.abs(a[0] - wdth) ? b : a))[1];

// A Pango font description for a span. f: {size (px), wght, wdth, rond, slnt, opsz}. Axis values are rounded, so the
// same look always gives the same string and callers can skip relayout when nothing changed.
//
// The axes only reach Google Sans Flex. Letters it doesn't have (Cyrillic, Greek, CJK, emoji, a lookalike letter
// mid-word) come from a fallback font, which never saw them: it stayed at its regular face while the word around it
// went heavy and narrow, so an all-Cyrillic line didn't animate at all and a stray letter showed thin inside a bold
// word. The same weight and the nearest stretch as plain Pango properties pick the fallback's matching faces (its Bold,
// its Condensed), or set its own axes if it's variable. Flex itself draws the same either way: its axes win. Cantarell,
// GNOME's own font, is asked for next: it's variable in weight and has Cyrillic and Greek, so those letters thicken as
// smoothly as the rest instead of stepping from one static face to the next (it has no width axis; the drawn word's
// small horizontal fit takes up some of that). Where it's missing, fontconfig's fallback carries on as before.
const FAMILY = `${FLEX},Cantarell`;
// noStretch: the width axis only keeps the word's width (the collapsed pill trades it against weight), which a
// fallback font's condensed face shouldn't copy.
export function fontDesc(f, noStretch = false) {
    if (!hasFlex())
        return `${Math.round(f.size)}px`;
    const wght = Math.round(Math.min(1000, Math.max(1, f.wght))), wdth = Math.round(Math.min(151, Math.max(25, f.wdth ?? 100)));
    const stretch = noStretch ? '' : stretchName(wdth);
    const axes = [`wght=${wght}`, `wdth=${wdth}`];
    if (f.rond)
        axes.push(`ROND=${Math.round(Math.min(100, Math.max(0, f.rond)))}`);
    if (f.slnt)
        axes.push(`slnt=${Math.max(-10, Math.min(0, f.slnt)).toFixed(1)}`);
    axes.push(`opsz=${Math.round(Math.min(144, Math.max(6, f.opsz ?? f.size)))}`);
    return `${FAMILY}${stretch ? ` ${stretch}` : ''} weight=${wght} ${Math.round(f.size * 2) / 2}px @${axes.join(',')}`;
}

// Opening tag for white text in that font. Without the bundled font, weight goes through the ordinary attribute.
// extra: more span attributes, say ' line_height="0.92"'.
export function fontSpan(f, extra = '') {
    const weight = hasFlex() ? '' : ` font_weight="${Math.round(Math.min(900, Math.max(100, f.wght)) / 100) * 100}"`;
    return `<span foreground="#ffffff" font_desc="${fontDesc(f)}"${weight}${extra}>`;
}

export const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
