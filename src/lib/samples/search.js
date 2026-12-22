// The sample matcher. It finds which library samples are in a song's stem by their pitch contour, in stages: hashed n-grams of the
// contour vote for (file, time offset, stretch), the best files are verified against the query, then matched again in windows.
// packUrl is null without a base and a slug, because /packs/<base>/<slug> is an empty page for any name at all.
export const FRAME_S = 0.02;
export const SR = 16000;
const LAG_SETS = [[4, 10, 20, 32, 48], [6, 15, 28, 42, 64]];
const DMAX = 12, NKEY1 = 25 ** 5, ZERO_KEY = 12 * (25 ** 5 - 1) / 24, HOLD = 10, OFF_BIN = 25, MAX_BUCKET_X = 30;
export const STRETCHES = Array.from({ length: 21 }, (_, i) => 2 ** ((i - 10) / 24));
const TOP_FILES = 2000, TOP_FRACTION = 0.05, LOCAL_BG = 128, FULL_VERIFY = 200, FULL_VERIFY_VOTE = 150;
const WIN = 120, WIN_HOP = 60, WIN_MIN_VOICED = 40;
const TOL = 0.5, TOL_TIGHT = 0.25, QBIN = 0.125, QLO = 20.0, QHI = 110.0, GAP_WEIGHT = 0.5;
const SEG_TOL = 6, SEG_MIN_WINDOWS = 3, EV_MIN = 0.1, SEG_COST = 0.75, SEG_COST_PER_DOUBLING = 0.25;
export const KIT_SEED = 2.0, STRONG = 4.0, POSSIBLE = 2.0;
// export: code k (1..255) -> MIDI base + (k - 1) * step per file; 0 = unvoiced. The file's
// base byte holds the base MIDI note (low 7 bits) and step 1/4 if its high bit is set, else 1/8.
const baseOf = b => b & 127, stepsPerSemitone = b => (b & 128 ? 4 : 8);

// numpy's round (and Python's round): half to even
export function rnd(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return (((f % 2) + 2) % 2 === 0) ? f : f + 1;
}

function percentile(sorted, q) {          // numpy 'linear' on an ascending array
  const h = q * (sorted.length - 1), lo = Math.floor(h), hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

function nanmedian(vals) {
  const a = vals.filter(v => !Number.isNaN(v)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// ---------------------------------------------------------------- pitch tracking

const YW = 800, TAU_MAX = 200, TAU_MIN = 13, HOP = 160, AP_MAX = 0.2, RMS_DB = -30.0;

export const yinFrameCount = len => 1 + Math.max(0, Math.floor((len - YW - TAU_MAX) / HOP));

/** Vectorised-YIN port, frames [f0, f1) of x (so a song can be split across workers):
 * per 10 ms frame (midi, aperiodicity, energy). Finish with yinFinish. */
export function yinFrames(x, f0, f1) {
  const n = f1 - f0;
  const L = YW + TAU_MAX;
  const xp = new Float64Array(n * HOP + L + HOP);
  const seg = x.subarray(f0 * HOP, Math.min(x.length, f0 * HOP + xp.length));
  xp.set(seg);
  const midi = new Float64Array(n), ap = new Float64Array(n), e0 = new Float64Array(n);
  const c = new Float64Array(L + 1), r = new Float64Array(TAU_MAX + 1), cmn = new Float64Array(TAU_MAX + 1);
  for (let f = 0; f < n; f++) {
    const o = f * HOP;
    c[0] = 0;
    for (let i = 0; i < L; i++) c[i + 1] = c[i] + xp[o + i] * xp[o + i];
    for (let t = 0; t <= TAU_MAX; t++) {
      let s = 0;
      for (let j = 0; j < YW; j++) s += xp[o + j] * xp[o + j + t];
      r[t] = s;
    }
    let cum = 0;
    cmn[0] = 2;
    for (let t = 1; t <= TAU_MAX; t++) {
      const d = c[YW] + (c[YW + t] - c[t]) - 2 * r[t];
      cum += d;
      cmn[t] = t < TAU_MIN ? 2.0 : d * t / Math.max(cum, 1e-12);
    }
    let tau = -1;
    for (let t = 0; t <= TAU_MAX; t++) if (cmn[t] < 0.15) { tau = t; break; }
    if (tau < 0) { tau = 0; for (let t = 1; t <= TAU_MAX; t++) if (cmn[t] < cmn[tau]) tau = t; }
    for (let k = 0; k < 12; k++) { const nx = Math.min(tau + 1, TAU_MAX); if (cmn[nx] < cmn[tau]) tau = nx; }
    tau = Math.min(Math.max(tau, 1), TAU_MAX - 1);
    const a = cmn[tau - 1], b = cmn[tau], cc = cmn[tau + 1], den = a - 2 * b + cc;
    let off = Math.abs(den) > 1e-9 ? 0.5 * (a - cc) / den : 0;
    off = Math.min(Math.max(off, -1), 1);
    midi[f] = 69 + 12 * Math.log2(SR / (tau + off) / 440);
    ap[f] = Math.min(Math.max(b, 0), 1);
    e0[f] = c[YW];
  }
  return { midi, ap, e0 };
}

/** Level in dB relative to the file's 99th-percentile frame (as melody.yin returns it). */
export function yinFinish({ midi, ap, e0 }) {
  const n = e0.length, rms = Float64Array.from(e0, e => 10 * Math.log10(e / YW + 1e-12));
  const ref = n ? percentile(Float64Array.from(rms).sort(), 0.99) : 0;
  for (let i = 0; i < n; i++) rms[i] -= ref;
  return { midi, ap, rms };
}

/** melody.yin: per 10 ms frame (midi, aperiodicity, level dB re p99). */
export function yin(x) { return yinFinish(yinFrames(x, 0, yinFrameCount(x.length))); }

/** melody.contour: voiced pitch, short blips dropped, octave jumps folded. */
export function contour(midi, ap, rms, apMax = AP_MAX, rmsMin = RMS_DB) {
  const n = midi.length, c = new Float64Array(n), v = new Uint8Array(n);
  for (let i = 0; i < n; i++) { v[i] = ap[i] < apMax && rms[i] > rmsMin ? 1 : 0; c[i] = v[i] ? midi[i] : NaN; }
  for (let i = 0; i < n;) {
    if (!v[i]) { i++; continue; }
    let j = i; while (j < n && v[j]) j++;
    if (j - i < 4) for (let k = i; k < j; k++) c[k] = NaN;
    i = j;
  }
  const med = new Float64Array(n).fill(NaN), buf = [];
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(c[i])) continue;
    buf.length = 0;
    for (let k = i - 7; k <= i + 7; k++) buf.push(k >= 0 && k < n ? c[k] : NaN);
    med[i] = nanmedian(buf);
  }
  for (let i = 0; i < n; i++) {
    const dev = c[i] - med[i];
    if (Math.abs(dev) > 9) c[i] -= 12 * rnd(dev / 12);
    if (Math.abs(c[i] - med[i]) > 9) c[i] = NaN;
  }
  return c;
}

/** 10 ms -> 20 ms frames: nanmedian of each pair. */
export function downsample(c) {
  const n = c.length >> 1, out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = c[2 * i], b = c[2 * i + 1];
    out[i] = Number.isNaN(a) ? b : Number.isNaN(b) ? a : (a + b) / 2;
  }
  return out;
}

