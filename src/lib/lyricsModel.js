// LRC and Lyricsfile -> the one lyrics model the UI reads. Pure JS, no GI.
//
// A line is {t, end, text, words, vocal, chorus, rtl} in milliseconds. `words` tokens keep their own
// whitespace exactly as the source gave it, so "Dis" + "tant " rebuilds "Distant " with no invented spaces.

const VOCABLES = new Set(['ah', 'aah', 'ahh', 'oh', 'ooh', 'oo', 'ohh', 'mm', 'mmm', 'hm', 'hmm', 'yo', 'uh', 'huh',
    'la', 'na', 'da', 'yeah', 'ya', 'ay', 'ey', 'eh', 'woah', 'whoa', 'hey', 'ha', 'ooo']);

const wordsOf = x => x.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').replace(/'/g, '').split(/\s+/).filter(Boolean);

// Vocables (ah, oh, mm...) are sung texture, not words, and never count as chorus.
function isVocable(text) {
    const w = wordsOf(text);
    return w.length > 0 && w.every(x => VOCABLES.has(x));
}

function chorusKey(text) {
    const bare = text.replace(/\([^)]*\)/g, '');
    const w = wordsOf(bare.trim() ? bare : text);
    return w.filter((v, i, a) => v !== a[i - 1]).join(' ');
}

// The chorus rule: a worded line that comes back 20 s+ later, short enough to be a hook, or back 3+ times.
// Cyrillic and Greek letters drawn like Latin ones. Inside a Latin word they're a typo (or someone's watermark), and the lyric
// font has neither script, so one would come from another font in the middle of a word.
const LOOKALIKE = new Map(Object.entries({
    'а': 'a', 'с': 'c', 'ԁ': 'd', 'е': 'e', 'һ': 'h', 'і': 'i', 'ј': 'j', 'ӏ': 'l', 'о': 'o', 'р': 'p', 'ԛ': 'q', 'ѕ': 's',
    'ԝ': 'w', 'х': 'x', 'у': 'y', 'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'Н': 'H', 'І': 'I', 'Ј': 'J', 'К': 'K', 'М': 'M',
    'О': 'O', 'Р': 'P', 'Ѕ': 'S', 'Т': 'T', 'Х': 'X', 'У': 'Y', 'ο': 'o', 'ν': 'v', 'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z',
    'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
}));

// Swaps lookalikes for Latin letters in words that are otherwise Latin. Words in Cyrillic or Greek are left alone.
export function unmixScripts(text) {
    return text.replace(/\p{L}+/gu, w => {
        if (!/\p{Script=Latin}/u.test(w))
            return w;
        const out = [...w].map(c => /\p{Script=Latin}/u.test(c) ? c : LOOKALIKE.get(c) ?? null);
        return out.includes(null) ? w : out.join('');
    });
}

// Some lyrics on lrclib are written in Unicode's styled letters, for looks: "ₐₗₗ ᵢ ₙₑₑd ᵢₛ wₕₑᵣₑ ᵢ ₐₘ", "𝓵𝓸𝓿𝓮", "ⓛⓞⓥⓔ". The sets have holes (there's
// no subscript c, d, w or y) and the lyric font has none of them, so a word came out in two fonts, sizes and heights, and the
// styled letters ignored the weight and width animation. They become the plain letters they stand for. A few superscript
// letters inside an ordinary word stay: there they're spelling ("Kʷakʷala"). So do ª and º, and full-width letters.
const STYLED = /(?![\0-\x7Fªºſ\uFF00-\uFFEF])[\p{L}\p{So}\u{1D7CE}-\u{1D7FF}]/u;
const SUPERSCRIPT = /[ʰ-ʸˡ-ˣᴬ-ᵡᶛ-ᶿⁱⁿ]/u;
export function plainLetters(text) {
    if (!STYLED.test(text))
        return text;
    return text.replace(/[\p{L}\p{M}\p{So}\u{1D7CE}-\u{1D7FF}]+/gu, w => {
        const cs = [...w], sups = cs.filter(c => SUPERSCRIPT.test(c)).length, spelling = sups * 2 < cs.length;
        return cs.map(c => {
            const plain = STYLED.test(c) && !(spelling && SUPERSCRIPT.test(c)) ? c.normalize('NFKC') : c;
            return /^[A-Za-z0-9]$/.test(plain) ? plain : c;
        }).join('');
    });
}

