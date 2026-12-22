// Decoding only: the published index is written elsewhere, in this format.
// Contour codec: lossless context-modelled binary range coder for the index's pitch contours.
// One model for both directions, so they can never disagree. tests/song-index.test.js encodes through it.
//
// A contour is one byte per 20 ms frame: 0 = unvoiced, k = pitch step. Consecutive voiced frames
// mostly repeat the same pitch, so we code, per frame:
//   voiced?          context: previous voicing and how long the current run has lasted
//   pitch delta      context: the previous two deltas and what an earlier similar passage did next
// The "earlier similar passage" is a match model. Wet/dry/double exports of one take have almost
// the same contour, so finding the last place these deltas occurred predicts the next delta well.
//
// Blocks are coded independently, so a pool of workers can decode them in parallel.

const PBITS = 16, RATE_F = 4, RATE_S = 7, TOP = 2 ** 24;
const HASH_BITS = 20, MINLEN = 6;

// Two-rate adaptive probability of a 0 bit: fast and slow estimates averaged.
class Model {
  constructor(n) { this.f = new Uint16Array(n).fill(1 << (PBITS - 1)); this.s = new Uint16Array(n).fill(1 << (PBITS - 1)); }
}

class Decoder {
  constructor(buf) { this.buf = buf; this.i = 1; this.range = 0xFFFFFFFF; this.code = 0; for (let k = 0; k < 4; k++) this.code = (this.code * 256 + (buf[this.i++] | 0)); }
  bit(m, c) {
    const f = m.f[c], s = m.s[c], p = (f + s) >>> 1;
    const bound = Math.floor(this.range / 65536) * (p < 32 ? 32 : p > 65503 ? 65503 : p);
    let b;
    if (this.code < bound) { this.range = bound; m.f[c] = f + ((65535 - f) >> RATE_F); m.s[c] = s + ((65535 - s) >> RATE_S); b = 0; }
    else { this.code -= bound; this.range -= bound; m.f[c] = f - (f >> RATE_F); m.s[c] = s - (s >> RATE_S); b = 1; }
    while (this.range < TOP) { this.range *= 256; this.code = this.code * 256 + (this.buf[this.i++] | 0); }
    return b;
  }
}

