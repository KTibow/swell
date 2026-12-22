// Springs and the one tween helper everything in the card animates with. Clutter's own easing modes have no springs,
// so these run as a per-frame timeline that calls back with progress. Each stops itself when it's done.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

// Step response of a damped spring, 0 -> 1 with a little overshoot when zeta < 1. t in seconds, w in rad/s.
export function spring(t, w, zeta) {
    if (t <= 0)
        return 0;
    if (zeta >= 1)
        return 1 - Math.exp(-w * t) * (1 + w * t);
    const wd = w * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * w * t) * (Math.cos(wd * t) + zeta * w / wd * Math.sin(wd * t));
}

// How long a spring takes to settle within `tol` of its target (0.5% by default), rounded up to whole frames of 60 Hz.
// An underdamped spring's envelope starts above 1 (by 1 / sqrt(1 - zeta^2)), which counts too: near critical damping
// it's several times over, and cutting the spring off at its plain decay time would stop it short, still moving.
export function settleMs({w, zeta}, tol = 0.005) {
    const tau = 1 / (Math.min(zeta, 1) * w), amp = zeta < 1 ? 1 / Math.sqrt(1 - zeta * zeta) : 2;
    return Math.ceil(tau * Math.log(amp / tol) * 1000 / 16.7) * 16.7;
}

// The motion vocabulary, M3 Expressive style: fast springs that overshoot for things that arrive (a word, a line),
// a firmer one for things that make room, and the default one for scrolling.
export const SPRINGS = {
    pop: {w: 26, zeta: 0.42},       // a word landing: quick, with a visible bounce
    land: {w: 20, zeta: 0.55},      // a word rising into place
    line: {w: 11, zeta: 0.8},       // a line growing into the active one: unhurried, so it reads as one continuous change
    settle: {w: 12, zeta: 0.95},    // a line going back to rest
    scroll: {w: 11, zeta: 0.86},    // the list following the song
};

const FRAME_MS = 1000 / 60;

// GNOME's "slow down animations" factor (St.Settings slow-down-factor, what Looking Glass and the shell's own easing
// honour). Springs follow it too, so motion can be inspected, and recorded frame by frame.
export const slowDown = () => St.Settings.get().slow_down_factor || 1;

// Runs fn(progress, seconds) every frame for a spring (or fn(t 0..1, seconds) for `ms` with a plain curve). Returns the
// timeline; stop() it to cancel. fn is called with exactly 1 at the end.
export function tween(actor, sp, fn, done = null) {
    const ms = typeof sp === 'number' ? sp : Math.round(settleMs(sp, 0.001));
    const slow = slowDown();
    const tl = new Clutter.Timeline({actor, duration: Math.max(1, Math.round(ms * slow))});
    // A timeline's first frame reports no time gone, so a frame is added throughout: what starts moves on the frame
    // it starts in, not one frame later with a jump. A spring is cut off a hair from its target (settleMs); what's
    // left is eased in over its course, so the last frame lands on it exactly instead of stepping there.
    const rest = typeof sp === 'number' ? 0 : 1 - spring(ms / 1000, sp.w, sp.zeta);
    tl.connect('new-frame', () => {
        const el = Math.min(ms, tl.get_elapsed_time() / slow + FRAME_MS);
        fn(typeof sp === 'number' ? Math.min(1, el / ms) : spring(el / 1000, sp.w, sp.zeta) + rest * (el / ms) ** 2, el / 1000);
    });
    tl.connect('completed', () => {
        fn(1, ms / 1000);
        done?.();
    });
    tl.start();
    return tl;
}