/** melmatch.query_features: (contour with looser voicing, gap mask from strict voicing). */
export function queryFeatures(x) { return featuresFromPitch(yin(x)); }

/** queryFeatures from a finished pitch track (yinFinish output). */
export function featuresFromPitch({ midi, ap, rms }) {
  const qc = downsample(contour(midi, ap, rms, 0.35));
  const strict = downsample(contour(midi, ap, rms));
  const gap = Uint8Array.from(strict, v => Number.isNaN(v) ? 1 : 0);
  return { qc, gap };
}

// ---------------------------------------------------------------- hashing

function hold(c) {
  const n = c.length, out = Float64Array.from(c);
  let last = -1;
  const next = new Int32Array(n);
  let nx = n;
  for (let i = n - 1; i >= 0; i--) { if (!Number.isNaN(c[i])) nx = i; next[i] = nx; }
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(c[i])) { last = i; continue; }
    if (last >= 0 && i - last <= HOLD && next[i] - last <= HOLD + 1) out[i] = c[last];
  }
  return out;
}

/** (keys, anchor frames, anchor pitch) for a 20 ms contour; see melmatch.hashes. */
export function hashes(c) {
  const n = c.length, ch = hold(c);
  const keys = [], ts = [], ps = [];
  LAG_SETS.forEach((lags, fam) => {
    const last = lags[lags.length - 1];
    let prev = -1;
    for (let t = 0; t < n - last; t++) {
      const p0 = c[t];
      let ok = !Number.isNaN(p0), key = 0, zero = 0;
      for (const lag of lags) {
        const d = ch[t + lag] - p0;
        if (Number.isNaN(d)) ok = false;
        const di = Number.isNaN(d) ? DMAX : Math.min(Math.max(rnd(d), -DMAX), DMAX) + DMAX;
        key = key * 25 + di;
        zero = zero * 25 + DMAX;
      }
      if (ok && key === zero) ok = false;
      const keep = ok && key !== prev;
      prev = ok ? key : -1;
      if (keep) { keys.push(key + fam * NKEY1); ts.push(t); ps.push(p0); }
    }
  });
  return { keys: Int32Array.from(keys), ts: Int32Array.from(ts), ps: Float64Array.from(ps) };
}

/** hashes() on contour codes codes[a:b] of a file with base byte bb (integer steps; same
 * keys, since every difference is a whole number of steps and rounds the same). Fills
 * sc.k/t and sc.p (anchor pitch in eighth tones). */
