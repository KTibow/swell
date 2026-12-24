// gjs -m tests/lyrics.test.js  — parsers and strict matching, no network.
import {linePace, lineMarkup, parseLrc, plainLetters, unmixScripts, parseLyricsfile, parseYamlSubset, runsOf, lineIndexAt} from '../src/lib/lyricsModel.js';
import {SongFolder, songAliases, songTier, songTitle, titlesMatch, acceptExact, candidatesFor, cleanArtist, cleanTitle, isSong, normalize, pickWithArtist} from '../src/lib/matching.js';

let failed = 0, passed = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name}\n  got  ${g}\n  want ${w}`);
    }
};

// ---- Lyricsfile, the exact shapes lrclib serves ---------------------------------------------------------------------
const LF = `version: "1.0"
metadata:
  title: Diffuse
  artist: acloudyskye
  instrumental: false
  album: In a while this will all be gone
  duration_ms: 226920
lines:
  - text: I saw you at the edge
    words:
      - text: "I "
        start_ms: 16742
      - text: "saw "
        start_ms: 17179
      - text: edge
        start_ms: 18502
    start_ms: 16742
    end_ms: 19000
  - text: 'it''s: a "test" # not a comment'
    start_ms: 21000
    words:
      - text: 'it''s: a '
        start_ms: 21000
        end_ms: 21500
      - text: "\\"test\\" # not a comment"
        start_ms: 21500
plain: |
  I saw you at the edge

  Second stanza
`;
const lf = parseLyricsfile(LF, 226920);
eq('lf line count', lf.lines.length, 2);
eq('lf word text keeps its own spaces', lf.lines[0].words.map(w => w.text), ['I ', 'saw ', 'edge']);
eq("lf: lrclib's end for a line with words is ignored", lf.lines[0].end, 18502 + 2000);
eq('lf quoted colon', lf.lines[1].text, 'it\'s: a "test" # not a comment');
eq('lf double-quoted escape', lf.lines[1].words[1].text, '"test" # not a comment');
eq('lf block scalar', lf.plain, 'I saw you at the edge\n\nSecond stanza');
eq('lf hasWords', lf.hasWords, true);
{
    const line = (end, word) => parseLyricsfile(`version: "1.0"\nlines:\n  - text: one\n    start_ms: 1000\n    end_ms: ${end}\n${word}  - text: next\n    start_ms: 60000\n`).lines[0].end;
    const sung = end => `    words:\n      - text: one\n        start_ms: 1000\n        end_ms: ${end}\n`;
    eq("lf: a prepared song's line doesn't stay up until the next one", line(60000, sung(1700)), 2100);
    eq('lf: but as long as its last word lasts, and a moment more', line(60000, sung(3500)), 3900);
    eq('lf: and so is one for a line without words', line(1700, ''), 1700);
    const gap = parseLyricsfile('version: "1.0"\nlines:\n  - text: one\n    start_ms: 1000\n    words:\n      - text: one\n        start_ms: 1000\n  - text: "[Instrumental]"\n    start_ms: 30000\n  - text: next\n    start_ms: 60000\n');
    eq("lf: a break far off doesn't hold a line with words", gap.lines.map(l => l.end), [3000, 63000]);
}
{
    const pause = after => parseLyricsfile(`version: "1.0"\nlines:\n  - text: we're one\n    start_ms: 1000\n    words:\n      - text: "we're "\n        start_ms: 1000\n      - text: one\n        start_ms: ${after}\n`).lines[0].words[0].end;
    eq('lf: a word timed by hand lasts until the next', pause(4500), 4500);
    eq("lf: but isn't held through a long pause", pause(56000), 1900);
}
eq('lf rejects unknown version', parseLyricsfile('version: "2.0"\nmetadata:\n  title: x\n'), null);
eq('lf rejects garbage', parseLyricsfile('{{{not yaml'), null);
{
    const lf = 'version: "1.0"\nlines:\n  - text: one\n    start_ms: 1000\n  - text: a long line that\n      wraps onto the next\n    start_ms: 2000\n  - text: three\n    start_ms: 3000\n';
    const got = parseLyricsfile(lf, 9000);
    eq('yaml: a wrapped line keeps the song after it', got.lines.map(l => l.text), ['one', 'a long line that wraps onto the next', 'three']);
    eq('yaml: wrapped in quotes', parseYamlSubset('a: "one\n  two"\nb: 1\n'), {a: 'one two', b: 1});
    eq('yaml: wrapped inside a word', parseYamlSubset('a: "run\\\n  ning "\nb: 1\n'), {a: 'running ', b: 1});
    let threw = false;
    try {
        parseYamlSubset('a: 1\n- b\n');
    } catch (e) {
        threw = true;
    }
    eq('yaml: leftovers throw rather than lose the rest', threw, true);
}
eq('yaml single-quoted version', parseYamlSubset("version: '1.0'\nmetadata:\n  title: 'x'\n").version, '1.0');
eq('lf instrumental', parseLyricsfile("version: '1.0'\nmetadata:\n  title: x\n  artist: y\n  instrumental: true\n").instrumental, true);
eq('lf empty lines list', parseLyricsfile("version: '1.0'\nmetadata:\n  title: x\n  artist: y\nlines: []\n").lines.length, 0);

