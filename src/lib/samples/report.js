// Grouping and pack coherence: matches of one stretch of the song go together, and packs that keep turning up count for more.
export const STRONG = 4, POSSIBLE = 2, COHERENCE = 0.5;
export const verdict = s => (s >= STRONG ? "STRONG" : s >= POSSIBLE ? "POSSIBLE" : "WEAK");

/** Fraction of the shorter song-time coverage of a and b that they share. */
function overlap(a, b) {
  let tot = 0;
  for (const x of a) for (const y of b) tot += Math.max(0, Math.min(x.q1, y.q1) - Math.max(x.q0, y.q0));
  const len = z => z.reduce((t, g) => t + g.q1 - g.q0, 0);
  return tot / Math.max(1e-9, Math.min(len(a), len(b)));
}

const VARIANT = /^(?:wet|dry|stack|stacked|main|full|double|doubled|harmony|harmonies|harm|lead|leads|adlib|adlibs|low|high|mid|wide|mono|stereo|fx|sendfx|clean|processed|unprocessed|verb|reverb|filtered|formant|pitched|vocal|vocals|vox|hook|hooks|loop|loops|kit|part\d*|\d+|[a-g](?:#|b)?(?:m|min|maj|minor|major)?)$/;
const stem = n => (n || "").replace(/\.[^.]*$/, "");
const phraseWords = m => stem(m.name).toLowerCase().split(/[_\- .]+/).filter(w => w && !VARIANT.test(w));

/** difflib.SequenceMatcher(None, a, b).ratio() */
function ratio(a, b) {
  const longest = (al, ah, bl, bh) => {
    let bi = al, bj = bl, bk = 0;
    for (let i = al; i < ah; i++) for (let j = bl; j < bh; j++) {
      let k = 0;
      while (i + k < ah && j + k < bh && a[i + k] === b[j + k]) k++;
      if (k > bk) { bi = i; bj = j; bk = k; }
    }
    return [bi, bj, bk];
  };
  const count = (al, ah, bl, bh) => {
    const [i, j, k] = longest(al, ah, bl, bh);
    return k ? k + count(al, i, bl, j) + count(i + k, ah, j + k, bh) : 0;
  };
  return (2 * count(0, a.length, 0, b.length)) / Math.max(1, a.length + b.length);
}

function samePhrase(a, b) {
  const ta = phraseWords(a), tb = phraseWords(b), da = ta.filter(w => !tb.includes(w)), db = tb.filter(w => !ta.includes(w));
  if (!da.length && !db.length) return true;
  if (da.length !== db.length || da.length > 1) return false;
  return ratio(da[0], db[0]) >= 0.75;
}

const PC = { c: 0, "c#": 1, db: 1, d: 2, "d#": 3, eb: 3, e: 4, f: 5, "f#": 6, gb: 6, g: 7, "g#": 8, ab: 8, a: 9, "a#": 10, bb: 10, b: 11 };
const keyRoot = k => (k || "").replace(/m$/, "").toLowerCase();
function sameSongKey(a, b) {
  const ka = PC[keyRoot(a.key)], kb = PC[keyRoot(b.key)];
  if (ka === undefined || kb === undefined) return Math.abs(a.transpose - b.transpose) <= 0.5;
  const d = (((ka + a.transpose - kb - b.transpose) % 12) + 12) % 12;
  return Math.min(d, 12 - d) <= 0.5;
}
function sampleBpm(m) {
  if (m.bpm) return +m.bpm;
  const hit = /(?:^|[_ \-])(\d{2,3})(?:[_ \-]?bpm)?(?=[_ \-])/i.exec(m.name || "");
  return hit && +hit[1] >= 50 && +hit[1] <= 200 ? +hit[1] : null;
}
const sameTempo = (a, b, tol = 0.04) => a && b && [0.5, 1, 2].some(k => Math.abs(Math.log((a / b) * k)) < tol);
const PROCESSED = /(^|[_\- ])(pitched|formant)(?=$|[_\- ])/i;

/**
 * results: [{ fid, score, stretch, transpose, segments: [{q0,q1,r0,r1,ev,n}] }], any order.
 * info(fid) -> metadata from sampleInfo. Returns reports, best first: one per take,
 * { ...info, score, rawScore, verdict, stretch, transpose, songBpm, segments, variants, support }.
 */
export function buildReport(results, info) {
  const groups = [], list = [...results].sort((a, b) => b.score - a.score);
  for (const r of list) {
    const m = info(r.fid);
    const g = groups.find(g => {
      const h = g[0], hm = info(h.fid);
      if (hm.packId !== m.packId || overlap(h.segments, r.segments) <= 0.5) return false;
      const same = Math.abs(h.transpose - r.transpose) <= 0.5 && Math.abs(Math.log2(h.stretch / r.stretch)) <= 0.05;
      return same || samePhrase(hm, m);
    });
    g ? g.push(r) : groups.push([r]);
  }
  const rows = groups.map(g0 => {
    // show an unprocessed export when it scores within 10% of a pitched/formant-shifted one
    const top = g0[0].score, plain = g0.filter(r => !PROCESSED.test(stem(info(r.fid).name)) && r.score >= 0.9 * top);
    const g = plain.length && plain[0] !== g0[0] ? [plain[0], ...g0.filter(r => r !== plain[0])] : g0;
    const best = g[0], m = info(best.fid), bpm = sampleBpm(m);
    return { ...m, rawScore: best.score, stretch: best.stretch, transpose: best.transpose, segments: best.segments,
      songBpm: bpm ? Math.round((10 * bpm) / best.stretch) / 10 : null,
      variants: g.slice(1).map(r => ({ ...info(r.fid), score: r.score })) };
  });
  for (const r of rows) {
    const partners = rows.filter(o => o !== r && o.packId === r.packId && !samePhrase(o, r) && sameSongKey(o, r)
      && sameTempo(o.songBpm, r.songBpm) && overlap(o.segments, r.segments) < 0.5);
    const support = partners.reduce((a, o) => Math.max(a, o.rawScore), 0);
    r.support = partners.map(o => o.name);
    r.score = Math.round(100 * (r.rawScore + COHERENCE * Math.min(support, r.rawScore))) / 100;
    r.verdict = verdict(r.score);
  }
  return rows.sort((a, b) => b.score - a.score);
}