// The whole model, parameterised by a "bit" function: bit(modelArray, ctx, valueIfEncoding) -> bit.
export function codeBlock(bit, codes, offsets, f0, f1, bases, enc) {
  const mV = new Model(2 * 16 * 16), mZ = new Model(2 * 7 * 7 * 12), mS = new Model(9 * 4 * 3), mM = new Model(2 * 24 * 5 * 3);
  const mE = new Model(3 * 32 * 2), mR = new Model(4 * 2 + 4 * 32 * 2 + 2);
  const total = offsets[f1] - offsets[f0];
  const hist = new Int8Array(total + 1), table = new Int32Array(1 << HASH_BITS);
  let hn = 0, h = 0, ptr = 0, mlen = 0;                // voiced-delta history and match pointer

  const eg = (m, base, v) => {                         // adaptive Exp-Golomb, base selects the context set
    let k = 0;
    if (enc) { while (((v + 1) >>> (k + 1)) > 0) { bit(m, base + Math.min(k, 15), 1); k++; } bit(m, base + Math.min(k, 15), 0); }
    else { while (bit(m, base + Math.min(k, 15))) k++; }
    let x = 1;
    for (let j = k - 1; j >= 0; j--) x = (x << 1) | bit(m, base + 16 + Math.min(j, 15), enc ? ((v + 1) >>> j) & 1 : 0);
    return x - 1;
  };

  for (let fid = f0; fid < f1; fid++) {
    const a = offsets[fid], len = offsets[fid + 1] - a, q = bases[fid] >> 7;
    let prevV = 0, run = 0, last = 0, d1 = 0, d2 = 0, gap = 0;
    for (let t = 0; t < len; t++) {
      const cur = enc ? codes[a + t] : 0;
      // voicing
      const rb = run > 127 ? 7 : 31 - Math.clz32(run + 1);
      const pv = prevV ? 1 : 0;
      const vctx = pv * 256 + rb * 16 + (ptr && pv ? (hist[ptr] === 127 ? 2 : 1) : 0);
      const v = bit(mV, vctx, cur ? 1 : 0);
      if (!v) {
        if (prevV) { run = 0; h = 0; }
        run++; prevV = 0; gap++;
        if (!enc) codes[a + t] = 0;
        continue;
      }
      if (!prevV) {
        // new voiced run: a delta from the last voiced pitch in this file, or an absolute first code
        const first = last === 0, set = first ? 0 : 1 + Math.min(gap >> 4, 1);
        if (first) {
          const code = eg(mE, set * 32, enc ? cur - 1 : 0) + 1;
          last = code;
        } else {
          const dv = enc ? cur - last : 0;
          const neg = bit(mR, q, dv < 0 ? 1 : 0);
          const mag = eg(mE, set * 32, enc ? Math.abs(dv) : 0);
          last += neg ? -mag : mag;
        }
        d1 = d2 = 0; run = 0; ptr = 0; mlen = 0; h = 0; gap = 0;
      } else {
        // continuing: code the delta
        const pred = ptr ? hist[ptr] : 127;
        const lb = mlen < 16 ? 0 : mlen < 40 ? 1 : 2;
        const pc = pred === 127 ? 0 : pred === 0 ? 1 + lb : 4 + lb;      // 0 none, 1-3 predicts 0, 4-6 predicts move
        const c1 = d1 < -3 ? 0 : d1 > 3 ? 6 : d1 + 3, c2 = d2 < -3 ? 0 : d2 > 3 ? 6 : d2 + 3;
        const dv = enc ? cur - last : 0;
        let d;
        if (!bit(mZ, ((q * 7 + c1) * 7 + c2) * 12 + pc, dv !== 0 ? 1 : 0)) d = 0;
        else {
          const ps = pred === 127 || pred === 0 ? 0 : pred < 0 ? 1 : 2;
          const s1 = d1 === 0 ? 0 : d1 < 0 ? 1 : 2, s2 = d2 === 0 ? 0 : d2 < 0 ? 1 : 2;
          const neg = bit(mS, ((s1 * 3 + s2) * 4 + (ps ? ps + lb % 2 : 0)) * 3 + (lb === 2 ? 1 : 0), dv < 0 ? 1 : 0);
          const apred = pred === 127 ? 0 : Math.abs(pred);
          const pm = ps === 0 || (neg ? ps !== 1 : ps !== 2) ? 0 : (apred > 4 ? 2 : 1);
          const ad1 = Math.abs(d1), c3 = ad1 === 0 ? 0 : ad1 === 1 ? 1 : ad1 < 4 ? 2 : ad1 < 10 ? 3 : 4;
          // magnitude - 1: unary up to 23, then Exp-Golomb; the match model says where to expect the stop
          let m = 0;
          const want = enc ? Math.abs(dv) - 1 : 0;
          for (;;) {
            if (m === 23) { m += eg(mE, 2 * 32, enc ? want - 23 : 0); break; }
            const near = pm === 0 ? 0 : (m + 1 === apred ? 2 : 1);
            if (!bit(mM, ((q * 24 + m) * 5 + c3) * 3 + near, enc ? (want > m ? 1 : 0) : 0)) break;
            m++;
          }
          d = neg ? -(m + 1) : m + 1;
        }
        last += d; d2 = d1; d1 = d;
        // match model over clipped deltas
        const dc = d < -60 ? -60 : d > 60 ? 60 : d;
        if (ptr && hist[ptr] === dc) { mlen++; ptr++; } else { ptr = 0; mlen = 0; }
        hist[hn++] = dc;
        h = ((h << 5) + dc + 61) & 0x3FFFFFFF;          // last 6 deltas
        run++;
        if (run >= MINLEN) {
          const slot = (Math.imul(h, 0x9E3779B1) >>> (32 - HASH_BITS));
          if (!ptr) {
            const p = table[slot];
            if (p) {                                     // verify backwards: mlen is the real match length
              let k = 0;
              while (k < 48 && p - 1 - k >= 0 && hist[p - 1 - k] === hist[hn - 1 - k] && hist[p - 1 - k] !== 127) k++;
              if (k >= MINLEN) { ptr = p; mlen = k; }
            }
          }
          table[slot] = hn;
        }
      }
      prevV = 1;
      if (run === 0) run = 1;
      if (!enc) codes[a + t] = last;
    }
    h = 0; ptr = 0; mlen = 0;
    if (hn < hist.length) hist[hn++] = 127;            // file boundary marks the end of a match
  }
}

/** Decode files [f0, f1) of a block into codes (same indexing as the encoder's array). */
export function decodeBlock(buf, codes, offsets, bases, f0, f1) {
  const d = new Decoder(buf);
  codeBlock((m, c) => d.bit(m, c), codes, offsets, f0, f1, bases, false);
}