// ---- #195: per-syllable tokens must not get spaces between them ------------------------------------------------------
const syl = parseLyricsfile(`version: "1.0"
metadata:
  title: Distant Dreams
  artist: CHYL
lines:
  - text: Distant dreams of separation
    start_ms: 3000
    end_ms: 6500
    words:
      - {text: x, start_ms: 0}
`, 0);
void syl;
const sylLine = {t: 3000, end: 6500, text: 'Distant dreams', words: [
    {t: 3000, end: 3400, text: 'Dis'}, {t: 3400, end: 3800, text: 'tant '}, {t: 3800, end: 4600, text: 'dreams'}]};
const stripped = lineMarkup(sylLine, 3500).replace(/<[^>]+>/g, '');
eq('#195 syllables join without spaces', stripped, 'Distant dreams');
eq('enhanced LRC keeps spacing', parseLrc('[00:34.53]<00:34.53>Dis<00:34.91>tant <00:35.15>dreams')[0].words.map(w => w.text), ['Dis', 'tant ', 'dreams']);
eq('a line before a long gap ends when it plausibly would', parseLrc('[00:10.00]Short line here\n[01:00.00]Next')[0].end, 13750);
eq('long lines get about 4 characters a second', parseLrc('[00:10.00]' + 'x'.repeat(40) + '\n[01:00.00]Next')[0].end, 20000);
{
    const song = step => parseLrc(`[00:10.00]<00:10.00>one <00:10.${step}>two\n[01:00.00]<01:00.00>three <01:00.${step}>four\n[01:03.00]Next`)[0];
    eq('a last word is held about two seconds', song(20).end, 10200 + 2000);
    eq('and the same in a slower song', song(50).end, 10500 + 2000);
    eq('but the word itself fills in at the usual speed', song(50).words[1].end, 10500 + 900);
}
eq('a blank line ends the one before it', parseLrc('[00:10.00]Line\n[00:11.00]\n[00:20.00]Next')[0].end, 11000);
eq('an explicit instrumental is a break, not a lyric', parseLrc('[00:10.00]Line\n[00:12.00][Instrumental]\n[00:20.00]Next').map(l => l.text), ['Line', 'Next']);
eq('guitar solo', parseLrc('[00:10.00]Line\n[00:12.00](Guitar solo)\n[00:20.00]Next')[0].end, 12000);
eq('notes', parseLrc('[00:10.00]Line\n[00:12.00]♪ ♪\n[00:20.00]Next').map(l => l.text), ['Line', 'Next']);
eq('a real lyric with the word music stays', parseLrc('[00:10.00]I love the music').map(l => l.text), ['I love the music']);
{
    const l = {t: 0, end: 60000, words: [{t: 0, end: 1000, text: 'aaaa '}, {t: 1000, end: 2000, text: 'bbbbb'}]};
    eq('pace follows the words', linePace(l, 1000), .5);
    eq('pace is done when the words are, however long the line', linePace(l, 2000), 1);
    eq('pace holds through a gap', linePace({t: 0, end: 9000, words: [{t: 0, end: 1000, text: 'aaaaa'}, {t: 8000, end: 9000, text: 'bbbbb'}]}, 5000), .5);
    eq('without words, pace is time through the line', linePace({t: 0, end: 4000}, 1000), .25);
}
eq('enhanced LRC line text', parseLrc('[00:34.53]<00:34.53>Dis<00:34.91>tant <00:35.15>dreams')[0].text, 'Distant dreams');

