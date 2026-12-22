// gjs -m tests/live.test.js — a song nobody prepared: what's heard in it, and the picture made of that.
import {Ear, RATE} from '../src/lib/hearing.js';
import {isField, STILL} from '../src/lib/field.js';
import {LiveField} from '../src/lib/live.js';

let failed = 0, passed = 0;
const check = (name, ok, got = '') => {
    if (ok) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name} ${got}`);
    }
};

// 20 s: a chord, a kick every half second and a clap on every other one, from the second they're given to the one they end.
let seed = 7;
const noise = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2147483648 - 1;
const [FROM, TO] = [4, 16], pcm = new Float32Array(20 * RATE);
const kicks = Array.from({length: TO - FROM}, (_, i) => FROM + i), claps = kicks.map(t => t + 0.5);
let low = 0;
for (let i = 0; i < pcm.length; i++) {
    const t = i / RATE, hits = t >= FROM && t < TO, since = t % 0.5, n = Math.floor(t * 2);
    low += 0.4 * (noise() - low);
    pcm[i] = 0.05 * (Math.sin(t * 1382) + Math.sin(t * 1741) + Math.sin(t * 2073));
    if (hits && !(n % 2))
        pcm[i] += 0.8 * Math.exp(-since * 9) * Math.sin(2 * Math.PI * (50 * since + 4 * (1 - Math.exp(-since * 30)))) * Math.min(1, since * 400);
    if (hits && n % 2)
        pcm[i] += 0.5 * Math.exp(-since * 25) * (noise() - low);
}

function hear(gain) {
    const hits = [], sounds = [], picture = [], live = new LiveField('a song');
    let at = 0;
    const ear = new Ear({
        onHit: h => {
            hits.push({t: at / RATE, ...h});
            live.hit(h);
        },
        onSound: s => {
            sounds.push({t: at / RATE, ...s});
            live.sound(s);
        },
    });
    const chunk = 128, frame = Math.round(RATE / 60);
    for (let next = frame; at < pcm.length;) {
        const part = Int16Array.from(pcm.subarray(at, at + chunk), x => Math.round(x * gain * 32767));
        at += part.length;
        ear.push(part);
        for (; next <= at; next += frame)
            picture.push(live.step(frame / RATE));
    }
    return {hits, sounds, picture, ear, live};
}
const loud = hear(1), soft = hear(0.03);
const found = (heard, times, kind) => times.filter(t => heard.hits.some(h => h.kind === kind && h.t > t && h.t < t + 0.045)).length;
for (const [name, heard] of [['loud', loud], ['30 dB softer', soft]]) {
    check(`${name}: every kick within 45 ms`, found(heard, kicks, 'kick') === kicks.length, `${found(heard, kicks, 'kick')} of ${kicks.length}`);
    check(`${name}: every clap within 45 ms`, found(heard, claps, 'clap') === claps.length, `${found(heard, claps, 'clap')} of ${claps.length}`);
    check(`${name}: and nothing else is one`, heard.hits.filter(h => h.kind !== 'other' && h.t > 1).length === kicks.length + claps.length, JSON.stringify(heard.hits.map(h => [h.t.toFixed(2), h.kind])));
    check(`${name}: the part with drums is the bigger one`, heard.sounds.find(s => s.t > 12).size > 0.7 && heard.sounds.at(-1).size < 0.5, JSON.stringify([heard.sounds.find(s => s.t > 12), heard.sounds.at(-1)]));
}
check('it draws what a prepared song does', loud.picture.every(x => isField(x, STILL) && x.bump.every(Number.isFinite) && x.base.every(Number.isFinite)));

const heights = x => x.bump.filter((_, i) => i % 3 === 2), change = (a, b) => Math.max(...heights(a).map((h, i) => Math.abs(h - heights(b)[i])));
const frame = t => loud.picture[Math.round(t * 60)];
check('a kick raises a hill', change(frame(kicks[6]), frame(kicks[6] + 0.12)) > 0.8, change(frame(kicks[6]), frame(kicks[6] + 0.12)));
check('and it comes down again without drums', change(frame(18), frame(19.5)) < 0.05, change(frame(18), frame(19.5)));

// Silence comes to rest, and noise nobody can hear is silence.
const {ear, live} = loud;
ear.push(Int16Array.from({length: 6 * RATE}, () => Math.round(noise())));
check('silence is noticed', ear.silentFor > 4, ear.silentFor);
let last;
for (let i = 0; i < 300; i++)
    last = live.step(1 / 60);
check('and stands still', JSON.stringify(live.step(1 / 60).bump.map(x => x.toFixed(4))) === JSON.stringify(last.bump.map(x => x.toFixed(4))));
const again = new LiveField('a song'), other = new LiveField('another song');
const laid = x => JSON.stringify(x.shape);
check('the same song has the same layout', laid(again.step(0)) === laid(loud.picture[0]));
check('another has another', laid(other.step(0)) !== laid(loud.picture[0]));
check('kicks alone leave it as it is', laid(frame(15.9)) === laid(loud.picture[0]));

// Kicks with a break between them, and how big the song is before, in and after it.
function after(before, during) {
    const field = new LiveField('a song');
    const play = (seconds, size) => {
        for (let i = 0; i < seconds * 60; i++) {
            field.sound({size, on: 1, sub: 0.5});
            field.step(1 / 60);
        }
    };
    play(4, before);
    field.hit({kind: 'kick', v: 1, c: 0});
    play(5, during);
    field.hit({kind: 'kick', v: 1, c: 0});
    play(3, 1);
    return laid(field.step(0)) !== laid(loud.picture[0]);
}
check('the first kick after a quieter break has a new one', after(1, 0.3));
check('slow drums in a loud part keep it', !after(1, 1));
check('and so do slow drums while the song grows', !after(0.3, 0.5));

print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
