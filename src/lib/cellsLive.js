// The cells of a song nobody has prepared: the hits as they're heard (hearing.js) -> a moment of cells.js, the way live.js does it for the hills.
// One layout per song, the bass cells taken in turn, and no lead.
import {ease, random, Spring} from './live.js';
import {LAYOUTS} from './cellLayouts.js';

const CLAP = 3, OTHER = 7;             // 0-2 are the bass, 4 the fourth beat's, which nobody knows here, 5 and 6 never move
const mix = (a, b, t) => a + (b - a) * t;

// Upside down is another picture for nothing.
const turned = ({at, rest, slits}) => ({at: at.map(([x, y]) => [x, 1.25 - y]), rest, slits: slits.map(([x, y, z]) => [x, -y, z - 1.25 * y])});

export class CellsLive {
    constructor(key) {
        const random01 = random(key), layout = LAYOUTS[Math.floor(random01() * LAYOUTS.length)];
        const {at, rest, slits} = random01() < 0.5 ? layout : turned(layout);
        this.at = at.flat();
        this.rest = rest;
        this.slits = slits.flat();
        this.pushes = rest.map((_, i) => new Spring(i < 5 ? 7.5 : 8.5));
        this.hits = rest.map(() => null);            // the last one of each cell
        this.cut = new Spring(7.5);
        this.sound({size: 0, on: 0, sub: 0});
        this.part = 0;                               // how open this part of the song is, in quarters
        this.open = new Spring(2.4);
        this.bass = 2;
    }

    // What Ear says, see hearing.js.
    sound({size, on, sub}) {
        this.now = {on, sub};
        const x = ease((size - 0.42) / 0.38);
        if (Math.abs(x - this.part) > 0.16)
            this.part = Math.round(x * 4) / 4;
    }

    hit({kind, v, c}) {
        const o = this.part;
        const raise = (k, by) => {
            this.hits[k] = {kind, age: 0, held: 1, over: -1, cut: 0, push: by * mix(this.rest[k][2], this.rest[k][5], o)};
            return this.hits[k];
        };
        if (kind === 'kick') {
            if (this.hits[this.bass])
                this.hits[this.bass].over = 0;
            this.bass = (this.bass + 1) % 3;
            raise(this.bass, v ** 1.3 * (0.3 + 0.7 * o));
        } else if (kind === 'clap') {
            raise(CLAP, v ** 1.6 * (0.42 + 0.58 * o)).cut = mix(0.8 * v ** 0.8, v ** 1.6, o);
        } else {
            raise(OTHER + Math.min(4, Math.floor(c * 5)), 0.35 + 0.65 * v);
        }
    }

    // How much of a hit is left: a bass note for as long as it's held, anything else shortly.
    _left(hit, dt) {
        const {on, sub} = this.now;
        hit.age += dt;
        const {age} = hit;
        if (hit.kind === 'clap')
            return 1 - ease((age - 0.08) / 0.34);
        if (hit.kind === 'other')
            return Math.exp(-Math.max(0, age - 0.1) / 0.16) * on;
        if (age > 0.1)
            hit.held = Math.min(hit.held, sub * on);
        if (hit.over >= 0)
            hit.over += dt;
        return Math.max(ease((hit.held - 0.15) / 0.7) * Math.exp(-0.6 * age), 1 - ease((age - 0.07) / 0.34)) * (1 - ease(hit.over / 0.3));
    }

    // The picture dt seconds later.
    step(dt) {
        const o = this.open.step(this.part, dt), left = this.hits.map(hit => (hit ? this._left(hit, dt) : 0));
        return {
            cell_at: this.at, cell_slit: this.slits, zoom: [1],
            cell_size: this.rest.map(([quiet, , , loud]) => mix(quiet, loud, o)),
            cell_tone: this.rest.flatMap(([, quiet, , , loud]) => [mix(quiet, loud, o), 0]),
            cell_push: this.pushes.map((spring, i) => spring.step(left[i] * (this.hits[i]?.push ?? 0), dt)),
            cell_cut: [0, 0, 0, this.cut.step(left[CLAP] * (this.hits[CLAP]?.cut ?? 0), dt), 0],
        };
    }
}