// ---- backing vocals ---------------------------------------------------------------------------------------------------
const runs = runsOf({text: 'hold on (hold on) now', words: null});
eq('parenthetical split', runs.map(r => [r.text, r.back]), [['hold on ', false], ['(hold on)', true], [' now', false]]);
const wr = runsOf({text: '', words: [{t: 0, text: 'a '}, {t: 1, text: '(b '}, {t: 2, text: 'c) '}, {t: 3, text: 'd'}]});
eq('parenthetical across tokens', wr.map(r => [r.text, r.back, r.word]), [['a ', false, 0], ['(b ', true, 1], ['c)', true, 2], [' ', false, 2], ['d', false, 3]]);
eq('markup escapes', lineMarkup({text: 'a & b <c>', words: null}).includes('a &amp; b &lt;c&gt;'), true);

// ---- chorus and vocables -----------------------------------------------------------------------------
const lrc = parseLrc(`[00:01.00]verse line one here
[00:05.00]ooh ooh
[00:10.00]this is the hook (the hook)
[00:40.00]this is the hook
[00:50.00]
[01:00.00]夜明けの街
[01:30.00]夜明けの街`, 120000);
eq('vocable', lrc.map(l => l.vocal), [false, true, false, false, false, false]);
eq('chorus', lrc.map(l => l.chorus), [false, false, true, true, true, true]);
eq('blank line ends the previous', lrc[3].end, 50000);
eq('lineIndexAt before first', lineIndexAt(lrc, 0), -1);
eq('lineIndexAt middle', lineIndexAt(lrc, 12000), 2);
eq('rtl detect', parseLrc('[00:01.00]שלום עולם')[0].rtl, true);
eq('multi tag', parseLrc('[00:01.00][00:20.00]twice').map(l => l.t), [1000, 20000]);

