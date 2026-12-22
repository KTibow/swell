// gjs -m tests/cells.test.js — the cells: what pushes them, and a song nobody prepared.
import {cellUniforms, STILL_CELLS} from '../src/lib/cells.js';
import {CellsLive} from '../src/lib/cellsLive.js';
import {isField} from '../src/lib/field.js';

let failed = 0, passed = 0;
const check = (name, ok, got = '') => {
    if (ok) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${name} ${got}`);
    }
};

const push = STILL_CELLS.cell_push.map((_, i) => (i === 3 ? 0.4 : 0)), pushed = cellUniforms({...STILL_CELLS, cell_push: push});
const grew = pushed.cell_size.map((w, i) => w - STILL_CELLS.cell_size[i]);
check('a push has no uniform, it is in the sizes', !('cell_push' in pushed) && pushed.cell_at === STILL_CELLS.cell_at);
check('the pushed cell gets all of it, the others less', Math.abs(grew[3] - 0.4) < 1e-9 && grew.every((g, i) => i === 3 || g > 0 && g < 0.4), grew);

// Two seconds of a loud part, then what's given at its end.
function play(hits, after = 0, key = 'a song') {
    const live = new CellsLive(key);
    live.sound({size: 1, on: 1, sub: 1});
    for (let i = 0; i < 120; i++)
        live.step(1 / 60);
    const before = live.step(0);
    hits.forEach(hit => live.hit(hit));
    let top = 0, picture = before;
    for (let i = 0; i < 6 + after * 60; i++) {
        picture = live.step(1 / 60);
        top = Math.max(top, ...picture.cell_push);
    }
    return {live, before, top, picture, which: picture.cell_push.findIndex(p => p === Math.max(...picture.cell_push))};
}
const kick = {kind: 'kick', v: 1, c: 0}, clap = {kind: 'clap', v: 1, c: 0.5}, hat = c => ({kind: 'other', v: 1, c});
check('it draws what a prepared song does', isField(play([kick]).picture, STILL_CELLS) && Object.values(play([kick]).picture).flat().every(Number.isFinite));
check('nothing moves without a sound', play([], 1).top < 1e-6, play([], 1).top);
check('a kick swells a bass cell within 0.1 s', play([kick]).top > 0.05 && play([kick]).which < 3, JSON.stringify(play([kick]).picture.cell_push));
check('a soft one less', play([{...kick, v: 0.3}]).top < 0.5 * play([kick]).top);
check('two kicks, two cells', play([kick, kick]).which !== play([kick]).which);
check('a clap cuts its cell up', play([clap]).which === 3 && play([clap]).picture.cell_cut[3] > 0.5, play([clap]).picture.cell_cut);
check('and it closes again', play([clap], 1.5).picture.cell_cut[3] < 0.02 && play([clap], 1.5).picture.cell_push[3] < 0.02);
check('brighter hits are other cells', play([hat(0.1)]).which === 7 && play([hat(1)]).which === 11);
check('no lead, so no second hue', play([kick, clap, hat(0.5)]).picture.cell_tone.every((x, i) => i % 2 === 0 || x === 0));

const held = play([kick], 0.6);
held.live.sound({size: 1, on: 0, sub: 0});
for (let i = 0; i < 60; i++)
    held.live.step(1 / 60);
check('a held bass note stays, until it stops', held.picture.cell_push[held.which] > 0.4 * held.top && Math.max(...held.live.step(0).cell_push) < 0.02);

const layouts = new Set(Array.from({length: 40}, (_, i) => JSON.stringify(new CellsLive(`song ${i}`).step(0).cell_at)));
check('the same song has the same layout', JSON.stringify(play([]).before.cell_at) === JSON.stringify(play([kick]).before.cell_at));
check('others have others', layouts.size > 4, layouts.size);

print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
