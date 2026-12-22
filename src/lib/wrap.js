// Where a lyric line may wrap. Pango may break after a hyphen inside a word, which splits one sung word ("uh-uh")
// over two lines; lyrics never want that, so those breaks are taken out in the markup itself. Everything that lays a
// line out (its rows' heights, where its words go, the text drawn) then wraps it the same way.

const HYPHEN = /^[-\u2010\u2011]$/;   // hyphen-minus, hyphen, non-breaking hyphen
const SPACE = /^\s$/;
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// pieces: [{text, open, close}], the line's text in order, each piece in its own span (`open`, `close`: its tags).
// Returns the markup with no break after a hyphen that has a word character on both sides. Adds no text, so byte
// offsets into the line stay what they were.
export function wrapMarkup(pieces) {
    const chars = [];
    pieces.forEach((p, i) => {
        for (const ch of p.text)
            chars.push({ch, i, glue: -1});
    });
    // A span with allow_breaks="false" over the hyphen and the letter after it takes out the break between them.
    let id = 0;
    for (let j = 2; j < chars.length; j++) {
        const a = chars[j - 2].ch, h = chars[j - 1].ch, b = chars[j].ch;
        if (HYPHEN.test(h) && !SPACE.test(a) && !HYPHEN.test(a) && !SPACE.test(b) && !HYPHEN.test(b)) {
            chars[j - 1].glue = id;
            chars[j].glue = id++;
        }
    }
    let out = '', glue = -1, k = 0;
    while (k < chars.length) {
        const {i, glue: g} = chars[k];
        let text = '';
        while (k < chars.length && chars[k].i === i && chars[k].glue === g)
            text += chars[k++].ch;
        if (g !== glue) {
            if (glue >= 0)
                out += '</span>';
            if (g >= 0)
                out += '<span allow_breaks="false">';
            glue = g;
        }
        out += `${pieces[i].open}${esc(text)}${pieces[i].close}`;
    }
    if (glue >= 0)
        out += '</span>';
    return out;
}