// ---- title and artist clean-up ------------------------------------------------------------------------------------------
eq('official video', cleanTitle('Artist - Song (Official Music Video)'), 'Artist - Song');
eq('lyrics tag', cleanTitle('Song [Lyrics]'), 'Song');
eq('keep remix', cleanTitle('iPod Touch (Madeon Remix)'), 'iPod Touch (Madeon Remix)');
eq('keep live', cleanTitle('Song (Live at Wembley)'), 'Song (Live at Wembley)');
eq('feat paren', cleanTitle('Song (feat. Someone)'), 'Song');
eq('topic', cleanArtist('Tanger - Topic'), {artist: 'Tanger', channel: true});
eq('vevo', cleanArtist('TaylorSwiftVEVO'), {artist: 'Taylor Swift', channel: true});
eq('plain artist', cleanArtist('Madeon'), {artist: 'Madeon', channel: false});
// Two listings are one song when they share an alias: that's how a stored song gets found.
const same = (a, b) => songAliases(...a).some(k => songAliases(...b).includes(k));
eq('song: a player and a listing with more credits', same(['Tanger', 'BAD NUMBER!'], ['Tanger, Disphing', 'BAD NUMBER! (feat. Disphing)']), true);
eq('song: the other credit finds it too', same(['Disphing', 'BAD NUMBER!'], ['Tanger, Disphing', 'BAD NUMBER! (feat. Disphing)']), true);
eq('song: no space after the comma', same(['Tanger', 'BAD NUMBER!'], ['Tanger,Disphing', 'BAD NUMBER!']), true);
eq('song: semicolon', same(['Tanger', 'x y'], ['Disphing; Tanger', 'x y']), true);
eq('song: plus', same(['Tanger', 'x y'], ['Tanger + Disphing', 'x y']), true);
eq('song: a channel name', same(['Tanger - Topic', 'x y'], ['Tanger', 'x y']), true);
eq('song: no shared credit', same(['Tangerine Dream', 'Love'], ['Tanger', 'Love']), false);
eq('song: Walk Away, the remix, is not the original', same(['Eliminate, Disphing', 'Walk Away - Disphing Remix'], ['Eliminate', 'Walk Away']), false);
eq('song: and is itself however it is written', same(['Eliminate, Disphing', 'Walk Away - Disphing Remix'], ['Disphing', 'Walk Away (Disphing Remix)']), true);
eq('song: live is another version', same(['A', 'Song (Live at Wembley)'], ['A', 'Song']), false);
eq('song: a leading artist', same(['Tanger', 'Tanger - BAD NUMBER!'], ['Tanger', 'BAD NUMBER!']), true);
eq('song: SoundCloud id and bpm', songTitle('feltlikethis_123456 125 bpm', 'A').canon, 'feltlikethis');
eq('song: official audio is not a version', same(['A', 'Song (Official Audio)'], ['A', 'Song']), true);
eq('song: a mix in a feat. credit is not a version', same(['A', 'Song (feat. DJ Mix)'], ['A', 'Song']), true);
eq('song: original mix is not a version', same(['A', 'Song (Original Mix)'], ['A', 'Song']), true);
eq('song: part 2 is another song', same(['A', 'Song, Pt. 2 (Pt. 2)'], ['A', 'Song, Pt. 2']), false);
eq('song: a title that starts in brackets', songTitle("(I Can't Get No) Satisfaction", 'A').canon, 'satisfaction');
eq('song: nothing but punctuation still has a name', songTitle('?!', 'A').canon.length > 0, true);
eq('song: all symbols, spaced differently, is one song', titlesMatch('( ╥﹏╥ )', '(╥﹏╥)'), true);
eq('song: all symbols, different symbols, are two songs', titlesMatch('(╥﹏╥)', '(╥ω╥)'), false);
eq('song: href - inertia and href - incentive are two songs', same(['Disphing', 'href - inertia'], ['Disphing', 'href - incentive']), false);
eq('song: a remaster tail goes', same(['Deep Purple', 'Highway Star - Remastered 2012'], ['Deep Purple', 'Highway Star']), true);
eq('song: a from tail goes', same(['Murray Gold', 'Handles - From "Doctor Who"'], ['Murray Gold', 'Handles']), true);
eq('song: a trailing artist goes', same(['Tanger', 'Song - Tanger'], ['Tanger', 'Song']), true);
eq('song: fullwidth brackets', same(['Tanger', 'Misery Fantasy【Tanger Remix】'], ['AIKA, Tanger', 'Misery Fantasy - Tanger Remix']), true);
eq('song: a mashup is another version', same(['Tanger', 'BIKE (Mashup)'], ['Tanger', 'BIKE']), false);
eq('song: acoustic is another version', same(['Radiohead', 'Creep (Acoustic)'], ['Radiohead', 'Creep']), false);
eq('song: instrumental is another version', same(['Tanger', 'dogbone (instrumental)'], ['Tanger', 'dogbone']), false);
eq('song: kept apart by the title', same(['A', 'Live Forever'], ['A', 'Forever']), false);
const folded = (songs, artist) => {
    const folder = new SongFolder(artist);
    songs.forEach(s => folder.add(s));
    return folder.songs.map(s => s.best);
};
eq('tier: the first credit\'s own song', songTier({artist: 'Disphing', title: 'incentive'}, 'Disphing'), 0);
eq('tier: first of several', songTier({artist: 'Disphing, Tanger', title: 'x'}, 'Disphing'), 0);
eq('tier: a later credit is a feature', songTier({artist: 'Tanger, Disphing', title: 'BAD NUMBER!'}, 'Disphing'), 1);
eq('tier: a remix, even with them credited first', songTier({artist: 'Disphing', title: 'inlet (Sub001 remix)'}, 'Disphing'), 2);
eq('tier: Walk Away, for Disphing', songTier({artist: 'Eliminate, Disphing', title: 'Walk Away - Disphing Remix'}, 'Disphing'), 2);
const fold = folded([{title: 'Sheperdess', artist: 'A', duration: 200, plain: true}, {title: 'Shepherdess', artist: 'A; B', duration: 201, word: true},
    {title: 'Shepherdess (Remix)', artist: 'A', duration: 201, synced: true}, {title: 'Shepherdess', artist: 'A', duration: 300, plain: true}], 'A');
