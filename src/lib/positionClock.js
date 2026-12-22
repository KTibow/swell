// PositionClock: where is the player *now*, given MPRIS's coarse and late answers?
//
// A pure model with injected time, no GI. All times are microseconds. The clock is a line,
//     position(t) = rate * t + theta
// and everything below estimates theta.
//
// Firefox truncates MPRIS Position to whole seconds (bugzilla 2085676), so a poll answered between
// local times t0 and t1 with value `r` only says
//     r <= rate * t_read + theta < r + 1e6     for some t_read in [t0, t1]
// which bounds theta to
//     r - rate * t1  <=  theta  <  r + 1e6 - rate * t0.
// Intersecting those intervals converges on theta as polls land either side of a tick, and the poller
// aims at the tick to bisect quickly. A precise player gets a quantile + low-pass over (reported - rate*t).

export const Mode = Object.freeze({UNKNOWN: 'unknown', PRECISE: 'precise', TRUNCATING: 'truncating'});

const SECOND = 1_000_000;
const DRIFT_PER_US = 100e-6;          // allowance for player clock vs. monotonic clock: 100 ppm
const SEEK_LATENCY = 6_000;           // a Seeked signal is about this stale
const SOFT_CONFLICT = 90_000;         // disagreement small enough to be jitter or drift
const CONVERGED = 24_000;             // interval width we call converged
const FAST_POLL_MS = 40;
const FAST_WINDOW = 1_250_000;
const SLOW_POLL_MS = 2_000;
const DETECT_SAMPLES = 3;
const RTT_WEIGHT_LIMIT = 80_000;      // replies slower than this tell us little

export class PositionClock {
    constructor() {
        this.mode = Mode.UNKNOWN;
        this.rate = 1;
        this.playing = false;
        this.resets = 0;
        this._rttMin = Infinity;
        this._hardReset(0);
    }

    _hardReset(now) {
        this._lo = -Infinity;          // theta interval
        this._hi = Infinity;
        this._lastWiden = now;
        this._theta = null;            // point estimate for a precise player
        this._offs = [];
        this._recent = [];
        this._resetAt = now;
        this._conflicts = 0;
        this._held = null;             // position while paused
        this._heldAt = null;           // when _held was last known to be true
        this._prior = null;            // theta we believed before the interval had anything to say
        this._nSamples = 0;
    }

    // Track change, or anything else that invalidates what we knew about the line.
    reset(now, {positionUs = null, playing = this.playing, rate = this.rate} = {}) {
        const mode = this.mode;
        this._hardReset(now);
        this.resets++;
        this.rate = rate;
        this.playing = playing;
        this.mode = mode === Mode.PRECISE ? Mode.UNKNOWN : mode;   // a truncating player stays truncating across tracks
        if (positionUs !== null)
            this._seed(now, positionUs, 500_000);
    }

    _seed(now, pos, halfWidth) {
        const theta = pos - this.rate * now;
        this._lo = theta - halfWidth;
        this._hi = theta + halfWidth;
        this._lastWiden = now;
        this._prior = theta;
        if (!this.playing)
            this._hold(pos, now);
    }

    _hold(pos, now) {
        this._held = pos;
        this._heldAt = now;
    }

    // Seeked keeps full precision even on truncating players, so trust it completely.
    onSeeked(positionUs, now) {
        const mode = this.mode;
        this._hardReset(now);
        this.mode = mode;
        const theta = positionUs - this.rate * now;
        this._lo = theta;
        this._hi = theta + this.rate * SEEK_LATENCY;
        this._theta = theta + this.rate * SEEK_LATENCY / 2;
        if (!this.playing)
            this._hold(positionUs, now);
    }

    setPlaying(playing, now) {
        if (playing === this.playing)
            return;
        if (!playing) {
            this._hold(this.position(now), now);
            this.playing = false;
            return;
        }
        const held = this._held ?? this.position(now);
        this.playing = true;
        const mode = this.mode;
        this._hardReset(now);
        this.mode = mode;
        // Keep what we knew, loosely: the resume moment itself is only known to the signal's latency.
        this._seed(now, held, 250_000);
        this._theta = held - this.rate * now;
    }