const cleanText = text => unmixScripts(plainLetters(text));

function annotate(lines) {
    const seen = new Map();
    for (const l of lines) {
        l.text = cleanText(l.text);
        if (l.words) {
            for (const w of l.words)
                w.text = cleanText(w.text);
        }
        l.vocal = isVocable(l.text);
        l.chorus = false;
        l.rtl = isRtl(l.text);
        if (l.vocal || !l.text)
            continue;
        const k = chorusKey(l.text);
        if (k.length < 2)
            continue;
        if (!seen.has(k))
            seen.set(k, []);
        seen.get(k).push(l.t);
    }
    for (const l of lines) {
        if (l.vocal || !l.text)
            continue;
        const ts = seen.get(chorusKey(l.text)) ?? [];
        const apart = ts.length >= 2 && ts[ts.length - 1] - ts[0] >= 20_000;
        l.chorus = apart && (chorusKey(l.text).split(' ').length <= 8 || ts.length >= 3);
    }
    return lines;
}

export function isRtl(text) {
    for (const ch of text) {
        const c = ch.codePointAt(0);
        if ((c >= 0x0590 && c <= 0x08FF) || (c >= 0xFB1D && c <= 0xFDFF) || (c >= 0xFE70 && c <= 0xFEFF))
            return true;
        if (/\p{L}/u.test(ch))
            return false;
    }
    return false;
}

// "[Instrumental]", "(guitar solo)", "♪": nothing sung. These mark a break, like a blank line.
const BREAK = /^[\s([{*-]*(?:instrumental(?:\s+(?:break|bridge|outro|intro))?|(?:guitar\s+|piano\s+|sax\s+)?solo|interlude|music|outro|intro)[\s)\]}*.:-]*$/iu;
export const isBreakLine = text => !text || BREAK.test(text) || /^[\s♪♫♩♬~*-]+$/u.test(text);

// A line stays up until the next one starts, or until the singer has plausibly finished, so an instrumental after a
// line doesn't count as singing it. swell's own timing says when the last word ends, and the line stays a moment longer, as that's
// more often early than late. Timing done by hand has no ends. The last word of a phrase is held: against separated vocals of 57 songs,
// two seconds covers about 4 in 5, and the song's pace doesn't predict it. Without words, it's about 4 characters a second.
const LAST_WORD_MS = 2000, AFTER_WORD_MS = 400;
function fillEnds(lines, durationMs) {
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const next = lines[i + 1]?.t ?? (durationMs > 0 ? durationMs : l.t + 8000);
        if (l.end !== undefined && l.end !== null && l.end > l.t) {
            continue;
        }
        const lastWord = l.words?.[l.words.length - 1];
        const over = !lastWord ? l.t + Math.max(3000, l.text.length * 250) : lastWord.end > lastWord.t ? lastWord.end + AFTER_WORD_MS : lastWord.t + LAST_WORD_MS;
        l.end = Math.min(next, over);
    }
    return lines;
}

// Timing done by hand only says when a word starts. One followed by a pause this long isn't being held all through it.
const LONGEST_WORD_MS = 4000;
function fillWordEnds(line) {
    const w = line.words;
    if (!w)
        return;
    for (let i = 0; i < w.length; i++) {
        if (w[i].end === undefined || w[i].end === null || w[i].end < w[i].t)
            w[i].end = w[i + 1]?.t - w[i].t < LONGEST_WORD_MS ? w[i + 1].t : Math.min(w[i + 1]?.t ?? line.end, w[i].t + 900);
    }
}

// How far through a line's text the singing is, 0..1. With words it follows them, character by character,
// so a held note or a gap holds the text still. Without them it's time through the line's plausible length.
export function linePace(line, tMs) {
    const span = Math.max(1, line.end - line.t);
    const w = line.words;
    if (!w?.length)
        return Math.min(1, Math.max(0, (tMs - line.t) / span));
    let total = 0;
    for (const x of w)
        total += x.text.length;
    if (!total)
        return Math.min(1, Math.max(0, (tMs - line.t) / span));
    let done = 0;
    for (const x of w) {
        if (tMs < x.t)
            break;
        const end = x.end ?? x.t + 300, len = x.text.length;
        done += tMs >= end ? len : len * (tMs - x.t) / Math.max(1, end - x.t);
        if (tMs < end)
            break;
    }
    return Math.min(1, done / total);
}