function hashCodes(codes, a, b, bb, sc) {
  const U = stepsPerSemitone(bb), up = 8 / U, base8 = baseOf(bb) * 8 - up;
  const n = b - a, held = sc.held, next = sc.next;
  let nx = n;
  for (let i = n - 1; i >= 0; i--) { if (codes[a + i]) nx = i; next[i] = nx; }
  let last = -1;
  for (let i = 0; i < n; i++) {
    const c = codes[a + i];
    if (c) { last = i; held[i] = c; continue; }
    held[i] = last >= 0 && i - last <= HOLD && next[i] - last <= HOLD + 1 ? codes[a + last] : 0;
  }
  let m = 0;
  for (let fam = 0; fam < 2; fam++) {
    const lags = LAG_SETS[fam], last = lags[4];
    let prev = -1;
    for (let t = 0; t < n - last; t++) {
      const p0 = codes[a + t];
      let key = -1;
      if (p0) {
        key = 0;
        for (let l = 0; l < 5; l++) {
          const h = held[t + lags[l]];
          if (!h) { key = -1; break; }
          const dq = h - p0;                                  // steps
          let d = Math.floor(dq / U);
          const r2 = 2 * (dq - d * U);
          if (r2 > U || (r2 === U && (d & 1))) d++;           // half to even
          key = key * 25 + (d < -DMAX ? 0 : d > DMAX ? 2 * DMAX : d + DMAX);
        }
        if (key === ZERO_KEY) key = -1;
      }
      if (key >= 0 && key !== prev) { sc.k[m] = key + fam * NKEY1; sc.t[m] = t; sc.p[m] = base8 + p0 * up; m++; }
      prev = key;
    }
  }
  return m;
}

export function stretchContour(c, s) {
  const n = Math.floor(c.length / s), out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = c[Math.min(rnd(i * s), c.length - 1)];
  return out;
}

// ---------------------------------------------------------------- index

/** Export codes -> 20 ms contour (MIDI, NaN unvoiced). */
export function codesToContour(codes, bb) {
  const out = new Float64Array(codes.length), base = baseOf(bb), step = 1 / stepsPerSemitone(bb);
  for (let i = 0; i < codes.length; i++) { const k = codes[i]; out[i] = k ? base + (k - 1) * step : NaN; }
  return out;
}

export class WebIndex {
  /** codes: Uint8Array contours, offsets: Uint32Array (n+1), samples: metadata (index.js loadMeta) */
  constructor(codes, offsets, bases, samples) {
    this.codes = codes;
    this.bases = bases;
    this.offsets = offsets;
    this.samples = samples;
    this.n = offsets.length - 1;
  }

  contour(fid) { return codesToContour(this.codes.subarray(this.offsets[fid], this.offsets[fid + 1]), this.bases[fid]); }

  /** Rebuild stage-1 postings from the contours (two passes: count, then fill). */
  build(onProgress = () => {}) {
    const NK = 2 * NKEY1;
    let maxLen = 0;
    for (let f = 0; f < this.n; f++) maxLen = Math.max(maxLen, this.offsets[f + 1] - this.offsets[f]);
    const sc = { held: new Int32Array(maxLen), next: new Int32Array(maxLen), k: new Int32Array(2 * maxLen), t: new Int32Array(2 * maxLen), p: new Uint16Array(2 * maxLen) };
    const counts = new Uint32Array(NK + 1);
    for (let f = 0; f < this.n; f++) {
      const m = hashCodes(this.codes, this.offsets[f], this.offsets[f + 1], this.bases[f], sc);
      for (let i = 0; i < m; i++) counts[sc.k[i]]++;
      if (f % 20000 === 0) onProgress(0.5 * f / this.n);
    }
    // crowded keys are never read at search time: empty them before filling, saving their postings
    this.computeIdf(k => counts[k]);
    for (let k = 0; k < NK; k++) if (this.idf[k] === 0) counts[k] = 0;
    for (let k = 0; k < NK; k++) counts[k + 1] += counts[k];   // counts[k] = end of key k
    const total = counts[NK - 1];
    this.pFile = new Uint32Array(total);
    this.pT = new Uint16Array(total);
    this.pP8 = new Uint16Array(total);                        // anchor pitch, eighth tones
    for (let f = this.n - 1; f >= 0; f--) {                   // backwards fill keeps files ascending
      const m = hashCodes(this.codes, this.offsets[f], this.offsets[f + 1], this.bases[f], sc);
      for (let i = m - 1; i >= 0; i--) {
        if (this.idf[sc.k[i]] === 0) continue;
        const at = --counts[sc.k[i]];
        this.pFile[at] = f; this.pT[at] = sc.t[i]; this.pP8[at] = sc.p[i];
      }
      if (f % 20000 === 0) onProgress(1 - 0.5 * f / this.n);
    }
    counts[NK] = total;                                       // now counts[k] = start of key k
    this.keyStart = counts;
    onProgress(1);
    return this;
  }

  /** Postings for caching (e.g. IndexedDB), and restoring them without a rebuild. */
  postings() { return { keyStart: this.keyStart, pFile: this.pFile, pT: this.pT, pP8: this.pP8, idf: this.idf }; }
  setPostings(p) { Object.assign(this, p); return this; }