    setRate(rate, now) {
        if (!(rate > 0) || rate === this.rate)
            return;
        const pos = this.position(now);
        const mode = this.mode;
        this._hardReset(now);
        this.mode = mode;
        this.rate = rate;
        this._seed(now, pos, 250_000);
        this._theta = pos - rate * now;
    }

    // One Get(Position) round trip: sent at t0, answered at t1.
    onSample(reported, t0, t1) {
        const rtt = t1 - t0;
        if (rtt < this._rttMin)
            this._rttMin = rtt;
        this._nSamples++;
        this._recent.push(reported);
        if (this._recent.length > 6)
            this._recent.shift();
        this._detect();

        if (!this.playing) {
            this._absorbWhilePaused(reported, t0, t1);
            return;
        }
        if (this.mode === Mode.TRUNCATING)
            this._absorbTruncating(reported, t0, t1);
        else
            this._absorbPrecise(reported, t0, t1, rtt);
    }

    _detect() {
        const n = this._recent.length;
        const allWhole = this._recent.every(v => v % SECOND === 0);
        if (!allWhole) {
            if (this.mode !== Mode.PRECISE) {
                this.mode = Mode.PRECISE;
                this._lo = -Infinity;
                this._hi = Infinity;
            }
        } else if (n >= DETECT_SAMPLES && this.mode !== Mode.TRUNCATING) {
            this.mode = Mode.TRUNCATING;
            this._theta = null;
            this._offs = [];
        } else if (this.mode === Mode.UNKNOWN) {
            // A whole second is only a hint until DETECT_SAMPLES agree, but interval logic is the safe reading of it.
            this.mode = Mode.TRUNCATING;
        }
    }

    // Some players keep counting while paused: Firefox adds the time since the page last reported its position, times the
    // rate, whether or not it's paused, so a page that leaves the rate at 1 reads as playing. A reading that has moved on by
    // just the time since the pause is that, not a seek. Players that do say when they're sought send Seeked, which
    // moves the held position anyway.
    _absorbWhilePaused(reported, t0, t1) {
        if (this._held !== null && this._heldAt !== null) {
            const moved = reported - this._held;
            const quantum = this.mode === Mode.TRUNCATING ? SECOND : 0;
            if (moved > SOFT_CONFLICT && moved >= this.rate * (t0 - this._heldAt) - quantum - SOFT_CONFLICT
                && moved <= this.rate * (t1 - this._heldAt) + SOFT_CONFLICT)
                return;
        }
        if (this.mode === Mode.TRUNCATING) {
            if (this._held === null || this._held < reported || this._held >= reported + SECOND)
                this._hold(reported, t1);
        } else {
            this._hold(reported, t1);
        }
    }

    _absorbTruncating(r, t0, t1) {
        // Old constraints relax with time, so drift can never paint us into a corner.
        const dt = t1 - this._lastWiden;
        if (dt > 0 && Number.isFinite(this._lo)) {
            this._lo -= dt * DRIFT_PER_US;
            this._hi += dt * DRIFT_PER_US;
        }
        this._lastWiden = t1;

        const a = r - this.rate * t1;
        const b = r + SECOND - this.rate * t0;
        const lo = Math.max(this._lo, a);
        const hi = Math.min(this._hi, b);
        if (lo <= hi) {
            this._lo = lo;
            this._hi = hi;
            this._conflicts = 0;
            this._theta = null;
            return;
        }
        // No overlap. A little: jitter or drift, so believe the newest constraint's nearest edge.
        // A lot: the song moved without telling us. Twice in a row, or by over a second, is a jump.
        const gap = a > this._hi ? a - this._hi : this._lo - b;
        if (gap < SOFT_CONFLICT) {
            const edge = a > this._hi ? a : b;
            this._lo = edge - gap / 2;
            this._hi = edge + gap / 2;
            this._conflicts = 0;
            return;
        }
        this._conflicts++;
        if (gap > SECOND || this._conflicts >= 2) {
            this._lo = a;
            this._hi = b;
            this._prior = null;
            this._conflicts = 0;
            this._resetAt = t1;
            this.jumps = (this.jumps ?? 0) + 1;
        }
    }

