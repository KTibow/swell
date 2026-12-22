// The background's twelve cells at one moment, see ui/cells.js for how they're drawn. A song that was prepared has these numbers as tracks
// (tracks.js), planned by prep/swell_prep/cells.py. For any other they're made from what's heard (cellsLive.js).
//   cell_at     where each cell is, in a window 1 wide and 1.25 high, y upwards
//   cell_size   how far it reaches when nothing plays
//   cell_push   and how hard it is pushed right now
//   cell_tone   its light, 0 to 4 on the cover's five colours, and how much of it is in the second one
//   cell_cut    for the first five: how far they are cut up, 0 to 1
//   cell_slit   and where, four cuts each
//   zoom        the same one the hills have
import {LAYOUTS} from './cellLayouts.js';

const CELLS = 12, REACH = 0.38;

// Turned off, and before the first song.
export const STILL_CELLS = Object.freeze({
    cell_at: LAYOUTS[0].at.flat(),
    cell_size: LAYOUTS[0].rest.map(([quiet, , , loud]) => (quiet + loud) / 2),
    cell_push: Array(CELLS).fill(0),
    cell_tone: LAYOUTS[0].rest.flatMap(([, light]) => [light, 0]),
    cell_cut: Array(5).fill(0),
    cell_slit: LAYOUTS[0].slits.flat(),
    zoom: [1],
});

// What's pushed takes the cells round it along, less with distance, so all the edges near it move outwards and the far side stays put.
export function cellUniforms({cell_at: at, cell_size: size, cell_push: push, ...rest}) {
    const pushed = push.map((by, k) => [by, at[2 * k], at[2 * k + 1]]).filter(([by]) => Math.abs(by) > 1e-4);
    return {
        ...rest, cell_at: at,
        cell_size: size.map((w, i) => pushed.reduce((sum, [by, x, y]) => sum + by * Math.exp(-Math.hypot(at[2 * i] - x, at[2 * i + 1] - y) / REACH), w)),
    };
}