  /** IDF per lag family: common shapes count for little, crowded keys not at all. */
  computeIdf(count) {
    this.idf = new Float32Array(2 * NKEY1);
    for (let fam = 0; fam < 2; fam++) {
      let sum = 0, nz = 0;
      for (let k = fam * NKEY1; k < (fam + 1) * NKEY1; k++) { const d = count(k); sum += d; if (d > 0) nz++; }
      const mean = sum / Math.max(1, nz);
      for (let k = fam * NKEY1; k < (fam + 1) * NKEY1; k++) {
        const d = count(k);
        this.idf[k] = d > MAX_BUCKET_X * mean ? 0 : Math.fround(Math.log1p(mean / (d + 1)));
      }
    }
  }
}

// ---------------------------------------------------------------- stage 1: votes

/** Stable LSD radix sort of n votes by (f, lo), 11-bit digits; returns sorted copies. */
function sortVotes(f, lo, w, n, fBits, loBits) {
  let a = { f, lo, w }, b = { f: new Uint32Array(n), lo: new Uint32Array(n), w: new Float32Array(n) };
  const cnt = new Uint32Array(2049);
  const pass = (src, dst, key, shift) => {
    cnt.fill(0);
    const k = src[key];
    for (let i = 0; i < n; i++) cnt[((k[i] >>> shift) & 2047) + 1]++;
    for (let d = 0; d < 2048; d++) cnt[d + 1] += cnt[d];
    for (let i = 0; i < n; i++) {
      const at = cnt[(k[i] >>> shift) & 2047]++;
      dst.f[at] = src.f[i]; dst.lo[at] = src.lo[i]; dst.w[at] = src.w[i];
    }
  };
  for (const [key, bits] of [["lo", loBits], ["f", fBits]]) {
    for (let shift = 0; shift < bits; shift += 11) { pass(a, b, key, shift); [a, b] = [b, a]; }
  }
  return a;
}

/** melmatch.candidates: [{fid, votes, s, T, b}], best first. */
export function candidates(idx, qc, top) {
  const nf = idx.n, fBits = Math.max(1, Math.ceil(Math.log2(nf + 1)));
  const best = new Float32Array(nf), bestS = new Float32Array(nf), bestT = new Int16Array(nf), bestB = new Float32Array(nf);
  for (const s of STRETCHES) {
    const qs = stretchContour(qc, s);
    const { keys, ts, ps } = hashes(qs);
    const sel = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (idx.idf[k] > 0 && idx.keyStart[k + 1] > idx.keyStart[k]) sel.push(i);
    }
    if (!sel.length) continue;
    let wsum = 0;
    for (const i of sel) wsum += idx.idf[keys[i]];
    const wmean = wsum / sel.length;
    // every posting of every query key is a vote for (file, transposition T, offset bin)
    let nv = 0;
    for (const i of sel) nv += idx.keyStart[keys[i] + 1] - idx.keyStart[keys[i]];
    const vf = new Uint32Array(nv), vT = new Uint8Array(nv), vo = new Int32Array(nv), vw = new Float32Array(nv);
    let n = 0, omin = Infinity, omax = -Infinity;
    for (const i of sel) {
      const k = keys[i], w = idx.idf[k], p0 = ps[i], t0 = ts[i];
      for (let p = idx.keyStart[k]; p < idx.keyStart[k + 1]; p++) {
        const T = rnd(p0 - idx.pP8[p] / 8);
        if (T > 12 || T < -12) continue;
        const off = Math.floor((t0 - idx.pT[p]) / OFF_BIN);
        if (off < omin) omin = off;
        if (off > omax) omax = off;
        vf[n] = idx.pFile[p]; vT[n] = T + 12; vo[n] = off; vw[n] = w; n++;
      }
    }
    if (!n) continue;
    // bins laid out like numpy's: bid = (file * 25 + T) * span + (off - omin), sorted by (file, lo)
    const span = omax - omin + 2, vl = new Uint32Array(vo.buffer, 0, n);
    for (let i = 0; i < n; i++) vl[i] = vT[i] * span + (vo[i] - omin);
    const sv = sortVotes(vf.subarray(0, n), vl, vw.subarray(0, n), n, fBits, Math.ceil(Math.log2(25 * span + 1)));
    // unique bins and their summed votes (stable sort: same summation order as bincount)
    const uf = new Uint32Array(n), ul = new Uint32Array(n), sc0 = new Float64Array(n);
    let m = 0;
    for (let i = 0; i < n; i++) {
      if (m && uf[m - 1] === sv.f[i] && ul[m - 1] === sv.lo[i]) { sc0[m - 1] += sv.w[i]; continue; }
      uf[m] = sv.f[i]; ul[m] = sv.lo[i]; sc0[m] = sv.w[i]; m++;
    }
    // + next transposition bin (same file, lo + span), then + next offset bin (lo + 1)
    const sc1 = new Float64Array(m);
    for (let i = 0, j = 0; i < m; i++) {
      sc1[i] = sc0[i];
      if (Math.floor(ul[i] / span) >= 24) continue;
      const tl = ul[i] + span;
      if (j < i) j = i;
      while (j < m && uf[j] === uf[i] && ul[j] < tl) j++;
      if (j < m && uf[j] === uf[i] && ul[j] === tl) sc1[i] += sc0[j];
    }
    const sc = new Float64Array(m);
    for (let i = 0; i < m; i++) sc[i] = sc1[i] + (i + 1 < m && uf[i + 1] === uf[i] && ul[i + 1] === ul[i] + 1 ? sc1[i + 1] : 0);
    // groups = (file, T): contiguous runs
    const gStart = [], gF = [], gT = [];
    for (let i = 0; i < m; i++) {
      const T = Math.floor(ul[i] / span);
      if (!gF.length || gF[gF.length - 1] !== uf[i] || gT[gT.length - 1] !== T) { gF.push(uf[i]); gT.push(T); gStart.push(i); }
    }
    gStart.push(m);
    // chance level per (file, T): its vote mass spread over all offsets (+ the next T's)
    const G = gF.length, expG = new Float64Array(G);
    for (let gi = 0; gi < G; gi++) {
      let mass = 0;
      for (let i = gStart[gi]; i < gStart[gi + 1]; i++) mass += sc0[i];
      const fid = gF[gi], rlen = idx.offsets[fid + 1] - idx.offsets[fid];
      expG[gi] = 2 * mass / ((qs.length + rlen) / OFF_BIN);
    }
    const expM = new Float64Array(G);
    for (let gi = 0; gi < G; gi++) {
      expM[gi] = expG[gi] + (gT[gi] < 24 && gi + 1 < G && gF[gi + 1] === gF[gi] && gT[gi + 1] === gT[gi] + 1 ? expG[gi + 1] : 0);
    }
    // per group: top 3 clusters by excess, summed; offset of the best one
    let curFid = -1, fBest = 0, fT = 0, fOff = 0;
    const flush = () => {
      if (curFid >= 0 && fBest > best[curFid]) { best[curFid] = fBest; bestS[curFid] = s; bestT[curFid] = fT; bestB[curFid] = s * (fOff + 1.0) * OFF_BIN; }
    };
    for (let gi = 0; gi < G; gi++) {
      const e = expM[gi], pen = e + 2 * Math.sqrt(e * wmean);
      let e1 = -Infinity, e2 = -Infinity, e3 = -Infinity, i1 = -1;   // top 3 excesses (first wins ties)
      for (let i = gStart[gi]; i < gStart[gi + 1]; i++) {
        const x = sc[i] - pen;
        if (x > e1) { e3 = e2; e2 = e1; e1 = x; i1 = i; } else if (x > e2) { e3 = e2; e2 = x; } else if (x > e3) e3 = x;
      }
      const tot = (e1 > 0 ? e1 : 0) + (e2 > 0 ? e2 : 0) + (e3 > 0 ? e3 : 0);
      const fid = gF[gi], T = gT[gi] - 12;
      if (fid !== curFid) { flush(); curFid = fid; fBest = 0; fT = 0; fOff = 0; }
      if (tot > 0 && tot > fBest) { fBest = tot; fT = T; fOff = (ul[i1] % span) + omin; }
    }
    flush();
  }
  const order = [];
  for (let f = 0; f < nf; f++) if (best[f] > 0) order.push(f);
  order.sort((a, b) => best[b] - best[a]);
  return order.slice(0, top).map(f => ({ fid: f, votes: best[f], s: bestS[f], T: bestT[f], b: bestB[f] }));
}