    _absorbPrecise(r, t0, t1, rtt) {
        const off = r - this.rate * (t0 + t1) / 2;
        const slack = Math.max(0, rtt - this._rttMin);
        if (this._theta !== null && Math.abs(off - this._theta) > 500_000) {
            this._conflicts++;
            if (this._conflicts < 2)
                return;
            this._theta = off;       // jumped without a Seeked
            this._offs = [off];
            this._conflicts = 0;
            this._resetAt = t1;
            this.jumps = (this.jumps ?? 0) + 1;
            return;
        }
        this._conflicts = 0;
        if (rtt > RTT_WEIGHT_LIMIT && this._theta !== null)
            return;

        this._offs.push(off);
        if (this._offs.length > 12)
            this._offs.shift();
        // Some players refresh Position in steps, which only ever reads stale (low). The 75th percentile
        // sits near the top of that sawtooth and is still the middle-ish of clean noise.
        const sorted = [...this._offs].sort((x, y) => x - y);
        const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
        if (this._theta === null || this._offs.length <= 2) {
            this._theta = q;
            return;
        }
        const alpha = slack > 15_000 ? 0.1 : Math.max(0.15, 1 / this._offs.length);
        this._theta += (q - this._theta) * alpha;
    }

    _thetaEstimate() {
        if (this.mode === Mode.TRUNCATING && Number.isFinite(this._lo) && Number.isFinite(this._hi)) {
            // A one-sided cut moves the midpoint a long way, so while we hold a good prior (resume, rate change) it
            // beats the midpoint for as long as the constraints allow it.
            if (this._prior !== null)
                return Math.min(this._hi, Math.max(this._lo, this._prior));
            return (this._lo + this._hi) / 2;
        }
        return this._theta;
    }

    get known() {
        return this._held !== null || this._thetaEstimate() !== null;
    }

    // Uncertainty half-width of the estimate (us), Infinity before the first sample.
    uncertainty() {
        if (this.mode === Mode.TRUNCATING && Number.isFinite(this._lo))
            return (this._hi - this._lo) / 2;
        return this._theta === null ? Infinity : 5_000;
    }

    position(now) {
        if (!this.playing)
            return this._held ?? 0;
        const theta = this._thetaEstimate();
        if (theta === null)
            return this._held ?? 0;
        return Math.max(0, this.rate * now + theta);
    }

    // How long the caller should wait before the next Get(Position).
    nextPollDelayMs(now) {
        const since = now - this._resetAt;
        if (!this.playing)
            return 3_000;
        if (this.mode === Mode.UNKNOWN || this._nSamples < DETECT_SAMPLES)
            return FAST_POLL_MS;
        if (this.mode === Mode.PRECISE) {
            if (since < 800_000)
                return 100;
            if (since < 3_000_000)
                return 400;
            return SLOW_POLL_MS + 500;
        }

        const width = this._hi - this._lo;
        const goal = Math.max(CONVERGED, 2 * (Number.isFinite(this._rttMin) ? this._rttMin : 0));
        if (!Number.isFinite(width) || width >= 950_000)
            return since < FAST_WINDOW ? FAST_POLL_MS : 100;
        if (width <= goal)
            return SLOW_POLL_MS;

        // Aim at the tick. The first whole second the lowest possible position hasn't crossed yet is the next
        // one that can tell us anything; it happens between these two times as theta runs hi..lo.
        const tickPos = (Math.floor((this.rate * now + this._lo) / SECOND) + 1) * SECOND;
        const earliest = (tickPos - this._hi) / this.rate;
        const latest = (tickPos - this._lo) / this.rate;
        if (now < earliest - 2_000)
            return Math.max(4, Math.min(1_000, (earliest - now) / 1000));
        return Math.max(4, Math.min(FAST_POLL_MS, (latest - earliest) / 4000));
    }
}