export function parseLrc(text, durationMs = 0) {
    const out = [];
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
        if (!tags.length)
            continue;
        const body = raw.replace(/\[[^\]]*\]/g, '');
        // Enhanced LRC: "<00:34.53>Dis<00:34.91>tant <00:35.15>dreams". Keep each token's own spacing.
        let words = null;
        const enh = [...body.matchAll(/<(\d+):(\d+(?:\.\d+)?)>([^<]*)/g)];
        if (enh.length)
            words = enh.map(m => ({t: Math.round((+m[1] * 60 + +m[2]) * 1000), text: m[3]})).filter(w => w.text);
        const line = (enh.length ? enh.map(m => m[3]).join('') : body).trim();
        for (const m of tags)
            out.push({t: Math.round((+m[1] * 60 + +m[2]) * 1000), text: line, words: tags.length === 1 ? words : null});
    }
    out.sort((a, b) => a.t - b.t);
    // Blank LRC lines only mark gaps. They end the previous line and are then dropped.
    const lines = [];
    for (const l of out) {
        if (isBreakLine(l.text)) {
            const prev = lines[lines.length - 1];
            if (prev && prev.end === undefined)
                prev.end = l.t;
            continue;
        }
        lines.push(l);
    }
    fillEnds(lines, durationMs);
    lines.forEach(fillWordEnds);
    return annotate(lines);
}