// ---------------------------------------------------------------- stage 2: verify

export class QueryTable {
  constructor(qc, gap) {
    this.n = qc.length;
    this.nb = Math.floor((QHI - QLO) / QBIN) + 1;
    const n = this.n, nb = this.nb;
    this.hit = new Uint8Array((nb + 1) * n);
    for (const tol of [TOL, TOL_TIGHT]) {
      for (let t = 0; t < n; t++) {
        const q = qc[t];
        if (Number.isNaN(q)) continue;
        const lo = Math.ceil((q - tol - QLO) / QBIN), hi = Math.floor((q + tol - QLO) / QBIN);
        for (let b = Math.max(lo, 0); b <= Math.min(hi, nb - 1); b++) this.hit[b * n + t]++;
      }
    }
    for (let t = 0; t < n; t++) this.hit[nb * n + t] = (gap ? gap[t] : Number.isNaN(qc[t])) ? 2 : 0;
    this.gapCum = new Int32Array(n + 2);
    for (let t = 0; t < n; t++) this.gapCum[t + 2] = this.gapCum[t] + this.hit[nb * n + t];
    let nnz = 0;
    for (let i = 0; i < nb * n; i++) if (this.hit[i]) nnz++;
    this.rowStart = new Int32Array(nb + 1); this.rowT = new Int32Array(nnz); this.rowV = new Uint8Array(nnz);
    for (let b = 0, e = 0; b < nb; b++) {
      for (let t = 0; t < n; t++) { const v = this.hit[b * n + t]; if (v) { this.rowT[e] = t; this.rowV[e++] = v; } }
      this.rowStart[b + 1] = e;
    }
  }