eq('fold: a typo, a remix and another length', fold.map(s => [s.title, s.duration]), [['Shepherdess', 201], ['Shepherdess (Remix)', 201], ['Shepherdess', 300]]);
const cyt = candidatesFor({artist: 'SomeLabel Records', title: 'Madeon - Shelter (Official Video)', album: '', url: 'https://youtube.com/watch?v=x'});
eq('channel + "Artist - Title"', cyt.lookups[0], {artist: 'Madeon', title: 'Shelter'});
const cself = candidatesFor({artist: 'Madeon', title: 'Madeon - Shelter (Official Video)', album: '', url: ''});
eq('artist prefix in title', cself.lookups[0], {artist: 'Madeon', title: 'Shelter'});
const clib = candidatesFor({artist: 'Madeon', title: 'Shelter', album: 'Good Faith', url: 'file:///music/shelter.flac'});
eq('library file: one lookup', clib.lookups, [{artist: 'Madeon', title: 'Shelter'}]);
const crem = candidatesFor({artist: 'X', title: 'Song - Remastered 2011', album: 'A', url: ''});
eq('remaster variant', crem.lookups.map(c => c.title), ['Song - Remastered 2011', 'Song']);
eq('normalize unicode', normalize('Ｓｏｎｇ  ’s!'), "song s");
eq('normalize keeps non-latin', normalize('夜明けの街'), '夜明けの街');

// ---- who a listing is by ------------------------------------------------------------------------------------------------
const rec = (trackName, artistName, duration, extra = {}) => ({trackName, artistName, duration, instrumental: false, syncedLyrics: `[00:01.00]${trackName} by ${artistName}`, ...extra});
eq('#192: a title and a length don\'t say whose song it is', pickWithArtist([rec('Repeat', 'Augxst', 138)], {artist: 'kiyosumi', title: 'repeat'}, 138), null);
const move = {artist: 'LIZOT', title: 'On The Move'};
eq('a channel\'s upload with the artist in the title', pickWithArtist([rec('LIZOT - On The Move (feat. PRISKA)', 'Diversity', 139)], move, 139)?.artistName, 'Diversity');
eq('and by any of the artists in it', isSong(rec('Defqwop & Strix - Heart Afire', 'Diversity', 239), {artist: 'Strix', title: 'Heart Afire'}), true);
eq('a channel\'s upload: the length still counts', pickWithArtist([rec('LIZOT - On The Move', 'Diversity', 150)], move, 139), null);
eq('a channel\'s upload of a remix is a remix', isSong(rec('LIZOT - On The Move (Nightcore Remix)', 'Diversity', 139), move), false);
eq('a channel\'s upload of someone else\'s', isSong(rec('Kygo - On The Move', 'Diversity', 139), move), false);