// The Lyricsfile subset of YAML: mappings, sequences, plain/quoted scalars and block scalars.
// Throws on anything else; the caller falls back to syncedLyrics.
export function parseYamlSubset(src) {
    const rows = [];
    const raw = String(src).split(/\r?\n/);
    for (let i = 0; i < raw.length; i++)
        rows.push({n: i, indent: raw[i].search(/\S/), text: raw[i]});

    let pos = 0;
    const blank = r => r.indent < 0 || r.text[r.indent] === '#' || r.text.trim() === '---';
    const skip = () => {
        while (pos < rows.length && blank(rows[pos]))
            pos++;
    };

    function scalar(s) {
        s = s.trim();
        if (s[0] === '"') {
            const end = s.lastIndexOf('"');
            if (end <= 0)
                throw new Error('unterminated string');
            return JSON.parse(s.slice(0, end + 1).replace(/\\([^"\\/bfnrtu])/g, (_, c) => c === 'x' ? '\\u00' : c));
        }
        if (s[0] === "'") {
            const end = s.lastIndexOf("'");
            if (end <= 0)
                throw new Error('unterminated string');
            return s.slice(1, end).replace(/''/g, "'");
        }
        const c = s.search(/\s#/);
        if (c >= 0)
            s = s.slice(0, c).trim();
        if (s === '' || s === '~' || s === 'null')
            return null;
        if (s === 'true')
            return true;
        if (s === 'false')
            return false;
        if (/^-?\d+$/.test(s))
            return parseInt(s, 10);
        if (/^-?\d*\.\d+$/.test(s))
            return parseFloat(s);
        if (s === '[]')
            return [];
        if (s === '{}')
            return {};
        return s;
    }

    // A key can itself be quoted. Split at the first ": " outside quotes.
    function splitKey(s) {
        if (s[0] === '"' || s[0] === "'") {
            const q = s[0];
            let i = 1;
            for (; i < s.length; i++) {
                if (s[i] === '\\' && q === '"')
                    i++;
                else if (s[i] === q)
                    break;
            }
            if (s[i + 1] !== ':')
                return null;
            return [scalar(s.slice(0, i + 1)), s.slice(i + 2)];
        }
        const m = s.match(/^([^\s:#][^:#]*?)\s*:(?:\s+(.*)|\s*)$/);
        return m ? [m[1], m[2] ?? ''] : null;
    }

    function block(style, parentIndent) {
        const parts = [];
        let ind = -1;
        while (pos < rows.length) {
            const r = rows[pos];
            if (r.indent >= 0 && r.indent <= parentIndent)
                break;
            if (r.indent >= 0 && ind < 0)
                ind = r.indent;
            parts.push(r.indent < 0 ? '' : r.text.slice(ind));
            pos++;
        }
        while (parts.length && parts[parts.length - 1] === '')
            parts.pop();
        return parts.join(style === '>' ? ' ' : '\n');
    }

    function value(rest, indent) {
        rest = rest.trim();
        if (/^[|>][+-]?\d*$/.test(rest))
            return block(rest[0], indent);
        if (rest === '' || rest[0] === '#') {
            skip();
            if (pos >= rows.length)
                return null;
            const r = rows[pos];
            const seqAtSameIndent = r.indent === indent && r.text.slice(r.indent).startsWith('- ');
            return r.indent > indent || seqAtSameIndent ? node(r.indent) : null;
        }
        if (rest[0] === '&' || rest[0] === '*' || rest[0] === '!')
            throw new Error('anchors and tags are not supported');
        // A long value can wrap onto more-indented lines, and YAML reads those as one line with spaces.
        // In double quotes, a backslash at the end of a line means there's no space.
        for (skip(); pos < rows.length && rows[pos].indent > indent; pos++, skip()) {
            const more = rows[pos].text.trim();
            rest = rest[0] === '"' && /(^|[^\\])(\\\\)*\\$/.test(rest) ? rest.slice(0, -1) + more : `${rest} ${more}`;
        }
        return scalar(rest);
    }

    function node(indent) {
        skip();
        const r = rows[pos];
        return r.text.slice(r.indent).startsWith('- ') || r.text.slice(r.indent) === '-'
            ? seq(indent) : map(indent);
    }

    function map(indent) {
        const out = {};
        for (;;) {
            skip();
            if (pos >= rows.length)
                break;
            const r = rows[pos];
            if (r.indent !== indent)
                break;
            const kv = splitKey(r.text.slice(r.indent));
            if (!kv)
                throw new Error(`line ${r.n + 1}: expected key`);
            pos++;
            out[kv[0]] = value(kv[1], indent);
        }
        return out;
    }

    function seq(indent) {
        const out = [];
        for (;;) {
            skip();
            if (pos >= rows.length)
                break;
            const r = rows[pos];
            const s = r.text.slice(r.indent);
            if (r.indent !== indent || !(s.startsWith('- ') || s === '-'))
                break;
            const inner = s.slice(1).trimStart();
            const innerIndent = r.indent + (s.length - inner.length);
            if (inner === '') {
                pos++;
                out.push(value('', indent));
            } else if (splitKey(inner) && inner[0] !== '{') {
                // "- key: value" starts a mapping whose keys sit at innerIndent.
                rows[pos] = {n: r.n, indent: innerIndent, text: ' '.repeat(innerIndent) + inner};
                out.push(map(innerIndent));
            } else {
                pos++;
                out.push(scalar(inner));
            }
        }
        return out;
    }

    skip();
    if (pos >= rows.length)
        return {};
    const doc = node(rows[pos].indent);
    // Stopping early would quietly lose the rest of the song. Better to throw and fall back to the line timing.
    skip();
    if (pos < rows.length)
        throw new Error(`line ${rows[pos].n + 1}: not understood`);
    return doc;
}

// -> {lines, plain, instrumental, hasWords} or null when it isn't a usable Lyricsfile.
export function parseLyricsfile(src, durationMs = 0) {
    let doc;
    try {
        doc = parseYamlSubset(src);
    } catch (e) {
        return null;
    }
    if (!doc || typeof doc !== 'object' || String(doc.version) !== '1.0')
        return null;
    const instrumental = doc.metadata?.instrumental === true;
    const lines = [];
    let hasWords = false;
    for (const l of Array.isArray(doc.lines) ? doc.lines : []) {
        if (!l || !Number.isFinite(l.start_ms))
            continue;
        const text = String(l.text ?? '').trim();
        let words = null;
        if (Array.isArray(l.words) && l.words.length) {
            words = l.words
                .filter(w => w && Number.isFinite(w.start_ms) && w.text !== null && w.text !== undefined)
                .map(w => ({t: w.start_ms, end: Number.isFinite(w.end_ms) ? w.end_ms : undefined, text: String(w.text)}));
            if (!words.length)
                words = null;
            else
                hasWords = true;
        }
        const joined = words ? words.map(w => w.text).join('').trim() : '';
        const shown = text || joined;
        if (!shown)
            continue;
        if (isBreakLine(shown)) {
            const prev = lines[lines.length - 1];
            if (prev && prev.end === undefined && !prev.words)
                prev.end = l.start_ms;
            continue;
        }
        // With words, the line's own end isn't used. lrclib's is often wrong: against separated vocals of 84 songs it took the line away early
        // nearly three times as often as fillEnds does. A prepared song's is only where the next line starts, however long the break before it.
        lines.push({t: l.start_ms, end: !words && Number.isFinite(l.end_ms) ? l.end_ms : undefined, text: shown, words});
    }
    lines.sort((a, b) => a.t - b.t);
    fillEnds(lines, durationMs);
    lines.forEach(fillWordEnds);
    annotate(lines);
    return {lines, plain: typeof doc.plain === 'string' ? doc.plain : null, instrumental, hasWords};
}

// Latest line whose start is <= t, or -1. Binary search because this runs every tick.
export function lineIndexAt(lines, t) {
    let lo = 0, hi = lines.length - 1, i = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid].t <= t) {
            i = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return i;
}

export function wordIndexAt(line, t) {
    const w = line?.words;
    if (!w)
        return -1;
    let i = -1;
    for (let k = 0; k < w.length && w[k].t <= t; k++)
        i = k;
    return i;
}

// When word k of a line stops being sung, as far as the timing says.
export function wordEnd(line, k) {
    const w = line.words;
    return Math.max(w[k].t + 60, w[k].end ?? w[k + 1]?.t ?? line.end ?? w[k].t + 600);
}

// How much each word of a line is held, 0..1: its time per letter against the line's typical word. Line-end words
// that run long count a bit more, as singers hold them. Without word timing, nothing is held.
export function holds(line) {
    if (line._holds)
        return line._holds;
    const w = line.words;
    if (!w?.length)
        return (line._holds = []);
    const len = w.map(x => Math.max(2, x.text.trim().length));
    const rate = w.map((x, k) => (wordEnd(line, k) - x.t) / len[k]);
    const typical = [...rate].sort((p, q) => p - q)[Math.floor(rate.length / 2)] || 1;
    const e = rate.map((r, k) => Math.min(1, Math.max(0, (r / typical - 1.35) / 1.3 + (k === w.length - 1 && r > typical * 1.2 ? 0.2 : 0))));
    // Held words share a budget, counted in letters held, so a line of long notes (or of long words held) still sets
    // on the line it was meant to: a long word holds less, and a line holds a few letters' worth in all.
    const capped = e.map((x, k) => Math.min(x, 5 / len[k]));
    const f = Math.min(1, 8 / Math.max(1e-6, capped.reduce((a, x, k) => a + x * len[k], 0)));
    return (line._holds = capped.map(x => x * f));
}

// Splits a line into runs tagged with whether they're inside (parentheses), for dimmer backing vocals.
// Word timing survives: each run carries the index of the word it came from.
export function runsOf(line) {
    const tokens = line.words ?? [{text: line.text}];
    const runs = [];
    let depth = 0;
    tokens.forEach((tok, wi) => {
        let cur = '';
        let curBack = depth > 0;
        for (const ch of tok.text) {
            if (ch === '(' || ch === '（') {
                if (cur && !curBack) {
                    runs.push({text: cur, back: false, word: wi});
                    cur = '';
                }
                depth++;
                curBack = true;
                cur += ch;
            } else if ((ch === ')' || ch === '）') && depth > 0) {
                cur += ch;
                depth--;
                if (depth === 0) {
                    runs.push({text: cur, back: true, word: wi});
                    cur = '';
                    curBack = false;
                }
            } else {
                cur += ch;
            }
        }
        if (cur)
            runs.push({text: cur, back: curBack, word: wi});
    });
    return runs;
}

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Pango markup for a line. `t` < 0 draws it unsung; karaoke tints sung words solid and lets the current word fade in.
export function lineMarkup(line, t = -1, {sung = 100, unsung = 55, back = 0.62} = {}) {
    const runs = runsOf(line);
    const wi = t >= 0 && line.words ? wordIndexAt(line, t) : -1;
    let out = '';
    for (const r of runs) {
        let a = sung;
        if (line.words && t >= 0) {
            if (r.word < wi) {
                a = sung;
            } else if (r.word === wi) {
                const w = line.words[wi];
                const u = Math.min(1, (t - w.t) / Math.max(120, Math.min(350, w.end - w.t)));
                a = unsung + (sung - unsung) * Math.round(u * 5) / 5;
            } else {
                a = unsung;
            }
        } else if (t < 0 && line.words) {
            a = sung;
        }
        if (r.back)
            a *= back;
        out += `<span alpha="${Math.max(1, Math.round(a))}%">${esc(r.text)}</span>`;
    }
    return out;
}