  /** Window frames to look up: (rows, cols, denominator). */
  frames(w, s, T) {
    const L = Math.max(2, rnd(w.length * s)), rows = [], cols = [];
    let nv = 0, ng = 0, vc = 0, gc = 0;
    for (let k = 0; k < L; k++) {
      const x = w[Math.min(rnd(k / s), w.length - 1)] + T;
      if (Number.isNaN(x)) { if (gc++ % 2 === 0) { rows.push(-1); cols.push(k); ng++; } }
      else {
        if (vc++ % 2 === 0) {
          const b = rnd((x - QLO) / QBIN);
          rows.push(b >= 0 && b < this.nb ? b : -2); cols.push(k); nv++;
        }
      }
    }
    return { L, rows, cols, nv, denom: 2 * (nv + GAP_WEIGHT * ng) };
  }

  /** Agreement (0..1) of window w at every query start position (QueryTable.scores). */
  scores(w, s, T) {
    const { L, rows, cols, nv, denom } = this.frames(w, s, T);
    const n = this.n - L + 1;
    if (n <= 0 || nv === 0) return new Float32Array(0);
    const acc = new Int32Array(n), gacc = new Int32Array(n);
    const rs = this.rowStart, rt = this.rowT, rv = this.rowV;
    for (let q = 0; q < rows.length; q++) {
      const r = rows[q], c = cols[q];
      if (r >= 0) {
        for (let e = rs[r]; e < rs[r + 1]; e++) { const j = rt[e] - c; if (j >= 0 && j < n) acc[j] += rv[e]; }
      }
    }
    // gap frames come in runs at stride 2: each run is one difference of the
    // stride-2 prefix sums gq (gq[x + 2] = gap[x] + gq[x])
    const gq = this.gapCum;
    for (let q = 0; q < rows.length; q++) {
      if (rows[q] !== -1) continue;
      const c0 = cols[q];
      let c1 = c0;
      while (q + 1 < rows.length && rows[q + 1] === -1 && cols[q + 1] === c1 + 2) { q++; c1 += 2; }
      for (let j = 0; j < n; j++) gacc[j] += gq[c1 + j + 2] - gq[c0 + j];
    }
    const out = new Float32Array(n);
    for (let j = 0; j < n; j++) out[j] = (acc[j] + GAP_WEIGHT * gacc[j]) / denom;
    return out;
  }

  /** Scores at explicit start positions only (for local evidence). */
  scoresAt(fr, pos, Out = Float32Array) {
    const out = new Out(pos.length), hit = this.hit, N = this.n, nb = this.nb;
    for (let p = 0; p < pos.length; p++) {
      const j = pos[p];
      let acc = 0;
      for (let q = 0; q < fr.rows.length; q++) {
        const r = fr.rows[q];
        if (r >= 0) acc += hit[r * N + fr.cols[q] + j];
        else if (r === -1) acc += GAP_WEIGHT * hit[nb * N + fr.cols[q] + j];
      }
      out[p] = acc / fr.denom;
    }
    return out;
  }
}