// ---- #198: wrong version of the song ------------------------------------------------------------------------------------
const want = {artist: 'Ninajirachi', title: 'iPod Touch (Madeon Remix)'};
eq('#198 album version rejected by title', pickWithArtist([rec('iPod Touch', 'Ninajirachi', 197)], want, 232), null);
eq('#198 remix accepted', pickWithArtist([rec('iPod Touch (Madeon Remix)', 'Ninajirachi', 232)], want, 232)?.duration, 232);
eq('217 s player accepts 218 s', pickWithArtist([rec('incentive', 'Disphing', 218)], {artist: 'Disphing', title: 'incentive'}, 217)?.duration, 218);
eq('217 s player rejects 193 s', pickWithArtist([rec('incentive', 'Disphing', 193), rec('incentive', 'Disphing', 1)], {artist: 'Disphing', title: 'incentive'}, 217), null);
eq('wrong duration rejected', pickWithArtist([rec('Song', 'X', 300)], {artist: 'X', title: 'Song'}, 200), null);
eq('word sync preferred', pickWithArtist([rec('Song', 'X', 200), rec('Song', 'X', 201, {hasWordSync: true})], {artist: 'X', title: 'Song'}, 200).duration, 201);
eq('acceptExact checks the title', acceptExact(rec('Other', 'X', 200), {artist: 'X', title: 'Song'}, 200), false);
eq('acceptExact checks the artist', acceptExact(rec('Song', 'Y', 200), {artist: 'X', title: 'Song'}, 200), false);
eq('multi-artist matches', acceptExact(rec('Song', 'X, Y', 200), {artist: 'Y', title: 'Song'}, 200), true);

// A Cyrillic е hiding in a Latin word (seen on lrclib) becomes an e; real Cyrillic and Greek stay.
eq('lookalike in a latin word', unmixScripts('Incinerat\u0435 what was ours'), 'Incinerate what was ours');
eq('cyrillic words stay', unmixScripts('\u0435\u0449\u0451 \u0440\u0430\u0437'), '\u0435\u0449\u0451 \u0440\u0430\u0437');
eq('greek words stay', unmixScripts('\u03bf \u03ba\u03cc\u03c3\u03bc\u03bf\u03c2'), '\u03bf \u03ba\u03cc\u03c3\u03bc\u03bf\u03c2');
eq('no lookalike for it: left alone', unmixScripts('ab\u0436c'), 'ab\u0436c');
{
    const l = parseLrc('[00:01.00]<00:01.00>Incinerat\u0435 <00:01.50>what\n[00:03.00]Incinerate what', 10000);
    eq('parsed lines and words are unmixed', [l[0].text, l[0].words[0].text], ['Incinerate what', 'Incinerate ']);
    eq('and count as the same line for chorus', l[0].chorus === l[1].chorus, true);
}

// Lyrics written in styled Unicode letters (lrclib 23299791 is all subscripts, bar the letters that have none).
eq('subscripts', plainLetters('ₐₗₗ ᵢ ₙₑₑd ᵢₛ wₕₑᵣₑ ᵢ ₐₘ, ₐₗₗ ᵢ cₐₙ'), 'all i need is where i am, all i can');
eq('one subscript in a plain word', plainLetters('Bₐby Eₕ, dₒ ᵢₜ'), 'Baby Eh, do it');
eq('script, bold digits, letterlike, circled', plainLetters('𝓵𝓸𝓿𝓮 𝟐𝟎 ℎ𝑒𝑟ℯ ⓛⓞⓥⓔ'), 'love 20 here love');
eq('superscripts', plainLetters('Sʰᵉ ʷᵃˡᵏˢ 1ˢᵗ'), 'She walks 1st');
for (const s of ['Kʷakʷala', '1ª vez, nº 1', 'CO₂ x² ½ ①', 'ＬＯＶＥ', 'ㅋㅋ 夜明けﾖﾙ', '♪ ★ ™ 🅰 ❤️', 'e\u0301 Übermaß ſ', 'ещё раз', 'ﬁn'])
    eq(`left alone: ${s}`, plainLetters(s), s);
{
    const l = parseLrc('[00:01.00]<00:01.00>ₐₗₗ <00:01.50>ᵢ cₐₙ\n[00:30.00]all i can', 40000);
    eq('parsed lines and words are plain', [l[0].text, l[0].words.map(w => w.text)], ['all i can', ['all ', 'i can']]);
    eq('and count as the same line for chorus', l[0].chorus && l[1].chorus, true);
}

print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
