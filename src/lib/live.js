// The background of a song nobody has prepared: the hits as they're heard (hearing.js) -> a moment of field.js. prep/swell_prep/field.py plans the same
// picture from the whole song, with the same hills, heights and springs. Knowing only what has been, this deals a new layout just where the kick comes back
// after a break in which the song got smaller, leaves out the lead and takes the three bass hills in turn. Nothing here has a beat of its own: with nothing to hear it comes to rest, and time is only what step() is told.
import {blendFields, STILL} from './field.js';

const TAU = 2 * Math.PI;
const CLAP = 3, OTHER = 5;             // hill 4 is the fourth beat's, which nobody knows here
const BREAK_S = 2.2;                   // without a kick, as in field.py
const clip = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const ease = x => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);

// The same numbers for the same song, every time.
export function random(key) {
    let a = 0;
    for (const c of key)
        a = Math.imul(a ^ c.codePointAt(0), 0x5bd1e995) + 0x6d2b79f5 | 0;
    return () => {
        a = a + 0x6d2b79f5 | 0;
        let t = Math.imul(a ^ a >>> 15, 1 | a);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

// field.py's layout(), which says what is where and why.
function layout(random01) {
    const r = (a, b) => a + (b - a) * random01(), side = () => random01() < 0.5 ? -1 : 1;
    const normal = s => s * Math.sqrt(-2 * Math.log(1 - random01())) * Math.cos(TAU * random01());
    const first = r(0, TAU), turn = side(), up = side();
    const at = (a, k) => ({x: 0.5 + k * 0.56 * Math.cos(a), y: 0.625 + k * 0.68 * Math.sin(a), angle: a + r(-0.5, 0.5)});
    const edges = [[0.45, 0.7], [0.8, 1], [0.8, 1], [0.75, 0.95]].map((k, i) => at(first + turn * 1.57 * i + r(-0.25, 0.25), r(...k)));
    edges.push(at(first + turn * 0.78 + r(-0.3, 0.3), r(0.5, 0.9)));
    const sizes = [[0.36, 0.27], [0.34, 0.23], [0.34, 0.23], [0.3, 0.19], [0.3, 0.2]];
    const rests = [[0.5, 1], [0, 0.5], [-0.8, 0.3], [-0.5, 0.5], [-0.8, 0.2]];
    const hills = edges.map((e, i) => ({...e, long: sizes[i][0], wide: sizes[i][1], rest: r(...rests[i])}));
    for (let i = 0; i < 5; i++) {
        hills.push({
            x: 0.08 + 0.225 * i + normal(0.025), y: 0.625 + up * (0.15 * i - 0.3) + normal(0.06), angle: 1.57 + r(-0.45, 0.45),
            long: r(0.26, 0.34), wide: r(0.115, 0.15), rest: r(-0.5, 0.4),
        });
    }
    const d = r(0, TAU);
    return {
        at: hills.flatMap(({x, y}) => [x, y]), rest: hills.map(h => h.rest), slope: [1.7 * Math.cos(d), 1.7 * Math.sin(d)], wave: Array.from({length: 4}, () => r(0, TAU)),
        shape: hills.flatMap(({angle, long, wide}) => {
            const c = Math.cos(angle), s = Math.sin(angle), l = long ** -2 / 2, w = wide ** -2 / 2;
            return [c * c * l + s * s * w, c * s * (l - w), s * s * l + c * c * w];
        }),
        mass: hills.map(h => h.long * h.wide * 6.28 / 1.25),
    };
}

// Follows a number like a weight on a spring that never swings past it.
export class Spring {
    constructor(hz, at = 0) {
        this.w = TAU * hz;
        this.at = at;
        this.speed = 0;
    }

    step(to, dt) {
        const {w} = this, off = this.at - to, push = this.speed + w * off, left = Math.exp(-w * dt);
        this.at = to + (off + push * dt) * left;
        this.speed = (push - w * (off + push * dt)) * left;
        return this.at;
    }
}

// How open this part of the song is, in quarters, by how loud it is once that has clearly changed.
export class Part {
    constructor() {
        this.size = this.at = 0;
    }

    hear(size) {
        this.size += (size - this.size) * (size > this.size ? 0.09 : 0.015);     // 34 times a second: 0.3 s up, 2 s down
        const x = ease((this.size - 0.8) / 0.2);
        if (Math.abs(x - this.at) > 0.4)
            this.at = Math.round(x * 4) / 4;
    }
}

export class LiveField {
    constructor(key) {
        this.random = random(key);
        this.from = this.layout = this.to = layout(this.random);
        this.turned = new Spring(2.4, 1);
        this.sinceKick = 0;                          // seconds
        this.fell = false;                           // whether the song got smaller since the last kick
        this.hills = this.layout.rest.map((_, i) => new Spring(i < 5 ? 7.5 : 9));
        this.hits = this.hills.map(() => null);     // the last one of each hill
        this.part = new Part();
        this.sound({size: 0, on: 0, sub: 0});
        this.open = new Spring(2.4);
        this.hold = 0;
        this.quiet = 9;                              // seconds
        this.bass = 2;
    }

    // What Ear says, see hearing.js.
    sound({size, on, sub}) {
        this.now = {on, sub};
        const was = this.part.at;
        this.part.hear(size);
        this.fell ||= this.part.at < was;
    }

    hit({kind, v, c}) {
        const o = this.part.at;
        if (kind === 'kick') {
            if (this.sinceKick > BREAK_S && this.fell) {     // slow drums leave as much room between two kicks, all song long
                this.from = this.layout;
                this.to = layout(this.random);
                this.turned = new Spring(2.4);
            }
            this.sinceKick = 0;
            this.fell = false;
            if (this.hits[this.bass])
                this.hits[this.bass].over = 0;
            this.bass = (this.bass + 1) % 3;
            this.hits[this.bass] = {kind, age: 0, held: 1, over: -1, height: 4.3 * v ** 1.3 * (0.36 + 0.64 * o)};
        } else if (kind === 'clap') {
            this.hits[CLAP] = {kind, age: 0, height: 3.6 * v ** 1.3 * (0.4 + 0.6 * o)};
        } else {
            this.hits[OTHER + Math.min(4, Math.floor(c * 5))] = {kind, age: 0, height: (0.35 + 0.65 * v) * (1.2 + 1.3 * o)};
        }
    }

    // How far up a hit has its hill: a bass note for as long as it's held, anything else shortly.
    _height(hit, dt) {
        const {on, sub} = this.now;
        hit.age += dt;
        const {age, height} = hit;
        if (hit.kind === 'clap')
            return height * (1 - ease((age - 0.08) / 0.34));
        if (hit.kind === 'other')
            return height * Math.exp(-Math.max(0, age - 0.1) / 0.16) * on;
        if (age > 0.1)
            hit.held = Math.min(hit.held, sub * on);
        if (hit.over >= 0)
            hit.over += dt;
        return height * Math.max(ease((hit.held - 0.15) / 0.7) * Math.exp(-0.6 * age), 1 - ease((age - 0.07) / 0.34)) * (1 - ease(hit.over / 0.3));
    }

    // The picture dt seconds later.
    step(dt) {
        this.sinceKick += dt;
        if (this.layout !== this.to) {
            const x = this.turned.step(1, dt);
            this.layout = x < 0.999 ? blendFields(this.from, this.to, x) : this.to;
        }
        const {at, rest, slope, wave, shape, mass} = this.layout, o = this.open.step(this.part.at, dt);
        this.quiet = this.now.on < 0.7 ? this.quiet + dt : 0;
        this.hold += ((this.quiet < 0.18 ? 1 : clip((this.now.on - 0.1) / 0.6)) - this.hold) * (1 - Math.exp(-dt / 0.05));     // a chop isn't an end
        let level = 0.75 + 0.75 * o - (1 - this.hold) * (0.4 + 0.9 * o);
        const bump = this.hills.flatMap((hill, i) => {
            const up = hill.step(this.hits[i] ? this._height(this.hits[i], dt) : 0, dt);
            level -= 0.42 * up * mass[i];      // what one hill gains the rest gives up
            return [at[2 * i], at[2 * i + 1], rest[i] * (0.6 + 0.4 * o) + up];
        });
        return {...STILL, bump, shape, base: [...slope, level], wave};
    }
}