/** np.percentile(x, 90): quickselect for the two order statistics around it. */
const _sel = { buf: new Float32Array(0) };
function p90(x) {
  const n = x.length, h = 0.9 * (n - 1), lo = Math.floor(h);
  if (_sel.buf.length < n) _sel.buf = new Float32Array(n * 2);
  const a = _sel.buf;
  a.set(x);
  let l = 0, r = n - 1;
  while (l < r) {                                    // Hoare quickselect for rank lo
    const piv = a[(l + r) >> 1];
    let i = l, j = r;
    while (i <= j) {
      while (a[i] < piv) i++;
      while (a[j] > piv) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (lo <= j) r = j; else if (lo >= i) l = i; else break;
  }
  const vlo = a[lo];
  if (lo + 1 >= n) return vlo;
  let vhi = Infinity;                                // rank lo + 1 = min of everything above
  for (let k = lo + 1; k < n; k++) if (a[k] < vhi) vhi = a[k];
  return vlo + (h - lo) * (vhi - vlo);
}

export function windows(rc) {
  const out = [];
  for (let w0 = 0; w0 < Math.max(1, rc.length - (WIN >> 1)); w0 += WIN_HOP) {
    let v = 0;
    for (let i = w0; i < Math.min(rc.length, w0 + WIN); i++) if (!Number.isNaN(rc[i])) v++;
    if (v >= WIN_MIN_VOICED) out.push(w0);
  }
  return out;
}

/** local_evidence: cheap re-ranking score along the stage-1 alignment line. */
export function localEvidence(qt, rc, s0, T0, b0, bgpos) {
  const wins = windows(rc);
  if (!wins.length) return 0;
  const tol = Math.trunc(s0 * OFF_BIN + 2 * SEG_TOL);
  let bestTotal = 0;
  for (const T of [T0, T0 + 0.5]) {
    let total = 0;
    for (const w0 of wins) {
      const w = rc.subarray(w0, Math.min(rc.length, w0 + WIN));
      const fr = qt.frames(w, s0, T);
      const n = qt.n - fr.L + 1;
      if (n <= 0 || fr.nv === 0) continue;
      const bg = qt.scoresAt(fr, bgpos.filter(j => j < n));
      if (bg.length < 10) continue;
      const p99 = percentile(bg.sort(), 0.99);
      const c = rnd(s0 * w0 + b0), loc = [];
      for (let j = Math.max(0, c - tol); j < Math.min(n, c + tol + 1); j++) loc.push(j);
      if (!loc.length) continue;
      const ls = qt.scoresAt(fr, loc, Float64Array);       // float64 like melmatch; chance level float32
      let best = -1;
      for (const v of ls) if (v > best) best = v;
      const ev = best - p99;
      if (ev > EV_MIN) total += ev;
    }
    bestTotal = Math.max(bestTotal, total);
  }
  return bestTotal;
}

function median(a) { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

/** _segments: lines from >=2 windows' best positions, every window rescored on each. */
function segments(rows, s, rev) {
  if (rows.length < SEG_MIN_WINDOWS) return { score: 0, segs: [] };
  const cost = SEG_COST + SEG_COST_PER_DOUBLING * Math.max(0, Math.log2(rows.length / 12));
  let seeds = rows.map(({ w0, sc, bg }) => {
    let j = 0;
    for (let i = 1; i < sc.length; i++) if (sc[i] > sc[j]) j = i;
    return { w0, j, ev: sc[j] - bg };
  }).filter(x => x.ev > EV_MIN);
  const b = seeds.map(x => x.j - s * x.w0), used = new Uint8Array(seeds.length), lines = [];
  const order = seeds.map((_, i) => i).sort((a, c) => seeds[c].ev - seeds[a].ev);
  for (const i of order) {
    if (used[i]) continue;
    const memb = [];
    for (let k = 0; k < seeds.length; k++) if (!used[k] && Math.abs(b[k] - b[i]) <= SEG_TOL) { memb.push(b[k]); used[k] = 1; }
    if (memb.length >= 2) lines.push(median(memb));
  }
  const segs = [];
  for (const bl of lines) {
    const mem = [];
    for (const { w0, sc, bg } of rows) {
      const j = rnd(s * w0 + bl), lo = Math.max(0, j - SEG_TOL), hi = Math.min(sc.length, j + SEG_TOL + 1);
      if (hi <= lo) continue;
      let k = lo;
      for (let i = lo + 1; i < hi; i++) if (sc[i] > sc[k]) k = i;
      let floor = bg;
      if (rev) { const rv = rev.get(w0); let mx = -Infinity; for (let i = lo; i < hi; i++) if (rv[i] > mx) mx = rv[i]; floor = Math.max(bg, mx); }
      const ev = sc[k] - floor;
      if (ev > EV_MIN) mem.push({ w0, k, ev });
    }
    let run = [];
    for (const r of [...mem, null]) {
      if (r && (!run.length || r.w0 - run[run.length - 1].w0 <= 2 * WIN_HOP)) { run.push(r); continue; }
      const ev = run.reduce((a, x) => a + x.ev, 0) - cost;
      if (run.length >= SEG_MIN_WINDOWS && ev > 0) {
        segs.push([Math.min(...run.map(x => x.k)), Math.max(...run.map(x => x.k)) + Math.trunc(WIN * s),
          run[0].w0, run[run.length - 1].w0 + WIN, ev, run.length]);
      }
      run = r ? [r] : [];
    }
  }
  segs.sort((a, c) => c[4] - a[4]);
  const kept = [];
  for (const g of segs) {
    let ov = 0;
    for (const k of kept) ov += Math.max(0, Math.min(g[1], k[1]) - Math.max(g[0], k[0]));
    if (ov < 0.5 * (g[1] - g[0])) kept.push(g);
  }
  const score = kept.reduce((a, g) => a + g[4], 0);
  kept.sort((a, c) => a[0] - c[0] || a[1] - c[1]);
  return { score, segs: kept.map(g => ({ q0: g[0] * FRAME_S, q1: g[1] * FRAME_S, r0: g[2] * FRAME_S, r1: g[3] * FRAME_S, ev: g[4], n: g[5] })) };
}

/** melmatch.verify: exact alignment of one candidate. null when it isn't a match. */
export function verify(qt, rc, s0, T0) {
  const wins = windows(rc);
  if (!wins.length) return null;
  const run = (s, T) => {
    const rows = [];
    for (const w0 of wins) {
      const sc = qt.scores(rc.subarray(w0, Math.min(rc.length, w0 + WIN)), s, T);
      if (sc.length) rows.push({ w0, sc, bg: p90(sc) });
    }
    const { score, segs } = segments(rows, s);
    return { best: { score, s, T, segs }, rows };
  };
  const better = (a, b) => (b.score > a.score ? b : a);
  let { best, rows } = run(s0, T0);
  if (best.score <= 0) {
    if (rows.filter(r => Math.max(...r.sc) - r.bg > EV_MIN).length < 2) return null;
    best = run(s0, T0 + 0.5).best;
    if (best.score <= 0) return null;
  }
  for (const d of [-0.5, -0.25, 0.25, 0.5]) best = better(best, run(s0, T0 + d).best);
  const T1 = best.T;
  for (const d of [-0.125, 0.125]) best = better(best, run(s0, T1 + d).best);
  for (const k of [-4, -3, -2, -1, 1, 2, 3, 4]) best = better(best, run(s0 * 2 ** (k / 24), best.T).best);
  const s1 = best.s;
  for (const k of [-1, 1]) best = better(best, run(s1 * 2 ** (k / 48), best.T).best);
  if (best.score > 0) {   // melody control: the same windows time-reversed at the same spot
    const { s, T } = best, rows2 = run(s, T).rows, rev = new Map();
    for (const { w0 } of rows2) rev.set(w0, qt.scores(rc.subarray(w0, Math.min(rc.length, w0 + WIN)).slice().reverse(), s, T));
    const r = segments(rows2, s, rev);
    best = { score: r.score, s, T, segs: r.segs };
  }
  return { score: best.score, stretch: best.s, transpose: best.T, segments: best.segs };
}

// ---------------------------------------------------------------- search

export function makeBgpos(n, count = LOCAL_BG, seed = 12345) {
  let x = seed >>> 0;
  const out = new Int32Array(count);
  for (let i = 0; i < count; i++) { x = (x * 1664525 + 1013904223) >>> 0; out[i] = x % Math.max(1, n); }
  return out.sort();
}

/**
 * Full search. Calls onResult(result) for every verified hit as it is found (in re-ranked
 * order, so the best usually come first), and onProgress(stage, fraction).
 * Returns all results, best first.
 */
export function search(idx, qc, gap, { onResult = () => {}, onProgress = () => {}, bgpos = null, nVerify = null } = {}) {
  const qt = new QueryTable(qc, gap);
  nVerify = nVerify || nVerifyFor(idx.samples.catalog);
  onProgress("votes", 0);
  let cands = candidates(idx, qc, nVerify);
  onProgress("rerank", 0);
  if (cands.length > FULL_VERIFY) {
    const bg = bgpos || makeBgpos(qt.n, LOCAL_BG);
    const ev = cands.map((c, i) => {
      if (i % 1000 === 0) onProgress("rerank", i / cands.length);
      return localEvidence(qt, idx.contour(c.fid), c.s, c.T, c.b, bg);
    });
    cands = pickForVerify(cands, ev);
  }
  const results = new Map();
  const verifyOne = (c, i, total) => {
    const r = verify(qt, idx.contour(c.fid), c.s, c.T);
    onProgress("verify", i / total);
    if (r && r.score > 0 && (!results.has(c.fid) || r.score > results.get(c.fid).score)) {
      const res = { fid: c.fid, ...r, ...sampleInfo(idx, c.fid) };
      results.set(c.fid, res);
      onResult(res);
    }
  };
  cands.forEach((c, i) => verifyOne(c, i, cands.length));
  // kit expansion: verify every sibling in a credible hit's folder, seeded with its alignment
  const sib = kitJobs(idx, [...results.values()]);
  sib.forEach((c, i) => verifyOne(c, i, sib.length));
  return [...results.values()].sort((a, b) => b.score - a.score);
}

/** The FULL_VERIFY candidates with the most local evidence (in that order), plus stage 1's
 * FULL_VERIFY_VOTE best by vote. */
export function pickForVerify(cands, ev) {
  if (cands.length <= FULL_VERIFY) return cands;
  const byEv = cands.map((_, i) => i).sort((a, b) => ev[b] - ev[a]).slice(0, FULL_VERIFY);
  const keep = [...new Set([...byEv, ...cands.slice(0, FULL_VERIFY_VOTE).map((_, i) => i)])];
  return keep.map(i => cands[i]);
}

/** Producers use kits: every sibling in a credible hit's folder, seeded with its alignment. */
export function kitJobs(idx, results) {
  const seeds = results.filter(r => r.score >= KIT_SEED).sort((a, b) => b.score - a.score);   // strongest kit-mate seeds
  const seen = new Set(seeds.map(r => r.fid)), sib = [];
  for (const h of seeds) {
    for (const f of idx.folderMembers(idx.samples.folder[h.fid])) {
      if (seen.has(f)) continue;
      seen.add(f);
      sib.push({ fid: f, s: h.stretch, T: rnd(h.transpose) });
    }
  }
  return sib;
}

export const nVerifyFor = n => Math.max(TOP_FILES, Math.floor(TOP_FRACTION * n));

WebIndex.prototype.folderMembers = function (folder) {
  const a = this.samples.folderStart;
  return Array.from({ length: a[folder + 1] - a[folder] }, (_, i) => a[folder] + i);
};

export function sampleInfo(idx, fid) {
  const s = idx.samples, p = s.packs[s.pack[fid]], [name, bpm, key] = s.file[fid];
  const uuid = s.uuidHex(fid);
  return { fid, uuid, name, pack: p.name, packId: s.pack[fid], provider: p.provider, folder: s.folders[s.folder[fid]], bpm: bpm || null, key: key || null,
    url: `https://splice.com/sounds/sample/${uuid}`, packUrl: p.base && p.slug ? `https://splice.com/sounds/packs/${encodeURIComponent(p.base)}/${encodeURIComponent(p.slug)}/samples` : null };
}

export function verdict(score) { return score >= STRONG ? "STRONG" : score >= POSSIBLE ? "POSSIBLE" : "WEAK"; }
