// What a background goes by when nobody has prepared the song: kicks, claps and other hits the moment they're heard, how big this part of the song is,
// and the bass. Samples in, events out, no I/O. prep/swell_prep/hearing.py is the same thing for someone who knows the whole song.
//
// Everything is measured against the loudest of the last minute or so, so the volume doesn't matter. A hit is something getting louder within 40 ms,
// which a kick in the lowest octaves or a clap in the highest does and singing mostly doesn't: how loud those are says nothing here.
import {RealFFT} from './fft.js';

export const RATE = 22050;
const SIZE = 512, HOP = 128, DT = HOP / RATE;      // it looks at 23 ms, 172 times a second
const SOUND_EVERY = 5;                             // hops
const BANDS = Object.entries({lo: [30, 130], mi: [400, 2500], hi: [2500, 7000], ai: [7000, 11000], all: [30, 11000]})
    .map(([name, edges]) => [name, ...edges.map(hz => Math.ceil(hz * SIZE / RATE))]);
const SILENCE = 0.3;                               // a band's level at about -70 dB; there's nothing to hear below it
const clip = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const db = x => 20 * Math.log10(x + 1e-6);
const keep = seconds => Math.exp(-DT / seconds);
const FORGET = keep(60);

export class Ear {
    // onHit({kind: 'kick' | 'clap' | 'other', v: how hard, c: how bright})
    // onSound({size: how big this part is, on: 0 when there's nothing, sub: how loud the bass is}), 34 times a second. All 0 to 1.
    constructor({onHit, onSound}) {
        this.onHit = onHit;
        this.onSound = onSound;
        this.fft = new RealFFT(SIZE);
        this.window = Float64Array.from({length: SIZE}, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
        this.ring = new Float64Array(SIZE);
        this.frame = new Float64Array(SIZE);
        this.at = this.pending = 0;
        this.top = Object.fromEntries(BANDS.map(([name]) => [name, 0]));
        this.past = [];              // each band's dB over the last seven hops
        this.hop = 0;
        this.last = {kick: -99, clap: -99, other: -99};
        this.coming = null;
        this.power = this.loudest = 0;
        this.sound = {size: 0, on: 0, sub: 0};
        this.silentFor = 0;          // seconds
    }

    push(samples) {
        const {ring} = this;
        for (const s of samples) {
            ring[this.at] = s / 32768;
            this.at = (this.at + 1) % SIZE;
            if (++this.pending === HOP) {
                this.pending = 0;
                this._look();
            }
        }
    }

    _look() {
        const {frame, window, ring, at, fft, top} = this;
        for (let i = 0; i < SIZE; i++)
            frame[i] = ring[(at + i) % SIZE] * window[i];
        fft.transform(frame);
        const now = {}, rise = {}, level = {};
        let bright = 0, sum = 1e-9;
        for (const [name, from, to] of BANDS) {
            let p = 0;
            for (let i = from; i < to; i++) {
                const q = fft.re[i] ** 2 + fft.im[i] ** 2;
                p += q;
                if (name === 'all') {
                    bright += Math.sqrt(q) * Math.log2(i);
                    sum += Math.sqrt(q);
                }
            }
            const x = Math.sqrt(p);
            top[name] = Math.max(top[name] * FORGET, x, SILENCE);
            now[name] = db(x + top[name] * 0.03);
            rise[name] = this.past.length < 7 ? 0 : Math.max(0, now[name] - Math.min(this.past[2][name], this.past[4][name], this.past[6][name]));
            level[name] = db(x) - db(top[name]);
        }
        this.past.unshift(now);
        this.past.length = Math.min(7, this.past.length);
        this.hop++;
        this._hits(rise, level, clip((bright / sum - 4.5) / 2.5));
        this._sound(level);
    }

    // A hit counts one hop after it's over the line, when how hard it is has shown.
    _hits(rise, level, c) {
        const since = kind => (this.hop - this.last[kind]) * DT;
        const how = band => clip((level[band] + 24) / 24);
        const kick = rise.lo > 6 && how('lo') > 0.65, high = Math.max(rise.hi, rise.ai);
        const kind = kick && since('kick') > 0.13 ? 'kick' : !kick && rise.hi > 6 && how('hi') > 0.5 && since('clap') > 0.16 && since('kick') > 0.05 ? 'clap'
            : high > 5 && how('hi') > 0.3 && Math.min(since('kick'), since('clap'), since('other')) > 0.09 ? 'other' : null;
        const hit = this.coming;
        this.coming = null;
        if (hit) {
            const v = hit.kind === 'kick' ? 10 ** (Math.min(0, Math.max(hit.lo, level.lo) + 2) / 20) : clip(Math.max(hit.high, high) / 14) * Math.max(hit.how, how('hi'));
            this.onHit({kind: hit.kind, v: clip(v), c});
        }
        if (kind) {
            this.last[kind] = this.hop;
            this.coming = {kind, lo: level.lo, high, how: how('hi')};
        }
    }

    _sound(level) {
        const s = this.sound, to = (name, value, up, down) => {
            s[name] += (value - s[name]) * (1 - keep(value > s[name] ? up : down));
        };
        const power = 10 ** (level.all / 10) * this.top.all ** 2;
        this.power += (power - this.power) * (1 - keep(0.7));
        this.loudest = Math.max(this.loudest * FORGET, this.power, SILENCE ** 2);
        to('on', clip((level.all + 30) / 9), 0.008, 0.06);
        to('sub', clip((level.lo + 22) / 22), 0.01, 0.07);
        to('size', clip(1 + (db(this.power) - db(this.loudest)) / 2 / 9), 0.1, 0.5);
        this.silentFor = this.top.all <= SILENCE || level.all < -60 ? this.silentFor + DT : 0;
        if (this.hop % SOUND_EVERY === 0)
            this.onSound({...s});
    }
}
