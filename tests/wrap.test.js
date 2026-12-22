// gjs -m tests/wrap.test.js  — lyric lines never wrap inside a hyphenated word, and the glue changes no text.
import GLib from 'gi://GLib';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import {wrapMarkup} from '../src/lib/wrap.js';

let failed = 0, passed = 0;
const eq = (name, got, want) => {
    if (JSON.stringify(got) === JSON.stringify(want)) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
};

const span = text => ({text, open: '<span>', close: '</span>'});
const words = s => s.split(/(?<= )/).map(span);
const textOf = markup => Pango.parse_markup(markup, -1, '\0')[2];

// The glue goes over the hyphen and the letter after it, also when they're in different pieces.
eq('glue inside a piece', wrapMarkup([span('uh-uh')]),
    '<span>uh</span><span allow_breaks="false"><span>-u</span></span><span>h</span>');
eq('glue across pieces', wrapMarkup([span('uh-'), span('uh')]),
    '<span>uh</span><span allow_breaks="false"><span>-</span><span>u</span></span><span>h</span>');
eq('a dash between words is left alone', wrapMarkup([span('so - what')]), '<span>so - what</span>');
eq('nor one that ends a word', wrapMarkup([span('pre- and post')]), '<span>pre- and post</span>');
eq('nor a double hyphen', wrapMarkup([span('a--b')]), '<span>a--b</span>');
eq('escapes text', wrapMarkup([span('R&B <3')]), '<span>R&amp;B &lt;3</span>');

// No text added or lost, so byte offsets into the line (where each word's runs go) stay what they were.
for (const line of ["I don't wanna talk to your best friend, uh-uh", 'twenty-one-year-old', 'ça-va-très-bien', 'no hyphens'])
    eq(`text kept: ${line}`, textOf(wrapMarkup(words(line))), line);

// Laid out at a range of widths and screen scales, the way lyricsView lays out a line, "uh-uh" never splits.
const map = PangoCairo.FontMap.new();
const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
map.add_font_file(`${here}/../src/fonts/GoogleSansFlex[ROND,opsz,slnt,wdth,wght].ttf`);
const ctx = map.create_context();
function lines(markup, width, rs) {
    const l = Pango.Layout.new(ctx);
    l.set_wrap(Pango.WrapMode.WORD_CHAR);
    l.set_width(Math.round(width * rs * Pango.SCALE));
    l.set_markup(`<span font_desc="Google Sans Flex 32px @wght=860,wdth=100">${markup}</span>`, -1);
    const a = l.get_attributes() ?? new Pango.AttrList();
    a.insert(Pango.attr_scale_new(rs));
    l.set_attributes(a);
    const t = new TextEncoder().encode(l.get_text()), dec = new TextDecoder();
    return l.get_lines_readonly().map(x => dec.decode(t.slice(x.start_index, x.start_index + x.length)));
}
const line = "I don't wanna talk to your best friend, uh-uh";
let splits = 0, without = 0, n = 0;
for (let w = 200; w <= 700; w += 2.5) {
    for (const rs of [1, 1.25, 1.5, 2]) {
        n++;
        if (lines(wrapMarkup(words(line)), w, rs).some(s => /uh-$/.test(s)))
            splits++;
        if (lines(words(line).map(p => `${p.open}${p.text}${p.close}`).join(''), w, rs).some(s => /uh-$/.test(s)))
            without++;
    }
}
eq(`"uh-uh" stays whole at ${n} widths and scales`, splits, 0);
eq('(and Pango would split it without the glue)', without > 0, true);
// Too narrow for the word itself, it still breaks somewhere rather than overflow.
eq('a word wider than the line still wraps', lines(wrapMarkup(words('uh-uh-uh-uh-uh-uh')), 60, 1).length > 1, true);

print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
